import { createProject, createToken, dsnFor, expect, logIn, owner, Server, test } from "../harness.ts";
import { newId, post } from "../corpus.ts";

test("organization addresses isolate tabs, tokens and replicas", async ({ database, context, page, server }) => {
  const open = await Server.start(database, { env: { ENABLE_ORGANIZATION_CREATION: "true" } });
  const cookie = await logIn(open, context);
  const token = await createToken(open, { cookie }, ["org:read", "org:write", "project:read", "event:read"]);
  const headers = { Authorization: `Bearer ${token}` };
  const path = "/api/0/organizations/";
  const create = { method: "POST", headers, body: JSON.stringify({ name: "Beta" }) };
  expect((await fetch(server.url + path, create)).status).toBe(403);
  await createProject(open, { cookie });
  await page.goto(open.url + "/projects/shop");
  await expect(page).toHaveURL(open.url + "/organizations/acme/projects/shop");
  const other = await context.newPage();
  await other.goto(open.url + "/organization");
  await other.getByLabel("New organization name").fill("Beta");
  await other.getByRole("button", { name: "Create organization" }).click();
  await expect(other).toHaveURL(open.url + "/organizations/beta/issues");
  const beta = { cookie, "X-Organization": "beta" };
  const result = await fetch(open.url + "/internal/projects", { method: "POST", headers: beta, body: JSON.stringify({ name: "Shop" }) });
  expect(result.status).toBe(201);
  const project = await result.json();
  const shop = async (slug: string) => (await fetch(`${open.url}/api/0/projects/${slug}/shop/`, { headers })).json();
  expect((await shop("acme")).id).not.toBe((await shop("beta")).id);
  expect((await shop("beta")).id).toBe(String(project.id));
  const detail = await fetch(open.url + path + "beta/", { headers });
  expect(await detail.json()).toMatchObject({ name: "Beta", projects: [{ id: String(project.id), slug: "shop" }], access: expect.arrayContaining(["org:write"]) });
  const id = newId();
  await post(dsnFor(project, open), `{}\n{"type":"event"}\n${JSON.stringify({ event_id: id, message: "Beta only" })}\n`);
  await other.reload();
  await expect(other.getByText("Beta only").first()).toBeVisible();
  await page.getByRole("link", { name: "Issues", exact: true }).first().click();
  await expect(page.getByText("Beta only")).toHaveCount(0);
  await other.getByText("Beta only").first().click();
  await expect(other).toHaveURL(/organizations\/beta\/issues\/\d+/);
  const issue = other.url().split("/issues/")[1]!.split("/")[0]!;
  await page.goto(open.url + "/issues/" + issue);
  await expect(page).toHaveURL(new RegExp(`/organizations/beta/issues/${issue}`));
  await page.getByLabel("Switch organization").selectOption("acme");
  await expect(page).toHaveURL(open.url + "/organizations/acme/issues");
  expect((await fetch(open.url + path + `acme/issues/${issue}/`, { headers })).status).toBe(404);
  expect((await fetch(open.url + path + `beta/issues/${issue}/`, { headers })).status).toBe(200);
  const changed = await fetch(open.url + path + "beta/", { method: "PUT", headers, body: JSON.stringify({ name: "Gamma", slug: "gamma" }) });
  expect(changed.status).toBe(200);
  expect((await fetch(open.url + path + "beta/", { headers, redirect: "manual" })).status).toBe(302);
  const legacy = await fetch(open.url + `/api/0/issues/${issue}/`, { headers });
  expect(await legacy.json()).toMatchObject({ permalink: `http://localhost:8000/organizations/gamma/issues/${issue}` });
  await other.reload();
  await expect(other).toHaveURL(/organizations\/gamma\/issues/);
  await database.sql("update members set role = 'admin' where organization_id = (select id from organizations where slug = 'gamma')");
  expect((await fetch(open.url + path + "gamma/", { method: "PUT", headers, body: JSON.stringify({ name: "Forbidden" }) })).status).toBe(403);
  await database.sql("delete from members where organization_id = (select id from organizations where slug = 'gamma')");
  for (const replica of [server, open]) {
    expect((await fetch(replica.url + path + "gamma/", { headers })).status).toBe(404);
    expect((await fetch(replica.url + "/internal/projects", { headers: { cookie, "X-Organization": "gamma" } })).status).toBe(404);
  }
  expect((await fetch(open.url + path, { ...create, body: JSON.stringify({ name: "Beta", slug: "beta" }) })).status).toBe(400);
  const created = await fetch(open.url + path, { ...create, body: JSON.stringify({ name: "Delta" }) });
  expect(created.status).toBe(201);
  expect((await (await fetch(open.url + path, { headers })).json()).map((o: { slug: string }) => o.slug)).toEqual(["acme", "delta"]);
});

