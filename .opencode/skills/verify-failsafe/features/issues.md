# Group events into issues

A developer opens the issue list and sees one line for each problem, with its count and its first and last occurrence.

## Sub-features

- Group equal events of one project. Match the exception type and application calls or the full stack. For JavaScript and Node, send `ChunkLoadError` from two different call sites without a custom fingerprint. Check for one issue with two events. Without a stack, compare messages after removing variable values.
- Follow a fingerprint that the SDK sets. `{{ default }}` in it stands for the default rule.
- Show the short ID, title, culprit, level, project, event count, trend, comments, and first and last occurrence. "Moving events" shows during a large merge.
- Count each event ID one time, also with several replicas.

## How to get to it (user POV)

Log in. The first page is `/issues`. It loads new data every 15 seconds.

## Driving it with real SDKs

1. `instance.sh setup`. Before a project exists, `/issues` says "Create your first project".
2. `dsn=$(instance.sh dsn)`. Reload `/issues`. It says "No issues yet".
3. `cd e2e && node sdks.ts python crash "$dsn"`, two times. The list shows "ValueError: Invoice has no lines" with 2 events.
4. `node sdks.ts node fingerprint "$dsn"`. One issue has 2 events, because the SDK gave two different errors one fingerprint. Its title is "Error: Timeout A" or "Error: Another text": the newest one. "Error: Default and more" has 1.
5. `TEXT="Stock is empty" node sdks.ts python message "$dsn"`. A message makes an issue with its text and the level "warning".
6. Look at the list at 390 px width too. Each issue is a card.
7. Send `TEXT="Card declined" ROUTE=/pay node sdks.ts node grouping "$dsn"`, then repeat with `TEXT="Bank offline" ROUTE=/retry`. Check for one issue with two events, titled "Error: Bank offline". Repeat with `REFUND=yes` to see another issue.

Automated proof: `go test ./internal/events` for the rules, and `cd e2e && npx playwright test issues reference ingest`.

## Gotchas

- The newest event supplies the title, culprit and level. For events stored together, the largest event ID wins the tie.
- JavaScript SDKs send a message as a synthetic error. As in Sentry, the title is the function that sent it, and the stack trace makes the group. Search finds the text of the message.
- A title has at most 100 characters, and a culprit 200.
- The times come from the server, not from the clock of the application.

## Move and delete issues

1. Send two different SDK errors to one project. Check both rows, choose Merge, cancel and verify both remain. Confirm on the next attempt.
2. Refresh and check the oldest ID, total events and both tag searches. Repeat both errors and check the same ID.
3. Open Fingerprints. Select one, choose Unmerge and confirm. Refresh until both issues have their own events. Verify each tag search again.
4. Select both issues and confirm Delete. Repeat an error and check for one event at a new ID.

Automated proof: `e2e/tests/moves.spec.ts` includes a restart during a large merge and two writers.

For more than 50 fingerprints, select one, choose Next, select another, then choose Previous. Check that the first choice remains selected and that Unmerge moves both choices together. For a busy server, verify that a 409 asks you to try again and leaves the selection intact.

## Comments

1. Open an issue on a phone-sized screen. Add `Check **checkout** and [logs](https://example.org/)`. Verify bold text, the link, your name or email, and the time. Refresh and check the list shows one comment.
2. Edit it. Verify the original time stays. Sign in as a different member and check there are no Edit or Delete buttons on that comment.
3. Add `![pixel](https://leak.invalid/pixel) [bad](javascript:alert(1))` and verify the browser makes no image request and creates no link.
4. Merge with another issue. Check the old address shows both discussions, newest first. As the author, delete a comment and verify the count after a refresh.

Automated proof: `e2e/tests/comments.spec.ts` and the author check in `e2e/tests/reference.spec.ts`.

## Assign issues

1. Open an SDK error. In **Assign to**, select your email. Check the current assignee and expand **Assignment history**.
2. At 360 px, open **Issues** and filter **Assignee** to **Me**. Check the email in the row. Select all and assign to your team. The list empties.
3. Choose **My teams**. Check the team name. Select the issues and choose **Unassign**. Search `is:unassigned` with **Assignee** set to **Anyone**.
4. Close membership and revoke another team's grant. Check that the team disappears from the choices. With SMTP, upload a suspect commit using a pending additional address. Confirm the address and reload: only now should the member appear as suggested. Without SMTP a primary address still works.

Automated proof: `e2e/tests/assignment.spec.ts`, `commits.spec.ts` and `moves.spec.ts`.
