import { readFile, readdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createToken, expect, logIn, owner, Server, setUp, test } from "../harness.ts";
import { queuedWrites } from "../queued-writes.ts";

const org = "/api/0/organizations/{org}";
const project = "/api/0/projects/{org}/{project}";
const members = "/api/0/organizations/acme/members/";
const seed = `insert into users(email,password_hash) select 'other@example.com',password_hash from users limit 1;
  insert into members(organization_id,user_id,role) select 1,id,'manager' from users where email='other@example.com'`;

// Public OTLP ingestion uses a DSN without a member role. See otlp.spec.ts.
function changes() {
  const routes = new Map<string, string>();
  function add(methods: string, path: string, minimum = "member") {
    for (const method of methods.split(" ")) routes.set(`${method} ${path}`, minimum);
  }
  for (const path of ["/internal/projects/{slug}", project]) {
    add("PUT DELETE", path, "admin");
    add("POST", path + "/keys", "admin");
    add("PUT DELETE", path + "/keys/{key}", "admin");
    add("POST", path + "/source-links", "admin");
    add("DELETE", path + "/source-links/{mapping}", "admin");
    add("PUT", path + (path === project ? "/environments/{environment}" : "/environments"), "admin");
  }
  add("DELETE", "/api/0/users/{account}");
  for (const path of ["/internal/organization", org]) add("DELETE", path, "owner");
  add("POST", "/internal/projects", "admin");
  add("PUT", "/internal/limits", "admin");
  add("PUT", "/internal/log-limits", "admin");
  for (const path of ["/internal/organization", org]) add("PUT", path, "manager");
  for (const path of ["/internal", org]) add("PUT DELETE", path + "/members/{member}", "manager");
  for (const path of ["/internal/members", org + "/members"]) add("POST", path, "manager");
  add("POST", "/internal/invitation");
  add("POST", "/api/0/accept/{member}/{token}");
  add("POST", org + "/repos", "manager");
  for (const path of ["/internal/issues", org + "/issues"]) add("PUT DELETE", path);
  // GET /internal/logs and GET /internal/logs/stats require membership and limit all rows to visible projects.
  // Public logs, log detail, statistics and resources require event:read and visible projects.
  // GET /internal/traces/{trace} reads only the member’s visible projects (organization-isolation.spec.ts).
  // GET /internal/performance/findings, /internal/performance and /internal/performance/{slug}/{transaction} are read-only for every member with project access.
  // GET transaction-groups and group detail, trend and spans require event:read and project access.
  // GET /internal/assignees is read-only for all members. PUT checks event:write.
  add("PATCH", "/internal/issues");
  add("PUT", project + "/issues");
  for (const path of ["/internal/issues/{issue}", org + "/issues/{issue}", "/api/0/issues/{issue}"]) {
    const internal = path.startsWith("/internal");
    if (!internal) add("PUT DELETE", path);
    add("PUT", path + "/hashes");
    for (const suffix of internal ? ["/comments"] : ["/comments", "/notes"]) {
      add("POST", path + suffix);
      add("PUT DELETE", path + suffix + "/{comment}");
    }
  }
  for (const path of ["/internal", org, project]) {
    const release = path + "/releases/{version}";
    if (path !== "/internal") {
      add("POST", path + "/releases");
      add("DELETE", release);
    }
    add("PUT", release);
    add("DELETE", release + "/files/{file}");
  }
  for (const suffix of ["/chunk-upload", "/artifactbundle/assemble", "/releases/{version}/commits", "/releases/{version}/deploys"]) add("POST", org + suffix);
  // A heartbeat uses the URL secret alone. Every role must get 404 for an invalid one.
  const heartbeat = "POST " + org + "/heartbeat_check/{secret}";
  routes.set(heartbeat, "anonymous");
  for (const base of ["/internal", org]) {
    // Cron shares the monitor editor. DSN check-ins never enter this role matrix.
    add("POST", base + "/monitors", "admin");
    add("POST", base + "/monitors/{monitor}/rotate", "admin");
    add("POST", base + "/status-pages", "admin");
    add("PUT", base + "/status-pages/{page}", "admin");
    add("PUT DELETE", base + "/monitors/{monitor}", "admin");
  }
  add("POST", "/internal/alert-rules");
  add("PUT DELETE", "/internal/alert-rules/{rule}");
  add("POST", "/internal/alert-tests");
  add("PUT", "/api/0/users/{account}/notifications");
  add("PUT", "/api/0/users/{account}/notifications/alerts");
  add("POST PUT DELETE", "/api/0/users/{account}/emails");
  add("POST", "/api/0/users/{account}/emails/confirm");
  // These account operations do not require an organization role.
  add("POST", "/internal/providers", "manager");
  add("PUT DELETE", "/internal/providers/{provider}", "manager");
  add("POST", "/internal/oidc/start");
  add("DELETE", "/internal/oidc");
  for (const path of ["/internal/recover", "/internal/register", "/internal/confirm-email", "/internal/resend-confirmation", "/internal/setup", "/internal/login", "/internal/logout", "/internal/organizations", "/api/0/organizations", "/internal/tokens"]) add("POST", path);
  add("DELETE", "/internal/tokens/{id}");
  for (const [teams, team, people, projects] of [
    ["/internal/teams", "/internal/teams/{team}", "/internal/members", "/internal/projects/{project}"],
    [org + "/teams", "/api/0/teams/{org}/{team}", org + "/members", project],
  ] as const) {
    add("POST", teams, "admin");
    add("PUT DELETE", team, "admin");
    add("POST DELETE", people + "/{member}/teams/{team}");
    add("POST DELETE", projects + "/teams/{team}", "admin");
  }
  add("POST", "/api/0/teams/{org}/{team}/projects", "admin");
  add("DELETE", "/internal/sessions/{id}");
  for (const path of ["/internal/reset-password", "/api/0/users/{account}", "/api/0/users/me/password"]) add("PUT", path);
  for (const path of ["/internal/keys/start", "/internal/keys", "/internal/login/key", "/internal/passkey/start", "/internal/passkey"]) add("POST", path);
  add("PUT DELETE", "/internal/keys/{key}");
  add("PUT", "/internal/operator/users/{user}");
  add("PUT DELETE", "/internal/operator/organizations/{organization}/members/{member}");
  add("POST", "/internal/mfa/setup");
  add("POST", "/_allauth/browser/v1/auth/2fa/authenticate");
  add("POST DELETE", "/_allauth/browser/v1/account/authenticators/totp");
  add("POST", "/_allauth/browser/v1/account/authenticators/recovery-codes");
  add("POST", "/_allauth/browser/v1/account/password/change");
  return routes;
}

