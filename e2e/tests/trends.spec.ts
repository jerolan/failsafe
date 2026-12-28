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
  expect((await post(dsn, '{}\n{"type":"attachment"}\nabc\n')).status).toBe(200);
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
  await page.getByLabel("Trend period").selectOption("14d");
  await expect(page.locator("td[data-label]")).toHaveText(["1", "1", "1"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await server.kill();
  await server.restart();
  const usage = await fetch(`${server.url}/internal/usage`, { headers: { cookie } });
  expect(await usage.json()).toEqual([expect.objectContaining({ accepted: 1, discarded: 1, refused: 1 })]);
});
