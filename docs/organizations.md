# Organizations

Each tab uses the organization in its address. Choose **Switch organization** next to the logo to open another organization's issues. A project slug such as `shop` can belong to different projects in different organizations. Share the entire address.

Setup creates the first organization and requires the setup code. To let any signed-in user create more organizations, set `ENABLE_ORGANIZATION_CREATION=true` on every replica and restart them. The default is `false`. In **Organization**, enter a name under **New organization** and choose **Create organization**. You become its owner. Leave the slug blank to generate an address from the name. If the address is taken or reserved, Failsafe tries `-2`, `-3`, and so on. Numeric names such as `2026` become `2026-organization`. Accounts without memberships can also create an organization when enabled.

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

### Member API

Use `GET /api/0/organizations/{slug}/members/` to list members. Append `{memberId}/` for details, `PUT` with `{"orgRole":"admin"}` to change a role, or `DELETE` to remove a member (204). Use the membership ID from the list, distinct from the user ID. Roles are `member`, `admin`, `manager` and `owner`.

Use `member:read` for GET, `member:write` for GET and PUT, or `member:admin` for all three methods. Deleting your own membership also requires `member:admin` on the token. A token never grants authority beyond the user's current role.
