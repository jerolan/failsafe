import { randomBytes } from "node:crypto";
import { Smtp } from "../smtp.ts";
import { AxeBuilder } from "@axe-core/playwright";
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, listIssues, logIn, owner, Server, test } from "../harness.ts";
import { runSdk } from "../sdks.ts";

const looks = [
  { colorScheme: "light", width: 1200, height: 760 },
  { colorScheme: "dark", width: 360, height: 760 },
] as const;

/** Asks axe about the page in each look, with all its closed parts open. */
async function check(page: Page, name: string) {
  const found: string[] = [];
  for (const { colorScheme, ...size } of looks) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.setViewportSize(size);
    await page.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
    await page.waitForLoadState("networkidle");
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
    for (const { id, nodes } of violations) {
      found.push(...nodes.map((n) => `${name} ${colorScheme} ${id}: ${n.target.join(" ")}: ${n.failureSummary?.replace(/\s+/g, " ")}`));
    }
  }
  return found;
}

// The list of screens comes from the application, so a new one cannot be forgotten.
test("axe finds no accessibility problem on any screen", async ({ server, page, context, database }) => {
  test.setTimeout(180_000);
  const found: string[] = [];
  await page.goto(server.url);
  await expect(page).toHaveURL(/setup/);
  await expect(page.getByRole("heading").first()).toBeVisible();
  found.push(...await check(page, "/setup"));
  const session = { cookie: await logIn(server, context) };
  await database.sql(`with colleague as (insert into users(email,password_hash) select 'colleague@example.org',password_hash from users returning id)
    insert into members(organization_id,user_id,role) select organizations.id,colleague.id,'member' from organizations,colleague`);
  const visit = async (path: string, name = path) => {
    await page.goto(server.url + path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    found.push(...await check(page, name));
  };
  for (const path of ["/uptime", "/issues", "/logs", "/performance", "/performance?view=transactions", "/performance?view=findings", "/projects", "/feedback", "/alerts", "/releases", "/usage"]) await visit(path, `empty ${path}`);
  for (const path of ["/operator", "/operator/users", "/operator/organizations", "/operator/organizations/1"]) await visit(path);
  await visit("/reset-password#sample");
  await visit("/confirm-email#sample");
  const invitation = await page.request.post(server.url + "/internal/members", { data: { email: "guest@example.com", orgRole: "member" } });
  const { hash } = new URL((await invitation.json()).inviteLink);
  await visit("/accept" + hash, "invitation for another address");
  await visit("/accept#invalid", "invalid invitation");
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  await runSdk("python", "rich", dsn);
  await runSdk("go", "telemetry", dsn);
  await runSdk("node", "logs", dsn);
  await page.goto(server.url + "/logs?query=Checkout");
  await page.getByText("Details", {exact:true}).first().press("Enter");
  found.push(...await check(page, "filtered log detail"));
  const id = newId();
  await post(dsn, `{"event_id":"${id}"}\n{"type":"event"}\n${JSON.stringify({ event_id: id, message: "Payment failed", contexts: {trace: {trace_id: id}}, release: "shop@1", environment: "production" })}\n`);
  await post(dsn, `{}\n{"type":"user_report"}\n${JSON.stringify({ event_id: id, name: "Ana", email: "ana@example.com", comments: "Missing receipt" })}\n`);
  await createToken(server, session, ["project:read"]);
  const headers = { ...session, "Content-Type": "application/json" };
  const create = async (path: string, body: object) => {
    const response = await fetch(`${server.url}/internal${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(201);
    return response.json();
  };
  const issues = await listIssues(server, session);
  const issue = issues.find(({ title }) => title.includes("Cannot charge"))!;
  await create(`/issues/${issue.id}/comments`, { text: "I look at **this**" });
  await create("/projects/shop/source-links", { repository: "acme/shop", url: "https://github.com/acme/shop", provider: "GitHub", branch: "main", stack: "app/", source: "src/" });
  const monitor = await create("/monitors", { name: "Website", url: "https://shop.example.invalid/" });
  await create("/status-pages", { name: "Service health", monitors: [monitor.id] });
  await page.goto(server.url + "/status-pages/acme/service-health/");
  await expect(page.getByText("Website")).toBeVisible();
  found.push(...await check(page, "status page preview"));
  const rule = await create("/alert-rules", { name: "Many errors", project: "shop", quantity: 1, minutes: 5, recipients: [{ kind: "webhook", address: "https://example.com/hook" }] });
  const latest = await (await fetch(`${server.url}/internal/issues/${issue.id}/events/latest`, { headers })).json();
  const values: Record<string, string> = { monitor: String(monitor.id), trace: id, transaction: (await (await fetch(`${server.url}/internal/performance`, { headers })).json())[0].id, issue: String(issue.id), event: latest.id, slug: "shop", team: "acme", rule: String(rule.id) };
  const group = (await (await fetch(`${server.url}/internal/performance?view=groups`, { headers })).json())[0].id;
  await visit(`/organizations/acme/performance?view=trend&group=${group}`, "Duration and queries");
  const source = await readFile(new URL("../../web/src/App.tsx", import.meta.url), "utf8");
  const routes = [...new Set([...source.matchAll(/<Route path="(\/[^"]+)"/g)].map(([, path]) => path!))].filter((path) => !["/setup", "/login", "/login/:slug", "/register"].includes(path));
  expect(routes.length).toBeGreaterThan(15);
  for (const route of [...routes, "/uptime/new", "/alerts/new", "/nowhere"]) {
    const path = route.replace(/:(\w+)/g, (_, name: string) => values[name] ?? `missing-${name}`);
    expect(path).not.toContain("missing-");
    await visit(`/organizations/acme${path}`, route);
  }
  const providers = await Server.start(database, { env: { FAILSAFE_MFA_KEY: randomBytes(32).toString("base64") } });
  expect((await fetch(providers.url + "/internal/providers", { method: "POST", headers: session,
    body: JSON.stringify({ name: "Company", preset: "google", clientID: "test", secret: "fixture-only" }) })).status).toBe(201);
  await page.goto(providers.url + "/organizations/acme/organization");
  await page.getByText("Replace secret for Company").click();
  found.push(...await check(page, "replace provider secret"));
  await context.clearCookies();
  await visit("/accept" + hash, "invitation without session");
  await visit("/login/acme", "organization login");
  await page.goto(`${server.url}/login`);
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill("wrong password");
  await page.getByLabel("Password").press("Enter");
  await expect(page.getByRole("alert")).toBeVisible();
  found.push(...await check(page, "/login"));
  const open = await Server.start(database, { env: { ENABLE_USER_REGISTRATION: "true" } });
  await page.goto(open.url + "/register");
  await expect(page.getByRole("heading", { name: "Register" })).toBeVisible();
  found.push(...await check(page, "/register"));
  const smtp = await Smtp.start();
  try {
    const mail = await Server.start(database, smtp.options({ FAILSAFE_URL: "http://localhost:8000", OIDC_ISSUER: "https://login.example.org", OIDC_CLIENT_ID: "failsafe", OIDC_CLIENT_SECRET: "fixture" }));
    await page.goto(mail.url + "/login?oidc=failed");
    await expect(page.getByRole("button", { name: "Log in with OpenID Connect" })).toBeVisible();
    found.push(...await check(page, "OpenID login"));
    await page.goto(mail.url + "/login");
    await page.getByRole("button", { name: "Forgot password?" }).click();
    found.push(...await check(page, "password recovery"));
    await page.request.post(mail.url + "/internal/login", { data: owner });
    await page.request.post(mail.url + "/internal/resend-confirmation", { data: {} });
    await expect.poll(() => smtp.mails.length).toBe(1);
    const token = new URL(smtp.mails[0]!.mail.text!.match(/https?:\/\/\S+/)![0]).hash.slice(1);
    expect((await page.request.post(mail.url + "/internal/confirm-email", { data: { token } })).status()).toBe(204);
    await page.goto(mail.url + "/profile");
    await expect(page.getByLabel("Email me by default")).toBeVisible();
    found.push(...await check(page, "alert email"));
    await page.getByLabel("Additional email").fill("extra@example.com");
    await page.getByRole("button", { name: "Add address" }).click();
    await expect(page.getByRole("button", { name: "Resend confirmation" })).toBeVisible();
    found.push(...await check(page, "additional addresses"));
  } finally { await smtp.stop(); }
  expect(found).toEqual([]);
});

test("organization creation and switching work in both looks", async ({ database, context, page }) => {
  const server = await Server.start(database, { env: { ENABLE_ORGANIZATION_CREATION: "true" } });
  await logIn(server, context);
  await database.sql("delete from members");
  await page.goto(server.url);
  await expect(page.getByRole("heading", { name: "No organization yet" })).toBeVisible();
  const found = await check(page, "no memberships");
  for (const name of ["Beta", "Gamma"]) {
    await page.getByLabel("New organization name").fill(name);
    await page.getByRole("button", { name: "Create organization" }).click();
    await page.getByRole("link", { name: "Organization", exact: true }).click();
  }
  await expect(page.getByLabel("Switch organization")).toHaveValue("gamma");
  found.push(...await check(page, "organization settings and switcher"));
  await page.getByLabel("Type Gamma to confirm").fill("Gamma");
  await page.getByRole("button", { name: "Delete organization" }).click();
  await expect(page.getByRole("button", { name: "Cancel deletion" })).toBeVisible();
  found.push(...await check(page, "pending organization"));
  expect(found).toEqual([]);
});
