import { envelope, newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, listIssues, Server, setUp, test } from "../harness.ts";

test("open membership, closed membership and team administration across replicas", async ({ server, database }) => {
  const session = await setUp(server);
  const replica = await Server.start(database);
  await createProject(server, session);
  const token = await createToken(server, session, ["project:admin", "team:admin", "org:write"]);
  const call = (path: string, method = "GET", body?: unknown) => fetch(replica.url + "/api/0/" + path + "/", {
    method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const teams = "organizations/acme/teams";
  const mine = "organizations/acme/members/me/teams/";
  const project = "projects/acme/shop/teams/";
  const projects = async () => (await fetch(server.url + "/internal/projects", { headers: session })).json();
  expect(await (await call(teams)).json()).toMatchObject([{ isMember: true, projects: [{ slug: "shop" }] }]);
  expect((await call(teams, "POST", { slug: "123" })).status).toBe(400);
  expect((await call(teams, "POST", { slug: "second" })).status).toBe(201);
  expect((await call(teams, "POST", { slug: "second" })).status).toBe(409);
  expect((await call(project + "second", "POST")).status).toBe(201);
  expect(await (await call(project.slice(0, -1))).json()).toHaveLength(2);
  expect((await call(mine + "second", "DELETE")).status).toBe(200);
  expect((await call(mine + "acme", "DELETE")).status).toBe(200);
  for (const open of [true, false]) {
    expect((await call("organizations/acme", "PUT", { openMembership: open })).status).toBe(200);
    for (const role of ["member", "admin", "manager", "owner"]) {
      await database.sql(`update members set role='${role}'`);
      const global = open || role === "manager" || role === "owner";
      expect(await projects(), role).toHaveLength(global ? 1 : 0);
      expect((await call("projects/acme/shop")).status).toBe(global ? 200 : 404);
      expect((await call(mine + "second", "POST")).status).toBe(global ? 201 : 403);
      if (global) expect((await call(mine + "second", "DELETE")).status).toBe(200);
    }
  }
  expect((await call("teams/acme/second", "PUT", { slug: "renamed" })).status).toBe(200);
  expect((await call("teams/acme/renamed", "DELETE")).status).toBe(204);
  expect(await projects()).toHaveLength(1);
});

test("team upgrade covers existing data and legacy writes during rollout", async ({ database }) => {
  const { readFile, readdir } = await import("node:fs/promises");
  const dir = new URL("../../internal/database/migrations/", import.meta.url);
  const files = (await readdir(dir)).filter(f => f.endsWith(".sql")).sort();
  const index = files.findIndex(f => f.endsWith("_teams.sql"));
  expect(index).toBeGreaterThan(0);
  for (const file of files.slice(0, index)) await database.sql(await readFile(new URL(file, dir), "utf8"));
  const legacy = (n: number) => database.sql(`insert into users(email,password_hash) values ('u${n}@example.com','unused');
    insert into members(organization_id,user_id,role) select id,${n},'admin' from organizations;
    insert into projects(organization_id,name,slug) select id,'P${n}','p${n}' from organizations`);
  await database.sql("insert into organizations(name,slug) values ('One','one'),('Two','two')");
  await legacy(1);
  await database.sql(await readFile(new URL(files[index]!, dir), "utf8"));
  await legacy(2);
  expect(await database.sql(`select count(*) from teams t join organizations o on o.id=t.organization_id
    join team_members tm on tm.team_id=t.id join members m on m.id=tm.member_id and m.organization_id=o.id
    join team_projects tp on tp.team_id=t.id join projects p on p.id=tp.project_id and p.organization_id=o.id
    where o.open_membership`)).toBe("8");
  expect(await database.sql("select count(*) from teams")).toBe("2");
});

test("manage a team and close membership from the browser", async ({ server, page, context }) => {
  const { logIn } = await import("../harness.ts");
  const cookie = await logIn(server, context);
  await createProject(server, { cookie });
  await page.goto(server.url + "/organizations/acme/teams");
  await page.getByLabel("Team slug").fill("front-end");
  await page.getByRole("button", { name: "Create team" }).click();
  await expect(page.getByRole("heading", { name: "#front-end" })).toBeVisible();
  await page.getByRole("button", { name: "Add Shop" }).click();
  await expect(page.getByRole("button", { name: "Remove Shop" })).toBeVisible();
  await page.goto(server.url + "/organizations/acme/projects/shop/settings");
  await expect(page.getByRole("button", { name: "Remove #front-end" })).toBeVisible();
  await page.getByRole("link", { name: "Organization", exact: true }).click();
  await page.getByLabel(/Open membership/).uncheck();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(async () => (await (await page.request.get(server.url + "/internal/session")).json()).member.openMembership).toBe(false);
});

test("mixed release hides projects, deployments and counts after the last grant is removed", async ({ server, database }) => {
  const session = await setUp(server);
  await createProject(server, session);
  await createProject(server, session, "", "Secret");
  const token = await createToken(server, session, ["project:releases", "project:admin", "org:write"]);
  const call = (path: string, method = "GET", body?: unknown) => fetch(server.url + "/api/0/" + path + "/", {
    method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const base = "organizations/acme/releases";
  expect((await call(base, "POST", { version: "shared", projects: ["shop", "secret"] })).status).toBe(201);
  for (const project of ["shop", "secret"]) {
    expect((await call(base + "/shared/deploys", "POST", { projects: [project], environment: project })).status).toBe(201);
  }
  expect((await call("organizations/acme", "PUT", { openMembership: false })).status).toBe(200);
  expect((await call("projects/acme/secret/teams/acme", "DELETE")).status).toBe(200);
  await database.sql("update members set role='member'");
  const visible = { projects: [{ slug: "shop" }], deployCount: 1, lastDeploy: { environment: "shop" } };
  expect(await (await call(base)).json()).toMatchObject([visible]);
  expect(await (await call(base + "/shared")).json()).toMatchObject(visible);
  expect(await (await call(base + "/shared/deploys")).json()).toMatchObject([{ environment: "shop" }]);
});

test("concurrent join, leave and deletion cannot restore a grant", async ({ server, database }) => {
  const session = await setUp(server);
  const replica = await Server.start(database);
  await createProject(server, session);
  const call = (host: Server, path: string, method: string) => fetch(host.url + "/internal/" + path, { headers: session, method });
  const changes = await Promise.all([
    call(server, "members/me/teams/acme", "POST"), call(replica, "members/me/teams/acme", "DELETE"), call(server, "teams/acme", "DELETE"),
  ]);
  expect(changes[2]!.status).toBe(204);
  for (const response of changes) expect([200, 201, 204, 404]).toContain(response.status);
  expect(await database.sql("select (select count(*) from team_members)+(select count(*) from team_projects)")).toBe("0");
  expect(await database.sql("select count(*) from projects")).toBe("1");
});

test("a replica from before teams can still create projects after migration", async ({ database }) => {
  // The last version before teams.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:e81b3e86706f8b2caa1757c3b783f6ac7c37f8c0" });
  const session = await setUp(old);
  await createProject(old, session);
  const current = await Server.start(database);
  await createProject(old, session, "", "Worker");
  const teams = await (await fetch(current.url + "/internal/teams", { headers: session })).json();
  expect(teams).toMatchObject([{ slug: "acme", isMember: true, projects: [{ slug: "shop" }, { slug: "worker" }] }]);
});

test("closed admins manage their own teams and grant visible projects to other teams", async ({ server, database }) => {
  const session = await setUp(server);
  await createProject(server, session);
  const call = (path: string, method: string, body?: unknown) => fetch(server.url + "/internal/" + path, { method, headers: session, body: JSON.stringify(body) });
  expect((await call("organization", "PUT", { openMembership: false })).status).toBe(200);
  await database.sql(`insert into users(email,password_hash) values ('other@example.com','unused');
    insert into members(organization_id,user_id,role) values (1,2,'member'); update members set role='admin' where id=1`);
  expect((await call("teams", "POST", { slug: "backend" })).status).toBe(201);
  expect((await call("members/2/teams/backend", "POST")).status).toBe(201);
  expect((await call("members/me/teams/backend", "DELETE")).status).toBe(200);
  expect((await call("members/2/teams/backend", "DELETE")).status).toBe(403);
  expect((await call("teams/backend", "PUT", { slug: "renamed" })).status).toBe(403);
  expect((await call("teams/backend", "DELETE")).status).toBe(403);
  expect((await call("projects/shop/teams/backend", "POST")).status).toBe(201);
  expect((await call("projects/shop/teams/backend", "DELETE")).status).toBe(403);
  expect((await call("projects/shop/teams/acme", "DELETE")).status).toBe(200);
  expect((await call("projects/shop", "GET")).status).toBe(404);
});

test("sharing a release does not share another project's uploaded files", async ({ server, database }) => {
  const { buildMinifiedApp, runCli } = await import("../sdks.ts");
  const session = await setUp(server);
  await createProject(server, session);
  await createProject(server, session, "", "Secret");
  const token = await createToken(server, session, ["project:releases", "project:admin"]);
  const upload = await runCli("2", { url: server.url, token, org: "acme", project: "secret" }, "sourcemaps", "upload", "--release", "shared", await buildMinifiedApp());
  expect(upload.code).toBe(0);
  const path = server.url + "/api/0/organizations/acme/releases/shared/";
  const headers = { authorization: `Bearer ${token}` };
  const files = async () => (await fetch(path + "files/", { headers })).json();
  const [file] = await files();
  expect(file.id).toBeTruthy();
  expect((await fetch(path, { headers, method: "PUT", body: JSON.stringify({ projects: ["shop"] }) })).status).toBe(200);
  await database.sql("update organizations set open_membership=false; update members set role='member'; delete from team_projects where project_id=2");
  expect((await fetch(path, { headers })).status).toBe(200);
  expect(await files()).toEqual([]);
  for (const method of ["GET", "DELETE"]) expect((await fetch(path + `files/${file.id}/`, { headers, method })).status).toBe(404);
});

test("team project creation and project list filters use the same grants", async ({ server, database }) => {
  const session = await setUp(server);
  await createProject(server, session);
  const token = await createToken(server, session, ["project:admin", "team:admin", "member:read"]);
  const headers = { authorization: `Bearer ${token}` };
  const api = (path: string, body?: object) => fetch(server.url + "/api/0/" + path, { headers, method: body ? "POST" : "GET", body: JSON.stringify(body) });
  expect((await api("organizations/acme/teams/", { slug: "mobile" })).status).toBe(201);
  expect((await api("teams/acme/mobile/projects/", { name: "Phone", slug: "phone" })).status).toBe(201);
  expect(await (await api("teams/acme/mobile/members/")).json()).toMatchObject([{ isMe: true }]);
  expect(await (await api("teams/acme/mobile/projects/")).json()).toMatchObject([{ slug: "phone" }]);
  const list = (query: string) => api("organizations/acme/projects/?query=" + query).then(response => response.json());
  expect(await list("team:mobile")).toMatchObject([{ slug: "phone", teams: [{ slug: "mobile" }] }]);
  expect(await list("!team:mobile")).toMatchObject([{ slug: "shop" }]);
  await database.sql("update organizations set open_membership=false; update members set role='member'; delete from team_members where team_id=2");
  expect(await list("team:mobile")).toEqual([]);
  expect(await list("!team:acme")).toEqual([]);
});

test("a member with no project sees how to get access without a join button", async ({ server, database, page, context }) => {
  const { logIn } = await import("../harness.ts");
  const cookie = await logIn(server, context);
  await createProject(server, { cookie });
  await database.sql("update members set role='member'; update organizations set open_membership=false");
  await page.goto(server.url + "/organizations/acme/teams");
  await page.getByRole("button", { name: "Leave #acme" }).click();
  await expect(page.getByRole("button", { name: "Leave #acme" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Join #acme" })).toHaveCount(0);
  await page.getByRole("link", { name: "Issues", exact: true }).click();
  await expect(page.getByRole("heading", { name: "No projects available" })).toBeVisible();
  await expect(page.getByText(/Ask a manager/)).toBeVisible();
  await page.goto(server.url + "/organizations/acme/projects/shop");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByText("Shop", { exact: true })).toHaveCount(0);
});

test("a bulk edit waiting for a membership change rechecks visibility before writing", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  expect((await post(dsnFor(project, server), envelope(newId(), "Wait for access"))).status).toBe(200);
  const [issue] = await listIssues(server, session);
  await database.sql("update members set role='member'; delete from team_members");
  // Authentication can still see open membership while this change is uncommitted.
  const close = database.sql("begin; update organizations set open_membership=false; select pg_sleep(2); commit");
  await expect.poll(() => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event='PgSleep'")).toBe("1");
  const response = await fetch(server.url + "/internal/issues", {
    method: "PATCH", headers: session, body: JSON.stringify({ ids: [issue!.id], status: "resolved" }),
  });
  await close;
  expect(response.status).toBe(404);
  expect(await database.sql("select status from issues")).toBe("unresolved");
});
