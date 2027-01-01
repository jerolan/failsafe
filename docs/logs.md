# Read SDK logs beside an error

Point a Sentry SDK at the project's DSN. Enable logging if the SDK requires it. For example, in a Node application with `@sentry/node`:

```js
import * as Sentry from "@sentry/node";
Sentry.init({ dsn: process.env.SENTRY_DSN, enableLogs: true });
Sentry.logger.info("Checking payment", { "service.name": "checkout" });
await Sentry.flush(10000);
```

Open **Logs**. The newest messages appear first. Select a project, environment, level and interval, then choose **Apply**. Bookmark the resulting URL. Times are UTC. Each page contains up to 50 rows. **Load more** continues below the last row, even when many records have the same timestamp.

On an error, **Logs in this trace** includes matching records from projects you can open. **Open trace** follows the trace ID. If the SDK sent only logs, the trace can have no stored spans or errors. A fatal log alone creates no issue or alert.

## What gets stored

The envelope endpoint accepts a `log` container with MIME type `application/vnd.sentry.items.log+json` and matching `item_count`, or a legacy `otel_log` item per record. Send at most 100 records per SDK batch. The receiver limits log payloads to 12 MiB per envelope and canonical records to 2 MiB. A malformed record increments invalid usage without discarding valid siblings. The client should check its quota headers and Usage when investigating missing messages.

