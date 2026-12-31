# Find transactions

Enable tracing in a Sentry SDK. Failsafe accepts `transaction` items with child spans and `span` items in the v2 JSON container. Use the DSN from **Projects**. For example, set `traces_sample_rate=1.0` in Python SDK 1.x to report every transaction during development. Current JavaScript and Python SDKs can stream spans. A segment root appears here as one transaction, even if children arrive first or the SDK also sends a transaction.

Open **Performance** in your organization. The initial view groups the last 14 days by project, transaction name, operation and HTTP method. Select an interval and order the groups by average duration, percentile, count or failure rate. For example, order by p95 to find operations with slow outliers. Select a name to see the matching individual transactions, or **Individual transactions** to see all matching operations.

Filter by project, a case-insensitive part of the name, or exact environment, operation and status. Select **Apply**. Order by start time or duration. The address preserves your choices, including the page. A shared link shows only projects the reader can open.

Durations are milliseconds from the SDK start and end timestamps. Hover over a relative time for the exact start. Counts include only observed transactions. A retry with the same project and event ID counts once while retained. A transaction never creates an issue or an alert.

## Privacy and retention

Each span keeps its trace, parent and segment identifiers, timing, operation, category, status and grouped description. Failsafe drops arbitrary attributes, the raw request, client IP and user. SQL literals and lists become placeholders. HTTP descriptions omit paths and queries. Cache commands lose their keys. Project scrubbing applies to the summary before storage. URL names lose query strings and fragments, and variable identifiers become `*`. Prefer route templates for names. Common probes such as `/healthz` and `/ready` are dropped before they use quota. To keep them, clear **Ignore health check transactions** in the project privacy settings.

The server commits a row before it acknowledges a stored transaction. It expires complete UTC receipt days at startup and hourly. `PERFORMANCE_RETENTION_DAYS` defaults to 30 and cannot extend `RETENTION_DAYS`. Spans follow the same retention and project deletion rules. Within a project, retries with the same trace and span IDs count once while retained. During a rolling upgrade from the transaction-only receiver, either version can store a transaction summary. Only new receivers store spans. Retrying a transaction already accepted by the old version does not backfill spans. Route tracing traffic to new replicas for complete traces.

## SQL groups

Failsafe hashes the full normalized operation and keeps up to 200 characters for display. For long SELECT lists it shows `SELECT ..` so the table and predicates remain visible. Changing the projection still changes the group. Literal arguments, parameter names, list lengths, comments and savepoint names do not identify a group.

Set `db.system.name` (or `db.system`) correctly. MySQL and MariaDB treat double quotes as string delimiters here. For other or unknown systems, double quotes denote identifiers, as in PostgreSQL. A client that sends double-quoted strings without declaring MySQL can therefore expose those strings as identifiers. Use bound parameters. Backticks and SQL Server brackets denote identifiers.

The health check filter checks each streamed span's `sentry.segment.name`, including children delivered before the root. A child without that attribute cannot inherit a filter decision from a different request.

## Reading group statistics

The interval includes transactions started at or after the start and before the end. The average and the interpolated percentiles use every stored duration in that interval. For example, p50 is the median. Failure rate is the percentage of transactions whose status is anything other than `ok`, `cancelled` or `unknown`. When a trace reports an SDK sample rate below 1, Performance warns about sampling. An SDK can omit this information. Failsafe never scales counts up to estimate missing transactions.

With an `event:read` bearer token, request `GET /api/0/organizations/{org}/transaction-groups/` or append `{id}/` for one group. Supply `start` and `end` as UTC timestamps or relative times such as `now-30d` and `now`. Filter with repeated `project` IDs and a case-insensitive `query`. Sort by `created`, `count` or `avg_duration`, prefixing `-` for descending order (default `-avg_duration`). Set `per_page` from 1 to 100 and follow the `Link` header for the next page.

## How the monthly view stays exact

Hourly maintenance packs each completed UTC receipt day by project, environment and status. Each observation keeps its group ID, start time, duration and sampling flag. The server reads each day once, selects the requested start times and interpolates percentiles across all matching durations. For an open day, each write also saves the samples in a separate chunk. Maintenance replaces the chunks with the daily summary. If a day already contained transactions at upgrade or a late write invalidates its summary, the server reads individual rows until maintenance packs that day. Packed transactions and query summaries follow `RETENTION_DAYS` (90 by default), even after the detail expires.

`e2e/load.ts` exercises the 30-day view with one million transactions in 5,000 groups alongside error and transaction ingestion. It measures the HTTP response including the body and requires p95 below one second in each phase. It also checks the individual list and the existing issue pages.

After each phase, the test prints how long the disk finished no writes. Every commit waits during such a pause, so check that line before you look for a slow query. The limits apply all the same. On Linux in a virtual machine, a pause can come from the disk of the host.

## Inspect one transaction

