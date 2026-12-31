# API

`sentry-cli` and scripts use `/api/0` with a token from the API tokens page.

1. Create a project, send an event, and create a token with all scopes. Keep the token out of the evidence.
2. Read with it:

   ```sh
   api() { curl -s -w '\n%{http_code}\n' -H "Authorization: Bearer $TOKEN" "$URL/api/0/$1" "${@:2}"; }
   api organizations/
   api organizations/acme/issues/
   # Set ISSUE_ID to the id returned for the issue above.
   api "issues/$ISSUE_ID/events/latest/"
   ```

3. Resolve the issue with `api "issues/$ISSUE_ID/" -X PUT -H 'Content-Type: application/json' -d '{"status":"resolved"}'`. Check that the open issue page shows Resolved after a reload.
4. Repeat a read with no token: the answer is 401. Repeat a write with a token that has only read scopes: the answer is 403, and the issue does not change.
5. Delete the token on the API tokens page. Its next request gets 401.

The API does not cover all of GlitchTip yet. The row "Public API that is compatible with Sentry" in `docs/feature-map.md` tracks the rest.

## Transaction groups

Send [checkout telemetry](performance.md). With `event:read`, call `api 'organizations/acme/transaction-groups/?query=checkout&per_page=1'`. Use the returned `id` in `organizations/acme/transaction-groups/{id}/`. Read that address, then append `trend/` and `spans/` separately for daily values and slow queries. A page holds 1 to 100 groups. Try `per_page=101` and check for 400.

## Repositories and teams

With `org:write`, run `api organizations/acme/repos/ -H 'Content-Type: application/json' -d '{"name":"acme/shop"}'`. Expect 201, then 409 on a repeat. Find it with `api 'organizations/acme/repos/?query=shop'`.

With `team:write`, post `{"slug":"front-end"}` to `organizations/acme/teams/`. Use up to 50 lowercase letters, digits, hyphens or underscores. Try 51 letters or only digits and check for 400.
