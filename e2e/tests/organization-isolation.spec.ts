import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, listIssues, Server, setUp, test } from "../harness.ts";
import { buildMinifiedApp, runCli } from "../sdks.ts";

const org = "/api/0/organizations/{org}";
const project = "/api/0/projects/{org}/{project}";
const recipient = { kind: "webhook", address: "https://example.com/hook" };
const rule = { name: "Beta rule", project: "private", quantity: 2, minutes: 5, recipients: [recipient] };
const mapping = { repository: "beta/private", url: "https://github.com/beta/private", provider: "GitHub", branch: "main", stack: "app/", source: "src/" };
const change = { status: "resolved" };

type Probe = { method: string; path: string; body?: unknown; query?: string; empty?: string; invalid?: string };

// Keep route patterns here, separate from fixture values. Every new registration
// needs either a probe or an explicit reason why it has no object to select.
// OTLP and cron check-ins are outside RegisterAPI: otlp.spec.ts and
// cron.spec.ts probe mismatched project keys on the ingestion mux.
function decisions() {
  const probes: Probe[] = [];
  const monitor = { name: "Changed", monitorType: "GET", url: "https://shop.example.invalid/", project: "2" };
  const add = (methods: string, path: string, options: Omit<Probe, "method" | "path"> = {}) => {
    for (const method of methods.split(" ")) probes.push({ method, path, ...options });
  };
  add("GET", "/status-pages/{org}/{page}");
  for (const base of ["/internal", org]) {
    add("GET PUT DELETE", base + "/monitors/{monitor}", { body: monitor });
    add("POST", base + "/monitors/{monitor}/rotate");
    add("GET", base + "/monitors/{monitor}/checks");
    add("POST", base + "/monitors", { body: monitor, invalid: "project" });
    add("POST", base + "/status-pages", { body: { name: "Other", monitors: [1] }, invalid: "monitors" });
    add("PUT", base + "/status-pages/{page}", { body: { monitors: [], isPublic: true } });
  }
  for (const base of ["/internal/projects/{slug}", project]) {
    add("GET PUT DELETE", base, { body: { name: "Changed" } });
    add("GET POST", base + "/keys", { body: { name: "Changed" } });
    add("GET PUT DELETE", base + "/keys/{key}", { body: { name: "Changed" } });
    add("GET POST", base + "/source-links", { body: mapping });
    add("DELETE", base + "/source-links/{mapping}");
    add("GET", base + "/environments");
    add("PUT", base + (base === project ? "/environments/{environment}" : "/environments"), { body: { name: "production", isHidden: true } });
  }
  for (const base of ["/internal/issues/{issue}", org + "/issues/{issue}", "/api/0/issues/{issue}"]) {
    const internal = base.startsWith("/internal");
    add("GET", base);
    add("GET", base + "/tags");
    add("GET", base + "/events");
    add("GET", base + "/events/{event}");
    if (!base.startsWith("/api/0/issues")) add("GET", base + "/events/{event}/json");
    add("GET", base + (internal ? "/feedback" : "/user-reports"));
    add("GET", base + "/hashes");
    add("PUT", base + "/hashes", { query: "?id={hash}" });
    if (!internal) {
      add("PUT DELETE", base, { body: change });
      add("GET", base + "/commits");
    }
    for (const suffix of internal ? ["/comments"] : ["/comments", "/notes"]) {
      add("GET POST", base + suffix, { body: { text: "New comment" } });
      add("PUT DELETE", base + suffix + "/{comment}", { body: { text: "Changed" } });
    }
  }
  add("GET", org + "/shortids/{issue}");
  add("GET PUT DELETE", "/internal/alert-rules/{rule}", { body: { ...rule, name: "Changed" } });
  add("GET", "/internal/alert-rules/{rule}/alerts");
  add("PUT", "/internal/log-limits", { body: { projects: { private: { items: 1 } } } });
  add("PUT", "/internal/limits", { body: { shares: { private: 5 } } });
  for (const base of ["/internal/releases/{version}", org + "/releases/{version}", project + "/releases/{version}"]) {
    add("GET PUT", base, { body: { ref: "changed" } });
    add("GET", base + "/commits");
    add("GET", base + "/files");
    add("DELETE", base + "/files/{file}");
    if (!base.startsWith(project)) add("GET", base + "/deploys");
    if (!base.startsWith("/internal")) {
      add("DELETE", base);
      add("GET", base + "/files/{file}");
    }
  }
  add("GET", "/internal/releases/{version}/issues");
  add("POST", org + "/releases/{version}/commits", { body: [] });
  add("POST", org + "/releases/{version}/deploys", { body: { environment: "production" } });
  add("GET POST", project + "/releases", { body: { version: "new" } });
  for (const base of ["/internal/issues", org + "/issues", project + "/issues"]) {
    add(base.startsWith(project) ? "PUT" : "PUT DELETE", base, { query: "?id={issue}", body: change });
  }
  add("PATCH", "/internal/issues");
  add("GET", "/internal/assignees", { query: "?id={issue}" });
  add("GET", "/internal/issues", { query: "?project={slug}", empty: "issues" });
  add("GET", "/internal/traces/{trace}");
  add("GET", "/internal/performance/{slug}/{transaction}");
  add("GET", "/internal/performance/findings", { query: "?project={slug}", empty: "array" });
  add("GET", "/internal/logs", { query: "?project={slug}", empty: "array" });
  add("GET", org + "/logs", { query: "?project={projectID}", empty: "array" });
  add("GET", org + "/logs/{log}");
  add("GET", org + "/logs/resources", { empty: "array" });
  add("GET", org + "/logs/stats", { query: "?project={projectID}", empty: "series" });
  add("GET", "/internal/logs/stats", { query: "?project={slug}", empty: "points" });
  add("GET", "/internal/performance", { query: "?project={slug}", empty: "array" });
  add("GET", org + "/transaction-groups", { query: "?project={projectID}", empty: "array" });
  add("GET", org + "/transaction-groups/{group}");
  add("GET", org + "/transaction-groups/{group}/trend", { empty: "array" });
  add("GET", org + "/transaction-groups/{group}/spans", { empty: "array" });
  add("GET", "/internal/environments", { query: "?project={slug}", empty: "array" });
  add("GET", "/internal/feedback", { query: "?before={feedback}", empty: "items" });
  add("GET", org + "/issues", { query: "?project={slug}", empty: "array" });
  add("GET", org + "/releases", { query: "?project={projectID}", empty: "array" });
  add("GET", org + "/repos", { query: "?query=beta", empty: "array" });
  add("GET", "/internal/repos", { query: "?query=beta", empty: "items" });
  // Body references use the existing missing-field contract, including for
  // nonexistent slugs. A distinct error would disclose another tenant's slug.
  add("POST", "/internal/alert-rules", { body: rule, invalid: "project" });
  add("POST", "/internal/alert-tests", { body: { project: "private", ...recipient }, invalid: "project" });
  add("POST", org + "/releases", { body: { version: "new", projects: ["private"] }, invalid: "projects" });
  add("POST", org + "/artifactbundle/assemble", { body: { projects: ["private"], checksum: "a".repeat(40), chunks: ["a".repeat(40)] }, invalid: "projects" });
  for (const base of ["/internal", org]) add("GET PUT DELETE", base + "/members/{member}", { body: { orgRole: "member" } });
  for (const [team, people, projects] of [
    ["/internal/teams/{team}", "/internal/members", "/internal/projects/{project}"],
    ["/api/0/teams/{org}/{team}", org + "/members", project],
  ] as const) {
    add("GET PUT DELETE", team, { body: { slug: "renamed" } });
    add("GET", team + "/members", { empty: "array" });
    add("GET", team + "/projects");
    add("POST DELETE", people + "/{member}/teams/{team}");
    add("GET", projects + "/teams");
    add("POST DELETE", projects + "/teams/{team}");
  }
  add("POST", "/api/0/teams/{org}/{team}/projects", { body: { name: "Shop" } });
  return probes;
}

