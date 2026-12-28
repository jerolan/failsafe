import { createProject, createToken, expect, logIn, owner, Server, setUp, test } from "../harness.ts";
import { randomBytes } from "node:crypto";
import { queuedWrites } from "../queued-writes.ts";
import { otp } from "../otp.ts";

const lockOrganization = "select id from organizations where id=1 for update";
const address = "new@example.com";
const password = "a purple bicycle";
const members = "/internal/members";
const send = (s: Server, path: string, cookie = "", body?: object, method = body ? "POST" : "GET") =>
  fetch(s.url + path, { method, headers: { cookie }, body: body && JSON.stringify(body) });
async function invite(s: Server, cookie: string, email = address, orgRole = "member", teams: string[] = []) {
  const response = await send(s, members, cookie, { email, orgRole, teamRoles: teams.map(teamSlug => ({ teamSlug })) });
  expect(response.status).toBe(201);
  const data = await response.json();
  expect(data).toMatchObject({ pending: true, user: null, email, role: orgRole, teams });
  const url = new URL(data.inviteLink);
  expect(url.pathname).toBe("/accept");
  return { id: data.id as string, token: url.hash.slice(1), link: url.href };
}
const accept = (s: Server, token: string, email = address) => send(s, "/internal/invitation", "", { token, acceptInvite: true, email, password });

test("one invitation creates one unconfirmed account and only selected grants across replicas", async ({ database, server }) => {
  const { cookie } = await setUp(server);
  const replica = await Server.start(database);
  await send(server, "/internal/teams", cookie, { slug: "mobile" });
  await send(server, "/internal/organization", cookie, { openMembership: false }, "PUT");
  const { id, token } = await invite(server, cookie, address, "admin", ["mobile"]);
  expect(await database.sql("select count(*) from members")).toBe("1");
  expect(await database.sql("select count(*) from team_members")).toBe("2");
  expect(JSON.stringify(await (await send(replica, members, cookie)).json())).not.toContain(token);
  expect((await accept(replica, token, "wrong@example.com")).status).toBe(403);
  expect((await send(server, "/internal/invitation", "", { token, acceptInvite: true, email: address, password: "short" })).status).toBe(400);
  const results = await queuedWrites(database, () => accept(server, token), () => accept(replica, token), lockOrganization);
  expect(results.map(r => r.status).sort()).toEqual([200, 404]);
  expect((await accept(server, token)).status).toBe(404);
  expect(await database.sql(`select m.id,m.role,u.email_confirmed,t.slug from members m join users u on u.id=m.user_id join team_members tm on tm.member_id=m.id join teams t on t.id=tm.team_id where u.email='${address}'`)).toBe(`${id}|admin|f|mobile`);
  expect(await server.logs()).not.toContain(token);
});

test("expired invitations cannot register", async ({ database, server }) => {
  const { cookie } = await setUp(server);
  const { token } = await invite(server, cookie);
  expect(await database.sql("select round(extract(epoch from expires_at-created_at)/86400) from invitations")).toBe("30");
  await database.sql("update invitations set expires_at=now()");
  expect((await accept(server, token)).status).toBe(404);
  expect(await database.sql("select count(*) from users")).toBe("1");
});

test("acceptance checks the inviter's current ceiling and membership", async ({ server, database }) => {
  const { cookie } = await setUp(server);
  const { token } = await invite(server, cookie, address, "owner");
  await database.sql("update members set role='manager'");
  expect((await accept(server, token)).status).toBe(404);
  expect(await (await send(server, members, cookie)).json()).toContainEqual(expect.objectContaining({ pending: true, needsNewLink: true }));
  await database.sql("delete from members");
  expect((await accept(server, token)).status).toBe(404);
});

test("a used link has exactly the same response as an unknown link", async ({ server }) => {
  const { cookie } = await setUp(server);
  const { token } = await invite(server, cookie);
  const check = (token: string) => send(server, "/internal/invitation", "", { token });
  expect((await check(token)).status).toBe(200);
  expect((await accept(server, token)).status).toBe(200);
  const used = await check(token);
  expect(used.status).toBe(404);
  expect(await used.text()).toBe(await (await check("unknown")).text());
});

