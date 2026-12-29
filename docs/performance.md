# Find transactions

Enable tracing in a Sentry SDK. Failsafe accepts `transaction` items with child spans and `span` items in the v2 JSON container. Use the DSN from **Projects**. For example, set `traces_sample_rate=1.0` in Python SDK 1.x to report every transaction during development. Current JavaScript and Python SDKs can stream spans. A segment root appears here as one transaction, even if children arrive first or the SDK also sends a transaction. Child spans have no separate page yet.

Open **Performance** in your organization. The initial view groups the last 14 days by project, transaction name, operation and HTTP method. Select an interval and order the groups by average duration, percentile, count or failure rate. For example, order by p95 to find operations with slow outliers. Select a name to see the matching individual transactions, or **Individual transactions** to see all matching operations.

Filter by project, a case-insensitive part of the name, or exact environment, operation and status. Select **Apply**. Order by start time or duration. The address preserves your choices, including the page. A shared link shows only projects the reader can open.

Durations are milliseconds from the SDK start and end timestamps. Hover over a relative time for the exact start. Counts include only observed transactions. A retry with the same project and event ID counts once while retained. A transaction never creates an issue or an alert.

## Privacy and retention

Each span keeps its trace, parent and segment identifiers, timing, operation, category, status and grouped description. Failsafe drops arbitrary attributes, the raw request, client IP and user. SQL literals and lists become placeholders. HTTP descriptions omit paths and queries. Cache commands lose their keys. Project scrubbing applies to the summary before storage. URL names lose query strings and fragments, and variable identifiers become `*`. Prefer route templates for names. Common probes such as `/healthz` and `/ready` are dropped before they use quota. To keep them, clear **Ignore health check transactions** in the project privacy settings.

The server commits a row before it acknowledges a stored transaction. It expires complete UTC receipt days at startup and hourly. `PERFORMANCE_RETENTION_DAYS` defaults to 30 and cannot extend `RETENTION_DAYS`. Project deletion also deletes transactions. During a rolling upgrade, only new receivers store transactions. Route tracing traffic to new replicas before enabling tracing.

## Reading group statistics

The interval includes transactions started at or after the start and before the end. The average and the interpolated percentiles use every stored duration in that interval. For example, p50 is the median. Failure rate is the percentage of transactions whose status is anything other than `ok`, `cancelled` or `unknown`. When a trace reports an SDK sample rate below 1, Performance warns about sampling. An SDK can omit this information. Failsafe never scales counts up to estimate missing transactions.

With an `event:read` bearer token, request `GET /api/0/organizations/{org}/transaction-groups/` or append `{id}/` for one group. Supply `start` and `end` as UTC timestamps or relative times such as `now-30d` and `now`. Filter with repeated `project` IDs and a case-insensitive `query`. Sort by `created`, `count` or `avg_duration`, prefixing `-` for descending order (default `-avg_duration`). Set `per_page` from 1 to 100 and follow the `Link` header for the next page.

## How the monthly view stays exact

Hourly maintenance packs each completed UTC receipt day into one array of durations per group, with the earliest and latest start, failure count and sampling flag. If the requested interval covers every start in a pack, PostgreSQL can read the array instead of fetching individual rows. It computes percentiles across the combined durations. A partial day, a missing pack, or an environment or status filter uses individual rows. A write crossing midnight invalidates the affected pack. Expiring a receipt partition removes its packs in the same transaction.

`e2e/load.ts` exercises the 30-day view with one million transactions in 200 groups alongside error and transaction ingestion. It measures the HTTP response including the body and requires p95 below one second in each phase. It also checks the individual list and the existing issue pages.
