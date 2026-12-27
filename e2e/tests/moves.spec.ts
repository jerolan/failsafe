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
  for (const name of ["Coffee", "Tea"]) {
    expect((await listIssues(server, session, `query=kind:${name}`))[0]?.id).toBe(original[1]!.id);
    await post(dsn, sample(name));
  }
  expect((await listIssues(server, session)).map(i => i.event_count)).toEqual([4]);
  await page.getByRole("table").getByRole("link").first().click();
  await page.getByText("Fingerprints", { exact: true }).click();
  const hashes = page.locator("details").filter({ hasText: "Fingerprints" }).getByRole("checkbox");
  await expect(hashes).toHaveCount(2);
  await hashes.first().check();
  await page.getByRole("button", { name: "Unmerge" }).click();
  await expect.poll(async () => (await listIssues(server, session)).map(i => i.event_count)).toEqual([2, 2]);
  await expect.poll(() => database.sql("select count(*) from issue_moves")).toBe("0");
  for (const name of ["Coffee", "Tea"]) expect((await listIssues(server, session, `query=kind:${name}`)).map(i => i.title)).toEqual([name]);
  await page.goto(`${server.url}/issues`);
  await all.check();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("No unresolved issues")).toBeVisible();
  await post(dsn, sample("Tea"));
  const fresh = await listIssues(server, session);
  expect(fresh.map(i => i.event_count)).toEqual([1]);
  expect(original.map(i => i.id)).not.toContain(fresh[0]!.id);
});

test("two replicas keep accepting events across routing changes and a worker crash", async ({ server, database }) => {
  test.setTimeout(150_000);
  const session = await setUp(server);
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  for (const name of ["Coffee", "Tea"]) await post(dsn, sample(name));
  const [child, parent] = await listIssues(server, session);
  await database.sql(`insert into events (day,project_id,event_id,issue_id,received_at,data,grouping_hash)
    select day,project_id,gen_random_uuid(),issue_id,received_at,data,grouping_hash from events cross join generate_series(1,100000) where issue_id=${child!.id};
    update issues set event_count=100001 where id=${child!.id}`);
  const token = await createToken(server, session, ["event:write"]);
  const path = `/api/0/organizations/acme/issues/?id=${parent!.id}&id=${child!.id}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  expect((await fetch(server.url + path, { method: "DELETE", headers })).status).toBe(403);
  const second = await Server.start(database);
  try {
    let worst = 0;
    async function traffic() {
      for (let round = 0; round < 16; round++) {
        const start = Date.now();
        const results = await Promise.all(Array.from({ length: 64 }, (_, i) => post(i % 2 ? dsn : dsnFor(project, second), sample(i % 4 < 2 ? "Tea" : "Coffee"))));
        worst = Math.max(worst, Date.now() - start);
        expect(new Set(results.map(r => r.status))).toEqual(new Set([200]));
      }
    }
    const [response] = await Promise.all([fetch(server.url + path, { method: "PUT", headers, body: '{"merge":true}' }), traffic()]);
    expect(await response.json()).toMatchObject({ merge: parent!.id });
    console.log("Slowest round of 64 during merge, ms:", worst);
    expect(worst).toBeLessThan(2000);
    await expect.poll(() => database.sql(`select count(*) between 1 and 100000 from events where issue_id=${child!.id}`)).toBe("t");
    await Promise.all([server.kill(), second.kill()]);
    for (const replica of [server, second]) {
      await docker("start", replica.container);
      await replica.ready();
    }
    const idle = () => expect.poll(() => database.sql("select count(*) from issue_moves"), { timeout: 60000 }).toBe("0");
    await idle();
    expect(await database.sql("select count(*),count(distinct issue_id) from events")).toBe("101026|1");
    const hashes = `${server.url}/internal/issues/${parent!.id}/hashes`;
    const [hash] = await (await fetch(hashes, { headers: session })).json();
    const [split] = await Promise.all([fetch(`${hashes}?id=${hash.id}`, { method: "PUT", headers: session }), traffic()]);
    expect(split.status).toBe(202);
    await idle();
    expect(await database.sql("select count(*),count(distinct issue_id) from events")).toBe("102050|2");
    const counts = () => database.sql("select count(*) from issues i where event_count <> (select count(*) from events e where e.issue_id=i.id)");
    expect(await counts()).toBe("0");
    const admin = await createToken(server, session, ["event:admin"]);
    const deleted = await fetch(`${server.url}/api/0/organizations/acme/issues/?id=${parent!.id}`, { method: "DELETE", headers: { authorization: `Bearer ${admin}` } });
    expect(deleted.status).toBe(200);
    await traffic();
    await idle();
    expect(await counts()).toBe("0");
    expect(await database.sql(`select count(*) from events where issue_id=${parent!.id}`)).toBe("0");
    expect(await database.sql("select min(event_count) from issues")).toBe("512");
  } finally {
    await docker("rm", "-f", second.container);
  }
});
