import { newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, listIssues, logIn, Server, test } from "../harness.ts";

test("first-release changes explain the stack and a fixing revision applies once across replicas", async ({ server, database, page, context }) => {
  const cookie = await logIn(server, context);
  const shop = await createProject(server, { cookie });
  const other = await createProject(server, { cookie }, "", "Other");
  const token = await createToken(server, { cookie }, ["event:read", "project:releases", "project:admin"]);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const send = async (release: string, project = shop) => {
    const data = { event_id: newId(), release, exception: { values: [{ type: "PaymentError", value: "Card authorization failed",
      stacktrace: { frames: [{ filename: "lib/helper.js", in_app: false }, { filename: "C:\\build\\src\\checkout\\pay.js", function: "authorize", in_app: true }] } }] } };
    expect((await post(dsnFor(project, server), `{}\n{"type":"event"}\n${JSON.stringify(data)}\n`)).status).toBe(200);
  };
  await send("shop@1.0");
  const [issue] = await listIssues(server, { cookie });
  await send("other@1.0", other);
  const upload = async (version: string, commits: object[], host = server) => {
    const response = await fetch(`${host.url}/api/0/organizations/acme/releases/${version}/`, {
      method: "PUT", headers, body: JSON.stringify({ commits }),
    });
    expect(response.status).toBe(200);
  };
  const history = ["lib/helper.js", "old/checkout/pay.js", "other/pay.js", "src/checkout/PAY.js"].map((path, n) => ({
    id: `a8022ff${n}`, message: ["Update library", "Move checkout", "Refactor payments", "Validate card before authorization"][n],
    author_name: "Alex Rivera", author_email: "owner@example.com", patch_set: [{ type: "M", path }],
  }));
  await upload("shop@1.0", history);
  for (const prefix of ["", "organizations/acme/"]) {
    const response = await fetch(`${server.url}/api/0/${prefix}issues/${issue!.id}/commits/`, { headers });
    expect(await response.json()).toMatchObject(history.map(({ id, message }) => ({ id, message, authorName: "Alex Rivera" })));
  }
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto(`${server.url}/issues/${issue!.id}`);
  const suspects = page.getByRole("region", { name: "Suspect commits" });
  await expect(suspects.getByRole("listitem")).toHaveCount(1);
  await expect(suspects).toContainText("Validate card before authorization");
  await expect(page.getByRole("option", { name: "owner@example.com (suspect commit)" })).toHaveCount(1);
  await page.getByText(/First release ·/).press("Enter");
  await expect(page.getByRole("region", { name: "Commits", exact: true })).toContainText("Update library");
  const renamed = await fetch(`${server.url}/api/0/projects/acme/shop/`, { method: "PUT", headers, body: JSON.stringify({ slug: "cart" }) });
  expect(renamed.ok).toBeTruthy();
  const release = `${server.url}/api/0/organizations/acme/releases/`;
  expect((await fetch(release, { method: "POST", headers, body: JSON.stringify({ version: "shop@2.0", projects: ["cart"] }) })).ok).toBeTruthy();
  const fix = [{ id: "b6bcfd21", author_name: "Sam <img>", message: "Retry authorization. fIXes: SHOP-1, OTHER-1" }];
  const peer = await Server.start(database);
  try {
    await Promise.all([server, peer].map(host => upload("shop@2.0", fix, host)));
  } finally {
    await peer.kill();
  }
  expect((await listIssues(server, { cookie })).map(i => i.shortId)).toEqual(["OTHER-1"]);
  await send("shop@1.0");
  await page.reload();
  await expect(page.getByText("Resolved in shop@2.0", { exact: true })).toBeVisible();
  const fixes = page.getByRole("region", { name: "Fixing commits" });
  await expect(fixes.getByRole("listitem")).toHaveCount(1);
  await expect(fixes).toContainText("Sam <img>");
  await expect(fixes.locator("img")).toHaveCount(0);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  await page.getByRole("button", { name: "Reopen" }).press("Enter");
  await expect(page.getByRole("button", { name: "Resolve", exact: true })).toBeVisible();
  await upload("shop@2.0", fix);
  await page.reload();
  await expect(page.getByRole("button", { name: "Resolve", exact: true })).toBeVisible();
  await upload("shop@2.0", [{ id: "cc877b02", message: "Closed CART-1" }]);
  await send("shop@2.0");
  await page.reload();
  await expect(page.getByText(/^Regression/)).toBeVisible();
});

