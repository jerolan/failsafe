import { zstdDecompressSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { newId, post, problem } from "../corpus.ts";
import { createProject, type Database, docker, dsnFor, expect, listIssues, logIn, type Project, Server, setUp, test as base, until } from "../harness.ts";
import { alerts, type Rule } from "../reference/cases.ts";

interface Message {
  path: string;
  headers: IncomingHttpHeaders;
  body: { text: string; attachments: { title: string; title_link: string; text: string; color: string; fields: { title: string; value: string }[] }[] };
}

/** A program on this computer that receives webhooks. */
class Receiver {
  readonly messages: Message[] = [];
  answer: (response: ServerResponse) => unknown = (response) => response.end("ok");
  url = "";

  async start() {
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      this.messages.push({ path: request.url!, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
      this.answer(response);
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    this.url = `http://host.docker.internal:${(server.address() as AddressInfo).port}/hook`;
    return () => {
      server.closeAllConnections();
      server.close();
    };
  }

  titles = () => this.messages.flatMap(({ body }) => body.attachments.map(({ title }) => title)).sort();
}

const env = { ALLOW_PRIVATE_WEBHOOKS: "true" };
const test = base.extend<{ receiver: Receiver }>({
  receiver: async ({}, use) => {
    const receiver = new Receiver();
    const stop = await receiver.start();
    await use(receiver);
    stop();
  },
  server: async ({ database }, use, info) => {
    const server = await Server.start(database, { env });
    await use(server);
    if (info.status !== info.expectedStatus) await info.attach("server log", { body: await server.logs(), contentType: "text/plain" });
    await docker("rm", "-f", server.container);
  },
});

const envelope = (message: string, extra = {}) => {
  const id = newId();
  return `{"event_id":"${id}"}\n{"type":"event"}\n${JSON.stringify({ event_id: id, message, ...extra })}\n`;
};

const call = (server: Server, cookie: string, path: string, method = "GET", body?: unknown) =>
  fetch(`${server.url}/internal${path}`, { method, headers: { cookie }, body: body === undefined ? undefined : JSON.stringify(body) });

async function addRule(server: Server, cookie: string, project: Project, url: string, rule: Partial<Rule> = {}) {
  const body = { project: project.slug, name: "Rule", quantity: 1, minutes: 1, ...rule, recipients: [{ kind: "webhook", address: url }] };
  const response = await call(server, cookie, "/alert-rules", "POST", body);
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { id: number }).id;
}

interface Delivery {
  attempts: number;
  next_attempt_at: string | null;
  delivered_at: string | null;
  problem: string;
}
const history = async (server: Server, cookie: string, rule: number) =>
  (await (await call(server, cookie, `/alert-rules/${rule}/alerts`)).json()) as { issues: { title: string }[]; issue_count: number; deliveries: Delivery[] }[];

/** Waits until the server has evaluated all events that exist now. */
async function evaluated(database: Database) {
  const now = await database.sql("select now()");
  // An evaluation that starts now can still miss the last event.
  for (let i = 0, since = now; i < 2; i++) {
    since = await until("the rules are evaluated", async () => database.sql(`select evaluated_at from alert_progress where evaluated_at > '${since}'`), 60_000);
  }
}

const skipWait = (database: Database) => database.sql("update alert_deliveries set next_attempt_at = now() where next_attempt_at is not null");

test("a developer creates, tests, edits, and deletes a rule, and gets one alert for a new issue", async ({ server, context, page, receiver, database }) => {
  test.slow();
  const cookie = await logIn(server, context);
  await page.goto(`${server.url}/alerts/new`);
  await expect(page.getByRole("heading", { name: "Create a project first" })).toBeVisible();
  await createProject(server, { cookie }, "", "Docs");
  const project = await createProject(server, { cookie });

  await page.goto(`${server.url}/projects/shop`);
  await page.getByRole("link", { name: "Create an alert rule" }).click();
  await expect(page.getByRole("combobox", { name: "Project" })).toHaveValue("shop");
  await page.getByLabel("Name").fill("New problems");
  await page.getByLabel("URL").fill(receiver.url);
  await page.getByRole("button", { name: "Send test" }).click();
  await expect(page.getByText("The receiver accepted the test")).toBeVisible();
  expect(receiver.messages.map(({ body }) => body.text)).toEqual(["Failsafe test"]);
  receiver.answer = (response) => response.writeHead(403).end();
  await page.getByRole("button", { name: "Send test" }).click();
  await expect(page.getByRole("alert")).toHaveText("The receiver answered 403");
  receiver.answer = (response) => response.end();
  receiver.messages.length = 0;
  await page.getByLabel("Tags").fill("customer");
  await page.getByRole("button", { name: "Create rule" }).click();
  await expect(page.getByRole("heading", { name: "New problems" })).toBeVisible();
  await expect(page.getByText("No issue has met this rule yet.")).toBeVisible();

  const event = envelope("Payment failed", { level: "warning", environment: "production", transaction: "checkout", release: "shop@1", tags: { customer: "acme" } });
  await post(dsnFor(project, server), event);
  await until("the webhook arrives", async () => receiver.messages.length > 0);
  const [issue] = await listIssues(server, { cookie });
  const { headers, body } = receiver.messages[0]!;
  expect(headers["content-type"]).toBe("application/json");
  expect(body).toEqual({
    text: "Failsafe alert",
    attachments: [
      {
        title: "Payment failed",
        title_link: `http://localhost:8000/organizations/acme/issues/${issue!.id}`,
        text: "checkout",
        color: "#e9b949",
        fields: [
          { title: "Project", value: "Shop", short: true },
          { title: "Issue", value: "SHOP-1", short: true },
          { title: "Environment", value: "production", short: true },
          { title: "Release", value: "shop@1", short: false },
          { title: "customer", value: "acme", short: false },
        ],
      },
    ],
  });
  const recent = page.getByRole("table", { name: "Recent alerts" });
  await expect(recent.getByText("Delivered")).toBeVisible();
  await recent.getByRole("link", { name: "Payment failed" }).click();
  await expect(page.getByRole("heading", { name: "Payment failed" })).toBeVisible();

  // The link in the message works too.
  await page.goto(server.url + new URL(body.attachments[0]!.title_link).pathname);
  await expect(page.getByRole("heading", { name: "Payment failed" })).toBeVisible();

  await page.getByRole("link", { name: "Alerts", exact: true }).click();
  await page.getByRole("link", { name: "New problems" }).click();
  await page.getByLabel("Name").fill("Staging problems");
  await page.getByLabel("Environments").fill("staging, qa");
  await page.getByLabel("Events, at least").fill("2");
  await page.getByRole("button", { name: "Add webhook" }).click();
  await page.getByRole("group", { name: "Webhook 2" }).getByLabel("URL").fill(`${receiver.url}/second`);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Saved")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Staging problems" })).toBeVisible();
  await expect(recent.getByText("Delivered")).toBeVisible();
  await page.getByRole("link", { name: "Alerts", exact: true }).click();
  await expect(page.getByRole("table")).toContainText("2 events in 1 minute in staging, qa");

  receiver.messages.length = 0;
  for (const [title, environment] of [["Payment failed", "staging"], ["Payment failed", "staging"], ["Bad cart", "staging"], ["Bad cart", "qa"], ["Bad order", "staging"]]) {
    await post(dsnFor(project, server), envelope(title!, { environment, transaction: "checkout" }));
  }
  await until("both webhooks arrive", async () => receiver.messages.length >= 2);
  expect(receiver.titles()).toEqual(["Bad cart", "Bad cart"]);
  expect(receiver.messages.map(({ path }) => path).sort()).toEqual(["/hook", "/hook/second"]);

  await page.getByRole("link", { name: "Staging problems" }).click();
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Delete rule" }).click();
  await expect(page.getByRole("heading", { name: "No alert rules" })).toBeVisible();
  receiver.messages.length = 0;
  for (let i = 0; i < 3; i++) await post(dsnFor(project, server), envelope("Bad stock", { environment: "staging" }));
  await evaluated(database);
  expect(receiver.messages).toEqual([]);
});

