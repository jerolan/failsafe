import { createProject, createToken, type Database, docker, dsnFor, expect, logIn, owner, Server, setUp, test } from "../harness.ts";
import { newId, post } from "../corpus.ts";
import { queuedWrites } from "../queued-writes.ts";

const other = { ...owner, email: "second@example.org" };
const request = (s: Server, cookie: string, path: string, body?: object, method = body ? "POST" : "GET") =>
  fetch(s.url + "/internal/" + path, { headers: { cookie }, method, body: JSON.stringify(body) });
const login = (s: Server) => request(s, "", "login", other);
const change = (s: Server, cookie: string, action: string, id = 2) => request(s, cookie, `operator/users/${id}`, { action }, "PUT");
async function colleague(db: Database, s: Server) {
  await db.sql(`with u as (insert into users(email,password_hash) select '${other.email}',password_hash from users where id=1 returning id)
    insert into members(organization_id,user_id,role) select 1,id,'owner' from u`);
  return (await login(s)).headers.get("set-cookie")!.split(";")[0]!;
}

test("an organization owner cannot open operator routes", async ({ server, database }) => {
  const { cookie } = await setUp(server);
  const b = await colleague(database, server);
  const token = await createToken(server, { cookie }, ["org:read", "org:write"]);
  for (const path of ["system", "users", "organizations", "organizations/1/members"]) {
    expect((await request(server, b, "operator/" + path)).status).toBe(403);
    expect((await fetch(server.url + "/internal/operator/" + path, { headers: { cookie, authorization: "Bearer " + token } })).status).toBe(401);
  }
  expect((await change(server, b, "promote")).status).toBe(403);
  expect((await request(server, b, "organizations", { name: "Denied" })).status).toBe(403);
  expect((await request(server, cookie, "organizations", { name: "Allowed" })).status).toBe(201);
  await database.sql("update sessions set created_at=now()-interval '4 hours'");
  expect((await request(server, cookie, "organizations", { name: "Stale" })).status).toBe(403);
  for (const action of ["promote", "suspend"]) expect((await change(server, cookie, action)).status).toBe(403);
});

test("system information contains only state and directories have bounded pages", async ({ database }) => {
  const marker = "recognizable-secret";
  const server = await Server.start(database, { env: { SMTP_HOST: marker + ".test", SMTP_FROM: "owner@example.org", SMTP_USERNAME: marker, SMTP_PASSWORD: marker, FAILSAFE_MFA_KEY: Buffer.alloc(32, 83).toString("base64") } });
  const code = await server.setupCode();
  const { cookie } = await setUp(server);
  const info = await (await request(server, cookie, "operator/system")).json();
  expect(info).toEqual({ version: expect.any(String), timezone: "UTC", registration: false, organizationCreation: false, mail: true, archive: "off", mfa: true });
  for (const secret of [marker, code, Buffer.alloc(32, 83).toString("base64"), database.url]) expect(JSON.stringify(info)).not.toContain(secret);
  await database.sql(`insert into users(email,password_hash) select 'test'||i||'@example.net','unused' from generate_series(1,55) i`);
  const list = async (after: string) => (await request(server, cookie, `operator/users?q=EXAMPLE.NET&after=${after}`)).json();
  const first = await list("0");
  expect(first.items).toHaveLength(50);
  expect(first.next).toBe("51");
  const rest = await list(first.next);
  expect(rest.items).toHaveLength(5);
  expect(new Set([...first.items, ...rest.items].map(u => u.id)).size).toBe(55);
});

test("suspension blocks API tokens on every replica and discards sessions and links", async ({ server, database }) => {
  const replica = await Server.start(database);
  const { cookie } = await setUp(server);
  const b = await colleague(database, server);
  const project = await createProject(server, { cookie: b });
  const token = await createToken(server, { cookie: b }, ["org:read"]);
  const api = async (s: Server) => (await fetch(s.url + "/api/0/organizations/", { headers: { authorization: "Bearer " + token } })).status;
  expect(await api(replica)).toBe(200);
  const link = new URL(await docker("exec", server.container, "/failsafe", "password-link", other.email));
  const [suspended, waiting] = await queuedWrites(database, () => change(server, cookie, "suspend"), () => login(replica));
  expect(suspended!.status).toBe(204);
  expect(waiting!.status).toBe(400);
  for (const s of [server, replica]) {
    expect(await api(s)).toBe(401);
    expect((await request(s, b, "projects")).status).toBe(401);
    expect((await login(s)).status).toBe(400);
  }
  expect((await post(dsnFor(project, server), `{}\n{"type":"event"}\n${JSON.stringify({ event_id: newId(), message: "Still collecting" })}\n`)).status).toBe(200);
  expect((await change(replica, cookie, "restore")).status).toBe(204);
  expect(await api(server)).toBe(200);
  expect((await request(server, b, "projects")).status).toBe(401);
  const password = "replacement for testing";
  expect((await request(server, "", "reset-password", { token: link.hash.slice(1), passwordNew: password, passwordVerify: password }, "PUT")).ok).toBe(false);
  expect((await login(server)).status).toBe(204);
  await database.sql("delete from users where id=2");
  expect(await database.sql("select string_agg(action,',' order by id) from operator_audit where actor_id=1 and target_id=2 and occurred_at is not null")).toBe("suspend,restore");
});

