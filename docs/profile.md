# Profile and password recovery

Open **Profile** from the sidebar or the page for accounts without an organization. Select a time zone by its IANA name, such as `Asia/Kathmandu`. A blank zone uses the browser zone. The default theme follows the system. The default trace shows the latest call first in the event and follows the language convention in the raw trace. Save to use the settings in all organizations and on other devices when they load a page.

**Active sessions** lists sign-in times. End a different session there, or use **Log out** in the current browser. Changing your password requires the current password and signs you out everywhere else. Failsafe allows five attempts per account in one hour. Passwords must contain 8 to 256 characters. API tokens remain valid. Revoke compromised tokens separately under **API tokens**.

## Recover an account without email

Verify the account owner's identity first. From a private terminal on the Compose host, run:

```sh
docker compose exec -T failsafe /failsafe password-link owner@example.com
```

The Railway image has no shell. Use the same image tag on a trusted operator machine with Docker. Set `DATABASE_URL` in the environment to the database's externally reachable PostgreSQL URL with TLS, and `FAILSAFE_URL` to the public HTTPS origin. Use an approved private connection or tunnel where available. Pass variable names so their values stay out of command history:

```sh
docker run --rm -e DATABASE_URL -e FAILSAFE_URL "ghcr.io/jerolan/failsafe:${DEPLOYED_COMMIT:?Set the deployed commit SHA}" password-link owner@example.com
```

Set `DEPLOYED_COMMIT` to the exact image revision before running. Do not override the service start command: deployment logs would capture the link. Remove temporary database access afterward.

Give the printed URL privately to the owner. It expires in one hour. A new link replaces the previous link. Opening the URL removes the fragment from the address bar. If you reload before submitting, reopen the original link. Setting a password consumes the link and ends every session. Sign in with the new password.

## API

`GET /api/0/users/me/` and `GET /api/0/users/` accept a session or personal bearer token. The list contains only the caller. Use a browser session for `PUT /api/0/users/me/` with `name` and an `options` object. Options include `timezone`, `clock24Hours`, `preferredTheme` (`system`, `dark`, `light`) and `stacktraceOrder` (-1 default, 1 latest last, 2 latest first). Omitted fields stay unchanged. `PUT /api/0/users/me/password/` accepts `password`, `passwordNew` and `passwordVerify` and returns a new session cookie.
