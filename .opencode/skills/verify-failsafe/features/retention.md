# Expired data

Failsafe deletes events that are older than `RETENTION_DAYS` (default 90), at the start and then each hour. An issue goes with its last event, as in Sentry. An issue that stays keeps its total count, but its tags and trends come only from the events that remain.

`LOGS_RETENTION_DAYS` defaults to 30. The shorter of this setting and `RETENTION_DAYS` controls log retention. Run `npx playwright test logs.spec.ts` in `e2e/` to check expiry and late arrivals.

## Drive

Time cannot pass in a test, so this feature is the one exception to the rule about tables: move real data to the past, and never create it with SQL.

1. Start with `RETENTION_DAYS=30 instance.sh up`, then `instance.sh setup`. Send two different errors with a real SDK, for example `node sdks.ts node crash "$dsn"` and `node sdks.ts python crash "$dsn"` from `e2e/`, with `dsn=$(instance.sh dsn)`.
2. Move the first issue and its events 33 days back. The number of the first issue is 1 on a new instance. `e2e/tests/retention.spec.ts` also moves tags, files, and releases:

   ```sh
   docker exec -i "$(docker ps -q -f name=failsafe-verify-default-postgres)" psql -U failsafe -d failsafe <<'SQL'
   select format('create table events_%s partition of events for values from (%L) to (%L)', to_char(d, 'YYYYMMDD'), d, d + 1)
   from (select (now() at time zone 'utc')::date - 33 as d) \gexec
   update events set day = day - 33, received_at = received_at - interval '33 days' where issue_id = 1;
   update issues set first_seen = first_seen - interval '33 days', last_seen = last_seen - interval '33 days' where id = 1;
   SQL
   ```

3. `instance.sh restart`.

## Expect

- `instance.sh logs` shows one `deleted expired data` line with the partition of that day.
- The first issue is not in the list anymore.
- The page of the second issue shows its event as before.
- After you send the first error again, it is a new issue with 1 event.

## Watch for

- An error `canceling statement due to lock timeout` in the log of PostgreSQL is normal: the cleanup gives way to events. In the log of Failsafe it means that something held a lock for a long time, and the cleanup tries again in one hour.
- The cleanup stops while archived events exist and the archive is not configured.
- `RETENTION_DAYS=0` stops the start with a message.

Automated proof: `e2e/tests/retention.spec.ts`.

## Transactions and spans

`PERFORMANCE_RETENTION_DAYS` defaults to 30. The shorter of this setting and `RETENTION_DAYS` controls individual transactions and spans. Daily summaries follow `RETENTION_DAYS`.

Start a disposable instance with `PERFORMANCE_RETENTION_DAYS=1`. Send the Node and Go [telemetry cases](performance.md). As in `e2e/tests/performance.spec.ts`, move the receipt day of `transactions`, `spans` and `span_days` three days back, then restart. Check that **Individual transactions** is empty and the errors still open.
