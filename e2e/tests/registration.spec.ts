import { docker, expect, logIn, owner, Server, setUp, test, until } from "../harness.ts";
import { queuedWrites } from "../queued-writes.ts";
import { Smtp } from "../smtp.ts";

const env = { ENABLE_USER_REGISTRATION: "true" };
const user = { email: "new@example.org", password: "a purple bicycle" };
const post = (s: Server, path: string, body: object, cookie = "", ip = "192.0.2.1", method = "POST") =>
  fetch(`${s.url}/internal/${path}`, { method, headers: { cookie, "X-Forwarded-For": ip }, body: JSON.stringify(body) });
const lock = "lock table users in share mode";

test("upgrade stays closed, preserves access and leaves mailbox ownership unknown", async ({ database }) => {
  // Last published image before registration.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:5a9200c50a29fbb67421a73ea04800023b612c31" });
  await setUp(old);
  const s = await Server.start(database);
  expect((await post(s, "register", user)).status).toBe(403);
  expect((await post(s, "login", owner)).status).toBe(204);
  expect(await database.sql("select email_confirmed from users")).toBe("f");
});

test("registration has no grants, no SMTP dependency and one shared IP budget", async ({ database, page }) => {
  const a = await Server.start(database, { env });
  expect((await post(a, "register", user)).status).toBe(403);
  await setUp(a);
  const b = await Server.start(database, { env });
  await page.goto(a.url);
  await page.getByRole("link", { name: "Register" }).click();
  await page.getByLabel("Email", { exact: true }).fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Register" }).click();
  await expect(page.getByText("No organization yet")).toBeVisible();
  await expect(page.getByText(/Email confirmation is unavailable/)).toBeVisible();
  expect(await database.sql("select count(*) from members")).toBe("1");
  for (let i = 1; i <= 10; i++) expect((await post(i % 2 ? b : a, "register", user, "", `192.0.2.${i}`)).status).toBe(i === 10 ? 429 : 400);
});

test("unique address serializes signup with signup and invitation", async ({ database }) => {
  const a = await Server.start(database, { env });
  const { cookie } = await setUp(a);
  const b = await Server.start(database, { env });
  const statuses = (responses: Response[]) => responses.map(r => r.status).sort();
  expect(statuses(await queuedWrites(database, () => post(a, "register", user), () => post(b, "register", user), lock))).toEqual([204, 400]);
  const email = "another@example.org";
  const invite = await (await post(a, "members", { email, orgRole: "member" }, cookie)).json();
  const token = new URL(invite.inviteLink).hash.slice(1);
  const result = await queuedWrites(database, () => post(a, "register", { ...user, email }), () => post(b, "invitation", { ...user, email, token, acceptInvite: true }), lock);
  expect([[204, 409], [200, 400]]).toContainEqual(statuses(result));
  expect(await database.sql("select count(*) from users")).toBe("3");
});

test("SMTP links distinguish a copy, rotate, and confirm once across replicas", async ({ database, page }) => {
  const smtp = await Smtp.start();
  try {
    const a = await Server.start(database, smtp.options(env));
    const { cookie } = await setUp(a);
    const b = await Server.start(database, smtp.options(env));
    const registered = await post(a, "register", user);
    const session = registered.headers.get("set-cookie")!.split(";")[0]!;
    async function link(index: number, path: string) {
      await until("message arrives", async () => smtp.mails.length > index);
      const url = new URL(smtp.mails[index]!.mail.text!.match(/https?:\/\/\S+/)![0]);
      expect(url.origin + url.pathname).toBe(`http://localhost:8000/${path}`);
      await page.goto("about:blank");
      await page.goto(a.url + url.pathname + url.hash);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      return url.hash.slice(1);
    }

    const original = await link(0, "confirm-email");
    const confirm = (s: Server, token: string) => post(s, "confirm-email", { token });
    const resend = () => post(a, "resend-confirmation", {}, session);
    const race = await queuedWrites(database, resend, () => confirm(b, original));
    expect(race.map(r => r.status)).toEqual([204, 400]);
    const token = await link(1, "confirm-email");
    expect((await queuedWrites(database, () => confirm(a, token), () => confirm(b, token))).map(r => r.status).sort()).toEqual([204, 400]);
    const email = "guest@example.com";
    const invitation = await (await post(a, "members", { email, orgRole: "member" }, cookie)).json();
    const mailed = await link(2, "accept");
    expect(invitation.inviteLink).not.toContain(mailed);
    expect((await post(b, "invitation", { ...user, email, token: mailed, acceptInvite: true })).status).toBe(200);
    expect(await database.sql("select count(*) from users where email_confirmed")).toBe("2");
    const other = await post(a, "register", { ...user, email: "last@example.com" });
    expect(other.status).toBe(204);
    const last = await link(3, "confirm-email");
    const suspended = await queuedWrites(database, () => post(a, "operator/users/4", { action: "suspend" }, cookie, "192.0.2.1", "PUT"), () => confirm(b, last));
    expect(suspended.map(r => r.status)).toEqual([204, 400]);
  } finally { await smtp.stop(); }
});

