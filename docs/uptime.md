# Uptime

Open **Uptime → Create monitor** as an organization admin, manager or owner. Members can view monitors. A project restricts access to its members; the environment must belong to that project. Leave the project blank for organization-wide monitoring. Deleting the project also deletes its monitors and history. Keep credentials out of targets and expected text: readers can see both.

- GET and empty POST accept any 2xx status unless you enter an exact status. Expected text must occur in the first 2,000,000 decompressed bytes. Use POST only with a service designed to receive repeated checks.
- Ping sends HTTP HEAD. Any final HTTP status means the server responded. TCP Port opens and closes a connection to `host:port` or `[IPv6]:port`.
- The timeout covers DNS, connections, TLS, up to five redirects and the response. A redirect that would repeat a POST fails. The server verifies certificates and checks all resolved addresses before dialing a numeric address. It ignores proxy settings.
- Private networks are blocked by default. `ALLOW_PRIVATE_MONITORS=true` grants monitor writers access to the server's network, including localhost. Keep this off on shared installations. Webhook permissions are independent.

Checks start on save, then run every 1–86,400 seconds (default 60). Timeout is 1–60 seconds (default 5). Three consecutive failures mark a monitor down; one success marks it up. Both thresholds accept 1–100. A pending or interrupted check is unknown and does not affect either streak. Edits restart the state calculation. Recent checks include earlier configurations. The event retention setting applies to complete UTC days of checks.

Each replica runs at most eight checks at once. PostgreSQL reserves up to 32 active claims across replicas. A claim records an unknown check before network I/O. A crash can lose a check; a replacement worker never retries that slot. Slow checks skip elapsed intervals. A restart dispatches at most one overdue check per monitor. Only the current claim can publish its result.

## API

Use a bearer token with `org:read` for GET or `project:write` for changes. Routes under `/api/0/organizations/{org}/monitors/`:

- GET lists monitors. `sort` accepts `created`, `name`, `project` or `status`; prefix with `-` to reverse. Default `-created`.
- POST creates a monitor. GET, PUT and DELETE on `{id}/` read, replace or delete it.
- GET `{id}/checks/` returns the latest 60 results, newest first. Add `?is_change=true` for state changes.

```json
{"name":"Shop","monitorType":"GET","url":"https://shop.example.invalid/","interval":60,"timeout":5,"expectedStatus":200,"expectedBody":"ready","project":"1","environmentID":null,"confirmationThreshold":3,"recoveryThreshold":1}
```

`e2e/reference/monitors.json` records stable fields from the GlitchTip 7.0.0 capture. Failsafe rejects unavailable project IDs instead of silently creating an organization-wide monitor. Validation uses HTTP 400. The default failure threshold is three (GlitchTip: one). An omitted or null expected status accepts 2xx. Responses add `recoveryThreshold`, `detail` and `isChange`; an unknown result has null `isUp`. List pages default to 50 monitors. Use `limit` from 1 to 100 and follow the `previous` and `next` links marked `results="true"` in the `Link` header. Cursors carry the sort value and ID. Changing sort starts a new traversal. Access is checked again on every page.

## Dispatch measurement

`MEASURE_MONITORS=1 npx playwright test --project=all --no-deps monitor-capacity.spec.ts` from `e2e/` runs two replicas with ten local targets per interval. It measures receiver arrival minus the scheduled time, including startup of each check. The first slot runs immediately. In the 2026-12-31 run, all 20 minute checks arrived (p95 lag 83 ms, maximum 84 ms), as did all 130 five-second checks (p95 56 ms, maximum 57 ms). All 61 concurrent event requests succeeded; the slowest took 26 ms. This short run used a local receiver and about one event per second. It gives no upper bound for a busy installation or slow remote services.

## Check history storage

For ten monitors, budget about 215 MiB for 90 days of checks at one-minute intervals, or 2.51 GiB at five-second intervals. These estimates cover the daily PostgreSQL partitions and their indexes. Allow additional space for WAL, backups, and other telemetry.

| Interval | Checks per day | Median size per day | Range over five days |
| --- | ---: | ---: | ---: |
| 60 s | 14,400 | 2.39 MiB | 2.39–2.53 MiB |
| 5 s | 172,800 | 28.51 MiB | 28.51 MiB each day |

The sizing test used PostgreSQL 18 and five synthetic UTC days per interval. Each hour, it inserted pending checks and updated them with results. One minute per hour had HTTP 503 failures. It verified the check, failure, and state change counts and measured each partition after vacuuming. The 90-day estimates multiply the daily median by 90. Actual disk use depends on failure patterns and how PostgreSQL reuses space.

## Share a status page

In **Uptime → Status pages**, enter a page name and choose **Create private page**. Select services, **Save selection**, then **Preview**. Review the title and monitor names for sensitive information. Anyone with the address can read those names, the confirmed state (Up, Down or Unknown) and the time of the last change after you choose **Publish**. Changes to a published monitor's name are public too.

Share `/status-pages/{organization-slug}/{page-slug}/`. **Unpublish** restores member-only access. A private preview requires access to every selected project. Admins and higher can manage pages they can see. Deleting a monitor removes it from every page. Each request reads current data from PostgreSQL. Keep reverse proxy caching disabled for this path. Revocation cannot erase a copy someone has already viewed.

For tokens, use `GET /api/0/organizations/{org}/status-pages/` with `org:read`, or `POST` with `project:write` and `{"name":"Shop health"}`. The name generates a unique slug within the organization. Pages default to private. `PUT /api/0/organizations/{org}/status-pages/shop-health/` accepts `{"monitors":[12,34]}` to replace the selection or `{"isPublic":true}` to publish (`false` to revoke). Use numeric IDs from the monitors API. An empty array clears the selection. Unlike GlitchTip 7, management responses include only monitor IDs, names, states and change times. The HTML uses no shared cache, so changes apply on the next request through any replica.
