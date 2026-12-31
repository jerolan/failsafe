# API tokens and releases

A build tells Failsafe which version it makes. It uses `sentry-cli` with a token of a member.

## Sub-features

- Create a token with a name and scopes. The page shows the complete token only once.
- Revoke a token. It stops immediately.
- Create, finalize, list, and delete releases with `sentry-cli` 2, 3, or 4.
- The page "Releases" shows each version, its projects, and if it is finalized. Select a version to review commits, deploys, files and new issues. **All issues** opens the release search.

## How to get to it (user POV)

Log in, and select "API tokens" or "Releases".

## Driving it with sentry-cli and a local server

1. `instance.sh setup`, then `instance.sh dsn`. This makes the project `demo` in the organization `acme`.
2. Open `/tokens`, enter a name, and select "Create token". Copy the token. Reload the page: the name, the scopes, and the time stay, but the token is gone.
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
5. Use a new release name for each CLI version. An existing release keeps its finalization time. Repeat step 3 with version 2 (`node_modules/sentry-cli-2/bin/sentry-cli`) and version 4 (`node node_modules/@sentry/cli/dist/bin.cjs`). In version 4, `org list` and `project list` replace `organizations list` and `projects list`, and `releases delete` needs `--yes`.
6. From a Git checkout, run `$cli releases set-commits demo@1.0 --local`. Then run `$cli releases deploys demo@1.0 new -e production -n Demo` and `$cli releases deploys demo@1.0 list`. Version 4 uses `release deploy demo@1.0 production Demo` and `release deploys demo@1.0`. See `docs/release-history.md`.
7. Open **Releases**, check the repository and select `demo@1.0`. Check the author, revision and deploy. New issues show after an SDK sends an error with this release. Two deploys to one environment show only the latest. Upload maps as in [source maps](source-maps.md) using this release. Confirm deletion of one file, reload and check the other files.
8. Use Enter on **Archive**. Check the default list, choose **Archived**, open the release and choose **Restore**. Repeat on a dark phone.
9. Revoke the token. The next command fails and says that the token is not valid.

Automated proof: `cd e2e && npx playwright test releases deploys commits reference`.

## Gotchas

- Use a scope less in step 2 to see the error: `sentry-cli` prints the scope that is missing.
- A bare head needs an existing repository. Failsafe has no provider to compare two revisions. Use `--local` for the history.
- The first event of a version creates its release, not finalized. A deleted release comes back with its next event.
- The cleanup deletes a release that no event and no build used for 90 days, or for `RETENTION_DAYS` if it is longer. The first release of an issue stays.
- Version 4 stores data in `HOME` and sends its environment with its own events. Give it a new `HOME`, and only the variables that it needs.

## Issue commits

1. Report an SDK error with a release and an in-app frame in `checkout/payment.js`.
2. Commit a change to that file and run `releases set-commits <version> --local`.
3. Open the issue. Check **Suspect commits** for the file. Expand **First release** with Enter to see the checkout history.
4. Commit a fix with `Fixes <short ID>`. Create a later release and upload its local history. Reload the issue and check **Fixing commits** and the resolved version.
5. Reopen the issue and repeat the upload. Check that the issue stays open.

Automated proof: `cd e2e && npx playwright test commits.spec.ts deploys.spec.ts`.
