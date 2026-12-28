import { join } from "node:path";
import { createProject, createToken, dsnFor, expect, listIssues, logIn, test } from "../harness.ts";
import { runSdk } from "../sdks.ts";
import { newId, post } from "../corpus.ts";

const url = "https://git.example.com/acme/shop";
const rule = { repository: "acme/shop", url, provider: "Gitea", branch: "stable/2", stack: "app/", source: "billing" };

test("project source links follow the Python event release", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  await runSdk("python", "rich", dsnFor(project, server));
  const [issue] = await listIssues(server, { cookie });
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto(`${server.url}/projects/shop/settings`);
  await page.getByRole("link", { name: "Source links" }).click();
  await page.getByLabel("Repository name").fill(rule.repository);
  await page.getByLabel("Repository URL").fill(url);
  const provider = page.getByLabel("Provider");
  const branch = page.getByLabel("Default branch");
  const top = (field: typeof provider) => field.evaluate(el => el.getBoundingClientRect().top);
  const weight = (field: typeof provider) => field.evaluate(el => getComputedStyle((el as HTMLInputElement).labels![0]).fontWeight);
  expect(await top(provider)).toBe(await top(branch));
  expect(await weight(provider)).toBe(await weight(branch));
  await provider.selectOption("Gitea");
  await page.getByLabel("Default branch").fill(rule.branch);
  await page.getByLabel("Stack root").fill(join(import.meta.dirname, "../sdks/python"));
  await page.getByLabel("Source root").fill(rule.source);
  await page.getByRole("button", { name: "Add mapping" }).click();
  await expect(page.getByRole("button", { name: /Remove mapping/ })).toBeVisible();
  if (process.env.EVIDENCE) await page.screenshot({ path: `${process.env.EVIDENCE}/t529-settings.png` });
  await page.goto(`${server.url}/issues/${issue!.id}`);
  const link = page.getByRole("link", { name: /app\.py:\d+/ }).first();
  await expect(link).toHaveAttribute("href", `${url}/src/branch/stable/2/billing/app.py#L22`);
  const token = await createToken(server, { cookie }, ["project:releases"]);
  const response = await fetch(`${server.url}/api/0/organizations/acme/releases/billing@2.0.1/`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ commits: [{ repository: "other", id: "bb22" }, { repository: rule.repository, id: "a812ab4" }] }),
  });
  expect(response.status).toBe(200);
  await page.reload();
  await expect(link).toHaveAttribute("href", `${url}/src/commit/a812ab4/billing/app.py#L22`);
  await link.scrollIntoViewIfNeeded();
  if (process.env.EVIDENCE) await page.screenshot({ path: `${process.env.EVIDENCE}/t529-frame.png` });
  await page.goto(`${server.url}/projects/shop/settings/source-links`);
  await page.getByRole("button", { name: /Remove mapping/ }).click();
  await expect(page.getByRole("button", { name: /Remove mapping/ })).toHaveCount(0);
  await page.goto(`${server.url}/issues/${issue!.id}`);
  await expect(page.getByText(/app\.py:22/).first()).toBeVisible();
  await expect(link).toHaveCount(0);
});

