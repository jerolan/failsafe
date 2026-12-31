# Send SDK logs and follow a trace

1. On a fresh instance run `instance.sh setup` and `dsn=$(instance.sh dsn)`. Sign in, open **Logs** and check the SDK advice.
2. In `e2e/`, run `node sdks.ts node logs "$dsn"`. Repeat with `browser`, `go` and `python`. Reload Logs. Check four **Checkout started** messages and compare the project, time and level. Check **Issues** is empty.
3. Choose **INFO**, enter `production` as environment and select **Apply**. Reload and verify the filters. Clear them to see staging again.
4. Run `node sdks.ts node telemetry "$dsn"`. Open the checkout error in **Issues**. Under **Logs in this trace**, follow **Open trace** using Enter. Check that unrelated checkouts stay out of the error.
5. In **Usage**, set **Logs per minute** to zero and save log limits. Send another message. Check the refusal, clear the limit and save again.
6. For tied timestamps and screenshots, run `npx playwright test logs.spec.ts` from `e2e/` with `FAILSAFE_IMAGE` set. Check `.tmp/evidence/560/` at the repository root for the list, empty state and error at 1200 and 360 pixels.

## OpenTelemetry

1. From `e2e/` run `npx playwright test otlp-exporters.spec.ts otlp.spec.ts` with `FAILSAFE_IMAGE` set. Global setup prepares the pinned Python exporter and core Collector before individual test timeouts.
2. Check `.tmp/evidence/561/logs-light.png` and `logs-dark.png` at the repository root. Expect **Payment requested** from Python and two **Payment confirmed** messages from the Collector (JSON and protobuf). Check the services and levels.
3. On the verification instance use `.sdks/otel/bin/python sdks/python/otlp.py http://localhost:18200/v1/logs "$public_key" 'Payment authorized'` with the username from the project's DSN. Reload **Logs**. Repeat against `/v1/traces` and check the permanent 400 refusal and unchanged log count.

## Search and inspect

Run `npx playwright test logs.spec.ts -g 'search typed logs'` with the built image. In `.tmp/evidence/562/` compare list, filtered, detail, error and partial states at both widths and color schemes. On the SDK instance enter `Checkout` in **Search logs**, press Enter, reload and open **Details** with Enter. Check typed values. Try `a OR b`, then an absent word over 30 days. Choose **Continue search** and check the earlier UTC boundary.
