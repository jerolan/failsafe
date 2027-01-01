// GlitchTip queues logs and shares throttle settings. Failsafe commits before replying and counts logs and bytes separately (logs.spec.ts).
// GlitchTip’s n-plus-one/ ranks average repetitions across transactions. The Performance findings view
// requires an actual qualifying sequence within one segment, following Sentry (findings.spec.ts).
// GlitchTip stores embedded spans with optional DuckDB. Failsafe stores both SDK formats in PostgreSQL (spans.spec.ts).
// GlitchTip queues transactions for a worker. Failsafe commits each observation before replying,
// and uses separate error and transaction capacities (performance.spec.ts).
// Organization providers label unverified claims and cap membership at manager. Only separate mailbox proof enables recovery (oidc.spec.ts).
// GlitchTip uses allauth path keys. Recovery here uses fragments, operator fallback and clears unverified credentials (recovery.spec.ts).
// Unlike GlitchTip, registration defaults to closed even on a new server. Setup requires the operator code. See registration.spec.ts.
// GlitchTip 7 delegates instance administration to Django and exposes public
// settings. Failsafe uses session-only operator pages and a fixed state summary.
// An ordinary bearer token never inherits the operator creation exemption.
import { readFile } from "node:fs/promises";
import { corpus, envelope, newId, post, replay } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, listIssues, logIn, owner, setUp, test, until } from "../harness.ts";
import { cases, type Observation, observe, releases, type Resolved, searches, sourceMaps } from "../reference/cases.ts";

/** Failsafe differs from GlitchTip here on purpose. */
// GlitchTip accepts organization members and team slugs. Sentry also accepts
// numeric actor IDs, checks project grants in closed organizations, and supports
// assigned: and is:unassigned searches (assignment.spec.ts).
// GlitchTip enables passkeys. We require verification for every passwordless assertion,
// plus explicit confirmation of discoverability at enrollment (keys.spec.ts).
// Team grants use Sentry project:write, and removing a grant also requires
// access to that team. Managers can close membership; members may still leave.
// There are no team endpoint recordings in this corpus (teams.spec.ts).
// GlitchTip accepts one step of drift and previews recovery codes. We follow Sentry's two steps,
// issue ten codes on confirmation and store only hashes, so they cannot be displayed again (mfa.spec.ts).
// Membership follows Sentry: no primary owner or set_owner, no changing your own
// role, and the last owner or manager must remain (members.spec.ts).
// Profile updates merge validated options. Only sessions can write. Operators can issue
// single-use links without email and users can revoke active sessions (profile.spec.ts).
// GlitchTip accepts only name. Like Sentry, owners can change the slug too;
// old organization addresses redirect (organizations.spec.ts).
// Archived events retain navigation and tags through PostgreSQL indexes. Each
// event has its own object instead of sharing a Parquet file (archive.spec.ts).
// Environment updates accept isHidden alone. Like Sentry, the public path none
// denotes the unnamed environment and invalid visibility returns 400 (environments.spec.ts).
// GlitchTip links raw web paths. Project mappings target repository lines instead (source-links.spec.ts).
// GlitchTip returns first-release commits. We also rank suspects and apply fix messages (commits.spec.ts).
// Failsafe enables secret filtering for new projects, matches sensitive names by
// substring and preserves text around matches. GlitchTip uses the installation default,
// tokenizes field names and anonymizes IPs (projects.spec.ts, alerts.spec.ts).
// Relay scrubs before Sentry groups. Failsafe retains only the original grouping
// digests so a policy change cannot split an issue. We also filter matches in
// exception values that Relay exempts, to keep secrets out of titles and search.
// GlitchTip accepts only csp-report. We also accept Reporting API batches, filter noise,
// and use Relay titles and violated policies as culprits (csp.spec.ts).
// Chat uses bounded text instead of rich issue cards to keep event markup inert.
// Failsafe reports body-level refusals too (chat.spec.ts).
// GlitchTip ignores a repeated dialog submission and looks up the issue only at receipt.
// Failsafe replaces the answer and resolves late events on read (feedback.spec.ts).
// GlitchTip stores key limits without enforcing them and samples projects randomly.
// Enforce fixed windows and reserve monthly shares as Sentry does so a loop
// cannot spend another project's allocation (limits.spec.ts).
const ingest: Record<string, Partial<Observation> & { why: string }> = {
  "envelope without a final slash": { status: 200, issues: ["Case 2 | error | 1"], why: "GlitchTip fails with an internal error" },
  "event of 4 MB": { status: 413, issues: [], why: "Sentry has a limit of 1 MB for an event" },
  "event id is not valid": { issues: ["Case 10 | error | 1"], why: "A new ID keeps an error that GlitchTip drops without a message" },
  "wrong types in the event": { issues: ["Case 17 | error | 1"], why: "One bad field must not lose the error" },
  "empty event": { issues: ["<unlabeled event> | error | 1"], why: "Sentry names an event without a label this way" },
  "two events in one envelope": { issues: ["Case 6 | error | 2"], why: "Only the number changes, and the newest event names the issue" },
  "empty store event": { status: 200, issues: ["<unlabeled event> | error | 1"], why: "The envelope endpoint of GlitchTip accepts the same event" },
  "unsupported items around an event": { issues: ["Case 90 | error | 1"], why: "GlitchTip stops at the first type that it does not know, and loses the event" },
  "unknown item before an event": { issues: ["Case 11 | error | 1"], why: "The protocol tells servers to ignore unknown items, not the items after them" },
  // The SDK receives success only after its event is stored.
  "only an event that is not JSON": { status: 400, why: "Nothing was stored" },
  "length over the end": { status: 400, why: "Nothing was stored" },
  "event that is not JSON before an event": { status: 400, why: "One of the events was not stored" },

  "sdk node-fingerprint": { issues: ["Error: Another text | error | 2", "Error: Default and more | error | 1"], why: "The newest event names the issue" },
  "group: different text": { issues: ["ValueError: Bad order | error | 2"], why: "The application stack matches despite the new value" },
  "group: different transaction": { issues: ["ValueError: Bad cart | error | 2"], why: "The application stack matches across transactions" },
  "group: other data": { issues: ["ValueError: Bad cart | fatal | 2"], why: "The newest event supplies the level" },
  "group: fingerprint joins": { issues: ["ValueError: Bad order | error | 2"], why: "The newest event names the issue" },
  "group: default fingerprint and more, different errors": { issues: ["ValueError: Bad order | error | 2"], why: "Both the stack and the extra fingerprint part match" },
  "group: messages with different levels": { issues: ["Stock is low | info | 2"], why: "The newest event supplies the level" },
  "group: message with parameters": { issues: ["Shop has 4 | error | 2"], why: "The template matches despite different parameters" },
  "group: default fingerprint without spaces": { issues: ["ValueError: Bad cart | error | 2"], why: "The spaces have no meaning" },
  "group: fingerprint parts that join to equal text": {
    issues: ["ValueError: Bad cart | error | 1", "ValueError: Bad cart | error | 1"],
    why: "Different fingerprints are different issues",
  },
  "group: message with more than one line": { issues: ["Line 1 | error | 1"], why: "Sentry uses the first line as the issue title" },
};