test("a merged number follows its survivor and cannot resolve a foreign issue", async ({ server, context, database, page }) => {
  const cookie = await logIn(server, context);
  const shop = await createProject(server, { cookie });
  const other = await createProject(server, { cookie }, "", "Secret");
  for (const [project, message] of [[shop, "Cart empty"], [shop, "Card declined"], [other, "Private fault"]] as const) {
    const body = { event_id: newId(), message, fingerprint: [message], release: "shop@1" };
    expect((await post(dsnFor(project, server), JSON.stringify(body), { endpoint: "store" })).status).toBe(200);
  }
  // No API creates a second organization. Leave the stale release membership
  // in place to test the organization check independently of that membership.
  await database.sql(`insert into organizations(name,slug) values ('Private','private');
    update projects set organization_id=(select id from organizations where slug='private') where slug='secret'`);
  const token = await createToken(server, { cookie }, ["event:read", "event:write", "project:releases"]);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const [child, parent] = await listIssues(server, { cookie });
  const base = `${server.url}/api/0/organizations/acme/`;
  expect(await (await fetch(`${base}issues/?id=${parent!.id}&id=${child!.id}`, { method: "PUT", headers, body: '{"merge":true}' })).json()).toMatchObject({ merge: parent!.id });
  await expect.poll(() => database.sql("select count(*) from issue_moves")).toBe("0");
  const upload = () => fetch(`${server.url}/api/0/organizations/acme/releases/shop@1/commits/`, {
    method: "POST", headers, body: JSON.stringify([{ id: "a890222", message: `Resolves ${child!.shortId}, SECRET-1` }]),
  });
  expect((await upload()).status).toBe(200);
  await page.goto(`${server.url}/issues/${parent!.id}`);
  await expect(page.getByText("Resolved in shop@1", { exact: true })).toBeVisible();
  expect(await database.sql("select status from issues where project_id=(select id from projects where slug='secret')")).toBe("unresolved");
  const foreign = await database.sql("select id from issues where project_id=(select id from projects where slug='secret')");
  expect((await fetch(`${base}issues/${foreign}/commits/`, { headers })).status).toBe(404);
  const limited = await createToken(server, { cookie }, ["project:releases"]);
  expect((await fetch(`${base}issues/${parent!.id}/commits/`, { headers: { authorization: `Bearer ${limited}` } })).status).toBe(403);
  await page.getByRole("button", { name: "Reopen" }).click();
  await expect(page.getByRole("button", { name: "Resolve", exact: true })).toBeVisible();
  await server.kill();
  await server.restart();
  expect((await upload()).status).toBe(200);
  expect((await listIssues(server, { cookie })).map(i => i.id)).toEqual([parent!.id]);
});

test("a new revision sets the release boundary for both open and previously resolved issues", async ({ server, context }) => {
  const cookie = await logIn(server, context);
  const shop = await createProject(server, { cookie });
  const dsn = dsnFor(shop, server);
  for (let n = 1; n <= 51; n++) {
    const data = { event_id: newId(), message: `Payment ${n}`, fingerprint: [`payment-${n}`], release: "shop@1" };
    expect((await post(dsn, JSON.stringify(data), { endpoint: "store" })).status).toBe(200);
  }
  const issues = await listIssues(server, { cookie });
  const first = issues.find(i => i.shortId === "SHOP-1")!;
  const last = issues.find(i => i.shortId === "SHOP-1K")!;
  const token = await createToken(server, { cookie }, ["event:read", "event:write", "project:releases"]);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const api = `${server.url}/api/0/`;
  const read = (id: number) => fetch(`${api}issues/${id}/`, { headers }).then(response => response.json());
  expect((await fetch(`${api}issues/${first.id}/`, { method: "PUT", headers, body: JSON.stringify({ status: "resolved", statusDetails: { inRelease: "shop@1" } }) })).ok).toBe(true);
  const ship = (version: string) => fetch(`${api}organizations/acme/releases/`, {
    method: "POST", headers, body: JSON.stringify({ version, projects: ["shop"], commits: [{ id: "6177aef", message: "Fixes SHOP-1K, SHOP-1. See SHOP-2" }] }),
  });
  expect((await ship("shop@2")).status).toBe(201);
  expect((await ship("shop@3")).status).toBe(201);
  for (const issue of [first, last]) {
    expect(await read(issue.id)).toMatchObject({ status: "resolved", statusDetails: { inRelease: "shop@2" } });
  }
  expect(await read(issues.find(i => i.shortId === "SHOP-2")!.id)).toMatchObject({ status: "unresolved" });
});
