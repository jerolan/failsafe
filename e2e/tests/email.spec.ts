import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { SMTPServerOptions } from "smtp-server";
import { newId, post } from "../corpus.ts";
import { createToken, createProject, type Database, docker, dsnFor, expect, listIssues, logIn, owner, type Project, Server, setUp, test, until } from "../harness.ts";
import { Smtp } from "../smtp.ts";

const envelope = (message: string, extra = {}) => {
  const id = newId();
  return `{"event_id":"${id}"}\n{"type":"event"}\n${JSON.stringify({ event_id: id, message, ...extra })}\n`;
};
const call = (server: Server, cookie: string, path: string, method = "GET", body?: unknown) =>
  fetch(`${server.url}/internal${path}`, { method, headers: { cookie }, body: body === undefined ? undefined : JSON.stringify(body) });

async function addRule(server: Server, cookie: string, project: Project, recipients: { kind: string; address: string }[]) {
  const response = await call(server, cookie, "/alert-rules", "POST", { project: project.slug, name: "New <issues>", quantity: 1, minutes: 1, recipients });
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { id: number }).id;
}
const email = (address: string) => ({ kind: "email", address });
const results = async (server: Server, cookie: string, rule: number) =>
  ((await (await call(server, cookie, `/alert-rules/${rule}/alerts`)).json()) as { deliveries: { address: string; attempts: number; next_attempt_at: string | null; delivered_at: string | null; problem: string }[] }[]).map(
    ({ deliveries }) => deliveries.map(({ address, attempts, next_attempt_at, delivered_at, problem }) => ({ address, attempts, open: next_attempt_at !== null, delivered: delivered_at !== null, problem })),
  );
const skipWait = (database: Database) => database.sql("update alert_deliveries set next_attempt_at = now() where next_attempt_at is not null");

/** Starts a local SMTP server, and Failsafe with it. */
async function start(database: Database, options: SMTPServerOptions = {}, env: Record<string, string> = {}) {
  const smtp = await Smtp.start(options);
  const server = await Server.start(database, smtp.options(env));
  return { smtp, server, stop: async () => { await docker("rm", "-f", server.container); await smtp.stop(); } };
}

test("a developer gets one email with a link for a new issue, and so does each other recipient", async ({ database, context, page }) => {
  test.slow();
  const { smtp, server, stop } = await start(database);
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie }, "", "Käse & Co");
  await page.goto(`${server.url}/alerts/new`);
  await expect(page.getByLabel("Email address")).toHaveValue(owner.email);
  await page.getByLabel("Name").fill("New issues");
  await page.getByRole("button", { name: "Send test" }).click();
  await expect(page.getByText("The email server accepted the test")).toBeVisible();
  expect(smtp.mails.map(({ to, mail }) => [to, mail.subject])).toEqual([[[owner.email], "[Käse & Co] Failsafe test"]]);
  await page.getByRole("button", { name: "Add email" }).click();
  await page.getByRole("group", { name: "Email 2" }).getByLabel("Email address").fill("ana@example.com");
  await page.getByRole("group", { name: "Email 2" }).getByLabel("Tags").fill("customer");
  await page.getByRole("button", { name: "Create rule" }).click();
  await expect(page.getByRole("heading", { name: "New issues" })).toBeVisible();

  smtp.mails.length = 0;
  const title = "Pago de <b>José</b> falló";
  await post(dsnFor(project, server), envelope(title, { environment: "production", transaction: "checkout", tags: { customer: "acme" } }));
  await until("both emails arrive", async () => smtp.mails.length === 2);
  const recent = page.getByRole("table", { name: "Recent alerts" });
  await expect(recent.getByText("Delivered")).toHaveCount(2);
  await expect(recent).toContainText("ana@example.com");
  await sleep(3000);
  expect(smtp.mails.map(({ to }) => to).sort()).toEqual([["ana@example.com"], [owner.email]]);

  const [issue] = await listIssues(server, { cookie });
  const link = `http://localhost:8000/organizations/acme/issues/${issue!.id}`;
  const rule = page.url().split("/").at(-1);
  const toAna = smtp.mails.find(({ to }) => to[0] === "ana@example.com")!;
  expect(toAna).toMatchObject({ from: "alerts@example.com", secure: true, user: "mailer" });
  const { mail } = toAna;
  expect(mail.subject).toBe(`[Käse & Co] ${title}`);
  expect(mail.from!.text).toBe('"Failsafe" <alerts@example.com>');
  expect([mail.to].flat().map((one) => one!.text)).toEqual(["ana@example.com"]);
  expect(mail.headers.get("auto-submitted")).toBe("auto-generated");
  expect(toAna.list).toBe(`<${project.slug}.localhost>`);
  expect(Math.abs(mail.date!.getTime() - Date.now())).toBeLessThan(60_000);
  expect(mail.text!.trim()).toBe(
    `${title}\ncheckout\n${link}\n\nProject: Käse & Co\nIssue: K-SE-CO-1\nEnvironment: production\ncustomer: acme\n\n--\nYou get this email because of the alert rule "New issues":\nhttp://localhost:8000/organizations/acme/alerts/${rule}`,
  );
  expect(new Set(smtp.mails.map(({ mail: { messageId } }) => messageId)).size).toBe(2);

  // The message in a browser: an event cannot add HTML, and the link works.
  await page.setContent(mail.html as string);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(page.getByRole("link", { name: "View issue" })).toHaveAttribute("href", link);
  await page.goto(server.url + new URL(link).pathname);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  expect(await server.logs()).not.toContain("w%rd");
  await stop();
});

