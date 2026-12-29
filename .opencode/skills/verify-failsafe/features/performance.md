# Find transactions

1. Run `instance.sh setup` and `dsn=$(instance.sh dsn)` on a fresh instance.
2. From `e2e/`, run `node sdks.ts go telemetry "$dsn"` and `node sdks.ts python-1 telemetry "$dsn"`. Each sends a checkout transaction and one error.
3. Sign in and open **Performance**. Check the project, operation, method, count, average, percentiles and failure rate. Choose **Last 30 days** and **Highest p95**. Reload, select a transaction name and verify the matching list. Return to the groups and choose **Individual transactions**. Check both checkout rows, their operations, statuses, durations, environments and start times. Choose **Slowest first**, select the project and reload. The choices and order stay in the URL.
4. Enter an absent name and select **Apply**. Clear the filters to get both rows back. On **Usage**, check the separate transaction count. On **Issues**, only the errors appear.
5. Repeat in dark mode at 360 px. Check each label and value, including long names, without horizontal scrolling.

`e2e/tests/performance.spec.ts` also exercises Node and Java (JDK 17 or later on PATH). On a fresh instance run `node sdks.ts node telemetry "$dsn"` and `node sdks.ts python telemetry "$dsn"`. Both stream spans. Check for two checkout roots on Performance and two accepted spans on Usage. Restart and reload: both rows remain.