test("a rule finds the same issues as in GlitchTip", async ({ server, database, receiver }) => {
  test.setTimeout(180_000);
  const session = await setUp(server);
  const observed = await alerts({
    create: async () => {
      const project = await createProject(server, session);
      return { project, dsn: dsnFor(project, server) };
    },
    age: () =>
      database.sql("update events set received_at = received_at - interval '2 minutes'; update issues set first_seen = first_seen - interval '2 minutes', last_seen = last_seen - interval '2 minutes'"),
    addRule: (project, rule) => addRule(server, session.cookie, project, `${receiver.url}?${project.slug}`, rule),
    setStatus: async (project, status) => {
      const [issue] = await listIssues(server, session, `status=all&project=${project.slug}`);
      expect((await call(server, session.cookie, "/issues", "PATCH", { ids: [issue!.id], status })).status).toBe(204);
    },
    evaluate: () => evaluated(database),
    read: async (project) => {
      await until("all alerts are delivered", async () => (await database.sql("select count(*) from alert_deliveries where delivered_at is null")) === "0");
      return receiver.messages.filter(({ path }) => path === `/hook?${project.slug}`).flatMap(({ body }) => body.attachments.map(({ title }) => title));
    },
  });
  expect(observed).toEqual(JSON.parse(await readFile(new URL("../reference/alerts.json", import.meta.url), "utf8")));
});

test("a failed delivery is tried again up to a limit, and the developer sees the result", async ({ server, context, page, database, receiver }) => {
  test.slow();
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const rule = await addRule(server, cookie, project, receiver.url);
  const attempt = (n: number) => until(`attempt ${n}`, async () => receiver.messages.length === n);
  await page.goto(`${server.url}/alerts/${rule}`);

  receiver.answer = (response) => response.writeHead(503).end();
  await post(dsnFor(project, server), envelope("Payment failed"));
  await attempt(1);
  await expect(page.getByText("Trying again after 1 attempt. The receiver answered 503")).toBeVisible();
  receiver.answer = (response) => response.end();
  await attempt(2); // The first wait is short, so this one is real.
  await expect(page.getByText("Delivered after 2 attempts")).toBeVisible();
  expect(new Set(receiver.messages.map(({ headers }) => headers["failsafe-delivery"])).size).toBe(1);

  receiver.messages.length = 0;
  receiver.answer = (response) => response.destroy();
  await post(dsnFor(project, server), envelope("Bad cart"));
  for (let n = 1; n <= 5; n++) {
    await attempt(n);
    await until("the result is stored", async () => (await history(server, cookie, rule))[0]!.deliveries[0]!.problem);
    await until("the attempt ends", async () => (await database.sql(`select count(*) from alert_deliveries where attempts = ${n} and problem <> ''`)) === "1");
    await sleep(300);
    await skipWait(database);
  }
  await expect(page.getByText("Not delivered after 5 attempts. Cannot reach the receiver: EOF")).toBeVisible();
  await page.goto(`${server.url}/alerts`);
  await expect(page.getByRole("table")).toContainText("Not delivered");
  await sleep(4000);
  expect(receiver.messages.length).toBe(5);

  // Another attempt cannot fix this answer.
  receiver.messages.length = 0;
  receiver.answer = (response) => response.writeHead(404).end();
  await post(dsnFor(project, server), envelope("Bad order"));
  await attempt(1);
  await expect.poll(async () => (await history(server, cookie, rule))[0]!.deliveries).toMatchObject([{ attempts: 1, next_attempt_at: null, delivered_at: null, problem: "The receiver answered 404" }]);
});

