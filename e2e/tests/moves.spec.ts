import { envelope, newId, post } from "../corpus.ts";
import { createProject, createToken, docker, dsnFor, expect, listIssues, logIn, Server, setUp, test } from "../harness.ts";

const sample = (name: string) => envelope(newId(), name).replace(/}\n$/, `,"fingerprint":["${name}"],"tags":{"kind":"${name}"}}\n`);

test("merge, split by fingerprint, and delete from the issue list", async ({ server, context, page, database }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  for (const name of ["Coffee", "Tea"]) await post(dsn, sample(name));
  const original = await listIssues(server, session);
  await page.goto(`${server.url}/issues`);
  const all = page.getByRole("checkbox", { name: "Select all" });
  await all.check();
  page.once("dialog", dialog => dialog.dismiss());
  await page.getByRole("button", { name: "Merge" }).click();
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(3);
  page.on("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Merge" }).click();
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
  await expect.poll(() => database.sql("select count(*) from issues")).toBe("1");
  await page.reload();
  await expect(page.getByRole("img", { name: /2 events in 24 hours/ })).toBeVisible();
  for (const name of ["Coffee", "Tea"]) {
    expect((await listIssues(server, session, `query=kind:${name}`))[0]?.id).toBe(original[1]!.id);
    await post(dsn, sample(name));
  }
  expect((await listIssues(server, session)).map(i => i.event_count)).toEqual([4]);
  await page.getByRole("table").getByRole("link").first().click();
  await page.getByLabel("Assign to", { exact: true }).selectOption({ label: "#acme" });
  await expect(page.getByText("Assigned to #acme", { exact: true })).toBeVisible();
  await page.getByText("Fingerprints", { exact: true }).click();
  await page.setViewportSize({ width: 360, height: 640 });
  const hashes = page.locator("details").filter({ hasText: "Fingerprints" }).getByRole("checkbox");
  await expect(hashes).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await hashes.first().check();
  await page.getByRole("button", { name: "Unmerge" }).click();
  await expect.poll(async () => (await listIssues(server, session)).map(i => i.event_count)).toEqual([2, 2]);
  await expect.poll(() => database.sql("select count(*) from issue_moves")).toBe("0");
  expect(await listIssues(server, session, "query=is:unassigned")).toHaveLength(1);
  expect(await listIssues(server, session, "query=assigned:my_teams")).toHaveLength(1);
  for (const name of ["Coffee", "Tea"]) expect((await listIssues(server, session, `query=kind:${name}`)).map(i => i.title)).toEqual([name]);
  await page.goto(`${server.url}/issues`);
  await expect(page.getByRole("img", { name: /2 events in 24 hours/ })).toHaveCount(2);
  await all.check();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("No unresolved issues")).toBeVisible();
  await post(dsn, sample("Tea"));
  const fresh = await listIssues(server, session);
  expect(fresh.map(i => i.event_count)).toEqual([1]);
  expect(original.map(i => i.id)).not.toContain(fresh[0]!.id);
});