const decisions = {
  trace: { why: "GlitchTip 7.0.0 has no trace route in apps/performance/api.py. Join visible services by trace ID." },
  transactionDetail: { why: "Show individual recorded spans and related errors; GlitchTip lists aggregated span groups for a transaction group." },
  transactionTrend: { why: "Use exact transaction durations and group identity for trends. Rank database spans by stored time and return a retained example when available." },
  transactionGroups: { why: "Like Sentry, compute statistics over the selected time range, exclude ok, unknown and cancelled from failures and report exact stored percentiles instead of cumulative histogram estimates." },
  social: {
    setup: "Configure each instance app through environment secrets alongside OIDC. No Django admin, provider tokens in storage or automatic membership; a provider identifies a user, not an organization.",
    proof: "Use OpenID for Google, GitLab, Microsoft and Okta. Bind Microsoft subjects to the verified tenant issuer. Never use email for matching. Unlike generic OpenID, allow new social users with unconfirmed addresses because Gitea and Nextcloud supply no proof and Microsoft email is mutable. Mailbox recovery revokes unconfirmed connections.",
  },
  openID: {
    configuration: "Use operator secrets in the environment instead of GlitchTip SocialApp administration. Keep credentials out of the database and the operator API.",
    signup: "Inherit ENABLE_USER_REGISTRATION like GlitchTip settings and users/utils.py. Keep setup code mandatory even for the first user so a provider cannot appoint the operator.",
    ownership: "Require verified email for creation and confirmed local ownership before linking. Never merge by address, even for a trusted issuer: the original registrant might control the password. Use a common failure message to avoid disclosing accounts.",
    factors: "Follow Sentry auth/helper.py through local second factor verification. Count only discoverable passkeys, a password or a configured identity for removal, since a second factor cannot start a login.",
    recovery: "Use the existing three-hour session rule for a first password and connections. Keep verified mailbox recovery available to users who lose provider access.",
    invitations: "Instance login grants no role. Return to explicit invitation acceptance after authentication; closed social signup still requires invitation registration by password, since GlitchTip exempts only organization providers.",
    protocol: "Use the OIDC library, S256 and a browser-bound single-use database flow. Allow trusted private issuers for operator configuration. Restrict redirects to fixed local destinations to avoid open redirects.",
  },
  notifications: {
    audience: "Keep GlitchTip team membership and default-on project overrides. Recheck access, suspension and preferences before every attempt so departed members cannot receive pending alerts.",
    mailbox: "Use the login address like GlitchTip, including unconfirmed upgraded accounts. Sentry falls back to the primary address and requires verification for custom notification addresses. We offer no alternate destination.",
    fixed: "Keep existing fixed destinations independent of subscriptions, including when both routes match. Send a separate message per address for privacy and retry only failed deliveries.",
    access: "Require a session like other profile settings. Check current project visibility before listing or changing overrides to avoid disclosing private projects.",
    history: "Show membership numbers instead of private mailboxes. Use a Profile link instead of Sentry signed unsubscribe tokens so changes require a session. Fixed recipients may not have accounts.",
  },
  deletion: {
    organization: "GlitchTip soft-deletes via org:admin. Require the current name even on the API to avoid mistakes. Use Sentry’s pending state, owner email and cancellation with a 24-hour deadline. Allow owner cancellation via PUT like Sentry, or from Organization settings without an active membership context.",
    account: "GlitchTip blocks owners. Sentry user_details automatically includes sole ownerships. Require explicit selection or another owner so a stale form cannot silently delete an organization. Require the primary address and a recent session like other security changes. Keep one active operator for recovery.",
    history: "Sentry deactivates users. Keep attribution on comments and assignments but remove the account and credentials so an operator cannot restore it. Keep operator audit IDs for accountability.",
    ingestion: "Reject paused DSNs like deleted projects (403). This server has no separate Relay or buffer for replay. Queued alert deliveries pause with their project.",
  },
  addresses: {
    pending: "List pending addresses like GlitchTip, unlike Sentry signed additions. Give the same response for other accounts’ addresses to prevent enumeration. Only mailbox proof can claim a secondary.",
    unique: "Reserve primary logins even before confirmation for upgrade compatibility. Unlike Sentry, confirmed secondaries also exclude registration and confirmation by other accounts.",
    security: "Require a recent browser session, a confirmed primary and SMTP for additions and switches. This keeps unproven accounts out of invitations by alias and guarantees a queued notice. Use Sentry 400 for protected changes.",
    proof: "Keep single-use 48-hour links and the existing confirmation page. Reject replay instead of Sentry’s idempotent success. Limit changes by IP and user because accounts can lack an organization.",
    invite: "Allow the login or a confirmed secondary, even for copied invitations. Sentry permits an existing signed-in account; forwarding must not grant access here.",
    authors: "Like Sentry, suggest eligible members by confirmed primary or secondary email. Without SMTP there is no confirmation path, so also accept the primary for suggestions only. Return user IDs to the picker, never account address lists (commits.spec.ts).",
    login: "Keep login, operator lookup and recovery on the primary. A secondary never authenticates or receives a password link. Failsafe has no separate Sentry username or per-project mailbox preference.",
  },
  // GlitchTip has no recorded invitation cases. invitations.spec.ts exercises these decisions.
  invitations: {
    existingAccount: "Require full login and the invited address: forwarding a link must not admit another account.",
    newAccount: "Bind registration to the invited address. Only the distinct emailed link confirms it; the manager can share the copy without mailbox access.",
    inviter: "Recheck current authority at acceptance: a departed or demoted manager must not retain a way to grant access.",
  },
  ingest,
};