test("replicas, restarts, and killed servers do not repeat or lose an alert", async ({ server, database, receiver }) => {
  test.slow();
  const others = await Promise.all([1, 2].map(() => Server.start(database, { env })));
  const servers = [server, ...others];
  const session = await setUp(server);
  const project = await createProject(server, session);
  await addRule(server, session.cookie, project, receiver.url);
  const names = Array.from({ length: 60 }, (_, i) => problem(i));
  for (let i = 0; i < names.length; i += 20) {
    // Each event reaches all replicas, and one replica dies in each round.
    await Promise.all(names.slice(i, i + 20).flatMap((name) => servers.map((one) => post(dsnFor(project, one), envelope(name)))));
    const victim = servers[(i / 20) % servers.length]!;
    await sleep(5000);
    await victim.kill();
    await victim.restart();
  }
  // One message names at most 20 issues, so titles cannot show that all arrived. A killed server holds its delivery for a minute.
  await expect.poll(() => database.sql("select (select count(*) from alert_issues) || ' issues, ' || (select count(*) from alert_deliveries where delivered_at is null) || ' waiting'"), { timeout: 90_000 }).toBe("60 issues, 0 waiting");
  await evaluated(database);
  await sleep(3000);
  expect(await database.sql("select count(*), count(distinct issue_id) from alert_issues")).toBe("60|60");
  // A receiver can get a message two times only if its server died before it stored the answer. The ID is then the same.
  const messages = new Map(receiver.messages.map((message) => [message.headers["failsafe-delivery"], message]));
  expect([...messages.values()].flatMap(({ body }) => body.attachments).length + [...messages.values()].reduce((sum, { body }) => sum + Math.max(0, Number(/\((\d+) issues\)/.exec(body.text)?.[1] ?? 0) - 20), 0)).toBe(60);
  await docker("rm", "-f", ...others.map(({ container }) => container));
});

test("replicas that take deliveries at the same time send each message once", async ({ server, database, receiver }) => {
  test.slow();
  const others = await Promise.all([1, 2, 3].map(() => Server.start(database, { env })));
  const session = await setUp(server);
  const project = await createProject(server, session);
  for (let i = 0; i < 10; i++) await addRule(server, session.cookie, project, `${receiver.url}/${i}`);
  receiver.answer = (response) => response.writeHead(503).end();
  await post(dsnFor(project, server), envelope("Payment failed"));
  await until("all first attempts end", async () => (await database.sql("select count(*) from alert_deliveries where problem <> ''")) === "10");
  receiver.answer = (response) => response.end();
  receiver.messages.length = 0;
  // While the rows are locked, all replicas have time to ask for them.
  await database.sql("update alert_deliveries set next_attempt_at = now() + interval '1 second'");
  await database.sql("begin; select from alert_deliveries for update; select pg_sleep(6); commit");
  await until("all alerts are delivered", async () => (await database.sql("select count(*) from alert_deliveries where delivered_at is not null")) === "10");
  await sleep(3000);
  expect(receiver.messages.map(({ path }) => path).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `/hook/${i}`));
  await docker("rm", "-f", ...others.map(({ container }) => container));
});

test("an event before a long stop still sends its alert", async ({ server, database, receiver }) => {
  test.slow();
  const session = await setUp(server);
  const project = await createProject(server, session);
  await evaluated(database); // The next evaluation is seconds away.
  await addRule(server, session.cookie, project, receiver.url);
  await post(dsnFor(project, server), envelope("Payment failed"));
  await server.kill();
  expect(await database.sql("select count(*) from alerts")).toBe("0");
  // The server is away for ten minutes.
  await database.sql(
    "update events set received_at = received_at - interval '10 minutes'; update issues set first_seen = first_seen - interval '10 minutes', last_seen = last_seen - interval '10 minutes'; update alert_progress set evaluated_at = evaluated_at - interval '10 minutes'",
  );
  await server.restart();
  await until("the alert arrives", async () => receiver.messages.length === 1);
  expect(receiver.titles()).toEqual(["Payment failed"]);
});

