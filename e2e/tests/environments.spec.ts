import { newId, post } from "../corpus.ts";
import { createProject, createToken, docker, dsnFor, expect, listIssues, logIn, Server, setUp, test, until } from "../harness.ts";

test("project visibility survives new events on another replica and preserves saved searches", async ({ server, database, context, page }) => {
  const second = await Server.start(database);
  const session = { cookie: await logIn(server, context) };
  const shop = await createProject(server, session);
  const billing = await createProject(server, session, "", "Billing");
  const send = async (environment: string, message: string, project = shop, replica = server) => {
    const event_id = newId();
    const body = `{"event_id":"${event_id}"}\n{"type":"event"}\n${JSON.stringify({ event_id, environment, message })}\n`;
    expect((await post(dsnFor(project, replica), body)).status).toBe(200);
  };
  await send("preview", "Cart expired");
  await send("production", "Payment declined");
  await send("staging", "Missing product");
  await send("preview", "Invoice overdue", billing);
  await send("", "Unknown deployment");
  const token = await createToken(server, session, ["project:write", "org:read"]);
  const reader = await createToken(server, session, ["project:read"]);
  const project = "projects/acme/shop/environments/", org = "organizations/acme/environments/";
  const request = (path: string, isHidden?: boolean, key = token) => fetch(`${second.url}/api/0/${path}`, {
    headers: { Authorization: `Bearer ${key}` }, method: isHidden === undefined ? "GET" : "PUT",
    body: isHidden === undefined ? undefined : JSON.stringify({ isHidden }),
  });
  const names = async (path: string) => (await (await request(path)).json()).map((e: { name: string }) => e.name);
  expect(await names(project)).toEqual(["preview", "production", "staging"]);
  expect((await request(project + "?visibility=bad")).status).toBe(400);
  expect((await request(project + "preview/", true, reader)).status).toBe(403);
  expect((await request(project + "missing/", true)).status).toBe(404);
  const settings = `${server.url}/projects/shop/settings/environments`;
  await page.goto(`${server.url}/projects/shop/settings`);
  await page.getByRole("link", { name: "Environments" }).click();
  await page.getByRole("button", { name: "Hide preview" }).click();
  await expect(page.getByRole("button", { name: "Show preview" })).toBeVisible();
  await send("preview", "Out of stock", shop, second);
  expect(await names(project)).toEqual(["production", "staging"]);
  expect(await names(project + "?visibility=hidden")).toEqual(["preview"]);
  expect(await names(org)).toEqual(["preview", "production", "staging"]);
  expect(await names(org + "?visibility=hidden")).toEqual(["preview"]);
  expect(await names(org + "?visibility=all")).toEqual(["preview", "production", "staging"]);
  await page.goto(`${server.url}/issues?project=shop`);
  const options = page.getByRole("combobox", { name: "Environment", exact: true }).locator("option");
  await expect(options).toHaveText(["All environments", "production", "staging"]);
  await page.goto(`${server.url}/issues?project=shop&environment=preview`);
  await expect(page.locator("table .title")).toHaveText(["Out of stock", "Cart expired"]);
  await page.goto(settings);
  await page.getByRole("button", { name: "Show preview" }).click();
  await expect(page.getByRole("button", { name: "Hide preview" })).toBeVisible();
  expect(await names(project + "?visibility=hidden")).toEqual([]);
  const special = "qa+#%";
  await send(special, "Render failed");
  expect(await (await request(project + encodeURIComponent(special) + "/", true)).json()).toMatchObject({ name: special, isHidden: true });
  expect(await listIssues(server, session, `environment=${encodeURIComponent(special)}`)).toHaveLength(1);
  await send("..", "Invalid path");
  await page.reload();
  await page.getByRole("button", { name: "Hide ..", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Show ..", exact: true })).toBeVisible();
  await database.sql("update members set role = 'member'");
  expect((await request(project + "preview/", true)).status).toBe(403);
  await docker("rm", "-f", second.container);
});

test("an upgrade discovers old tags, follows a renamed project and cleans up on deletion", async ({ database }) => {
  const old = await Server.start(database, { image: process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:b7d68d6669ee49457e1653649580e2bb30008689" });
  const session = await setUp(old);
  const shop = await createProject(old, session);
  const send = async (environment: string) => {
    const event_id = newId();
    const body = `{"event_id":"${event_id}"}\n{"type":"event"}\n${JSON.stringify({ event_id, environment, message: environment })}\n`;
    expect((await post(dsnFor(shop, old), body)).status).toBe(200);
  };
  await send("legacy");
  const next = await Server.start(database);
  const token = await createToken(next, session, ["project:admin"]);
  const api = (path: string, method = "GET", body?: unknown) => fetch(`${next.url}/api/0/projects/acme/${path}`, {
    method, headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  expect((await api("shop/environments/legacy/", "PUT", { isHidden: true })).status).toBe(200);
  await send("none");
  await send("legacy");
  expect((await api("shop/environments/none/", "PUT", { isHidden: true })).status).toBe(404);
  expect((await api("shop/", "PUT", { slug: "basket" })).status).toBe(200);
  expect(await (await api("basket/environments/?visibility=all")).json()).toMatchObject([
    { name: "legacy", isHidden: true }, { name: "none", isHidden: false },
  ]);
  expect((await api("basket/", "DELETE")).status).toBe(204);
  await until("environment cleanup", async () => await database.sql("select count(*) from project_environments") === "0");
});