test("only matching application lines link and project permissions guard mappings", async ({ server, context }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const path = `${server.url}/api/0/projects/acme/shop/source-links/`;
  const reader = await createToken(server, { cookie }, ["project:read"]);
  const writer = await createToken(server, { cookie }, ["project:write"]);
  const add = (data: object, token = writer, endpoint = path) => fetch(endpoint, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(data),
  });
  expect((await add(rule, reader)).status).toBe(403);
  expect((await add(rule, writer, path.replace("/acme/", "/other/"))).status).toBe(404);
  for (const bad of ["file:///tmp", "javascript:alert(1)", "https://me:password@git.example/shop", "https://git.example/shop?q=1"]) {
    expect((await add({ ...rule, url: bad })).status).toBe(400);
  }
  expect((await add({ ...rule, source: "../private" })).status).toBe(400);
  expect((await add({ ...rule, stack: "app/cart", provider: "GitLab" })).status).toBe(201);
  expect((await add(rule)).status).toBe(201);
  const frames = [{ filename: "lib/a.ts", in_app: true, lineno: 4 }, { filename: "app/a.ts", in_app: false, lineno: 7 },
    { filename: "app/b.ts", in_app: true }, { filename: "webpack:///app/cart/a b.ts", in_app: true, lineno: 9 }];
  const event = { event_id: newId(), exception: { values: [{ type: "Error", stacktrace: { frames } }] } };
  expect((await post(dsnFor(project, server), `{}\n{"type":"event"}\n${JSON.stringify(event)}\n`)).status).toBe(200);
  const [issue] = await listIssues(server, { cookie });
  const detail = await (await fetch(`${server.url}/internal/issues/${issue!.id}/events/latest`, { headers: { cookie } })).json();
  expect(detail.exceptions[0].frames.map((f: { source_url?: string }) => f.source_url)).toEqual([
    `${url}/-/blob/stable/2/billing/a%20b.ts#L9`, undefined, undefined, undefined,
  ]);
});

test("source links survive a role change and disappear with their project", async ({ server, database, page, context }) => {
  const cookie = await logIn(server, context);
  await createProject(server, { cookie });
  const path = `${server.url}/internal/projects/shop`;
  const headers = { cookie };
  const create = () => fetch(`${path}/source-links`, { method: "POST", headers, body: JSON.stringify(rule) });
  const saved = await create();
  expect(saved.status).toBe(201);
  const { id } = await saved.json();
  await database.sql("update members set role = 'member'");
  expect((await create()).status).toBe(403);
  expect((await fetch(`${path}/source-links/${id}`, { method: "DELETE", headers })).status).toBe(403);
  await page.setViewportSize({ width: 360, height: 760 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${server.url}/projects/shop/settings`);
  await page.getByRole("link", { name: "Source links" }).press("Enter");
  await expect(page.getByText(url, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /mapping/ })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await database.sql("update members set role = 'owner'");
  expect((await fetch(path, { method: "DELETE", headers, body: JSON.stringify({ name: "Shop" }) })).status).toBe(204);
  await expect.poll(() => database.sql("select count(*) from source_links"), { timeout: 30_000 }).toBe("0");
});

test("source links use the selected event's repository head across releases", async ({ server, context }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const headers = { cookie };
  const mapping = await fetch(`${server.url}/internal/projects/shop/source-links`, {
    method: "POST", headers, body: JSON.stringify({ ...rule, provider: "Bitbucket", url: "https://bitbucket.org/acme/shop" }),
  });
  expect(mapping.status).toBe(201);
  const token = await createToken(server, { cookie }, ["project:releases"]);
  const events = ["v1", "v2"].map(release => ({ event_id: newId(), release, fingerprint: ["cart"],
    exception: { values: [{ type: "CartError", stacktrace: { frames: [{ filename: "app:///app/pay.ts", lineno: 3, in_app: true }] } }] } }));
  for (const event of events) {
    expect((await post(dsnFor(project, server), JSON.stringify(event), { endpoint: "store" })).status).toBe(200);
    const [issue] = await listIssues(server, { cookie });
    const before = await (await fetch(`${server.url}/internal/issues/${issue.id}/events/${event.event_id}`, { headers })).json();
    expect(before.exceptions[0].frames[0].source_url).toBe("https://bitbucket.org/acme/shop/src/HEAD/billing/pay.ts?at=stable%2F2#lines-3");
    const result = await fetch(`${server.url}/api/0/organizations/acme/releases/${event.release}/`, {
      method: "PUT", headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ refs: [{ repository: rule.repository, commit: `deploy/${event.release}` }] }),
    });
    expect(result.status).toBe(200);
  }
  const issues = await listIssues(server, { cookie });
  expect(issues).toHaveLength(1);
  for (const event of events) {
    const detail = await (await fetch(`${server.url}/internal/issues/${issues[0].id}/events/${event.event_id}`, { headers })).json();
    expect(detail.exceptions[0].frames[0].source_url).toBe(`https://bitbucket.org/acme/shop/src/deploy%2F${event.release}/billing/pay.ts#lines-3`);
  }
});
