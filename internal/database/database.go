// Package database opens PostgreSQL and keeps the Failsafe schema current.
package database

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrations embed.FS

const (
	connectTimeout = 60 * time.Second
	minimumVersion = 16
	// migrationLock is an arbitrary number that all replicas share.
	migrationLock = 7237122301
)

// Open connects to PostgreSQL, waits while it starts, and applies the pending
// migrations.
func Open(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	poolConfig, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, fmt.Errorf("DATABASE_URL is not valid: %w", err)
	}
	// The events have a partition for each day, so their queries look expensive
	// to PostgreSQL. It would compile each one for up to 20 seconds, to then run
	// it in some milliseconds.
	poolConfig.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		_, err := conn.Exec(ctx, "set jit = off")
		return err
	}
	// The default of pgx is 4 on a small server. The scheduled work alone can
	// use more at the same time, and then requests wait.
	if !strings.Contains(databaseURL, "pool_max_conns") {
		poolConfig.MaxConns = max(poolConfig.MaxConns, 10)
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		return nil, err
	}
	if err := waitUntilReady(ctx, pool); err != nil {
		pool.Close()
		return nil, err
	}
	if err := migrate(ctx, pool); err != nil {
		pool.Close()
		return nil, err
	}
	// Claim the upgrade once. A crash rolls back both the claim and the insert.
	if _, err := pool.Exec(ctx, `
		with claimed as (delete from environment_backfill returning pending)
		insert into project_environments (project_id, name)
		select distinct i.project_id, t.value from issue_tags t join issues i on i.id = t.issue_id
		where exists (select from claimed) and t.key = 'environment' and t.value <> ''
		order by 1, 2 on conflict do nothing`); err != nil {
		pool.Close()
		return nil, fmt.Errorf("backfill environments: %w", err)
	}
	return pool, nil
}

// Health opens a separate connection for health checks. With the shared pool, a
// server that is only busy would report that the database is unavailable.
func Health(ctx context.Context, pool *pgxpool.Pool) (*pgxpool.Pool, error) {
	config := pool.Config()
	config.MaxConns, config.MinConns, config.MinIdleConns = 1, 0, 0
	return pgxpool.NewWithConfig(ctx, config)
}