test("another replica finishes a delivery if the server dies during it", async ({ server, database, receiver }) => {
  test.slow();
  const session = await setUp(server);
  const project = await createProject(server, session);
  const rule = await addRule(server, session.cookie, project, receiver.url);
  receiver.answer = () => {}; // The receiver is slow.
  await post(dsnFor(project, server), envelope("Payment failed"));
  await until("the first attempt starts", async () => receiver.messages.length === 1);
  await server.kill();
  const second = await Server.start(database, { env });
  receiver.answer = (response) => response.end();
  await sleep(3000);
  // The second server waits, because the first one can still get the answer.
  expect(receiver.messages.length).toBe(1);
  await skipWait(database);
  await until("the second attempt", async () => receiver.messages.length === 2);
  expect(receiver.messages[1]!.headers["failsafe-delivery"]).toBe(receiver.messages[0]!.headers["failsafe-delivery"]);
  await expect.poll(async () => (await history(second, session.cookie, rule))[0]!.deliveries).toMatchObject([{ attempts: 2, next_attempt_at: null, problem: "" }]);
  await docker("rm", "-f", second.container);
});

test("a server that stops first gets the answer of the receiver", async ({ server, database, receiver }) => {
  test.slow();
  const session = await setUp(server);
  const project = await createProject(server, session);
  await addRule(server, session.cookie, project, receiver.url);
  receiver.answer = (response) => setTimeout(() => response.end(), 3000);
  await post(dsnFor(project, server), envelope("Payment failed"));
  await until("the attempt starts", async () => receiver.messages.length === 1);
  await docker("stop", "-t", "30", server.container);
  expect(await database.sql("select attempts, delivered_at is not null, next_attempt_at is null from alert_deliveries")).toBe("1|t|t");
  await server.restart();
  await evaluated(database);
  expect(receiver.messages.length).toBe(1);
});

test("webhooks cannot reach the network of the server", async ({ database, receiver }) => {
  test.slow();
  const server = await Server.start(database);
  const session = await setUp(server);
  const project = await createProject(server, session);
  const internal = "The address is in an internal network. The operator can allow it with ALLOW_PRIVATE_WEBHOOKS";
  const port = new URL(receiver.url).port;
  for (const address of [
    receiver.url, "http://127.0.0.1:8000/healthz", "http://localhost:8000/", "http://[::1]:8000/", "http://0.0.0.0:8000/",
    "http://[::ffff:127.0.0.1]:8000/", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/", `http://${database.server}:5432/`,
    `http://172.17.0.1:${port}/`,
  ]) {
    const recipient = { kind: "webhook", address };
    for (const [path, body] of [
      ["/alert-tests", { project: project.slug, ...recipient }],
      ["/alert-rules", { project: project.slug, name: "Rule", quantity: 1, minutes: 1, recipients: [recipient] }],
    ] as const) {
      const response = await call(server, session.cookie, path, "POST", body);
      expect({ address, path, status: response.status, detail: ((await response.json()) as { detail: string }).detail }).toMatchObject({ status: 400 });
    }
  }
  // These are names without an address for the server, not other forms of 127.0.0.1.
  for (const address of ["http://127.1:8000/", "http://2130706433:8000/", "http://0x7f000001:8000/"]) {
    const response = await call(server, session.cookie, "/alert-tests", "POST", { project: project.slug, kind: "webhook", address });
    expect({ address, status: response.status, detail: ((await response.json()) as { detail: string }).detail }).toMatchObject({ status: 400, detail: expect.stringContaining("Cannot reach the receiver") });
  }
  const blocked = await call(server, session.cookie, "/alert-tests", "POST", { project: project.slug, kind: "webhook", address: receiver.url });
  expect(await blocked.json()).toEqual({ detail: internal, field: "recipients" });
  for (const address of ["", "example.com", "ftp://example.com/", "file:///etc/passwd", "https://", `https://example.com/${"x".repeat(2000)}`]) {
    expect((await call(server, session.cookie, "/alert-tests", "POST", { project: project.slug, kind: "webhook", address })).status).toBe(400);
  }

  // The rule exists already, as if the address of the name changed later.
  const rule = await database.sql(`insert into alert_rules (project_id, name, quantity, minutes, environments) select id, 'Rule', 1, 1, '{}' from projects returning id`);
  await database.sql(`insert into alert_recipients (rule_id, kind, address, tags) values (${rule}, 'webhook', '${receiver.url}', '{}')`);
  await post(dsnFor(project, server), envelope("Payment failed"));
  await expect.poll(async () => (await history(server, session.cookie, Number(rule)))[0]?.deliveries, { timeout: 40_000 }).toMatchObject([{ attempts: 1, next_attempt_at: null, problem: internal }]);
  expect(receiver.messages).toEqual([]);
  await docker("rm", "-f", server.container);
});

test("a webhook does not follow a redirect, and a slow receiver does not stop the others", async ({ server, receiver }) => {
  test.slow();
  const session = await setUp(server);
  const project = await createProject(server, session);
  receiver.answer = (response) => response.writeHead(302, { location: "/other" }).end();
  const send = () => call(server, session.cookie, "/alert-tests", "POST", { project: project.slug, kind: "webhook", address: receiver.url });
  expect(await (await send()).json()).toMatchObject({ detail: "The receiver answered 302. Failsafe does not follow redirects" });
  receiver.answer = () => {};
  expect(await (await send()).json()).toMatchObject({ detail: "The receiver did not answer in time" });
  expect(receiver.messages.map(({ path }) => path)).toEqual(["/hook", "/hook"]);
});

