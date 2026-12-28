import { expect, owner, Server, setUp, test, until } from "../harness.ts";
import { queuedWrites } from "../queued-writes.ts";
import { Smtp } from "../smtp.ts";

const path = "/api/0/users/me/emails/";
function call(s: Server, cookie: string, method: string, body?: object, route = path) {
  return fetch(s.url + route, { method, headers: { cookie }, body: JSON.stringify(body) });
}

test("two replicas confirm only one owner, then switch and remove", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const options = smtp.options({ ENABLE_USER_REGISTRATION: "true" });
    const a = await Server.start(database, options);
    const { cookie } = await setUp(a);
    const b = await Server.start(database, options);
    const post = (route: string, body: object, session = "") => call(a, session, "POST", body, "/internal/" + route);
    async function proof(index: number) {
      await until("mail arrives", async () => smtp.mails.length > index);
      return { token: new URL(smtp.mails[index]!.mail.text!.match(/https?:\/\/\S+/)![0]).hash.slice(1) };
    }
    expect((await call(a, cookie, "GET")).status).toBe(200);
    await post("resend-confirmation", {}, cookie);
    await post("confirm-email", await proof(0));
    const second = await post("register", { ...owner, email: "second@example.com" });
    const other = second.headers.get("set-cookie")!.split(";")[0]!;
    await post("confirm-email", await proof(1));
    const address = { email: "shared@example.com" };
    const write = (method: string) => call(a, cookie, method, address);
    expect(await (await write("POST")).json()).toEqual({ ...address, isPrimary: false, isVerified: false });
    expect((await write("PUT")).status).toBe(400);
    await proof(2);
    expect((await call(a, cookie, "POST", address, path + "confirm/")).status).toBe(204);
    const first = await proof(3);
    expect((await call(b, other, "POST", address)).status).toBe(201);
    const last = await proof(4);
    const race = await queuedWrites(database, () => post("confirm-email", first), () => call(b, "", "POST", last, "/internal/confirm-email"));
    expect(race.map(r => r.status).sort()).toEqual([204, 400]);
    const winner = race[0]!.status === 204 ? cookie : other;
    const old = winner === cookie ? owner : { ...owner, email: "second@example.com" };
    const login = await post("login", old);
    const extra = login.headers.get("set-cookie")!.split(";")[0]!;
    await post("recover", { email: old.email });
    const reset = await proof(5);
    expect(await (await call(b, winner, "PUT", address)).json()).toEqual({ ...address, isPrimary: true, isVerified: true });
    expect((await call(a, extra, "GET")).status).toBe(401);
    expect((await call(a, "", "PUT", { ...reset, passwordNew: "golden bicycle", passwordVerify: "golden bicycle" }, "/internal/reset-password")).status).toBe(400);
    await until("old mailbox notified", async () => smtp.mails.length > 6);
    expect(smtp.mails[6]!.to).toEqual([old.email]);
    expect((await call(b, winner, "DELETE", address)).status).toBe(400);
    expect((await call(b, winner, "DELETE", { email: old.email })).status).toBe(204);
    expect(await (await call(a, winner, "GET")).json()).toEqual([{ ...address, isPrimary: true, isVerified: true }]);
  } finally { await smtp.stop(); }
});

