# Organizations

Each tab uses the organization in its address. Choose **Switch organization** next to the logo to open another organization's issues. A project slug such as `shop` can belong to different projects in different organizations. Share the entire address.

Setup creates the first organization and requires the setup code. To let any signed-in user create more organizations, set `ENABLE_ORGANIZATION_CREATION=true` on every replica and restart them. The default is `false`. In **Organization**, enter a name under **New organization** and choose **Create organization**. You become its owner. Leave the slug blank to generate an address from the name. If the address is taken or reserved, Failsafe tries `-2`, `-3`, and so on. Numeric names such as `2026` become `2026-organization`. Accounts without memberships can also create an organization when enabled.

Owners can change the name or slug in **Organization**. Old slugs redirect and stay reserved for that organization. You can switch back to an earlier slug. Older issue and alert links without an organization open in the organization that owns the record if you belong to it. Ambiguous addresses use the oldest matching membership.

API tokens follow the user's current memberships. Use `org:read` for `GET /api/0/organizations/` and `GET /api/0/organizations/{slug}/`. Use `org:write` to POST to the collection or PUT to an organization. Send JSON with `name` and optionally `slug`. Only an owner can update an organization.

On legacy `/api/0/issues/{id}/` routes, a global issue ID selects its organization. Send `X-Organization: <slug>` to restrict the request to one organization. A mismatched issue returns 404.
