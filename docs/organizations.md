# Organizations

Each tab uses the organization in its address. Choose **Switch organization** next to the logo to open another organization's issues. A project slug such as `shop` can belong to different projects in different organizations. Share the entire address.

Setup creates the first organization and requires the setup code. To let any signed-in user create more organizations, set `ENABLE_ORGANIZATION_CREATION=true` on every replica and restart them. The default is `false`. [Operators](operators.md) can always create organizations in the browser. In **Organization**, enter a name under **New organization** and choose **Create organization**. You become its owner. Leave the slug blank to generate an address from the name. If the address is taken or reserved, Failsafe tries `-2`, `-3`, and so on. Numeric names such as `2026` become `2026-organization`. Accounts without memberships can also create an organization when enabled.

Owners and managers can change the name or slug in **Organization**. Old slugs redirect and stay reserved for that organization. You can switch back to an earlier slug. Older issue and alert links without an organization open in the organization that owns the record if you belong to it. Ambiguous addresses use the oldest matching membership.

API tokens follow the user's current memberships. Use `org:read` for `GET /api/0/organizations/` and `GET /api/0/organizations/{slug}/`. Use `org:write` to POST to the collection or PUT to an organization. Send JSON with `name` and optionally `slug`. An owner or manager can update an organization.

On legacy `/api/0/issues/{id}/` routes, a global issue ID selects its organization. Send `X-Organization: <slug>` to restrict the request to one organization. A mismatched issue returns 404.

## Members and roles

Open **Members** to see who belongs to the current organization. Each person has a separate role in each organization.

| Role | What it adds |
| --- | --- |
| Member | View members and projects, work on issues, manage alerts and releases |
| Admin | Create, edit and delete projects and keys, change quotas and project settings |
| Manager | Edit the organization, register repositories, change roles and remove people up to manager |
| Owner | Also appoint and remove owners |

Choose a role next to another person and select **Save role**, or choose **Remove member** and confirm. You cannot change your own role. Anyone can choose **Leave organization** unless they are the last owner or manager. Appoint another manager first. If the last owner leaves only managers, nobody remaining can appoint an owner.

Access changes apply on the next request, including requests from open tabs and existing tokens. Drain replicas running older code before relying on role enforcement.

### Invite by link

In **Members**, enter an email address, choose a role and optional teams, and select **Invite member**. Managers can grant up to manager. Only owners can invite owners. Set `FAILSAFE_URL` to the public address on every replica. With SMTP, Failsafe queues a separate email link. Queued means delivery is pending. Copy the fallback link now if you need to share it privately. Anyone with the link and the invited address could register first.

Pending invitations grant no access and do not count toward the last-manager rule. A link works once for 30 days. **New link** invalidates the previous copy. **Cancel invitation** withdraws it. A deleted team disappears from the invitation. Renaming an organization or team preserves the invitation.

Failsafe deliberately tightens the reference behavior:

- Existing users must log in with the invited address and complete any second factor. A forwarded link cannot admit a different account. If signed in as someone else, switch accounts or ask the manager for an invitation to that address.
- New users can register with the invited address even when public registration is closed. Accepting the emailed link confirms the address. Accepting the manager’s copy leaves the confirmation status unchanged. Both links expire together and accepting either invalidates both. This does not change existing logins.
- Acceptance checks the inviter's current membership and authority again. Someone who left or lost permission cannot grant access through an old link. An authorized manager can replace an invalid link.

The page shows the organization and role. It does not display the invited address or whether it has an account. Trying a known address can reveal a match and whether login is required. Keep links private. Browser links carry the secret after `#`; configure proxies to redact `/api/0/accept/` paths for clients using the GlitchTip API.

### Member API

Use `GET /api/0/organizations/{slug}/members/` to list members. Append `{memberId}/` for details, `PUT` with `{"orgRole":"admin"}` to change a role, or `DELETE` to remove a member (204). Use the membership ID from the list, distinct from the user ID. Roles are `member`, `admin`, `manager` and `owner`.

Use `member:read` for GET, `member:write` for GET and PUT, or `member:admin` for all three methods. Deleting your own membership also requires `member:admin` on the token. A token never grants authority beyond the user's current role.

POST to the member collection with `member:write` or `member:admin` and e.g. `{"email":"dev@example.org","orgRole":"member","teamRoles":[{"teamSlug":"mobile"}]}`. The response includes `inviteLink` once. Pending entries have `pending:true`, `user:null`, `expiresAt` and `needsNewLink`. Their ID stays the same after acceptance. Use `sendInvite:false` to skip email. Replacing a link with an API token requires `member:admin`. POST again with `reinvite:true` to resend with the original grants. PUT on a pending ID replaces its link and can change role or teams. DELETE cancels it. Add `?pending=true` to prevent a stale edit or cancellation affecting an accepted member. Limits per 24 hours: 100 per inviter, 100 per organization, 10 per address in that organization.