test("profile manages addresses on desktop and phone", async ({ database, page }) => {
  const smtp = await Smtp.start();
  try {
    const server = await Server.start(database, smtp.options({ ENABLE_USER_REGISTRATION: "true" }));
    await setUp(server);
    await page.goto(server.url + "/register");
    await page.getByLabel("Email", { exact: true }).fill("alex@example.org");
    await page.getByLabel("Password", { exact: true }).fill("a purple bicycle");
    const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
    await click("Register");
    async function confirm(index: number) {
      await until("confirmation", async () => smtp.mails.length > index);
      const link = new URL(smtp.mails[index]!.mail.text!.match(/https?:\/\/\S+/)![0]);
      await page.goto(server.url + link.pathname + link.hash);
      await click("Confirm email");
      await expect(page.getByText("Email confirmed.")).toBeVisible();
      await page.goto(server.url + "/profile");
    }
    await confirm(0);
    await page.getByLabel("Additional email").fill("alex.work@example.org");
    await click("Add address");
    await expect(page.getByText(/alex.work@example.org · Unconfirmed/)).toBeVisible();
    await confirm(1);
    await expect(page.getByRole("button", { name: "Make primary" })).toBeVisible();
    for (const [colorScheme, width] of [["light", 1280], ["dark", 360]] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 850 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      if (process.env.EVIDENCE_541) await page.screenshot({ path: `../.tmp/evidence/addresses-${colorScheme}.png` });
    }
    await click("Make primary");
    await expect(page.getByText("alex.work@example.org · Primary")).toBeVisible();
    await click("Remove address");
    await expect(page.getByText("Address removed.")).toBeVisible();
  } finally { await smtp.stop(); }
});

test("pending addresses cannot accept invitations or reserve a login", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const s = await Server.start(database, smtp.options({ ENABLE_USER_REGISTRATION: "true" }));
    const { cookie } = await setUp(s);
    const member = await call(s, "", "POST", { ...owner, email: "member@example.org" }, "/internal/register");
    const session = member.headers.get("set-cookie")!.split(";")[0]!;
    const confirm = async (index: number) => {
      await until("proof arrives", async () => smtp.mails.length > index);
      const token = new URL(smtp.mails[index]!.mail.text!.match(/https?:\/\/\S+/)![0]).hash.slice(1);
      return (await call(s, "", "POST", { token }, "/internal/confirm-email")).status;
    };
    expect(await confirm(0)).toBe(204);
    const address = { email: "team@example.org" };
    expect((await call(s, session, "POST", address)).status).toBe(201);
    const invite = await call(s, cookie, "POST", { ...address, orgRole: "member", sendInvite: false }, "/internal/members");
    const token = new URL((await invite.json()).inviteLink).hash.slice(1);
    const join = () => call(s, session, "POST", { token, acceptInvite: true }, "/internal/invitation");
    expect((await join()).status).toBe(403);
    expect(await confirm(1)).toBe(204);
    expect((await join()).status).toBe(200);
    const register = (email: string) => call(s, "", "POST", { ...owner, email }, "/internal/register");
    expect((await register(address.email.toUpperCase())).status).toBe(400);
    const pending = "pending@example.org";
    expect((await call(s, session, "POST", { email: pending })).status).toBe(201);
    await until("secondary message", async () => smtp.mails.length === 3);
    expect((await register(pending)).status).toBe(204);
    expect(await confirm(2)).toBe(400);
    expect(await confirm(3)).toBe(204);
    expect((await call(s, session, "GET", undefined, "/api/0/users/1/emails/")).status).toBe(404);
    await database.sql("update sessions set created_at=now()-interval '4 hours'");
    expect((await call(s, session, "DELETE", address)).status).toBe(403);
  } finally { await smtp.stop(); }
});

test("address edits share a limit across servers and hide existing addresses", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const a = await Server.start(database, smtp.options({ ENABLE_USER_REGISTRATION: "true" }));
    const b = await Server.start(database, smtp.options());
    const { cookie } = await setUp(a);
    await call(a, cookie, "POST", {}, "/internal/resend-confirmation");
    await until("confirmation", async () => smtp.mails.length > 0);
    const token = new URL(smtp.mails[0]!.mail.text!.match(/https?:\/\/\S+/)![0]).hash.slice(1);
    expect((await call(a, "", "POST", { token }, "/internal/confirm-email")).status).toBe(204);
    const email = "claimed@example.org";
    expect((await call(a, "", "POST", { ...owner, email }, "/internal/register")).status).toBe(204);
    expect(await (await call(b, cookie, "POST", { email })).json()).toEqual({ email, isPrimary: false, isVerified: false });
    for (let i = 1; i <= 10; i++) {
      expect((await call(i % 2 ? a : b, cookie, "PUT", { email })).status).toBe(i === 10 ? 429 : 400);
    }
  } finally { await smtp.stop(); }
});
