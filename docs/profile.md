# Profile and password recovery

Open **Profile** from the sidebar or the page for accounts without an organization. Select a time zone by its IANA name, such as `Asia/Kathmandu`. A blank zone uses the browser zone. The default theme follows the system. The default trace shows the latest call first in the event and follows the language convention in the raw trace. Save to use the settings in all organizations and on other devices when they load a page.

**Active sessions** lists sign-in times. End a different session there, or use **Log out** in the current browser. Changing your password requires the current password and signs you out everywhere else. Failsafe allows five attempts per account in one hour. API tokens remain valid. Revoke compromised tokens separately under **API tokens**.

## Email addresses

In **Profile**, confirm your primary address first. Enter an **Additional email** and choose **Add address**. Open the message and choose **Confirm email** only if you requested it for your own account. Return to **Profile**. If needed, choose **Resend confirmation**. A pending address grants no access and does not reserve the mailbox. Only one account can confirm it. An existing login address stays reserved for that account.

Choose **Make primary** beside a confirmed address. Use the new address for login, password recovery and operator commands. Failsafe signs out other sessions, cancels open reset links and notifies your previous address. That address stays confirmed until you choose **Remove address**. You cannot remove your primary address. Invitations also work with confirmed additional addresses.

Sign in within three hours of a change. Adding and switching require SMTP. Without it you can still remove additional addresses. Finish upgrading all replicas before using these controls: older replicas lack the address routes and only recognize primary addresses for invitations.

With a browser session, use `GET /api/0/users/me/emails/` to list `email`, `isPrimary` and `isVerified`. Send an `email` field in JSON to `POST` (add), `PUT` (make primary), `DELETE` (remove) or `POST /api/0/users/me/emails/confirm/` (resend). Your numeric user ID also works in place of `me`. The limit is 200 addresses and ten changes per minute per account and IP.

## Password rules

Use 8 to 256 characters. Failsafe refuses passwords made entirely of numbers, common passwords, and passwords too similar to your email address or display name. These checks apply during setup, changes and recovery. You can still sign in with an existing password. Failsafe skips Sentry’s breached-password check because it would contact an outside service.

