import { runSdk } from "../sdks.ts";
import { newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, listIssues, logIn, Server, setUp, test } from "../harness.ts";

function event(release?: string, message = "Checkout failed") {
  const event_id = newId();
  return `{"event_id":"${event_id}"}\n{"type":"event"}\n${JSON.stringify({ event_id, message, release })}\n`;
}

test("release choices work on a phone, by keyboard and in bulk", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  await post(dsn, event("shop@1.0"));
  await post(dsn, event("shop@2.0", "Login failed"));
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`${server.url}/issues`);
  await page.getByRole("checkbox", { name: "Select all" }).check();
  const choice = page.getByRole("combobox", { name: "Resolve in release" });
  await choice.selectOption({ label: "Current release" });
  await page.getByRole("button", { name: "Apply" }).press("Enter");
  await expect(page.getByRole("status")).toHaveText("Resolved 2 issues");
  await page.goto(`${server.url}/issues?status=resolved`);
  await page.getByRole("link", { name: "Checkout failed" }).click();
  await expect(page.getByText("Resolved in shop@2.0")).toBeVisible();
  await page.getByRole("button", { name: "Reopen" }).click();
  await choice.selectOption({ label: "Named release" });
  await page.getByRole("textbox", { name: "Release version" }).fill("shop@1.0");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("Resolved in shop@1.0")).toBeVisible();
  await post(dsn, event("shop@2.0"));
  await page.reload();
  await expect(page.getByText(/^Regression/)).toBeVisible();
});

test("the next release regresses across replicas after restart", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  await post(dsn, event());
  const [issue] = await listIssues(server, session);
  const token = await createToken(server, session, ["event:write", "event:read"]);
  const url = () => `${server.url}/api/0/issues/${issue!.id}/`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const resolve = (statusDetails: object) => fetch(url(), { method: "PUT", headers, body: JSON.stringify({ status: "resolved", statusDetails }) });
  const read = async () => (await fetch(url(), { headers })).json();
  for (const details of [{ inRelease: "latest" }, { inNextRelease: true }, { inRelease: "unknown" }]) {
    expect((await resolve(details)).status).toBe(400);
  }
  await post(dsn, event("shop@2.0+9", "Another issue"));
  await post(dsn, event("shop@1.0"));
  expect((await resolve({ inNextRelease: true })).status).toBe(200);
  expect(await read()).toMatchObject({ statusDetails: { inRelease: "shop@2.0+9" } });
  await post(dsn, event("shop@1.0"));
  await post(dsn, event());
  expect(await read()).toMatchObject({ statusDetails: { inRelease: "shop@2.0+9" } });
  await post(dsn, event("shop@2.0+10", "Another issue"));
  await server.kill();
  await server.restart();
  expect(await read()).toMatchObject({ statusDetails: { inRelease: "shop@2.0+9" } });
  const peer = await Server.start(database);
  try {
    await Promise.all([post(dsnFor(project, server), event("shop@1.0")), post(dsnFor(project, peer), event("shop@2.0+9"))]);
    expect(await read()).toMatchObject({ status: "resolved" });
    await Promise.all([post(dsnFor(project, peer), event("shop@2.0+10")), post(dsnFor(project, server), event("shop@1.0"))]);
    expect(await read()).toMatchObject({ status: "unresolved", statusDetails: {} });
  } finally {
    await peer.kill();
  }
});

