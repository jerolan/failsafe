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
- GET `{id}/checks/` returns up to 60 results by default, newest first. Add `?is_change=true` for state changes.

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

## Read check history

Open a monitor in **Uptime**. The strip shows the last 60 attempts, oldest first: ✓ succeeded, × failed, ? has no result yet or was interrupted. Select 24 hours, 7 days or 90 days. The percentage counts successful attempts among known results, including failures before confirmation. The mean includes every measured duration, including failed requests. An empty period has no checks; a period with only unknown attempts has no percentage or mean. Bars show hourly means (daily for 90 days), aligned to UTC. The first and last bars can cover part of an hour or day.

Choose **Changes only** to see when the monitor first reached a known state and when it switched between up and down. This filters the table. The chart and totals still describe all checks in the selected period. **Next** opens older results. **Previous** returns to newer ones.

On the checks API, use `limit=1` through `100` and follow `Link` as on the monitors list. Omit `is_change` for all results, use `true` for changes or `false` for unchanged attempts. `days=1`, `7` or `90` restricts the window. `summary=1` returns an object with `items`, `previous`, `next`, `total`, `unknown`, `successPercent`, `meanMs` and `buckets` (default 90 days). Each bucket has a UTC `start`, counts and a nullable `meanMs`. Without `summary=1` the response stays an array. Cursors identify a timestamp boundary; retention and new checks can change the available pages.

## Receive downtime alerts

Link the monitor to a project. Open **Alerts**, create or edit a rule for that project and select **Also notify when linked monitors go down or recover**. Choose recipients and save. Leave Environments empty for every monitor, including those without an environment. Otherwise the monitor needs an exact environment match. The event count and minutes apply only to ordinary issues.

A confirmed outage opens one issue. Recovery resolves it. Each transition queues one notification per matching rule and recipient. The first healthy result stays silent. Organization-only monitors record history without opening issues. Editing or deleting a monitor retires its open incident without sending a recovery message. Keep secrets out of monitor names: messages include the name, project, environment, monitor link and a short failure reason. They omit target URLs and response bodies. Delivery is at least once: use `Failsafe-Delivery` to deduplicate webhook retries after an interrupted attempt.

## Compatibility and measurement

A live GlitchTip 7.0.0 capture after three successful heartbeat POSTs returned a newest-first array of three checks, one change, two unchanged checks and one result with `limit=1`. All responses included `Link`. Failsafe uses the same counts and array shape. A successful attempt has reason code `0` here (GlitchTip returned `null`). Check timestamps can include microseconds. `summary=1` and its period-wide statistics are Failsafe extensions. Sentry's default three failures and one recovery determine incident transitions. The chart measures one installation, without regional probes.

Run `MEASURE_HISTORY=1 npx playwright test --no-deps monitor-capacity.spec.ts -g 'history and response'` in `e2e/` on a dedicated machine. It seeds 100 monitors with 90 days of one-minute checks, then measures 30 HTTP reads per cell with the cursor halfway through each period. The chart request includes a page of all checks. The concurrent run sends error envelopes sequentially while reading. Times include reading and decoding JSON. They exclude browser rendering.

| Period | Chart p95, ms | All checks p95, ms | Changes p95, ms |
| --- | ---: | ---: | ---: |
| 24 hours | 71.4 / 18.0 | 3.5 / 10.4 | 10.0 / 12.6 |
| 7 days | 16.0 / 18.9 | 8.0 / 8.1 | 53.4 / 9.9 |
| 90 days | 26.5 / 14.1 | 13.8 / 8.5 | 14.9 / 12.3 |

Each pair is idle / concurrent ingestion on the 4-CPU, 8 GiB test host with PostgreSQL 18 on tmpfs and fsync disabled. The concurrent phase started after the idle phase warmed the database. These figures cover synthetic history with hourly totals. Existing monitors read history from before the first complete hour after upgrade directly until it expires. Disk-backed cold reads, a sustained ingestion rate and live dispatch of 100 probes were outside this measurement.

## Rolling upgrades

Start the new image while the old replicas are still running. After migration, both versions can finish checks. A confirmed change by an old replica waits in PostgreSQL until a new replica applies it. If only old replicas are running, checks continue but incident processing and uptime delivery wait. Keep a new replica running until the rollout finishes. The previous version cannot start again on a database with a newer schema.

The new image processes pending changes for each monitor in check order. It uses the alert rules and recipients in effect when it processes the changes. Delivery attempts can overlap or retry, so receivers can see messages out of order. A monitor edit discards pending changes from its previous configuration. Avoid changing monitors or rules through the previous UI during rollout. Checks already completed before the migration contribute to the chart but do not generate retrospective outages.

## Share a status page

In **Uptime → Status pages**, enter a page name and choose **Create private page**. Select services, **Save selection**, then **Preview**. Review the title and monitor names for sensitive information. Anyone with the address can read those names, the confirmed state (Up, Down or Unknown) and the time of the last change after you choose **Publish**. Changes to a published monitor's name are public too.

Share `/status-pages/{organization-slug}/{page-slug}/`. **Unpublish** restores member-only access. A private preview requires access to every selected project. Admins and higher can manage pages they can see. Deleting a monitor removes it from every page. Each request reads current data from PostgreSQL. Keep reverse proxy caching disabled for this path. Revocation cannot erase a copy someone has already viewed.

