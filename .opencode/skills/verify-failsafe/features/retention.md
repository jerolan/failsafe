# Expired data

Failsafe deletes events that are older than `RETENTION_DAYS` (default 90), at the start and then each hour. An issue stays 7 more days after its last events expire.

## Drive

Time cannot pass in a test, so this feature is the one exception to the rule about tables: move real data to the past, and never create it with SQL.

1. Start with `RETENTION_DAYS=30 instance.sh up`, then `instance.sh setup`. Send two different errors with a real SDK, for example `node sdks.ts node crash "$dsn"` and `node sdks.ts python crash "$dsn"` from `e2e/`.
2. Move the first issue and its events 33 days back:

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

- `instance.sh logs` shows one `deleted expired events` line with the partition of that day.
- The page of the first issue opens, keeps its number of events, and says "The events of this issue expired".
- The page of the second issue shows its event as before.
- After you send the first error again, its page shows the new event.
- With 38 days in place of 33, the issue is not in the list anymore.

## Watch for

- An error `canceling statement due to lock timeout` in the log of PostgreSQL is normal: the cleanup gives way to events. In the log of Failsafe it means that something held a lock for a long time, and the cleanup tries again in one hour.
- `RETENTION_DAYS=0` stops the start with a message.

Automated proof: `e2e/tests/retention.spec.ts`.
