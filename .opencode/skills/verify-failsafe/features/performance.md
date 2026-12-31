# Find transactions

1. Run `instance.sh setup` and `dsn=$(instance.sh dsn)` on a fresh instance.
2. From `e2e/`, run `node sdks.ts go telemetry "$dsn"` and `node sdks.ts python-1 telemetry "$dsn"`. Each sends a checkout transaction and one error.
3. Sign in and open **Performance**. Check the project, operation, method, count, average, percentiles and failure rate. Choose **Last 30 days** and **Highest p95**. Reload, select a transaction name and verify the matching list. Return to the groups and choose **Individual transactions**. Check both checkout rows, their operations, statuses, durations, environments and start times. Choose **Slowest first**, select the project and reload. The choices and order stay in the URL.
4. Enter an absent name and select **Apply**. Choose **Clear filters**. Check that the groups return, then open **Individual transactions** to see both rows again. On **Usage**, check the separate transaction count. On **Issues**, only the errors appear.
5. Repeat in dark mode at 360 px. Check each label and value, including long names, without horizontal scrolling.

`e2e/tests/performance.spec.ts` also exercises Node and Java (JDK 17 or later on PATH). On a fresh instance run `node sdks.ts node telemetry "$dsn"` and `node sdks.ts python telemetry "$dsn"`. Both stream spans. Check for two checkout roots on Performance and two accepted spans on Usage. Restart and reload: both rows remain.

## Open a waterfall

1. Select **Individual transactions**, focus a checkout name and press Enter. Check the transaction start, duration and status. For nested spans, compare the level and start offset with the timeline. Check that overlapping spans of one operation count once.
2. Follow a linked error and use **Transactions in this trace** to return. Repeat at 360 px in dark mode. Tab through the controls and press Enter to change pages on a large transaction.
3. Run `cd e2e && npx playwright test waterfall.spec.ts` against the built image. This sends a checkout with overlapping SQL, cache and HTTP spans, then a second checkout with 10,000 children. Check the printed navigation and longest task times.

## Follow a trace

Run `cd e2e && TRACE_EVIDENCE=1 npx playwright test trace.spec.ts` against the built image. Open **View trace** from checkout, then reload after the payments service reports. Check the SQL child and follow the error back to the same trace. Check the screenshots under `.tmp/evidence/554/`. Repeat from an error without a transaction and check that late spans appear on reload.

For a trace index upgrade, run `cd e2e && npx playwright test waterfall.spec.ts performance.spec.ts`. The rolling-upgrade case follows links in both receivers, retries each delivery on the other one, and deletes the project. The restart case kills a replica during the concurrent build and starts two replacements.

## Compare duration and database time

1. Send checkout transactions with SQL children on several days. Finalize a release and record a deployment in the same project.
2. Open **Performance**, then **Trend and queries**. Expand **Daily values** with Enter. Check daily counts, average durations, release and deploy names against the chart.
3. Order **Slow queries** by count, average and total time. Follow a query to its waterfall. Check that different argument lists share one description with no literal values.
4. Repeat with a 360 px dark viewport. Run `cd e2e && node query-load.ts` with `FAILSAFE_IMAGE` set for the ten-million-span check.

## Verify query findings

1. Set `FAILSAFE_IMAGE` to the image under test. From `e2e/`, run `EVIDENCE_556=1 npx playwright test findings.spec.ts --workers=1`. The SQLAlchemy app reads six teams with lazy loading, literal IDs and eager loading. Only the parameterized lazy loads should produce an N+1 finding.
2. Open **Performance → Query findings**. Check the project selector, counts and examples. Check that commas and function calls read `price, stock` and `count(*)` and that no literal values appear.
3. Follow an example with Enter. Choose **N+1** above the waterfall. Check the source, parent, repeated rows and total time. Check the slow query separately. Confirm the issues list stays empty.
4. Review the light desktop and dark phone screenshots in `.tmp/evidence/556/`. The streamed case also kills a worker during replacement, restarts it alongside a replica, and breaks the sequence with a late child.
