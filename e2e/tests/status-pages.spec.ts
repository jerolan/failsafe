import { AxeBuilder } from "@axe-core/playwright";
import { createToken, expect, logIn, Server, setUp, test, until } from "../harness.ts";

const org = "/api/0/organizations/acme/";
const address = "/status-pages/acme/shop-health/";

test("status page selection and revocation reach both replicas", async ({ database }) => {
  const server = await Server.start(database);
  const other = await Server.start(database);
  const session = await setUp(server);
  const token = await createToken(server, session, ["org:read", "project:write"]);
  const call = (path: string, method = "GET", data?: unknown) => fetch(server.url + org + path, {
    method, headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(data),
  });
  // GlitchTip 7.0.0 returned this private shape and anonymous 404. We add PUT
  // and no-store in place of its 60-second shared public cache. Sentry de444ff
  // has public issue sharing but no corresponding uptime page endpoint.
  const input = { name: "Shop health" };
  const created = await call("status-pages/", "POST", input);
  expect(created.status).toBe(201);
  const empty = { ...input, isPublic: false, slug: "shop-health", monitors: [] };
  expect(await created.json()).toEqual(empty);
  expect(await (await call("status-pages/")).json()).toEqual([empty]);
  expect((await call("status-pages/", "POST", { name: "Shop-health" })).status).toBe(409);
  const view = async (status: number, name = "") => {
    for (const replica of [server, other]) {
      const res = await fetch(replica.url + address, { headers: { "If-None-Match": "*" } });
      expect(res.status).toBe(status);
      expect(res.headers.get("cache-control")).toContain("no-store");
      const html = await res.text();
      expect(html).not.toMatch(/secret|private|payload|excluded|acme|monitorID|project|environment|<script|<img|href=|src=/i);
      if (status === 404) expect(html).not.toContain(input.name);
      else expect(html).toContain(input.name);
      if (name) expect(html).toContain(name);
      else expect(html).not.toContain("Checkout");
    }
  };
  await view(404);
  const preview = () => fetch(other.url + address, { headers: { cookie: session.cookie } });
  expect(await (await preview()).text()).toContain("No services");
  const monitor = async (name: string) => (await call("monitors/", "POST", { name, url: "https://private.invalid/secret", expectedBody: "payload", interval: 1, confirmationThreshold: 10 })).json();
  const { id } = await monitor("Checkout <img>");
  await monitor("Excluded");
  const change = (monitors: number[], isPublic: boolean) => call("status-pages/shop-health/", "PUT", { monitors, isPublic });
  expect((await change([id], false)).status).toBe(200);
  expect(await (await preview()).text()).toContain(">Unknown</span>");
  await view(404);
  expect((await change([id], true)).status).toBe(200);
  await view(200, "Checkout &lt;img&gt;");
  expect((await change([id + 1000], true)).status).toBe(400);
  await view(200, "Checkout");
  expect((await change([], true)).status).toBe(200);
  await view(200);
  expect((await change([id], true)).status).toBe(200);
  await until("confirmed state", async () => (await (await fetch(other.url + address)).text()).includes(">Down</span>"));
  await view(200, "Since");
  expect((await call(`monitors/${id}/`, "DELETE")).status).toBe(204);
  await view(200);
  expect((await change([], false)).status).toBe(200);
  await view(404);
});

test("manage status pages by keyboard on mobile", async ({ server, page }) => {
  const cookie = await logIn(server, page.context());
  const saved = await fetch(server.url + "/internal/monitors", { method: "POST", headers: { cookie }, body: JSON.stringify({ name: "Payments", url: "https://shop.example.invalid/" }) });
  expect(saved.status).toBe(201);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(server.url + "/organizations/acme/uptime");
  await page.getByRole("link", { name: "Status pages" }).press("Enter");
  await page.getByLabel("Page name").fill("Shop health");
  const press = (name: string) => page.getByRole("button", { name, exact: true }).press("Enter");
  await press("Create private page");
  await page.getByRole("checkbox", { name: /Payments/ }).press("Space");
  await press("Save selection");
  await expect(page.getByText("Selection saved")).toBeVisible();
  const check = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await page.screenshot({ path: `../.tmp/${name}.png`, fullPage: true });
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  };
  await check("manage");
  await page.getByRole("link", { name: "Preview" }).press("Enter");
  await expect(page.getByText("Payments")).toBeVisible();
  await check("preview");
  await page.goBack();
  await press("Publish");
  await expect(page.getByRole("button", { name: "Unpublish", exact: true })).toBeVisible();
  expect((await fetch(server.url + address)).status).toBe(200);
  await press("Unpublish");
  await expect(page.getByRole("button", { name: "Publish", exact: true })).toBeVisible();
  expect((await fetch(server.url + address)).status).toBe(404);
});

test("a signed-in stranger cannot preview a private page", async ({ database }) => {
  const { Smtp } = await import("../smtp.ts");
  const smtp = await Smtp.start();
  try {
    const server = await Server.start(database, smtp.options({ ENABLE_USER_REGISTRATION: "true" }));
    const { cookie } = await setUp(server);
    const saved = await fetch(server.url + "/internal/status-pages", { method: "POST", headers: { cookie }, body: JSON.stringify({ name: "Shop health" }) });
    expect(saved.status).toBe(201);
    const signup = await fetch(server.url + "/internal/register", { method: "POST", body: JSON.stringify({ email: "new@example.org", password: "a purple bicycle" }) });
    expect(signup.status).toBe(204);
    const stranger = signup.headers.get("set-cookie")!.split(";")[0]!;
    expect((await fetch(server.url + address, { headers: { cookie: stranger } })).status).toBe(404);
  } finally { await smtp.stop(); }
});
