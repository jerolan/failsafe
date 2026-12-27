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
