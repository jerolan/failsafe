import { buildMinifiedApp, runCli } from "../sdks.ts";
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

test("more than 100 projects can share a name, also when created at once", async ({ server, database }) => {
  const session = await setUp(server);
  const slugs: string[] = [];
  // Ten at a time compete for the same free address.
  for (let round = 0; round < 12; round++) {
    slugs.push(...(await Promise.all(Array.from({ length: 10 }, () => createProject(server, session)))).map(({ slug }) => slug));
  }
  const expected = ["shop", ...Array.from({ length: 119 }, (_, i) => `shop-${i + 2}`)];
  expect(slugs.toSorted()).toEqual(expected.toSorted());
  // A gap is filled first, as before.
  await database.sql("update projects set slug = 'other' where slug = 'shop-7'");
  expect((await createProject(server, session)).slug).toBe("shop-7");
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
  // Hold the last event until the process dies, even on a fast machine.
  await database.sql(`insert into events (day, project_id, event_id, issue_id, received_at, data)
    select x.day, 1, gen_random_uuid(), x.issue_id, now(), x.data from generate_series(1, 4096), (select * from events limit 1) x`);
  const blocker = database.sql(`begin; set application_name = 'hold_last_event';
    select event_id from events where project_id = 1 order by day desc, event_id desc limit 1 for update;
    select pg_sleep(60); rollback`).catch(() => undefined);
  const holding = "from pg_stat_activity where datname = current_database() and application_name = 'hold_last_event' and wait_event = 'PgSleep'";
  await until("the last row is locked", async () => (await database.sql(`select count(*) ${holding}`)) === "1");
  expect((await api("", "DELETE")).status).toBe(204);
  expect((await api("")).status).toBe(404);
  expect(await listIssues(server, session)).toEqual([]);
  expect((await post(dsn, envelope(newId()))).status).toBe(403);
  expect((await post(dsnFor(other, server), envelope(newId()))).status).toBe(200);
  const count = async () => Number(await database.sql("select count(*) from events where project_id = 1"));
  await until("one batch is gone", async () => (await count()) < 4396);
  await server.kill();
  expect(await count()).toBeGreaterThan(0);
  await database.sql(`select pg_terminate_backend(pid) ${holding}`);
  await blocker;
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

test("old project links and build slugs follow renames until reused or deleted", async ({ server, page, context }) => {
  const session = { cookie: await logIn(server, context) };
  const original = await createProject(server, session);
  const token = await createToken(server, session, ["project:admin", "project:releases"]);
  const headers = { Authorization: `Bearer ${token}` };
  const api = (slug: string, method = "GET", body?: unknown) => fetch(`${server.url}/api/0/projects/acme/${slug}/`, {
    method, headers, body: JSON.stringify(body), redirect: "manual",
  });
  const rename = async (from: string, slug: string) => expect(await (await api(from, "PUT", { slug })).json()).toMatchObject({ slug });
  await rename("shop", "cart");
  await rename("shop", "basket");
  const moved = await api("shop");
  expect(moved.status).toBe(302);
  expect(moved.headers.get("location")).toBe("/api/0/projects/acme/basket/");
  expect(await moved.json()).toMatchObject({ slug: "basket" });
  for (const suffix of ["", "/settings", "/settings/keys"]) {
    await page.goto(`${server.url}/projects/shop${suffix}?a=1#here`);
    await expect(page).toHaveURL(`${server.url}/organizations/acme/projects/basket${suffix}?a=1#here`);
  }
  await expect(page.getByLabel("DSN: Default", { exact: true })).toHaveText(original.dsn);
  const cli = await runCli("2", { url: server.url, token, org: "acme", project: "shop" }, "releases", "new", "legacy@1");
  expect(cli.code, cli.output).toBe(0);
  expect(await (await fetch(`${server.url}/api/0/projects/acme/basket/releases/legacy@1/`, { headers })).json()).toMatchObject({ version: "legacy@1" });
  const upload = await runCli("2", { url: server.url, token, org: "acme", project: "shop" },
    "sourcemaps", "upload", "--release", "legacy@2", await buildMinifiedApp());
  expect(upload.code, upload.output).toBe(0);
  const movedRelease = await fetch(`${server.url}/api/0/projects/acme/shop/releases/legacy@2/?a=1`, { headers, redirect: "manual" });
  expect(movedRelease.status).toBe(302);
  expect(movedRelease.headers.get("location")).toBe("/api/0/projects/acme/basket/releases/legacy@2/?a=1");
  expect((await fetch(`${server.url}/api/0/projects/acme/basket/releases/legacy@2/`, { headers })).status).toBe(200);
  const replacement = await createProject(server, session);
  expect(replacement.slug).toBe("shop");
  expect((await api("shop")).status).toBe(200);
  await rename("shop", "cart");
  expect((await api("cart")).status).toBe(200);
  expect((await api("shop", "DELETE")).status).toBe(204);
  for (const slug of ["shop", "cart"]) expect((await api(slug)).status).toBe(404);
  expect((await api("basket")).status).toBe(200);
});

test("project settings work by keyboard on a dark phone and explain read-only access", async ({ server, page, context, database }) => {
  const session = { cookie: await logIn(server, context) };
  const project = await createProject(server, session);
  await page.setViewportSize({ width: 360, height: 640 });
  await page.emulateMedia({ colorScheme: "dark" });
  const path = `${server.url}/projects/shop/settings`;
  const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.goto(path);
  const general = page.getByRole("link", { name: "General" });
  await general.focus();
  await fits();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Client Keys (DSN)" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("group", { name: "Actions for Default" })).toBeVisible();
  await fits();
  await database.sql("update members set role = 'member'");
  for (const suffix of ["", "/keys"]) {
    await page.goto(path + suffix);
    await expect(page.getByText(/read-only.*owner or admin/i)).toBeVisible();
    await expect(page.locator("form")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Disable|Delete|Enable|Save changes|Add key/ })).toHaveCount(0);
    if (suffix) await expect(page.getByLabel("DSN: Default", { exact: true })).toHaveText(project.dsn);
    else await expect(page.getByText("shop", { exact: true })).toBeVisible();
    await fits();
  }
});

