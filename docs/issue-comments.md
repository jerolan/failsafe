# Issue comments

Open an issue and enter Markdown under **Comments**. Choose **Add comment**. The newest comment appears first. The issue list shows the total. Select **Older comments** to read earlier pages.

Only the author can edit or delete a comment, even if another member owns the organization. Editing keeps the original time and position. Deleting the account leaves the text under **Deleted user**. Merging issues combines their comments. Unmerging fingerprints leaves the discussion with the original issue. Deleting the issue or project removes its comments.

Use emphasis, lists, quotes, code and explicit HTTP or HTTPS links. Images and raw HTML never load. Empty comments and repeat posts by the same person on the same issue within one hour are rejected. Each JSON request can contain up to 64 KiB.

## API

Use `/api/0/organizations/{org}/issues/{issue}/comments/` or `/api/0/issues/{issue}/comments/`. Both accept `notes` in place of `comments`.

- `GET` with `event:read` returns up to 50 comments. Follow the `Link` header for the next page.
- `POST` with `event:write` and `{"text":"Check **checkout**"}` creates a comment (201).
- Append `{comment}/` and use `PUT` with the same body format to edit (200), or `DELETE` to remove (204). Both require `event:write` and return 404 for another author's comment.

Responses include the string `id`, `type` (`note`), `data.text`, `dateCreated`, `mine` and `user` (ID, name and email, or null for a deleted account). Issues include `numComments`.