As in [Django’s similarity validator](https://github.com/django/django/blob/5.2.9/django/contrib/auth/password_validation.py), Failsafe compares lowercase characters with the whole attribute and with each word in it. It counts shared characters regardless of order, counting duplicates only as often as they occur on both sides. A score of 70% or more (twice the shared count divided by the combined length) is too similar.

The embedded list comes from [Django 5.2.9](https://github.com/django/django/blob/5.2.9/django/contrib/auth/common-passwords.txt.gz), distributed under the [BSD 3-Clause license](../internal/identity/common-passwords.LICENSE). The image includes the notice in `/licenses/common-passwords.LICENSE`. To reproduce the list, decompress the upstream file (SHA-256 `3c1baed62596de36860824eb3f436d5932d37ca8b06e59df78f5a44ec175afe4` before decompression), trim and lowercase each line, keep entries of at least eight characters, remove duplicates, and sort by Unicode code point. The resulting 8,354 entries occupy 81,867 bytes with LF line endings. Failsafe ignores case and surrounding whitespace for this lookup.

## Recover by email

With SMTP configured, choose **Forgot password?** on the login page. Enter your email and choose **Send reset link**. Check your inbox even if someone else already requested a link. Open the latest message and set a new password within one hour of the request. Sign in again. A successful reset ends all sessions and pending password logins. Changing the password or address, suspending the user or issuing another link invalidates the old link.

A mailed reset confirms the address. Until confirmation, someone else could have registered your address and added sign-in methods. Recovery of an unconfirmed address removes all passkeys, security keys, authenticator apps, recovery codes and personal API tokens. Enroll again and replace any integrations. This also applies to setup and upgraded users whose addresses have never been confirmed. For confirmed addresses these credentials stay valid and password login still requires any enrolled second factor. Pending invitations remain separate: open the invitation to join.

The response does not disclose whether an address exists. All replicas share five requests per IP per minute. Behind a proxy, configure `TRUSTED_PROXY_CIDR` for the proxy that appends the client IP to `X-Forwarded-For`; otherwise everyone behind it shares one limit. Each address gets at most one new message every ten minutes. Additional requests neither invalidate the current link nor extend the wait. This gives the recipient time to use it and bounds the wait after a lost message. Delivery runs in the background. Each retry creates a fresh secret.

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

An operator link does not prove mailbox ownership. It preserves confirmation status, MFA, passkeys and API tokens. Give the printed URL privately to the owner. It expires in one hour. A new link replaces the previous link. Opening the URL removes the fragment from the address bar. If you reload before submitting, reopen the original link. Setting a password consumes the link and ends every session. Sign in with the new password.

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

## Security keys and passkeys

Open **Profile** and enter a name such as `Laptop` or `Spare USB key` (up to 60 characters). Choose how to use the device:

- **Add security key**: enter your password first, choose **Use a security key**, then touch your key. This method also works with keys without a PIN or biometric sensor.
- **Add passkey**: confirm with your PIN, fingerprint or face. The device must support a discoverable credential and the browser must confirm that it saved one. Choose **Log in with a passkey** to skip the password. Your device must verify you each time. A passkey can also serve as a second factor after your password.

Use a current browser that supports WebAuthn JSON options. If you cancel the prompt, try again or use another method. Each prompt expires within two minutes. After a password, key failures and wrong codes share the same limits. Passwordless prompts are limited to 60 per minute per connecting IP address. A reverse proxy shares that allowance across the clients that use its connection address.

Register a spare device. Failsafe gives you ten recovery codes when you add your first method. Adding another method leaves those codes in place. To replace them, use **New recovery codes**. A password followed by a recovery code still works if all your devices are lost. Password reset alone does not remove keys. The operator's `remove-mfa` command removes all keys, the authenticator app and the recovery codes.

Use **Rename** or **Remove** beside a key. Adding, renaming and removing keys require a login within three hours and end all other sessions. Removing the final method also deletes the recovery codes. Remove the credential from your device or password manager separately. Failsafe accepts ten enrollment attempts per account per day.

### Address and deployment

Set `FAILSAFE_URL` to the exact public HTTPS origin, including a non-default port, on every replica. Only `http://localhost` with the configured port works without TLS. Use a DNS name, not an IP address. Behind a proxy, terminate TLS at the public origin. Failsafe ignores `Host` and forwarding headers when choosing the WebAuthn origin and relying party ID.

The relying party ID is the configured hostname. A port change on the same host changes the accepted origin. A hostname change makes existing keys unusable at the new host. Before moving, make sure users have another sign-in method or recovery codes. Have them register new keys on the new host and remove the old entries. Finish upgrading all replicas before allowing key registration: previous versions cannot verify keys or manage mixed methods safely.

Keys work without `FAILSAFE_MFA_KEY`. Failsafe stores public credentials and signature counters in PostgreSQL. When both counters are zero, the device does not supply a counter. Otherwise, a counter that stays the same or goes backwards can indicate a copied key or out-of-order responses. Failsafe rejects that assertion. Retry, or use another method and replace a suspect key.

## Registration and email confirmation

Complete setup first. To show **Register** on the login page, set `ENABLE_USER_REGISTRATION=true` on every replica and restart them. The default is `false`, including after an upgrade. Closing registration leaves invitations and existing accounts working. Registration reports an already registered address, including a suspended one, without disclosing suspension.

Register with an email and password. You start signed in without an organization. Ask an owner to invite that address and open the invitation while signed in. If `ENABLE_ORGANIZATION_CREATION=true`, you can also create an organization. Registration alone gives no access to anyone else's data.

Set `FAILSAFE_URL` to the public origin and configure SMTP on every replica. Open the email link and choose **Confirm email**. The link works once for 48 hours. **Profile → Send a new confirmation link** invalidates the previous link immediately. You can request ten per minute. Suspension revokes pending confirmations. Confirmation never logs you in. Without SMTP, you can register, log in and accept copied invitations. You can request confirmation once mail is configured. Upgrading leaves unconfirmed addresses unconfirmed and preserves existing access.

PostgreSQL queues delivery with the account or invitation. The sender generates a fresh secret for each attempt, stores only its digest and sends the secret in a URL fragment. Temporary failures retry after one minute, doubling to at most 64 minutes until expiry. A crash after SMTP accepts a message can produce another message; use the latest. Permanent failures stop retries. Request a new link after correcting delivery settings.

### Reverse proxies

Registration allows ten attempts per IP per hour. Login allows ten attempts per address per minute across all IPs. Replicas share these counters. By default the connection peer determines the IP, so users behind one proxy can share a registration limit. Forwarded headers are ignored.

Only if your direct reverse proxy appends the actual client IP as the last `X-Forwarded-For` entry, set `TRUSTED_PROXY_CIDR` to its exclusive network (prefer a single `/32` or `/128`). This also applies to passkey starts. Restrict direct access to the app. Never trust a shared Docker gateway or a network that includes other clients. Leave this unset when the platform cannot guarantee the peer and header semantics. A missing or invalid final address falls back to the peer.

## Alert email

Under **Profile → Alert email**, turn **Email me by default** on or off for all organizations. It starts on. Choose **On** or **Off** for a project to override the default. Choose **Use default** to follow it again. Switch organizations to see their projects. Changes save immediately, even without SMTP.

In an alert rule, choose **Add team members**. Remove the initial address if you want only team delivery. Every subscribed member of a project team gets a separate message at their primary address, even if they have yet to confirm it. Check your address before joining a team. Access alone does not subscribe managers or people outside those teams.

A fixed address always gets its own message, even if its owner turns off team alerts. A matching team subscription adds no second message. Remove fixed addresses from the rule when access changes.

Recent alerts shows each team delivery by member number. Retries check membership, team access, suspension and preferences again. An ineligible delivery leaves the queue. If the server stops after SMTP accepts a message but before Failsafe saves the result, the retry may repeat the message with the same Message-ID.

With a browser session, GET or PUT `/api/0/users/me/notifications/` with `{"subscribeByDefault":true}`. GET `/api/0/users/me/notifications/alerts/` lists overrides by project ID. PUT one entry such as `{"42":0}` (1 on, 0 off, -1 remove). Success returns 204.

## OpenID Connect

Choose **Log in with OpenID Connect** and sign in at your provider. If you use a second factor in Failsafe, complete it next. A new account needs a verified email from the provider and open social registration. It starts without an organization or a password. An invitation still needs your approval. If social registration is closed, register with a password from the invitation first.

Already registered? Log in another way, confirm your primary email and choose **Profile → Connect OpenID Connect**. Check which account you select at the provider. Matching email addresses never link accounts. Failsafe remembers the provider and its stable account identifier even if your email changes. Use **Forgot password?** if someone registered your address first.

To disconnect, keep a password or a passkey. You can set your first password in **Profile** without entering a current password. Sign in within three hours before connecting, disconnecting or setting that password. These changes end other sessions. Logging out of Failsafe leaves the provider session open. Sign out there too on a shared device.

## Close your account

Sign in within the last three hours. In **Profile**, review the organizations you own. Select each organization you want to delete. If you are the only owner, appoint another owner first or select that organization. Only remaining owners can cancel a scheduled deletion. Make sure another active operator remains.

Type your primary email and choose **Close account**. This is permanent. Failsafe removes your memberships, assignments, invitations you sent, credentials, addresses, password links, sessions and personal tokens. Comments and issue history keep your display name (your email if you had no name). Operator audit IDs remain. Remove saved passkeys from your devices separately.

With a recent browser session, send `DELETE /api/0/users/me/` with `{"email":"you@example.org","organizations":["example"]}`. List only organizations to delete. Use `[]` to leave all shared organizations intact. Your numeric user ID also works. Success returns 204.
