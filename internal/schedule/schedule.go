// Package schedule runs periodic work once across all replicas.
package schedule

import (
	"context"
	"errors"
	"hash/fnv"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// DB is what work can use: the connection that holds its lock. If work took
// another connection of the pool, several works could wait for each other.
type DB interface {
	Begin(ctx context.Context) (pgx.Tx, error)
	Query(ctx context.Context, sql string, arguments ...any) (pgx.Rows, error)
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
}

// GaveWay tells if a change stopped because it waited longer than its own
// lock_timeout. Work that runs again soon can leave it for the next run.
func GaveWay(err error) bool {
	var answer *pgconn.PgError
	return errors.As(err, &answer) && answer.Code == "55P03"
}

// Every runs work now and then after each interval, until ctx ends. A database
// lock stops two replicas from doing the same work at the same time. The work
// must accept that another replica did it shortly before.
func Every(ctx context.Context, db *pgxpool.Pool, name string, interval time.Duration, work func(context.Context, DB) error) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if err := locked(ctx, db, name, work); err != nil && ctx.Err() == nil {
			slog.Error("scheduled work failed", "work", name, "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func locked(ctx context.Context, db *pgxpool.Pool, name string, work func(context.Context, DB) error) error {
	conn, err := db.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	hash := fnv.New32a()
	_, _ = hash.Write([]byte(name))
	key := int32(hash.Sum32())
	var ok bool
	if err := conn.QueryRow(ctx, "select pg_try_advisory_lock(7237122, $1)", key).Scan(&ok); err != nil || !ok {
		return err
	}
	defer func() {
		// Without the unlock, the pooled connection would keep the lock.
		unlock, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if _, err := conn.Exec(unlock, "select pg_advisory_unlock(7237122, $1)", key); err != nil {
			_ = conn.Conn().Close(unlock)
		}
	}()
	return work(ctx, conn)
}