test("every mutation checks the current role before decoding or looking up a missing object", async ({ database }) => {
  const registered = execFileSync("go", ["run", "./routes"], { cwd: new URL("../", import.meta.url), encoding: "utf8" });
  const routes = changes();
  expect([...routes.keys()].sort()).toEqual([...new Set(registered.trim().split(/\r?\n/).filter(r => !r.startsWith("GET ")))].sort());
  const server = await Server.start(database, { env: { ENABLE_ORGANIZATION_CREATION: "true", ENABLE_USER_REGISTRATION: "true" } });
  const session = await setUp(server);
  const token = await createToken(server, session, ["team:admin", "project:admin", "project:releases", "member:admin", "event:admin", "org:write", "org:admin"]);
  const roles = ["member", "admin", "manager", "owner"];
  const baseline = new Map<string, number>();
  for (const role of [...roles].reverse()) {
    // Password routes share five attempts an hour. That limit has its own test.
    await database.sql(`update members set role='${role}'; delete from rate_limits`);
    for (const [route, minimum] of routes) {
      const [method, pattern] = route.split(" ") as [string, string];
      const path = pattern.replace("{account}", "me").replace("{org}", "acme").replaceAll(/\{\w+\}/g, "99999");
      const response = await fetch(server.url + path, { method, headers: {
        "X-Organization": "acme", ...(path.startsWith("/api") && !path.startsWith("/api/0/users/me") ? { authorization: `Bearer ${token}` } : path.endsWith("/logout") ? {} : session),
      }, body: method === "DELETE" ? undefined : "{" });
      if (minimum === "anonymous") expect(response.status, `${role}: ${route}`).toBe(404);
      if (role === "owner") {
        expect([204, 400, 404, 409, 415, 422], route).toContain(response.status);
        baseline.set(route, response.status);
      }
      expect(response.status, `${role}: ${route}`).toBe(roles.indexOf(role) < roles.indexOf(minimum) ? 403 : baseline.get(route));
    }
  }
});