test("the API rejects rules that are not valid and people without a session", async ({ server, receiver }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const rule = { project: project.slug, name: "Rule", quantity: 1, minutes: 1, environments: [], recipients: [{ kind: "webhook", address: receiver.url }] };
  for (const [field, value] of [
    ["name", " "], ["name", "x".repeat(256)], ["name", "a\u0000"], ["quantity", 0], ["quantity", 40_000], ["quantity", "many"], ["minutes", -1], ["project", "other"],
    ["environments", ["a\u0000"]], ["environments", Array.from({ length: 101 }, (_, i) => `e${i}`)], ["recipients", []],
    ["recipients", [{ kind: "pager", address: receiver.url }]], ["recipients", [rule.recipients[0], rule.recipients[0]]],
  ] as const) {
    const response = await call(server, session.cookie, "/alert-rules", "POST", { ...rule, [field]: value });
    expect({ value, status: response.status, body: await response.json() }).toMatchObject({ status: 400, body: { field } });
  }
  const id = await addRule(server, session.cookie, project, receiver.url);
  for (const [method, path] of [["GET", ""], ["GET", `/${id}`], ["PUT", `/${id}`], ["DELETE", `/${id}`], ["GET", `/${id}/alerts`]] as const) {
    expect((await call(server, "", `/alert-rules${path}`, method)).status).toBe(401);
    if (path) expect((await call(server, session.cookie, `/alert-rules${path.replace(String(id), "999")}`, method)).status).toBe(404);
  }
});

test("scrub secrets before storage, search and webhook delivery", async ({ server, context, page, database, receiver }) => {
  test.slow();
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const dsn = dsnFor(project, server);
  const path = "/projects/shop";
  expect(await (await call(server, cookie, path)).json()).toMatchObject({ dataScrubber: true, dataScrubberDefaults: true, scrubIPAddresses: false });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`${server.url}/projects/shop/settings`);
  await page.getByLabel("Extra sensitive fields").fill("passport");
  await page.getByLabel("Safe fields").fill("tokenCount");
  await page.getByLabel("Hide email addresses").check();
  await page.getByLabel("Hide IP addresses").check();
  await page.getByRole("button", { name: "Save privacy settings" }).click();
  await expect(page.getByText("Privacy settings saved.")).toBeVisible();
  const evidence = process.env.T525_EVIDENCE;
  if (evidence) await page.screenshot({ path: `${evidence}/t525-settings.png` });
  await addRule(server, cookie, project, receiver.url);
  const secrets = Array.from({ length: 19 }, (_, i) => `needle${i}x`);
  const s = secrets;
  const id = newId();
  await post(dsn, envelope(`Checkout Bearer ${s[0]}`, {
    logentry: { message: "Bearer %s", params: ["paramNeedle"] },
    event_id: id, transaction: `https://guest:${s[1]}@example.com`, fingerprint: [`Bearer ${s[2]}`],
    tags: [["authToken", s[3]], ["tokenCount", "visible"]], extra: { myPassportNo: s[4], key: `-----BEGIN PRIVATE KEY-----\n${s[5]}\n-----END PRIVATE KEY-----` },
    request: { headers: [["Authorization", s[6]], ["X-Forwarded-For", "203.0.113.45"]], env: { REMOTE_ADDR: s[7] },
      data: JSON.stringify({ user_password: s[8] }), cookies: `session=${s[9]}`, query_string: `api%5Fkey=${s[10]}`, url: `https://shop.test/?token=${s[11]}` },
    user: { ip_address: "{{auto}}", email: `${s[12]}@example.com` },
    breadcrumbs: [{ message: "4111111111111111", data: { password: s[13] } }],
    stacktrace: { frames: [{ filename: `pay.js?token=${s[14]}`, vars: { secret: s[15] } }] },
  }));
  await post(dsn, `{}\n{"type":"feedback"}\n${JSON.stringify({ contexts: { feedback: { message: `Bearer ${s[16]}`, contact_email: `${s[17]}@example.com` } } })}\n`);
  await post(dsn, `{}\n{"type":"user_report"}\n${JSON.stringify({ event_id: id, comments: `Bearer ${s[18]}`, email: "hidden@example.com" })}\n`);
  expect(await database.sql("select count(*) from feedback")).toBe("2");
  await page.goto(`${server.url}/issues/SHOP-1`);
  await page.getByText("Event JSON", { exact: true }).click();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy event JSON" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("[Filtered]");
  const json = await page.evaluate(() => navigator.clipboard.readText());
  expect(json).toContain("visible");
  if (evidence) await page.screenshot({ path: `${evidence}/t525-event.png` });
  await until("filtered alert", async () => receiver.messages.length, 60_000);
  const dialog = new URL("/api/embed/error-page/", server.url);
  dialog.search = new URLSearchParams({ dsn, eventId: newId() }).toString();
  const body = new URLSearchParams({ name: "Bearer nameNeedle", email: "dialogNeedle@example.com", comments: "Bearer commentNeedle" });
  expect((await fetch(dialog, { method: "POST", body })).status).toBe(200);
  const csp = { "csp-report": { "effective-directive": "script-src", "source-file": "https://cdn.test/?password=sourceNeedle",
    "blocked-uri": "https://evil.test/?token=blockedNeedle", "script-sample": "Bearer scriptNeedle", "document-uri": "https://[2001:db8::42]/" } };
  expect((await post(dsn, JSON.stringify(csp), { endpoint: "security", headers: { "Content-Type": "application/csp-report" } })).status).toBe(200);
  const rows = await database.sql("select encode(data, 'hex') from events union all select encode(originals, 'hex') from events where originals is not null");
  const stored = rows.split("\n").filter(Boolean).map(hex => zstdDecompressSync(Buffer.from(hex, "hex")).toString());
  expect(stored.some(text => text.includes("script-src"))).toBe(true);
  expect(await listIssues(server, { cookie }, "query=needle")).toEqual([]);
  const dump = await docker("exec", database.server, "pg_dump", "-U", "postgres", database.name);
  // Include every application table, even columns and partitions added later.
  // Only ask PostgreSQL for a match count; never print the database contents.
  const scans = await database.sql(`select string_agg(format(
    'select count(*) as hits from %I.%I where %I::text ~* %L',
    table_schema, table_name, column_name, 'needle[0-9]+x|[a-z]+needle'), ' union all ')
    from information_schema.columns where table_schema = 'public' and data_type in ('text','jsonb','json','character varying')`);
  expect(await database.sql(`select sum(hits) from (${scans}) scanned`)).toBe("0");
  expect(receiver.titles()).toContain("Checkout Bearer [token]");
  const outputs = [...stored, dump, await server.logs(), JSON.stringify(receiver.messages), json, JSON.stringify(await listIssues(server, { cookie }))];
  for (const secret of [...secrets, "paramNeedle", "nameNeedle", "dialogNeedle", "commentNeedle", "sourceNeedle", "blockedNeedle", "scriptNeedle", "2001:db8::42", "4111111111111111", "203.0.113.45", "{{auto}}", "hidden@example.com"]) {
    expect(outputs.findIndex(text => text.includes(secret)), secret).toBe(-1);
  }
});

