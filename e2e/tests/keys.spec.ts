import { Smtp } from "../smtp.ts";
import { until } from "../harness.ts";
import { AxeBuilder } from "@axe-core/playwright";
import type { CDPSession, Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { type Database, docker, expect, owner, Server, setUp, test } from "../harness.ts";
import { queuedWrites } from "../queued-writes.ts";
import { otp } from "../otp.ts";

const origin = "https://login.example.test";
const env = { FAILSAFE_URL: origin };
const verify = "/_allauth/browser/v1/auth/2fa/authenticate";
const status = "/_allauth/browser/v1/account/authenticators";
const cookie = (r: Response) => r.headers.getSetCookie().find(c => c.startsWith("failsafe_") && !c.startsWith("failsafe_passkey=;"))!.split(";")[0]!;
const send = (s: Server, cookie: string, path: string, body: object = {}, method = "POST") =>
  fetch(s.url + path, { method, headers: { cookie }, body: JSON.stringify(body) });
const settings = async (s: Server, cookie: string) => (await fetch(s.url + status, { headers: { cookie } })).json();

// Use Chromium's real origin and security model, forwarding every request to
// the real container just as a TLS-terminating reverse proxy would.
async function visit(page: Page, s: Server, address = origin) {
  await page.route(address + "/**", async route => {
    const url = route.request().url().slice(address.length);
    const headers = await route.request().allHeaders();
    const response = await route.fetch({ url: s.url + url, headers: { ...headers, host: new URL(address).host } });
    await route.fulfill({ response });
  });
  await page.goto(address + "/profile");
}

async function addDevice(cdp: CDPSession, passkey = true) {
  return (await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "usb", hasResidentKey: passkey, hasUserVerification: passkey,
    isUserVerified: passkey, automaticPresenceSimulation: true,
  } })).authenticatorId;
}

async function device(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  return { cdp, authenticatorId: await addDevice(cdp) };
}

async function create(page: Page, options: any) {
  return page.evaluate(async options => {
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey);
    return (await navigator.credentials.create({ publicKey }) as PublicKeyCredential).toJSON();
  }, options);
}

async function assertKey(page: Page, options: any) {
  return page.evaluate(async options => {
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey);
    return (await navigator.credentials.get({ publicKey }) as PublicKeyCredential).toJSON();
  }, options);
}

async function register(page: Page, s: Server, session: string, name = "Office", passkey = true) {
  const start = await send(s, session, "/internal/keys/start", { passkey });
  expect(start.status).toBe(200);
  const credential = await create(page, await start.json());
  const result = await send(s, session, "/internal/keys", { name, credential });
  expect(result.status).toBe(200);
  return { session: cookie(result), codes: (await result.json()).codes as string[] | undefined, credential };
}

async function setup(page: Page, database: Database) {
  const s = await Server.start(database, { env });
  const initial = (await setUp(s)).cookie;
  await visit(page, s);
  const virtual = await device(page);
  const key = await register(page, s, initial);
  expect(key.codes?.length).toBe(10);
  expect((await fetch(s.url + status, { headers: { cookie: initial } })).status).toBe(401);
  return { s, ...virtual, ...key };
}

async function begin(s: Server) {
  const start = await send(s, "", "/internal/passkey/start");
  expect(start.status).toBe(200);
  const options = await start.json();
  expect(options.publicKey.allowCredentials ?? []).toEqual([]);
  return { browser: cookie(start), options };
}

function forged(s: Server, browser: string, path: string, credential: object, host: string) {
  return new Promise<number>( (resolve, reject) => {
    const req = httpRequest(s.url + path, { method: "POST", headers: {
      cookie: browser, Host: host, Origin: `https://${host}`, "X-Forwarded-Host": host,
      "X-Forwarded-Proto": "https", "X-Forwarded-Port": "443", Forwarded: `host=${host};proto=https`,
    } }, r => { r.resume(); resolve(r.statusCode!); });
    req.on("error", reject);
    req.end(JSON.stringify({ name: "Forged", credential }));
  });
}