test("invite, copy, switch accounts and register on a narrow dark screen", async ({ server, page, context }) => {
  await logIn(server, context);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(server.url + "/organizations/acme/members");
  await page.getByLabel("Invitation email").fill(address);
  await page.getByLabel("Invitation role").selectOption("admin");
  await page.getByLabel("#acme").check();
  await page.getByRole("button", { name: "Invite member" }).press("Enter");
  await expect(page.getByText(/Email is not configured/)).toBeVisible();
  const link = page.getByLabel("Invitation link", { exact: true });
  const first = await link.innerText();
  await page.getByRole("button", { name: "New link" }).click();
  await expect(link).not.toHaveText(first);
  const url = new URL(await link.innerText());
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const requests: string[] = [];
  page.on("request", r => requests.push(r.url(), r.headers().referer ?? ""));
  await page.goto(server.url + url.pathname + url.hash);
  await expect(page.getByText(/ask for a new invitation to this address/i)).toBeVisible();
  await page.getByRole("button", { name: "Switch account" }).click();
  await page.getByLabel("Invited email").fill(address);
  await page.getByLabel("New password").fill(password);
  await page.getByRole("button", { name: "Create account and join" }).press("Enter");
  await expect(page).toHaveURL(/organizations\/acme\/issues/);
  expect(requests.join(" ")).not.toContain(url.hash.slice(1));
});

test("GlitchTip member creation, resend, cancellation and daily limits", async ({ server, database }) => {
  const session = await setUp(server);
  const key = await createToken(server, session, ["member:admin"]);
  const headers = { authorization: `Bearer ${key}` };
  const url = server.url + "/api/0/organizations/acme/members/";
  const post = (email: string, reinvite = true) => fetch(url, { method: "POST", headers, body: JSON.stringify({ email, orgRole: "member", reinvite }) });
  expect((await post(owner.email)).status).toBe(409);
  const response = await post(address);
  expect(response.status).toBe(201);
  const first = await response.json();
  const token = new URL(first.inviteLink).hash.slice(1);
  const api = `/api/0/accept/${first.id}/${token}/`;
  const preview = await send(server, api);
  expect(preview.status).toBe(200);
  expect(await preview.text()).not.toContain(address);
  expect((await post(address, false)).status).toBe(409);
  for (let i = 1; i < 10; i++) expect((await post(address.toUpperCase())).status).toBe(201);
  expect((await post(address)).status).toBe(429);
  expect((await send(server, api)).status).toBe(404);
  expect((await fetch(url + first.id + "/", { method: "DELETE", headers })).status).toBe(204);
  for (const key of ["invite:org:1", "invite:user:1"]) {
    await database.sql(`update rate_limits set count=case when key='${key}' then 100 else 1 end`);
    expect((await post("limit@example.org")).status).toBe(429);
  }
});

test("the invitation ceiling applies to every role and foreign teams are rejected", async ({ server, database }) => {
  const { cookie } = await setUp(server);
  const roles = ["member", "admin", "manager", "owner"];
  for (const role of roles) {
    await database.sql(`update members set role='${role}'`);
    for (const orgRole of roles) {
      const allowed = roles.indexOf(role) >= 2 && roles.indexOf(role) >= roles.indexOf(orgRole);
      expect((await send(server, members, cookie, { email: `${role}-${orgRole}@example.org`, orgRole })).status).toBe(allowed ? 201 : 403);
    }
  }
  await database.sql("insert into organizations(name,slug) values ('Other','other')");
  expect((await send(server, members, cookie, { email: address, orgRole: "member", teams: ["other"] })).status).toBe(400);
  expect((await send(server, members + "/1", cookie, undefined, "DELETE")).status).toBe(403);
});

test("a password pending MFA cannot accept and registration cannot replace that account", async ({ database }) => {
  const server = await Server.start(database, { env: { FAILSAFE_MFA_KEY: randomBytes(32).toString("base64") } });
  const { cookie } = await setUp(server);
  await database.sql(`insert into users(email,password_hash) select '${address}',password_hash from users`);
  const login = () => send(server, "/internal/login", "", { ...owner, email: address });
  const session = (r: Response) => r.headers.get("set-cookie")!.split(";")[0]!;
  const account = session(await login());
  const { secret } = await (await send(server, "/internal/mfa/setup", account, {})).json();
  const code = otp(secret, Math.floor(Date.now()/30000)-1);
  expect((await send(server, "/_allauth/browser/v1/account/authenticators/totp", account, { code })).status).toBe(200);
  const { token, id } = await invite(server, cookie);
  const path = `/api/0/accept/${id}/${token}/`;
  const pending = await login();
  expect(pending.status).toBe(202);
  expect((await send(server, path, session(pending), { acceptInvite: true })).status).toBe(403);
  expect((await send(server, path, cookie, { acceptInvite: true })).status).toBe(403);
  expect((await accept(server, token)).status).toBe(409);
  expect(await database.sql("select count(*) from members")).toBe("1");
  const full = await send(server, "/_allauth/browser/v1/auth/2fa/authenticate", session(pending), { code: otp(secret) });
  expect((await send(server, path, session(full), { acceptInvite: true })).status).toBe(200);
  expect(await database.sql("select count(*) from members")).toBe("2");
});

