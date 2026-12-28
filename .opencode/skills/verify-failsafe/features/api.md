# API

`sentry-cli` and scripts use `/api/0` with a token from the API tokens page.

1. Create a project, send an event, and create a token with all scopes. Keep the token out of the evidence.
2. Read with it:

   ```sh
   api() { curl -s -w '\n%{http_code}\n' -H "Authorization: Bearer $TOKEN" "$URL/api/0/$1" "${@:2}"; }
   api organizations/
   api organizations/acme/issues/
   api issues/1/events/latest/
   ```

3. Resolve the issue with `api issues/1/ -X PUT -H 'Content-Type: application/json' -d '{"status":"resolved"}'`. Check that the open issue page shows Resolved after a reload.
4. Repeat a read with no token: the answer is 401. Repeat a write with a token that has only read scopes: the answer is 403, and the issue does not change.
5. Delete the token on the API tokens page. Its next request gets 401.

The API does not cover all of GlitchTip yet. The row "Public API that is compatible with Sentry" in `docs/feature-map.md` tracks the rest.
