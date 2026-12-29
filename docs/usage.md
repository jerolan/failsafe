# Event trends and usage

Choose **Trend period** on Issues or an issue, and **Period** on Usage. The 24 hourly bars include the current UTC hour. The 14 daily bars include today in UTC. The rightmost bar is still filling. Each chart scales to its own peak. Its accessible name gives the total, start time, and all counts in order.

Trends use receipt time and all retained events for the issue, independent of the search filters. A lifetime issue count can be higher. A merge includes the source events immediately. During an unmerge, refresh after **Moving events** disappears to see the final split.

**Usage** lists active projects with the most accepted events first.

- **Accepted** counts stored events once. A retry with the same event ID adds nothing if the original is still stored and recognized. Deletion and expiry remove events from this total.
- **Discarded** counts errors an SDK reports dropping in `client_report.discarded_events` (`error`, `default`, or `security`). Sessions, attachments and reports themselves add nothing. Counts use receipt time. Failsafe parses up to 16 KiB of report payloads per envelope. It ignores malformed reports, reasons over 200 bytes and quantities outside the remaining allowance of 10,000 positive counts per envelope.
- **Refused** counts failed POST requests after DSN verification, including invalid bodies, oversized requests and storage failures. One failed request can contain several events, some already stored. Invalid or oversized individual CSP reports also count once each, even in a successful batch. Unknown keys and requests rejected before verification contribute nothing.

- **Filtered** counts CSP reports suppressed because the blocked resource, source file or document matched a noise filter. Other browser report types do not count.

The last three columns count attempts, including repeated attempts. They start when the new receiver starts. Each replica flushes at two-second intervals and on graceful shutdown. A crash can lose pending and in-flight counts. A failed flush or more than 4,096 distinct project/hour pairs in one buffer can also lose counts. Refresh for the latest totals. These estimates are for troubleshooting, not billing.

## Event limits

On **Usage**, owners, managers and admins can set a monthly organization quota and reserve a percentage for each project. For example, with 100 events and 30% reserved for Shop, other projects can use at most 70. Shop can use its 30 and compete for the remaining 70. Fractions round down. Shares must total at most 100%. Changing a share does not reclaim events already accepted. The month starts at midnight UTC on the first. Enabling a quota includes retained events received this month. Deleting a project releases its unused reservation. Events it already used still count toward the organization quota until the month ends.

Each active DSN can also have its own count per fixed window of 1 to 86,400 seconds. Boundaries are offset from the Unix epoch by the organization ID modulo the window length. Changing the count keeps the current usage. Changing the window starts a new count. Clear the count or enter zero in either DSN field to remove that limit. A monthly quota of zero blocks errors; a zero share reserves nothing.

Refresh **Usage** to see active limits, reset times and the events each limit refused this period. These counts commit in PostgreSQL with the event batch. The table above counts failed requests separately. A recognized retry uses no extra capacity. Requests authorized before a limit was enabled can finish under the previous policy. Finish upgrading all replicas before enabling quotas.

Error and security events consume capacity. Sessions, client reports, feedback and attachments do not. A refusal returns HTTP 429 with `Retry-After` in seconds and `X-Sentry-Rate-Limits` for `default;error;security`, even when another item succeeded. SDKs may keep waiting until the advertised reset after a limit changes.

## Transaction limits

DSN windows apply only to errors and security events. The monthly ceiling and reservations also apply to [transactions](performance.md), with independent capacity. For example, a limit of 100 lets a project send 100 errors, 100 transactions and 100 spans. A transaction with nine children uses one transaction and ten span slots. A streamed segment uses only span slots, including its root. If only span capacity runs out, the transaction summary still arrives and its spans count as refused. A standalone span refusal returns HTTP 429 with the `span` category. A transaction refusal returns HTTP 429 with `Retry-After` and the `transaction` category in `X-Sentry-Rate-Limits`. The error budget stays available.

The Spans table counts individual spans, including segment roots. The Transactions table counts retained observations, discarded transactions from SDK client reports, refused requests and filtered health checks. The last three are estimates like the error outcomes above. The event limit table shows error counters.