test("an old replica still writes projects while invitations reserve membership IDs", async ({ database }) => {
  // The last version before invitations.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:772562e55b93e4c514cce97261ec348006c3fe69", env: { ENABLE_ORGANIZATION_CREATION: "true" } });
  const { cookie } = await setUp(old);
  const server = await Server.start(database);
  const { id, token } = await invite(server, cookie);
  expect((await createProject(old, { cookie })).slug).toBe("shop");
  await database.sql("insert into organizations(name,slug) values ('Other','other'); insert into members(organization_id,user_id,role) values(2,1,'owner')");
  expect((await accept(server, token)).status).toBe(200);
  expect(await database.sql(`select user_id from members where id=${id}`)).toBe("2");
});

test("SMTP uses the same public origin with a distinct mailbox proof", async ({ database }) => {
  const { Smtp } = await import("../smtp.ts");
  const smtp = await Smtp.start();
  try {
    const server = await Server.start(database, smtp.options({ FAILSAFE_URL: "https://errors.example.org" }));
    const { cookie } = await setUp(server);
    const { link } = await invite(server, cookie);
    expect(link).toMatch(/^https:\/\/errors.example.org\/accept#/);
    await expect.poll(() => smtp.recipients()).toEqual([address]);
    const message = smtp.mails[0]!.mail;
    expect(message.text).not.toContain(link);
    expect(message.html).not.toContain(link);
    const mailed = message.text!.match(/https:\/\/errors\.example\.org\/accept#[\w-]+/)![0];
    expect(message.html).toContain(mailed);
    expect((await accept(server, new URL(mailed).hash.slice(1))).status).toBe(200);
    expect((await accept(server, new URL(link).hash.slice(1))).status).toBe(404);
  } finally {
    await smtp.stop();
  }
});

test("two replicas serialize cancellation, replacement and changes with acceptance", async ({ server, database }) => {
  const { cookie } = await setUp(server);
  const other = await Server.start(database);
  for (const op of ["cancel", "replace", "role", "team"]) {
    const email = `${op}@example.com`;
    const { id, token } = await invite(server, cookie, email);
    const body = op === "role" ? { orgRole: "admin" } : op === "team" ? { teams: ["acme"] } : { regenerate: true };
    const [change, join] = await queuedWrites(database,
      () => send(server, `${members}/${id}?pending=true`, cookie, body, op === "cancel" ? "DELETE" : "PUT"),
      () => accept(other, token, email), lockOrganization) as [Response, Response];
    expect([change.status, join.status]).toEqual(change.ok ? [op === "cancel" ? 204 : 200, 404] : [404, 200]);
    expect(await database.sql(`select count(*) from users where email='${email}'`)).toBe(join.ok ? "1" : "0");
    if (change.ok && op !== "cancel") {
      const fresh = new URL((await change.json()).inviteLink).hash.slice(1);
      expect((await accept(other, fresh, email)).status).toBe(200);
    }
  }
  const { token } = await invite(server, cookie, address, "member", ["acme"]);
  expect((await send(server, "/internal/teams/acme", cookie, undefined, "DELETE")).status).toBe(204);
  const [rename, join] = await Promise.all([
    send(server, "/internal/organization", cookie, { slug: "renamed" }, "PUT"), accept(other, token),
  ]);
  expect(rename.status).toBe(200);
  expect(join.status).toBe(200);
  expect(await database.sql(`select o.slug from users u join members m on m.user_id=u.id join organizations o on o.id=m.organization_id where email='${address}'`)).toBe("renamed");
});

test("a demotion committed while acceptance waits invalidates the link", async ({ database, server }) => {
  const { cookie } = await setUp(server);
  const other = await Server.start(database);
  const { token } = await invite(server, cookie, address, "owner");
  await database.sql(`insert into users(email,password_hash) select 'second@example.com',password_hash from users;
    insert into members(organization_id,user_id,role) values(1,2,'owner')`);
  const login = await send(server, "/internal/login", "", { ...owner, email: "second@example.com" });
  const second = login.headers.get("set-cookie")!.split(";")[0]!;
  const results = await queuedWrites(database,
    () => send(server, members + "/1", second, { orgRole: "manager" }, "PUT"),
    () => accept(other, token), lockOrganization);
  expect(results.map(r => r.status)).toEqual([200, 404]);
  expect(await database.sql("select count(*) from users")).toBe("2");
});

test("the login completes on the invitation page without trusting a redirect", async ({ server, database, page }) => {
  const { cookie } = await setUp(server);
  await database.sql(`insert into users(email,password_hash) select '${address}',password_hash from users`);
  const { token } = await invite(server, cookie);
  await page.goto(server.url + "/accept?next=https://example.org/#" + token);
  await page.getByRole("button", { name: "Log in to accept" }).click();
  await page.getByLabel("Email").fill(address);
  await page.getByLabel("Password", { exact: true }).fill(owner.password);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await page.getByRole("button", { name: "Accept invitation" }).click();
  await expect(page).toHaveURL(server.url + "/organizations/acme/issues");
});

test("a write token cannot rotate a pending link or edit another organization's invitation", async ({ server, database }) => {
  const session = await setUp(server);
  const token = await createToken(server, session, ["member:write"]);
  const { id, token: link } = await invite(server, session.cookie);
  await database.sql("insert into organizations(name,slug) values ('Other','other'); insert into members(organization_id,user_id,role) values(2,1,'owner')");
  const change = (slug: string) => fetch(`${server.url}/api/0/organizations/${slug}/members/${id}/`, {
    method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ reinvite: true, regenerate: true }),
  });
  expect((await change("other")).status).toBe(404);
  expect((await change("acme")).status).toBe(403);
  expect((await accept(server, link)).status).toBe(200);
  expect(await database.sql(`select organization_id from members where id=${id}`)).toBe("1");
});