for (const action of ["suspend", "demote"]) test(`last operator survives ${action} across replicas`, async ({ database, server }) => {
  const replica = await Server.start(database);
  const { cookie } = await setUp(server);
  const b = await colleague(database, server);
  expect((await change(server, cookie, action, 1)).status).toBe(409);
  expect((await change(server, cookie, "promote")).status).toBe(204);
  expect((await change(server, cookie, "suspend", 1)).status).toBe(400);
  const responses = await queuedWrites(database, () => change(server, cookie, action), () => change(replica, b, action, 1));
  expect(responses.filter(r => r.ok)).toHaveLength(1);
  expect(await database.sql("select count(*) from users where is_operator and not suspended")).toBe("1");
});

test("operators share owner locking without acquiring project access", async ({ database, server }) => {
  const replica = await Server.start(database);
  const { cookie } = await setUp(server);
  await colleague(database, server);
  await database.sql(`delete from members where user_id=1; with u as (insert into users(email,password_hash) values ('third@example.org','unused') returning id)
    insert into members(organization_id,user_id,role) select 1,id,'owner' from u`);
  expect((await request(server, cookie, "projects")).status).toBe(404);
  const path = "operator/organizations/1/members";
  const { members: people } = await (await request(server, cookie, path)).json();
  const results = await Promise.all([server, replica].map((s,i) => request(s, cookie, `${path}/${people[i].id}`, { role: "member" }, "PUT")));
  expect(results.map(r => r.status).sort()).toEqual([200,403]);
  expect(await database.sql("select count(*) from members where role='owner'")).toBe("1");
  expect(await database.sql("select count(*) from operator_audit where organization_id=1 and action='role:member'")).toBe("1");
});