test("two named keys, password plus key, passkey and last removal", async ({ page, context, database }) => {
  const s = await Server.start(database, { env });
  const initial = (await setUp(s)).cookie;
  await context.addCookies([{ name: "failsafe_session", value: initial.split("=")[1]!, url: origin, secure: true }]);
  await page.setViewportSize({ width: 360, height: 760 });
  await page.emulateMedia({ colorScheme: "dark" });
  const { cdp, authenticatorId } = await device(page);
  await visit(page, s);
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await page.getByLabel("Key name", { exact: true }).fill("Personal");
  await click("Add passkey");
  await expect(page.getByRole("link", { name: "Download recovery codes" })).toBeVisible();
  await click("Done");
  await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: false });
  const spare = await addDevice(cdp, false);
  await page.getByLabel("Key name", { exact: true }).fill("Spare");
  await click("Add security key");
  await expect(page.getByRole("button", { name: "Remove Spare" })).toBeVisible();
  await click("Rename Spare");
  await page.getByLabel("New key name").fill("USB");
  await click("Save name");
  await expect(page.getByRole("button", { name: "Remove USB" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map(v => v.id)).toEqual([]);
  await context.clearCookies(); await page.reload();
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill(owner.password);
  await click("Log in"); await click("Use a security key");
  await click("Remove USB"); await click("Confirm removal");
  await expect(page.getByRole("button", { name: "Remove USB" })).toHaveCount(0);
  await expect(page.getByText(/10 recovery codes left/)).toBeVisible();
  await context.clearCookies(); await page.reload();
  // The user touches only the passkey. A touch on the spare key, which cannot
  // verify a user, would end the prompt.
  await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: spare, enabled: false });
  await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: true });
  await click("Log in with a passkey");
  await click("Remove Personal"); await click("Confirm removal");
  await expect(page.getByRole("button", { name: "Remove Personal" })).toHaveCount(0);
  expect(await database.sql("select count(*) from recovery_codes")).toBe("0");
  expect((await send(s, "", "/internal/login", owner)).status).toBe(204);
});

test("a cancelled prompt leaves password login available", async ({ database, page }) => {
  const s = await Server.start(database, { env });
  await setUp(s);
  const { cdp, authenticatorId } = await device(page);
  await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: false });
  await visit(page, s);
  await page.getByRole("button", { name: "Log in with a passkey" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("alert")).toContainText(/cancel/i);
  await expect(page.getByLabel("Password")).toBeEnabled();
});

test("passkey challenges expire, bind the browser and cannot be replayed", async ({ database, page }) => {
  const { s } = await setup(page, database);
  const a = await begin(s), b = await begin(s);
  const first = await assertKey(page, a.options);
  const second = await assertKey(page, a.options);
  expect((await send(s, b.browser, "/internal/passkey", { credential: first })).status).toBe(400);
  expect((await send(s, a.browser, "/internal/passkey", { credential: first })).status).toBe(204);
  expect((await send(s, a.browser, "/internal/passkey", { credential: second })).status).toBe(400);
  const expired = await begin(s);
  await database.sql("update passkey_logins set expires_at=now()");
  expect((await send(s, expired.browser, "/internal/passkey", { credential: await assertKey(page, expired.options) })).status).toBe(400);
});

test("only one replica spends a passkey challenge", async ({ database, page }) => {
  const { s } = await setup(page, database);
  const other = await Server.start(database, { env });
  const { browser, options } = await begin(s);
  const a = await assertKey(page, options), b = await assertKey(page, options);
  const results = await queuedWrites(database, () => send(other, browser, "/internal/passkey", { credential: a }), () => send(s, browser, "/internal/passkey", { credential: b }));
  expect(results.map(r => r.status)).toEqual([204, 400]);
});

test("a signed assertion from another origin fails with forged proxy headers", async ({ database, page }) => {
  const { s } = await setup(page, database);
  const { browser, options } = await begin(s);
  await visit(page, s, origin + ":9443");
  const credential = await assertKey(page, options);
  expect(await forged(s, browser, "/internal/passkey", credential, "login.example.test:9443")).toBe(400);
});

test("a parent RP ID cannot be substituted behind a proxy", async ({ database, page }) => {
  const s = await Server.start(database, { env });
  const { cookie: session } = await setUp(s);
  await visit(page, s); await device(page);
  const options = await (await send(s, session, "/internal/keys/start", { passkey: true })).json();
  expect(options.publicKey.rp.id).toBe("login.example.test");
  options.publicKey.rp.id = "example.test";
  const credential = await create(page, options);
  expect(await forged(s, session, "/internal/keys", credential, "example.test")).toBe(400);
});

test("passkey login requires a verified user even with a valid signature", async ({ database, page }) => {
  const { s, cdp, authenticatorId } = await setup(page, database);
  const { browser, options } = await begin(s);
  options.publicKey.userVerification = "discouraged";
  await cdp.send("WebAuthn.setResponseOverrideBits", { authenticatorId, isBadUV: true });
  const credential = await assertKey(page, options);
  expect((await send(s, browser, "/internal/passkey", { credential })).status).toBe(400);
});