// Instance-wide routes use explicit operator authorization (operator.spec.ts).
const operatorRoutes = [
  "GET /internal/operator/system", "GET /internal/operator/users", "GET /internal/operator/organizations",
  "PUT /internal/operator/users/{user}", "GET /internal/operator/organizations/{organization}/members",
  "PUT /internal/operator/organizations/{organization}/members/{member}", "DELETE /internal/operator/organizations/{organization}/members/{member}",
];
// Provider object boundaries are exercised with two matching issuers in oidc.spec.ts.
const providerRoutes = ["GET /internal/providers", "POST /internal/providers", "DELETE /internal/providers/{provider}", "PUT /internal/providers/{provider}",
  "GET /internal/oidc/providers/{slug}", "GET /internal/oidc/callback/{provider}"];
const noObject = [
  // Anonymous capability, tested with the wrong organization in heartbeat.spec.ts.
  `POST ${org}/heartbeat_check/{secret}`,
  "GET /internal/monitors", "GET /api/0/organizations/{org}/monitors",
  "GET /internal/status-pages", "GET /api/0/organizations/{org}/status-pages",
  "POST /internal/members", `POST ${org}/members`, "POST /internal/invitation",
  "GET /api/0/accept/{member}/{token}", "POST /api/0/accept/{member}/{token}",
  "GET /internal/teams", "POST /internal/teams", `GET ${org}/teams`, `POST ${org}/teams`,
  // Account and user-scoped credentials (tokens belong to a user across organizations).
  "POST /internal/oidc/start", "GET /internal/oidc/callback", "DELETE /internal/oidc",
  "GET /internal/session", "POST /internal/login", "POST /internal/logout", "POST /internal/setup",
  "GET /api/0/users/{account}/notifications", "PUT /api/0/users/{account}/notifications",
  "GET /api/0/users/{account}/notifications/alerts", "PUT /api/0/users/{account}/notifications/alerts",
  "GET /api/0/users/{account}/emails", "POST /api/0/users/{account}/emails", "PUT /api/0/users/{account}/emails",
  "DELETE /api/0/users/{account}/emails", "POST /api/0/users/{account}/emails/confirm",
  "POST /internal/recover", "POST /internal/register", "POST /internal/confirm-email", "POST /internal/resend-confirmation",
  "POST /internal/keys/start", "POST /internal/keys", "PUT /internal/keys/{key}", "DELETE /internal/keys/{key}",
  "POST /internal/login/key", "POST /internal/passkey/start", "POST /internal/passkey",
  "POST /internal/mfa/setup", "POST /_allauth/browser/v1/auth/2fa/authenticate",
  "GET /_allauth/browser/v1/account/authenticators", "POST /_allauth/browser/v1/account/authenticators/totp",
  "DELETE /_allauth/browser/v1/account/authenticators/totp", "POST /_allauth/browser/v1/account/authenticators/recovery-codes",
  "POST /_allauth/browser/v1/account/password/change",
  "PUT /api/0/users/{account}", "PUT /api/0/users/me/password", "GET /api/0/users", "PUT /internal/reset-password",
  "GET /internal/sessions", "DELETE /internal/sessions/{id}",
  "GET /internal/tokens", "POST /internal/tokens", "DELETE /internal/tokens/{id}", "GET /api/0", "GET /api/0/users/{account}",
  // The organization itself is the target, covered by organizations.spec.ts.
  "POST /internal/organizations", "PUT /internal/organization", "GET /api/0/organizations", "POST /api/0/organizations",
  `GET ${org}`, `PUT ${org}`, `DELETE ${org}`, "DELETE /internal/organization", "DELETE /api/0/users/{account}",
  // Unfiltered collections, creation without an object reference, and upload transport.
  "GET /internal/members", `GET ${org}/members`,
  "GET /internal/usage", "GET /internal/limits", "GET /internal/projects", "POST /internal/projects", "GET /internal/releases",
  "GET /internal/alert-settings", "GET /internal/alert-rules", `GET ${org}/projects`, `GET ${org}/environments`,
  `POST ${org}/repos`, `GET ${org}/chunk-upload`, `POST ${org}/chunk-upload`,
];