test("two managers cannot both leave on different replicas", async ({ server, database }) => {
  const first = await setUp(server);
  const replica = await Server.start(database);
  await database.sql(seed);
  const login = await fetch(replica.url + "/internal/login", { method: "POST", body: JSON.stringify({ ...owner, email: "other@example.com" }) });
  const second = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
  for (let i = 0; i < 10; i++) {
    await database.sql(`insert into members(organization_id,user_id,role) select 1,id,'manager' from users on conflict (organization_id,user_id) do update set role='manager'`);
    const results = await Promise.all([first, second].map(async (headers, index) => {
      const url = (index ? replica : server).url + "/internal/members";
      const self = (await (await fetch(url, { headers })).json()).find((m: { isMe: boolean }) => m.isMe);
      return fetch(url + "/" + self.id, { method: "DELETE", headers });
    }));
    expect(results.map(r => r.status).sort()).toEqual([204, 403]);
    expect(await results.find(r => r.status === 403)!.json()).toMatchObject({ detail: "You cannot remove the only remaining owner or manager of the organization." });
    expect(await database.sql("select count(*) from members where role='manager'")).toBe("1");
  }
});

test("two managers cannot remove or demote each other at the same time", async ({ server, database }) => {
  const first = await setUp(server);
  const replica = await Server.start(database);
  await database.sql(seed);
  const login = await fetch(replica.url + "/internal/login", { method: "POST", body: JSON.stringify({ ...owner, email: "other@example.com" }) });
  const second = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
  for (const [method, statuses] of [["PUT", [200, 403]], ["DELETE", [204, 404]]] as const) {
    for (let i = 0; i < 5; i++) {
      await database.sql("insert into members(organization_id,user_id,role) select 1,id,'manager' from users on conflict (organization_id,user_id) do update set role='manager'");
      const list = await (await fetch(server.url + "/internal/members", { headers: first })).json();
      const id = (mine: boolean) => list.find((m: { isMe: boolean }) => m.isMe === mine).id;
      const change = (url: string, headers: Record<string, string>, target: string) => fetch(`${url}/internal/members/${target}`, {
        method, headers, body: method === "PUT" ? JSON.stringify({ orgRole: "member" }) : undefined,
      });
      // Both requests pass the first role check, and then wait for this lock.
      const results = await queuedWrites(database, () => change(server.url, first, id(false)), () => change(replica.url, second, id(true)),
        "select id from organizations where id=1 for update");
      expect(await database.sql("select count(*) from members where role='manager'")).toBe("1");
      expect(results.map(r => r.status).sort()).toEqual(statuses);
    }
  }
});