func waitUntilReady(ctx context.Context, pool *pgxpool.Pool) error {
	limit, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	for attempt := 0; ; attempt++ {
		// A host that never answers must not take longer than the limit.
		err := pool.Ping(limit)
		if err == nil {
			return nil
		}
		// 57P03 means that the server is starting. Every other answer from the
		// server, such as a wrong password, needs the operator.
		var answer *pgconn.PgError
		if errors.As(err, &answer) && answer.Code != "57P03" {
			return fmt.Errorf("PostgreSQL rejected DATABASE_URL: %s. Check its user, password, and database name", answer.Message)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if limit.Err() != nil {
			return fmt.Errorf("cannot connect to PostgreSQL. Check the host and port in DATABASE_URL, and that the database is running: %w", err)
		}
		if attempt == 0 {
			slog.Info("waiting for PostgreSQL")
		}
		select {
		case <-limit.Done():
		case <-time.After(time.Second):
		}
	}
}

type migration struct {
	version int
	name    string
	sql     string
}

func readMigrations() ([]migration, error) {
	names, err := fs.Glob(migrations, "migrations/*.sql")
	if err != nil {
		return nil, err
	}
	sort.Strings(names)
	var all []migration
	for _, path := range names {
		name := strings.TrimSuffix(strings.TrimPrefix(path, "migrations/"), ".sql")
		number, _, _ := strings.Cut(name, "_")
		version, err := strconv.Atoi(number)
		if err != nil {
			return nil, fmt.Errorf("migration %s has no number", name)
		}
		content, err := migrations.ReadFile(path)
		if err != nil {
			return nil, err
		}
		all = append(all, migration{version, name, string(content)})
	}
	return all, nil
}

// ownTables lists every table outside the PostgreSQL system schemas. Partitions
// belong to their parent, and extension tables belong to the extension.
const ownTables = `
	select n.nspname || '.' || c.relname
	from pg_class c join pg_namespace n on n.oid = c.relnamespace
	where c.relkind in ('r', 'p', 'f') and not c.relispartition
	  and n.nspname not like 'pg\_%' and n.nspname <> 'information_schema'
	  and not exists (select from pg_depend d
	    where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
	order by 1`

// migrate applies all pending migrations in one transaction. The lock makes
// replicas that start at the same time wait for each other.
func migrate(ctx context.Context, pool *pgxpool.Pool) error {
	pending, err := readMigrations()
	if err != nil {
		return err
	}
	// An older writer can take table locks in a different order from the
	// pending DDL. Only retry a deadlock victim: PostgreSQL has aborted
	// the entire transaction, including its migration records and lock.
	for attempt := 1; ; attempt++ {
		err := applyMigrations(ctx, pool, pending)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "40P01" || attempt == 3 {
			return err
		}
		slog.Warn("retrying schema upgrade after deadlock", "attempt", attempt)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func applyMigrations(ctx context.Context, pool *pgxpool.Pool, pending []migration) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock($1)", int64(migrationLock)); err != nil {
			return err
		}
		var serverVersion int
		if err := tx.QueryRow(ctx, "select current_setting('server_version_num')::int / 10000").Scan(&serverVersion); err != nil {
			return err
		}
		if serverVersion < minimumVersion {
			return fmt.Errorf("PostgreSQL %d is not supported. Use PostgreSQL %d or later", serverVersion, minimumVersion)
		}

		current, known, err := currentState(ctx, tx)
		if err != nil {
			return err
		}
		if err := rejectForeignTables(ctx, tx, known); err != nil {
			return err
		}
		if latest := pending[len(pending)-1].version; current > latest {
			return fmt.Errorf("the database was migrated by a newer version of Failsafe (schema %d, this version knows %d). Run that version or a later one", current, latest)
		}

		for _, m := range pending {
			if m.version <= current {
				continue
			}
			if _, err := tx.Exec(ctx, m.sql); err != nil {
				return fmt.Errorf("migration %s failed, and nothing was changed: %w", m.name, err)
			}
			if _, err := tx.Exec(ctx, "insert into failsafe_migrations (version, name, tables) values ($1, $2, array("+ownTables+"))", m.version, m.name); err != nil {
				return err
			}
			slog.Info("applied migration", "name", m.name)
		}
		return nil
	})
}

// currentState returns the applied version and the tables that Failsafe created.
func currentState(ctx context.Context, tx pgx.Tx) (version int, tables []string, err error) {
	var exists bool
	if err := tx.QueryRow(ctx, "select to_regclass('failsafe_migrations') is not null").Scan(&exists); err != nil {
		return 0, nil, err
	}
	if !exists {
		return 0, nil, nil
	}
	err = tx.QueryRow(ctx, "select version, tables from failsafe_migrations order by version desc limit 1").Scan(&version, &tables)
	return version, tables, err
}

func rejectForeignTables(ctx context.Context, tx pgx.Tx, known []string) error {
	var foreign []string
	err := tx.QueryRow(ctx, "select coalesce(array_agg(t), '{}') from ("+ownTables+") as own(t) where t <> all($1::text[])", append([]string{}, known...)).Scan(&foreign)
	if err != nil {
		return err
	}
	if len(foreign) == 0 {
		return nil
	}
	shown := foreign
	more := ""
	if len(shown) > 5 {
		more = fmt.Sprintf(", and %d more", len(shown)-5)
		shown = shown[:5]
	}
	return fmt.Errorf("the database in DATABASE_URL contains tables that Failsafe did not create: %s%s. Nothing was changed. Use an empty database that only Failsafe uses", strings.Join(shown, ", "), more)
}
