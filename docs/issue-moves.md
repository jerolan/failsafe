# Merge, unmerge and delete issues

Select two or more issues in one project and choose **Merge**. Confirm to keep the oldest issue. If first seen is equal, the issue with more events wins, then the lower ID. The survivor keeps its status, regression time and first release. It takes the combined lifetime count, latest time and latest description. Each original fingerprint now routes to the survivor. The short ID and the address of a merged issue open the survivor. An unmerge gives the new issue its own short ID.

Open an issue and expand **Fingerprints**. Each row counts retained events by primary fingerprint. A secondary lookup alias has no events of its own. Events recorded before stack grouping share the original issue fingerprint. There is no finer historical distinction. Select some rows and confirm **Unmerge** to create one issue with the same status. Its count comes from moved events; expired history stays with the source. Both descriptions, first releases, times and tag indexes are rebuilt from retained events.

Select one or more issues and confirm **Delete** to remove them and their events. The next occurrence creates a new issue. There is no undo.

## While events move

New events follow the changed fingerprints immediately. Deletion hides the issue immediately. A scheduler moves or deletes history in transactions of up to 1,024 events. During a split it checks 128 events per transaction. Event navigation, search results and counts can be incomplete until it finishes. Refresh the page to see progress. A conflicting move returns 409. Restarting a replica resumes committed work.

The issue foreign keys are `events`, `issue_hashes`, `issue_tags`, `alert_issues`, and the two endpoints of `issue_moves`. Merges keep each rule's existing alert on the survivor or take one from a child. Splits leave alert links on the source. Deletion removes links; alert and delivery records belong to the rule. There are no per-issue hourly or daily counters, assignees, GitHub links, comments or activity records in this schema.

## API tokens

All organization roles can manage issues. Use repeated `id` parameters (up to 1,000) on `/api/0/organizations/{org}/issues/`. PUT with `{"merge":true}` or `{"merge":1}` returns `{"merge":123}` where 123 is the survivor ID. PUT also accepts a status and works on `/api/0/projects/{org}/{project}/issues/`. DELETE with explicit IDs returns `{"status":"resolved"}`. Filters without IDs cannot delete issues.

GET `/api/0/organizations/{org}/issues/{issue}/hashes/` returns up to 50 rows with `id` and `count`. Follow the `Link` header for the next page. The browser keeps selections across pages. PUT on that path with repeated fingerprint `id` values returns 202. DELETE on the issue itself returns 204. Use `event:read` for fingerprints, `event:write` for PUT, and `event:admin` for DELETE. Higher scopes include lower ones.

Project deletion stops the move worker between batches. Project cleanup removes the events, then the issues. Deleting either endpoint removes the pending job by foreign key cascade.

Status changes skip missing issues and IDs outside the organization or requested project. Failsafe locks the remaining issues in ID order. If none can be changed, Failsafe returns 404; Sentry returns 204. Merge and delete require every selected ID to be available and in scope.

A merge, split or deletion waits up to half a second for writers per attempt. Between attempts, writers can continue. After four lock timeouts or deadlocks the server returns 409 and asks you to try again. No change from a failed attempt is committed.
