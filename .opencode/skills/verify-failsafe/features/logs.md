# Send SDK logs and follow a trace

1. On a fresh instance run `instance.sh setup` and `dsn=$(instance.sh dsn)`. Sign in, open **Logs** and check the SDK advice.
2. In `e2e/`, run `node sdks.ts node logs "$dsn"`. Repeat with `browser`, `go` and `python`. Reload Logs. Check four **Checkout started** messages and compare the project, time and level. Check **Issues** is empty.
3. Choose **INFO**, enter `production` as environment and select **Apply**. Reload and verify the filters. Clear them to see staging again.
4. Run `node sdks.ts node telemetry "$dsn"`. Open the checkout error in **Issues**. Under **Logs in this trace**, follow **Open trace** using Enter. Check that unrelated checkouts stay out of the error.
5. In **Usage**, set **Logs per minute** to zero and save log limits. Send another message. Check the refusal, clear the limit and save again.
6. For tied timestamps and screenshots, run `npx playwright test logs.spec.ts` from `e2e/` with `FAILSAFE_IMAGE` set. Check `.tmp/evidence/560/` at the repository root for the list, empty state and error at 1200 and 360 pixels.