For tokens, use `GET /api/0/organizations/{org}/status-pages/` with `org:read`, or `POST` with `project:write` and `{"name":"Shop health"}`. The name generates a unique slug within the organization. Pages default to private. `PUT /api/0/organizations/{org}/status-pages/shop-health/` accepts `{"monitors":[12,34]}` to replace the selection or `{"isPublic":true}` to publish (`false` to revoke). Use numeric IDs from the monitors API. An empty array clears the selection. Unlike GlitchTip 7, management responses include only monitor IDs, names, states and change times. The HTML uses no shared cache, so changes apply on the next request through any replica.

## Heartbeats

Choose **Heartbeat** for a job that can send an empty POST after each successful run. Set the interval longer than the longest normal gap between successes. Monitoring begins when you save. Choose **Generate heartbeat URL**, copy it into your job's secret store, then hide it. Use HTTPS. Exclude `/api/0/organizations/*/heartbeat_check/*` from proxy access logs and tracing. Never paste the URL into a browser or ticket.

A writer can generate or replace the URL with `POST /api/0/organizations/{org}/monitors/{id}/rotate/` (`project:write`). The response shows `heartbeatEndpoint` once. Rotation immediately invalidates the previous URL without moving the deadline. Changing type or deleting the monitor revokes it. Unlike GlitchTip 7, the monitor list and detail omit the usable credential. Failsafe stores only a digest.

POST to `/api/0/organizations/{slug}/heartbeat_check/{uuid}/` without credentials. Expect 200 and a check with `start_check`, `is_up` and `reason`, 404 for an invalid address, or 429 after 12 receipts in ten seconds per monitor. Each receipt restarts the interval. At or past the deadline, elapsed intervals count first. Like Sentry, Failsafe dates misses at the expected time and keeps `lastReceipt` separate. GlitchTip can count a previous miss as activity. Failsafe never does.

Replicas sample coverage every 100 ms. A gap above 500 ms interrupts observation. Intersecting windows are unknown and leave the confirmed state and streak unchanged. Extended downtime is summarized at the last elapsed blind deadline. Shorter interruptions may go undetected. Keep heartbeat traffic on upgraded replicas during rollout.

## Scheduled jobs

In **Uptime → Create monitor**, choose **Cron**, a project, a job slug and an environment. Use the same slug and environment in your SDK. Each environment has its own history, state, mute switch and downtime issue. The schedule, thresholds and disable switch apply to every environment of the project and slug. Saving shows the next five runs in your browser's time zone.

Choose an interval (minute through year) or a five-field crontab such as `0 9 * * MON-FRI`. Use an IANA time zone, for example `America/New_York`. Minute and hour intervals measure elapsed time. Longer intervals follow local calendar dates and skip nonexistent dates such as February 31. A fixed daily time in a daylight saving gap runs at the next real minute; a repeated hour fires that fixed time once.

A start is **Missed** after the start margin (default one minute). An unfinished run is **Timed out** after the maximum runtime (default 30 minutes). A late completion can add the duration without clearing the timeout. A period without continuous server observation produces an unknown result. Mute keeps recording checks and suppresses incident notifications. Disable stops check-ins and deadline processing. Re-enable before sending a new start.

### Send check-ins

Point a Sentry SDK already instrumented for cron at the project DSN. Send `in_progress` and finish with `ok` or `error`, using the same check-in ID. Use distinct IDs for overlapping runs. With no ID, a finish closes the newest open run. Duration is in seconds. An SDK can supply `monitor_config` to create a job or replace its shared schedule. Omit it to preserve settings. Example envelope item body:

```json
{"monitor_slug":"ledger","environment":"production","status":"in_progress","monitor_config":{"schedule":{"type":"interval","value":2,"unit":"hour"},"timezone":"UTC","checkin_margin":3,"max_runtime":15,"failure_issue_threshold":2,"recovery_threshold":1}}
```

Avoid losing the first result of a fast job by creating the monitor before its first run. If the finish arrives before the initial configuration, Failsafe checks again after 100 ms when the finish includes a check-in ID. If the monitor is still missing, resend the finish with the same ID after configuration. A late start cannot reopen a completed run.

For HTTP, send GET or POST to `/api/{project_id}/cron/{slug}/?status=ok` with `Authorization: Bearer {DSN public key}`. Optional query fields: `environment`, `duration`, `check_in_id`. JSON requests use the envelope item body above; the path determines the slug. The legacy `/{slug}/{key}/` form also works. Redact paths and queries in proxy logs. Never put a management token in a check-in URL.

HTTP 202 (envelope 200) acknowledges receipt. Verify persistence in Uptime: an unknown job without configuration, a disabled job, an invalid check-in or messages beyond six per UTC minute per project, slug and environment can be discarded. Starts and finishes count separately. Up to 1,000 environments per job. The DSN cannot change recipients or configure outbound checks.

GlitchTip 7 ignores `check_in`. Failsafe extends the existing monitors API: use `monitorType: "Cron"`, `name`, `project` (string ID), `slug`, `environment` (defaults to `production`), `cron` (the configuration above), `muted` and `disabled`. Read with `org:read`; manage with `project:write`. Delete removes that environment's history. An SDK sending configuration can recreate it. During rolling upgrades route check-ins to current replicas: earlier images can accept and discard envelopes.