for (const { name, options, env, secure, method } of [
  { name: "STARTTLS and the login method PLAIN", options: {}, env: {}, secure: true, method: "PLAIN" },
  { name: "TLS and the login method LOGIN", options: { secure: true, authMethods: ["LOGIN"] }, env: { SMTP_ENCRYPTION: "tls" }, secure: true, method: "LOGIN" },
  { name: "no encryption", options: { hideSTARTTLS: true }, env: { SMTP_ENCRYPTION: "none" }, secure: false, method: "PLAIN" },
  { name: "no login", options: { disabledCommands: ["AUTH"] }, env: { SMTP_USERNAME: "", SMTP_PASSWORD: "" }, secure: true, method: undefined },
] satisfies { name: string; options: SMTPServerOptions; env: Record<string, string>; secure: boolean; method?: string }[]) {
  test(`email works with ${name}`, async ({ database }) => {
    const { smtp, server, stop } = await start(database, options, env);
    const { cookie } = await setUp(server);
    const project = await createProject(server, { cookie });
    const response = await call(server, cookie, "/alert-tests", "POST", { project: project.slug, ...email("ana@example.com") });
    expect(await response.text()).toBe("");
    expect(smtp.mails).toMatchObject([{ to: ["ana@example.com"], secure }]);
    expect(smtp.logins).toEqual(method ? [method] : []);
    await stop();
  });
}

test("the member sees why an email server does not work, and the password stays private", async ({ database }) => {
  test.slow();
  const refused = async (options: SMTPServerOptions, env: Record<string, string>, problem: string | RegExp) => {
    const smtp = await Smtp.start(options);
    const server = await Server.start(database, smtp.options(env));
    cookie ??= (await setUp(server)).cookie;
    project ??= await createProject(server, { cookie });
    const response = await call(server, cookie, "/alert-tests", "POST", { project: project.slug, ...email("ana@example.com") });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { detail: string }).detail).toMatch(problem);
    expect(smtp.mails).toEqual([]);
    const { logins } = smtp;
    await docker("rm", "-f", server.container);
    await smtp.stop();
    return logins;
  };
  let cookie: string | undefined;
  let project: Project | undefined;
  // Failsafe does not send a password without encryption, if the operator did not ask for that.
  expect(await refused({ hideSTARTTLS: true }, {}, "Cannot use the email server: it does not offer STARTTLS")).toEqual([]);
  expect(await refused({}, { SSL_CERT_FILE: "" }, /certificate signed by unknown authority/)).toEqual([]);
  expect(await refused({}, { SMTP_PASSWORD: "wrong" }, "The email server answered 535")).toEqual(["PLAIN"]);
  expect(await refused({ authMethods: ["CRAM-MD5"] }, {}, "it does not offer the login methods PLAIN or LOGIN")).toEqual([]);
  expect(await refused({ secure: true }, {}, "The email server did not answer in time")).toEqual([]);
  expect(await refused({}, { SMTP_PORT: "1" }, "Cannot use the email server: connect: connection refused")).toEqual([]);
});

