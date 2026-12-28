import { envelope, newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, logIn, Server, test } from "../harness.ts";
import { runSdk, serveBrowserApp } from "../sdks.ts";

test("DSN windows and monthly shares survive concurrent delivery and process death", async ({ server, database, page, context }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const other = await Server.start(database);
  const dsn = dsnFor(project, server);
  const key = `${server.url}/internal/projects/${project.slug}/keys/${new URL(dsn).username}`;
  const set = (count: number | null, window = 86400) => page.request.put(key, { data: { rateLimit: count === null ? null : { count, window } } });
  expect((await set(3, 0)).status()).toBe(400);
  expect(await (await set(5)).json()).toMatchObject({ rateLimit: { count: 5, window: 86400 } });
  const first = envelope(newId());
  const send = () => post(dsn, envelope(newId()));
  expect((await post(dsn, first)).status).toBe(200);
  const results = await Promise.all(Array.from({ length: 24 }, (_, i) => post(i % 2 ? dsn : dsnFor(project, other), envelope(newId()))));
  expect(results.filter(r => r.status === 200)).toHaveLength(4);
  expect(results.filter(r => r.status === 429)).toHaveLength(20);
  await server.kill();
  await server.restart();
  expect((await post(dsn, first)).status).toBe(200);
  await set(2);
  const denied = await send();
  expect(denied.status).toBe(429);
  expect(+denied.headers.get("retry-after")!).toBeGreaterThan(0);
  expect(denied.headers.get("x-sentry-rate-limits")).toBe(`${denied.headers.get("retry-after")}:error:key:key_quota`);
  await page.goto(`${server.url}/usage`);
  await expect(page.getByText(/21 refused/)).toBeVisible();
  await set(1, 1);
  await expect.poll(async () => (await send()).status).toBe(200);
  await set(null);
  expect((await send()).status).toBe(200);
  await page.reload();
  await page.getByLabel("Monthly events").fill("16");
  await page.getByLabel("Project share").fill("50");
  await page.getByRole("button", { name: "Save quotas" }).click();
  await expect(page.getByText("Quotas saved")).toBeVisible();
  expect((await send()).status).toBe(200);
  expect((await send()).headers.get("x-sentry-rate-limits")).toContain(":error:project:");
  await page.getByLabel("Monthly events").fill("0");
  await page.getByRole("button", { name: "Save quotas" }).click();
  await expect.poll(async () => (await send()).headers.get("x-sentry-rate-limits")).toContain(":error:organization:");
});

test("SDKs stop sending errors after a 429", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const dsn = dsnFor(project, server);
  await page.goto(`${server.url}/usage`);
  await page.getByLabel("Event count").fill("0");
  await page.getByLabel("Window in seconds").fill("86400");
  await page.getByRole("button", { name: "Save DSN limit" }).click();
  await expect(page.getByText("DSN limit saved")).toBeVisible();
  const refused = async () => (await (await page.request.get(`${server.url}/internal/limits`)).json()).projects[0].keys[0].refused;
  for (const sdk of ["node", "python"] as const) {
    expect((await runSdk(sdk, "limits", dsn)).code).toBe(0);
    expect(await refused()).toBe(sdk === "node" ? 1 : 2);
  }
  await using app = await serveBrowserApp();
  await app.open(page, "limits", dsn);
  await expect(page.locator("body")).toContainText("Finished");
  expect(await refused()).toBe(3);
});
