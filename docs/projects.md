# Project settings

Open a project and select **Project settings**. Owners, managers and admins can change its name, slug and platform in **General**. A slug must be unique in the organization. Use up to 100 lowercase letters, numbers, hyphens or underscores, starting with a letter or number. Old links redirect to the current slug. Builds using the old `SENTRY_PROJECT` still work. Update it before another project takes that slug. Reuse permanently removes the alias. The project ID and DSNs stay the same.

See [Rotate a DSN](../README.md#rotate-a-dsn) for a rollout with two keys. The setup page uses the oldest active key. Disabling or deleting a key affects the next SDK request on every replica. Requests already accepted can finish.

To delete the project, type its exact name in **General**. This permanently revokes its keys and hides the project immediately. One replica removes data in batches. A restart resumes cleanup. Releases used by another project stay available. API tokens belong to users, and debug IDs belong to the organization.

## API tokens

Use a bearer token at `/api/0/projects/{organization}/{project}/`. The token cannot exceed its user's current permissions. Higher project scopes include lower ones.

| Scope | Operations relative to the project URL |
| --- | --- |
| `project:read` | GET the project, `keys/` or `keys/{publicKey}/` |
| `project:write` | PUT the project (`name`, `slug`, `platform`, [privacy options](#data-scrubbing)), POST `keys/` (`name`), PUT `keys/{publicKey}/` (`name`, `isActive`) |
| `project:admin` | DELETE the project or `keys/{publicKey}/` |

A key response includes `dsn.public`. Unlike the confirmation form, the API accepts a DELETE without a request body. Treat tokens with `project:admin` as destructive credentials.

For a former project slug, GET returns HTTP 302 with the current URL and slug. POST, PUT and DELETE apply directly to the current project so that redirect handling cannot change the method or drop the body. Deleting the project also removes its old addresses.

## Data scrubbing

Open **Project settings → General → Data scrubbing** as an owner, manager or admin. New projects scrub secrets by default. Projects created before the upgrade keep scrubbing off until you enable it. Changes apply from the next authenticated SDK request on every upgraded replica. They do not rewrite stored events, feedback or alerts. During a rolling upgrade, even a project created by an old replica gets the new default, but that replica cannot filter incoming data. Drain old writers before relying on filtering.

The project API accepts partial updates. For example:

```json
{
  "dataScrubber": true,
  "dataScrubberDefaults": true,
  "sensitiveFields": ["passport"],
  "safeFields": ["tokenCount"],
  "scrubEmails": true,
  "scrubIPAddresses": true
}
```

- `dataScrubber` enables extra sensitive fields and, when `dataScrubberDefaults` is on, built-in rules. Sensitive names match case-insensitive substrings, so `passport` covers `myPassportNumber`. Defaults cover password, secret, token, credential, auth and key names such as `api_key`. Session and CSRF names are checked in cookies. This can catch unrelated fields like `author`. `safeFields` exempts exact names regardless of case from name matching. Each list accepts 32 names of up to 64 bytes each.
- Default value checks look for 13–19 digit cards with a valid Luhn checksum, PEM private key headers, bearer credentials, JWT-like strings and passwords in URLs. Sensitive keys replace the value with `[Filtered]`. In messages, exception values, feedback and breadcrumbs only the match changes: `Cannot invoice ana@example.com` becomes `Cannot invoice [email]` with email filtering enabled. Other markers include `[ip]`, `[creditcard]`, `[pemkey]`, `[jwt]`, `[password]` and `Bearer [token]`. An unterminated private key consumes the remaining text. Query and cookie strings retain neighboring parameters. An encoded match can replace a whole path segment or parameter value. Safe names do not bypass these checks.
- Email and IP filtering are independent and initially off. Email filtering hides addresses in text and clears feedback contact addresses. IP filtering drops `ip_address`, `REMOTE_ADDR` and `client_ip`, filters forwarding headers, and looks for IPv4, IPv6 and `{{auto}}` in text. Failsafe keeps other user identifiers and does not invent an ID from the IP.
- Checks cover event values, including request data, frame variables, breadcrumbs, tags, source URLs, resolved file paths, CSP reports and feedback. JSON request bodies sent as strings are parsed too. Content deeper than 64 levels is filtered. The issue still uses the original grouping digests so changing settings does not split an issue.

Filter at the SDK too. These rules can miss encoded, fragmented or unfamiliar formats and arbitrary personal data. Keep secrets out of field names, event IDs, releases and uploaded source files. The server preserves top-level `event_id` and `release`, stack frame function names and source lines, including those resolved from source maps. Avoid hard-coded secrets in code. Uploaded source maps remain unchanged. Grouping digests are deterministic and can reveal that two inputs match.

## Content Security Policy reports

Copy **CSP report address** from the project. It uses the same public key as the DSN. Update both when you rotate the key. Serve the site and receiver over HTTPS. For example, replace `ADDRESS` in these response headers with the copied URL:

```http
Reporting-Endpoints: errors="ADDRESS"
Content-Security-Policy-Report-Only: img-src 'self'; report-uri ADDRESS; report-to errors
```

A browser that supports `report-to` can batch reports and send them later. Older browsers use `report-uri`. Report-only policies let the resource load. To enforce the policy, use `Content-Security-Policy`. Reports can include page URLs, policy text and code samples. Check them for sensitive data before enabling reporting.

Open **Issues** and select a blocked resource. The Content Security Policy section shows the browser fields as text. Reports with the same effective directive and blocked host share an issue across paths and HTTP(S) schemes. Nondefault ports stay distinct. Local script violations distinguish unsafe inline code from evaluation when the policy identifies them.

POST JSON to `/api/{project}/security/?sentry_key={publicKey}` as `application/csp-report`, `application/reports+json` or `application/json`. Send at most 100 reports and 4 MiB after decompression. Each report and its converted event must fit in 1 MiB. A successful response can include skipped reports: other report types are ignored, and invalid or oversized items with identifiable boundaries do not prevent their neighbors from arriving. Browser extensions, localhost and selected injection sources are filtered. See [Usage](usage.md).

## Environments

Open **Project settings → Environments**. Owners, managers and admins can **Hide** or **Show** each name reported by an SDK. Hiding removes the name from the issue filter for that project. With all projects selected, the name stays available if another project shows it. Saved links still work. Failsafe keeps receiving events and evaluating alert rules. New events never undo your choice.

GET `environments/` under the project URL with `project:read`, or GET `/api/0/organizations/{organization}/environments/` with `org:read`. Both accept `visibility=visible` (default), `hidden` or `all`. A shared name can appear in both organization lists, once in each. Unnamed environments are omitted.

With `project:write`, PUT `{"isHidden":true}` or `{"isHidden":false}` to `environments/{name}/`. URL-encode the name. The public path `none` is reserved for the unnamed environment. Use settings to change a literal `none`.
