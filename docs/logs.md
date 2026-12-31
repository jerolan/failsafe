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

Attributes must contain scalar values or flat arrays of one type. To bound memory during decoding, a record can have at most 65,536 opening brackets, opening braces and commas outside strings. The indexed service and environment together can use up to 2,000 UTF-8 bytes. Invalid values, including doubles that overflow or underflow, count against the individual record only.

Project privacy settings scrub the body and individual attribute values by name before storage. The server derives service and environment from those scrubbed values. It adds no IP address or user agent. The health check filter also examines message and attribute text. Avoid putting private data in attribute names.

**Usage → Log limits** shows project counts for the current UTC month. Set monthly organization limits and fixed one-minute project limits independently for records and bytes. Blank means unlimited, zero stops admission. A batch that would exceed either limit receives HTTP 429 with `Retry-After` and the `log_item` or `log_byte` category. SDK discards are recorded separately. Error, transaction and span allowances are independent.

Following [Relay's byte calculation](https://github.com/getsentry/relay/blob/2fade7c98223a2dfd1b3fee6d0a173f917a59fa3/relay-ourlogs/src/size.rs), count UTF-8 body and attribute names and values before scrubbing. Each boolean costs one byte, each number eight. Sum array elements and charge at least one byte per record. These counts measure input, not database space.

## Operations

A successful write commits the records and usage together. A connection failure after commit can lead to duplicates on retry. Two identical messages are separate occurrences.

During a rolling upgrade, route log envelopes to upgraded receivers. Older replicas can continue accepting errors on the migrated database but skip log items. They cannot recover skipped messages later.

PostgreSQL stores daily partitions by UTC receipt date. Startup and hourly maintenance drop complete days older than `LOGS_RETENTION_DAYS` (default 30, capped by `RETENTION_DAYS`). The event archive excludes logs, transactions and spans. Deleting a project removes its logs. The organization retains aggregate spending through the monthly rollover so deletion cannot restore quota. Organization deletion removes the counters too.