test("release precedence and fuzzed ordering laws", async ({ database, server }) => {
  await server.ready();
  for (const [a, b, sign] of [
    ["ios@1.10", "ios@1.9", 1], ["x@2", "y@2.0.0", 0], ["x@1.0.0.1", "x@1", 1],
    ["x@2-rc", "x@2", -1], ["x@1+99", "x@1+101", -1], ["x@1+abc", "x@1+def", -1],
    ["x@1.0-a2", "x@1.0a2", 0], ["x@1.0a2", "x@1.0a1", 1], ["x@1+01", "x@1+1", 0],
  ] as const) {
    expect(await database.sql(`select case when a=b then 0 when a<b then -1 when a>b then 1 end from (select release_key('${a}') collate "C" a, release_key('${b}') collate "C" b) k`)).toBe(String(sign));
  }
  for (const raw of ["1.2.3", "app@abcdef123456", "app@9223372036854775808", "app@v1", "app@1-01", "app@1.2.3.4.5"]) {
    expect(await database.sql(`select release_key('${raw}') is null`)).toBe("t");
  }
  // Mutate valid prefixes as well as arbitrary bytes. NULL means date order.
  expect(await database.sql(`with samples as materialized (
    select n, coalesce(release_key('app@' || (random()*9)::int || (array['.', '+', '-', '@', 'a', ''])[1+floor(random()*6)::int] ||
      left(md5(random()::text), floor(random()*32)::int)), '') collate "C" k from generate_series(1,9000) n
  ), triples as (select k a, lead(k) over w b, lead(k,2) over w c from samples window w as (order by n))
  select count(*) from triples where c is not null and ((a<=b and b<=c and a>c) or (a<b)<>(b>a) or not (a=b or a<b or a>b))`)).toBe("0");
});

test("single-project guard, mixed releases and plain resolution", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  const other = dsnFor(await createProject(server, { cookie }, "", "Other"), server);
  await post(dsn, event("shop@5"));
  await post(other, event("private", "Other issue"));
  await page.goto(`${server.url}/issues`);
  await page.getByRole("checkbox", { name: "Select all" }).check();
  await expect(page.getByText("Choose one project to resolve in a release.")).toBeVisible();
  const ids = (await listIssues(server, { cookie })).map(i => i.id);
  const change = (ids: number[], inRelease?: string) => fetch(`${server.url}/internal/issues`, {
    method: "PATCH", headers: { cookie }, body: JSON.stringify({ ids, status: "resolved", statusDetails: { inRelease } }),
  });
  expect((await change(ids, "latest")).status).toBe(400);
  const first = [ids[1]!];
  expect((await change(first, "private")).status).toBe(400);
  expect(await listIssues(server, { cookie })).toHaveLength(2);
  expect((await change(first, "latest")).status).toBe(204);
  await post(dsn, event("shop@4"));
  await post(dsn, event());
  expect(await listIssues(server, { cookie }, "status=resolved")).toMatchObject([{ event_count: 3 }]);
  await post(dsn, event("build-hash"));
  expect(await listIssues(server, { cookie })).toHaveLength(2);
  expect((await change(first, "build-hash")).status).toBe(204);
  expect((await change(first)).status).toBe(204);
  await post(dsn, event());
  expect(await listIssues(server, { cookie })).toHaveLength(2);
});

test("the published writer reopens and clears a release fix", async ({ database }) => {
  const old = await Server.start(database, { image: process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:main" });
  const session = await setUp(old);
  const project = await createProject(old, session);
  const literal = () => event("shop@1").replace(/}\n$/, ',"fingerprint":["fixed"]}\n');
  await post(dsnFor(project, old), literal());
  const server = await Server.start(database);
  const [issue] = await listIssues(server, session);
  expect((await fetch(`${server.url}/internal/issues`, {
    method: "PATCH", headers: session, body: JSON.stringify({ ids: [issue!.id], status: "resolved", statusDetails: { inNextRelease: true } }),
  })).status).toBe(204);
  await post(dsnFor(project, old), literal());
  expect(await listIssues(server, session)).toMatchObject([{ id: issue!.id, status: "unresolved", event_count: 2 }]);
  expect(await database.sql("select count(*) from issue_resolutions")).toBe("0");
});

test("the SDK release stays resolved for Next but regresses for Current", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  await runSdk("python", "crash", dsn);
  await page.goto(`${server.url}/issues`);
  await page.getByRole("link", { name: /Invoice has no lines/ }).click();
  const choice = page.getByRole("combobox", { name: "Resolve in release" });
  await choice.selectOption({ label: "Next release" });
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("Resolved in the next release")).toBeVisible();
  await runSdk("python", "crash", dsn);
  await page.reload();
  await expect(page.getByText("2 events", { exact: true })).toBeVisible();
  await expect(page.getByText("Resolved in the next release")).toBeVisible();
  await page.getByRole("button", { name: "Reopen" }).click();
  await choice.selectOption({ label: "Current release" });
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("Resolved in billing@2.0.1")).toBeVisible();
  await runSdk("python", "crash", dsn);
  await page.reload();
  await expect(page.getByText("3 events", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Regression/)).toBeVisible();
});

