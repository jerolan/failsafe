# Self-hosting requirements

## Resource baseline

For about one million error events per month, the smallest configuration tested here uses two vCPUs and 1.5 GiB of RAM across both services. Reserve additional capacity for the operating system, backups, and the HTTPS proxy.

| Service | vCPU | Memory limit | Storage |
| --- | ---: | ---: | --- |
| Failsafe, one replica | 1 | 512 MiB | The container can restart without a local data volume. |
| PostgreSQL 16 or later | 1 | 1 GiB | Persistent disk for the database, indexes, and write-ahead log (WAL). |

The [installation guide](../README.md#deploy) covers Docker and Railway. Failsafe needs its own database. PostgreSQL holds the job queue, uploaded files, and monitoring data. Put an HTTPS proxy in front of Failsafe. If you enable the [event archive](archive.md), all replicas need access to the same storage.

## Measured load

The [load test](../e2e/load.ts) ran on a four-vCPU Linux VM with 7.8 GiB of RAM and an AMD Ryzen 7 5700G host. The VM also ran the load generator. The test used PostgreSQL 18 and [Failsafe b0fb192](https://github.com/jerolan/failsafe/commit/b0fb1929351bd5ca8ae276683f159414816403c2) on December 31, 2026.

The database started with 3,000,001 events, one million transactions in 5,000 groups, 3,303,300 spans, and one million logs. Each phase sent all three types of data together while a client requested pages. Each transaction added 11 spans. The log sender batched up to 100 records per request.

| Phase | Duration | Events per second | Transactions per second | Logs per second | Event p99 | Transaction p99 | Log batch p99 | Log search p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Average | 60 s | 0.4 | 0.4 | 4 | 145 ms | 139 ms | 41 ms | 10 ms |
| Peak | 120 s | 50 | 50 | 500 | 146 ms | 207 ms | 161 ms | 19 ms |
| Burst | 10 s | 500 | 500 | 5,000 | 628 ms | 2,323 ms | 547 ms | 374 ms |
| Recovery | 30 s | 50 | 50 | 500 | 82 ms | 110 ms | 98 ms | 20 ms |

Rates describe scheduled arrivals. Latency starts at the scheduled time and includes waiting for the response. The p99 column shows the time within which 99% of requests finished. The search column uses 95%. It measures the first page of a seven-day search for `Invoice`. The client scheduled 5,000 events over ten seconds. Including the time to finish outstanding work, the test averaged 458 events per second over that phase.

All 12,524 events, 12,524 transactions, 137,764 spans, and 125,240 logs reached PostgreSQL. Peak memory was 215 MiB for Failsafe and 1,024 MiB for PostgreSQL including its file cache.

These results describe one run. Sustained throughput at the burst rate remains unverified. In a [separate repeated-burst test](https://github.com/jerolan/failsafe/issues/558), transaction p99 reached 5,005 ms against a 5,000 ms target. That test sent errors and transactions without logs.

## Disk space

Allow 2 to 6 KB per event as a starting estimate. At one million events every 30 days, the default 90-day retention gives about 6 to 18 GB for events alone. Add space for transactions, spans, logs, their indexes, uploaded files, WAL, and maintenance. The default retention for transaction details and logs is 30 days. See [Performance](performance.md) and [Logs](logs.md).

For a deployment estimate, measure each data type with representative payloads. Multiply the daily increase in stored bytes by the retention period for that type. Include indexes once. Allow extra disk for temporary files and backups. The benchmark uses small records for its initial history, so its database size can underestimate your needs.

## Scaling

Each replica shares PostgreSQL. On this VM, each replica defaults to ten database connections and one more for the health check. Allow connections for both versions during a rolling upgrade. Two active replicas can use 22 connections before you count other database clients.

If Failsafe uses its CPU limit while PostgreSQL has capacity, test another replica. If database CPU is high, compare a larger database CPU allocation first. Check disk latency and lock waits before adding more writers. Compare the same workload, including page reads, on each configuration.

## Reproduce the baseline

The test needs a disposable Linux Docker environment with cgroup v2, Node.js 24, and at least 8 GiB of free disk space. It creates a separate PostgreSQL container. Run the test from the matching source revision with no other tests running.

```sh
cd e2e
npm ci
FAILSAFE_IMAGE=ghcr.io/jerolan/failsafe:b0fb1929351bd5ca8ae276683f159414816403c2 node load.ts
```

Check the stored totals and the final `PASSED` result. The [original measurements](adr/0002-postgresql-is-the-only-dependency.md) explain the choice of PostgreSQL.