test("revoking a session while it waits for the organization lock blocks acceptance", async ({ database, server }) => {
  const { cookie } = await setUp(server);
  const other = await Server.start(database);
  await database.sql(`insert into users(email,password_hash) select '${address}',password_hash from users`);
  const { token } = await invite(server, cookie);
  const login = await send(other, "/internal/login", "", { ...owner, email: address });
  const account = login.headers.get("set-cookie")!.split(";")[0]!;
  const lock = database.sql("begin; select id from organizations where id=1 for update; select pg_sleep(2); commit");
  await expect.poll(() => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event='PgSleep'")).toBe("1");
  const join = send(other, "/internal/invitation", account, { token, acceptInvite: true });
  await expect.poll(() => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock'")).toBe("1");
  expect((await send(server, "/internal/logout", account, {})).status).toBe(204);
  await lock;
  expect((await join).status).toBe(401);
  expect(await database.sql("select count(*) from members")).toBe("1");
});

for (const suspended of ["inviter", "recipient"]) test(`suspending the ${suspended} while acceptance waits blocks the invitation across replicas`, async ({ database, server }) => {
  const { cookie } = await setUp(server);
  const replica = await Server.start(database);
  await database.sql(`insert into users(email,password_hash) select '${address}',password_hash from users`);
  const account = (await send(replica, "/internal/login", "", { ...owner, email: address })).headers.get("set-cookie")!.split(";")[0]!;
  const inviter = suspended === "inviter";
  if (inviter) await database.sql("insert into members(organization_id,user_id,role) values (1,2,'manager')");
  const { id, token } = await invite(server, inviter ? account : cookie, inviter ? "guest@example.org" : address);
  const path = "/internal/invitation";
  expect((await send(replica, path, "", { token })).status).toBe(200);
  const count = inviter ? "2" : "1";
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_invitation' and wait_event='PgSleep'";
  const holder = database.sql("begin; set application_name='hold_invitation'; select id from organizations where id=1 for update; select pg_sleep(40); rollback").catch(() => undefined);
  let joining: Promise<Response>;
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    joining = inviter ? accept(replica, token, "guest@example.org") : send(replica, path, account, { token, acceptInvite: true });
    await expect.poll(() => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock'")).toBe("1");
    expect((await send(server, "/internal/operator/users/2", cookie, { action: "suspend" }, "PUT")).status).toBe(204);
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await holder;
  }
  expect((await joining).status).toBe(inviter ? 404 : 401);
  if (inviter) {
    expect((await send(replica, path, "", { token })).status).toBe(404);
    expect((await send(server, `/api/0/accept/${id}/${token}/`)).status).toBe(404);
    expect((await accept(server, token, "guest@example.org")).status).toBe(404);
    expect(await (await send(replica, members, cookie)).json()).toContainEqual(expect.objectContaining({ id, pending: true, needsNewLink: true }));
  } else {
    expect((await accept(replica, token)).status).toBe(409);
    expect((await send(server, path, account, { token, acceptInvite: true })).status).toBe(403);
  }
  expect((await send(server, `/internal/operator/organizations/1/members/${id}`, cookie, undefined, "DELETE")).status).toBe(404);
  expect(await database.sql("select count(*) from users")).toBe("2");
  expect(await database.sql("select count(*) from members")).toBe(count);
  expect(await database.sql("select count(*) from invitations")).toBe("1");
});
