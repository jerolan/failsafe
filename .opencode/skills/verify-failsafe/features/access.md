# Set up, log in, and log out

The operator creates the first user and organization in the browser. A stranger cannot, because the server log contains the setup code.

## Sub-features

- First-run setup with a code, once.
- Log in with email and password. All replicas share one limit for each email address, in uppercase or lowercase: attempt 11 in one minute gets 429, as in Sentry.
- Log out, which ends the session on the server.

## How to get to it (user POV)

Open the server address. A new server shows "Set up Failsafe". A configured one shows "Log in to Failsafe". The "Log out" button is at the bottom of the sidebar, or in the header on a narrow screen. After the login, the visitor returns to the page that they asked for.

## Driving it with Playwright

1. `instance.sh setup-url` prints the address with the setup code. Open it. The code is already in the form.
2. Fill the labels `Organization name`, `Email`, and `Password`, and select the button `Create and log in`. The sidebar shows the organization name.
3. Select `Log out`. The heading `Log in to Failsafe` appears.
4. Log in with the same email and password.

5. While logged in, open an address that does not exist, such as `/nothing`. The heading `Page not found` appears, with a link to the start page.

For work that only needs a session, `instance.sh setup` creates `owner@example.com` with the password `correct horse`, and organization `Acme`. It does not log in a browser.

Automated proof: `cd e2e && npx playwright test access`.

## Gotchas

- After the setup, the log of an earlier start still contains the old code. It does not work anymore.
- After ten attempts, the correct password does not work either until the minute ends.
- A session ends after 30 days.
- Correct logins count toward the limit too.
- Cookies need HTTPS when `FAILSAFE_URL` starts with `https://`.

## Organization login

1. Start a disposable instance with `FAILSAFE_MFA_KEY` set. Sign in as an owner and open Organization.
2. Add a Google provider with disposable credentials. Verify the callback has a numeric suffix and the secret disappears. Compare `GET /internal/providers` as the owner with `GET /internal/oidc/providers/acme` from the login page. Only the owner view includes the client ID. Neither returns the secret. Register the callback with the provider before testing login.
3. Open `/login/acme` in a fresh browser. Check that the provider appears there and stays off `/login`. Check the layout at 360 px in dark mode and on desktop in light mode.
4. For Dex, configure a separate OpenID provider with its issuer, client ID and secret. Register its callback in Dex. Sign in through Dex. Check the sidebar names the provider. Assign, resolve and comment on an issue. Check Members, assignment history and comments show the provider and mark claims unverified. Make a release token and verify another organization returns 404.
5. Open Profile and save preferences. With SMTP, confirm a separate address and reset the password. Use the provider again: settings, passwords, addresses and keys must now be protected. Without SMTP, verify Profile explains operator recovery.
6. Connect an owner with MFA. Check the local challenge and the manager ceiling. Replace the provider secret in a separate ordinary manager session. Verify the callback stays the same and the existing session and token still work.
7. Remove the provider. Verify the session and token stop working and compare `/login/acme` with `/login/missing`.
