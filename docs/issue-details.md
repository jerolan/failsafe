# Find an issue and inspect its events

Search for `SHOP-1K` or open `/issues/SHOP-1K`. The prefix is the current project slug in uppercase. Each project counts new issues separately, starting at 1, with digits `0123456789ABCDEFGHJKMNPQRSTVWXYZ`. An old project slug works until it is reused or the project is deleted. The numeric issue URL stays the same through a rename.

**All tags** counts retained events. A value on 3 of 10 events has a 30% share even if only 5 events have the tag. The lifetime count on the issue can be higher. Use the search box to enter one exact tag key. If the distinct values exceed the server’s memory budget for a response, it reports the limit instead of showing incomplete counts. The page uses the searchable tags (up to 200 per event, 200 characters per key or value).

**All events** lists the newest receipts first. Search for `environment:production`, `has:release`, or `color:"blue sky"`. Combine terms to require them on the same event. Follow an event ID to share that occurrence. **Event JSON** and **Raw stack trace** have copy buttons. JSON includes only fields available to the event reader. Mapped calls use their original source positions.

## Read with an API token

Select **Read issues and events** (`event:read`). Use a bearer token under `/api/0/organizations/{org}/`:

- `shortids/{shortId}/` returns the group and its current short ID.
- `issues/{issue}/tags/` lists counts. Add `?key=environment` for one tag.
- `issues/{issue}/events/` accepts `query` and returns up to 50 events. Follow the `Link` header for adjacent pages.
- `issues/{issue}/events/{event}/` returns the event detail. Append `json/` for event JSON. Use `latest` for the newest receipt.

The service reads tags from compressed payloads written before the upgrade. These reads can take longer until those events expire.

## Assign an issue

Choose **Assign to** on an issue, or select several rows in **Issues** and choose once. Select **Unassign** to clear the assignment. The issue shows the last 20 assignment changes. Authors of suspect commits appear first when their email matches a confirmed primary or additional address of an eligible member. Without SMTP, members cannot confirm their primary address, so it also counts for suggestions. Pending additional addresses never count.

In an open organization, you can choose any active member or team. With open membership off, a team needs a grant on every selected project. A member needs a team with access to each project, even if their role lets them see all projects. Suspending a user or revoking a grant keeps existing assignments. Removing the member or deleting the team clears them.

Filter by **Assignee**, or search for `assigned:me`, `assigned:my_teams`, `assigned:alex@example.com`, `assigned:#billing`, `is:assigned`, `is:unassigned` or `assigned:none`. An assignment to your team appears under **My teams**, separately from **Me**.

A merge keeps the surviving issue's assignee. If it has none, it takes the assignment from the assigned source with the lowest ID. Unmerging leaves the new issue unassigned. Resolving an issue keeps its current assignment.

### API

Use a token with `event:write`. Send `PUT /api/0/organizations/acme/issues/123/` for one issue or `PUT /api/0/organizations/acme/issues/?id=123&id=456` for several. The body `{"assignedTo":"user:42"}` assigns a user by user ID. A bare ID, email, `team:17` or `team:billing` also works. Send `{"assignedTo":null}` to unassign. A legacy numeric team slug takes precedence over a matching team ID. You can include `status` and `statusDetails` with `assignedTo`; if either change fails, neither takes effect. With `merge: true`, the assignment applies before the merge. Send a status change separately from a merge. The response and issue reads include `assignedTo`, either `null` or an actor with `type`, `id`, `name`, and a user's `email` and `username` or a team's `slug`.