test("confirmed downtime survives a kill and retries one delivery across replicas", async ({ database, receiver }) => {
  const options = { env: { ...env, ALLOW_PRIVATE_MONITORS: "true" } };
  const server = await Server.start(database, options);
  const session = await setUp(server);
  const project = await createProject(server, session);
  const other = await Server.start(database, options);
  const rule = async (name: string, uptime: boolean, environments: string[]) => {
    const res = await call(server, session.cookie, "/alert-rules", "POST", { project: project.slug, name, uptime, environments,
      quantity: 1, minutes: 1, recipients: [{ kind: "webhook", address: receiver.url + name }] });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()).id;
  };
  const match = await rule("match", true, []);
  const excluded = await rule("excluded", true, ["production"]);
  const generic = await rule("generic", false, []);
  let hits = 0;
  let recover = false;
  receiver.answer = () => {};
  const target = createServer((_, res) => {
    hits++;
    res.writeHead(recover || [1,4].includes(hits) ? 200 : 503).end("private response");
  });
  await new Promise<void>(resolve => target.listen(0, resolve));
  try {
    const created = await call(server, session.cookie, "/monitors", "POST", { project: "1", name: "Shop", interval: 1,
      url: `http://host.docker.internal:${(target.address() as AddressInfo).port}/private-target` });
    expect(created.status).toBe(201);
    const id = (await created.json()).id;
    const read = async () => (await call(server, session.cookie, `/monitors/${id}`)).json();
    await until("second pair of failures", async () => (await read()).checks.length === 6);
    expect((await read()).isUp).toBe(true);
    expect(await listIssues(server, session)).toEqual([]);
    expect(receiver.messages).toEqual([]);
    await until("third failure opens the issue", async () => (await read()).isUp === false);
    expect(hits).toBe(7);
    expect(await listIssues(server, session)).toMatchObject([{ title: "Shop is down", status: "unresolved" }]);
    await until("fourth failure and delivery in flight", async () => hits >= 8 && receiver.messages.length === 1);
    await Promise.all([server.kill(),other.kill()]);
    receiver.answer = res => res.end("ok");
    await database.sql("update uptime_alert_queue set due=now()");
    await server.restart();
    await until("same delivery after restart", async () => receiver.messages.length === 2);
    expect(receiver.messages[1]!.headers["failsafe-delivery"]).toBe(receiver.messages[0]!.headers["failsafe-delivery"]);
    recover = true;
    await until("recovery notice", async () => receiver.messages.length === 3);
    expect(receiver.titles()).toEqual(["Shop is back up", "Shop is down", "Shop is down"]);
    expect(receiver.messages[0]!.body.attachments[0]).toMatchObject({ text: "Wrong status", title_link: expect.stringContaining(`/uptime/${id}`) });
    expect(JSON.stringify(receiver.messages)).not.toContain("private");
    expect(await listIssues(server, session, "status=resolved")).toMatchObject([{ title: "Shop is down", status: "resolved" }]);
    await evaluated(database);
    expect(await history(server, session.cookie, match)).toHaveLength(2);
    for (const silent of [generic,excluded]) expect(await history(server, session.cookie, silent)).toEqual([]);
  } finally { target.closeAllConnections(); target.close(); }
});

