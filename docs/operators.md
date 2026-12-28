# Operators

Open **Operator** from the main navigation or the page for accounts without an organization. **System** shows the version, UTC server time zone, whether users can register, whether anyone can create organizations, mail configuration status, archive type and MFA key status. Self-registration is closed by default. See [registration](profile.md#registration-and-email-confirmation) to open it. These are read-only settings for the replica that answered.

The person who completes setup becomes the first operator. An organization owner has no instance privileges by virtue of ownership. Operators can create organizations in the browser even when `ENABLE_ORGANIZATION_CREATION=false`. API tokens never grant operator privileges or this exemption. To read projects or issues, operators need membership and the usual team access.

## Manage accounts

Choose **Users**. Search by part of an email address or name, then press Enter. Use **Next** and **Previous** to browse 50 results at a time. Verify the address before choosing **Make operator** or **Remove operator access**. You cannot suspend yourself. Keep at least one active operator. For any operator change, including membership edits, sign in within the last three hours. Log out and sign in again if prompted.

**Suspend** ends all sessions, pending password logins and password links. It blocks password, passkey and personal API token access on every upgraded replica. **Restore** requires a fresh browser login. Unrevoked tokens work again immediately, so revoke any compromised tokens. The password, enrolled factors, operator flag, memberships and assignments stay in place. Invitations from a suspended user cannot be previewed or accepted. Members shows that a new link is needed. An active manager can replace the link. Restoring the inviter re-enables an unexpired, unreplaced link if their role still allows the invitation. A suspended recipient cannot join or register again with the same address. DSNs still accept events. Suspension stops team alert email. Fixed addresses and webhooks still receive alerts. Edit the alert rule separately if delivery must stop.

Choose **Organizations** and search by name or slug. Open an organization to change roles or remove members. The [owner rules](organizations.md#members-and-roles) apply, including the ban on changing your own role. A suspended owner or manager still counts toward the minimum. If the only manager or owner is suspended, restore them or promote another existing member before removing them. Suspension alone does not transfer ownership.

## Upgrade and recovery

All earlier releases created the first user and first organization in one transaction. The upgrade compares their original creation timestamps and checks that exactly one user matches. Email, name, slug and later ownership changes do not affect the choice. If the records are missing or ambiguous, the upgrade grants no access. Verify the intended active account independently and run:

```sh
docker compose exec failsafe /failsafe make-operator person@example.org
```

The command also works if the original operator loses access. It does not restore a suspended user. Reload the browser to see **Operator**.

Drain old replicas before using suspension. An old process can still accept passwords and tokens and issue sessions without checking suspension. New replicas reject those sessions while suspended and clear them on restore. An old process that completes initial setup during rollout still creates an operator.

PostgreSQL records successful changes in `operator_audit` in the same transaction. `actor_id` identifies the acting user. A null actor denotes setup, upgrade or a container command (`make-operator`, `remove-mfa`, `password-link`). `target_id` identifies the affected user. `organization_id` records the organization for membership changes and creation by exemption. IDs survive deletion. To review recent changes:

```sql
select occurred_at, actor_id, action, target_id, organization_id
from operator_audit order by id desc limit 50;
```

An operator can close their account only while another active operator remains. Promote a replacement first. Drain older replicas before using account or organization deletion. Closed accounts cannot be restored.

## OpenID Connect

Complete setup and upgrade every replica first. Older replicas can keep serving password logins during migration but cannot handle callbacks or protect the last passkey. Register a confidential web client with the exact redirect URL `https://errors.example.org/internal/oidc/callback`, replacing the origin with `FAILSAFE_URL`. Enable the authorization code flow, S256 PKCE and the `openid` and `email` scopes. Include `email` and `email_verified: true` in ID tokens for new users. Use RS256, ES256 or PS256.

Set `OIDC_ISSUER` to the exact issuer URL, including any path. Set `OIDC_CLIENT_ID` and supply `OIDC_CLIENT_SECRET` from your secret manager. Set the same values on every replica and restart. Use HTTPS and a trusted issuer. HTTP exposes credentials and is only for isolated test networks. Check **Operator → System** for the two OpenID settings. Private addresses are allowed. Keep callback query strings out of proxy logs. The provider must answer discovery, token and signing key requests within five seconds each and one MiB per response. Start again if the login takes over five minutes.

`ENABLE_SOCIAL_APPS_USER_REGISTRATION` defaults to `ENABLE_USER_REGISTRATION`. Set it to `false` to allow only connected accounts and new connections from Profile. Claims grant no roles or operator access. Suspension blocks login and leaves connections in place. Verify the owner before issuing a `password-link` to recover access. Before disabling or changing the issuer, have users disconnect after adding another login method. A replacement issuer cannot use the existing connections.

## Social login

Finish setup and upgrade all replicas before enabling social login. Keep `OIDC_*` unchanged for existing OpenID connections. Each row is independent. Set `FAILSAFE_URL` to the public origin, then set `<PREFIX>_CLIENT_ID` and `<PREFIX>_CLIENT_SECRET` for each confidential web application. For example, use `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`. Supply secrets from your secret manager. Set the same values on every replica and restart. Incomplete settings prevent startup.

Register each callback below with `https://errors.example.org` replaced by `FAILSAFE_URL`. Use authorization code flow and S256 PKCE where supported. Keep callback queries out of logs. Use trusted HTTPS servers only. A server URL includes the installation path, without a trailing slash, credentials, query or fragment.

| Prefix | Additional setting | Callback | Scopes |
| --- | --- | --- | --- |
| `GITHUB` | None | `https://errors.example.org/internal/oidc/callback/github` | `read:user user:email` |
| `GITLAB` | `GITLAB_URL`, e.g. `https://git.example.org/lab` | `https://errors.example.org/internal/oidc/callback/gitlab` | `openid email profile` |
| `GOOGLE` | None | `https://errors.example.org/internal/oidc/callback/google` | `openid email profile` |
| `MICROSOFT` | `MICROSOFT_TENANT`: directory GUID, `organizations`, `consumers` or `common` | `https://errors.example.org/internal/oidc/callback/microsoft` | `openid email profile` |
| `GITEA` | `GITEA_URL`, e.g. `https://git.example.org` | `https://errors.example.org/internal/oidc/callback/gitea` | `read:user` |
| `NEXTCLOUD` | `NEXTCLOUD_URL`, e.g. `https://files.example.org/cloud` | `https://errors.example.org/internal/oidc/callback/nextcloud` | Nextcloud grants full access; Failsafe reads only the current user. |
| `OKTA` | `OKTA_URL`: issuer, e.g. `https://id.example.org/oauth2/default` | `https://errors.example.org/internal/oidc/callback/okta` | `openid email profile` |
| `DIGITALOCEAN` | None | `https://errors.example.org/internal/oidc/callback/digitalocean` | `read` |

For OpenID providers, include email in the ID token. Enable the optional Microsoft email claim where needed. For GitLab, users may need a public email. Configure SMTP so users can confirm addresses. Microsoft, Gitea and Nextcloud addresses start unconfirmed. GitHub must mark the primary address verified. GitLab, Google, Okta and DigitalOcean must report `email_verified: true`. Failsafe discards access tokens after login.

`ENABLE_SOCIAL_APPS_USER_REGISTRATION` applies to every row. First login requires an unused address. A matching email never signs anyone into an existing account. To link an account, sign in another way, confirm the address and choose **Profile → Login providers → Connect** within three hours. This also works without a provider email. Keep another login method before disconnecting or changing servers. Changing a Microsoft tenant setting changes the connection namespace. If a provider fails, use a password, passkey or another connected provider.

## Organization OpenID Connect

Set the same `FAILSAFE_URL` and `FAILSAFE_MFA_KEY` on all replicas. Back up the key: it encrypts client secrets and authenticator keys. Leave `SOCIAL_AUTH_BLOCK_PRIVATE_IPS=true` (the default). Failsafe checks each connection to discovery, token and signing key endpoints and follows no redirects. Setting it to `false` lets **every organization manager** direct those requests into your network. Only do this on isolated installations with trusted managers. Use HTTPS. HTTP issuers require both an HTTP installation and the private network override. The operator's instance provider has a separate policy.

In **Organization → Organization login**, managers and owners can add up to ten providers. Use Google or supply the issuer URL. Register the displayed callback with the provider, including its numeric suffix. Restrict who can authenticate there: everyone the provider accepts can join, even with registration closed. Share `/login/<slug>` after testing. Management and linking require a login within three hours.

An organization login uses the current membership role, up to manager, and only in that organization. The sidebar identifies the provider. To connect an existing membership, confirm your email, sign in with your usual account and select **Connect** in Organization. Only connect providers whose administrators you trust: they can act as you inside this organization. Local second factors still apply. Organization sessions cannot manage login providers, invite or remove members, change roles, delete the organization, create organizations or use operator privileges.

A first login creates a member. Failsafe displays the provider’s name and email claims with the provider and an unverified label. The claims never reserve a mailbox, accept invitations, authorize password recovery or receive mail. In **Profile**, set your display name and preferences, then enter your own address. Confirm the latest message, log out and use **Forgot password?** to set a password. This step is available only to accounts created by that provider with one membership, no confirmed address, no other login method and no operator rights. A pending request does not reserve an address. Once the account is independent, use an ordinary login for profile and credential changes.

Without SMTP, independently verify ownership before running `/failsafe password-link member:42` in the container. Substitute the numeric account ID shown in Profile or Operator → Users. Share the link privately. The user sets a password and enters `member:42` in the Email field until they have a real login address. Never use an unverified provider claim as evidence of ownership.

**API tokens** created through organization login work with `sentry-cli` for this organization only. Granted scopes are limited by the current role on each request. A provider session can list or revoke only its own identity’s tokens. Removing the provider, identity or membership revokes them.

Use **Replace secret** to rotate credentials in place. The callback, sessions and connections stay the same. To change issuer or client ID, arrange recovery first, remove the provider and add another. Removal ends sessions and discards connections. Suspension ends sessions. Removing membership prevents the same subject from rejoining automatically. Scheduling organization deletion pauses access. Cancellation within 24 hours restores unexpired sessions. Permanent deletion removes providers and connections.