`GET /api/0/accept/{id}/{token}/` previews the invitation. POST `{"acceptInvite":true}` with a full login session to accept. Browser registration sends the token in the request body to `/internal/invitation` instead.

## Teams and project access

Open **Teams** to see the directory. Select a team to see members and the projects you can access. Admins, managers and owners can create a team. The creator joins automatically. In team settings, rename or delete the team. Deleting a team removes its grants and keeps its projects.

**Open membership** is on by default. Everyone can join or leave teams and see all projects. To restrict access, assign projects and members first. A manager or owner can then turn off **Open membership** in **Organization** and save changes.

- Managers and owners always see every project, including projects with no teams.
- With membership closed, members and admins see projects shared with at least one of their teams. They can leave a team. To join, ask a manager directly. There is no request queue. The directory still lists team names, but hides inaccessible projects.
- An admin with closed membership can manage teams they belong to. In **Project settings**, they can share a visible project with another team. To remove that grant, they must also have access to the team. Removing the last grant makes the project visible only to managers and owners while membership is closed.
- Existing sessions and tokens use current grants on each request. Drain all old replicas before closing membership. Upgrades create one team per organization containing existing members and projects. During rollout, old writes join the first team while membership is open.

### Team API

All paths below start with `/api/0/`. A team has `id`, `slug`, `dateCreated`, `memberCount` and `isMember`. Team lists and details include visible `projects`.

| Path | Operations |
| --- | --- |
| `organizations/{org}/teams/` | GET list, POST `{"slug":"mobile"}` |
| `teams/{org}/{team}/` | GET, PUT `{"slug":"apps"}`, DELETE |
| `teams/{org}/{team}/members/` | GET members |
| `organizations/{org}/members/{memberId}/teams/{team}/` | POST add, DELETE remove. Use `me` for yourself. |
| `teams/{org}/{team}/projects/` | GET projects, POST `{"name":"Shop"}` to create a project for this team |
| `projects/{org}/{project}/teams/` | GET teams |
| `projects/{org}/{project}/teams/{team}/` | POST grant, DELETE revoke |

Filter `organizations/{org}/projects/` with `?query=team:mobile` or `?query=!team:mobile` to list visible projects on or off a team.

Use `team:read` for team lists and details, `team:write` for edits and membership, and `team:admin` for deletion. Each higher scope includes the preceding ones. Member and project lists require `member:read` and `project:read` respectively. Project creation and grants require `project:write`. Set `openMembership` on the organization with `org:write`.

Releases can span teams. Creating a release with an existing version adds your projects. You see only your projects and their deployments. Commits and metadata belong to the version. To create it again, change it, or delete it, you need access to every active project on it. Without that access, `sentry-cli releases new` fails, but events and `sentry-cli sourcemaps upload --release` still work and add your project to the version.

Each project keeps its own uploaded files, even when several projects use the same version, path or debug ID. A new upload replaces only the bindings of its target projects. The upgrade assigns old release files to the projects already on that version. Attaching a project later gives it no old files.

Finish upgrading all replicas before closing membership. Older replicas cannot enforce team permissions. They can still accept uploads, but a shared release upload from an old replica has no identifiable target. Repeat it on an upgraded replica. Older debug ID bundles work only with open membership. If Organization shows a warning next to Open membership, re-upload those bundles for each project before closing membership.

## Delete an organization

Finish upgrading every replica first. Older servers can still grant access through memberships. In **Organization**, an owner types the current name and chooses **Delete organization**. The name and all previous addresses stay reserved until cleanup finishes.

Access stops on the next request. Existing tabs must switch organizations. Sessions and personal tokens still work elsewhere. DSNs return 403, and uploads and invitations stop working. Alert checks and queued deliveries pause. Requests or messages already in flight may finish. Owners receive an email if SMTP is set up.

For 24 hours, an owner can open **Organization** in another organization or go to the home page without any memberships and choose **Cancel deletion**. This restores access, DSNs, alerts and unexpired invitations. Events sent during the pause are lost. Normal retention and expiration still apply.

After 24 hours, cleanup runs in batches and resumes after a restart. The archive collector removes retired files on its next pass. Keep archive storage connected. Operator audit IDs stay available.

For the API, send `DELETE /api/0/organizations/{slug}/` with an `org:admin` token and `{"name":"Current name"}`. Success returns 204. An owner can cancel with `PUT` to the same address, `org:write` or `org:admin`, and `{"cancelDeletion":true}`.