test("a temporary problem of the email server is tried again up to a limit, for each recipient", async ({ database }) => {
  test.slow();
  const { smtp, server, stop } = await start(database);
  const { cookie } = await setUp(server);
  const project = await createProject(server, { cookie });
  const rule = await addRule(server, cookie, project, ["good", "busy", "unknown", "slow"].map((name) => email(`${name}@example.com`)));
  let busy = 0;
  smtp.refuse = (to) => (to.startsWith("busy") ? 451 : to.startsWith("unknown") ? 550 : to.startsWith("slow") && ++busy === 1 ? 421 : undefined);
  await post(dsnFor(project, server), envelope("Payment failed"));
  // The first wait is short, so this second attempt is real.
  await until("the second attempts", async () => smtp.attempts.length === 6);
  const result = (address: string, attempts: number, open: boolean, delivered: boolean, problem: string) => ({ address: `${address}@example.com`, attempts, open, delivered, problem });
  const refusal = "The email server answered 451 <busy@example.com> is refused";
  await expect.poll(() => results(server, cookie, rule)).toEqual([
    [result("good", 1, false, true, ""), result("busy", 2, true, false, refusal), result("unknown", 1, false, false, "The email server answered 550 <unknown@example.com> is refused"), result("slow", 2, false, true, "")],
  ]);
  for (let attempt = 3; attempt <= 5; attempt++) {
    await skipWait(database);
    await until(`attempt ${attempt}`, async () => (await results(server, cookie, rule))[0]![1]!.attempts === attempt && smtp.attempts.length === attempt + 4);
    await sleep(500);
  }
  await expect.poll(async () => (await results(server, cookie, rule))[0]![1]).toEqual(result("busy", 5, false, false, refusal));
  await sleep(4000);
  expect(smtp.attempts.length).toBe(9);
  expect(smtp.recipients()).toEqual(["good@example.com", "slow@example.com"]);
  // The addresses of people are not in the log.
  expect(await server.logs()).toContain("(address)");
  expect(await server.logs()).not.toMatch(/(busy|unknown|slow)@example/);
  await stop();
});

test("a killed server and other replicas do not lose or repeat an email", async ({ database }) => {
  test.slow();
  const { smtp, server, stop } = await start(database);
  const others = await Promise.all([1, 2].map(() => Server.start(database, smtp.options())));
  const { cookie } = await setUp(server);
  const project = await createProject(server, { cookie });
  const addresses = Array.from({ length: 12 }, (_, i) => `member${String(i).padStart(2, "0")}@example.com`);
  await addRule(server, cookie, project, addresses.map(email));
  let open = 0, most = 0;
  smtp.refuse = async () => {
    most = Math.max(most, ++open);
    await sleep(400);
    open--;
    return undefined;
  };
  await post(dsnFor(project, server), envelope("Payment failed"));
  await until("the first emails", async () => smtp.mails.length > 0);
  await server.kill();
  await sleep(5000);
  await skipWait(database); // The attempts of the killed server.
  await until("all emails are delivered", async () => (await database.sql("select count(*) from alert_deliveries where delivered_at is not null")) === "12", 60_000);
  // Only a server that died after the message can cause a second one, with the same ID.
  const ids = new Map(smtp.mails.map(({ to, mail }) => [mail.messageId, to[0]]));
  expect([...ids.values()].sort()).toEqual(addresses);
  expect(smtp.mails.length).toBeLessThanOrEqual(16);
  expect(most).toBeLessThanOrEqual(12); // Four for each replica.
  await docker("rm", "-f", ...others.map(({ container }) => container));
  await stop();
});

test("a new issue sends one email and one webhook", { tag: "@check-6" }, async ({ database }) => {
  const { smtp, server, stop } = await start(database);
  const calls: string[] = [];
  const receiver = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    calls.push(body);
    response.end();
  });
  await new Promise<void>((resolve) => receiver.listen(0, resolve));
  const { cookie } = await setUp(server);
  const project = await createProject(server, { cookie });
  await addRule(server, cookie, project, [email("ana@example.com"), { kind: "webhook", address: `http://host.docker.internal:${(receiver.address() as AddressInfo).port}/` }]);
  await post(dsnFor(project, server), envelope("Payment failed"));
  await until("both messages arrive", async () => smtp.mails.length && calls.length);
  // An equal error is not a new issue.
  await post(dsnFor(project, server), envelope("Payment failed"));
  await sleep(20_000); // The rules are evaluated each 15 seconds.
  expect((await listIssues(server, { cookie })).map(({ event_count }) => event_count)).toEqual([2]);
  expect(smtp.mails.map(({ to, mail }) => [to, mail.subject])).toEqual([[["ana@example.com"], "[Shop] Payment failed"]]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("Payment failed");
  receiver.close();
  await stop();
});

