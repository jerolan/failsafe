# Find issues

A developer finds the relevant issues in a long list.

## Sub-features

- Filter by project, environment, status, assignee and time. Compare **Me** with **Unassigned** and reload each filtered URL. A period such as "Last 24 hours" uses the last event. "Between dates" needs an event on these UTC days.
- Search by text: the title, the culprit, the message, and each exception in the chain. All words must match.
- Search by tag: `release:shop@1.0`, `"payment card":"visa gold"`, `has:release`, `level:warning`, or an event ID. Between quotes, `\"` is a quote. `is:ignored`, `is:resolved`, and `is:unresolved` change the filter "Status".
- Open an issue directly with its short ID, for example `DEMO-1`.
- Sort by last seen, first seen, or number of events. The largest value is first.
- Keep the complete view in the address, and move through pages of 50 issues.

## How to get to it (user POV)

Log in and open `/issues`. The search box and the filters are above the list.

## Driving it with real SDKs

1. `instance.sh setup`, then `dsn=$(instance.sh dsn)`.
2. `cd e2e`, then `node sdks.ts <sdk> <kind> "$dsn"` for `python crash`, `python rich`, `node rich`, and `go message`.
3. Type `charge` in the search box and press Enter. Only "RuntimeError: Cannot charge 20" shows. The box keeps the focus, so more typing adds to the text.
4. Search for `has:user.email`. Only the two rich errors show.
5. Clear the text and select the environment "staging". Only the Python errors show.
6. Copy the address to another tab. It shows the same view.
7. Search for `nothing`. The page says "No issues match" and has a link to clear the filters.
8. Look at the filters at 390 px width too.

Automated proof: `go test ./internal/issues`, and `cd e2e && npx playwright test search reference`.

## Gotchas

- The list shows only unresolved issues until you select another status.
- The text comes from the newest event of an issue. Tags come from all its events.
- A [hidden environment](projects.md#hide-and-show-an-environment) is not in the filter, but its address still works.
- Events from before migration 0006 have no tags in the search.
- A tag must match completely, also in uppercase and lowercase. `release:shop` does not find `shop@1.0`.
- `*` is not a wildcard. Part of a word is sufficient.