The receiver rejects records older than the configured log retention period. It shifts timestamps more than 60 seconds ahead to receipt time. This follows Relay’s [retention and future-time policies](https://github.com/getsentry/relay/blob/2fade7c98223a2dfd1b3fee6d0a173f917a59fa3/relay-server/src/processing/utils/normalize.rs) with two differences: Failsafe does not use `sent_at` to adjust client clocks or wait for the [55-minute drift threshold](https://github.com/getsentry/relay/blob/2fade7c98223a2dfd1b3fee6d0a173f917a59fa3/relay-server/src/services/processor/envelope.rs#L48). A fast clock could otherwise hide a message for nearly an hour. Timestamps up to 60 seconds ahead appear when the selected interval reaches them.

For a legacy `otel_log`, omit `body` to store an empty message. A numeric or boolean body becomes text. An array body becomes compact JSON. Both `array_value` and `arrayValue` wrappers work. A homogeneous attribute array keeps its element type, so you can search it with `labels[*]:red`.

Attributes must contain scalar values or flat arrays of one type. To bound memory during decoding, a record can have at most 65,536 opening brackets, opening braces and commas outside strings. The indexed service and environment together can use up to 2,000 UTF-8 bytes. Invalid values, including doubles that overflow or underflow, count against the individual record only.

Project privacy settings scrub the body and individual attribute values by name before storage. The server derives service and environment from those scrubbed values. It adds no IP address or user agent. The health check filter also examines message and attribute text. Avoid putting private data in attribute names.

**Usage → Log limits** shows project counts for the current UTC month. Set monthly organization limits and fixed one-minute project limits independently for records and bytes. Blank means unlimited, zero stops admission. A batch that would exceed either limit receives HTTP 429 with `Retry-After` and the `log_item` or `log_byte` category. SDK discards are recorded separately. Error, transaction and span allowances are independent.

Following [Relay's byte calculation](https://github.com/getsentry/relay/blob/2fade7c98223a2dfd1b3fee6d0a173f917a59fa3/relay-ourlogs/src/size.rs), count UTF-8 body and attribute names and values before scrubbing. Each boolean costs one byte, each number eight. Sum array elements and charge at least one byte per record. These counts measure input, not database space.

## Operations

A successful write commits the records and usage together. A connection failure after commit can lead to duplicates on retry. Two identical messages are separate occurrences.

During a rolling upgrade, route log envelopes to upgraded receivers. Older replicas can continue accepting errors on the migrated database but skip log items. They cannot recover skipped messages later.

PostgreSQL stores daily partitions by UTC receipt date. Startup and hourly maintenance drop complete days older than `LOGS_RETENTION_DAYS` (default 30, capped by `RETENTION_DAYS`). Logs stay in PostgreSQL unless you [enable log archiving](archive.md#opt-in-to-log-archiving) after upgrading all readers. Deleting a project removes its logs. The organization retains aggregate spending through the monthly rollover so deletion cannot restore quota. Organization deletion removes the counters too.

## Send OpenTelemetry logs

Use OTLP over HTTP. Take the public key (the username) and numeric project ID from the DSN. For example, configure the Python HTTP exporter with:

```sh
export OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=https://failsafe.example.com/v1/logs
export OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_LOGS_HEADERS="Authorization=Bearer%20${PUBLIC_KEY}"
export OTEL_EXPORTER_OTLP_LOGS_COMPRESSION=gzip
```

Choose one credential and POST an `ExportLogsServiceRequest` to either address, with or without a final slash:

- `/v1/logs` accepts `Authorization: Bearer <public-key>`, `sentry_key` or `glitchtip_key` in the query, or a Sentry header.
- `/api/<project>/integration/otlp/v1/logs` accepts a Sentry header, HTTP Basic with the public key as username, or `sentry_key` in the query. The key must belong to that project.

A Sentry header is `X-Sentry-Auth: Sentry sentry_key=<public-key>` or the same value in `Authorization`. Use `application/x-protobuf` or `application/json` with identity or gzip. Send lower camel case JSON fields, numeric severity and hexadecimal trace and span IDs. Disable OTLP traces and metrics: both URL families return HTTP 400 (`UNIMPLEMENTED`) for those signals. Failsafe has no gRPC receiver.

The [Relay conversion](https://github.com/getsentry/relay/blob/2fade7c98223a2dfd1b3fee6d0a173f917a59fa3/relay-otel/src/logs.rs) groups severity numbers 1–24 into six levels of four each. Failsafe keeps the number within the level. Other numbers use severity text, defaulting to info. Time uses positive signed 64-bit event nanoseconds, then observed nanoseconds, then receipt time. The SDK clock and retention rules above apply. Missing or unusable trace IDs receive random IDs; those links have no corresponding spans.

[Relay stores doubles in protobuf](https://github.com/getsentry/relay/blob/2fade7c98223a2dfd1b3fee6d0a173f917a59fa3/relay-server/src/processing/utils/store.rs#L153-L158). PostgreSQL JSONB cannot store nonfinite numbers, so Failsafe preserves `NaN`, `Infinity` and `-Infinity` as strings for both encodings. This also accepts proto3 JSON spellings that Relay's pinned `opentelemetry-proto` 0.33.1 reader expects as numeric `doubleValue` fields.

An invalid resource or scope attribute (for example, an overflowing integer or a key containing NUL) rejects only records that inherit it. The response counts those records in `partialSuccess`.

Look for `resource.*`, `instrumentation.*`, `event.name` and `sentry.origin` (`auto.otlp.logs`). Resource `service.name`, `deployment.environment.name` and `host.name` also populate service, environment and host. Record attributes win on collisions. Flat homogeneous arrays keep their types. Mixed arrays and key-value lists become JSON strings. Nested compound elements are skipped.

Keep both compressed and expanded requests within 12 MiB, with up to 10,000 records, 24 nesting levels, 65,536 protobuf fields or JSON structural tokens (opening braces, opening brackets and commas), and 16 MiB of estimated repeated metadata. Split exports that receive 413.

[OTLP responses](https://opentelemetry.io/docs/specs/otlp/#otlphttp) use the request encoding. HTTP 200 acknowledges committed logs. `partialSuccess.rejectedLogRecords` counts invalid, expired and filtered records, even if all were rejected. Do not retry partial success. A quota refusal stores no logs from the export: HTTP 429 with `Retry-After` and `X-Sentry-Rate-Limits` applies to the whole request. Usage counts otherwise admissible rows as refused and records invalid and filtered rows separately. Storage or capacity failures return 503. Retry 429 and 503 after the indicated delay; other receiver errors are permanent. Errors carry `google.rpc.Status`. Python OTLP HTTP exporter 1.37.0 retries 503 but drops 429; use a Collector with retries enabled if you need quota backoff.

## Search logs

Choose a project, environment, level, service, host, trace ID or interval. Enter a search and press Enter. Each space adds a condition. Matching is case-sensitive.

- `payment "card expired"` finds messages containing both substrings. Quote punctuation such as `"status:400"`. `%` and `_` match literally.
- `message:paid` matches the entire message. `message:*paid*` allows text before and after it.
- `severity:error` and `level:error` select the same severity group. `!severity:[warn,error]` excludes both groups. Use `trace:` with a 32-digit hexadecimal trace ID or `span_id:` with a 16-digit hexadecimal span ID. These fields accept exact values and lists. Prefix a field with `!` to exclude matches.
- `severity_number:>=17` compares the stored severity number (1–24). `log.severity_number` is equivalent. `severity_text` and `log.severity_text` mean `severity`; `log.body` means `message`.
- `browser.name`, `browser.version`, `sdk.name`, `sdk.version`, `origin`, `message.template`, `message.parameter.*` and `trace.parent_span_id` search the matching `sentry.` attributes. `replay.id` and `replay_id` search `sentry.replay_id`. Reserved fields such as `payload_size`, `observed_timestamp` and `release.version` return a validation error. Other attribute names, including `log.custom`, stay literal.
- `region:[east,west] !stage:test` accepts either region and excludes test records. Missing attributes pass a negative filter.
- `amount:>=10 amount:<20` compares numbers. `amount:10` matches a number and `amount:"10"` matches a string. `region:us-*` matches a prefix.

Wildcards on an untyped attribute search string values only. Use `labels[*]:red` or `labels[*]:r*` for array membership. Each array element is compared as text. Lists and numeric comparisons with `[*]` are unsupported. Use the separate project selector. Boolean expressions with `AND`, `OR`, parentheses and regular expressions are outside this syntax. Expand **Details** to read the typed attributes, including units and full integers.

Select **Apply** to search from newest to oldest. Logs, trace and error views check one interval at a time until they find 50 rows or reach the start. **Load more** shows the next 50. Progress shows the checked UTC range and match count. An empty interval does not end the search.

**Stop** keeps the results. **Continue search** resumes from the last successful request. Searches pause automatically after 15 seconds; each continuation gets 30 seconds. Changing filters or leaving the view cancels the request. If a request fails, **Try again** retries just that request. For repeated timeouts, shorten the interval or select one project.

A search keeps its original time bounds. When a filtered search reaches the latest 15 minutes, it checks up to 4,096 candidate records at a time. Trace lookups use a separate index. A burst can require several requests before the first match. Keep the receiver and PostgreSQL clocks synchronized: search skips receipt days more than three UTC days before the start of each slice. A new arrival below the last timestamp and ID can appear on a later page. Refresh to see newer arrivals. Retention can remove unread records between pages; the cursor still works if the last displayed record expires. PostgreSQL builds optional text and attribute indexes on closed UTC days in the background. If `pg_trgm` is unavailable, message searches still work and can take longer.

With `event:read`, use `GET /api/0/organizations/{org}/logs/`, `logs/{id}/` and `logs/resources/` under the same organization. The public list uses GlitchTip's literal case-insensitive `query`, repeated `project` IDs and `level`, `traceId`, `service`, `environment`, `host`, `start`, `end`, and `limit` (1–200). The default interval is seven days. Pages can be shorter than the requested limit to keep the combined message, attribute and resource payload within 6 MiB before JSON escaping (at least one matching record). Follow `Link` with `rel="next"; results="true"` even after an empty slice. `X-Hits-Scope: slice` means the count covers only the current slice; subsequent pages report the number returned. A timed-out read returns 503 so the client can narrow its interval. Each filter value accepts up to 2,048 bytes and the complete encoded query up to 16 KiB. Resource pages cover one UTC receipt day. Follow the next link for older days and keep the latest `lastSeen` for each name and type. Filter resources with `resource_type=host`, `service` or `environment`.

## Compare log volume

Open **Logs** and apply the same filters you use to search. **Log volume** starts after the first list response. It counts matching records from newest to oldest. The shaded area marked **Not counted yet** includes any interval that is only partly counted. An empty counted interval has zero logs. The total appears only after the entire range is counted. If a count fails, **Try again** retries that part and keeps the completed counts. The list remains usable.

Counting runs independently of the list. **Stop counting** cancels the current request. Counting pauses after 32 requests or 15 seconds, whichever comes first. **Continue counting** keeps the completed intervals and resumes from the last successful request, with up to 32 more requests or 30 seconds each time. Large ranges can take several continuations. The chart never treats a pause as the end of the range.

Bars stack the six severity levels. Patterns and labels distinguish them. Open **Volume values** for exact counts by level and interval. Click a bar, choose a row in the table, or focus the chart and use the arrow keys and Enter. The URL records the selected UTC start and end. Use Back to undo. Buckets use UTC boundaries, clipped to the search range. A record at the start counts; a record exactly at the end belongs to the next interval.

The list and chart share fixed time bounds. Each request sees the rows committed when its database query starts. New events after the upper bound are excluded. A late arrival inside the range, a project access change or retention can affect one read after the other has finished. Refresh to compare again after changes settle. Counts come from stored records, without estimates or a separate counter.

### Log statistics API

`GET /api/0/organizations/{org}/logs/stats/` requires event read access. Repeat `project` (numeric ID), `level`, `service` or `environment` for alternatives within a filter. `start` and `end` default to the last seven days. At most the last 90 days of a request are included. The response contains ascending UTC `intervals` for observed hours and `series` with `name` and aligned `data` for each observed level. A missing level within an observed hour counts as zero. Service and environment names match exactly. A timeout returns 503; request a shorter interval. The interactive chart also supports message and attribute queries, host and trace filters, and fills empty intervals.