test("uptime matches the linked environment and leaves organization monitors out of issues", async ({ server, receiver }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  await post(dsnFor(project,server), envelope("Seed", { environment: "staging" }));
  const envs = await until("project environment", async () => (await (await call(server,session.cookie,`/projects/${project.slug}/environments?visibility=all`)).json()).find((e: {name:string}) => e.name === "staging"));
  for (const environment of ["production","staging"]) {
    const result = await call(server,session.cookie,"/alert-rules","POST", { name: environment, project: project.slug, quantity: 10, minutes: 1,
      environments: [environment], uptime: true, recipients: [{ kind: "webhook", address: receiver.url+environment }] });
    expect(result.status).toBe(201);
  }
  for (const projectFields of [{}, { project: "1", environmentID: envs.id }]) {
    const result = await call(server,session.cookie,"/monitors","POST", { ...projectFields, name: "Website", url: "https://shop.example.invalid", confirmationThreshold: 1 });
    expect(result.status).toBe(201);
    const id = (await result.json()).id;
    await until("confirmed down", async () => (await (await call(server,session.cookie,`/monitors/${id}`)).json()).isUp === false);
  }
  await until("staging webhook", async () => receiver.messages.length > 0);
  expect(receiver.messages.map(m => m.path)).toEqual(["/hookstaging"]);
  expect((await listIssues(server,session)).filter(i => i.title === "Website is down")).toHaveLength(1);
});

test("expiry of the downtime issue does not silence recovery", async ({ database, receiver }) => {
  const server = await Server.start(database, { env: { ...env, ALLOW_PRIVATE_MONITORS: "true" } });
  const session = await setUp(server);
  const project = await createProject(server, session);
  const rule = await call(server, session.cookie, "/alert-rules", "POST", { name: "Monitor", project: project.slug, uptime: true,
    quantity: 1, minutes: 1, recipients: [{ kind: "webhook", address: receiver.url }] });
  expect(rule.status).toBe(201);
  let status = 503;
  const target = createServer((_, res) => res.writeHead(status).end());
  await new Promise<void>(resolve => target.listen(0, resolve));
  try {
    const saved = await call(server, session.cookie, "/monitors", "POST", { project: "1", name: "Shop", interval: 1, confirmationThreshold: 1,
      url: `http://host.docker.internal:${(target.address() as AddressInfo).port}` });
    expect(saved.status).toBe(201);
    await until("outage", async () => receiver.messages.length === 1);
    const [issue] = await listIssues(server,session);
    // Model the end of retention while a monitor is still down.
    await database.sql(`delete from issues where id=${issue!.id}`);
    status = 200;
    await until("recovery after expiration", async () => receiver.messages.length === 2, 10000);
    expect(receiver.titles()).toEqual(["Shop is back up", "Shop is down"]);
  } finally { target.closeAllConnections(); target.close(); }
});

// Last image before migration 0064. Start it first: older binaries reject a newer schema on boot.
const beforeUptimeAlerts = "ghcr.io/jerolan/failsafe:df4cf5d81e803140d46e6882a57b04cadfe080b2";
const rollingOptions = { env: { ...env, ALLOW_PRIVATE_MONITORS: "true" } };

async function uptimeRule(server: Server, cookie: string, receiver: Receiver) {
  const result = await call(server, cookie, "/alert-rules", "POST", { name: "Operations", project: "shop", uptime: true,
    quantity: 1, minutes: 1, recipients: [{ kind: "webhook", address: receiver.url }] });
  expect(result.status).toBe(201);
  return (await result.json()).id as number;
}

test("rolling upgrade retains checks and replays old-worker failure and recovery in order", async ({ database, receiver }) => {
  const old = await Server.start(database, { ...rollingOptions, image: beforeUptimeAlerts });
  const session = await setUp(old);
  await createProject(old, session);
  const pending: ServerResponse[] = [];
  const target = createServer((_, res) => { pending.push(res); });
  await new Promise<void>(resolve => target.listen(0, resolve));
  try {
    const saved = await call(old, session.cookie, "/monitors", "POST", { name: "Store", project: "1", interval: 1, timeout: 60,
      confirmationThreshold: 1, url: `http://host.docker.internal:${(target.address() as AddressInfo).port}` });
    expect(saved.status).toBe(201);
    const path = `/monitors/${(await saved.json()).id}`;
    const read = async () => (await call(old, session.cookie, path)).json();
    await until("initial request", async () => pending[0]);
    pending[0]!.end();
    await until("old claim in flight", async () => pending[1]);
    // Move the completed real check into a closed hour before summaries exist.
    // Lock the referenced table before the partition parent, as the scheduler does.
    await database.sql(`lock table monitors in share row exclusive mode;
      do $$ declare d date := current_date-1; begin
      execute format('create table if not exists monitor_checks_%s partition of monitor_checks for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
      update monitor_checks set started_at=started_at-interval '2 hours' where is_up; end $$`);
    const baseline = (await read()).checks[1];
    expect(baseline.isUp).toBe(true);
    const current = await Server.start(database, rollingOptions);
    await uptimeRule(current, session.cookie, receiver);
    await current.kill();
    pending[1]!.writeHead(503).end();
    await until("old writer confirms outage", async () => (await read()).isUp === false);
    await until("old worker claims again", async () => pending[2]);
    pending[2]!.end();
    await until("old writer recovers", async () => (await read()).isUp === true);
    await old.kill();
    await current.restart();
    const page = await (await call(current, session.cookie, path+"/checks?summary=1")).json();
    expect(page.items).toContainEqual(baseline);
    expect(page.successPercent).toBeCloseTo(66.6667, 3);
    await until("two old-worker transitions delivered", async () => receiver.messages.length >= 2, 12000);
    expect(receiver.titles()).toEqual(["Store is back up", "Store is down"]);
    expect(receiver.messages.find(m => m.body.attachments[0]?.title === "Store is down")!.body.attachments[0]!.text).toBe("Wrong status");
    expect(await listIssues(current, session, "status=resolved")).toMatchObject([{ title: "Store is down" }]);
    expect(await listIssues(current, session)).toEqual([]);
  } finally { target.closeAllConnections(); target.close(); }
});

