# Find transactions

Enable tracing in a Sentry SDK. Failsafe accepts `transaction` items with child spans and `span` items in the v2 JSON container. Use the DSN from **Projects**. For example, set `traces_sample_rate=1.0` in Python SDK 1.x to report every transaction during development. Current JavaScript and Python SDKs can stream spans. A segment root appears here as one transaction, even if children arrive first or the SDK also sends a transaction. Child spans have no separate page yet.

Open **Performance** in your organization. Filter by project, a case-insensitive part of the name, or exact environment, operation and status. Select **Apply**. Order by start time or duration. The address preserves your choices, including the page. A shared link shows only projects the reader can open.

Durations are milliseconds from the SDK start and end timestamps. Hover over a relative time for the exact start. Counts include only observed transactions. A retry with the same project and event ID counts once while retained. A transaction never creates an issue or an alert.

## Privacy and retention

Each span keeps its trace, parent and segment identifiers, timing, operation, category, status and grouped description. Failsafe drops arbitrary attributes, the raw request, client IP and user. SQL literals and lists become placeholders. HTTP descriptions omit paths and queries. Cache commands lose their keys. Project scrubbing applies to the summary before storage. URL names lose query strings and fragments, and variable identifiers become `*`. Prefer route templates for names. Common probes such as `/healthz` and `/ready` are dropped before they use quota. To keep them, clear **Ignore health check transactions** in the project privacy settings.

The server commits a row before it acknowledges a stored transaction. It expires complete UTC receipt days at startup and hourly. `PERFORMANCE_RETENTION_DAYS` defaults to 30 and cannot extend `RETENTION_DAYS`. Spans follow the same retention and project deletion rules. Within a project, retries with the same trace and span IDs count once while retained. During a rolling upgrade from the transaction-only receiver, either version can store a transaction summary. Only new receivers store spans. Retrying a transaction already accepted by the old version does not backfill spans. Route tracing traffic to new replicas for complete traces.

## SQL groups

Failsafe hashes the full normalized operation and keeps up to 200 characters for display. For long SELECT lists it shows `SELECT ..` so the table and predicates remain visible. Changing the projection still changes the group. Literal arguments, parameter names, list lengths, comments and savepoint names do not identify a group.

Set `db.system.name` (or `db.system`) correctly. MySQL and MariaDB treat double quotes as string delimiters here. For other or unknown systems, double quotes denote identifiers, as in PostgreSQL. A client that sends double-quoted strings without declaring MySQL can therefore expose those strings as identifiers. Use bound parameters. Backticks and SQL Server brackets denote identifiers.

The health check filter checks each streamed span's `sentry.segment.name`, including children delivered before the root. A child without that attribute cannot inherit a filter decision from a different request.
