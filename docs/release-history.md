# Report a release from CI

Create a token on **API tokens** with `org:read`, `project:read`, and `project:releases`.
Store it as the masked CI secret `SENTRY_AUTH_TOKEN`. Check out the Git history and run
the following from the checkout. Use the same version in the SDK and the build.

```sh
export SENTRY_URL=https://errors.example.org SENTRY_ORG=acme SENTRY_PROJECT=shop
version="shop@$(git rev-parse HEAD)"
sentry-cli releases new "$version"
sentry-cli releases set-commits "$version" --local
sentry-cli releases finalize "$version"
```

Run the deploy command **after** the rollout succeeds. With CLI 1.77.3 or 2.58.6:

```sh
sentry-cli releases deploys "$version" new -e production -n Checkout -u https://shop.example.org
sentry-cli releases deploys "$version" list
sentry-cli repos list
```

With CLI 4.9.0:

```sh
sentry-cli release deploy "$version" production Checkout --url https://shop.example.org
sentry-cli release deploys "$version"
sentry-cli repo list
```

`--local` sends messages, author names and email addresses, timestamps and changed paths.
Check what the repository contains before sharing it. `--auto` may send just a head revision
when a repository matches. `--commit example/shop@<sha>` records a head for an existing
repository. Neither a head nor a provider label gives Failsafe access to Git. For a range,
use a local checkout. CLI 4 supports `--local --from <previous-sha>`.

Each nonempty history replaces the preceding one. Commits appear newest first, preserving
request order on equal timestamps. A request allows 10 MiB, 1,000 commits, 16,384 characters
per message and 1,000 changed paths per commit. Oversized histories fail as a whole.
`PUT` with `{"refs":[]}` clears the history. Deploys accumulate; the list shows the latest
submission for each project and environment, sorted by finish time.

## Review or archive a release

Open **Releases** and choose a version. **New issues** lists issues first seen in the
release; **All issues** searches for any occurrence. **Delete** removes one file from
this version and distribution. Other releases and debug IDs keep their copies.

Choose **Archive** to hide the release, then **Releases → Archived** to find and restore it.
New events and a repeated build keep the archived status. The API defaults to `status=open`;
use `?status=archived` for the archive. A deploy, commit update or status change refreshes
the release's last-use date. Cleanup removes unused releases and their history after 90 days
or `RETENTION_DAYS`, whichever is longer. An issue's first release stays.

```sh
sentry-cli releases archive "$version"
sentry-cli releases restore "$version"
```

## Register a repository

Local history creates missing repositories automatically. To register one before reporting
a head, use a separate token with `org:write`. Listing requires `org:read`.

```sh
curl --fail-with-body -X POST "$SENTRY_URL/api/0/organizations/$SENTRY_ORG/repos/" \
  -H "Authorization: Bearer $SENTRY_AUTH_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"example/shop","url":"https://github.com/example/shop","provider":{"id":"github","name":"GitHub"},"externalSlug":"example/shop"}'
```

A new repository returns 201. A duplicate name in the organization returns 409.

## CLI compatibility

[Captured requests](../e2e/reference/cli-release-requests.json) list the method, path,
JSON body and response status for each command in [the checkout test](../e2e/tests/deploys.spec.ts).
The checkout uses three commits, an `origin` remote and a new organization. Each command
runs with a fresh CLI home. The capture excludes authorization headers, upload data and
the browser requests. The commands run in this order:

| Action | CLI 1.77.3 and 2.58.6 | CLI 4.9.0 |
| --- | --- | --- |
| Create | `releases new shop@1.3` | Same |
| Discover | `releases set-commits shop@1.3 --auto` | Same |
| Send local history | `releases set-commits shop@1.3 --local` | Same |
| List repositories | `repos list` | `repo list` |
| Set a head | `releases set-commits shop@1.3 --commit "origin@$(git rev-parse HEAD)"` | `releases set-commits shop@1.3 --commit "example/shop@$(git rev-parse HEAD)"` |
| Deploy | `releases deploys shop@1.3 new -e production -n Checkout -t 32` | `release deploy shop@1.3 production Checkout --time 32` |
| List deploys | `releases deploys shop@1.3 list` | `release deploys shop@1.3` |
| Archive, reuse, restore | `releases archive shop@1.3`, `releases new shop@1.3`, `releases restore shop@1.3` | Same |
| List files | `releases files shop@1.3 list` | Use **Files** in the browser |
| Delete by name | `releases files shop@1.3 delete '~/static/app.min.js.map'` | Use **Delete** in the browser |

