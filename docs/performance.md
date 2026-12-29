# Find transactions

Enable tracing in an SDK that sends Sentry `transaction` envelope items. Use the DSN from **Projects**. For example, set `traces_sample_rate=1.0` in Python SDK 1.x to report every transaction during development. SDKs configured to stream standalone spans do not populate this page.

Open **Performance** in your organization. Filter by project, a case-insensitive part of the name, or exact environment, operation and status. Select **Apply**. Order by start time or duration. The address preserves your choices, including the page. A shared link shows only projects the reader can open.

Durations are milliseconds from the SDK start and end timestamps. Hover over a relative time for the exact start. Counts include only observed transactions. A retry with the same project and event ID counts once while retained. A transaction never creates an issue or an alert.

## Privacy and retention

Only the transaction summary and linking IDs are stored. Failsafe discards the raw request, client IP, user and spans. Project scrubbing applies to the summary before storage. URL names lose query strings and fragments, and variable identifiers become `*`. Prefer route templates for names. Common probes such as `/healthz` and `/ready` are dropped before they use quota. To keep them, clear **Ignore health check transactions** in the project privacy settings.

The server commits a row before it acknowledges a stored transaction. It expires complete UTC receipt days at startup and hourly. `PERFORMANCE_RETENTION_DAYS` defaults to 30 and cannot extend `RETENTION_DAYS`. Project deletion also deletes transactions. During a rolling upgrade, only new receivers store transactions. Route tracing traffic to new replicas before enabling tracing.
