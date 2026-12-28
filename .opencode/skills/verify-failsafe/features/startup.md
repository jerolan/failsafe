# Start, migrate, and stop

An operator starts the image with a PostgreSQL address. Failsafe prepares the database, serves the UI, and reports its health.

## Sub-features

- Start on an empty database.
- Migrate an existing database once, also with several replicas.
- Upgrade from an older published image, and start on a restored backup, with the same data.
- Refuse a database with tables of another application, and name each wrong setting.
- Refuse a schema that is newer than the image, and PostgreSQL before version 16.
- Refuse an incomplete [archive](archive.md) configuration.
- Report health at `/healthz`: 200, or 503 while the database does not answer.
- Finish the requests in progress on SIGTERM, for up to 20 seconds.

## How to get to it (user POV)

The operator runs `docker run` or `docker compose up`, then opens `FAILSAFE_URL`.

## Driving it with instance.sh and Docker

1. `instance.sh up` on a new instance. The log shows one `applied migration` line for each migration, and then `ready`.
2. `instance.sh restart`. The log shows `ready` again, and no new `applied migration` line.
3. Open the URL in the browser. The page loads.
4. Refusal: `docker run --rm failsafe:dev` stops with exit code 1 and names `DATABASE_URL`.
5. Upgrade: `FAILSAFE_IMAGE=ghcr.io/jerolan/failsafe:<older SHA> instance.sh up`, send an event, then `instance.sh up`. The issue, the login, and the DSN still work.
6. Backup: run the commands of the README in the instance, and compare the issues before and after.
7. Automated proof for replicas, upgrades, and foreign tables: `cd e2e && npx playwright test startup`.

## Gotchas

- `/healthz` also returns the version. It is the Git commit in published images and `dev` in local ones.
- The server waits up to 60 seconds for a database that does not answer. A wrong password stops it immediately.
- Without `FAILSAFE_URL`, the server logs a warning and uses `http://localhost:<PORT>`.
- Docker picks a new host port after a restart when the port is not fixed. `instance.sh` fixes it.

A backup of the database does not contain archived events. Restore the archive too, and open an archived event after each restore. Without it, `/healthz` still answers 200, but archived events answer 503 and the cleanup of old events stops.

For a rolling upgrade, pull `ghcr.io/jerolan/failsafe:main`, then run
`npx playwright test sourcemaps.spec.ts -g 'upgrade the published image'` in `e2e`
with `FAILSAFE_IMAGE` set to the candidate. Set `FAILSAFE_PUBLISHED_IMAGE` to a
published SHA tag to repeat a particular upgrade.