test("Failsafe answers, stores, and groups like GlitchTip", async ({ server, database }) => {
  const session = await setUp(server);
  const projects = [];
  // One project for each case, and one more. The cases take time to build.
  const { length } = await cases();
  for (let i = 0; i <= length; i++) projects.push(await createProject(server, session));
  const observed = await observe(
    projects.map((project) => dsnFor(project, server)),
    async () => {
      const lists = await database.sql(`
        select coalesce(json_agg(concat_ws(' | ', i.title, i.level, i.event_count)) filter (where i.event_count > 0), '[]')
        from projects p left join issues i on i.project_id = p.id group by p.id order by p.id`);
      return lists.replaceAll(/, *\n/g, ", ").split("\n").map((list) => JSON.parse(list) as string[]);
    },
  );
  const expected = JSON.parse(await readFile(new URL("../reference/ingest.json", import.meta.url), "utf8")) as Record<string, Observation>;
  for (const [name, { why: _, ...change }] of Object.entries(decisions.ingest)) {
    const decided = { ...expected[name]!, ...change };
    expect(expected[name], `${name} is not a difference anymore`).not.toEqual(decided);
    expected[name] = decided;
  }
  expect(observed).toEqual(expected);
});

interface Field {
  key: string;
  value: string;
}

interface Contents {
  tags: Record<string, string>;
  user: Record<string, unknown>;
  /** The type, the value, and the number of frames. */
  exceptions: [string, string, number][];
  breadcrumbs: string[];
  contexts: string[];
}