test("rolling upgrade keeps transition retries away from old workers and suppresses generic duplicates", async ({ database, receiver }) => {
  test.slow();
  const old = await Server.start(database, { ...rollingOptions, image: beforeUptimeAlerts });
  const session = await setUp(old);
  const project = await createProject(old, session);
  await docker("pause", old.container);
  try {
    // A frozen scheduler can retain its advisory lock and a migration-blocking
    // transaction. Only the previous image has connected to this test database.
    await database.sql(`select pg_terminate_backend(pid) from pg_stat_activity
      where datname=current_database() and pid<>pg_backend_pid() and backend_type='client backend'`);
    const current = await Server.start(database, rollingOptions);
    const rule = await uptimeRule(current, session.cookie, receiver);
    receiver.answer = res => res.writeHead(503).end();
    const saved = await call(current, session.cookie, "/monitors", "POST", { name: "Store", project: "1", interval: 86400,
      confirmationThreshold: 1, url: "https://shop.example.invalid" });
    expect(saved.status).toBe(201);
    await until("transition is awaiting retry", async () => (await history(current, session.cookie, rule))[0]?.deliveries[0]?.problem);
    const delivery = receiver.messages[0]!.headers["failsafe-delivery"];
    expect(receiver.titles()).toEqual(["Store is down"]);
    await current.kill();
    receiver.answer = res => res.end("ok");
    await docker("unpause", old.container);
    await old.ready();
    const response = await post(dsnFor(project, old), envelope("Checkout failed"));
    expect(response.ok).toBe(true);
    await evaluated(database);
    await until("old evaluator still sends ordinary errors", async () => receiver.titles().includes("Checkout failed"));
    expect(receiver.titles()).toEqual(["Checkout failed", "Store is down"]);
    await current.restart();
    await until("new worker retries", async () => receiver.messages.length >= 3);
    expect(receiver.messages[2]!.headers["failsafe-delivery"]).toBe(delivery);
    expect(receiver.titles()).toEqual(["Checkout failed", "Store is down", "Store is down"]);
    expect(await history(current, session.cookie, rule)).toHaveLength(2);
  } finally { await docker("unpause", old.container).catch(() => undefined); }
});

test("heartbeat sends one outage and one recovery webhook across replicas", async ({server,database,receiver}) => {
  const session = await setUp(server);
  await createProject(server,session);
  await uptimeRule(server,session.cookie,receiver);
  const other = await Server.start(database,{env});
  const saved = await call(server,session.cookie,"/monitors","POST",{
    project:"1",name:"Backup",monitorType:"Heartbeat",interval:2,confirmationThreshold:2,
  });
  expect(saved.status).toBe(201);
  const path = `/monitors/${(await saved.json()).id}`;
  const result = await call(server,session.cookie,path+"/rotate","POST",{});
  const url = new URL((await result.json()).heartbeatEndpoint).pathname;
  const beat = () => fetch(other.url+url,{method:"POST"});
  expect((await beat()).status).toBe(200);
  await until("missed heartbeat webhook",async () => receiver.messages.length > 0,12000);
  expect(receiver.titles()).toEqual(["Backup is down"]);
  expect(receiver.messages[0]!.body.attachments[0]!.text).toBe("Missed heartbeat");
  expect((await beat()).status).toBe(200);
  for (let i=0;i<10 && receiver.messages.length<2;i++) {
    await sleep(1000);
    expect((await beat()).status).toBe(200);
  }
  expect(receiver.titles()).toEqual(["Backup is back up","Backup is down"]);
  expect(JSON.stringify(receiver.messages).includes(url.split("/").at(-2)!)).toBe(false);
});

test("cron emits one webhook per transition through concurrent retries",async ({server,database,receiver})=>{
  const session=await setUp(server);
  const dsn=new URL((await createProject(server,session)).dsn);
  await uptimeRule(server,session.cookie,receiver);
  const other=await Server.start(database,{env});
  const send=(replica:Server,status:string)=>fetch(`${replica.url}/api${dsn.pathname}/cron/sync/${dsn.username}/`,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({monitor_slug:"sync",status,
      check_in_id:status==="error"?"11111111111111111111111111111111":"22222222222222222222222222222222",
      monitor_config:{schedule:{type:"interval",value:3,unit:"hour"}}})});
  for(const status of ["error","ok"]) {
    const results=await Promise.all([send(server,status),send(other,status)]);
    expect(results.map(r=>r.status)).toEqual([202,202]);
    await until(status,async()=>receiver.messages.length>=(status==="error"?1:2));
  }
  expect(receiver.titles()).toEqual(["sync is back up","sync is down"]);
  expect(await database.sql("select count(*) from alerts where transition is not null")).toBe("2");
  expect(JSON.stringify(receiver.messages).includes(dsn.username)).toBe(false);
});
