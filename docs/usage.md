# Event trends and usage

Choose **Trend period** on Issues, an issue, or Usage. The 24 hourly bars include the current UTC hour. The 14 daily bars include today in UTC. The rightmost bar is still filling. Each chart scales to its own peak. Its accessible name gives the total, start time, and all counts in order.

Trends use receipt time and all retained events for the issue, independent of the search filters. A lifetime issue count can be higher. A merge includes the source events immediately. During an unmerge, refresh after **Moving events** disappears to see the final split.

**Usage** lists active projects with the most accepted events first.

- **Accepted** counts stored events once. A retry with the same event ID adds nothing if the original is still stored and recognized. Deletion and expiry remove events from this total.
- **Discarded** counts errors an SDK reports dropping in `client_report.discarded_events` (`error`, `default`, or `security`). Sessions, attachments and reports themselves add nothing. Counts use receipt time. Failsafe parses up to 16 KiB of report payloads per envelope. It ignores malformed reports, reasons over 200 bytes and quantities outside the remaining allowance of 10,000 positive counts per envelope.
- **Refused** counts failed POST requests after DSN verification, including invalid bodies, oversized requests and storage failures. One failed request can contain several events, some already stored. Invalid or oversized individual CSP reports also count once each, even in a successful batch. Unknown keys and requests rejected before verification contribute nothing.

- **Filtered** counts CSP reports suppressed because the blocked resource, source file or document matched a noise filter. Other browser report types do not count.

The last three columns count attempts, including repeated attempts. They start when the new receiver starts. Each replica flushes at two-second intervals and on graceful shutdown. A crash can lose pending and in-flight counts. A failed flush or more than 4,096 distinct project/hour pairs in one buffer can also lose counts. Refresh for the latest totals. These estimates are for troubleshooting, not billing.