test("mixed projects sample the last three and ten releases before comparing versions", async ({ server }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  await post(dsn, event("shop@7"));
  const [issue] = await listIssues(server, session);
  const fix = async () => {
    const result = await fetch(`${server.url}/internal/issues`, {
      method: "PATCH", headers: session, body: JSON.stringify({ ids: [issue!.id], status: "resolved", statusDetails: { inRelease: "shop@7" } }),
    });
    expect(result.status).toBe(204);
  };
  await fix();
  await post(dsn, event("shop@6"));
  await post(dsn, event("sha1", "Another issue"));
  await post(dsn, event("sha2", "Another issue"));
  await post(dsn, event("shop@6"));
  expect(await listIssues(server, session, "status=resolved")).toMatchObject([{ event_count: 3 }]);
  await post(dsn, event("sha3", "Another issue"));
  await post(dsn, event("shop@6"));
  expect(await listIssues(server, session, "status=resolved")).toEqual([]);
  for (let n = 4; n <= 10; n++) await post(dsn, event(`sha${n}`, "Another issue"));
  await fix();
  await post(dsn, event("shop@5"));
  expect(await listIssues(server, session, "status=resolved")).toEqual([]);
  await fix();
  await post(dsn, event("shop@4", "Another issue"));
  await post(dsn, event("shop@3"));
  expect(await listIssues(server, session, "status=resolved")).toMatchObject([{ event_count: 6 }]);
});

test("merge keeps the survivor's fix and split preserves it on both issues", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  await post(dsn, event("app@1", "First"));
  await post(dsn, event("app@2", "Second"));
  const [child, parent] = await listIssues(server, session);
  const url = `${server.url}/api/0/organizations/acme/issues/`;
  const write = await createToken(server, session, ["event:write"]);
  const read = await createToken(server, session, ["event:read"]);
  const put = (path: string, body: object, token = write) => fetch(url + path, {
    method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const fixed = (inRelease: string) => ({ status: "resolved", statusDetails: { inRelease } });
  expect((await put(`${parent!.id}/`, fixed("latest"), read)).status).toBe(403);
  expect((await put(`${parent!.id}/`, fixed("latest"))).status).toBe(200);
  expect((await put(`${child!.id}/`, fixed("app@1"))).status).toBe(200);
  expect((await put(`?id=${child!.id}&id=${parent!.id}`, { merge: true })).status).toBe(200);
  const idle = () => expect.poll(() => database.sql("select count(*) from issue_moves")).toBe("0");
  await idle();
  await post(dsn, event("app@1", "Second"));
  const resolved = () => listIssues(server, session, "status=resolved");
  expect(await resolved()).toMatchObject([{ id: parent!.id, ...fixed("app@2") }]);
  const path = `${parent!.id}/hashes/`;
  const hashes = await (await fetch(url + path, { headers: { authorization: `Bearer ${read}` } })).json();
  expect((await put(`${path}?id=${hashes[0].id}`, {})).status).toBe(202);
  await idle();
  expect(await resolved()).toMatchObject([fixed("app@2"), fixed("app@2")]);
});

test("release resolution skips missing, duplicate and out-of-scope IDs", async ({ server }) => {
  const session = await setUp(server);
  const shop = await createProject(server, session);
  const other = await createProject(server, session, "", "Other");
  await post(dsnFor(shop, server), event("shop@1"));
  await post(dsnFor(other, server), event("other@1", "Other issue"));
  const issues = await listIssues(server, session);
  const id = issues.find(i => i.project.slug === shop.slug)!.id;
  const outside = issues.find(i => i.project.slug === other.slug)!.id;
  const body = { status: "resolved", statusDetails: { inRelease: "latest" } };
  const patch = (ids: number[]) => fetch(`${server.url}/internal/issues`, {
    method: "PATCH", headers: session, body: JSON.stringify({ ...body, ids }),
  });
  expect((await patch([999999])).status).toBe(404);
  expect((await patch([id, 999999, id])).status).toBe(204);
  expect(await listIssues(server, session, "status=resolved")).toMatchObject([{ id, statusDetails: { inRelease: "shop@1" } }]);

  const token = await createToken(server, session, ["event:write"]);
  const put = (ids: number[]) => fetch(`${server.url}/api/0/projects/acme/${shop.slug}/issues/?id=${ids.join("&id=")}`, {
    method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ status: "resolved", statusDetails: { inNextRelease: true } }),
  });
  expect((await put([outside, 999999])).status).toBe(404);
  expect((await put([outside, id, 999999, id])).status).toBe(200);
  expect(await listIssues(server, session, "status=resolved")).toMatchObject([{ id, statusDetails: { inNextRelease: true } }]);
  expect(await listIssues(server, session)).toMatchObject([{ id: outside, status: "unresolved" }]);
});

