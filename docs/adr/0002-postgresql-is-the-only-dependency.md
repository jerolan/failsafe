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

## Mixed workload with spans

On 2026-12-29, `e2e/load.ts` sent ten children per transaction (four SQL, three cache and three HTTP spans). It counted the segment root too. On the same size host and containers, starting with 3,000,001 errors, all 12,524 errors, 12,524 transactions and 137,764 spans were stored. The span partitions occupied 239 bytes per span including indexes, measured with `pg_total_relation_size` across all leaves. The estimate depends on description length and index occupancy.

| Phase | Error p99 | Transaction p99 | Existing pages p95 | Performance p95 |
| --- | ---: | ---: | ---: | ---: |
| Average | 263 ms | 41 ms | 92 ms | 8 ms |
| Peak | 128 ms | 94 ms | 109 ms | 44 ms |
| Burst | 512 ms | 3,793 ms | 368 ms | 76 ms |
| Recovery | 275 ms | 288 ms | 110 ms | 50 ms |

The first run used JSON between Go and PostgreSQL and missed the burst limit at 5,255 ms for transactions. The second used binary arrays. The burst scheduled 500 requests per second per category for ten seconds. Including time to drain, the second run completed 395 per second per category. This measures a burst, not sustained throughput.

## Finding retries across receipt days

On 2026-12-28, a separate PostgreSQL 18 container with 2 CPUs and 1 GB of memory held 3,303,300 spans in 33 daily partitions. Each run below inserted 500 new traces, each with a root and ten children. `EXPLAIN (ANALYZE, BUFFERS)` measured a lateral call to `store_transaction_spans` per trace. The two passes on each database used fresh IDs, after six calls to prepare the function plans. The planning column measures the outer statement. Function execution includes any nested planning. These measurements exclude HTTP, commit latency and advisory lock acquisition.

| Lookup | First 500 | Next 500 | Planning, second pass | Shared hits / reads, second pass |
| --- | ---: | ---: | ---: | ---: |
| Per span | 5,478 ms | 5,144 ms | 0.164 ms | 613,196 / 7,642 |
| Per trace | 5,298 ms | 2,584 ms | 0.138 ms | 118,020 / 7,814 |
| Per trace and receipt day | 451 ms | 310 ms | 0.139 ms | 84,279 / 577 |

Nested plans from `auto_explain` showed eleven scans of each partition index per transaction. Looking up the trace once still touched a random index page on each day. `span_days` maps a project's trace ID to every receipt day on which it has spans. On a new trace, the lookup returned no days and all 33 scans were skipped. The lookup table and indexes took 39,485,440 bytes, about 12 bytes per seeded span. Storage per span rises for shorter traces.

The writer commits the lookup and the spans together. Expiration drops partitions before removing lookup rows. A retry can still arrive on any retained day. Replicas take ordered trace locks in 2,048 buckets, plus the previous version's event-ID locks for transactions. Different traces can collide in a bucket. Monthly quotas also require an organization lock. The common path no longer serializes every writer in a project.


The first two mixed runs with the receipt-day index still missed the 5,000 ms transaction burst limit (6,389 and 6,494 ms). The second also returned 503s. A pgx batch still called the function for every item. For a single project without a monthly limit, the writer now sends independent transactions in one call, up to 2,048 spans. It checks existing event IDs before inserting their spans. Repeated IDs, shared traces, multi-trace transactions and limited projects keep separate admission decisions.
