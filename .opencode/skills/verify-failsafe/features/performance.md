# Find transactions

1. Run `instance.sh setup` and `dsn=$(instance.sh dsn)` on a fresh instance.
2. From `e2e/`, run `node sdks.ts go telemetry "$dsn"` and `node sdks.ts python-1 telemetry "$dsn"`. Each sends a checkout transaction and one error.
3. Sign in and open **Performance**. Check both checkout rows, their operations, statuses, durations, environments and start times. Choose **Slowest first**, select the project and reload. The choices and order stay in the URL.
4. Enter an absent name and select **Apply**. Clear the filters to get both rows back. On **Usage**, check the separate transaction count. On **Issues**, only the errors appear.
5. Repeat in dark mode at 360 px. Check each label and value, including long names, without horizontal scrolling.

`e2e/tests/performance.spec.ts` also exercises Node and Java (JDK 17 or later on PATH). Standalone spans do not appear here.