test("a developer reads and finds the same data of real SDK events as in GlitchTip", async ({ server }) => {
  const session = await setUp(server);
  const names = new Map<string, string>();
  const requests = Map.groupBy(await corpus(), ({ name }) => `sdk ${name.replace(/-\d+$/, "")}`);
  for (const [name, all] of requests) {
    const project = await createProject(server, session);
    names.set(project.slug, name);
    for (const request of all) expect((await replay(request, dsnFor(project, server))).status).toBe(200);
  }
  const observed: Record<string, Record<string, Contents>> = Object.fromEntries([...names.values()].map((name) => [name, {}]));
  const headers = { authorization: `Bearer ${await createToken(server, session, ["event:read"])}` };
  for (const { id, title, project } of await listIssues(server, session)) {
    const event = await (await fetch(`${server.url}/internal/issues/${id}/events/latest`, { headers: { cookie: session.cookie } })).json();
    const object = (fields: Field[] | null) => Object.fromEntries((fields ?? []).map(({ key, value }) => [key, value]));
    const base = `${server.url}/api/0/organizations/acme/issues/${id}`;
    const latest = await (await fetch(`${base}/events/latest/`, { headers })).json();
    const json = await (await fetch(`${base}/events/${event.id}/json/`, { headers })).json();
    // The JSON uses the same visible fields as the page. The public event uses GlitchTip camel case.
    expect(latest.eventID).toBe(event.id);
    expect(json.event_id).toBe(event.id);
    expect(object(latest.tags)).toEqual(object(event.tags));
    expect(json.tags).toEqual(object(event.tags));
    observed[names.get(project.slug)!]![title] = {
      tags: object(event.tags),
      user: object(event.user),
      // The interface of Failsafe has the most recent one first.
      exceptions: (event.exceptions ?? []).map((e: { type: string; value: string; frames: unknown[] | null }) => [e.type, e.value, e.frames?.length ?? 0]).reverse(),
      breadcrumbs: (event.breadcrumbs ?? []).map(({ message }: { message: string }) => message).reverse(),
      contexts: (event.contexts ?? []).map(({ name }: { name: string }) => name),
    };
  }
  const expected = JSON.parse(await readFile(new URL("../reference/events.json", import.meta.url), "utf8")) as typeof observed;
  // Failsafe differs from GlitchTip here on purpose.
  // GlitchTip returns the newest event under the first title.
  const joined = expected["sdk node-fingerprint"]!;
  joined["Error: Another text"] = joined["Error: Timeout A"]!;
  delete joined["Error: Timeout A"];
  for (const [name, issues] of Object.entries(expected)) {
    for (const [title, event] of Object.entries(issues)) {
      const browser = name.startsWith("sdk browser");
      // A context without data does not show. GlitchTip has an unknown device for each browser on a computer.
      const empty = browser ? "device" : "cloud_resource";
      event.contexts = event.contexts.filter((context) => context !== empty);
      // The parsers of the user agent write this name in different ways.
      if (browser) for (const key of ["browser", "browser.name"]) event.tags[key] = event.tags[key]!.replace("HeadlessChrome", "Headless Chrome");
      if (title === "Object.message") {
        // The SDK sends no type for a message. GlitchTip shows "Error".
        event.exceptions = event.exceptions.map(([, value, frames]) => ["", value, frames]);
      }
    }
  }
  // This SDK sends the stack trace of a message in its thread. GlitchTip does not show it.
  expected["sdk python-message"]!["Stock is low"]!.exceptions = [["", "", 2]];
  expect(observed).toEqual(expected);

  const found: Record<string, string[]> = {};
  for (const search of searches) {
    found[search] = (await listIssues(server, session, search)).map(({ title, project }) => `${names.get(project.slug)} | ${title}`).sort();
  }
  const expectedSearches = JSON.parse(await readFile(new URL("../reference/searches.json", import.meta.url), "utf8")) as typeof found;
  for (const [search, all] of Object.entries(expectedSearches)) {
    // Their title is a function, but the text of the message finds them too.
    if (search === "query=stock+low") all.push("sdk browser-message | Object.message", "sdk node-message | Object.message");
    expectedSearches[search] = all.map((item) => item.replace("sdk node-fingerprint | Error: Timeout A", "sdk node-fingerprint | Error: Another text")).sort();
  }
  expect(found).toEqual(expectedSearches);
});

