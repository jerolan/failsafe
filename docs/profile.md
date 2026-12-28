# Profile and password recovery

Open **Profile** from the sidebar or the page for accounts without an organization. Select a time zone by its IANA name, such as `Asia/Kathmandu`. A blank zone uses the browser zone. The default theme follows the system. The default trace shows the latest call first in the event and follows the language convention in the raw trace. Save to use the settings in all organizations and on other devices when they load a page.

**Active sessions** lists sign-in times. End a different session there, or use **Log out** in the current browser. Changing your password requires the current password and signs you out everywhere else. Failsafe allows five attempts per account in one hour. API tokens remain valid. Revoke compromised tokens separately under **API tokens**.

## Password rules

Use 8 to 256 characters. Failsafe refuses passwords made entirely of numbers, common passwords, and passwords too similar to your email address or display name. These checks apply during setup, changes and recovery. You can still sign in with an existing password. Failsafe skips Sentry’s breached-password check because it would contact an outside service.

As in [Django’s similarity validator](https://github.com/django/django/blob/5.2.9/django/contrib/auth/password_validation.py), Failsafe compares lowercase characters with the whole attribute and with each word in it. It counts shared characters regardless of order, counting duplicates only as often as they occur on both sides. A score of 70% or more (twice the shared count divided by the combined length) is too similar.

The embedded list comes from [Django 5.2.9](https://github.com/django/django/blob/5.2.9/django/contrib/auth/common-passwords.txt.gz), distributed under the [BSD 3-Clause license](../internal/identity/common-passwords.LICENSE). The image includes the notice in `/licenses/common-passwords.LICENSE`. To reproduce the list, decompress the upstream file (SHA-256 `3c1baed62596de36860824eb3f436d5932d37ca8b06e59df78f5a44ec175afe4` before decompression), trim and lowercase each line, keep entries of at least eight characters, remove duplicates, and sort by Unicode code point. The resulting 8,354 entries occupy 81,867 bytes with LF line endings. Failsafe ignores case and surrounding whitespace for this lookup.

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

## Multi-factor authentication (MFA)

In **Profile**, choose **Set up authenticator**. Scan the QR code in a TOTP app or enter the displayed key manually (six digits, SHA-1, 30 seconds). Failsafe draws the QR code in your browser. Enter a current code, then download the ten recovery codes and store them separately from your phone. They appear only once. Wait for the next app code before signing in again.

After your password, enter a fresh app code or one unused recovery code within five minutes. Failsafe accepts up to two 30-second steps of clock drift either way. Check automatic time on your phone if codes fail. After five failed attempts in 20 seconds or twenty in an hour, wait for the limit to expire. Successful verification clears both counts. Password recovery changes only your password; MFA still applies.

To replace all recovery codes or turn off MFA, return to **Profile**. All three changes require signing in within the last three hours and end every other session. Personal API tokens keep working. Revoke any you no longer trust.

### Operator setup and recovery

Upgrade **all** replicas before enabling enrollment. Older versions accept a password alone. Generate 32 random bytes once (`openssl rand -base64 32`) in a private terminal. Store the result in a secret manager as `FAILSAFE_MFA_KEY`. Set the same value on every replica and keep a separate secure backup. Use HTTPS. Never paste the value into support tickets or logs. Without a key, accounts without MFA still work but cannot enroll. A key that is not 32 bytes in base64 stops the server at start with a message.

Failsafe encrypts app secrets with AES-256-GCM bound to the user ID. A replica with a missing or different key cannot verify app codes. Restore the original key on every replica. Recovery codes still work because Failsafe stores independent Argon2id hashes. Changing the variable alone does not re-encrypt existing secrets.

For planned rotation, restrict access, have users remove MFA, change the key on every replica, then have users enroll again before reopening access. If the key is lost, use a recovery code to sign in and repeat setup with the new key. If the user has lost both methods, independently verify their identity before running:

```sh
docker compose exec -T failsafe /failsafe remove-mfa owner@example.com
```

For a standalone container, use the operator procedure above with `remove-mfa` in place of `password-link`. This removes that user's factors, recovery codes, pending logins, password links and sessions. The password now suffices. If compromised, restrict access and reset it immediately. Ask the owner to enroll again.