test("privacy changes reach another replica and preserve grouping and old events", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const token = await createToken(server, session, ["project:write", "project:read"]);
  const api = (body?: unknown, key = token) => fetch(`${server.url}/api/0/projects/acme/shop/`, {
    method: body ? "PUT" : "GET", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify(body),
  });
  const reader = await createToken(server, session, ["project:read"]);
  expect((await api({ dataScrubber: false }, reader)).status).toBe(403);
  expect((await api({ sensitiveFields: [""] })).status).toBe(400);
  expect(await (await api()).json()).toMatchObject({ dataScrubber: true, safeFields: [], sensitiveFields: [] });
  const replica = await Server.start(database);
  try {
    const send = async () => {
      const event = { message: "Bearer sample", extra: { token: "sample" } };
      expect((await post(dsnFor(project, replica), JSON.stringify(event), { endpoint: "store" })).status).toBe(200);
    };
    await send();
    expect(await (await api({ dataScrubber: false })).json()).toMatchObject({ dataScrubber: false, dataScrubberDefaults: true });
    await send();
    expect(await (await api({ dataScrubber: true })).json()).toMatchObject({ dataScrubber: true });
    await send();
    expect(await listIssues(server, session)).toMatchObject([{ event_count: 3 }]);
    const { zstdDecompressSync } = await import("node:zlib");
    const rows = await database.sql("select encode(data, 'hex') from events order by received_at");
    expect(rows.split("\n").map(hex => JSON.parse(zstdDecompressSync(Buffer.from(hex, "hex")).toString()).message))
      .toEqual(["Bearer [token]", "Bearer sample", "Bearer [token]"]);
  } finally {
    await replica.kill();
  }
});

test("privacy migration preserves projects and enables scrubbing for old writers creating projects", async ({ database }) => {
  const { readFile, readdir } = await import("node:fs/promises");
  const dir = new URL("../../internal/database/migrations/", import.meta.url);
  const files = (await readdir(dir)).filter(f => f.endsWith(".sql")).sort();
  const migration = files.findIndex(f => f.endsWith("_privacy.sql"));
  expect(migration).toBeGreaterThan(0);
  for (const file of files.slice(0, migration)) await database.sql(await readFile(new URL(file, dir), "utf8"));
  const insert = (slug: string) => database.sql(`insert into projects (organization_id,name,slug) values (1,'Shop','${slug}')`);
  await database.sql("insert into organizations (name,slug) values ('Acme','acme')");
  await insert("before");
  await database.sql(await readFile(new URL(files[migration]!, dir), "utf8"));
  await insert("after");
  expect(await database.sql("select privacy->>'dataScrubber' from active_projects order by id")).toBe("false\ntrue");
});