test("a build uses the release API as in GlitchTip", async ({ server }) => {
  const session = await setUp(server);
  const { slug } = await createProject(server, session);
  const token = await createToken(server, session, ["org:read", "project:read", "project:releases"]);
  const observed = await releases(server.url, token, "acme", slug);
  const expected = JSON.parse(await readFile(new URL("../reference/releases.json", import.meta.url), "utf8")) as typeof observed;
  // Failsafe differs from GlitchTip here on purpose.
  Object.assign(expected, {
    // An empty list hides an error in the settings of the build.
    "unknown organization": "404",
    "unknown project": "404",
    // GlitchTip finalizes each release when it starts. Then "finalize" has no meaning.
    "create without a date": '201 {"version":"a@2","ref":null,"released":null,"projects":["shop"]}',
    // Sentry uses 400 for a request that is not correct, not 422.
    "no version": "400",
    "no projects": "400",
    "empty projects": "400",
    "unknown project in the release": "400",
    "wrong date": "400",
    // No client can use these versions in a path or in a list. GlitchTip fails for the long one.
    "empty version": "400",
    "line break in the version": "400",
    "version of 256 characters": "400",
    "list after the deletion": '200 ["a@2"]',
  });
  expect(observed).toEqual(expected);
});

test("source maps give the same places as in GlitchTip", async ({ server }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const token = await createToken(server, session, ["project:releases"]);
  let last = 0;
  const observed = await sourceMaps({ url: server.url, token, org: "acme", project: project.slug }, dsnFor(project, server), async () => {
    // Several builds can now report the same application stack.
    const issues = await until("the event arrives", async () => {
      const all = await listIssues(server, session, "status=all&sort=last_seen");
      return all.reduce((sum, issue) => sum + issue.event_count, 0) > last && all;
    });
    last++;
    const { id, title, culprit } = issues[0]!;
    const event = await (await fetch(`${server.url}/internal/issues/${id}/events/latest`, { headers: { cookie: session.cookie } })).json();
    return {
      title,
      culprit,
      // The interface of Failsafe has the most recent call first.
      frames: event.exceptions[0].frames.toReversed().map((f: Resolved["frames"][0]) => ({
        file: f.file, function: f.function, line: f.line, column: f.column, code: f.code, before: f.before ?? [], after: f.after ?? [], in_app: f.in_app,
      })),
    };
  });
  const expected = JSON.parse(await readFile(new URL("../reference/sourcemaps.json", import.meta.url), "utf8")) as typeof observed;
  // Failsafe differs from GlitchTip here on purpose.
  for (const issue of Object.values(expected)) {
    // GlitchTip names the generated file in the place of an issue, and the original function.
    const { file, function: inner } = issue.frames.at(-1)!;
    if (!file.startsWith("/js/")) issue.culprit = `${inner}(${file})`;
  }
  // A query is not a part of the name of a file.
  const { frames, culprit } = expected["release"]!;
  Object.assign(expected["release and a query"]!, { frames, culprit });
  // A dist tells which build runs. The files of a different build can show the wrong source code.
  for (const name of ["release with another dist", "release without the dist"]) {
    const { frames, culprit } = expected["unknown release"]!;
    Object.assign(expected[name]!, { frames, culprit });
  }
  expect(observed).toEqual(expected);
});

// GlitchTip 7.0.0 selects the largest ID and accepts event:write for deletion.
// Sentry selects the oldest issue and requires event:admin to delete.
test("project bulk merge returns the oldest issue ID and preserves its status", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  for (const name of ["First", "Second"]) await post(dsn, envelope(newId(), name));
  const [second, first] = await listIssues(server, session);
  const times = await database.sql("select min(first_seen),max(last_seen) from issues");
  const token = await createToken(server, session, ["event:write"]);
  const url = `${server.url}/api/0/projects/acme/${project.slug}/issues/`;
  const put = (query: string, body: object) => fetch(url + query, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect((await put(`?id=${first!.id}`, { status: "ignored" })).status).toBe(200);
  const result = await put(`?id=${second!.id}&id=${first!.id}`, { merge: 1 });
  expect(await result.json()).toMatchObject({ merge: first!.id });
  expect(await listIssues(server, session, "status=all")).toMatchObject([{ id: first!.id, status: "ignored", event_count: 2 }]);
  expect(await database.sql("select first_seen,last_seen from issues where event_count>0")).toBe(times);
});

// GlitchTip 7.0.0's update_project_key returns the existing row without applying
// the payload. Follow Sentry: both fields persist, and Relay rejects the key.
test("client key updates persist the label and active state", async ({ server }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const token = await createToken(server, session, ["project:write"]);
  const id = new URL(project.dsn).username;
  const url = `${server.url}/api/0/projects/acme/shop/keys/${id}/`;
  const headers = { Authorization: `Bearer ${token}` };
  const changes = { name: "Old build", isActive: false, rateLimit: { count: 20, window: 60 } };
  expect((await fetch(url, { headers, method: "PUT", body: JSON.stringify(changes) })).status).toBe(200);
  expect(await (await fetch(url, { headers })).json()).toMatchObject({ ...changes, id, public: id, dsn: { public: project.dsn } });
  expect(await (await fetch(`${server.url}/internal/projects/shop`, { headers: { cookie: session.cookie } })).json()).toMatchObject({ dsn: "" });
});

