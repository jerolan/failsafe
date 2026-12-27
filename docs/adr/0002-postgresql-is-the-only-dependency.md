# PostgreSQL is the only dependency

Operators bring one PostgreSQL database and nothing else. PostgreSQL also holds the job queue, cache, rate limits, and uploaded files, because simple installation matters more to us than maximum throughput. The target is about 1 million events per month on one instance.

## Considered Options

- **Optional Redis or Valkey**, as GlitchTip offers. Rejected: two modes double the behavior to test, and the target volume should not need it.

## Consequences

The volume target is an assumption until a load test proves it. If the test fails, reopen this decision.