test("an email server that does not answer does not stop webhooks", async ({ database }) => {
  test.slow();
  const { smtp, server, stop } = await start(database);
  let calls = 0;
  const receiver = createServer((_, response) => { calls++; response.end(); });
  await new Promise<void>((resolve) => receiver.listen(0, resolve));
  const { cookie } = await setUp(server);
  const project = await createProject(server, { cookie });
  await addRule(server, cookie, project, [...Array.from({ length: 8 }, (_, i) => email(`a${i}@example.com`)), { kind: "webhook", address: `http://host.docker.internal:${(receiver.address() as AddressInfo).port}/` }]);
  smtp.refuse = () => new Promise(() => {});
  await post(dsnFor(project, server), envelope("Payment failed"));
  await until("the email attempts start", async () => smtp.attempts.length >= 4);
  await until("the webhook arrives", async () => calls === 1, 5000);
  expect(smtp.attempts.length).toBeLessThanOrEqual(4); // The limit of open connections.
  receiver.close();
  await stop();
});

test("without an SMTP server, Failsafe works and explains that email is not configured", async ({ server, context, page, database }) => {
  test.slow();
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  await page.goto(`${server.url}/alerts/new`);
  await expect(page.getByRole("group", { name: "Webhook" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add email" })).toBeDisabled();
  await expect(page.getByText("Email is not configured on this server. To send alerts by email, the operator must set SMTP_HOST and SMTP_FROM.")).toBeVisible();
  const problem = "Email is not configured on this server. The operator can configure it with SMTP_HOST and SMTP_FROM";
  const response = await call(server, cookie, "/alert-tests", "POST", { project: project.slug, ...email("ana@example.com") });
  expect([response.status, await response.json()]).toEqual([400, { detail: problem, field: "recipients" }]);

  await page.goto(server.url + "/profile");
  await expect(page.getByText(/no email will leave/)).toBeVisible();
  await page.getByLabel("Email me by default").uncheck();
  await expect(page.getByText("Alert email saved")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Email me by default")).not.toBeChecked();

  // The operator removed the settings after a member made this rule.
  const rule = await database.sql("insert into alert_rules (project_id, name, quantity, minutes, environments) select id, 'Rule', 1, 1, '{}' from projects returning id");
  await database.sql(`insert into alert_recipients (rule_id, kind, address, tags) values (${rule}, 'email', 'ana@example.com', '{}')`);
  await post(dsnFor(project, server), envelope("Payment failed"));
  await page.goto(`${server.url}/alerts/${rule}`);
  await expect(page.getByText(`Not delivered after 1 attempt. ${problem}`)).toBeVisible({ timeout: 40_000 });
  await expect(page.getByLabel("Email address")).toHaveValue("ana@example.com");
});

test("settings and addresses for email that are not valid are refused", async ({ database }) => {
  const wrong = await Server.launch(database, { env: { SMTP_HOST: "mail", SMTP_PASSWORD: "hunter2", SMTP_ENCRYPTION: "ssl" } });
  const { code, message } = await wrong.failure();
  expect(code).toBe(1);
  for (const name of ["SMTP_ENCRYPTION", "SMTP_USERNAME", "SMTP_FROM"]) expect(message).toContain(name);
  expect(message).not.toContain("hunter2");

  const { smtp, server, stop } = await start(database);
  const { cookie } = await setUp(server);
  const project = await createProject(server, { cookie });
  for (const address of ["", "ana", "ana@example.com, eva@example.com", "Ana <ana@example.com>", "ana@example.com\r\nRCPT TO:<eva@example.com>", "ana@example.com\nBcc: eva@example.com"]) {
    expect((await call(server, cookie, "/alert-tests", "POST", { project: project.slug, ...email(address) })).status).toBe(400);
  }
  const twice = await call(server, cookie, "/alert-rules", "POST", { project: project.slug, name: "Rule", quantity: 1, minutes: 1, recipients: [email("ana@example.com"), email("Ana@example.com")] });
  expect(twice.status).toBe(400);

  // The text of an event cannot add a header.
  await post(dsnFor(project, server), envelope("Bad\r\nBcc: eva@example.com\r\n\r\nbody"));
  await until("the issue exists", async () => (await listIssues(server, { cookie })).length === 1);
  expect((await call(server, cookie, "/alert-tests", "POST", { project: project.slug, ...email("ana@example.com") })).status).toBe(204);
  expect(smtp.mails).toHaveLength(1);
  expect(smtp.mails[0]!.to).toEqual(["ana@example.com"]);
  expect(smtp.mails[0]!.mail.bcc).toBeUndefined();
  await stop();
});

test("team alert email follows the project override and uses one private message", async ({ database, context, page }) => {
  test.slow();
  const { smtp, server, stop } = await start(database);
  try {
    const cookie = await logIn(server, context);
    const project = await createProject(server, { cookie });
    const path = `${server.url}/api/0/users/me/notifications/`;
    const settings = (suffix = "", body?: unknown) => fetch(path + suffix, { headers: { cookie }, method: body ? "PUT" : "GET", body: JSON.stringify(body) });
    expect((await settings()).status).toBe(200);
    expect(await (await settings()).json()).toEqual({ subscribeByDefault: true });
    await page.goto(server.url + "/profile");
    await page.getByLabel("Email me by default").uncheck();
    await expect.poll(async () => (await settings()).json()).toEqual({ subscribeByDefault: false });
    await page.getByLabel("Shop", { exact: true }).selectOption("1");
    await expect.poll(async () => Object.values(await (await settings("alerts/")).json())).toEqual([1]);
    if (process.env.ALERT_EVIDENCE) {
      for (const [colorScheme, width] of [["light", 1280], ["dark", 360]] as const) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize({ width, height: 820 });
        await page.getByRole("heading", { name: "Alert email" }).evaluate(el => el.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: `../.tmp/evidence/${colorScheme}.png` });
      }
    }
    const token = await createToken(server, { cookie }, ["project:admin", "team:admin"]);
    const grant = (path: string, body?: unknown) => fetch(`${server.url}/api/0/${path}/`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    expect((await grant("organizations/acme/teams", { slug: "second" })).status).toBe(201);
    expect((await grant("projects/acme/shop/teams/second")).status).toBe(201);
    await page.goto(server.url + "/alerts/new");
    await page.getByLabel("Name").fill("Team alerts");
    await page.getByRole("button", { name: "Add team members" }).click();
    await page.getByRole("group", { name: "Email", exact: true }).getByRole("button", { name: "Remove" }).click();
    await page.getByRole("button", { name: "Create rule" }).click();
    await expect(page.getByRole("heading", { name: "Team alerts" })).toBeVisible();
    await post(dsnFor(project, server), envelope("Team issue"));
    await until("team email", async () => smtp.mails.length > 0);
    expect(smtp.mails.map(m => m.to)).toEqual([[owner.email]]);
    expect(smtp.mails[0]!.mail.text).toContain("/profile");
  } finally { await stop(); }
});


test("a team retry skips a departed member and leaves fixed recipients alone", async ({ database }) => {
  const { smtp, server, stop } = await start(database);
  try {
    const { cookie } = await setUp(server);
    const project = await createProject(server, { cookie });
    const rule = await addRule(server, cookie, project, [email("fixed@example.com"), { kind: "members", address: "" }]);
    smtp.refuse = to => to === owner.email ? 451 : undefined;
    await post(dsnFor(project, server), envelope("First failure"));
    await until("only the team delivery needs a retry", async () => (await results(server, cookie, rule))[0]?.some(d => d.open && d.attempts === 1 && !!d.problem) ?? false);
    const token = await createToken(server, { cookie }, ["team:admin"]);
    expect((await fetch(server.url + "/api/0/organizations/acme/members/me/teams/acme/", { method: "DELETE", headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    smtp.refuse = () => undefined;
    await database.sql("update member_alert_queue set due=now()");
    await expect.poll(async () => (await results(server, cookie, rule))[0]).toEqual([{ address: "fixed@example.com", attempts: 1, open: false, delivered: true, problem: "" }]);
    expect(smtp.recipients()).toEqual(["fixed@example.com"]);
  } finally { await stop(); }
});

test("a fixed address survives the notification upgrade", async ({ database }) => {
  test.slow();
  const smtp = await Smtp.start();
  try {
    // Last published build before team delivery.
    const old = await Server.start(database, { ...smtp.options(), image: "ghcr.io/jerolan/failsafe:1ee7f9be2d55ca0499fbfd9877ca50118592df14" });
    const { cookie } = await setUp(old);
    const project = await createProject(old, { cookie });
    const rule = await addRule(old, cookie, project, [email(owner.email)]);
    const server = await Server.start(database, smtp.options());
    await post(dsnFor(project, server), envelope("After upgrade"));
    await until("existing alert arrives", async () => smtp.mails.length > 0);
    await expect.poll(async () => (await results(server, cookie, rule))[0]).toEqual([{ address: owner.email, attempts: 1, open: false, delivered: true, problem: "" }]);
    expect(smtp.recipients()).toEqual([owner.email]);
  } finally { await smtp.stop(); }
});

test("enable uptime with the keyboard and follow the outage and recovery in email", async ({ database, context, page }) => {
  const { AxeBuilder } = await import("@axe-core/playwright");
  const { smtp, server, stop } = await start(database, {}, { ALLOW_PRIVATE_MONITORS: "true" });
  let up = false;
  const target = createServer((_, res) => res.writeHead(up ? 200 : 503).end("private body"));
  await new Promise<void>(resolve => target.listen(0, resolve));
  try {
    const cookie = await logIn(server, context);
    await createProject(server, { cookie });
    await page.goto(`${server.url}/organizations/acme/alerts/new`);
    await page.getByLabel("Name", { exact: true }).fill("Operations");
    const notify = page.getByLabel(/linked monitors/);
    await notify.press("Space");
    await page.getByRole("button", { name: "Create rule" }).press("Enter");
    await expect(page.getByRole("heading", { name: "Operations" })).toBeVisible();
    await expect(notify).toBeChecked();
    await page.goto(`${server.url}/organizations/acme/uptime/new`);
    await page.getByLabel("Monitor name").fill("Storefront");
    await page.getByLabel("Target").fill(`http://host.docker.internal:${(target.address() as AddressInfo).port}/private-target`);
    await page.getByLabel(/Interval/).fill("1");
    await page.getByRole("combobox", { name: "Project", exact: true }).selectOption({ label: "Shop" });
    const save = page.getByRole("button", { name: "Save monitor" });
    await expect(save).toBeEnabled();
    await save.press("Enter");
    await expect(page.getByRole("heading", { name: "Storefront", exact: true })).toBeVisible();
    await until("outage email", async () => smtp.mails.length === 1);
    expect(smtp.mails[0]!.mail.subject).toBe("[Shop] Storefront is down");
    expect(smtp.mails[0]!.mail.text).toContain("Wrong status");
    expect(smtp.mails[0]!.mail.text).toContain("/organizations/acme/uptime/");
    expect(smtp.mails[0]!.mail.text).not.toContain("private");
    const outage = page.getByRole("link", { name: "View downtime issue" });
    await expect(outage).toBeVisible();
    const href = await outage.getAttribute("href");
    expect(href).toMatch(/issues\/\d+$/);
    up = true;
    await until("recovery email", async () => smtp.mails.length === 2);
    expect(smtp.mails[1]!.mail.subject).toBe("[Shop] Storefront is back up");
    await page.getByLabel("Changes only").press("Space");
    await expect(page.getByRole("cell", { name: "Up", exact: true })).toBeVisible();
    for (const colorScheme of ["light", "dark"] as const) {
      const width = colorScheme === "light" ? 1200 : 360;
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 780 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: `../.tmp/uptime-${colorScheme}.png`, fullPage: true });
      const result = await new AxeBuilder({ page }).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa","best-practice"]).analyze();
      expect(result.violations.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([]);
    }
    await page.goto(new URL(href!, server.url).href);
    await expect(page.getByText("Storefront is down", { exact: true }).first()).toBeVisible();
    await page.screenshot({ path: "../.tmp/resolved-issue.png", fullPage: true });
  } finally { target.closeAllConnections(); target.close(); await stop(); }
});

test("uptime email reaches a subscribed member once alongside a fixed address", async ({ database }) => {
  const { smtp, server, stop } = await start(database);
  try {
    const { cookie } = await setUp(server);
    const project = await createProject(server, { cookie });
    const saved = await call(server, cookie, "/alert-rules", "POST", { name: "Operations", project: project.slug,
      quantity: 1, minutes: 1, uptime: true, recipients: [email("fixed@example.org"), { kind: "members", address: "" }] });
    expect(saved.status).toBe(201);
    const rule = (await saved.json()).id;
    const monitor = await call(server, cookie, "/monitors", "POST", { name: "Store", project: "1", interval: 86400,
      confirmationThreshold: 1, url: "https://shop.example.invalid" });
    expect(monitor.status).toBe(201);
    await until("both uptime emails", async () => (await results(server, cookie, rule))[0]?.filter(d => d.delivered).length === 2);
    expect(smtp.recipients().sort()).toEqual([owner.email, "fixed@example.org"].sort());
    for (const { mail } of smtp.mails) {
      expect(mail.subject).toBe("[Shop] Store is down");
      expect(mail.text).toContain("/organizations/acme/uptime/");
    }
  } finally { await stop(); }
});
