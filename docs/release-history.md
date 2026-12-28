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
