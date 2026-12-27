import { envelope, newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, listIssues, until, Database, expect, logIn, Server, setUp, test } from "../harness.ts";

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

test("rename a project and rotate its DSN across replicas", async ({ server, database, page, context }) => {
  const session = { cookie: await logIn(server, context) };
  const project = await createProject(server, session);
  const replica = await Server.start(database);
  await page.goto(`${server.url}/projects/shop`);
  await page.getByRole("link", { name: "Project settings" }).click();
  await page.getByLabel("Project name").fill("Cart");
  await page.getByLabel("Slug").fill("cart");
  await page.getByLabel("Platform").selectOption("go");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(/cart\/settings$/);
  await page.reload();
  await expect(page.getByLabel("Platform")).toHaveValue("go");
  await page.getByRole("link", { name: "Client Keys (DSN)" }).click();
  await page.getByLabel("New key name").fill("Mobile");
  await page.getByRole("button", { name: "Add key" }).click();
  const dsn = (await page.getByLabel("DSN: Mobile", { exact: true }).textContent())!;
  expect(dsn).not.toBe(project.dsn);
  const check = async (status: number) => {
    for (const host of [server, replica]) {
      expect((await post(dsnFor(project, host), envelope(newId()))).status).toBe(200);
      const response = await post(dsnFor({ ...project, dsn }, host), envelope(newId()));
      expect(response.status).toBe(status);
      if (status === 403) expect(await response.json()).toMatchObject({ detail: expect.stringContaining("DSN") });
    }
  };
  await check(200);
  for (const action of ["Disable", "Enable", "Delete"]) {
    if (action === "Delete") page.once("dialog", d => d.accept());
    await page.getByRole("button", { name: `${action} Mobile` }).click();
    await expect(page.getByRole("button", { name: `${action} Mobile` })).toHaveCount(0);
    await check(action === "Enable" ? 200 : 403);
  }
  await page.getByRole("link", { name: "General" }).click();
  const remove = page.getByRole("button", { name: "Delete project" });
  await expect(remove).toBeDisabled();
  await page.getByLabel("Type Cart to confirm").fill("Cart");
  await remove.click();
  await expect(page).toHaveURL(/\/projects$/);
  expect((await post(dsnFor(project, replica), envelope(newId()))).status).toBe(403);
});

test("project deletion resumes in batches and leaves other projects available", async ({ database, server }) => {
  const session = await setUp(server);
  const p = await createProject(server, session);
  const other = await createProject(server, session, "go", "Worker");
  const token = await createToken(server, session, ["project:admin", "project:read", "project:write"]);
  const api = (path: string, method = "GET", body?: unknown, secret = token) => fetch(`${server.url}/api/0/projects/acme/shop/${path}`, {
    method, headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify(body),
  });
  expect((await api("", "DELETE", undefined, await createToken(server, session, ["project:write"]))).status).toBe(403);
  for (const slug of ["worker", "settings", "new", "bad slug"]) expect((await api("", "PUT", { slug })).status).toBe(400);
  const [{ id }] = await (await api("keys/")).json();
  expect((await api(`keys/${id}/`, "DELETE")).status).toBe(204);
  expect(await (await api("keys/")).json()).toEqual([]);
  const key = await (await api("keys/", "POST", { name: "Build" })).json();
  const dsn = dsnFor({ ...p, dsn: key.dsn.public }, server);
  for (let batch = 0; batch < 6; batch++) {
    await Promise.all(Array.from({ length: 50 }, async () => expect((await post(dsn, envelope(newId()))).status).toBe(200)));
  }
  expect((await api("", "DELETE")).status).toBe(204);
  expect((await api("")).status).toBe(404);
  expect(await listIssues(server, session)).toEqual([]);
  expect((await post(dsn, envelope(newId()))).status).toBe(403);
  expect((await post(dsnFor(other, server), envelope(newId()))).status).toBe(200);
  const count = async () => Number(await database.sql("select count(*) from events where project_id = 1"));
  await until("one batch is gone", async () => (await count()) < 300);
  await server.kill();
  expect(await count()).toBeGreaterThan(0);
  const [next] = await Promise.all([Server.start(database), Server.start(database)]);
  await until("cleanup resumes", async () => (await database.sql("select count(*) from projects where id = 1")) === "0");
  expect(await count()).toBe(0);
  expect((await listIssues(next, session)).map(i => i.project.slug)).toEqual([other.slug]);
  expect(new URL((await createProject(next, session)).dsn).pathname).not.toBe(new URL(p.dsn).pathname);
});

test("project settings check organization, role and token scope", async ({ server, database }) => {
  const session = await setUp(server);
  await createProject(server, session);
  const reader = await createToken(server, session, ["project:read"]);
  const writer = await createToken(server, session, ["project:write"]);
  const admin = await createToken(server, session, ["project:admin"]);
  const update = (token: string, org = "acme") => fetch(`${server.url}/api/0/projects/${org}/shop/`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: "Shopping", platform: "python" }),
  });
  expect((await update(reader)).status).toBe(403);
  expect((await update(writer, "elsewhere")).status).toBe(404);
  expect(await (await update(writer)).json()).toMatchObject({ name: "Shopping", slug: "shop", platform: "python" });
  const url = `${server.url}/internal/projects/shop/keys`;
  expect((await fetch(url)).status).toBe(401);
  // There is no membership editor yet. A role change must apply to existing credentials.
  await database.sql("update members set role = 'member'");
  expect((await update(admin)).status).toBe(403);
  expect((await fetch(url, { method: "POST", headers: { cookie: session.cookie }, body: "{}" })).status).toBe(403);
  expect((await fetch(url, { headers: { cookie: session.cookie } })).status).toBe(200);
});
