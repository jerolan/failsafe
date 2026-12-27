# API tokens and releases

A build tells Failsafe which version it makes. It uses `sentry-cli` with a token of a member.

## Sub-features

- Create a token with a name and scopes. The page shows the complete token only once.
- Revoke a token. It stops immediately.
- Create, finalize, list, and delete releases with `sentry-cli` 2, 3, or 4.
- The page "Releases" shows each version, its projects, and if it is finalized. A version links to its issues.

## How to get to it (user POV)

Log in, and select "API tokens" or "Releases".

## Driving it with sentry-cli and a local server

1. `instance.sh setup`, then `instance.sh dsn`. This makes the project `demo` in the organization `acme`.
2. Open `/tokens`, enter a name, and select "Create token". Copy the token. Reload the page: only the name is there.
3. In a terminal, set the server and the token. Nothing else is different from Sentry:

   ```sh
   export SENTRY_URL=http://localhost:18200 SENTRY_AUTH_TOKEN=<token> SENTRY_ORG=acme SENTRY_PROJECT=demo
   cd e2e
   cli=node_modules/sentry-cli-3/bin/sentry-cli
   $cli info
   $cli releases new demo@1.0
   $cli releases finalize demo@1.0
   $cli releases list
   ```

4. Look at `/releases` after `new` ("Not finalized") and after `finalize` (a time). Look at it at 390 px width too.
5. Do step 3 with version 2 (`node_modules/sentry-cli-2/bin/sentry-cli`) and version 4 (`node node_modules/@sentry/cli/dist/bin.cjs`). In version 4, `org list` and `project list` replace `organizations list` and `projects list`, and `releases delete` needs `--yes`.
6. Revoke the token. The next command fails and says that the token is not valid.

Automated proof: `cd e2e && npx playwright test releases reference`.

## Gotchas

- Use a scope less in step 2 to see the error: `sentry-cli` prints the scope that is missing.
- `set-commits` succeeds, but Failsafe does not store commits. Deploys and archived releases do not exist.
- The first event of a version creates its release, not finalized. A deleted release comes back with its next event.
- The cleanup deletes a release that no event and no build used for 90 days, or for `RETENTION_DAYS` if it is longer. The first release of an issue stays.
- Version 4 stores data in `HOME` and sends its environment with its own events. Give it a new `HOME`, and only the variables that it needs.