Select a name in **Individual transactions**. The waterfall starts with the transaction. Each row gives the nesting level, operation, description, start offset in milliseconds, duration and status. Use the page buttons to move through 50 rows at a time. The level remains visible even when indentation stops increasing on a deep stack.

A negative start means the span started before the transaction according to the SDK clocks. The timeline expands to include early and late spans. Missing parents and cycles are marked and shown separately. The page includes up to 20,000 children from the same project, trace and segment, ordered by start before nesting. A summary can survive even when span quota excluded its children.

**Time by operation** measures the portion of the transaction covered by each child operation. Two SQL spans running from 300 to 500 ms and 400 to 600 ms cover 300 ms together. A concurrent HTTP operation gets its own time, so shares can add up to more than 100%. Time outside the transaction does not count.

Under **Errors in this trace**, follow a link to the exact event. Its **Transactions in this trace** section links back. Each direction lists up to 100 matches across projects you can open in this organization. Errors received by older versions have no trace index entry. You can follow links from those errors once the transaction index catches up, but they won't appear on the transaction page.

## Follow a request across services

Select **View trace** on a transaction or on an error with a trace ID. Reload to include late arrivals. A streamed span can appear before its transaction. Follow a transaction or error name to open its details.

The waterfall shows parents before children. Roots and siblings follow start time. Errors use SDK timestamps. Missing or invalid times and timestamps more than one minute in the future use receipt time. Offsets start at the earliest visible part, without adjusting service clocks. The page shows up to 20,000 visible parts, 50 at a time.

An unavailable parent or a service outside your project access can leave a gap. Both show the same notice. Trace IDs only connect projects in the current organization.

## Upgrading the trace index

After migration 0052, one replica builds a replacement primary key on `trace_links` while ingestion continues. Allow disk space for a second index during the build. The key starts with the UTC receipt day so new links touch only today's part of the index. A trace lookup checks each stored receipt day. Existing links stay in place.

The final switch needs an exclusive table lock. If it cannot acquire the lock within 200 ms, the scheduler retries at the next minute. After an interruption it reuses a completed index or rebuilds an incomplete one. Check `select pg_get_indexdef('trace_links_pkey'::regclass)` for `(day, trace_id, is_error, project_id, event_id)` to confirm the switch.

## Find a slowdown

On **Performance**, choose **Trend and queries** beside a transaction group. Compare daily average duration with the number of transactions. Dates are UTC. The vertical lines mark finalized releases and completed deploys for the project. Expand **Daily values** for the numbers and marker names.

**Slow queries** starts with the most total database time. Choose **Average duration** for expensive individual calls or **Count** for frequent ones. Time spent is the sum of stored span durations, including concurrent calls. Select a query to open an example waterfall. After the transaction expires the query remains as text.

The interval applies to transaction starts in the chart and span starts in the ranking. A query belongs to its segment's transaction group, including when the child arrives first. Packing uses UTC receipt days and keeps exact timestamps and durations for partial intervals and p95. A missing day reads from span detail until the next maintenance run.

With `event:read`, append `{id}/trend/` or `{id}/spans/` to the transaction group URL. Both default to seven days and accept `start` and `end`. The ranking accepts `order=total`, `order=average` or `order=count`. Run `node query-load.ts` in `e2e/` to compare 25 HTTP reads against PostgreSQL over ten million children.

## Investigate query findings

Open **Performance → Query findings**. Choose a project or compare all projects you can see. The list shows up to 100 query groups ranked by finding count. A run of six repeated queries counts as one finding. Select the SQL or an example to open the transaction. Choose a finding above the waterfall to jump to the affected rows and see the parent and source query when available.

- **Slow query**: a complete `SELECT` lasting at least one second. The same operation and query appear once per transaction.
- **N+1**: a different source query followed by at least five matching queries with the same parent. Their combined time must reach 50 ms. Overlapping time counts once. Cached queries do not count. A loop that puts different literal IDs in the SQL text does **not** match, even when the displayed SQL looks identical. Use parameterized queries to preserve a consistent description.
- **Repeated pattern**: two to eight operations, including a database query, repeated at least three times under a common ancestor within three levels. The pattern must take at least 50 ms, including at least 5% in database calls. These findings also appear under N+1.

Classic transactions are evaluated on receipt. For streamed spans, allow ten seconds after the latest span when the segment root is present. Without a root the server waits sixty seconds and leaves the segment off the list. Later arrivals trigger a new evaluation. Refresh the page to see changes. Findings start with the upgraded receiver and never create issues or send alerts.

By default, counts cover 90 days of receipts. Up to three examples link to retained transactions. When detail expires (30 days by default), the count remains and the link disappears. Failsafe removes literal values from SQL for display. Streamed database spans retain a keyed comparison token and classification flags so the worker can compare descriptions without storing the original SQL.

Failsafe evaluates streamed segments with up to 20,000 spans, including the root. If another span takes the segment over that limit, the waterfall retains the spans and the worker removes any earlier findings. Evaluating a partial tree could make unrelated queries look consecutive. A failed evaluation is retried after one minute while other segments continue.
