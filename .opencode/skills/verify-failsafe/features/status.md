# Resolve, ignore, and reopen issues

A developer keeps the list for open work, and sees when a resolved problem returns.

## Sub-features

- Resolve, ignore, or reopen one issue on its page, or several issues in the list.
- The list shows only unresolved issues by default.
- A new event opens an issue resolved without a release again and marks it with "Regression". The mark goes away when a developer changes the status.
- A new event does not open an ignored issue. It only counts.
- An event that arrives again changes nothing.

## How to get to it (user POV)

Log in and open `/issues`. Each issue has a check box. The buttons "Resolve", "Ignore", and "Reopen" are above the list. On an issue, check that the action for its current status is absent. Resolve an open issue and verify that Reopen replaces Resolve.

## Driving it with real SDKs

1. `instance.sh setup`, then `dsn=$(instance.sh dsn)`.
2. `cd e2e`, then `node sdks.ts <sdk> <kind> "$dsn"` for `python crash`, `python rich`, and `node rich`.
3. Open "ValueError: Invoice has no lines" and select "Resolve". The page says "Resolved", and the list does not have the issue.
4. Send `python crash` again. The issue is in the list with "Regression", and its page has the time.
5. In the list, select the other two issues and "Ignore". A message says "Ignored 2 issues".
6. Send `python rich` again. The issue stays out of the list. The status "Ignored" shows it with 2 events.
7. Look at the list at 390 px width too.

Automated proof: `cd e2e && npx playwright test status`.

## Gotchas

- "Select all" selects the issues of this page, 50 or fewer.
- An event that an SDK kept while it was offline opens an issue resolved without a release too, because the server uses the time of arrival. GlitchTip does the same.

## Resolve in a release

1. Send `python crash` and open the invoice issue. Choose **Resolve in…**, **Next release**, **Apply**. Check for **Resolved in the next release**.
2. Send the same crash again. Reload and check that the count increased and the issue stayed resolved.
3. Reopen it. Choose **Current release**, then **Apply**. Check for **Resolved in billing@2.0.1**. Send the crash again and reload. Check for **Regression**.
4. Select several issues from one project. Choose **Named release**, enter `billing@2.0.1`, then press Enter. Selecting issues from different projects should explain why this choice is unavailable.
5. Resolve the invoice issue in **Next release** again. Send the same error from `billing@2.0.2`. The first event on that release is a regression.
6. Commit a fix with `Fixes <short ID>` as in [issue commits](releases.md#issue-commits). It resolves the issue in that release.

"Current release" is the newest one by date. "Next release" compares version numbers if the project uses semantic versions. An event of an older release increases the count, but is not a regression.

Automated proof: `cd e2e && npx playwright test --no-deps resolution.spec.ts commits.spec.ts`.