test("an account without memberships can sign in", async ({ server, context, page, database }) => {
  await logIn(server, context);
  await context.clearCookies();
  await database.sql("delete from members");
  await page.goto(server.url);
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByText(/Ask an organization owner/)).toBeVisible();
});

test("only the original organization can reclaim its old address", async ({ database, context }) => {
  const server = await Server.start(database, { env: { ENABLE_ORGANIZATION_CREATION: "true" } });
  const cookie = await logIn(server, context);
  const token = await createToken(server, { cookie }, ["org:write"]);
  const headers = { authorization: `Bearer ${token}` };
  const root = server.url + "/api/0/organizations/";
  const rename = (org: string, slug: string) => fetch(`${root}${org}/`, { method: "PUT", headers, body: JSON.stringify({ slug }) });
  expect((await fetch(root, { method: "POST", headers, body: JSON.stringify({ name: "Beta" }) })).status).toBe(201);
  expect((await rename("beta", "gamma")).status).toBe(200);
  expect((await rename("acme", "beta")).status).toBe(400);
  expect((await rename("gamma", "beta")).status).toBe(200);
  const current = await fetch(root + "beta/", { headers, redirect: "manual" });
  expect(current.status).toBe(200);
  expect(await current.json()).toMatchObject({ name: "Beta", slug: "beta" });
  const moved = await fetch(root + "gamma/?a=1", { headers, redirect: "manual" });
  expect(moved.status).toBe(302);
  expect(moved.headers.get("location")).toBe("/api/0/organizations/beta/?a=1");
  expect(await database.sql("select slug from organization_aliases")).toBe("gamma");
  for (const [name, slug] of [["Gamma", "gamma-2"], ["Gamma", "gamma-3"], ["2026", "2026-organization"]]) {
    const created = await fetch(root, { method: "POST", headers, body: JSON.stringify({ name }) });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ name, slug });
  }
});

test("replicas serialize conflicting creates and renames", async ({ database, context }) => {
  const options = { env: { ENABLE_ORGANIZATION_CREATION: "true" } };
  const one = await Server.start(database, options);
  const two = await Server.start(database, options);
  const cookie = await logIn(one, context);
  const write = (server: Server, org?: string, slug?: string) => fetch(server.url + (org ? "/internal/organization" : "/internal/organizations"), {
    method: org ? "PUT" : "POST", headers: { cookie, "X-Organization": org ?? "acme" },
    body: JSON.stringify(org ? { slug: "claimed" } : { name: "Beta", slug }),
  });
  const automatic = await Promise.all([write(one), write(two)]);
  expect(automatic.map(r => r.status)).toEqual([201, 201]);
  expect((await Promise.all(automatic.map(async r => (await r.json()).slug))).sort()).toEqual(["beta", "beta-2"]);
  for (const create of [true, false]) {
    const replies = await Promise.all([write(one, create ? undefined : "acme", "explicit"), write(two, create ? undefined : "beta", "explicit")]);
    expect(replies.map(r => r.status).sort()).toEqual([create ? 201 : 200, 400]);
    expect(await replies.find(r => r.status === 400)!.json()).toMatchObject({ field: "slug", detail: "This organization slug is in use" });
  }
});
