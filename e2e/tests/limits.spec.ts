import { envelope, newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, logIn, Server, test } from "../harness.ts";
import { runSdk, serveBrowserApp } from "../sdks.ts";

test("DSN windows and monthly shares survive concurrent delivery and process death", async ({ server, database, page, context }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const other = await Server.start(database);
  let dsn = dsnFor(project, server);
  const key = () => `${server.url}/internal/projects/${project.slug}/keys/${new URL(dsn).username}`;
  const set = (count: number | null, window = 86400) => page.request.put(key(), { data: { rateLimit: count === null ? null : { count, window } } });
  expect((await set(3, -1)).status()).toBe(400);
  expect(await (await set(3, 0)).json()).toMatchObject({ rateLimit: null });
  expect(await (await set(5)).json()).toMatchObject({ rateLimit: { count: 5, window: 86400 } });
  const first = envelope(newId());
  const send = () => post(dsn, envelope(newId()));
  expect((await post(dsn, first)).status).toBe(200);
  const results = await Promise.all(Array.from({ length: 24 }, (_, i) => post(i % 2 ? dsn : dsnFor(project, other), envelope(newId()))));
  expect(results.filter(r => r.status === 200)).toHaveLength(4);
  expect(results.filter(r => r.status === 429)).toHaveLength(20);
  await server.kill();
  await server.restart();
  dsn = dsnFor(project, server);
  expect((await post(dsn, first)).status).toBe(200);
  await set(2);
  const denied = await send();
  expect(denied.status).toBe(429);
  expect(+denied.headers.get("retry-after")!).toBeGreaterThan(0);
  expect(denied.headers.get("x-sentry-rate-limits")).toBe(`${denied.headers.get("retry-after")}:default;error;security:key:key_quota`);
  await page.goto(`${server.url}/usage`);
  const active = page.getByRole("row", { name: /Default DSN.*Limit active/ });
  await expect(active.getByRole("cell", { name: "21", exact: true })).toBeVisible();
  await expect(active.locator("time")).toHaveCount(1);
  await set(1, 1);
  expect((await send()).status).toBe(200);
  await expect.poll(async () => (await send()).status).toBe(429);
  await expect.poll(async () => (await send()).status).toBe(200);
  await set(0);
  expect((await send()).status).toBe(200);
  await set(null);
  expect((await send()).status).toBe(200);
  const reserved = await createProject(server, { cookie }, "", "Warehouse");
  await page.reload();
  const accepted = (await (await page.request.get(`${server.url}/internal/usage`)).json())[0].accepted;
  const allocation = accepted + 1;
  await page.getByLabel("Monthly events").fill(String(2 * allocation));
  await page.getByLabel(/Project share.*Warehouse/).fill("50");
  await page.getByRole("button", { name: "Save quotas" }).click();
  await expect(page.getByText("Quotas saved")).toBeVisible();
  expect((await send()).status).toBe(200);
  expect((await send()).headers.get("x-sentry-rate-limits")).toContain(":default;error;security:project:");
  const available = await Promise.all(Array.from({ length: 20 }, (_, i) => post(dsnFor(reserved, i % 2 ? server : other), envelope(newId()))));
  expect(available.filter(r => r.status === 200)).toHaveLength(allocation);
  expect(available.filter(r => r.status === 429)).toHaveLength(20 - allocation);
  await page.getByLabel("Monthly events").fill("0");
  await page.getByRole("button", { name: "Save quotas" }).click();
  await expect.poll(async () => (await send()).headers.get("x-sentry-rate-limits")).toContain(":default;error;security:organization:");
});

test("SDKs stop sending errors after a 429", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const dsn = dsnFor(project, server);
  await page.goto(`${server.url}/usage`);
  await page.getByLabel("Event count").fill("1");
  await page.getByLabel("Window in seconds").fill("86400");
  await page.getByRole("button", { name: "Save DSN limit" }).click();
  await expect(page.getByText("DSN limit saved")).toBeVisible();
  expect((await post(dsn, envelope(newId()))).status).toBe(200);
  const refused = async () => (await (await page.request.get(`${server.url}/internal/limits`)).json()).projects[0].keys[0].refused;
  for (const sdk of ["node", "python"] as const) {
    expect((await runSdk(sdk, "limits", dsn)).code).toBe(0);
    expect(await refused()).toBe(sdk === "node" ? 1 : 2);
  }
  await using app = await serveBrowserApp();
  await app.open(page, "limits", dsn);
  await expect(page.locator("body")).toContainText("Finished");
  expect(await refused()).toBe(3);
  // Usage flushes refused requests separately from the exact quota counts.
  await expect.poll(async () => (await (await page.request.get(`${server.url}/internal/usage`)).json())[0].refused).toBe(3);
  await page.goto(`${server.url}/usage`);
  await expect(page.locator('.usage-table [data-label="Refused"]')).toHaveText("3");
});

