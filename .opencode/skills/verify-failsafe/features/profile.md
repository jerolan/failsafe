# Profile

1. Set up a disposable instance. Sign in with two browser contexts. Set one to 360 px wide and light mode.
2. Open **Profile**, enter a display name and `Asia/Kathmandu`, choose 24 hours, Dark and Most recent call last. Save. Reload the other browser and check the name, theme and session times. Open a multi-frame event and compare the event and raw trace.
3. End the other session. Reload it and check that it asks for a login. Sign in again, then change the password from the first browser. Only that browser should remain signed in.
4. Follow [operator recovery](../../../../docs/profile.md) against this instance. Keep the URL private. Submit a new password, then reopen the original URL and try again. Only the first submission works. Check that all browsers need to sign in again.
5. On a disposable instance with `FAILSAFE_MFA_KEY` configured as in [Profile](../../../../docs/profile.md), open **Profile** in dark mode at 360 px. Choose **Set up authenticator**, scan locally, confirm with a fresh code and download ten recovery codes. Check that the other browser lost access.
6. Log out. Enter the password, then a new app code. Repeat with a recovery code. Try that recovery code again and expect rejection. Replace the codes and check an old unused one fails. Turn off MFA and check that password login works. Delete the downloaded test codes.
7. Open the exact `FAILSAFE_URL` in Chromium (HTTP only on `localhost`). Under **Profile**, name and add a passkey, save the recovery codes privately, then add a separate security key. Rename the latter. Check both fit at 360 px in dark mode.
8. Log out and cancel a passkey prompt. Sign in with the password and the security key. Remove the security key and check the recovery count stays unchanged. Log out and choose **Log in with a passkey**. Confirm with the device. Remove the last method and check that password login now works alone. `e2e/tests/keys.spec.ts` drives these steps with Chromium virtual authenticators.

## Registration

1. Complete setup. Check **Operator → System** and the signed-out login page with registration closed. Restart with `ENABLE_USER_REGISTRATION=true`, SMTP pointed at a disposable receiver, and `FAILSAFE_URL` set to the browser origin.
2. At 360 px, choose **Register**, enter a new mailbox and password, and check **No organization yet**. Check that creation follows `ENABLE_ORGANIZATION_CREATION`.
3. Request a replacement link. Open the first message, press **Confirm email** and check rejection. Confirm from the second message, return to **Profile** and check **Email confirmed**. Reusing that message must fail.
4. Invite a different address from **Members**. In a fresh browser, open the emailed invitation and join. Check confirmation in **Profile**. Repeat with a manager’s copy for another address and check it stays unconfirmed. Never publish the links in evidence.
5. Disable SMTP and repeat signup. Check the explanation and join by copied invitation. `e2e/tests/registration.spec.ts` also covers upgrades, concurrent requests and retry after process death.

## Password recovery

1. With SMTP off, check that login directs you to the server operator and `password-link`.
2. Configure the test receiver and public origin as for registration. At 360 px in dark mode, choose **Forgot password?**, enter a registered address and press **Send reset link**. Repeat for an unknown address. Expect the same response and only one email.
3. Open the link in the message. Check **Reset password** and that the address bar no longer contains the fragment. Set a new password and sign in again. Check another browser has lost access. Never capture the link in evidence.
4. Check a confirmed user still needs their second factor. For an unconfirmed registration, check the address is now confirmed and previous factors and personal tokens are gone. See `recovery.spec.ts` and `keys.spec.ts`.

## Additional addresses

1. With disposable SMTP, confirm the login address. In **Profile**, add another mailbox. Check that only **Resend confirmation** and **Remove address** appear beside it.
2. Confirm from the mailbox and reopen **Profile** in light mode and at 360 px in dark mode. Keep links out of screenshots.
3. Request a password reset and sign in elsewhere. Choose **Make primary**. Check the old inbox for a notice, the other session for logout and the reset link for rejection. Remove the previous address. Sign in with the new one.
4. Without SMTP, check the explanation in **Profile**. Run `e2e/tests/addresses.spec.ts` for concurrent confirmation on two replicas.

## Team alert email

In Profile, clear **Email me by default** and set one project to **On**. Reload and check both settings. In Alerts, create a rule with **Add team members** and remove the fixed address. Send a new error. Check that each subscribed team member receives a separate message with a Profile link. Add the same address as a fixed recipient and send another new error. Expect one message. Without SMTP, Profile still saves both settings and explains why no email leaves.

## OpenID Connect

Use the Dex fixture in `e2e/tests/oidc.spec.ts` with the real image. Sign in through Dex twice and check the same profile opens. Try disconnecting before and after setting a password. Connect again from Profile. Check the login and profile at 360 px in dark mode and on a light desktop. For an existing local account, confirm the primary address first. Check that matching email alone leaves the browser signed out. Keep codes, cookies and credentials out of evidence.

## Close account

With a disposable account, check **Close account** lists sole ownerships and refuses an unchecked sole ownership. Keep a second active operator. Select the disposable organization, type the primary email and close the account. Check login fails and a shared organization still shows both authors’ comments. Try closing the last operator and check the error.

## Social login

Run `SOCIAL_EVIDENCE=1 npx playwright test social.spec.ts` from `e2e/` against the disposable image. The fixture starts real Gitea and a local HTTPS provider server. Check `../.tmp/evidence/` for Login, Profile and failure views at 1200 px light and 360 px dark. Confirm all eight buttons fit, connect and disconnect from the confirmed profile, then sign in twice with each provider. Check Microsoft, Gitea and Nextcloud addresses remain unconfirmed. With GitLab unavailable, check Google and password login still work. Keep provider credentials and callbacks out of screenshots.
