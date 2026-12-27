# Read an issue

A developer opens an issue and reads what is necessary to find the cause.

## Sub-features

- Show the exception and its causes, with the code around each call and its variables.
- Show application frames first. "Show N library frames" adds the others. If the SDK marked no application frame, all frames show.
- Show the message, request, breadcrumbs, tags, user, contexts, additional data, and packages, if the event has them.
- Move to the first, previous, next, and last event of the issue.
- Open events with missing or unusual fields.
- Show data from an event only as text.

## How to get to it (user POV)

Click the title of an issue in `/issues`. `/issues/<id>` shows the last event. `/issues/<id>/events/<event ID>` is the address of one event, and it can be shared.

## Driving it with real SDKs

1. `instance.sh setup`, and `dsn=$(instance.sh dsn)`.
2. `cd e2e && node sdks.ts python rich "$dsn"`, two times. Open "RuntimeError: Cannot charge 20".
3. Its cause "ZeroDivisionError: division by zero" is below it. The line `raise RuntimeError(...)` has a mark.
4. The breadcrumb "Added book", the tag "payment" with the value "card", the user "ana@example.com", and the context "order" show.
5. "Previous" and "First" go to the other event, and then "Next" and "Last" become active.
6. Do step 2 again with `node`, `go`, and `browser`. The node event has library frames, and the browser event has a request.
7. Look at the page at 390 px width too. Long lines of code scroll inside their box.

Automated proof: `cd e2e && npx playwright test event reference`. The second one compares the data of each event in the corpus with GlitchTip.

## Gotchas

- The order of events is the time when the server received them, not the clock of the application.
- Go and browser SDKs do not send the code around a call.
- The most recent call is at the top.
- Browser SDKs send only the user agent. The browser and operating system come from it, so their names can differ a little from GlitchTip, for example "Safari" for "Mobile Safari".
- Values are text exactly as the SDK sent them. `null` is a value too, but a tag that is `null` does not show.
