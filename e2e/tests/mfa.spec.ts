import { otp } from "../otp.ts";
import { AxeBuilder } from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createToken, type Database, docker, expect, owner, Server, setUp, test } from "../harness.ts";
import { queuedWrites } from "../queued-writes.ts";

const env = { FAILSAFE_MFA_KEY: randomBytes(32).toString("base64") };
const auth = "/_allauth/browser/v1/account/authenticators";
const verify = "/_allauth/browser/v1/auth/2fa/authenticate";
const totp = auth + "/totp";
const codes = auth + "/recovery-codes";
const request = (s: Server, cookie: string, path: string, body: object = {}, method = "POST") =>
  fetch(s.url + path, { method, headers: { cookie }, body: JSON.stringify(body) });
const cookie = (r: Response) => r.headers.get("set-cookie")!.split(";")[0]!;
const login = (s: Server, previous = "") => request(s, previous, "/internal/login", owner);
const valid = async (s: Server, cookie: string) => (await fetch(s.url + auth, { headers: { cookie } })).status;

async function enroll(database: Database) {
  const s = await Server.start(database, { env });
  const initial = (await setUp(s)).cookie;
  const other = cookie(await login(s));
  const token = await createToken(s, { cookie: initial }, ["project:read"]);
  const { secret } = await (await request(s, initial, "/internal/mfa/setup")).json();
  const code = otp(secret, Math.floor(Date.now() / 30000) - 1);
  const result = await request(s, initial, totp, { code });
  expect(result.status).toBe(200);
  expect(await valid(s, other)).toBe(401);
  expect(await valid(s, initial)).toBe(401);
  expect((await fetch(s.url + "/api/0/", { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  const recovery: string[] = (await result.json()).codes;
  expect(new Set(recovery).size).toBe(10);
  return { s, secret, code, recovery, session: cookie(result) };
}

test("pending passwords open no session route", async ({ database }) => {
  const { s, session } = await enroll(database);
  const saved = await request(s, session, "/internal/status-pages", { name: "Private health" });
  expect(saved.status).toBe(201);
  const preview = s.url + "/status-pages/acme/private-health";
  expect((await fetch(preview, { headers: { cookie: session } })).status).toBe(200);
  const wrong = await request(s, "", "/internal/login", { ...owner, password: "incorrect" });
  expect(wrong.status).toBe(400);
  expect(wrong.headers.has("set-cookie")).toBe(false);
  const pending = await login(s, session);
  expect(pending.status).toBe(202);
  expect(await valid(s, session)).toBe(401);
  const headers = { cookie: cookie(pending) };
  const routes = execFileSync("go", ["run", "./routes"], { encoding: "utf8", cwd: new URL("../", import.meta.url) });
  for (const route of new Set(routes.trim().split("\n"))) {
    const [method, path] = route.split(" ") as [string, string];
    if ([verify, "/internal/invitation", "/internal/passkey/start", "/internal/passkey", "/internal/login/key", "/internal/login", "/internal/logout", "/internal/setup", "/internal/reset-password"].includes(path)) continue;
    if (route === "GET /status-pages/{org}/{page}") {
      // A pending login must see the same response as an anonymous visitor.
      for (const url of [preview, preview + "/"]) {
        const hidden = await fetch(url, { headers, redirect: "manual" });
        expect(hidden.status, route).toBe(404);
        expect(hidden.headers.get("cache-control")).toContain("no-store");
        expect(await hidden.text()).not.toContain("Private health");
      }
      continue;
    }
    const r = await fetch(s.url + path.replaceAll(/\{\w+\}/g, "123"), { method, headers, redirect: "manual" });
    if (path === "/internal/session") expect((await r.json()).member).toBeNull();
    else if (path === "/internal/oidc/providers/{slug}") expect(await r.json()).toEqual([]);
    else if (path === "/internal/oidc/callback" || path === "/internal/oidc/callback/{provider}") expect(r.headers.get("location")).toBe("/login?oidc=failed");
    else if (path === "/internal/oidc/start") expect(r.status).toBe(400);
    else if (["/internal/recover", "/internal/confirm-email", "/internal/register"].includes(path)) expect([400, 403], route).toContain(r.status);
    else if (!path.startsWith("/api/") || path.startsWith("/api/0/users")) expect(r.status, route).toBe(401);
    else expect(r.ok, route).toBe(false);
  }
});

for (const kind of ["app", "recovery"]) test(`${kind} code wins once across replicas`, async ({ database }) => {
  const { s, secret, recovery } = await enroll(database);
  const other = await Server.start(database, { env });
  const a = cookie(await login(s)), b = cookie(await login(other));
  const code = kind === "app" ? otp(secret) : recovery[0];
  const results = await queuedWrites(database, () => request(other, a, verify, { code }), () => request(s, b, verify, { code }));
  expect(results.map(r => r.status)).toEqual([204, 400]);
  expect(await valid(s, cookie(results[0]!))).toBe(200);
  expect((await request(s, a, verify, { code: recovery[1] })).status).toBe(401);
});

test("expiry, reset and operator removal invalidate challenges", async ({ database }) => {
  const { s, session, recovery } = await enroll(database);
  const expired = cookie(await login(s));
  await database.sql("update pending_logins set expires_at=now()");
  expect((await request(s, expired, verify, { code: recovery[0] })).status).toBe(401);
  const before = cookie(await login(s));
  for (let i = 0; i < 5; i++) expect((await request(s, before, verify, { code: "x" })).status).toBe(400);
  const link = new URL(await docker("exec", s.container, "/failsafe", "password-link", owner.email));
  const updated = { ...owner, password: "another long horse" };
  expect((await request(s, "", "/internal/reset-password", { token: link.hash.slice(1), passwordNew: updated.password, passwordVerify: updated.password }, "PUT")).status).toBe(204);
  expect(await valid(s, session)).toBe(401);
  expect((await request(s, before, verify, { code: recovery[0] })).status).toBe(401);
  const pending = await request(s, "", "/internal/login", updated);
  expect(pending.status).toBe(202);
  const current = cookie(await request(s, cookie(pending), verify, { code: recovery[0] }));
  await docker("exec", s.container, "/failsafe", "remove-mfa", owner.email);
  expect(await valid(s, current)).toBe(401);
  expect((await request(s, "", "/internal/login", updated)).status).toBe(204);
});

test("wrong key permits recovery and dump contains no plaintext", async ({ database }) => {
  const { s, recovery, secret } = await enroll(database);
  const other = await Server.start(database, { env: { FAILSAFE_MFA_KEY: randomBytes(32).toString("base64") } });
  const pending = cookie(await login(s));
  expect((await request(other, pending, verify, { code: otp(secret) })).status).toBe(503);
  const dump = await docker("exec", database.server, "pg_dump", "-U", "postgres", "--data-only", database.name);
  expect([secret, ...recovery, ...recovery.map(c => c.replace("-", ""))].some(v => dump.includes(v))).toBe(false);
  expect((await request(other, pending, verify, { code: recovery[0] })).status).toBe(204);
});

test("only pending logins spend both wrong-code budgets", async ({ database }) => {
  const { s, recovery } = await enroll(database);
  const other = await Server.start(database, { env });
  const pending = cookie(await login(s));
  for (let i = 0; i < 6; i++) expect((await request(s, "", verify, { code: "x" })).status).toBe(401);
  for (let group = 0; group < 4; group++) {
    for (let i = 0; i < 5; i++) expect((await request(i % 2 ? s : other, pending, verify, { code: "x" })).status).toBe(400);
    expect((await request(s, pending, verify, { code: recovery[0] })).status).toBe(429);
    await database.sql("update rate_limits set resets_at=now() where key like 'mfa:short:%'");
  }
  expect((await request(other, pending, verify, { code: recovery[0] })).status).toBe(429);
});

test("recent login, rotation and replacement codes", async ({ database }) => {
  const { s, session, recovery, code } = await enroll(database);
  const pending = cookie(await login(s));
  expect((await request(s, pending, verify, { code })).status).toBe(400);
  const second = cookie(await request(s, pending, verify, { code: recovery[1] }));
  const replacement = await request(s, session, codes);
  expect(replacement.status).toBe(200);
  expect(await valid(s, session)).toBe(401);
  expect(await valid(s, second)).toBe(401);
  const next = cookie(await login(s));
  expect((await request(s, next, verify, { code: recovery[0] })).status).toBe(400);
  const newCodes = (await replacement.json()).codes;
  const fresh = cookie(await request(s, next, verify, { code: newCodes[0] }));
  await database.sql("update sessions set created_at=now()-interval '3 hours'");
  for (const path of [codes, totp]) expect((await request(s, fresh, path, {}, path === codes ? "POST" : "DELETE")).status).toBe(403);
  const active = cookie(await request(s, cookie(await login(s)), verify, { code: newCodes[1] }));
  const off = await request(s, active, totp, {}, "DELETE");
  expect(off.status).toBe(204);
  expect(await valid(s, active)).toBe(401);
  expect(await valid(s, fresh)).toBe(401);
  expect(await valid(s, cookie(off))).toBe(200);
  expect((await login(s)).status).toBe(204);
});

test("phone enrollment and authenticator login", async ({ database, page, context }) => {
  expect(otp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1)).toBe("287082");
  const s = await Server.start(database, { env });
  const session = await setUp(s);
  await context.addCookies([{ name: "failsafe_session", value: session.cookie.split("=")[1]!, url: s.url }]);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(s.url + "/profile");
  await page.getByRole("button", { name: "Set up authenticator" }).click();
  await expect(page.getByRole("img", { name: "Authenticator QR code" })).toBeVisible();
  const audit = async () => (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map(v => v.id);
  expect(await audit()).toEqual([]);
  const secret = await page.locator("code").innerText();
  await page.getByLabel("Authenticator code").fill(otp(secret, Math.floor(Date.now() / 30000) - 1));
  await page.getByRole("button", { name: "Turn on MFA" }).click();
  await expect(page.getByRole("link", { name: "Download recovery codes" })).toBeVisible();
  expect(await audit()).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await context.clearCookies();
  await page.goto(s.url + "/profile");
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByLabel("Authenticator or recovery code")).toBeVisible();
  expect(await audit()).toEqual([]);
  await page.getByLabel("Authenticator or recovery code").fill(otp(secret));
  await page.keyboard.press("Enter");
  await expect(page.getByText(/10 recovery codes left/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Download recovery codes" })).toHaveCount(0);
});

test("enrollment requires an instance key and a recent session", async ({ database, server }) => {
  const { cookie: session } = await setUp(server);
  expect((await request(server, session, "/internal/mfa/setup")).status).toBe(503);
  const s = await Server.start(database, { env });
  const { secret } = await (await request(s, session, "/internal/mfa/setup")).json();
  expect((await request(s, session, totp, { code: "wrong" })).status).toBe(400);
  expect((await login(s)).status).toBe(204);
  await database.sql("update sessions set created_at=now()-interval '3 hours'");
  expect((await request(s, session, totp, { code: otp(secret) })).status).toBe(403);
  expect((await request(s, session, "/internal/mfa/setup")).status).toBe(403);
  expect((await login(s)).status).toBe(204);
});

test("a password checked during enrollment still needs MFA", async ({ database }) => {
  const s = await Server.start(database, { env });
  const other = await Server.start(database, { env });
  const session = (await setUp(s)).cookie;
  const { secret } = await (await request(s, session, "/internal/mfa/setup")).json();
  const results = await queuedWrites(database, () => request(other, session, totp, { code: otp(secret) }), () => login(s));
  expect(results.map(r => r.status)).toEqual([200, 202]);
  expect(await valid(other, cookie(results[1]!))).toBe(401);
});
