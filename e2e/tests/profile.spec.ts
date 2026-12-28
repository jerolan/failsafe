import { createToken, docker, expect, logIn, owner, Server, setUp, test } from "../harness.ts";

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
  const fresh = results.find(r => r.ok)!.headers.get("set-cookie")!.split(";")[0]!;
  for (const replica of [server, other]) {
    for (const old of [second, session.cookie]) expect(await member(replica, old)).toBeNull();
    expect(await member(replica, fresh)).toMatchObject({ email: owner.email });
    expect((await put(replica, fresh, path, change)).status).toBe(429);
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
  expect((await put(server, cookie, me, { options: { timezone: "Mars/Sun" } })).status).toBe(400);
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
  await other.close();
});
