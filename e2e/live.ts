// Smoke test of a server that is in use: real SDKs send two equal errors, and
// the issue list must count them. Then sentry-cli makes releases and
// uploads source maps. It changes only
// the project "smoke-test".
//
//   node live.ts <file>
//
// The file has FAILSAFE_URL, FAILSAFE_EMAIL, and FAILSAFE_PASSWORD. Keep it out
// of the repository, readable only by you.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { chromium } from "@playwright/test";
import { createProject, createToken, dsnFor, listIssues, type Project, type Server, until } from "./harness.ts";
import { sendTransactions } from "./transactions.ts";
import { buildMinifiedApp, type CliVersion, cliVersions, openMinifiedApp, prepareSdks, runCli, runSdk } from "./sdks.ts";

await prepareSdks();
const settings = parseEnv(await readFile(process.argv[2]!, "utf8"));
const url = settings.FAILSAFE_URL!;
const health = await fetch(`${url}/healthz`);
if (!health.ok) throw new Error(`The health check answers ${health.status}`);
console.log("health:", await health.text());

const login = await fetch(`${url}/internal/login`, {
  method: "POST",
  body: JSON.stringify({ email: settings.FAILSAFE_EMAIL, password: settings.FAILSAFE_PASSWORD }),
});
if (!login.ok) throw new Error(`Cannot log in: ${login.status}`);
const cookie = login.headers.get("set-cookie")!;
if (!/Secure/.test(cookie) || !/HttpOnly/.test(cookie)) throw new Error("The session cookie is not protected");
const session = { cookie: cookie.split(";")[0]! };
const server = { url } as Server;

const get = async <T>(path: string): Promise<T> => (await fetch(`${url}/internal${path}`, { headers: session })).json() as Promise<T>;
const before = await listIssues(server, session);
console.log(`stored before: ${before.length} issues, ${before.reduce((sum, issue) => sum + issue.event_count, 0)} events`);

const slug = "smoke-test";
const exists = (await get<Project[]>("/projects")).some((project) => project.slug === slug);
const project = exists ? await get<Project>(`/projects/${slug}`) : await createProject(server, session, "", "Smoke test");
if (new URL(project.dsn).host !== new URL(url).host) throw new Error("The DSN does not have the public address");

// The Python SDK sends the stack with a message, and the stack decides the issue.
// So each run adds to the issue of the last run, and gives it a new title. The
// word has letters that are not hex digits: without a stack, messages that
// differ only in a date, a number, or a hex value are also one issue.
const word = Array.from(randomBytes(12), (byte) => "ghijklmnopqrstuv"[byte % 16]).join("");
const text = `Smoke test ${word}`;
const send = () => runSdk("python", "message", dsnFor(project, server), { TEXT: text });
const smoke = async () => (await listIssues(server, session)).find((issue) => issue.title === text);
await send();
const first = await until("the issue with the title of this run", smoke);
await send();
await until("one more event in the same issue", async () => (await smoke())?.event_count === first.event_count + 1);
if ((await smoke())!.id !== first.id) throw new Error("Two equal messages made two issues");
console.log(`"${text}": ${first.event_count} -> ${first.event_count + 1} events in issue ${first.id}`);
// Spans, sessions, logs, and attachments must not add anything else.
const events = async () => (await listIssues(server, session, "status=all")).reduce((sum, issue) => sum + issue.event_count, 0);
const total = await events();
const { code, output } = await runSdk("node", "telemetry", dsnFor(project, server));
if (code !== 0) throw new Error(output);
await until("one more event", async () => (await events()) > total);
if ((await events()) !== total + 1) throw new Error("The telemetry was stored as events");
console.log(`telemetry of the Node.js SDK: ${total} -> ${total + 1} events`);

// Two SDKs measure an operation each, and neither makes an issue.
interface Observed { id: string; name: string; duration: number }
const performance = `/performance?project=${slug}`;
const known = new Set((await get<Observed[]>(performance)).map(({ id }) => id));
await sendTransactions(dsnFor(project, server));
const observed = await until("the transactions of two SDKs", async () => {
  const added = (await get<Observed[]>(performance)).filter(({ id }) => !known.has(id));
  return ["POST /orders", "Reserve inventory"].every((name) => added.some((item) => item.name === name)) && added;
});
if ((await events()) !== total + 1) throw new Error("A transaction was stored as an event");
console.log(`transactions: ${observed.map(({ name, duration }) => `${name} ${duration} ms`).join(", ")}`);