test("a different account's credential cannot finish the password step", async ({ database, page }) => {
  const { s, cdp, authenticatorId } = await setup(page, database);
  const other = { ...owner, email: "other@example.org" };
  await database.sql(`insert into users(email,password_hash) select 'other@example.org',password_hash from users limit 1`);
  const session = cookie(await send(s, "", "/internal/login", other));
  await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: false });
  await addDevice(cdp);
  await register(page, s, session);
  const pending = cookie(await send(s, "", "/internal/login", owner));
  const options = await (await send(s, pending, "/internal/login/key")).json();
  options.publicKey.allowCredentials = [];
  const credential = await assertKey(page, options);
  expect((await send(s, pending, verify, { credential })).status).toBe(400);
  for (let i = 0; i < 4; i++) expect((await send(s, pending, verify, { code: "invalid" })).status).toBe(400);
  expect((await send(s, pending, verify, { code: "invalid" })).status).toBe(429);
});

test("TOTP and keys preserve each other's recovery codes across upgrade", async ({ database, page }) => {
  const config = { ...env, FAILSAFE_MFA_KEY: randomBytes(32).toString("base64") };
  // The last version before security keys.
  const old = await Server.start(database, { env: config, image: "ghcr.io/jerolan/failsafe:e81b3e86706f8b2caa1757c3b783f6ac7c37f8c0" });
  const initial = (await setUp(old)).cookie;
  const { secret } = await (await send(old, initial, "/internal/mfa/setup")).json();
  const result = await send(old, initial, status + "/totp", { code: otp(secret, Math.floor(Date.now() / 30000) - 1) });
  const codes = (await result.json()).codes;
  const s = await Server.start(database, { env: config });
  const pending = cookie(await send(old, "", "/internal/login", owner));
  expect((await send(s, pending, verify, { code: otp(secret) })).status).toBe(204);
  await visit(page, s); await device(page);
  const key = await register(page, s, cookie(result));
  expect(key.codes).toBeUndefined();
  const off = await send(s, key.session, status + "/totp", {}, "DELETE");
  expect(off.status).toBe(204);
  expect((await settings(s, cookie(off))).keys).toHaveLength(1);
  const next = cookie(await send(s, "", "/internal/login", owner));
  expect((await send(s, next, verify, { code: codes[0] })).status).toBe(204);
  await docker("exec", s.container, "/failsafe", "remove-mfa", owner.email);
  expect((await send(s, "", "/internal/login", owner)).status).toBe(204);
  const { browser, options } = await begin(s);
  expect((await send(s, browser, "/internal/passkey", { credential: await assertKey(page, options) })).status).toBe(400);
});

test("insecure origins cannot enroll or start a passkey login", async ({ database }) => {
  const s = await Server.start(database, { env: { FAILSAFE_URL: "http://example.test" } });
  const initial = (await setUp(s)).cookie;
  for (const path of ["/internal/keys/start", "/internal/passkey/start"]) {
    const result = await send(s, initial, path);
    expect(result.status).toBe(409);
    expect((await result.json()).detail).toContain("HTTPS");
  }
});

test("registration and removal require recent login and a live session", async ({ database, page }) => {
  const { s, session } = await setup(page, database);
  const key = (await settings(s, session)).keys[0];
  await database.sql("update sessions set created_at=now()-interval '3 hours'");
  expect((await send(s, session, "/internal/keys/start")).status).toBe(403);
  expect((await send(s, session, "/internal/keys/" + key.id, {}, "DELETE")).status).toBe(403);
  expect((await send(s, session, "/internal/keys/" + key.id, { name: "Renamed" }, "PUT")).status).toBe(403);
});

test("a signature counter regression fails even on a fresh challenge", async ({ database, page }) => {
  const { s } = await setup(page, database);
  const older = await begin(s), newer = await begin(s);
  const first = await assertKey(page, older.options), second = await assertKey(page, newer.options);
  expect((await send(s, newer.browser, "/internal/passkey", { credential: second })).status).toBe(204);
  expect((await send(s, older.browser, "/internal/passkey", { credential: first })).status).toBe(400);
  const retry = await begin(s);
  expect((await send(s, retry.browser, "/internal/passkey", { credential: await assertKey(page, retry.options) })).status).toBe(204);
});

test("a second-factor credential cannot be used as a passkey", async ({ database, page }) => {
  const s = await Server.start(database, { env });
  const session = (await setUp(s)).cookie;
  await visit(page, s); await device(page);
  const options = await (await send(s, session, "/internal/keys/start", { passkey: false })).json();
  // A capable client can create a resident credential even for a security
  // key request. Only the server's original registration policy matters.
  options.publicKey.authenticatorSelection.residentKey = "required";
  options.publicKey.authenticatorSelection.requireResidentKey = true;
  const credential = await create(page, options);
  const registered = await send(s, session, "/internal/keys", { credential, name: "Hardware", passkey: true });
  expect(registered.status).toBe(200);
  const login = await begin(s);
  expect((await send(s, login.browser, "/internal/passkey", { credential: await assertKey(page, login.options) })).status).toBe(400);
  const pending = cookie(await send(s, "", "/internal/login", owner));
  const second = await (await send(s, pending, "/internal/login/key")).json();
  expect((await send(s, pending, verify, { credential: await assertKey(page, second) })).status).toBe(204);
});

