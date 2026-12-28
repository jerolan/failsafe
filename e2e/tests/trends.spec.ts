import { serveBrowserApp } from "../sdks.ts";
import { envelope, newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, logIn, Server, test } from "../harness.ts";

test("trends and usage survive duplicate delivery and restart", async ({ server, context, page, database }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const other = await Server.start(database);
  const dsn = dsnFor(project, server);
  const event = envelope(newId(), "Delayed shipment");
  const responses = await Promise.all([post(dsn, event), post(dsnFor(project, other), event)]);
  expect(responses.map(r => r.status)).toEqual([200, 200]);
  expect((await post(dsn, report(["error", 1]))).status).toBe(200);
  expect((await post(dsn, 'bad')).status).toBe(400);
  expect((await post(dsn.replace(new URL(dsn).username, newId()), 'bad')).status).toBe(403);
  await page.setViewportSize({ width: 360, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${server.url}/issues`);
  await expect(page.getByRole("img", { name: /1 event in 24 hours/ })).toBeVisible();
  await page.getByLabel("Trend period").selectOption("14d");
  await expect(page.getByRole("img", { name: /1 event in 14 days/ })).toBeVisible();
  await page.getByRole("link", { name: "Delayed shipment" }).click();
  await expect(page.getByRole("img", { name: /1 event in 24 hours/ })).toBeVisible();
  const draft = page.locator(".comments textarea");
  await draft.fill("Investigating the carrier timeout");
  await page.getByLabel("Trend period").selectOption("14d");
  await expect(page.getByRole("img", { name: /1 event in 14 days/ })).toBeVisible();
  await expect(draft).toHaveValue("Investigating the carrier timeout");
  await page.getByRole("link", { name: "Usage" }).click();
  await expect.poll(async () => (await page.request.get(`${server.url}/internal/usage`)).json()).toEqual([
    expect.objectContaining({ accepted: 1, discarded: 1, refused: 1 }),
  ]);
  await page.getByRole("combobox", { name: "Period", exact: true }).selectOption("14d");
  await expect(page.locator("td[data-label]")).toHaveText(["1", "1", "1", "0"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await server.kill();
  await server.restart();
  const usage = await fetch(`${server.url}/internal/usage`, { headers: { cookie } });
  expect(await usage.json()).toEqual([expect.objectContaining({ accepted: 1, discarded: 1, refused: 1 })]);
});

function report(...entries: [string, number][]) {
  const discarded_events = entries.map(([category, quantity]) => ({ reason: "before_send", category, quantity }));
  return `{}\n{"type":"client_report"}\n${JSON.stringify({ timestamp: Date.now() / 1000, discarded_events })}\n`;
}

test("browser telemetry and session updates do not count as discarded errors", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  await using app = await serveBrowserApp();
  await app.open(page, "telemetry", dsn);
  const usage = async () => (await (await fetch(`${server.url}/internal/usage`, { headers: { cookie } })).json())[0];
  await expect.poll(async () => (await usage()).accepted).toBe(1);
  const sessions = { attrs: { release: "shop@1" }, aggregates: [{ started: new Date().toISOString(), exited: 12 }] };
  await post(dsn, `{}\n{"type":"sessions"}\n${JSON.stringify(sessions)}\n`);
  await post(dsn, report(["session", 5], ["transaction", 8]));
  await post(dsn, report(["error", -10], ["error", 1e12]));
  expect((await post(dsn, "bad")).status).toBe(400);
  await expect.poll(async () => (await usage()).refused).toBe(1);
  expect(await usage()).toMatchObject({ accepted: 1, discarded: 0 });
  await post(dsn, report(["error", 7], ["default", 3], ["security", 1], ["attachment", 41]));
  await expect.poll(async () => (await usage()).discarded).toBe(11);
});