The CLI's `previous-with-commits` lookup returns 404. GlitchTip 7 has no such route.
Without a previous boundary, the CLI uses its initial history depth. CLI 2's `--all`
deletion uses a separate source-maps route outside this API. Delete by name instead.

The release update API accepts Sentry's commit and ref fields. GlitchTip 7 stores a
shorter commit payload at the separate commits endpoint, omits deploy names, and has
no archived status. Failsafe also accepts its `POST .../commits/` and repository creation
forms. Repository provider information is descriptive. Sentry requires an integration to
register a provider and skips comparison when it cannot find one. Failsafe rejects ranges
with 400 so the pipeline knows to send local history. It also rejects oversized histories
instead of truncating them. Repeating an ordinary create still returns 201 for existing
clients; legacy status-only posts return 208. Pre-upgrade files have an empty SHA-1 until
uploaded again, and their displayed upload time starts at migration.

## Find the change behind an issue

Open an issue and expand **First release** to see the commits uploaded for the
version where the issue first appeared. Select an event to check its stack.
**Suspect commits** shows up to five changes from that release and the files
that matched. Upload local history with `--local` to include changed paths.
A match suggests where to investigate; it does not establish the cause.

Failsafe checks the 25 most recent application frames, falling back to all
frames when none are marked in-app. For each frame the longest matching path
suffix wins, ignoring case and slash direction. A filename alone only counts
for a file in the repository root. Ties use release order. Failsafe limits
candidates to the first release, while Sentry also searches earlier releases
and ranks authors.

With `event:read`, GET `/api/0/issues/{id}/commits/` or
`/api/0/organizations/{org}/issues/{id}/commits/` returns the first release's
history as an array of `id`, `message`, `authorName`, `authorEmail` and
`dateCreated` records. An issue without a first release returns `[]`.

## Resolve issues from Git

Put `Fixes SHOP-1K` or `Closes: SHOP-1K, SHOP-2A` in the commit message.
Use `fix`, `fixes`, `fixed`, `close`, `closes`, `closed`, `resolve`, `resolves`
or `resolved` in any case. Use short IDs, including old project names and
merged IDs. A bare URL does not resolve an issue.

Uploading the commit to a release immediately applies the [named release
rules](resolve-in-release.md), even before finalization. Only projects in the
release and organization qualify. A new fixing commit updates the boundary
of an already resolved issue. **Fixing commits** lists the latest 100 fixes,
including previous fixes after a regression. Replaying the same repository
revision for the same issue leaves a manual reopen or regression intact, even
in a later release. Replacing history does not undo a fix.

## Open a stack frame in a repository

As an owner or admin, open **Project settings → Source links**. Enter the
repository name used by your build (for example, `acme/shop` or `origin`),
its HTTP or HTTPS web address, provider and default branch. Choose GitHub,
GitLab, Bitbucket Cloud or Gitea, including a GitLab or Gitea installation
on your own domain. Omit credentials, query parameters and fragments.
Failsafe constructs the link locally. Only the browser visits the repository,
and you need permission there to see the file.

For `/srv/shop/cart.py` in the stack and `services/shop/cart.py` in Git,
enter `/srv/shop/` as **Stack root** and `services/shop/` as **Source root**.
Choose **Add mapping**. An empty stack root matches any directory; an empty
source root uses the repository root. Absolute roots take priority, followed
by longer directory prefixes. Matching respects case and accepts either slash
style. Omit `webpack:///` or `app:///`. Include any fixed `../` prefix from
a source map in the stack root. The remaining path cannot contain `..`.

Open an event and select an application filename with a line number. A mapped
frame uses its original location. The link uses the selected event's release
head for that repository, falling back to the configured branch. Uploading
history or changing mappings affects existing events on reload. To replace a
mapping, remove it and add another. Removing a mapping or deleting the project
keeps the organization's repository and other projects' mappings.
