# Archive event bodies and logs

Use an archive when event bodies take up too much space in PostgreSQL. Leave the archive variables unset to keep everything in PostgreSQL. No other service is required.

The archive covers error event bodies. Log archiving requires a separate opt-in. Transactions and spans stay in PostgreSQL.

## Enable after the upgrade

1. Upgrade **all** servers with archiving off. Wait for the last old process to exit. An old server can use the migrated schema but cannot read an archived body.
2. Back up PostgreSQL. Choose one private, durable storage location for this installation. Keep it separate from other databases, including restored copies.
3. Configure every replica with the same location and credentials. Start with storage ready on all replicas before setting `ARCHIVE_DAYS` on a writer. For the first activation, stop the unconfigured replicas and start the configured ones together.
4. Choose `ARCHIVE_DAYS` from 1 to 365, below `RETENTION_DAYS` (default 90). With 7, events received on January 1 first qualify on January 9 at 00:00 UTC. A device timestamp does not set the receipt day. Expiration still uses the original retention period.

For a directory:

```sh
ARCHIVE_DAYS=7
ARCHIVE_DIR=/archive
```

Mount an existing directory read-write at that absolute path. Give only the server account (container UID 65532) access. **Replicas must share the same filesystem.** Use durable storage with file and directory sync, enough free inodes for one file per event, and encryption at rest. Avoid the writable container layer.

For S3-compatible storage:

```sh
ARCHIVE_DAYS=7
ARCHIVE_S3_ENDPOINT=https://objects.example.com
ARCHIVE_S3_REGION=us-east-1
ARCHIVE_S3_BUCKET=failsafe-events
ARCHIVE_S3_PREFIX=production/events
ARCHIVE_S3_PATH_STYLE=false
```

Supply `ARCHIVE_S3_ACCESS_KEY` and `ARCHIVE_S3_SECRET_KEY` through your secret manager. Grant GetObject, PutObject and DeleteObject only under the chosen prefix. Create the private bucket first. The endpoint is the service origin without a bucket, credentials, path or query. Use HTTPS in production. The default addresses `failsafe-events.objects.example.com`; `true` puts the bucket in the path. The optional prefix accepts letters, digits, `_`, `-`, `.`, `~` and `/`, excluding `..`. Use a region-specific endpoint: signed requests do not follow redirects. The client signs single-object requests with Signature V4 using Go's standard library. No listing, multipart upload, temporary credentials or SDK is required.

## Opt in to log archiving

After **every** replica can read archived logs, add `LOGS_ARCHIVE_DAYS=7` to the archive settings on every replica. Leave it unset to keep new logs in PostgreSQL, even when archiving errors. Use 1 to 365 days, below `LOGS_RETENTION_DAYS` and `RETENTION_DAYS`. Receipt dates follow the same UTC rule as events. Never roll back to a server without archive support after promotion. It would show empty messages and miss search results. Removing only `LOGS_ARCHIVE_DAYS` stops new promotions; keep the archive location and `ARCHIVE_DAYS` configured for reads and cleanup.

One worker packs scrubbed messages and attributes from one project and receipt day into Zstandard objects, ordered by event time and ID. Each holds at most 512 records and 8 MiB before compression, with a 16 MiB object limit. Allow space for pending checksums and a compact replacement partition during promotion. PostgreSQL retains the sort keys, trace and span IDs, severity, service, environment, host and usage bytes. Lookup by ID opens one object. Resource lists and unfiltered charts use PostgreSQL alone. Text and attribute searches can read many blocks. Follow continuations even on empty pages. If a search times out, narrow its time range or project. Missing or damaged objects return HTTP 503 on reads that need them.

Watch `archive logs` at startup and hourly. A failed upload or verification leaves the original logs readable. Contention or late writes can delay publication until a later pass. Retention drops whole receipt days. Project deletion and expiration leave object keys for the next cleanup, including after a restart.

## What changes

One replica checks complete UTC days at startup and hourly. It registers opaque keys, uploads each event's existing Zstandard frames (scrubbed SDK JSON and original source positions), then reads every object back and checks SHA-256. It verifies the count and current bodies before swapping the day's partition in one transaction. The replacement holds the same identifiers, times, issue ownership, grouping and search metadata plus a 52-byte reference. Keep space available for both partitions during the swap. Small events can cost more in index and object overhead than they save.

The issue page, navigation, event JSON, feedback, tags, search, releases, merge, split and API remain available. Opening one event fetches only its object and checks its digest. Public lists and issue splits can need many reads. As with other events, changes to scrubbing rules apply to new submissions. Old devices resending a known event still go through the usual duplicate check. A new event sent late goes into today's partition. A concurrent change to the old day's contents can defer the swap until the next run.

Deleting an issue or project makes its archived events unreachable through Failsafe as the ordinary deletion runs. Retention drops the index partition. The archive worker deletes unreferenced objects on its next successful cleanup (hourly, plus processing time; an ongoing run or storage outage delays cleanup). Failed deletions remain queued. Disable bucket versioning and object lock or separately expire noncurrent versions and backups according to your privacy policy. Never expire live objects with a bucket lifecycle rule.

## Recovery

Watch server logs for `archive events` and `cannot open archived event`. If a write, read or comparison fails before publication, the database keeps the bodies. When a reader delays publication, the worker retries the swap up to seven times using the same verified objects. If contention persists, it logs a deferral and tries the day again on the next run. Fix permissions, endpoint, free space or connectivity. The next run removes incomplete uploads and retries. Restart a configured replica to run sooner. Other replicas use the same database lock.

If storage settings are removed, archived reads return HTTP 503 and the server logs that retention is paused. Restore the same location and settings. Do not switch to an empty directory, bucket or prefix. Disabling the settings does not rehydrate events. Back up the object store **and** PostgreSQL together; restore them to an isolated matching pair. For corruption after publication, restore the affected objects from backup. A checksum detects damage but cannot regenerate data.
