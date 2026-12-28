import { randomBytes } from "node:crypto";
import { createToken, docker, expect, owner, Server, setUp, test, until } from "../harness.ts";
import { queuedWrites } from "../queued-writes.ts";
import { Smtp } from "../smtp.ts";
import { otp } from "../otp.ts";

const password = "violet mountain trail";
const send = (s: Server, path: string, body: object, cookie = "", method = "POST", ip = "192.0.2.1") =>
  fetch(s.url + path, { method, headers: { cookie, "X-Forwarded-For": ip }, body: JSON.stringify(body) });
const ask = (s: Server, email = owner.email, ip?: string) => send(s, "/internal/recover", { email }, "", "POST", ip);
const use = (s: Server, token: string) => send(s, "/internal/reset-password", { token, passwordNew: password, passwordVerify: password }, "", "PUT");
async function message(smtp: Smtp, index = 0) {
  await until("recovery email", async () => smtp.mails.length > index);
  const mail = smtp.mails[index]!.mail;
  const url = new URL(mail.text!.match(/https?:\/\/\S+/)![0]);
  expect(url.origin + url.pathname + url.search).toBe("http://localhost:8000/reset-password");
  expect(Boolean(mail.html && mail.html.includes(url.href))).toBe(true);
  return url.hash.slice(1);
}

test("login offers operator help or email recovery on a dark phone", async ({ database, page }) => {
  const smtp = await Smtp.start();
  try {
    const offline = await Server.start(database);
    await setUp(offline);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(offline.url);
    await expect(page.getByText(/password-link/)).toBeVisible();
    const s = await Server.start(database, smtp.options());
    await page.goto(s.url);
    await page.getByRole("button", { name: "Forgot password?" }).click();
    await page.getByLabel("Email", { exact: true }).fill(owner.email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByRole("status")).toContainText("If");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    const token = await message(smtp);
    await page.goto(s.url + "/reset-password#" + token);
    await page.getByLabel("New password", { exact: true }).fill(password);
    await page.getByLabel("Confirm new password").fill(password);
    await page.getByRole("button", { name: "Set new password" }).click();
    await expect(page.getByRole("heading", { name: /Log in/ })).toBeVisible();
    expect((await send(s, "/internal/login", { ...owner, password })).status).toBe(204);
    expect((await docker("logs", s.container)).includes(token)).toBe(false);
  } finally { await smtp.stop(); }
});

test("one IP budget and one silent mailbox cooldown across replicas", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const a = await Server.start(database, smtp.options());
    await setUp(a);
    const b = await Server.start(database, smtp.options());
    for (const [i, email] of [owner.email, owner.email.toUpperCase(), "unknown@example.org", "bad@", ""].entries()) {
      const response = await ask(i % 2 ? a : b, email, `192.0.2.${i}`);
      expect([response.status, await response.text()]).toEqual([204, ""]);
    }
    expect((await ask(a)).status).toBe(429);
    const token = await message(smtp);
    expect((await use(b, token)).status).toBe(204);
    expect(smtp.mails.length).toBe(1);
  } finally { await smtp.stop(); }
});

for (const confirmed of [false, true]) test(`mailbox takeover protection, confirmed=${confirmed}`, async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const options = smtp.options({ ENABLE_USER_REGISTRATION: "true", FAILSAFE_MFA_KEY: randomBytes(32).toString("base64") });
    const a = await Server.start(database, options);
    await setUp(a);
    const b = await Server.start(database, options);
    const user = { ...owner, email: "victim@example.org" };
    const registration = await send(a, "/internal/register", user);
    const cookie = registration.headers.get("set-cookie")!.split(";")[0]!;
    await until("confirmation", async () => smtp.mails.length === 1);
    const proof = smtp.mails[0]!.mail.text!.match(/#([\w-]+)/)![1];
    if (confirmed) expect((await send(a, "/internal/confirm-email", { token: proof })).status).toBe(204);
    const api = await createToken(a, { cookie }, ["project:read"]);
    const { secret } = await (await send(a, "/internal/mfa/setup", {}, cookie)).json();
    const factor = await send(a, "/_allauth/browser/v1/account/authenticators/totp", { code: otp(secret, Math.floor(Date.now() / 30000) - 1) }, cookie);
    expect(factor.status).toBe(200);
    expect((await send(b, "/internal/login", user)).status).toBe(202);
    expect((await ask(a, user.email)).status).toBe(204);
    const token = await message(smtp, 1);
    expect((await send(b, "/internal/confirm-email", { token })).status).toBe(400);
    expect((await use(b, token)).status).toBe(204);
    expect(await database.sql(`select email_confirmed and not exists(select from sessions where user_id=users.id) and not exists(select from pending_logins where user_id=users.id) from users where email='victim@example.org'`)).toBe("t");
    expect((await fetch(a.url + "/api/0/", { headers: { authorization: `Bearer ${api}` } })).status).toBe(confirmed ? 200 : 401);
    expect((await send(a, "/internal/login", { ...user, password })).status).toBe(confirmed ? 202 : 204);
    expect(await database.sql("select count(*) from recovery_codes")).toBe(confirmed ? "10" : "0");
  } finally { await smtp.stop(); }
});

for (const action of ["use", "replace", "change", "suspend"]) test(`two replicas: ${action} before redemption`, async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const a = await Server.start(database, smtp.options({ ENABLE_USER_REGISTRATION: "true" }));
    const { cookie } = await setUp(a);
    const b = await Server.start(database, smtp.options());
    const email = "guest@example.org";
    const registered = await send(a, "/internal/register", { ...owner, email });
    const session = registered.headers.get("set-cookie")!.split(";")[0]!;
    await until("confirmation", async () => smtp.mails.length === 1);
    await ask(a, email);
    const token = await message(smtp, 1);
    await database.sql("delete from rate_limits where key like 'recover:%'");
    const first = () => {
      if (action === "replace") return ask(a, email);
      if (action === "change") return send(a, "/api/0/users/me/password/", { password: owner.password, passwordNew: password, passwordVerify: password }, session, "PUT");
      if (action === "suspend") return send(a, "/internal/operator/users/2", { action: "suspend" }, cookie, "PUT");
      return use(a, token);
    };
    expect((await queuedWrites(database, first, () => use(b, token))).map(r => r.status)).toEqual([204, 400]);
    if (action === "replace") {
      const next = await message(smtp, 2);
      await database.sql("update users set email='other@example.org' where id=2; update users set email='guest@example.org' where id=2");
      expect((await use(b, next)).status).toBe(400);
    }
  } finally { await smtp.stop(); }
});

test("queued recovery survives process death and expires after an hour", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    smtp.refuse = () => 451;
    const a = await Server.start(database, smtp.options());
    await setUp(a);
    await ask(a);
    await until("SMTP attempt", async () => smtp.attempts.length > 0);
    await docker("kill", a.container);
    smtp.refuse = () => undefined;
    await database.sql("update identity_mail set next_attempt_at=now()");
    const b = await Server.start(database, smtp.options());
    const token = await message(smtp);
    expect(await database.sql("select round(extract(epoch from expires_at-now())/60) from password_links")).toBe("60");
    await database.sql("update password_links set expires_at=now()");
    expect((await use(b, token)).status).toBe(400);
  } finally { await smtp.stop(); }
});
