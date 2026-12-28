import { envelope, newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, listIssues, logIn, Server, setUp, test } from "../harness.ts";
import { queuedWrites } from "../queued-writes.ts";

async function seed(server: Server, session: { cookie: string }) {
  const dsn = dsnFor(await createProject(server, session), server);
  for (const name of ["Coffee", "Tea"]) {
    await post(dsn, envelope(newId(), name).replace(/}\n$/, `,"fingerprint":["${name}"]}\n`));
  }
  return (await listIssues(server, session)).map(i => i.id);
}

test("assign on the issue and in bulk, then filter on a phone", async ({ server, context, page }) => {
  const ids = await seed(server, { cookie: await logIn(server, context) });
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${server.url}/issues/${ids[0]}`);
  const choice = page.getByRole("combobox", { name: "Assign to" });
  await choice.selectOption("user:1");
  await expect(page.getByText("Assigned to owner@example.com", { exact: true })).toBeVisible();
  await page.goto(`${server.url}/issues`);
  await expect(page.getByRole("img", { name: "Assigned to owner@example.com" })).toBeVisible();
  await page.getByLabel("Select all").check();
  await choice.selectOption({ label: "#acme" });
  await expect(page.getByRole("img", { name: "Assigned to #acme" })).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await page.getByLabel("Select all").check();
  await choice.selectOption("none");
  await expect(page.getByRole("img", { name: "Unassigned" })).toHaveCount(2);
  await page.getByRole("combobox", { name: "Assignee", exact: true }).selectOption("me");
  await expect(page.getByText("No issues match")).toBeVisible();
  await page.getByRole("combobox", { name: "Assignee", exact: true }).selectOption("none");
  await expect(page.getByRole("img", { name: "Unassigned" })).toHaveCount(2);
});

test("token scope, actor shapes, search and upgrade", async ({ database }) => {
  // Last published image without assignments. Keep it serving during migration.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:5a9200c50a29fbb67421a73ea04800023b612c31" });
  const session = await setUp(old);
  const ids = await seed(old, session);
  const server = await Server.start(database);
  const token = await createToken(server, session, ["event:write"]);
  const read = await createToken(server, session, ["event:read"]);
  const base = server.url + "/api/0/organizations/acme/issues/";
  const put = (path: string, assignedTo: string | null, key = token) => fetch(base + path, {
    method: "PUT", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ assignedTo }),
  });
  const one = `${ids[0]}/`;
  const search = async (query: string) => (await (await fetch(base + "?query=" + encodeURIComponent(query), { headers: { authorization: `Bearer ${read}` } })).json());
  expect(await search("is:unassigned")).toMatchObject([{ assignedTo: null }, { assignedTo: null }]);
  expect((await put(one, "user:1", read)).status).toBe(403);
  expect(await (await put(one, "owner@example.com")).json()).toMatchObject({ assignedTo: { type: "user", id: "1", email: "owner@example.com", username: "owner@example.com" } });
  for (const query of ["assigned:me", "assigned:owner@example.com", "is:assigned"]) expect(await search(query)).toMatchObject([{ id: String(ids[0]) }]);
  expect(await search("assigned:none")).toMatchObject([{ id: String(ids[1]) }]);
  expect((await put("?id=" + ids.join("&id="), "team:acme")).status).toBe(200);
  for (const query of ["assigned:#acme", "assigned:my_teams"]) expect(await search(query)).toMatchObject(ids.map(() => ({ assignedTo: { type: "team", slug: "acme", id: "1" } })));
  expect(await listIssues(old, session)).toHaveLength(2);
  expect((await put(one, null)).status).toBe(200);
  expect(await search("assigned:none")).toHaveLength(1);
});

test("membership, team grants and merge serialize with assignments on another replica", async ({ server, database }) => {
  const session = await setUp(server);
  const ids = await seed(server, session);
  const peer = await Server.start(database);
  await database.sql(`insert into users(email,password_hash) select 'other@example.com',password_hash from users limit 1;
    insert into members(organization_id,user_id,role) values(1,2,'member'); update organizations set open_membership=false`);
  const path = `/internal/issues?id=${ids[0]}`;
  const assign = (assignedTo: string) => fetch(peer.url + path, { method: "PUT", headers: { cookie: session.cookie }, body: JSON.stringify({ assignedTo }) });
  const remove = (suffix: string) => fetch(server.url + "/internal/" + suffix, { method: "DELETE", headers: { cookie: session.cookie } });
  const current = async () => (await (await fetch(server.url + `/internal/issues/${ids[0]}`, { headers: { cookie: session.cookie } })).json()).assignedTo;
  const lock = "select id from organizations for update";
  expect((await assign("user:2")).status).toBe(200);
  await database.sql("update users set suspended=true where id=2");
  expect(await current()).toMatchObject({ email: "other@example.com" });
  expect((await assign("user:2")).status).toBe(400);
  await database.sql("update users set suspended=false where id=2");
  const removed = await queuedWrites(database, () => remove("members/2"), () => assign("user:2"), lock);
  expect(removed.map(r => r.status)).toEqual([204, 400]);
  expect(await current()).toBeNull();
  const lost = await queuedWrites(database, () => assign("team:1"), () => remove("projects/shop/teams/acme"), lock);
  expect(lost.map(r => r.status)).toEqual([200, 200]);
  expect(await current()).toMatchObject({ slug: "acme" });
  expect((await assign("team:1")).status).toBe(400);
  expect((await remove("teams/acme")).status).toBe(204);
  expect(await current()).toBeNull();
  await database.sql("update organizations set open_membership=true");
  const merge = () => fetch(server.url + path + `&id=${ids[1]}`, { method: "PUT", headers: { cookie: session.cookie }, body: JSON.stringify({ merge: true }) });
  const merged = await queuedWrites(database, () => assign("user:1"), merge, "lock table issues in share mode");
  expect(merged.map(r => r.status)).toEqual([200, 200]);
  expect(await current()).toMatchObject({ email: "owner@example.com" });
  expect((await listIssues(server, session, "query=assigned:me")).map(i => i.id)).toEqual([ids[1]]);
});

test("the picker and bulk writer require access to every project", async ({ server, database }) => {
  const session = await setUp(server);
  const ids = await seed(server, session);
  const other = await createProject(server, session, "", "Other");
  await post(dsnFor(other, server), envelope(newId(), "Refund"));
  const all = (await listIssues(server, session)).map(i => i.id);
  expect(all).toHaveLength(3);
  await database.sql(`insert into teams(organization_id,slug) values(1,'billing');
    insert into team_projects select 2,id from projects where slug='shop';
    insert into users(email,password_hash) select 'billing@example.com',password_hash from users limit 1;
    insert into members(organization_id,user_id,role) values(1,2,'manager');
    delete from team_members where member_id=2; insert into team_members values(2,2)`);
  const choices = async (selected: number[]) => (await (await fetch(server.url + "/internal/assignees?id=" + selected.join("&id="), { headers: { cookie: session.cookie } })).json());
  const change = (assignedTo: string) => fetch(server.url + "/internal/issues?id=" + all.join("&id="), {
    method: "PUT", headers: { cookie: session.cookie }, body: JSON.stringify({ assignedTo }),
  });
  expect(await choices(all)).toHaveLength(4);
  expect((await change("team:billing")).status).toBe(200);
  await database.sql("update organizations set open_membership=false");
  expect(await choices(all)).toMatchObject([{ slug: "acme" }, { email: "owner@example.com" }]);
  expect(await choices(ids)).toHaveLength(4);
  expect((await change("user:2")).status).toBe(400);
  expect((await change("team:2")).status).toBe(400);
  expect(await listIssues(server, session, "query=assigned:%23billing")).toHaveLength(3);
  await database.sql("update users set suspended=true where id=2");
  expect(await choices(ids)).toHaveLength(3);
  expect((await change("user:1")).status).toBe(200);
  expect((await change("user:1")).status).toBe(200);
  const detail = await fetch(`${server.url}/internal/issues/${ids[0]}`, { headers: { cookie: session.cookie } });
  expect((await detail.json()).assignments).toMatchObject([{ assignee: "owner@example.com" }, { assignee: "#billing" }]);
});

test("a token changes assignment and resolution atomically for one issue and in bulk", async ({ server }) => {
  const session = await setUp(server);
  const ids = await seed(server, session);
  const token = await createToken(server, session, ["event:write", "project:releases"]);
  const headers = { authorization: `Bearer ${token}` };
  const org = server.url + "/api/0/organizations/acme/";
  expect((await fetch(org + "releases/", { headers, method: "POST", body: JSON.stringify({ version: "v1", projects: ["shop"] }) })).status).toBe(201);
  const put = (path: string, body: object) => fetch(org + "issues/" + path, { headers, method: "PUT", body: JSON.stringify(body) });
  const read = async () => (await (await fetch(org + "issues/?status=all", { headers })).json());
  const one = `${ids[0]}/`;
  const bulk = "?id=" + ids.join("&id=");
  const resolved = { status: "resolved", statusDetails: { inRelease: "v1" } };
  const user = { type: "user", email: "owner@example.com" };
  const team = { type: "team", slug: "acme" };
  const first = await put(one, { status: "ignored", assignedTo: "user:1" });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ status: "ignored", assignedTo: user });
  for (const path of [one, bulk]) {
    expect((await put(path, { ...resolved, assignedTo: "user:999" })).status).toBe(400);
    expect((await put(path, { status: "resolved", statusDetails: { inRelease: "missing" }, assignedTo: "team:1" })).status).toBe(400);
    expect((await put(path, { status: "wrong", assignedTo: null })).status).toBe(400);
    expect(await read()).toMatchObject([{ status: "ignored", assignedTo: user }, { status: "unresolved", assignedTo: null }]);
  }
  expect(await (await put(bulk, { ...resolved, assignedTo: "team:1" })).json()).toMatchObject({ ...resolved, assignedTo: team });
  expect(await read()).toMatchObject(ids.map(() => ({ ...resolved, assignedTo: team })));
  expect(await (await put(one, { status: "unresolved", assignedTo: null })).json()).toMatchObject({ status: "unresolved", assignedTo: null });
  expect(await (await put(one, { ...resolved, assignedTo: "user:1" })).json()).toMatchObject({ ...resolved, assignedTo: user });
  expect(await (await put(bulk, { status: "ignored", assignedTo: null })).json()).toMatchObject({ status: "ignored", assignedTo: null });
  expect(await read()).toMatchObject(ids.map(() => ({ status: "ignored", assignedTo: null })));
  expect(await (await put(bulk, { merge: true, assignedTo: "user:1" })).json()).toMatchObject({ merge: ids[1], assignedTo: user });
  expect(await read()).toMatchObject([{ id: String(ids[1]), assignedTo: user }]);
});

test("a numeric team slug inherited from an organization wins over a team ID", async ({ server, database }) => {
  const session = await setUp(server);
  const ids = await seed(server, session);
  await database.sql("update teams set slug='2' where slug='acme'; insert into teams(organization_id,slug) values(1,'other')");
  const token = await createToken(server, session, ["event:write"]);
  const assign = async (assignedTo: string) => (await fetch(`${server.url}/api/0/issues/${ids[0]}/`, {
    method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ assignedTo }),
  })).json();
  expect(await assign("team:2")).toMatchObject({ assignedTo: { id: "1", slug: "2" } });
  expect(await assign("team:other")).toMatchObject({ assignedTo: { id: "2", slug: "other" } });
});