test("queued confirmation survives process death and expires after 48 hours", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    smtp.refuse = () => 451;
    const a = await Server.start(database, smtp.options(env));
    await setUp(a);
    await post(a, "register", user);
    await until("attempt", async () => smtp.attempts.length > 0);
    await docker("kill", a.container);
    smtp.refuse = () => undefined;
    await database.sql("update identity_mail set next_attempt_at=now()");
    const b = await Server.start(database, smtp.options(env));
    await until("retry", async () => smtp.mails.length > 0);
    const token = smtp.mails[0]!.mail.text!.match(/#([\w-]+)/)![1];
    expect(await database.sql("select round(extract(epoch from expires_at-now())/3600) from identity_mail")).toBe("48");
    await database.sql("update identity_mail set expires_at=now()");
    expect((await post(b, "confirm-email", { token })).status).toBe(400);
  } finally { await smtp.stop(); }
});

test("resend and login budgets follow the account across replicas despite forwarded addresses", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const a = await Server.start(database, smtp.options(env));
    await setUp(a);
    const b = await Server.start(database, smtp.options(env));
    const response = await post(a, "register", user);
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    expect((await post(b, "resend-confirmation", {})).status).toBe(401);
    for (let i = 0; i <= 10; i++) {
      const server = i % 2 ? a : b;
      const ip = `192.0.2.${i + 1}`;
      expect((await post(server, "resend-confirmation", {}, cookie, ip)).status).toBe(i === 10 ? 429 : 204);
      expect((await post(server, "login", { ...user, password: "wrong" }, "", ip)).status).toBe(i === 10 ? 429 : 400);
    }
  } finally { await smtp.stop(); }
});

test("only the final address supplied by a configured proxy gets its own registration budget", async ({ database }) => {
  const a = await Server.start(database, { env });
  await setUp(a);
  await post(a, "register", user);
  const peer = await database.sql("select split_part(key,':',2) from rate_limits where key like 'registration:%'");
  const proxy = await Server.start(database, { env: { ...env, TRUSTED_PROXY_CIDR: `${peer}/32` } });
  for (let i = 0; i <= 10; i++) {
    expect((await post(proxy, "register", { email: "invalid" }, "", `192.0.2.${i}, 203.0.113.1`)).status).toBe(i === 10 ? 429 : 400);
  }
  expect((await post(proxy, "register", { email: "invalid" }, "", "203.0.113.2")).status).toBe(400);
});

test("only joining through the SMTP message confirms a new member", async ({ database, context, page, browser }) => {
  const smtp = await Smtp.start();
  try {
    const server = await Server.start(database, smtp.options());
    await logIn(server, context);
    await page.goto(server.url + "/organizations/acme/members");
    for (const [index, email] of ["copy@example.org", "mailed@example.org"].entries()) {
      await page.getByLabel("Invitation email").fill(email);
      await page.getByRole("button", { name: "Invite member" }).click();
      await expect(page.getByRole("status").filter({ hasText: email })).toBeVisible();
      const copy = await page.getByLabel("Invitation link", { exact: true }).innerText();
      await until("invitation arrives", async () => smtp.mails.length > index);
      const message = smtp.mails[index]!;
      expect(message.to).toEqual([email]);
      const mailed = message.mail.text!.match(/https?:\/\/\S+/)![0];
      expect(mailed).not.toBe(copy);
      const url = new URL(index ? mailed : copy);
      const guest = await browser.newPage({ viewport: { width: 360, height: 760 } });
      try {
        await guest.goto(server.url + url.pathname + url.hash);
        await guest.getByLabel("Invited email").fill(email);
        await guest.getByLabel("New password").fill(user.password);
        await guest.getByRole("button", { name: "Create account and join" }).click();
        await expect(guest).toHaveURL(/organizations\/acme\/issues/);
        await guest.goto(server.url + "/organizations/acme/profile");
        await expect(guest.getByText(index ? /Email confirmed\./ : /Email unconfirmed\./)).toBeVisible();
      } finally { await guest.close(); }
    }
  } finally { await smtp.stop(); }
});
