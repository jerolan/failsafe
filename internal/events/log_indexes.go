package events

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/jerolan/failsafe/internal/schedule"
)

// schedule.Every holds the replica lock on this connection. A cancelled
// concurrent build can leave an invalid index that IF NOT EXISTS would skip.
func IndexLogs(ctx context.Context, db schedule.DB) (result error) {
	rows, err := db.Query(ctx, `select c.relname,kind,i.indexrelid is not null
		from pg_inherits h join pg_class c on c.oid=h.inhrelid
		cross join (values ('attributes'),('body')) k(kind)
		left join pg_index i on i.indrelid=c.oid and i.indexrelid=to_regclass(c.relname||'_'||kind||'_gin')
		where h.inhparent='logs'::regclass and c.relname ~ '^logs_[0-9]{8}$'
		and c.relname < 'logs_'||to_char(now() at time zone 'UTC','YYYYMMDD')
		and (kind='attributes' or exists(select from pg_opclass where opcname='gin_trgm_ops' and pg_opclass_is_visible(oid)))
		and i.indisvalid is not true order by c.relname desc`)
	if err != nil {
		return err
	}
	type build struct {
		Table, Kind string
		Exists      bool
	}
	pending, err := pgx.CollectRows(rows, pgx.RowToStructByPos[build])
	if err != nil {
		return err
	}
	if len(pending) == 0 {
		return nil
	}
	// Concurrent builds run outside transactions. Restore the session setting
	// even when shutdown cancels the build.
	if _, err := db.Exec(ctx, "set lock_timeout='3s'"); err != nil {
		return err
	}
	defer func() {
		reset, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_, err := db.Exec(reset, "reset lock_timeout")
		result = errors.Join(result, err)
	}()
	for _, b := range pending {
		if ctx.Err() != nil {
			return errors.Join(result, ctx.Err())
		}
		name := b.Table + "_" + b.Kind + "_gin"
		if b.Exists {
			if _, err := db.Exec(ctx, "drop index concurrently if exists "+name); err != nil {
				result = errors.Join(result, err)
				continue
			}
		}
		expression := "attributes jsonb_path_ops"
		if b.Kind == "body" {
			expression = "body gin_trgm_ops"
		}
		if _, err := db.Exec(ctx, "create index concurrently "+name+" on "+b.Table+" using gin ("+expression+")"); err != nil {
			// Retention may have dropped this leaf since the inventory query.
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "42P01" {
				continue
			}
			result = errors.Join(result, err)
		}
	}
	return result
}