// A developer opens the first message, and moves to the last one.
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ baseURL: url });
  page.on("requestfailed", (request) => console.log(`failed in the browser: ${new URL(request.url()).pathname} ${request.failure()?.errorText}`));
  page.on("response", (response) => response.status() >= 400 && console.log(`answer in the browser: ${response.status()} ${new URL(response.url()).pathname}`));
  await page.goto("/issues");
  await page.getByLabel("Email").fill(settings.FAILSAFE_EMAIL!);
  await page.getByLabel("Password").fill(settings.FAILSAFE_PASSWORD!);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await page.getByRole("link", { name: text }).click();
  await page.getByRole("link", { name: "First" }).click();
  await page.getByRole("link", { name: "Last" }).click();
  await page.getByRole("region", { name: "Tags" }).getByRole("row", { name: "release billing@2.0.1" }).waitFor();
  console.log(`detail in the browser: ${new URL(page.url()).pathname}`);
  // The problem returns after the developer resolved it.
  await page.getByRole("button", { name: "Resolve" }).click();
  await page.getByText("Resolved", { exact: true }).waitFor();
  await runSdk("python", "message", dsnFor(project, server), { TEXT: text });
  await until("the issue is a regression", async () => !!(await listIssues(server, session)).find((issue) => issue.title === text)?.regressed_at);
  await page.reload();
  await page.getByText(/^Regression/).waitFor();
  await page.getByRole("button", { name: "Resolve" }).click();
  await page.getByText("Resolved", { exact: true }).waitFor();
  console.log("resolved, regression after a new event, and resolved again");
  await page.getByRole("button", { name: "Log out" }).click();
  await page.getByRole("button", { name: "Log in", exact: true }).waitFor();
} finally {
  await browser.close();
}

// A build reports its version. The release is always the same one.
const token = await createToken(server, session, ["org:read", "project:read", "project:releases"]);
const { slug: org } = ((await (await fetch(`${url}/api/0/organizations/`, { headers: { Authorization: `Bearer ${token}` } })).json()) as { slug: string }[])[0]!;
const cli = (version: CliVersion, ...args: string[]) => runCli(version, { url, token, org, project: slug }, ...args);
for (const version of cliVersions) {
  const release = `smoke-test@${version}`;
  const made = await cli(version, "releases", "new", "--finalize", release);
  const list = await cli(version, "releases", "list");
  if (made.code !== 0 || !list.output.includes(release)) throw new Error(`${made.output}\n${list.output}`.replaceAll(token, "<token>"));
  console.log(`sentry-cli ${version}: ${release} is in the list`);
}
// Source maps show the code of a minified application.
const folder = await buildMinifiedApp();
for (const step of ["inject", "upload"]) {
  const { code, output } = await cli("3", "sourcemaps", step, folder);
  if (code !== 0) throw new Error(output.replaceAll(token, "<token>"));
}
await openMinifiedApp(folder, dsnFor(project, server));
const source = await until("the place in the source code", async () =>
  (await listIssues(server, session, "status=all&sort=last_seen")).find(({ culprit }) => culprit.includes("cart.ts")));
console.log(`source map: ${source.title} in ${source.culprit}`);

const created = (await get<{ id: number; name: string }[]>("/tokens"))[0]!;
await fetch(`${url}/internal/tokens/${created.id}`, { method: "DELETE", headers: session });
if ((await cli("3", "releases", "list")).code === 0) throw new Error("The revoked token still works");
console.log("the revoked token does not work");

// A rule sends an alert to a webhook on the internet. The receiver is this
// server: it stores the message as an event.
const dsn = new URL(project.dsn);
const receiver = `${url}/api${dsn.pathname}/store/?sentry_key=${dsn.username}`;
const api = (path: string, method: string, body?: unknown) => fetch(`${url}/internal${path}`, { method, headers: session, body: body === undefined ? undefined : JSON.stringify(body) });
const recipient = { kind: "webhook", address: receiver };
const blocked = await api("/alert-tests", "POST", { project: slug, kind: "webhook", address: "http://169.254.169.254/" });
if (blocked.status !== 400) throw new Error("A webhook can reach the network of the server");
// The platform blocks SMTP, so the live service has no email server.
const email = await api("/alert-tests", "POST", { project: slug, kind: "email", address: "nobody@example.com" });
const { detail } = (await email.json()) as { detail: string };
if (email.status !== 400 || !detail.startsWith("Email is not configured on this server")) throw new Error(`Unexpected answer for an email: ${email.status} ${detail}`);
console.log(`email alert: ${detail}`);
const made = await api("/alert-rules", "POST", { project: slug, name: "Smoke test", quantity: 1, minutes: 1, recipients: [recipient] });
if (!made.ok) throw new Error(await made.text());
const { id: rule } = (await made.json()) as { id: number };
try {
  await runSdk("python", "message", dsnFor(project, server), { TEXT: `${text} alert` });
  const alert = await until("the alert is delivered", async () =>
    (await get<{ issues: { title: string }[]; deliveries: { attempts: number; delivered_at: string | null }[] }[]>(`/alert-rules/${rule}/alerts`)).find(({ issues, deliveries }) =>
      issues.some(({ title }) => title === `${text} alert`) && deliveries.every((delivery) => delivery.delivered_at)), 60_000);
  console.log(`alert for "${text} alert": delivered after ${alert.deliveries[0]!.attempts} attempt`);
} finally {
  await api(`/alert-rules/${rule}`, "DELETE");
}

await fetch(`${url}/internal/logout`, { method: "POST", headers: session });
console.log("ok");