for (const closed of [false, true]) test(closed ? "each route isolates closed projects for sessions and tokens" : "each object route isolates organizations even for a shared owner", async ({ database }) => {
  test.setTimeout(120_000);
  const probes = decisions();
  const registered = execFileSync("go", ["run", "./routes"], { cwd: new URL("../", import.meta.url), encoding: "utf8" });
  const policy = readFileSync(new URL("../../internal/identity/organization-routes.txt", import.meta.url), "utf8").trim().split("\n");
  expect(policy.map(line => line.replace(/^(allow|deny|onboard) /, "")).sort()).toEqual([...new Set(registered.trim().split(/\r?\n/))].sort());
  expect([...providerRoutes, ...operatorRoutes, ...noObject, ...probes.map(p => `${p.method} ${p.path}`)].sort()).toEqual([...new Set(registered.trim().split(/\r?\n/))].sort());

  const server = await Server.start(database, { env: { ENABLE_ORGANIZATION_CREATION: "true" } });
  const session = await setUp(server);
  const token = await createToken(server, session, ["team:admin", "member:admin", "org:read", "org:write", "event:admin", "project:admin", "project:releases"]);
  const request = (organization: string, path: string, method = "GET", body?: unknown) => fetch(server.url + path, {
    method, redirect: "manual", headers: {
      "X-Organization": organization, "Content-Type": "application/json",
      ...(path.startsWith("/internal") ? { cookie: session.cookie } : { authorization: `Bearer ${token}` }),
    }, body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body),
  });
  const beta = async (path: string, body?: unknown) => {
    const response = await request("beta", "/internal" + path, body ? "POST" : "GET", body);
    expect(response.status, path).toBe(body ? 201 : 200);
    return response.json();
  };
  const shop = await createProject(server, session);
  expect((await post(dsnFor(shop, server), `{}\n{"type":"event"}\n${JSON.stringify({ event_id: newId(), message: "Acme issue" })}\n`)).status).toBe(200);
  let local = (await listIssues(server, session))[0]!.id;
  expect((await request("acme", "/internal/organizations", "POST", { name: "Beta" })).status).toBe(201);
  const remote = await beta("/projects", { name: "Private" });
  const event = newId();
  const version = "private@1";
  const dsn = dsnFor(remote, server);
  const now = Date.now() / 1000;
  const sharedTrace = newId(), visibleTransaction = newId();
  const hiddenLog = {timestamp:now,trace_id:sharedTrace,level:"warn",body:"classified-log",attributes:{"sentry.service":{type:"string",value:"classified-service"}}};
  expect((await post(dsn,`{}\n{"type":"log","item_count":1,"content_type":"application/vnd.sentry.items.log+json"}\n${JSON.stringify({items:[hiddenLog]})}\n`)).ok).toBe(true);
  expect(await beta(`/logs?trace=${sharedTrace}`)).toMatchObject([{body:"classified-log"}]);
  expect((await post(dsn, `{}\n{"type":"transaction"}\n${JSON.stringify({ event_id: newId(), transaction: "classified-route", spans:[{span_id:newId().slice(0,16),op:"db",description:"SELECT classified FROM records",start_timestamp:now-1,timestamp:now}], contexts: { trace: { trace_id: sharedTrace, span_id: newId().slice(0,16) } }, start_timestamp: now - 1, timestamp: now })}\n`)).ok).toBe(true);
  expect(await beta("/performance/findings")).toMatchObject([{kind:"slow"}]);
  expect(await beta("/performance")).toMatchObject([{ name: "classified-route" }]);
  expect((await post(dsn, `{}\n{"type":"event"}\n${JSON.stringify({ event_id: event, message: "Beta issue", contexts: { trace: { trace_id: sharedTrace } }, tags: { hidden: "classified-tag" }, release: version, environment: "classified-env" })}\n`)).status).toBe(200);
  expect((await post(dsn, `{}\n{"type":"user_report"}\n${JSON.stringify({ event_id: event, name: "Ana", email: "ana@example.com", comments: "Beta feedback" })}\n`)).status).toBe(200);
  const issue = (await beta("/issues")).issues[0];
  const note = await beta(`/issues/${issue.id}/comments`, { text: "Beta comment" });
  const monitor = await beta("/monitors", { name: "classified-monitor", url: "https://shop.example.invalid/", project: String(remote.id) });
  await beta("/status-pages", { name: "Classified services", monitors: [monitor.id] });
  const alert = await beta("/alert-rules", rule);
  const link = await beta("/projects/private/source-links", mapping);
  const upload = await runCli("2", { url: server.url, token, org: "beta", project: "private" }, "sourcemaps", "upload", "--release", version, await buildMinifiedApp());
  expect(upload.code).toBe(0);
  const privateTrace = newId();
  expect((await post(dsn, `{}\n{"type":"event"}\n${JSON.stringify({event_id:newId(), message:"classified-error", contexts:{trace:{trace_id:privateTrace}}})}\n`)).ok).toBe(true);
  const values: Record<string, string> = {
    trace: privateTrace,
    monitor: String(monitor.id),
    page: "classified-services",
    log: (await (await request("beta", "/api/0/organizations/beta/logs/")).json())[0].id,
    transaction: (await beta("/performance"))[0].id,
    group: String((await beta("/performance?view=groups"))[0].id),
    team: "beta", member: (await beta("/members"))[0].id, org: "acme", slug: remote.slug, project: remote.slug, projectID: String(remote.id), issue: String(issue.id), event, version,
    rule: String(alert.id), comment: note.id, mapping: String(link.id), environment: "classified-env",
    key: (await beta("/projects/private/keys"))[0].id, feedback: (await beta("/feedback")).items[0].id,
    hash: (await beta(`/issues/${issue.id}/hashes`)).fingerprints[0].id, file: (await beta(`/releases/${version}/files`)).items[0].id,
  };
  for (const [name, value] of Object.entries(values)) expect(value, name).toMatch(/^(?!undefined$).+/);
  const snapshot = async () => {
    const result = [];
    for (const path of ["/projects/private", "/projects/private/keys", "/projects/private/source-links", "/projects/private/environments",
      `/issues/${issue.id}`, `/issues/${issue.id}/comments`, `/issues/${issue.id}/hashes`, `/issues/${issue.id}/events/${event}/json`,
      "/feedback", "/alert-rules", `/releases/${version}`, `/releases/${version}/files`, `/releases/${version}/deploys`, `/releases/${version}/commits`]) {
      result.push(await beta(path));
    }
    return result;
  };
  const active = closed ? "beta" : "acme";
  const forbidden = /beta\/private|private@1|Beta (issue|feedback|comment|rule)|classified-|"slug":"private"|ana@example.com/i;
  if (closed) {
    expect((await request("beta", `/api/0/organizations/beta/releases/${version}/`, "PUT", { commits: [{ id: "abc1234", message: "classified-commit" }] })).status).toBe(200);
    const visible = await beta("/projects", { name: "Shop" });
    expect((await post(dsnFor(visible, server), `{}\n{"type":"event"}\n${JSON.stringify({ event_id: newId(), message: "Public issue", contexts: { trace: { trace_id: sharedTrace } } })}\n`)).status).toBe(200);
    expect((await post(dsnFor(visible, server), `{}\n{"type":"transaction"}\n${JSON.stringify({ event_id: visibleTransaction, transaction: "public-route", contexts: { trace: { trace_id: sharedTrace, span_id: newId().slice(0,16) } }, start_timestamp: now - 1, timestamp: now })}\n`)).ok).toBe(true);
    local = (await beta("/issues?project=shop")).issues[0].id;
    values.org = "beta";
    expect((await request("beta", "/internal/teams", "POST", { slug: "sealed" })).status).toBe(201);
    expect((await request("beta", "/internal/projects/private/teams/sealed", "POST")).status).toBe(201);
    expect((await request("beta", "/internal/members/me/teams/sealed", "DELETE")).status).toBe(200);
    values.team = "missing";
    values.member = "1";
    expect((await request("beta", "/internal/projects/private/teams/beta", "DELETE")).status).toBe(200);
    expect((await request("beta", "/internal/organization", "PUT", { openMembership: false })).status).toBe(200);
  }
  if (!closed) {
    expect((await post(dsnFor(shop, server), `{}\n{"type":"event"}\n${JSON.stringify({event_id:newId(),message:"Acme issue",contexts:{trace:{trace_id:sharedTrace}}})}\n`)).ok).toBe(true);
    const trace = await (await request("acme", `/internal/traces/${sharedTrace}`)).json();
    expect(trace.partial).toBe(false);
    expect(trace.parts).toHaveLength(1);
    expect(JSON.stringify(trace)).not.toMatch(forbidden);
  }
  const before = await snapshot();
  expect((await request("beta", `/api/0/issues/${issue.id}/`)).status).toBe(200);
  if (closed) {
    await database.sql("update members set role='admin' where organization_id=2");
    expect(await beta(`/logs?trace=${sharedTrace}`)).toEqual([]);
    const trace = await beta(`/traces/${sharedTrace}`);
    expect(trace.partial).toBe(true);
    expect(trace.parts).toHaveLength(2);
    expect(JSON.stringify(trace)).not.toMatch(forbidden);
    // An earlier hidden event cannot move the visible time axis or change any count.
    const earlier = {event_id:newId(),message:"classified-earlier",timestamp:now-3600,contexts:{trace:{trace_id:sharedTrace}}};
    expect((await post(dsn, `{}\n{"type":"event"}\n${JSON.stringify(earlier)}\n`)).ok).toBe(true);
    expect(await beta(`/traces/${sharedTrace}`)).toEqual(trace);
    const detail = await beta(`/performance/shop/${visibleTransaction}`);
    expect(detail.errors).toMatchObject([{title: "Public issue"}]);
    expect((await beta(`/issues/${local}/events/latest`)).transactions).toMatchObject([{title: "public-route"}]);
    const legacy = await fetch(`${server.url}/api/0/issues/${issue.id}/`, { headers: { authorization: `Bearer ${token}` } });
    expect(legacy.status).toBe(404);
    const destination = await fetch(`${server.url}/internal/session?from=/issues/${issue.id}`, { headers: session });
    expect((await destination.json()).destination).toBe("");
    for (const route of noObject.filter(route => route.startsWith("GET "))) {
      const path = route.slice(4).replace("{org}", active).replace("{account}", "me");
      let response = await request(active, path);
      if (path === "/internal/oidc/callback") {
        expect(response.status).toBe(303);
        expect(response.headers.get("location")).toBe("/login?oidc=failed");
        continue;
      }
      if (path.startsWith("/api/0/accept/")) {
        expect(response.status).toBe(404);
        continue;
      }
      if (path === "/_allauth/browser/v1/account/authenticators" || path === "/api/0/users/me/emails" || path.startsWith("/api/0/users/me/notifications")) {
        expect(response.status, path).toBe(401);
        response = await fetch(server.url + path, { headers: { cookie: session.cookie, "X-Organization": active } });
      }
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).not.toMatch(forbidden);
    }
    for (const path of ["/internal/issues", "/internal/issues?query=Beta", "/internal/performance", "/internal/performance/findings", "/internal/environments", "/internal/feedback", "/internal/teams/beta", "/internal/teams/sealed", "/api/0/teams/beta/sealed/projects/", "/api/0/teams/beta/beta/projects/", "/api/0/organizations/beta/releases/", "/api/0/organizations/beta/issues/"]) {
      const response = await request(active, path);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).not.toMatch(forbidden);
    }
  }
  const preview = server.url + `/status-pages/${active}/classified-services/`;
  expect((await fetch(preview, { headers: { cookie: session.cookie } })).status).toBe(404);
  expect(await (await request(active, "/internal/status-pages")).json()).toEqual([]);
  for (const probe of probes) {
    const { method, path, query = "", empty, invalid } = probe;
    const bindings = { ...values };
    if (path.includes("shortids")) bindings.issue = issue.shortId;
    const variants = [bindings];
    // Also try a valid local parent with a foreign child ID.
    if (/\{(comment|event)\}/.test(path)) variants.push({ ...bindings, issue: String(local) });
    if (/\{(key|mapping)\}/.test(path)) variants.push({ ...bindings, slug: "shop", project: "shop" });
    if (path.startsWith(project)) variants.push({ ...bindings, project: String(remote.id) });
    for (const variant of variants) {
      const target = (path + query).replace(/\{(\w+)\}/g, (_, name: string) => variant[name]!);
      const response = await request(active, target, method, method === "PATCH" ? { ...change, ids: [issue.id] } : probe.body);
      const label = `${method} ${path}`;
      if (closed) expect.soft(await response.clone().text(), label).not.toMatch(forbidden);
      const denied = closed && (path === "/internal/limits" || path === "/internal/log-limits" || (method !== "GET" && path.endsWith("/members/{member}")));
      expect.soft(response.status, label).toBe(denied ? 403 : empty ? 200 : invalid ? 400 : 404);
      if (empty || invalid) {
        const data = await response.json();
        if (invalid) expect.soft(data.field, label).toBe(invalid);
        if (empty) expect.soft(empty === "array" ? data : data[empty], label).toEqual([]);
      }
    }
  }
  const ids = `?id=${local}&id=${issue.id}`;
  for (const base of ["/internal/issues", "/api/0/organizations/acme/issues/", "/api/0/projects/acme/shop/issues/"]) {
    expect((await request(active, base.replace("acme", active) + ids, "PUT", { merge: true })).status).toBe(404);
    if (!base.includes("/projects/")) expect((await request(active, base.replace("acme", active) + ids, "DELETE")).status).toBe(404);
    // Status changes intentionally skip unknown IDs (status.spec.ts).
    expect((await request(active, base.replace("acme", active) + ids, "PUT", change)).status).toBe(200);
  }
  expect((await request(active, "/internal/issues", "PATCH", { ids: [local, issue.id], status: "ignored" })).status).toBe(204);
  if (closed) {
    expect((await beta("/issues?status=all")).issues).toMatchObject([{ id: local, status: "ignored" }]);
    await database.sql("update members set role='owner' where organization_id=2");
  } else expect(await listIssues(server, session, "status=all")).toMatchObject([{ id: local, status: "ignored" }]);
  expect(await snapshot()).toEqual(before);
});