test("two replicas keep accepting events across routing changes and a worker crash", { tag: "@alone" }, async ({ server, database }) => {
  test.setTimeout(150_000);
  const session = await setUp(server);
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  for (const name of ["Coffee", "Tea"]) await post(dsn, sample(name));
  const [child, parent] = await listIssues(server, session);
  await database.sql(`insert into events (day,project_id,event_id,issue_id,received_at,data,grouping_hash)
    select day,project_id,gen_random_uuid(),issue_id,received_at,data,grouping_hash from events cross join generate_series(1,100000) where issue_id=${child!.id};
    update issues set event_count=100001 where id=${child!.id}; analyze events`);
  const token = await createToken(server, session, ["event:write"]);
  const path = `/api/0/organizations/acme/issues/?id=${parent!.id}&id=${child!.id}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  expect((await fetch(server.url + path, { method: "DELETE", headers })).status).toBe(403);
  const second = await Server.start(database);
  try {
    // Establish the HTTP connections before timing ingestion.
    await Promise.all(Array.from({ length: 64 }, async (_, i) => {
      const response = await fetch(`${i % 2 ? server.url : second.url}/healthz`);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }));
    let worst = 0;
    async function traffic() {
      for (let round = 0; round < 16; round++) {
        const start = Date.now();
        const results = await Promise.all(Array.from({ length: 64 }, (_, i) => post(dsnFor(project, i % 2 ? server : second), sample(i % 4 < 2 ? "Tea" : "Coffee"))));
        await Promise.all(results.map(r => r.arrayBuffer()));
        worst = Math.max(worst, Date.now() - start);
        expect(new Set(results.map(r => r.status))).toEqual(new Set([200]));
      }
    }
    const [response] = await Promise.all([fetch(server.url + path, { method: "PUT", headers, body: '{"merge":true}' }), traffic()]);
    expect(await response.json()).toMatchObject({ merge: parent!.id });
    console.log("Slowest round of 64 during merge, ms:", worst);
    expect(worst).toBeLessThan(2000);
    await expect.poll(() => database.sql(`select count(*) between 1 and 100000 from events where issue_id=${child!.id}`)).toBe("t");
    // The old addresses open the survivor while its events still move.
    const survivor = async () => {
      for (const old of [child!.id, child!.shortId]) {
        const response = await fetch(`${server.url}/internal/issues/${old}`, { headers: session });
        expect(await response.json()).toMatchObject({ id: parent!.id, shortId: parent!.shortId });
      }
    };
    await survivor();
    await Promise.all([server.kill(), second.kill()]);
    for (const replica of [server, second]) {
      await docker("start", replica.container);
      await replica.ready();
    }
    const idle = () => expect.poll(() => database.sql("select count(*) from issue_moves"), { timeout: 60000 }).toBe("0");
    await idle();
    await survivor();
    expect(await database.sql("select count(*),count(distinct issue_id) from events")).toBe("101026|1");
    const hashes = `${server.url}/internal/issues/${parent!.id}/hashes`;
    const fingerprints: { id: string; count: number }[] = (await (await fetch(hashes, { headers: session })).json()).fingerprints;
    const hash = fingerprints.find(h => h.count === 513)!;
    const [split] = await Promise.all([fetch(`${hashes}?id=${hash.id}`, { method: "PUT", headers: session }), traffic()]);
    expect(split.status).toBe(202);
    // Keep both fingerprints hot through the final summary update. The
    // worker must finish before the clients stop, even with queued writers.
    let sending = true;
    const accepted = { Coffee: 0, Tea: 0 };
    const clients = Array.from({ length: 16 }, async (_, i) => {
      const target = dsnFor(project, i % 2 ? server : second);
      const name = i % 4 < 2 ? "Tea" : "Coffee";
      while (sending) {
        const result = await post(target, sample(name));
        await result.arrayBuffer();
        expect(result.status).toBe(200);
        accepted[name]++;
      }
    });
    try {
      await idle();
    } finally {
      sending = false;
      await Promise.all(clients);
      console.log("Accepted during split:", accepted);
    }
    expect(await database.sql("select count(*),count(distinct issue_id) from events")).toBe(`${102050 + accepted.Coffee + accepted.Tea}|2`);
    expect(await database.sql(`select i.title from issues i join events e on e.issue_id=i.id
      group by i.id having i.first_seen=min(e.received_at) and i.last_seen=max(e.received_at) and i.event_count=count(*)
      and bool_and(e.search_tags @> jsonb_build_array(jsonb_build_object('key','kind','value',i.title))) order by 1`)).toBe("Coffee\nTea");
    const counts = () => database.sql("select count(*) from issues i where event_count <> (select count(*) from events e where e.issue_id=i.id)");
    expect(await counts()).toBe("0");
    const admin = await createToken(server, session, ["event:admin"]);
    // Coffee stays live in the same project across the deletion boundary.
    // After commit Tea must start a new issue while 100k old events drain.
    const [deleted, during] = await Promise.all([
      fetch(`${server.url}/api/0/organizations/acme/issues/?id=${parent!.id}`, { method: "DELETE", headers: { authorization: `Bearer ${admin}` } }),
      Promise.all(Array.from({ length: 64 }, (_, i) => post(dsnFor(project, i % 2 ? server : second), sample("Coffee")))),
    ]);
    expect(new Set(during.map(r => r.status))).toEqual(new Set([200]));
    expect(deleted.status).toBe(200);
    await traffic();
    await idle();
    expect(await counts()).toBe("0");
    expect(await database.sql(`select count(*) from events where issue_id=${parent!.id}`)).toBe("0");
    expect(await database.sql("select title,event_count from issues order by title")).toBe(`Coffee|${1601 + accepted.Coffee}\nTea|512`);
    expect(await database.sql("select count(*) from events e join issue_hashes h on h.project_id=e.project_id and h.hash=e.grouping_hash where h.issue_id<>e.issue_id")).toBe("0");
    // A deadlock loses nothing, but it stops ingestion for one second.
    for (const replica of [server, second]) expect(await replica.logs()).not.toMatch(/deadlock/);
  } finally {
    await docker("rm", "-f", second.container);
  }
});

test("legacy events keep their original fingerprint through merge, split and deletion", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  for (const name of ["Coffee", "Tea"]) await post(dsn, sample(name));
  const [child, parent] = await listIssues(server, session);
  const legacy = await database.sql(`update events set grouping_hash=null; select replace(fingerprint::text,'-','') from issues where id=${parent!.id}`);
  expect(legacy).toHaveLength(32);
  const token = await createToken(server, session, ["event:admin"]);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const url = `${server.url}/api/0/organizations/acme/issues/`;
  const hashes = `${url}${parent!.id}/hashes/`;
  const idle = () => expect.poll(() => database.sql("select count(*) from issue_moves")).toBe("0");
  const result = await fetch(`${url}?id=${child!.id}&id=${parent!.id}`, { method: "PUT", headers, body: '{"merge":1}' });
  expect(result.status).toBe(200);
  await idle();
  expect(await (await fetch(hashes, { headers })).json()).toContainEqual({ id: legacy, count: 1 });
  expect((await fetch(`${hashes}?id=${legacy}`, { method: "PUT", headers })).status).toBe(202);
  await idle();
  const split = (await listIssues(server, session)).find(i => i.id !== parent!.id)!;
  expect(split.title).toBe("Coffee");
  expect((await fetch(`${url}${split.id}/`, { method: "DELETE", headers })).status).toBe(204);
  await post(dsn, sample("Coffee"));
  const fresh = (await listIssues(server, session)).find(i => i.title === "Coffee")!;
  expect([parent!.id, child!.id, split.id]).not.toContain(fresh.id);
});

test("a bulk request cannot merge projects or delete another organization's issues", async ({ server }) => {
  const session = await setUp(server);
  for (const name of ["Shop", "Checkout"]) await post(dsnFor(await createProject(server, session, "", name), server), sample(name));
  const ids = (await listIssues(server, session)).map(i => `id=${i.id}`).join("&");
  const token = await createToken(server, session, ["event:admin"]);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const org = `${server.url}/api/0/organizations/`;
  expect((await fetch(`${org}acme/issues/?${ids}`, { headers, method: "PUT", body: '{"merge":true}' })).status).toBe(400);
  expect((await fetch(`${org}other/issues/?${ids}`, { headers, method: "DELETE" })).status).toBe(404);
  expect((await fetch(`${org}acme/issues/?${ids}&id=999999`, { headers, method: "DELETE" })).status).toBe(404);
  expect((await fetch(`${org}acme/issues/`, { headers, method: "DELETE" })).status).toBe(400);
  expect(await listIssues(server, session)).toHaveLength(2);
});

test("the published writer follows a merged literal fingerprint during a rolling upgrade", async ({ database }) => {
  const old = await Server.start(database, { image: process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:main" });
  const session = await setUp(old);
  const project = await createProject(old, session);
  for (const name of ["Coffee", "Tea"]) expect((await post(dsnFor(project, old), sample(name))).status).toBe(200);
  const server = await Server.start(database);
  const [child, parent] = await listIssues(server, session);
  const response = await fetch(`${server.url}/internal/issues?id=${child!.id}&id=${parent!.id}`, {
    method: "PUT", headers: session, body: '{"merge":true}',
  });
  expect(response.status).toBe(200);
  const results = await Promise.all([old, server].map(replica => post(dsnFor(project, replica), sample("Tea"))));
  expect(results.map(r => r.status)).toEqual([200, 200]);
  await expect.poll(() => database.sql("select count(*) from issue_moves")).toBe("0");
  expect(await listIssues(server, session)).toMatchObject([{ id: parent!.id, event_count: 4 }]);
  expect(await database.sql(`select count(*) from events where issue_id=${parent!.id}`)).toBe("4");
});

test("project deletion takes over an unfinished issue move", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const other = await createProject(server, session, "go", "Worker");
  for (const name of ["Coffee", "Tea"]) await post(dsnFor(project, server), sample(name));
  const [child, parent] = await listIssues(server, session);
  const blocker = database.sql(`begin; set application_name = 'pause_move';
    select event_id from events where issue_id=${child!.id} for update;
    select pg_sleep(60); rollback`).catch(() => undefined);
  const holding = "from pg_stat_activity where datname=current_database() and application_name='pause_move' and wait_event='PgSleep'";
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    const result = await fetch(`${server.url}/internal/issues?id=${child!.id}&id=${parent!.id}`, {
      method: "PUT", headers: session, body: '{"merge":true}',
    });
    expect(result.status).toBe(200);
    const remove = await fetch(`${server.url}/internal/projects/shop`, { method: "DELETE", headers: session, body: '{"name":"Shop"}' });
    expect(remove.status).toBe(204);
    expect(await database.sql("select count(*) from issue_moves")).toBe("1");
    expect((await fetch(`${server.url}/internal/issues/${parent!.id}/hashes`, { headers: session })).status).toBe(404);
    expect((await post(dsnFor(other, server), sample("Coffee"))).status).toBe(200);
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await blocker;
  }
  await expect.poll(() => database.sql("select count(*) from projects")).toBe("1");
  expect(await database.sql("select count(*) from issue_moves")).toBe("0");
  for (const table of ["issues", "issue_hashes", "events"]) expect(await database.sql(`select count(*) from ${table}`)).toBe("1");
  expect(await listIssues(server, session)).toMatchObject([{ project: { slug: other.slug }, event_count: 1 }]);
});

test("a short writer delays a merge, a long one returns a conflict and permits status and ingestion", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  for (const name of ["Coffee", "Tea", "Water"]) await post(dsn, sample(name));
  const [water, tea, coffee] = await listIssues(server, session);
  const token = await createToken(server, session, ["event:write"]);
  const put = (ids: number[], body: object) => fetch(`${server.url}/api/0/projects/acme/shop/issues/?id=${ids.join("&id=")}`, {
    method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_issues' and wait_event='PgSleep'";
  async function withWriter(seconds: number, run: () => Promise<void>) {
    const writer = database.sql(`begin; set application_name='hold_issues'; lock table issues in row exclusive mode; select pg_sleep(${seconds}); rollback`).catch(() => undefined);
    try {
      await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
      await run();
    } finally {
      await database.sql(`select pg_terminate_backend(pid) ${holding}`);
      await writer;
    }
  }
  await withWriter(0.85, async () => {
    const result = await put([coffee!.id, tea!.id], { merge: true });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ merge: coffee!.id });
  });
  await expect.poll(() => database.sql("select count(*) from issue_moves")).toBe("0");
  await withWriter(30, async () => {
    expect((await put([water!.id], { status: "ignored" })).status).toBe(200);
    expect(await database.sql(`select status from issues where id=${water!.id}`)).toBe("ignored");
    const before = await database.sql("select hash,issue_id from issue_hashes order by hash");
    const merge = put([coffee!.id, water!.id], { merge: true });
    await expect.poll(() => database.sql("select count(*) from pg_locks where relation='issues'::regclass and not granted and mode='ShareRowExclusiveLock'"), { intervals: [30] }).toBe("1");
    expect((await post(dsn, sample("Tea"))).status).toBe(200);
    expect(await database.sql(`select count(*) ${holding}`)).toBe("1");
    const result = await merge;
    expect(result.status).toBe(409);
    expect((await result.json()).detail).toMatch(/try again/i);
    expect(await database.sql("select hash,issue_id from issue_hashes order by hash")).toBe(before);
    expect(await database.sql("select count(*) from issue_moves")).toBe("0");
    expect(await database.sql("select event_count from issues order by id")).toBe("3\n1");
  });
});

test("moves and project deletion give way to a long lock, report no error, and then finish", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const other = await createProject(server, session, "", "Old shop");
  for (const name of ["Coffee", "Tea"]) await post(dsnFor(project, server), sample(name));
  await post(dsnFor(other, server), sample("Milk"));
  // The cleanup of expired events takes this lock.
  const lock = database.sql("begin; lock table issues, events in access exclusive mode; select pg_sleep(4); commit");
  await expect.poll(() => database.sql("select count(*) from pg_locks where relation = 'events'::regclass and mode = 'AccessExclusiveLock' and granted")).toBe("1");
  await database.sql(`update projects set deleting_at = now() where slug = '${other.slug}'`);
  await lock;
  await expect.poll(() => database.sql("select count(*) from projects")).toBe("1");
  const token = await createToken(server, session, ["event:write"]);
  const ids = (await listIssues(server, session)).map(({ id }) => `id=${id}`).join("&");
  const merged = await fetch(`${server.url}/api/0/organizations/acme/issues/?${ids}`, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: '{"merge":1}',
  });
  expect(merged.status, await merged.text()).toBe(200);
  await expect.poll(() => database.sql("select count(*) from issues")).toBe("1");
  expect(await server.logs()).not.toContain("ERROR");
});

test("page through 2,000 fingerprints and split a selection across pages", async ({ server, database, context, page }) => {
  test.setTimeout(120_000);
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  await post(dsn, sample("Coffee"));
  const [issue] = await listIssues(server, session);
  await database.sql(`insert into issue_hashes(project_id,hash,issue_id) select 1,gen_random_uuid(),${issue!.id} from generate_series(1,1999);
    insert into events(day,project_id,event_id,issue_id,received_at,data,grouping_hash)
    select e.day,e.project_id,gen_random_uuid(),e.issue_id,e.received_at,e.data,h.hash from events e cross join issue_hashes h cross join generate_series(1,50) n
    where h.hash<>e.grouping_hash or n>1;
    update issues set event_count=100000; analyze events`);
  const token = await createToken(server, session, ["event:read"]);
  const url = `${server.url}/api/0/organizations/acme/issues/${issue!.id}/hashes/`;
  const start = Date.now();
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const first: { id: string; count: number }[] = await response.json();
  console.log("Fingerprint GET, 100000 events / 2000 groups, ms:", Date.now() - start);
  expect(first).toHaveLength(50);
  expect(first.every(h => h.count === 50)).toBe(true);
  expect(response.headers.get("link")).toContain(`after=${first.at(-1)!.id}`);
  await page.goto(`${server.url}/issues/${issue!.id}`);
  await page.getByText("Fingerprints", { exact: true }).click();
  const panel = page.locator("details").filter({ hasText: "Fingerprints" });
  const boxes = panel.getByRole("checkbox");
  await expect(boxes).toHaveCount(50);
  await boxes.first().check();
  await panel.getByRole("button", { name: "Next" }).click();
  await expect(panel.getByText(first[0]!.id)).toHaveCount(0);
  await boxes.first().check();
  await panel.getByRole("button", { name: "Previous" }).click();
  await expect(panel.getByText(first[0]!.id)).toBeVisible();
  await expect(boxes.first()).toBeChecked();
  page.once("dialog", dialog => dialog.accept());
  const result = page.waitForResponse(r => r.request().method() === "PUT" && r.url().includes("/hashes?"));
  await panel.getByRole("button", { name: "Unmerge" }).click();
  const split = await result;
  expect(split.status()).toBe(202);
  console.log("Fingerprint PUT, 100000 events / 2000 groups, ms:", split.request().timing().responseStart);
  await expect.poll(() => database.sql("select count(*) from issue_moves"), { timeout: 60000 }).toBe("0");
  expect(await database.sql("select event_count from issues order by id")).toBe("99900\n100");
});