for (const [older, fixed] of [["shop@1", "shop@2"], ["build-a", "build-b"]] as const) {
  test(`current and named fixes reopen on ${fixed} itself`, async ({ server }) => {
    const session = await setUp(server);
    const dsn = dsnFor(await createProject(server, session), server);
    await post(dsn, event(older));
    await post(dsn, event(fixed));
    const [issue] = await listIssues(server, session);
    for (const inRelease of ["latest", fixed]) {
      expect((await fetch(`${server.url}/internal/issues`, {
        method: "PATCH", headers: session, body: JSON.stringify({ ids: [issue!.id], status: "resolved", statusDetails: { inRelease } }),
      })).status).toBe(204);
      await post(dsn, event());
      await post(dsn, event(older));
      expect(await listIssues(server, session, "status=resolved")).toMatchObject([{ id: issue!.id }]);
      await post(dsn, event(fixed));
      expect(await listIssues(server, session)).toMatchObject([{ id: issue!.id, regressed_at: expect.any(String) }]);
    }
  });
}

test("date-based next release uses each issue's last observation, then the project fallback", async ({ server }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  await post(dsn, event("a", "First"));
  await post(dsn, event("b", "Second"));
  await post(dsn, event("b", "First"));
  await post(dsn, event("a", "First"));
  await post(dsn, event(undefined, "First"));
  await post(dsn, event(undefined, "Third"));
  const ids = (await listIssues(server, session)).map(i => i.id);
  const token = await createToken(server, session, ["event:write"]);
  const headers = { authorization: `Bearer ${token}` };
  const url = `${server.url}/api/0/organizations/acme/issues/`;
  expect((await fetch(`${url}?id=${ids.join("&id=")}`, {
    method: "PUT", headers, body: JSON.stringify({ status: "resolved", statusDetails: { inNextRelease: true } }),
  })).status).toBe(200);
  const details = async (id: number) => (await (await fetch(`${url}${id}/`, { headers })).json()).statusDetails;
  expect(await details(ids[1]!)).toMatchObject({ inRelease: "b" });
  expect(await details(ids[0]!)).toMatchObject({ inNextRelease: true });
  for (const title of ["First", "Second", "Third"]) await post(dsn, event("b", title));
  expect(await listIssues(server, session)).toMatchObject([{ title: "First" }]);
  for (const title of ["Second", "Third"]) await post(dsn, event("c", title));
  expect(await listIssues(server, session)).toHaveLength(3);
});