// GlitchTip returns sparse issue aggregates on a separate endpoint. Like
// Sentry, include empty UTC buckets in the group list. Unlike GlitchTip's
// subscription totals, Usage counts only retained errors and local outcomes.
test("issue statistics include empty UTC hours and days", async ({ server }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  await post(dsnFor(project, server), envelope(newId(), "Missing order"));
  const token = await createToken(server, session, ["event:read"]);
  const headers = { authorization: `Bearer ${token}` };
  for (const [period, size, step] of [["24h", 24, 3600], ["14d", 14, 86400]] as const) {
    const response = await fetch(`${server.url}/api/0/organizations/acme/issues/?statsPeriod=${period}`, { headers });
    expect(response.status).toBe(200);
    const points = (await response.json())[0].stats[period] as [number, number][];
    expect(points).toHaveLength(size);
    expect(points[0]![0] % step).toBe(0);
    expect(points.map(([time]) => time)).toEqual(Array.from({ length: size }, (_, i) => points[0]![0] + i * step));
    expect(points.reduce((total, [, count]) => total + count, 0)).toBe(1);
  }
});

test("unlike GlitchTip 7, an earlier release keeps the fix", async ({ server }) => {
  // GlitchTip reopens on any different release ID. Sentry expects older clients to lack the fix.
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const send = (release: string) => post(dsn, envelope(newId(), "Receipt missing").replace(/}\n$/, `,"release":"${release}"}\n`));
  await send("app@3");
  const [issue] = await listIssues(server, session);
  const response = await fetch(`${server.url}/internal/issues`, {
    method: "PATCH", headers: session, body: JSON.stringify({ ids: [issue!.id], status: "resolved", statusDetails: { inRelease: "app@3" } }),
  });
  expect(response.status).toBe(204);
  await send("app@2");
  expect(await listIssues(server, session, "status=resolved")).toMatchObject([{ id: issue!.id, event_count: 2 }]);
});

test("unlike GlitchTip 7, the fixed release itself regresses", async ({ server }) => {
  // Sentry expects the fix to work in this release. GlitchTip protects an equal release ID.
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const send = () => post(dsn, envelope(newId(), "Receipt missing").replace(/}\n$/, ',"release":"app@3"}\n'));
  await send();
  const [issue] = await listIssues(server, session);
  expect((await fetch(`${server.url}/internal/issues`, {
    method: "PATCH", headers: session, body: JSON.stringify({ ids: [issue!.id], status: "resolved", statusDetails: { inRelease: "app@3" } }),
  })).status).toBe(204);
  await send();
  expect(await listIssues(server, session)).toMatchObject([{ id: issue!.id, regressed_at: expect.any(String) }]);
});

// GlitchTip permits blank text and manager overrides on organization routes.
// Sentry trims text and looks up a note for its author only, even for owners.
test("only the author can change a comment, even when the reader owns the organization", async ({ server, database, page, context }) => {
  const session = { cookie: await logIn(server, context) };
  const project = await createProject(server, session);
  await post(dsnFor(project, server), envelope(newId()));
  const issue = (await listIssues(server, session))[0]!;
  const path = `${server.url}/internal/issues/${issue.id}/comments`;
  expect((await fetch(path)).status).toBe(401);
  expect((await page.request.post(path, { data: { text: " \n " } })).status()).toBe(400);
  // Invites and account deletion have no UI yet.
  await database.sql(`with author as (insert into users(email,password_hash)
    select 'writer@example.org',password_hash from users returning id)
    insert into members(organization_id,user_id,role) select organizations.id,author.id,'member' from organizations,author`);
  const writer = await context.browser()!.newContext();
  try {
    const login = await writer.request.post(`${server.url}/internal/login`, { data: { ...owner, email: "writer@example.org" } });
    expect(login.ok()).toBe(true);
    const response = await writer.request.post(path, { data: { text: "  Evidence  " } });
    expect(response.status()).toBe(201);
    const note = await response.json();
    expect(note).toMatchObject({ data: { text: "Evidence" }, user: { email: "writer@example.org" }, type: "note" });
    await page.goto(`${server.url}/issues/${issue.id}`);
    const item = page.getByRole("region", { name: "Comments" }).getByRole("article");
    await expect(item).toContainText("Evidence");
    await expect(item.getByRole("button")).toHaveCount(0);
    expect((await page.request.put(`${path}/${note.id}`, { data: { text: "tampered" } })).status()).toBe(404);
    expect((await page.request.delete(`${path}/${note.id}`)).status()).toBe(404);
    await database.sql("delete from users where email='writer@example.org'");
    await page.reload();
    await expect(item).toContainText("Deleted user");
    await expect(item).toContainText("Evidence");
  } finally {
    await writer.close();
  }
});

