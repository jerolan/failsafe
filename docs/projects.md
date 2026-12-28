# Project settings

Open a project and select **Project settings**. Owners and admins can change its name, slug and platform in **General**. A slug must be unique in the organization. Use up to 100 lowercase letters, numbers, hyphens or underscores, starting with a letter or number. Old links redirect to the current slug. Builds using the old `SENTRY_PROJECT` still work. Update it before another project takes that slug. Reuse permanently removes the alias. The project ID and DSNs stay the same.

See [Rotate a DSN](../README.md#rotate-a-dsn) for a rollout with two keys. The setup page uses the oldest active key. Disabling or deleting a key affects the next SDK request on every replica. Requests already accepted can finish.

To delete the project, type its exact name in **General**. This permanently revokes its keys and hides the project immediately. One replica removes data in batches. A restart resumes cleanup. Releases used by another project stay available. API tokens belong to users, and debug IDs belong to the organization.

## API tokens

Use a bearer token at `/api/0/projects/{organization}/{project}/`. The token cannot exceed its user's current permissions. Higher project scopes include lower ones.

| Scope | Operations relative to the project URL |
| --- | --- |
| `project:read` | GET the project, `keys/` or `keys/{publicKey}/` |
| `project:write` | PUT the project (`name`, `slug`, `platform`), POST `keys/` (`name`), PUT `keys/{publicKey}/` (`name`, `isActive`) |
| `project:admin` | DELETE the project or `keys/{publicKey}/` |

A key response includes `dsn.public`. Unlike the confirmation form, the API accepts a DELETE without a request body. Treat tokens with `project:admin` as destructive credentials.

For a former project slug, GET returns HTTP 302 with the current URL and slug. POST, PUT and DELETE apply directly to the current project so that redirect handling cannot change the method or drop the body. Deleting the project also removes its old addresses.

## Content Security Policy reports

Copy **CSP report address** from the project. It uses the same public key as the DSN. Update both when you rotate the key. Serve the site and receiver over HTTPS. For example, replace `ADDRESS` in these response headers with the copied URL:

```http
Reporting-Endpoints: errors="ADDRESS"
Content-Security-Policy-Report-Only: img-src 'self'; report-uri ADDRESS; report-to errors
```

A browser that supports `report-to` can batch reports and send them later. Older browsers use `report-uri`. Report-only policies let the resource load. To enforce the policy, use `Content-Security-Policy`. Reports can include page URLs, policy text and code samples. Check them for sensitive data before enabling reporting.

Open **Issues** and select a blocked resource. The Content Security Policy section shows the browser fields as text. Reports with the same effective directive and blocked host share an issue across paths and HTTP(S) schemes. Nondefault ports stay distinct. Local script violations distinguish unsafe inline code from evaluation when the policy identifies them.

POST JSON to `/api/{project}/security/?sentry_key={publicKey}` as `application/csp-report`, `application/reports+json` or `application/json`. Send at most 100 reports and 4 MiB after decompression. Each report and its converted event must fit in 1 MiB. A successful response can include skipped reports: other report types are ignored, and invalid or oversized items with identifiable boundaries do not prevent their neighbors from arriving. Browser extensions, localhost and selected injection sources are filtered. See [Usage](usage.md).
