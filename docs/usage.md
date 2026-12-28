# Event trends and usage

Choose **Trend period** on Issues, an issue, or Usage. The 24 hourly bars include the current UTC hour. The 14 daily bars include today in UTC. The rightmost bar is still filling. Each chart scales to its own peak. Its accessible name gives the total, start time, and all counts in order.

Trends use receipt time and all retained events for the issue, independent of the search filters. A lifetime issue count can be higher. A merge includes the source events immediately. During an unmerge, refresh after **Moving events** disappears to see the final split.

**Usage** lists active projects with the most accepted events first.

- **Accepted** counts stored events once. A retry with the same event ID adds nothing if the original is still stored and recognized. Deletion and expiry remove events from this total.
- **Discarded** counts complete, unsupported envelope items such as attachments. An envelope can also contain an accepted event.
- **Refused** counts failed POST requests after DSN verification, including invalid bodies, oversized requests and storage failures. One failed request can contain several events, some already stored. Unknown keys and requests rejected before verification contribute nothing.

The last two columns count attempts, including repeated attempts. They start when the new receiver starts. Each replica flushes at two-second intervals and on graceful shutdown. A crash can lose pending and in-flight counts. A failed flush or more than 4,096 distinct project/hour pairs in one buffer can also lose counts. Refresh for the latest totals. These estimates are for troubleshooting, not billing.
