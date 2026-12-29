# PostgreSQL is the only dependency

Operators bring one PostgreSQL database and nothing else. PostgreSQL also holds the job queue, cache, rate limits, and uploaded files, because simple installation matters more to us than maximum throughput. The target is about 1 million events per month on one instance.

## Considered Options

- **Optional Redis or Valkey**, as GlitchTip offers. Rejected: two modes double the behavior to test, and the target volume should not need it.

## Consequences

If a load test at the target volume fails, reopen this decision.

`e2e/load.ts` repeats the test. On 2026-12-27, with the published image of `7ef74ac`, it passed. The host was a virtual machine with 4 CPUs (Ryzen 7 5700G) and 8 GB of memory, which also ran the client. Failsafe had 1 CPU and 512 MB, and PostgreSQL had 1 CPU, 1 GB, and its default settings. The database already had 3 million events with small payloads, the number for 90 days.

| Load | Events per second | p99 to accept an event | p95 to read a page |
| --- | --- | --- | --- |
| Average of 1 million per month, 60 s | 0.4 | 110 ms | 23 ms |
| Peak, 120 s, with a checkpoint | 50 | 41 ms | 18 ms |
| Burst, 10 s | 500 | 117 ms | 78 ms |

All 12,524 events were accepted, stored, and counted. The limits, set before the test, were a p99 of 1 s for the peak and 5 s for the burst, and a p95 of 1 s for pages. Two earlier runs had a p99 of 1.1 s and 1.2 s in the peak, because PostgreSQL was still writing the 3 million events that the test had just created.

## Mixed workload target

Run `e2e/load.ts` with one transaction alongside each error at every rate above, including the 500 errors/s burst (1,000 requests/s total). Check the same p99 limits independently for both categories and include Performance in the page reads. Every scheduled request must succeed. Stored transaction counts must match the number sent, independently of SDK sampling.

On 2026-12-29, the mixed run on the same size host and containers passed with 3,000,001 errors already stored. The first attempt, committing each transaction separately, reached a transaction p99 of 19,032 ms during the burst. The independent writer now commits up to 128 waiting observations together. It adds no timer to a quiet project.

| Phase | Errors and transactions per second, each | Error p99 | Transaction p99 | Existing pages p95 | Performance p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Average | 0.4 | 274 ms | 26 ms | 90 ms | 7 ms |
| Peak | 50 | 95 ms | 71 ms | 108 ms | 7 ms |
| Burst | 500 | 381 ms | 176 ms | 274 ms | 13 ms |
| Recovery | 50 | 82 ms | 76 ms | 108 ms | 14 ms |

The server stored 12,524 errors and 12,524 transactions. The Performance measurement covers the incoming transactions only. It does not measure group statistics over a month of history.