test("registration and second-factor challenges expire and cannot change purpose", async ({ database, page }) => {
  const s = await Server.start(database, { env });
  const session = (await setUp(s)).cookie;
  await visit(page, s);
  const { cdp, authenticatorId } = await device(page);
  const start = await send(s, session, "/internal/keys/start", { passkey: true });
  const credential = await create(page, await start.json());
  await database.sql("update sessions set key_setup_until=now()");
  expect((await send(s, session, "/internal/keys", { credential, name: "Expired" })).status).toBe(400);
  await cdp.send("WebAuthn.clearCredentials", { authenticatorId });
  await register(page, s, session);
  const pending = cookie(await send(s, "", "/internal/login", owner));
  const options = await (await send(s, pending, "/internal/login/key")).json();
  const response = await assertKey(page, options);
  const passkey = await begin(s);
  expect((await send(s, passkey.browser, "/internal/passkey", { credential: response })).status).toBe(400);
  await database.sql("update pending_logins set key_until=now()");
  expect((await send(s, pending, verify, { credential: response })).status).toBe(400);
  const fresh = await (await send(s, pending, "/internal/login/key")).json();
  expect((await send(s, pending, verify, { credential: await assertKey(page, fresh) })).status).toBe(204);
});

test("password recovery leaves key protection in place", async ({ database, page }) => {
  const { s } = await setup(page, database);
  const pending = cookie(await send(s, "", "/internal/login", owner));
  const options = await (await send(s, pending, "/internal/login/key")).json();
  const link = new URL(await docker("exec", s.container, "/failsafe", "password-link", owner.email));
  const password = "a new password for testing";
  const reset = await send(s, "", "/internal/reset-password", { token: link.hash.slice(1), passwordNew: password, passwordVerify: password }, "PUT");
  expect(reset.status).toBe(204);
  expect((await send(s, pending, verify, { credential: await assertKey(page, options) })).status).toBe(401);
  expect((await send(s, "", "/internal/login", { ...owner, password })).status).toBe(202);
});

test("suspension rejects a signed passkey and invalidates pending MFA even after restore", async ({ database, page }) => {
  const { s, codes } = await setup(page, database);
  await database.sql("insert into users(email,password_hash) select 'admin@example.org',password_hash from users");
  await docker("exec", s.container, "/failsafe", "make-operator", "admin@example.org");
  const admin = cookie(await send(s, "", "/internal/login", { ...owner, email: "admin@example.org" }));
  const pending = cookie(await send(s, "", "/internal/login", owner));
  const { browser, options } = await begin(s);
  const credential = await assertKey(page, options);
  expect((await send(s, admin, "/internal/operator/users/1", { action: "suspend" }, "PUT")).status).toBe(204);
  expect((await send(s, browser, "/internal/passkey", { credential })).status).toBe(400);
  expect((await send(s, admin, "/internal/operator/users/1", { action: "restore" }, "PUT")).status).toBe(204);
  expect((await send(s, pending, verify, { code: codes![0] })).status).toBe(401);
});

for (const confirmed of [true, false]) test(`email recovery and an outstanding passkey assertion, confirmed=${confirmed}`, async ({ page, database }) => {
  const smtp = await Smtp.start();
  try {
    const s = await Server.start(database, smtp.options({ ...env, ENABLE_USER_REGISTRATION: "true" }));
    await setUp(s);
    const user = { ...owner, email: "passkey@example.com" };
    const session = cookie(await send(s, "", "/internal/register", user));
    await until("confirmation", async () => smtp.mails.length === 1);
    if (confirmed) {
      const token = smtp.mails[0]!.mail.text!.match(/#([\w-]+)/)![1];
      expect((await send(s, "", "/internal/confirm-email", { token })).status).toBe(204);
    }
    await visit(page, s);
    await device(page);
    await register(page, s, session);
    const { browser, options } = await begin(s);
    const credential = await assertKey(page, options);
    expect((await send(s, "", "/internal/recover", user)).status).toBe(204);
    await until("recovery", async () => smtp.mails.length === 2);
    const token = smtp.mails[1]!.mail.text!.match(/#([\w-]+)/)![1];
    const passwordNew = "violet mountain trail";
    expect((await send(s, "", "/internal/reset-password", { token, passwordNew, passwordVerify: passwordNew }, "PUT")).status).toBe(204);
    expect((await send(s, browser, "/internal/passkey", { credential })).status).toBe(confirmed ? 204 : 400);
  } finally { await smtp.stop(); }
});