test("unlike GlitchTip 7, release updates replace ordered history and keep deploy names and archive status", async ({ server, database }) => {
  const session = await setUp(server);
  await createProject(server, session);
  const token = await createToken(server, session, ["org:read", "org:write", "project:releases"]);
  const call = (path: string, method = "GET", body?: unknown) => fetch(`${server.url}/api/0/organizations/acme/${path}`, {
    method, headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const repo = { name: "example/shop", url: "javascript:alert(1)", provider: { id: "git", name: "Git" }, externalSlug: "shop" };
  expect((await call("repos/", "POST", repo)).status).toBe(201);
  expect((await call("repos/", "POST", repo)).status).toBe(409);
  expect(await (await call("repos/")).json()).toMatchObject([repo]);
  expect(await (await call("repos/?query=SHOP")).json()).toMatchObject([repo]);
  expect(await (await call("repos/?query=missing")).json()).toEqual([]);
  const release = "releases/v1/";
  const older = { id: "aaa", repository: repo.name, timestamp: "2025-02-01T00:00:00Z" };
  const newer = { ...older, id: "bbb", timestamp: "2025-03-01T00:00:00Z", message: "Checkout", author_name: "Sam", author_email: "sam@example.org", patch_set: [{ type: "M", path: "cart.js" }] };
  const create = await call("releases/", "POST", { version: "v1", projects: ["shop"], commits: [older, newer] });
  expect(await create.json()).toMatchObject({ commitCount: 2, lastCommit: { id: "bbb", author: { name: "Sam" } } });
  expect(await database.sql("select patch_set->0->>'path' from release_commits where position=0")).toBe("cart.js");
  const first = await call(`${release}commits/?per_page=1`);
  expect(await first.json()).toMatchObject([{ id: "bbb" }]);
  expect(first.headers.get("link")).toContain('rel="next"; results="true"; cursor="1"');
  expect(await (await call(`${release}commits/?per_page=1&cursor=1`)).json()).toMatchObject([{ id: "aaa" }]);
  for (const invalid of [
    { refs: [{ repository: repo.name, previousCommit: "aaa", commit: "bbb" }] },
    { refs: [{ repository: "missing", commit: "aaa" }] },
    { commits: Array(1001).fill(older) },
    { commits: [{ ...older, message: "x".repeat(16385) }] },
    { commits: [{ ...newer, patch_set: Array(1001).fill(newer.patch_set[0]) }] },
  ]) expect((await call(release, "PUT", invalid)).status).toBe(400);
  expect(await (await call(release)).json()).toMatchObject({ commitCount: 2 });
  expect(await (await call(release, "PUT", { commits: [older], status: "archived" })).json()).toMatchObject({ commitCount: 1, lastCommit: { id: "aaa" } });
  expect(await (await call("releases/")).json()).toEqual([]);
  expect(await (await call("releases/?status=archived")).json()).toMatchObject([{ version: "v1" }]);
  expect((await call("releases/?status=other")).status).toBe(400);
  for (const dateFinished of [newer.timestamp, older.timestamp]) {
    const result = await call(`${release}deploys/`, "POST", { name: "Store", environment: "production", dateFinished });
    expect(result.status).toBe(201);
  }
  expect(await (await call(release)).json()).toMatchObject({ deployCount: 2, lastDeploy: { name: "Store", dateFinished: expect.stringContaining("2025-02-01") } });
  expect(await (await call(`${release}deploys/`)).json()).toHaveLength(1);
  expect(await (await call(release, "PUT", { refs: [] })).json()).toMatchObject({ commitCount: 0, lastCommit: null });
});

// GlitchTip's OTLP view assumes protobuf for other media types and queues
// without partial feedback. Fail early on MIME errors like Relay and report
// permanent losses per OTLP, so a sender won't resend committed siblings.
test("OTLP reports permanent record losses and refuses ambiguous media", async ({server,context,database})=>{
  const {origin,username} = new URL(dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server));
  const url = `${origin}/v1/logs/?glitchtip_key=${username}`;
  const bad = await fetch(url,{method:"POST",headers:{"Content-Type":"application/octet-stream"},body:""});
  expect(bad.status).toBe(415);
  const body = JSON.stringify({resourceLogs:[{scopeLogs:[{scope:{name:"checkout"},logRecords:[{eventName:"authorized"},{timeUnixNano:"1"}]}]}]});
  const r = await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body});
  expect(await r.json()).toMatchObject({partialSuccess:{rejectedLogRecords:"1"}});
  // GlitchTip drops scope metadata. Retain the Relay namespace for correlation.
  expect(await database.sql(`select attributes->'instrumentation.name'->>'value' from logs where attributes->'event.name'->>'value'='authorized'`)).toBe("checkout");
});

