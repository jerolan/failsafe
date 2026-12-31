# Send error events

A developer changes only the DSN of an application. Its next error reaches Failsafe, and the project page shows that the first event arrived.

## Sub-features

- Receive events of Sentry SDKs and `sentry-cli` at `/api/<project>/envelope/`, and at the older `/api/<project>/store/`.
- Accept gzip, deflate, Brotli, and Zstandard.
- Accept events from browser applications on other sites.
- Reject a wrong key, and an event over 1 MB, and a request over 200 MB after decompression. Sentry has the same limits.
- Answer 503 with `Retry-After` when the server or its database cannot take more.
- Keep errors, [transactions](performance.md), their spans, streamed v2 spans, [logs](logs.md) and [feedback](feedback.md). Accept and discard sessions, attachments, and unknown item types, but keep the error of the same envelope.
- Count the errors that an SDK reports as discarded. [Usage](usage.md) shows them.
- Show when the first event arrived.

## How to get to it (user POV)

Copy the DSN from the project page into the application. The project page says "Waiting for the first event" until one arrives. It changes without a reload.

## Driving it with real SDKs

1. `instance.sh setup`, then `dsn=$(instance.sh dsn)`. Open `/projects/demo` in the browser and keep it open.
2. `cd e2e && node sdks.ts python crash "$dsn"`. The page shows "The first event arrived on" after a few seconds: it asks every 2 seconds.
3. Use other senders in the same way: `node`, `python`, `python-1` (store endpoint, needs Python 3.12 or earlier), `go`, `browser`, or `cli`. Most SDKs have the cases `crash`, `rich`, `message`, and `telemetry`. The sources in `e2e/sdks/` have more, such as `fingerprint` and `grouping` (`node`), `privacy` (`python`), and `feedback` and `limits` (`browser`). `cli` ignores the case.
4. `node sdks.ts node telemetry "$dsn"`. The SDK also sends spans, sessions, logs, and an attachment, but `/issues` shows only "Checkout failed", with one more event. Open **Performance** and check for `checkout`. Compare the [usage counts](usage.md#transactions-and-spans).
5. Change one character of the key in the DSN. The SDK sends, but nothing arrives.

Automated proof: `cd e2e && npx playwright test ingest telemetry reference`.

## Compare with GlitchTip

`e2e/reference/ingest.json` has the behavior of GlitchTip 7.0.0 for each case in `e2e/reference/cases.ts`. The test `reference` compares Failsafe with it and lists each intended difference. After you change the cases, run `cd e2e && node reference.ts record`, and then `node reference.ts down`.

## Gotchas

- SDKs do not report a rejected event. Look at the HTTP answer or start the SDK with `debug`.
- `npm run corpus` records the requests of the SDKs again. Read the diff before you commit it, because the repository is public.
- One malformed event makes the answer 400, but the valid events of the same request are stored.
- A large attachment does not reject its error, but one that makes the request larger than 200 MB does.
- An event with the same ID is accepted again but not stored again.

## Event limits

Open Usage as an owner. Set a DSN to one event per 3600 seconds. Send two different errors and retry the first ID. Expect 200, 429, 200. Inspect Retry-After and X-Sentry-Rate-Limits, then refresh Usage for the active DSN, reset time and one refused event. Clear the count, save, and send another error. Reserve half of a monthly quota of four for another project: the first project must now stop and the second can send two errors. See `e2e/tests/limits.spec.ts` for SDK backoff and replica checks.

A DSN count or window of zero removes that limit, but a monthly quota of zero refuses all errors. Monthly limits start again at the first day of the month in UTC. Deleting a project does not give back what it used, so use a new organization for the example with four events.
