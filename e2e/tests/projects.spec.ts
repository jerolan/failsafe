import { Database, expect, logIn, Server, setUp, test } from "../harness.ts";

test("a member creates two projects, moves between them, and gets their DSNs", async ({ page, context }) => {
  const publicURL = "https://errors.example.com:8443";
  const server = await Server.start(await Database.create(), { env: { FAILSAFE_URL: publicURL } });
  await logIn(server, context);
  await page.goto(server.url);
  await page.getByRole("link", { name: "Create project" }).click();
  await page.getByRole("radio", { name: "Python" }).check();
  await page.getByLabel("Project name").fill("Billing API");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Billing API" })).toBeVisible();
  const python = (await page.getByLabel("DSN", { exact: true }).textContent())!;
  expect(python).toMatch(/^https:\/\/[0-9a-f]{32}@errors\.example\.com:8443\/\d+$/);
  await expect(page.getByLabel("Start it before your other code", { exact: true })).toContainText(`dsn="${python}"`);

  await page.getByRole("link", { name: "Projects" }).click();
  await page.getByRole("link", { name: "Create project" }).click();
  await page.getByRole("radio", { name: "Browser JavaScript" }).check();
  await page.getByLabel("Project name").fill("Web shop");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Web shop" })).toBeVisible();
  const browser = (await page.getByLabel("DSN", { exact: true }).textContent())!;
  expect(new URL(browser).username).not.toBe(new URL(python).username);
  expect(new URL(browser).pathname).not.toBe(new URL(python).pathname);

  // Every platform shows the DSN of this project.
  for (const platform of ["Browser JavaScript", "Node.js", "Python", "Go"]) {
    await page.getByLabel("Platform").selectOption(platform);
    await expect(page.locator("section", { hasText: "Set up the SDK" })).toContainText(browser);
  }

  await page.getByLabel("Project", { exact: true }).selectOption("Billing API");
  await expect(page.getByRole("heading", { name: "Billing API" })).toBeVisible();
  await expect(page.getByLabel("DSN", { exact: true })).toHaveText(python);

  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy: DSN" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(python);
});

test("projects with equal names get different addresses", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  const create = (name: string, platform = "go") =>
    fetch(`${server.url}/internal/projects`, { method: "POST", headers: { cookie }, body: JSON.stringify({ name, platform }) });
  const created = await Promise.all((await Promise.all([1, 2, 3, 4].map(() => create("API")))).map((r) => r.json()));
  expect(created.map((project) => project.slug).sort()).toEqual(["api", "api-2", "api-3", "api-4"]);
  await page.goto(`${server.url}/projects/api-2`);
  await page.getByLabel("Project", { exact: true }).selectOption("API (api-3)");
  await expect(page).toHaveURL(/\/projects\/api-3$/);

  expect((await (await create("New")).json()).slug).toBe("new-project");
  expect((await (await create("日本")).json()).slug).toBe("project");

  expect((await create("é".repeat(100))).status, "a limit counts characters, not bytes").toBe(201);
  expect((await create("  ")).status).toBe(400);
  expect((await create("x".repeat(101))).status).toBe(400);
  expect((await create("API", "cobol")).status).toBe(400);
  expect((await fetch(`${server.url}/internal/projects/missing`, { headers: { cookie } })).status).toBe(404);
});
