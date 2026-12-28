import { newId, post } from "../corpus.ts";
import { createProject, dsnFor, createToken, docker, expect, logIn, owner, Server, setUp, test } from "../harness.ts";

const me = "/api/0/users/me/";
const change = { password: owner.password, passwordNew: "next password", passwordVerify: "next password" };
function put(server: Server, cookie: string, path: string, body: object) {
  return fetch(server.url + path, { method: "PUT", headers: { cookie }, body: JSON.stringify(body) });
}
async function member(server: Server, cookie: string) {
  return (await (await fetch(server.url + "/internal/session", { headers: { cookie } })).json()).member;
}
async function login(server: Server) {
  const r = await fetch(server.url + "/internal/login", { method: "POST", body: JSON.stringify(owner) });
  return r.headers.get("set-cookie")!.split(";")[0]!;
}

test("a password change rotates one session and ends the others across replicas", async ({ server, database }) => {
  const session = await setUp(server);
  const token = await createToken(server, session, ["project:read"]);
  const other = await Server.start(database);
  const second = await login(other);
  const path = me + "password/";
  for (const body of [{ password: "wrong" }, { passwordNew: "short", passwordVerify: "short" }, { passwordVerify: "different" }]) {
    expect((await put(server, session.cookie, path, { ...change, ...body })).status).toBe(400);
  }
  const results = await Promise.all([put(server, session.cookie, path, change), put(other, second, path, change)]);
  expect(results.filter(r => r.status === 204)).toHaveLength(1);
  expect([400, 401, 409]).toContain(results.find(r => !r.ok)?.status);
  const fresh = results.find(r => r.ok)!.headers.get("set-cookie")!.split(";")[0]!;
  for (const replica of [server, other]) {
    for (const old of [second, session.cookie]) expect(await member(replica, old)).toBeNull();
    expect(await member(replica, fresh)).toMatchObject({ email: owner.email });
    expect((await put(replica, fresh, path, change)).status).toBe(replica === server && results.some(r => r.status === 401) ? 400 : 429);
    expect((await fetch(replica.url + me, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  }
});

test("only authenticated attempts spend the shared password budget", async ({ server, database }) => {
  const { cookie } = await setUp(server);
  const other = await Server.start(database);
  for (const [i, replica] of [server, other, server, other, server, other].entries()) {
    expect((await put(replica, "", me + "password/", change)).status).toBe(401);
    expect((await put(replica, cookie, me + "password/", { ...change, password: "wrong" })).status).toBe(i === 5 ? 429 : 400);
  }
});

test("one redemption wins on two replicas and signs everyone out", async ({ server, database }) => {
  const { cookie } = await setUp(server);
  const other = await Server.start(database);
  const second = await login(other);
  const url = new URL(await docker("exec", server.container, "/failsafe", "password-link", owner.email));
  expect(url.pathname).toBe("/reset-password");
  const token = url.hash.slice(1);
  expect(token.length).toBeGreaterThan(32);
  const redeem = (s: Server) => put(s, "", "/internal/reset-password", { ...change, token });
  expect((await Promise.all([redeem(server), redeem(other)])).map(r => r.status).sort()).toEqual([204, 400]);
  expect(await member(other, cookie)).toBeNull();
  expect(await member(server, second)).toBeNull();
  for (const s of [server, other]) expect((await s.logs()).includes(token)).toBe(false);
});

test("preferences follow the account to another browser", async ({ server, context, page, browser }) => {
  const cookie = await logIn(server, context);
  for (const timezone of ["Mars/Sun", "Local", "posixrules", "Asia//Kathmandu"]) {
    expect((await put(server, cookie, me, { options: { timezone } })).status).toBe(400);
  }
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(server.url);
  await page.getByRole("link", { name: "Profile" }).click();
  await page.getByLabel("Display name").fill("Alex");
  await page.getByLabel("Time zone").fill("Asia/Kathmandu");
  await page.getByLabel("Clock").selectOption("24");
  await page.getByLabel("Theme").selectOption("dark");
  await page.getByLabel("Stack trace order").selectOption("1");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByText("Profile saved")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  const initial = await (await page.request.get(server.url + "/profile")).text();
  expect(initial).toContain('data-theme="dark"');
  expect(initial).toContain('name="color-scheme" content="dark"');
  const other = await browser.newPage({ colorScheme: "light", timezoneId: "America/Chicago" });
  await other.request.post(server.url + "/internal/login", { data: owner });
  await other.goto(server.url + "/profile");
  await expect(other.getByLabel("Display name")).toHaveValue("Alex");
  await expect(other.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(other.getByLabel("Stack trace order")).toHaveValue("1");
  const time = other.locator("time").first();
  const at = await time.getAttribute("datetime");
  await expect(time).toHaveText(new Date(at!).toLocaleString("en-US", { timeZone: "Asia/Kathmandu", hour12: false }));
  await other.getByRole("button", { name: "End session" }).click();
  await expect.poll(() => member(server, cookie)).toBeNull();
  await other.getByLabel("Clock").selectOption("12");
  await other.getByLabel("Theme").selectOption("light");
  await other.getByRole("button", { name: "Save profile" }).click();
  await expect(other.getByText("Profile saved")).toBeVisible();
  await expect(other.locator("html")).toHaveCSS("color-scheme", "light");
  await expect(time).toHaveText(new Date(at!).toLocaleString("en-US", { timeZone: "Asia/Kathmandu", hour12: true }));
  await other.close();
});

test("a new link supersedes the old one and sets the password from a phone", async ({ server, page, database }) => {
  await setUp(server);
  const issue = async () => new URL(await docker("exec", server.container, "/failsafe", "password-link", owner.email));
  const old = await issue();
  const link = await issue();
  expect((await put(server, "", "/internal/reset-password", { ...change, token: old.hash.slice(1) })).status).toBe(400);
  expect(await database.sql("select octet_length(token_hash)=32 and expires_at between now()+interval '59 minutes' and now()+interval '1 hour' from password_links")).toBe("t");
  await page.setViewportSize({ width: 360, height: 780 });
  const response = await page.goto(server.url + link.pathname + link.hash);
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await page.getByLabel("New password", { exact: true }).fill(change.passwordNew);
  await expect(page).toHaveURL(server.url + link.pathname);
  await page.getByLabel("Confirm new password").fill(change.passwordVerify);
  await page.getByRole("button", { name: "Set new password" }).click();
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill(change.passwordNew);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByRole("link", { name: "Profile" })).toBeVisible();
  const expired = await issue();
  await database.sql("update password_links set expires_at=now()");
  expect((await put(server, "", "/internal/reset-password", { ...change, token: expired.hash.slice(1) })).status).toBe(400);
});

test("profile API and session revocation respect account boundaries without memberships", async ({ server, database, page, context }) => {
  const cookie = await logIn(server, context);
  const token = await createToken(server, { cookie }, ["project:read"]);
  const headers = { authorization: `Bearer ${token}` };
  await database.sql("insert into users(email,password_hash) select 'second@example.org',password_hash from users; delete from members");
  const other = await fetch(server.url + "/internal/login", { method: "POST", body: JSON.stringify({ ...owner, email: "second@example.org" }) });
  const second = other.headers.get("set-cookie")!.split(";")[0]!;
  const sessions = async (cookie: string) => (await fetch(server.url + "/internal/sessions", { headers: { cookie } })).json();
  const [foreign] = await sessions(second);
  expect(await sessions(cookie)).toHaveLength(1);
  expect((await fetch(server.url + "/internal/sessions/" + foreign.id, { method: "DELETE", headers: { cookie } })).status).toBe(404);
  expect(await member(server, second)).toMatchObject({ email: "second@example.org" });
  await page.goto(server.url);
  await page.getByRole("link", { name: "Profile" }).click();
  await page.getByLabel("Display name").fill("Independent");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByText("Profile saved")).toBeVisible();
  const expected = { name: "Independent", email: owner.email, hasPasswordAuth: true, options: { preferredTheme: "system" } };
  expect(await (await fetch(server.url + me, { headers })).json()).toMatchObject(expected);
  expect(await (await fetch(server.url + "/api/0/users/", { headers })).json()).toMatchObject([expected]);
  expect((await fetch(server.url + me, { headers, method: "PUT", body: JSON.stringify({ name: "Bad" }) })).status).toBe(401);
  expect((await fetch(server.url + me, { headers: { cookie, origin: "https://other.example" }, method: "PUT", body: "{}" })).status).toBe(403);
});

test("event and raw trace honor both orders", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  const frames = ["caller.py", "failure.py"].map(filename => ({ filename, in_app: true, lineno: 1 }));
  const event = { event_id: newId(), platform: "python", exception: { values: [{ type: "Oops", stacktrace: { frames } }] } };
  expect((await post(dsn, JSON.stringify(event), { endpoint: "store" })).status).toBe(200);
  for (const stacktraceOrder of [1, 2]) {
    expect((await put(server, cookie, me, { options: { stacktraceOrder } })).status).toBe(200);
    await page.goto(server.url + "/issues/SHOP-1");
    const pattern = stacktraceOrder === 1 ? /caller.py.*failure.py/s : /failure.py.*caller.py/s;
    await expect(page.locator(".frames")).toHaveText(pattern);
    await page.getByText("Raw stack trace", { exact: true }).click();
    await expect(page.locator("details pre").filter({ hasText: "caller.py" })).toHaveText(pattern);
  }
});

test("GlitchTip password form rotates the session and clears outstanding links", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  const link = new URL(await docker("exec", server.container, "/failsafe", "password-link", owner.email));
  const response = await page.request.post(server.url + "/_allauth/browser/v1/account/password/change", {
    data: { current_password: owner.password, new_password: change.passwordNew },
  });
  expect(response.status()).toBe(200);
  expect(await member(server, cookie)).toBeNull();
  expect((await put(server, "", "/internal/reset-password", { ...change, token: link.hash.slice(1) })).status).toBe(400);
  await page.goto(server.url + "/profile");
  await page.getByLabel("Current password").fill(change.passwordNew);
  await page.getByLabel("New password", { exact: true }).fill(owner.password);
  await page.getByLabel("Confirm new password").fill(owner.password);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Password changed", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Profile" })).toBeVisible();
});