test("published setup survives changed identity and multiple owners during rollout", async ({ database }) => {
  const old = await Server.start(database, { image: process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:main" });
  const { cookie } = await setUp(old);
  const b = await colleague(database, old);
  await database.sql("update users set email='changed@example.org' where id=1");
  const s = await Server.start(database);
  expect((await request(s, cookie, "operator/system")).status).toBe(200);
  expect((await request(s, b, "operator/system")).status).toBe(403);
  expect((await login(old)).status).toBe(204);
  await docker("exec", s.container, "/failsafe", "make-operator", other.email);
  expect((await request(s, b, "operator/system")).status).toBe(200);
  expect(await database.sql("select count(*) from operator_audit where actor_id is null and action='make-operator' and target_id=2")).toBe("1");
});

test("phone operator confirms suspension and restores a user", async ({ server, database, page, context }) => {
  await logIn(server, context);
  await colleague(database, server);
  await page.setViewportSize({ width: 360, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(server.url);
  await page.getByRole("link", { name: "Operator" }).click();
  await page.getByRole("link", { name: "Users" }).click();
  await page.getByLabel("Search users").fill("second");
  await page.getByLabel("Search users").press("Enter");
  const suspend = page.getByRole("button", { name: "Suspend", exact: true });
  await expect(suspend).toHaveCount(1);
  page.once("dialog", d => d.dismiss());
  await suspend.press("Enter");
  page.once("dialog", d => d.accept());
  await suspend.press("Enter");
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(suspend).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test("a setup completed by the published replica after migration still grants operator", async ({ database }) => {
  const old = await Server.start(database, { image: process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:main" });
  const current = await Server.start(database);
  const { cookie } = await setUp(old);
  expect((await request(current, cookie, "operator/system")).status).toBe(200);
});

test("ambiguous imported setup requires explicit recovery", async ({ database }) => {
  const old = await Server.start(database, { image: process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:main" });
  const { cookie } = await setUp(old);
  await colleague(database, old);
  await database.sql("update users set created_at=(select created_at from organizations)");
  const current = await Server.start(database);
  expect((await request(current, cookie, "operator/system")).status).toBe(403);
  expect(await database.sql("select count(*) from users where is_operator")).toBe("0");
  await docker("exec", current.container, "/failsafe", "make-operator", owner.email);
  expect((await request(current, cookie, "operator/system")).status).toBe(200);
});

test("a suspended last owner retains membership and another member can take over", async ({ server, database }) => {
  const { cookie } = await setUp(server);
  await colleague(database, server);
  await database.sql("update members set role='member' where user_id=1");
  expect((await change(server, cookie, "suspend")).status).toBe(204);
  const path = "operator/organizations/1/members";
  const { members: people } = await (await request(server, cookie, path)).json();
  expect(people[1]).toMatchObject({ role: "owner", user: { isActive: false } });
  expect((await request(server, cookie, `${path}/${people[1].id}`, undefined, "DELETE")).status).toBe(403);
  expect((await request(server, cookie, `${path}/${people[0].id}`, { role: "owner" }, "PUT")).status).toBe(400);
  await database.sql(`with u as (insert into users(email,password_hash) values ('third@example.org','unused') returning id)
    insert into members(organization_id,user_id,role) select 1,id,'member' from u`);
  const third = (await (await request(server, cookie, path)).json()).members[2];
  expect((await request(server, cookie, `${path}/${third.id}`, { role: "owner" }, "PUT")).status).toBe(200);
  expect((await request(server, cookie, `${path}/${people[1].id}`, undefined, "DELETE")).status).toBe(204);
  await database.sql("delete from organizations where id=1");
  expect(await database.sql("select count(*) from operator_audit where organization_id=1 and actor_id=1")).toBe("2");
});

test("a member change waiting for the organization lock loses authority on suspension", async ({ database, server }) => {
  const { cookie } = await setUp(server);
  const b = await colleague(database, server);
  const replica = await Server.start(database);
  expect((await change(server, cookie, "promote")).status).toBe(204);
  const holder = database.sql("begin; set application_name='operator_hold'; select id from organizations for update; select pg_sleep(40); rollback").catch(() => undefined);
  const holding = "from pg_stat_activity where datname=current_database() and application_name='operator_hold' and wait_event='PgSleep'";
  let waiting: Promise<Response>;
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    waiting = request(replica, b, "operator/organizations/1/members/1", { role: "member" }, "PUT");
    await expect.poll(() => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock'")).toBe("1");
    expect((await change(server, cookie, "suspend")).status).toBe(204);
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await holder;
  }
  expect((await waiting).status).toBe(403);
  expect(await database.sql("select role from members where user_id=1")).toBe("owner");
});

test("failed audit insertion rolls back account status and session deletion", async ({ database, server }) => {
  const { cookie } = await setUp(server);
  const b = await colleague(database, server);
  await database.sql("alter table operator_audit add constraint audit_failure check (action <> 'suspend')");
  expect((await change(server, cookie, "suspend")).status).toBe(500);
  expect((await request(server, b, "projects")).status).toBe(200);
  expect(await database.sql("select suspended from users where id=2")).toBe("f");
});

test("operator navigation is hidden from an owner and a direct visit returns to issues", async ({ server, database, page }) => {
  await setUp(server);
  await colleague(database, server);
  await page.goto(server.url + "/operator/users");
  await page.getByLabel("Email").fill(other.email);
  await page.getByLabel("Password").fill(other.password);
  await page.getByLabel("Password").press("Enter");
  await expect(page).toHaveURL(/\/organizations\/acme\/issues/);
  await expect(page.getByRole("link", { name: "Operator" })).toHaveCount(0);
});

test("operator finds organizations by slug and changes another user's role", async ({ server, database, page, context }) => {
  await logIn(server, context);
  await colleague(database, server);
  await database.sql(`insert into organizations(name,slug) select 'Branch '||i,'office-'||i from generate_series(1,55) i`);
  await page.goto(server.url + "/operator/organizations");
  await page.getByLabel("Search organizations").fill("OFFICE-");
  await page.getByLabel("Search organizations").press("Enter");
  await expect(page.getByRole("link", { name: /Branch/ })).toHaveCount(50);
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("link", { name: /Branch/ })).toHaveCount(5);
  await page.getByRole("button", { name: "Previous" }).click();
  await expect(page.getByRole("link", { name: /Branch/ })).toHaveCount(50);
  await page.getByLabel("Search organizations").fill("Acme");
  await page.getByLabel("Search organizations").press("Enter");
  await page.getByRole("link", { name: "Acme (acme)" }).click();
  await page.getByLabel(`Role for ${other.email}`).selectOption("manager");
  await page.getByRole("button", { name: "Save role" }).click();
  await expect(page.getByText("Role saved")).toBeVisible();
  expect(await database.sql("select role from members where user_id=2")).toBe("manager");
});

test("signing in returns an operator directly to the requested directory", async ({ server, page }) => {
  await setUp(server);
  await page.goto(server.url + "/operator/users?q=owner");
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill(owner.password);
  await page.getByLabel("Password").press("Enter");
  await expect(page.getByLabel("Search users")).toHaveValue("owner");
  await expect(page.getByText(owner.email)).toBeVisible();
});