test("monthly capacity resets at the UTC boundary and only admins can change it", async ({ server, database, page, context }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const dsn = dsnFor(project, server);
  const limits = `${server.url}/internal/limits`;
  const put = (monthly: number | null) => page.request.put(limits, { data: { monthly } });
  const send = () => post(dsn, envelope(newId()));
  expect((await put(1)).status()).toBe(204);
  expect((await send()).status).toBe(200);
  const denied = await send();
  expect(denied.status).toBe(429);
  const now = new Date();
  const reset = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  expect(Math.abs(reset - Date.now() - Number(denied.headers.get("retry-after")) * 1000)).toBeLessThan(2000);
  // Age the period marker, keeping the stored counts from the previous period.
  await database.sql("update quota_usage set period=period-interval '1 month'");
  expect((await send()).status).toBe(200);
  expect(await (await page.request.get(limits)).json()).toMatchObject({ used: 1, refused: 0 });
  expect((await send()).status).toBe(429);
  expect((await put(null)).status()).toBe(204);
  expect((await send()).status).toBe(200);
  await database.sql("update members set role='member'");
  expect((await put(0)).status()).toBe(403);
  await page.goto(`${server.url}/usage`);
  await expect(page.getByLabel("Monthly events")).toBeDisabled();
  await expect(page.getByLabel("Event count")).toBeDisabled();
});

test("a key limits errors independently and leaves other envelope categories alone", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const url = `${server.url}/internal/projects/${project.slug}/keys`;
  const rateLimit = { count: 1, window: 300 };
  const key = await (await page.request.post(url, { data: { name: "Mobile", rateLimit } })).json();
  expect(key.rateLimit).toEqual(rateLimit);
  const dsn = dsnFor({ ...project, dsn: key.dsn.public }, server);
  expect((await post(dsnFor(project, server), envelope(newId()))).status).toBe(200);
  const items = '{"type":"session"}\n{}\n{"type":"attachment"}\nabc\n{"type":"client_report"}\n{}\n';
  expect((await post(dsn, `{}\n${items}`)).status).toBe(200);
  const feedback = `{"type":"feedback"}\n{"event_id":"${newId()}","contexts":{"feedback":{"message":"The checkout froze"}}}\n`;
  expect((await post(dsn, envelope(newId()))).status).toBe(200);
  const result = await post(dsn, envelope(newId()) + items + feedback);
  expect(result.status).toBe(429);
  expect(result.headers.get("access-control-expose-headers")).toMatch(/Retry-After.*X-Sentry-Rate-Limits/i);
  await page.goto(`${server.url}/feedback`);
  await expect(page.getByText("The checkout froze")).toBeVisible();
});

test("deleting a project releases its reservation but keeps the organization's spending", async ({ server, database, page, context }) => {
  const cookie = await logIn(server, context);
  const shop = await createProject(server, { cookie });
  const worker = await createProject(server, { cookie }, "", "Worker");
  const url = `${server.url}/internal/limits`;
  expect((await page.request.put(url, { data: { monthly: 2, shares: { shop: 100 } } })).status()).toBe(204);
  const send = () => post(dsnFor(worker, server), envelope(newId()));
  expect((await post(dsnFor(shop, server), envelope(newId()))).status).toBe(200);
  expect((await send()).status).toBe(429);
  expect((await page.request.delete(`${server.url}/internal/projects/shop`, { data: { name: shop.name } })).status()).toBe(204);
  expect(await (await page.request.get(url)).json()).toMatchObject({ used: 1 });
  await expect.poll(() => database.sql("select count(*) from projects where deleting_at is not null"), { timeout: 30000 }).toBe("0");
  expect((await send()).status).toBe(200);
  expect((await send()).headers.get("x-sentry-rate-limits")).toContain(":organization:");
  expect(await (await page.request.get(url)).json()).toMatchObject({ used: 2, projects: [{ slug: "worker", used: 1 }] });
});

test("the browser SDK resumes after Retry-After in the same session", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const dsn = dsnFor(project, server);
  const key = `${server.url}/internal/projects/${project.slug}/keys/${new URL(dsn).username}`;
  expect((await page.request.put(key, { data: { rateLimit: { count: 1, window: 3 } } })).status()).toBe(200);
  await using app = await serveBrowserApp();
  const statuses: number[] = [];
  let wait = 0;
  page.on("response", response => {
    if (!response.request().postData()?.includes('"type":"event"')) return;
    statuses.push(response.status());
    if (response.status() === 429) wait = Number(response.headers()["retry-after"]);
  });
  await app.open(page, "resume", dsn);
  const button = page.getByRole("button");
  let attempts = 0;
  async function capture() {
    await button.click();
    await expect(button).toHaveText(`Finished ${++attempts}`);
  }
  await capture();
  expect(statuses).toEqual([200]);
  // A fixed window can roll over between the first two clicks.
  await capture();
  if (statuses.at(-1) === 200) await capture();
  expect(statuses.at(-1)).toBe(429);
  expect(wait).toBeGreaterThan(0);
  const sent = statuses.length;
  await capture();
  expect(statuses).toHaveLength(sent);
  await new Promise(resolve => setTimeout(resolve, wait * 1000));
  await capture();
  expect(statuses.slice(sent)).toEqual([200]);
});
