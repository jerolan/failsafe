import { type CliVersion, cliVersions, runCli } from "../sdks.ts";
import { newId, post } from "../corpus.ts";
import { createProject, createToken, Database, docker, dsnFor, expect, logIn, Server, setUp, test } from "../harness.ts";

const all = ["org:read", "project:read", "project:releases"];
const call = (server: Server, token: string, path: string, method = "GET", body?: unknown) =>
  fetch(`${server.url}/api/0/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
const versions = async (response: Response) => ((await response.json()) as { version: string }[]).map(({ version }) => version);

test("a member creates a token, sees it once, uses it in sentry-cli, and revokes it", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  await createProject(server, { cookie }, "", "Shop");
  await page.goto(server.url);
  await page.getByRole("link", { name: "API tokens" }).click();
  await page.getByLabel("Name").fill("Release build");
  await page.getByRole("button", { name: "Create token" }).click();
  const token = (await page.getByLabel("New token", { exact: true }).textContent())!;
  expect(token).toMatch(/^[0-9a-f]{64}$/);

  const settings = { url: server.url, token };
  const created = await runCli("4", settings, "release", "create", "acme/shop@1.0", "--project", "shop");
  expect(created, created.output).toMatchObject({ code: 0 });
  expect(created.output).toContain("shop@1.0");

  await page.reload();
  await expect(page.getByRole("row", { name: /Release build/ })).toBeVisible();
  await expect(page.getByLabel("New token", { exact: true })).toBeHidden();
  const list = await (await fetch(`${server.url}/internal/tokens`, { headers: { cookie } })).text();
  expect(list).toContain("Release build");
  expect(list).not.toContain(token);
  expect(await server.logs()).not.toContain(token);

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("row", { name: /Release build/ }).getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("No API tokens")).toBeVisible();
  const refused = await runCli("4", settings, "release", "create", "acme/shop@1.1", "--project", "shop");
  expect(refused.code).not.toBe(0);
  expect((await call(server, token, "organizations/")).status).toBe(401);
});

for (const version of cliVersions) {
  test(`sentry-cli ${version} creates, finalizes, and lists releases`, async ({ server, page, context }) => {
    const cookie = await logIn(server, context);
    await createProject(server, { cookie }, "", "Shop");
    const token = await createToken(server, { cookie }, all);
    const run = async (...args: string[]) => {
      const result = await runCli(version as CliVersion, { url: server.url, token, org: "acme", project: "shop" }, ...args);
      expect(result, `${args.join(" ")}: ${result.output}`).toMatchObject({ code: 0 });
      return result.output;
    };
    expect(await run("info")).toContain(server.url);
    expect(await run(version === "4" ? "org" : "organizations", "list")).toContain("acme");
    expect(await run(version === "4" ? "project" : "projects", "list")).toContain("shop");

    await run("releases", "new", "shop@1.0");
    await page.goto(`${server.url}/releases`);
    const row = page.getByRole("row", { name: /shop@1\.0/ });
    await expect(row).toContainText("Not finalized");
    await expect(row).toContainText("Shop");

    await run("releases", "finalize", "shop@1.0");
    await page.reload();
    await expect(row).toBeVisible();
    await expect(row).not.toContainText("Not finalized");

    // A build can run again.
    await run("releases", "new", "shop@1.0");
    await run("releases", "new", "--finalize", "shop@1.1");
    await run("releases", "set-commits", "shop@1.0", "--local");
    const list = await run("releases", "list");
    expect(list).toContain("shop@1.0");
    expect(list).toContain("shop@1.1");
    expect(await run("releases", "info", "shop@1.0")).toContain("shop@1.0");
    await run("releases", "delete", "shop@1.0", ...(version === "4" ? ["--yes"] : []));
    await page.reload();
    await expect(page.getByRole("row", { name: /shop@1\.1/ })).toBeVisible();
    await expect(row).toBeHidden();
  });
}

test("a token works only in its scopes, and the server stores only its hash", async ({ server, database }) => {
  const session = await setUp(server);
  await createProject(server, session);
  const requests: [scope: string, method: string, path: string, body?: unknown][] = [
    ["org:read", "GET", "organizations/"],
    ["org:read", "GET", "organizations/acme/"],
    ["project:read", "GET", "organizations/acme/projects/"],
    ["project:read", "GET", "projects/acme/shop/"],
    ["project:releases", "POST", "organizations/acme/releases/", { version: "1", projects: ["shop"] }],
    ["project:releases", "POST", "projects/acme/shop/releases/", { version: "1" }],
    ["project:releases", "GET", "organizations/acme/releases/"],
    ["project:releases", "GET", "projects/acme/shop/releases/"],
    ["project:releases", "PUT", "organizations/acme/releases/1/", { ref: "main" }],
    ["project:releases", "GET", "organizations/acme/releases/1/"],
    ["project:releases", "DELETE", "projects/acme/shop/releases/1/"],
  ];
  for (const scope of all) {
    const token = await createToken(server, session, [scope]);
    expect(await database.sql(`select count(*) from api_tokens t where t::text like '%${token}%'`)).toBe("0");
    for (const [needed, method, path, body] of requests) {
      const response = await call(server, token, path, method, body);
      if (needed === scope) expect(response.ok, `${scope} ${method} ${path}`).toBe(true);
      else {
        expect(response.status, `${scope} ${method} ${path}`).toBe(403);
        expect(((await response.json()) as { detail: string }).detail).toContain(needed);
      }
    }
  }
  for (const authorization of ["", "Bearer ", "Bearer 00", `Basic ${await createToken(server, session, all)}`]) {
    const response = await fetch(`${server.url}/api/0/organizations/`, { headers: { authorization, cookie: session.cookie } });
    expect(response.status, authorization).toBe(401);
  }
  // A token of a build cannot use the private API, for example to make a stronger token.
  const token = await createToken(server, session, all);
  expect((await fetch(`${server.url}/internal/tokens`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
});

test("a revoked token stops on all replicas", async ({ server, database }) => {
  const replica = await Server.start(database);
  const session = await setUp(server);
  const token = await createToken(server, session, all);
  expect((await call(replica, token, "organizations/")).status).toBe(200);
  const [{ id }] = (await (await fetch(`${server.url}/internal/tokens`, { headers: session })).json()) as [{ id: number }];
  const revoke = () => fetch(`${server.url}/internal/tokens/${id}`, { method: "DELETE", headers: { cookie: session.cookie } });
  expect((await revoke()).status).toBe(204);
  expect((await call(replica, token, "organizations/")).status).toBe(401);
  expect((await call(server, token, "organizations/")).status).toBe(401);
  expect((await revoke()).status).toBe(404);
});

test("tokens and releases stay in their organization", async ({ server, database }) => {
  const session = await setUp(server);
  await createProject(server, session);
  const token = await createToken(server, session, all);
  // The UI cannot create a second organization yet.
  await database.sql(`
    with o as (insert into organizations (name, slug) values ('Other', 'other') returning id),
         u as (insert into users (email, name, password_hash) values ('other@example.com', '', '') returning id),
         m as (insert into members (organization_id, user_id, role) select o.id, u.id, 'owner' from o, u),
         p as (insert into projects (organization_id, name, slug) select id, 'Secret', 'secret' from o returning id),
         r as (insert into releases (organization_id, version) select id, 'secret@1' from o returning id),
         t as (insert into api_tokens (user_id, name, token_hash, scopes) select id, 'other token', '\\x00', '{org:read}' from u)
    insert into release_projects select r.id, p.id from r, p`);
  const other = await database.sql("select id from organizations where slug = 'other'");
  const secret = await database.sql("select id from projects where slug = 'secret'");
  for (const org of ["other", other, "missing"]) {
    for (const path of [`organizations/${org}/`, `organizations/${org}/projects/`, `organizations/${org}/releases/`, `organizations/${org}/releases/secret@1/`, `projects/${org}/secret/`]) {
      expect((await call(server, token, path)).status, path).toBe(404);
    }
    expect((await call(server, token, `organizations/${org}/releases/secret@1/`, "DELETE")).status).toBe(404);
  }
  expect(await (await call(server, token, "organizations/")).text()).not.toContain("other");
  expect((await call(server, token, "organizations/acme/releases/secret@1/")).status).toBe(404);
  expect((await call(server, token, "organizations/acme/releases/", "POST", { version: "1", projects: ["secret"] })).status).toBe(400);
  expect(await versions(await call(server, token, `organizations/acme/releases/?project=${secret}`))).toEqual([]);
  // The version of another organization is free.
  expect((await call(server, token, "organizations/acme/releases/", "POST", { version: "secret@1", projects: ["shop"] })).status).toBe(201);
  expect(await (await fetch(`${server.url}/internal/tokens`, { headers: session })).text()).not.toContain("other token");
  const foreign = await database.sql("select id from api_tokens where name = 'other token'");
  expect((await fetch(`${server.url}/internal/tokens/${foreign}`, { method: "DELETE", headers: { cookie: session.cookie } })).status).toBe(404);
});

test("versions with special characters, equal versions, and pages", async ({ server, database, page, context }) => {
  const replica = await Server.start(database);
  const cookie = await logIn(server, context);
  await createProject(server, { cookie }, "", "Shop");
  await createProject(server, { cookie }, "", "API");
  const token = await createToken(server, { cookie }, all);
  const create = (version: unknown, projects: unknown = ["shop"], extra = {}, on = server) =>
    call(on, token, "organizations/acme/releases/", "POST", { version, projects, ...extra });

  for (const version of ["@web/shop@1.0", "v1.0 (beta) #2?", "50%25", "versión ✓"]) {
    expect((await create(version)).status, version).toBe(201);
    const path = `organizations/acme/releases/${encodeURIComponent(version)}/`;
    expect(((await (await call(server, token, path)).json()) as { version: string }).version).toBe(version);
    expect((await call(server, token, path, "DELETE")).status).toBe(204);
  }
  for (const version of ["", " ", ".", "..", "a\nb", "a\u0000b", " a", "a".repeat(256), 5, null, undefined]) {
    expect((await create(version)).status, JSON.stringify(version)).toBe(400);
  }
  for (const projects of [[], ["missing"], null, "shop"]) expect((await create("1", projects)).status).toBe(400);
  for (const dateReleased of ["yesterday", "9999-12-31T23:59:59-23:00", 5]) expect((await create("1", ["shop"], { dateReleased })).status).toBe(400);
  expect(await versions(await call(server, token, "organizations/acme/releases/"))).toEqual([]);

  // Parallel builds of two projects make one release together.
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => create("both@1", [i % 2 ? "shop" : "api"], {}, i % 3 ? server : replica)));
  expect(answers.map(({ status }) => status)).toEqual(Array(20).fill(201));
  const both = (await (await call(server, token, "organizations/acme/releases/both@1/")).json()) as { projects: { slug: string }[]; dateReleased: string | null };
  expect(both.projects.map(({ slug }) => slug)).toEqual(["api", "shop"]);
  expect(both.dateReleased).toBeNull();

  // A second "releases new" does not lose the date of the first one.
  const dateReleased = "2026-01-02T03:04:05Z";
  await create("both@1", ["shop"], { dateReleased });
  await create("both@1", ["shop"], { dateReleased: "2026-05-05T05:05:05Z" });
  await create("both@1");
  await call(server, token, "organizations/acme/releases/both@1/", "PUT", { ref: "main" });
  expect(await (await call(server, token, "organizations/acme/releases/both@1/")).json()).toMatchObject({ dateReleased, ref: "main" });

  for (let i = 1; i <= 60; i++) await create(`shop@${i}`);
  const found: string[] = [];
  let cursor: string | undefined = "";
  while (cursor !== undefined) {
    const response = await call(server, token, `organizations/acme/releases/?per_page=25&project=1&cursor=${cursor}`);
    found.push(...(await versions(response)));
    // sentry-cli reads the header in this way.
    cursor = response.headers.get("link")!.match(/rel="next"; results="true"; cursor="([^"]+)"/)?.[1];
  }
  expect(found).toEqual([...Array.from({ length: 60 }, (_, i) => `shop@${60 - i}`), "both@1"]);
  expect(await versions(await call(server, token, "projects/acme/api/releases/"))).toEqual(["both@1"]);
  expect((await call(server, token, "organizations/acme/releases/?cursor=x")).status).toBe(400);

  await page.goto(`${server.url}/releases`);
  await expect(page.getByRole("row", { name: /shop@60/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /both@1/ })).toBeHidden();
  await page.getByRole("link", { name: "Next" }).click();
  await expect(page.getByRole("row", { name: /both@1/ })).toBeVisible();
});

test("a release links to its issues", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  await createProject(server, { cookie });
  const token = await createToken(server, { cookie }, all);
  await call(server, token, "projects/acme/shop/releases/", "POST", { version: "shop@1.0" });
  await page.goto(`${server.url}/releases`);
  await page.getByRole("link", { name: "shop@1.0" }).click();
  await page.getByRole("link", { name: "All issues" }).click();
  await expect(page.getByRole("searchbox")).toHaveValue('release:"shop@1.0"');
});

test("the first event of a version creates its release once", async ({ server, database, page, context }) => {
  const cookie = await logIn(server, context);
  const [shop, blog] = [await createProject(server, { cookie }, "", "Shop"), await createProject(server, { cookie }, "", "Blog")];
  const second = await Server.start(database);
  const send = async (project: typeof shop, target: Server, release: unknown) => {
    const event = JSON.stringify({ event_id: newId(), message: "Payment failed", release });
    return (await post(dsnFor(project, target), `{}\n{"type":"event"}\n${event}\n`)).status;
  };
  const statuses = await Promise.all(Array.from({ length: 60 }, (_, i) => send(i % 3 ? shop : blog, i % 2 ? server : second, `web@1.${i % 4}`)));
  expect(new Set(statuses)).toEqual(new Set([200]));
  // A release cannot have most of these versions, but the events are good.
  for (const release of ["", " ", "..", "a\nb", "a\u0000b", "a".repeat(256), 5, null]) expect(await send(shop, server, release), String(release)).toBe(200);

  const token = await createToken(server, { cookie }, all);
  const list = (await (await call(server, token, "organizations/acme/releases/")).json()) as { version: string; dateReleased: unknown; projects: { slug: string }[] }[];
  expect(list.map(({ version }) => version).filter((version) => version !== "5").sort()).toEqual(["web@1.0", "web@1.1", "web@1.2", "web@1.3"]);
  for (const release of list.filter(({ version }) => version !== "5")) {
    expect(release).toMatchObject({ dateReleased: null, projects: [{ slug: "blog" }, { slug: "shop" }] });
  }
  // A build can still finalize it, and a deleted one comes back with an event.
  const cli = { url: server.url, token, org: "acme", project: "shop" };
  expect(await runCli("3", cli, "releases", "finalize", "web@1.0")).toMatchObject({ code: 0 });
  expect((await call(server, token, "organizations/acme/releases/web@1.1/", "DELETE")).status).toBe(204);
  await page.goto(`${server.url}/releases`);
  await expect(page.getByRole("row", { name: /web@1\.2/ })).toContainText("Not finalized");
  await expect(page.getByRole("row", { name: /web@1\.0/ })).not.toContainText("Not finalized");
  await expect(page.getByRole("row", { name: /web@1\.1/ })).toHaveCount(0);
  expect(await send(shop, second, "web@1.1")).toBe(200);
  await page.reload();
  await expect(page.getByRole("row", { name: /web@1\.1/ })).toBeVisible();
  await docker("rm", "-f", second.container);
});

test("events and the removal of their release do not reject each other", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const token = await createToken(server, session, all);
  let removing = true;
  const senders = Array.from({ length: 8 }, async () => {
    const statuses = new Set<number>();
    while (removing) statuses.add((await post(dsnFor(project, server), `{}\n{"type":"event"}\n{"event_id":"${newId()}","message":"Payment failed","release":"web@1"}\n`)).status);
    return [...statuses];
  });
  for (let i = 0; i < 150; i++) await call(server, token, "organizations/acme/releases/web@1/", "DELETE");
  removing = false;
  expect(new Set((await Promise.all(senders)).flat())).toEqual(new Set([200]));
  expect(await server.logs()).not.toContain("ERROR");
});