test("role ceiling, open browser, personal token and another organization", async ({ database, context, page }) => {
  const server = await Server.start(database, { env: { ENABLE_ORGANIZATION_CREATION: "true" } });
  const cookie = await logIn(server, context);
  const replica = await Server.start(database);
  await database.sql(seed);
  await page.request.post(server.url + "/internal/organizations", { data: { name: "Beta" } });
  const token = await createToken(server, { cookie }, ["member:admin", "org:write"]);
  const headers = { authorization: `Bearer ${token}` };
  const url = replica.url + members;
  const [me, other] = await (await page.request.get(url, { headers })).json();
  expect((await page.request.put(url + me.id, { headers, data: { orgRole: "member" } })).status()).toBe(400);
  const read = { authorization: `Bearer ${await createToken(server, { cookie }, ["member:read"])}` };
  expect((await page.request.delete(url + other.id, { headers: read })).status()).toBe(403);
  expect(await (await page.request.get(url + other.id, { headers: read })).json()).toMatchObject({ role: "manager", email: "other@example.com" });
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(server.url + "/organizations/acme/members");
  const role = page.getByLabel("Role for other@example.com");
  await role.selectOption("admin");
  await page.getByRole("button", { name: "Save role" }).click();
  await expect.poll(async () => (await (await page.request.get(url + other.id, { headers })).json()).role).toBe("admin");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await database.sql("update members set role='manager' where user_id=1 and organization_id=1");
  expect((await page.request.put(url + other.id, { headers, data: { orgRole: "owner" } })).status()).toBe(403);
  await database.sql("update members set role='owner' where user_id=2");
  expect((await page.request.put(url + other.id, { headers, data: { orgRole: "member" } })).status()).toBe(403);
  expect((await page.request.delete(url + other.id, { headers })).status()).toBe(400);
  const login = await fetch(replica.url + "/internal/login", { method: "POST", body: JSON.stringify({ ...owner, email: "other@example.com" }) });
  const peer = { cookie: login.headers.get("set-cookie")!.split(";")[0]!, "X-Organization": "acme" };
  const demote = await fetch(replica.url + "/internal/members/" + me.id, { method: "PUT", headers: peer, body: JSON.stringify({ orgRole: "member" }) });
  expect(demote.status).toBe(200);
  await role.selectOption("member");
  await page.getByRole("button", { name: "Save role" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(role).toHaveCount(0);
  expect((await page.request.put(url + other.id, { headers, data: { orgRole: "admin" } })).status()).toBe(403);
  const edit = (slug: string) => page.request.put(`${replica.url}/api/0/organizations/${slug}/`, { headers, data: { name: "Updated" } });
  expect((await edit("acme")).status()).toBe(403);
  expect((await edit("beta")).status()).toBe(200);
  await page.reload();
  await expect(page.getByText("other@example.com", { exact: true })).toBeVisible();
  await expect(role).toHaveCount(0);
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Leave organization" }).click();
  await expect(page).toHaveURL(/organizations\/beta/);
  expect((await page.request.get(url, { headers })).status()).toBe(404);
  expect((await page.request.get(replica.url + "/internal/members", { headers: { cookie, "X-Organization": "acme" } })).status()).toBe(404);
  expect((await edit("beta")).status()).toBe(200);
});

test("a manager can promote a peer and remove them with an authorized token", async ({ server, database }) => {
  const session = await setUp(server);
  await database.sql(seed + "; update members set role=case when user_id=1 then 'manager' else 'member' end");
  const write = await createToken(server, session, ["member:write"]);
  const admin = await createToken(server, session, ["member:admin"]);
  const api = (token: string, method: string) => fetch(server.url + members + "2/", {
    method, headers: { authorization: `Bearer ${token}` }, body: method === "PUT" ? JSON.stringify({ orgRole: "manager" }) : undefined,
  });
  expect(await (await api(write, "PUT")).json()).toMatchObject({ role: "manager" });
  expect((await api(write, "DELETE")).status).toBe(403);
  expect((await api(admin, "DELETE")).status).toBe(204);
  expect((await api(admin, "GET")).status).toBe(404);
  expect((await fetch(server.url + members + "1/", { method: "DELETE", headers: { authorization: `Bearer ${admin}` } })).status).toBe(403);
});

test("existing owners and admins keep project access through the membership upgrade", async ({ database }) => {
  const folder = new URL("../../internal/database/migrations/", import.meta.url);
  const files = (await readdir(folder)).filter(name => name.endsWith(".sql")).sort();
  const upgrade = files.findIndex(name => name.endsWith("_members.sql"));
  expect(upgrade).toBeGreaterThan(0);
  for (const file of files.slice(0, upgrade)) await database.sql(await readFile(new URL(file, folder), "utf8"));
  await database.sql(`insert into organizations(name,slug) values ('Acme','acme');
    insert into users(email,password_hash) values ('owner@example.com','unused'),('admin@example.com','unused');
    insert into members(organization_id,user_id,role) values (1,1,'owner'),(1,2,'admin');
    insert into failsafe_migrations(version,name,tables) select ${Number(files[upgrade-1]!.split("_")[0])},'previous',
      array(select 'public.'||tablename from pg_tables where schemaname='public');`);
  const server = await Server.start(database);
  const { createHash, randomBytes } = await import("node:crypto");
  for (const user of [1, 2]) {
    const secret = randomBytes(32).toString("hex");
    const digest = createHash("sha256").update(secret).digest("hex");
    await database.sql(`insert into api_tokens(user_id,name,token_hash,scopes) values (${user},'upgrade',decode('${digest}','hex'),'{member:read,org:write}')`);
    const headers = { authorization: `Bearer ${secret}` };
    const people = await (await fetch(server.url + members, { headers })).json();
    expect(people.map((person: { role: string }) => person.role).sort()).toEqual(["admin", "owner"]);
    const detail = await (await fetch(server.url + "/api/0/organizations/acme/", { headers })).json();
    expect(detail.access).toContain("project:write");
    expect(detail.access.includes("org:write")).toBe(user === 1);
  }
});
