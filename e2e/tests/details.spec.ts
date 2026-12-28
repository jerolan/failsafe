import { newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, logIn, test } from "../harness.ts";

test("follow a short ID, inspect retained tags and copy event evidence", async ({ server, context, page }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  const send = (color?: string) => post(dsn, `{"event_id":"${newId()}"}\n{"type":"event"}\n${JSON.stringify({
    platform: "python", tags: color ? { color } : {}, fingerprint: ["shop"], hidden_field: "not visible",
    exception: { values: [{ type: "PaymentError", value: "failed", stacktrace: { frames: [{ filename: "pay.py", lineno: 8, function: "pay" }] } }] },
  })}\n`);
  await send("blue sky");
  await send();
  await page.goto(`${server.url}/issues/SHOP-1`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("PaymentError");
  await page.getByText("Raw stack trace", { exact: true }).click();
  await expect(page.locator("pre").filter({ hasText: "Traceback" })).toContainText('File "pay.py", line 8, in pay');
  await page.getByText("Event JSON", { exact: true }).click();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy event JSON" }).press("Enter");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('"event_id"');
  expect(await page.evaluate(() => navigator.clipboard.readText())).not.toContain("not visible");
  await page.getByRole("link", { name: "All tags" }).click();
  await expect(page.getByText("blue sky").locator("..")).toContainText("50%");
  await page.getByRole("link", { name: "All events" }).click();
  await page.getByRole("searchbox").fill('color:"blue sky"');
  await page.getByRole("searchbox").press("Enter");
  await expect(page.locator(".issue-history ol a")).toHaveCount(1);
  const headers = { authorization: `Bearer ${await createToken(server, session, ["event:read"])}` };
  const root = `${server.url}/api/0/organizations/acme`;
  const hit = await (await fetch(`${root}/shortids/SHOP-1/`, { headers })).json();
  expect(hit.group.shortId).toBe("SHOP-1");
  const path = `${root}/issues/${hit.groupId}`;
  expect(await (await fetch(`${path}/tags/?key=color`, { headers })).json()).toMatchObject([{ key: "color", totalValues: 1, topValues: [{ value: "blue sky", count: 1 }] }]);
  expect((await fetch(`${path}/events/`)).status).toBe(401);
  expect((await fetch(`${path.replace("/acme/", "/elsewhere/")}/events/`, { headers })).status).toBe(404);
});

test("short IDs survive a rename and event cursors break ties across pages", async ({ server, context, page }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  const ids = Array.from({ length: 53 }, newId);
  await Promise.all(ids.map(async id => {
    const event = { event_id: id, message: "Problem", tags: { region: "west" } };
    expect((await post(dsn, JSON.stringify(event), { endpoint: "store" })).status).toBe(200);
  }));
  const headers = { authorization: `Bearer ${await createToken(server, session, ["project:admin", "event:read"])}` };
  const renamed = await fetch(`${server.url}/api/0/projects/acme/shop/`, { method: "PUT", headers, body: JSON.stringify({ slug: "my-cart" }) });
  expect(renamed.ok).toBe(true);
  await page.goto(`${server.url}/issues?query=SHOP-1`);
  await expect(page.getByText("MY-CART-1", { exact: true })).toBeVisible();
  await page.goto(`${server.url}/issues/shop-1/events?query=region:west`);
  const links = page.locator(".issue-history ol a");
  await expect(links).toHaveCount(50);
  const first = await links.allTextContents();
  await page.getByRole("link", { name: "Next" }).click();
  await expect(links).toHaveCount(3);
  expect([...first, ...await links.allTextContents()].sort()).toEqual(ids.sort());
  await page.getByRole("link", { name: "Previous" }).click();
  await expect(links).toHaveText(first);
});

test("legacy rows, concurrent issue numbers and merge redirects", async ({ database }) => {
  const { readFile, readdir } = await import("node:fs/promises");
  const dir = new URL("../../internal/database/migrations/", import.meta.url);
  const files = (await readdir(dir)).filter(f => f.endsWith(".sql")).sort();
  const migration = files.findIndex(f => f.endsWith("_issue_numbers.sql"));
  expect(migration).toBeGreaterThan(0);
  for (const file of files.slice(0, migration)) await database.sql(await readFile(new URL(file, dir), "utf8"));
  const insert = `insert into issues (project_id, fingerprint, title, culprit, level, first_seen, last_seen)
    select 1, gen_random_uuid(), 'Problem', '', 'error', now() - n * interval '1 minute', now() from generate_series(1,3) n`;
  await database.sql(`insert into organizations (name, slug) values ('Shop', 'shop');
    insert into projects (organization_id, name, slug) values (1, 'Cart', 'cart'); ${insert}`);
  await database.sql(await readFile(new URL(files[migration]!, dir), "utf8"));
  expect(await database.sql("select array_agg(number order by issue_id) from issue_numbers")).toBe("{3,2,1}");
  await Promise.all([database.sql(insert), database.sql(insert)]);
  expect(await database.sql("select array_agg(number order by number) from issue_numbers")).toBe("{1,2,3,4,5,6,7,8,9}");
  await database.sql(`select redirect_issue_number(1,2); delete from issues where id=1;
    select redirect_issue_number(2,3); delete from issues where id=2`);
  expect(await database.sql("select count(*) from issue_numbers where redirected_to=3")).toBe("2");
  await database.sql("delete from issues where id=3");
  expect(await database.sql("select count(*) from issue_numbers where number<=3")).toBe("0");
});

test("a real Python chain copies in traceback order on a phone", async ({ server, context, page }) => {
  const { runSdk } = await import("../sdks.ts");
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  await runSdk("python", "rich", dsn);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${server.url}/issues/SHOP-1`);
  await page.getByText("Raw stack trace", { exact: true }).press("Enter");
  await page.getByRole("button", { name: "Copy raw stack trace" }).press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/ZeroDivisionError: division by zero[\s\S]+RuntimeError: Cannot charge 20/);
  await page.getByRole("link", { name: "All tags" }).click();
  await expect(page.getByText("card", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("raw frames use the event platform and show the newest call first outside Python", async ({ server, context, page }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  for (const [platform, expected] of [
    ["javascript", "    at pay (shop.js:8:3)"],
    ["java", "    at checkout.pay(shop.js:8)"],
    ["other", '  File "shop.js", line 8, col 3, in pay'],
  ] as const) {
    const id = newId();
    const event = { event_id: id, platform, fingerprint: ["same"], exception: { values: [{ type: "Error", value: "failed",
      stacktrace: { frames: [{ filename: "caller", function: "start" }, { filename: "shop.js", module: "checkout", function: "pay", lineno: 8, colno: 3 }] },
    }] } };
    expect((await post(dsn, JSON.stringify(event), { endpoint: "store" })).status).toBe(200);
    await page.goto(`${server.url}/issues/SHOP-1/events/${id}`);
    await page.getByText("Raw stack trace", { exact: true }).click();
    const text = await page.locator("details").filter({ hasText: "Raw stack trace" }).locator("pre").textContent();
    expect(text).toContain(`Error: failed\n${expected}\n`);
    expect(text!.indexOf("start")).toBeGreaterThan(text!.indexOf("pay"));
  }
});

test("old payloads and indexed events contribute to one page and one denominator", async ({ server, database }) => {
  const { setUp } = await import("../harness.ts");
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const ids = Array.from({ length: 56 }, newId);
  for (const [index, id] of ids.entries()) {
    const event = { event_id: id, message: "Problem", tags: { region: index === 0 || index === 55 ? "west" : "east" } };
    expect((await post(dsn, JSON.stringify(event), { endpoint: "store" })).status).toBe(200);
  }
  // Simulate a rolling upgrade: all except the newest event lack the column.
  await database.sql(`update events set search_tags = null where event_id <> '${ids[55]}'`);
  const path = `${server.url}/internal/issues/SHOP-1`;
  const headers = { cookie: session.cookie };
  expect(await (await fetch(`${path}/tags`, { headers })).json()).toMatchObject({ events: 56,
    tags: [{ key: "region", totalValues: 56, topValues: [{ value: "east", count: 54 }, { value: "west", count: 2 }] }] });
  const page = await (await fetch(`${path}/events?query=region:west`, { headers })).json();
  expect(page.events.map((e: { id: string }) => e.id)).toEqual([ids[55], ids[0]]);
  expect(page.next).toBe("");
});

test("the public event keeps its own title and the types of the SDK", async ({ server, context }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  const id = newId();
  const event = {
    event_id: id, platform: "node", message: "Payment 1 failed", fingerprint: ["pay"], transaction: "POST /pay", release: "shop@1", dist: "42", environment: "prod",
    extra: { count: 3, big: 0, ok: true, nested: { a: [1, null] }, text: "3" }, contexts: { runtime: { name: "node", version: "24", threads: 4 } },
    user: { id: 7, plan: { paid: true } },
    request: { method: "POST", url: "https://shop.example/pay", query_string: "a=1&a=2", headers: { "Content-Type": "application/json" }, cookies: "s=1", data: { items: [1, 2] } },
    breadcrumbs: [{ message: "Click", data: { x: 10 } }],
    sdk: { name: "sentry.javascript.node", version: "10.0.0", integrations: ["Http"], packages: [{ name: "npm:@sentry/node", version: "10.0.0" }], client_ip: "10.0.0.1" },
  };
  // JSON.parse would round this number, so the test compares text.
  const body = JSON.stringify(event).replace('"big":0', '"big":12345678901234567890');
  const envelope = (json: string) => post(dsn, `{"event_id":"${id}"}\n{"type":"event"}\n${json}\n`);
  expect((await envelope(body)).status).toBe(200);
  // A later event gives the issue another title.
  expect((await post(dsn, JSON.stringify({ event_id: newId(), message: "Payment 2 failed", fingerprint: ["pay"] }), { endpoint: "store" })).status).toBe(200);
  const headers = { authorization: `Bearer ${await createToken(server, session, ["event:read"])}` };
  const root = `${server.url}/api/0/organizations/acme`;
  const issue = (await (await fetch(`${root}/shortids/SHOP-1/`, { headers })).json()).groupId;
  await expect.poll(async () => (await (await fetch(`${root}/issues/${issue}/`, { headers })).json()).title).toBe("Payment 2 failed");

  const text = await (await fetch(`${root}/issues/${issue}/events/${id}/json/`, { headers })).text();
  expect(text).toContain('"big":12345678901234567890');
  expect(text).not.toContain("client_ip");
  const json = JSON.parse(text);
  const { client_ip: _, ...sdk } = event.sdk;
  const request = { method: "POST", url: event.request.url, headers: [["Content-Type", "application/json"]], cookies: [["s", "1"]], data: event.request.data };
  expect(json).toMatchObject({
    title: "Payment 1 failed", culprit: "POST /pay", transaction: "POST /pay", release: "shop@1", dist: "42", environment: "prod",
    extra: { count: 3, ok: true, nested: { a: [1, null] }, text: "3" }, contexts: event.contexts, user: event.user, sdk,
    request: { ...request, query_string: [["a", "1"], ["a", "2"]], inferred_content_type: "application/json" },
    breadcrumbs: { values: [{ message: "Click", data: { x: 10 } }] },
  });
  const entry = await (await fetch(`${root}/issues/${issue}/events/${id}/`, { headers })).json();
  expect(entry).toMatchObject({ title: "Payment 1 failed", culprit: "POST /pay", dist: "42", context: { count: 3 }, contexts: event.contexts, sdk });
  expect(entry.entries.find(({ type }: { type: string }) => type === "request").data).toMatchObject({ ...request, query: [["a", "1"], ["a", "2"]], inferredContentType: "application/json" });
});
