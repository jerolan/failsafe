# Group events into issues

A developer opens the issue list and sees one line for each problem, with its count and its first and last occurrence.

## Sub-features

- Group equal events of one project. The default rule compares the kind, the title, and the culprit.
- Follow a fingerprint that the SDK sets. `{{ default }}` in it stands for the default rule.
- Show the title, culprit, level, project, event count, and first and last occurrence.
- Count each event ID one time, also with several replicas.

## How to get to it (user POV)

Log in. The first page is `/issues`. It loads new data every 15 seconds.

## Driving it with real SDKs

1. `instance.sh setup`. Before a project exists, `/issues` says "Create your first project".
2. `dsn=$(instance.sh dsn)`. Reload `/issues`. It says "No issues yet".
3. `cd e2e && node sdks.ts python crash "$dsn"`, two times. The list shows "ValueError: Invoice has no lines" with 2 events.
4. `node sdks.ts node fingerprint "$dsn"`. One issue has 2 events, because the SDK gave two different errors one fingerprint. Its title is "Error: Timeout A" or "Error: Another text": the one that arrived first. "Error: Default and more" has 1.
5. `TEXT="Stock is empty" node sdks.ts python message "$dsn"`. A message makes an issue with its text and the level "warning".
6. Look at the list at 390 px width too. Each issue is a card.

Automated proof: `go test ./internal/events` for the rules, and `cd e2e && npx playwright test issues reference ingest`.

## Gotchas

- The title and level of an issue come from its first stored event. When equal events arrive at the same moment, any of them can be the first.
- JavaScript SDKs send a message as a synthetic error. Failsafe shows its text, and GlitchTip shows the function that sent it.
- The list has only the 100 issues with the latest events.
- A title has at most 100 characters, and a culprit 200.
- The times come from the server, not from the clock of the application.
