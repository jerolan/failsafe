# Send SDK logs and follow a trace

1. On a fresh instance run `instance.sh setup` and `dsn=$(instance.sh dsn)`. Sign in, open **Logs** and check the SDK advice.
2. In `e2e/`, run `node sdks.ts node logs "$dsn"`. Repeat with `browser`, `go` and `python`. Reload Logs. Check four **Checkout started** messages and compare the project, time and level. Check **Issues** is empty.
3. Choose **INFO**, enter `production` as environment and select **Apply**. Reload and verify the filters. Clear them to see staging again.
4. Run `node sdks.ts node telemetry "$dsn"`. Open the checkout error in **Issues**. Under **Logs in this trace**, follow **Open trace** using Enter. Check that unrelated checkouts stay out of the error.
5. In **Usage**, set **Logs per minute** to zero and save log limits. Send another message. Check the refusal, clear the limit and save again.
6. Run `npx playwright test logs.spec.ts -g "legacy log bodies"` from `e2e/` with the built image. Verify the public list includes empty, numeric, boolean and array messages and the typed arrays on valid siblings.
7. For tied timestamps and screenshots, run `npx playwright test logs.spec.ts` from `e2e/` with `FAILSAFE_IMAGE` set. Check `.tmp/evidence/560/` at the repository root for the list, empty state and error at 1200 and 360 pixels.

## OpenTelemetry

1. From `e2e/` run `npx playwright test otlp-exporters.spec.ts otlp.spec.ts` with `FAILSAFE_IMAGE` set. Global setup prepares the pinned Python exporter and core Collector before individual test timeouts.
2. Check `.tmp/evidence/561/logs-light.png` and `logs-dark.png` at the repository root. Expect **Payment requested** from Python and two **Payment confirmed** messages from the Collector (JSON and protobuf). Check the services and levels.
3. On the verification instance use `.sdks/otel/bin/python sdks/python/otlp.py http://localhost:18200/v1/logs "$public_key" 'Payment authorized'` with the username from the project's DSN. Reload **Logs**. Repeat against `/v1/traces` and check the permanent 400 refusal and unchanged log count.

## Search and inspect

Run `npx playwright test logs.spec.ts` with the built image. Compare list, filtered, detail, searching, partial, retry, error and old-trace screenshots in `.tmp/evidence/562/` at 360 and 1200 px in light and dark. Check the full-width search field and keyboard focus on **Details**. Verify sorted rows, units, arrays, wrapped values and `9223372036854775807`.

Compare `severity:error` and `level:error` with the Error selector. Use `trace:` and `span_id:` with IDs from a known record. Negate each with `!` and confirm the row disappears. Check `!trace:bad` returns a validation message. Compare `severity_number:>=17` with `log.severity_number:>=17`, and `message:*paid*` with `log.body:*paid*`. Run `npx playwright test log-aliases.spec.ts` for conflicting custom attributes, negation and unsupported fields.

Apply a 30-day search with only an oldest-day match. Expect sequential requests and a result without more clicks. Check a 20-day-old trace. Stop mid-search, then resume at the last cursor. Check the pause after 15 seconds on the first search and after 30 seconds on each continuation. Verify the UTC range and count. Change filters or leave to cancel. Block the second list read with an exclusive lock on `ONLY logs`. Expect HTTP 503, then release the lock: rows must remain and **Try again** must repeat only the failed cursor. Expect an empty state only after exhaustion.

## Log volume

Run `npx playwright test log-volume.spec.ts` with the built image. On **Logs**, compare the completed total with all matching rows, including after **Load more**. Filter by level and message. Check that **Not counted yet** stays distinct from zero. Expand **Volume values** and compare the six level counts. Focus the chart, use arrows and Enter, check the UTC bounds in the URL and use Back. Repeat by clicking a bar. Check the empty state. Block the second statistics read with the same PostgreSQL lock, expect HTTP 503, release the lock and retry. Check cancellation. Use **Stop counting** while the list is searching. Let the list reach its empty state. Verify that completed buckets remain and **Continue counting** resumes the same cursor. Check the 15-second initial and 30-second resumed time budgets and the 32-request cap per run. Open `/organizations/acme/logs?start=now-65d` on a small Acme instance. Resume twice and compare the final total with all matching rows. Compare `.tmp/evidence/563/` in both looks at 360 and 1200 px. Run `npx playwright test reference.spec.ts -g 'log statistics'` for the public hourly API.