// GlitchTip 7 apps/logs/api.py: literal ILIKE, UUID lookup and resource inventory.
// The 7.0.0 reference returned severityNumber:null and data:{amount:12}.
// Failsafe infers severity, retains promoted attributes and uses event time for lastSeen.
// Failsafe uses the event nanoseconds and sequence for IDs instead of UUIDv7,
// derives resources from visible retained rows, and reserves typed syntax for the UI.
// GlitchTip lists the organization's 100 most recently seen resources across days.
// Failsafe limits each read to one UTC receipt day to bound scans and checks project
// visibility on every page. Follow Link even on an empty day; merge by type and name.
// Legacy otel_log: GlitchTip unwraps scalars and defaults missing bodies to "".
// Failsafe follows Relay for boolean and array bodies (JSON text) and decodes
// array attributes to searchable values instead of retaining AnyValue wrappers.
test("GlitchTip log list, detail and resources", async ({server,context,database}) => {
  const session = {cookie:await logIn(server,context)};
  const project = await createProject(server,session);
  const token = await createToken(server,session,["event:read"]);
  const call = (suffix:string) => fetch(`${server.url}/api/0/organizations/acme/logs/${suffix}`,{headers:{Authorization:`Bearer ${token}`}});
  const record = {timestamp:Date.now()/1000,level:"warn",trace_id:newId(),body:"Paid 10%_",attributes:{"sentry.service":{type:"string",value:"checkout"},amount:{type:"integer",value:12}}};
  const payload = `{}\n{"type":"log","content_type":"application/vnd.sentry.items.log+json","item_count":2}\n${JSON.stringify({items:[record,record]})}\n`;
  expect((await post(dsnFor(project,server),payload)).ok).toBe(true);
  const list = await call(`?project=${new URL(project.dsn).pathname.split("/").pop()}&level=WARNING&query=paid%2010%25_&limit=1`);
  expect(list.status).toBe(200);
  expect(list.headers.get("x-hits")).toBe("2");
  expect(list.headers.get("x-max-hits")).toBe("1000");
  const [row] = await list.json();
  expect(row).toMatchObject({body:record.body,level:"warn",service:"checkout",severityNumber:13,data:{amount:12,"sentry.service":"checkout"}});
  expect(await (await call(`${row.id}/`)).json()).toEqual(row);
  const cursor = list.headers.get("link")!.match(/cursor="([^"]+)"/)![1];
  const next = await (await call(`?limit=1&cursor=${cursor}`)).json();
  expect(next).toHaveLength(1);
  expect(next[0].id).not.toBe(row.id);
  expect(await (await call("resources/?resource_type=service")).json()).toMatchObject([{type:"service",name:"checkout"}]);
  await database.sql(`do $$ declare d date := (now() at time zone 'UTC')::date-1; begin
    execute format('create table logs_%s partition of logs for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    update logs set day=d;
  end $$`);
  const today = await call("resources/?resource_type=service");
  expect(await today.json()).toEqual([]);
  const older = today.headers.get("link")!.match(/cursor="([^"]+)"/)![1];
  expect(await (await call(`resources/?resource_type=service&cursor=${older}`)).json()).toMatchObject([{type:"service",name:"checkout"}]);
});

// GlitchTip stores 256 hash buckets per resource and filters whole hours.
// Failsafe matches names and event bounds exactly, including partial hours.
// A timeout returns 503 instead of an incomplete series.
test("GlitchTip log statistics return observed UTC hours and zero-fill levels",async({server,context})=>{
  const session={cookie:await logIn(server,context)};
  const project=await createProject(server,session);
  const token=await createToken(server,session,["event:read"]);
  const hour=Math.floor(Date.now()/3600000)*3600;
  const items=[0,2,2].map((age,i)=>({timestamp:hour-age*3600,level:i?"warn":"info",trace_id:newId(),body:"Paid",attributes:{"sentry.service":{type:"string",value:"checkout"},"sentry.environment":{type:"string",value:"prod"}}}));
  expect((await post(dsnFor(project,server),`{}\n{"type":"log","item_count":3,"content_type":"application/vnd.sentry.items.log+json"}\n${JSON.stringify({items})}\n`)).ok).toBe(true);
  const stats=async(query:string)=>{
    const r=await fetch(`${server.url}/api/0/organizations/acme/logs/stats/?${query}`,{headers:{Authorization:`Bearer ${token}`}});
    expect(r.status).toBe(200);
    return r.json();
  };
  const data=await stats(`project=999&project=${new URL(project.dsn).pathname.split("/").pop()}&level=warning&level=INFO&service=other&service=checkout&environment=dev&environment=prod`);
  expect(data.intervals.map(Date.parse)).toEqual([(hour-7200)*1000,hour*1000]);
  expect(data.series).toEqual([{name:"info",data:[0,1]},{name:"warn",data:[2,0]}]);
  expect(await stats("service=missing")).toEqual({intervals:[],series:[]});
  expect((await stats("level=INFO")).series).toEqual([{name:"info",data:[1]}]);
  expect(await stats("project=999")).toEqual({intervals:[],series:[]});
});
