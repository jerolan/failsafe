import { envelope, newId, post, problem } from "../corpus.ts";
import { createProject, docker, dsnFor, expect, listIssues, logIn, Server, setUp, test } from "../harness.ts";
import { runSdk } from "../sdks.ts";

test("errors of a real SDK show as issues with a count and times", { tag: ["@check-2", "@check-3"] }, async ({ server, database, context, page }) => {
  const cookie = await logIn(server, context);
  await page.goto(server.url);
  await expect(page.getByRole("heading", { name: "Create your first project" })).toBeVisible();
  const project = await createProject(server, { cookie }, "python");
  await page.reload();
  await expect(page.getByRole("heading", { name: "No issues yet" })).toBeVisible();

  const dsn = dsnFor(project, server);
  await runSdk("python", "crash", dsn);
  // The issue is two days old.
  await database.sql("update issues set first_seen = first_seen - interval '49 hours', last_seen = last_seen - interval '49 hours'");
  await runSdk("python", "crash", dsn);
  await runSdk("node", "fingerprint", dsn);

  await page.reload();
  const rows = page.getByRole("table").getByRole("row");
  await expect(rows).toHaveCount(4); // with the header
  const crash = rows.filter({ hasText: "ValueError: Invoice has no lines" });
  await expect(crash.getByRole("cell")).toHaveText([/ValueError: Invoice has no lines/, "Shop", "2", "2 days ago", "just now"]);
  // The SDK set one fingerprint for two different errors, and a part after the default for the other.
  // The SDK sends them at the same time, and the newest one gives the title.
  await expect(rows.filter({ hasText: /Error: (Timeout A|Another text)/ }).getByRole("cell").nth(2)).toHaveText("2");
  await expect(rows.filter({ hasText: "Error: Default and more" }).getByRole("cell").nth(2)).toHaveText("1");
});

test("the issue list is easy to read on a phone", async ({ server, context, page }) => {
  const project = await createProject(server, { cookie: await logIn(server, context) });
  await post(dsnFor(project, server), envelope(newId(), "x".repeat(90)));
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto(`${server.url}/issues`);
  await expect(page.getByText("x".repeat(90))).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("equal new errors that arrive at the same time at two replicas make one issue", async ({ server, database }) => {
  const second = await Server.start(database);
  const session = await setUp(server);
  const project = await createProject(server, session);
  const rounds = 10;
  for (let round = 0; round < rounds; round++) {
    const ids = Array.from({ length: 40 }, newId);
    // Each event arrives two times, one time at each replica, in a different order.
    const sent = [
      ...ids.map((id, i) => post(dsnFor(project, server), envelope(id, problem(round * 4 + i % 4)))),
      ...ids.map((id, i) => ({ id, i })).reverse().map(({ id, i }) => post(dsnFor(project, second), envelope(id, problem(round * 4 + i % 4)))),
    ];
    expect(new Set((await Promise.all(sent)).map(({ status }) => status))).toEqual(new Set([200]));
  }
  const issues = await listIssues(server, session);
  expect(new Set(issues.map(({ title }) => title)).size).toBe(rounds * 4);
  expect(new Set(issues.map(({ shortId }) => shortId))).toEqual(new Set([..."123456789ABCDEFGHJKMNPQRSTVWXYZ", ...Array.from({ length: 9 }, (_, i) => `1${i}`)].map(n => `SHOP-${n}`)));
  expect(issues.map(({ event_count }) => event_count)).toEqual(Array(rounds * 4).fill(10));
  await docker("rm", "-f", second.container);
});

test("an event that is sent again does not change the count", async ({ server }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const id = newId();
  for (let i = 0; i < 3; i++) expect((await post(dsn, envelope(id))).status).toBe(200);
  // The ID is already in use, so the other text does not make an issue.
  expect((await post(dsn, envelope(id, "Another problem"))).status).toBe(200);
  expect((await listIssues(server, session)).map(({ title, event_count }) => [title, event_count])).toEqual([["Payment failed", 1]]);
});

test("equal errors of two projects are two issues", async ({ server }) => {
  const session = await setUp(server);
  const projects = [await createProject(server, session), await createProject(server, session)];
  for (const project of projects) await post(dsnFor(project, server), envelope(newId()));
  const issues = await listIssues(server, session);
  expect(issues.map(({ project, event_count }) => [project.slug, event_count]).sort()).toEqual(projects.map(({ slug }) => [slug, 1]).sort());
  expect((await fetch(`${server.url}/internal/issues`)).status).toBe(401);
});

test("the Node SDK groups changing values across routes but separates application functions", async ({ server }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session, "node"), server);
  for (const [TEXT, ROUTE, REFUND] of [["Card declined", "/pay", ""], ["Bank offline", "/retry", ""], ["Bank offline", "/retry", "yes"]] as const) {
    const result = await runSdk("node", "grouping", dsn, { TEXT, ROUTE, REFUND });
    expect(result.code, result.output).toBe(0);
  }
  expect(await listIssues(server, session)).toMatchObject([
    { title: "Error: Bank offline", culprit: "/retry", event_count: 1 },
    { title: "Error: Bank offline", culprit: "/retry", event_count: 2 },
  ]);
});

test("replicas join overlapping stacks once and keep the newest summary on replay", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session, "python");
  const second = await Server.start(database);
  const send = async (replica: Server, id: string, value: string, fn: string, inApp: boolean, level = "error") => {
    const frames = [
      { filename: "orders.py", function: "charge", in_app: true },
      { filename: "gateway.py", function: fn, in_app: inApp },
    ];
    const event = { event_id: id, platform: "python", level, exception: { values: [{ type: "Fault", value, stacktrace: { frames } }] } };
    const response = await post(dsnFor(project, replica), JSON.stringify(event), { endpoint: "store" });
    expect(response.status).toBe(200);
  };
  try {
    // Same application calls, different library calls. Each ID arrives twice.
    const ids = Array.from({ length: 40 }, newId);
    const batch = (replica: Server) => ids.map((id, i) => send(replica, id, "Offline", i % 2 ? "send" : "retry", false));
    await Promise.all([...batch(server), ...batch(second)]);
    const [original] = await listIssues(server, session);
    expect(original).toMatchObject({ title: "Fault: Offline", event_count: ids.length });
    // Now only the full stack matches. Neither classification change may split the issue.
    const rejected = newId(), timeout = newId();
    await send(second, rejected, "Rejected", "send", true);
    await send(server, timeout, "Timed out", "retry", true, "fatal");
    await send(second, ids[0]!, "Offline", "retry", false);
    expect(await listIssues(second, session)).toMatchObject([
      { id: original!.id, title: "Fault: Timed out", culprit: "gateway.py in retry", level: "fatal", event_count: 42 },
    ]);
    const stored = await database.sql(`select encode(uuid_send(e.event_id), 'hex') from events e
      join issue_hashes h on h.project_id = e.project_id and h.hash = e.grouping_hash and h.issue_id = e.issue_id
      where e.issue_id = ${original!.id}`);
    expect(stored.split("\n").sort()).toEqual([...ids, rejected, timeout].sort());
  } finally {
    await docker("rm", "-f", second.container);
  }
});

test("a race between different payloads for one ID leaves no empty issue", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const second = await Server.start(database);
  try {
    const id = newId();
    const results = await Promise.all(Array.from({ length: 32 }, (_, i) =>
      post(dsnFor(project, i % 2 ? server : second), envelope(id, problem(i)))));
    expect(new Set(results.map(({ status }) => status))).toEqual(new Set([200]));
    expect(await database.sql("select count(*), sum(event_count), (select count(*) from issue_hashes) from issues")).toBe("1|1|1");
  } finally {
    await docker("rm", "-f", second.container);
  }
});

test("a literal fingerprint still finds an issue opened by an old replica during upgrade", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  // The published encoder hashes the length byte 04 followed by cart.
  const id = await database.sql(`insert into issues (project_id, fingerprint, title, culprit, level, first_seen, last_seen)
    values (1, '69d20ee1-c3d2-5271-8e0d-2da4a485a385', 'Cart', '', 'error', now(), now()) returning id`);
  const event = { event_id: newId(), message: "Checkout stopped", fingerprint: ["cart"] };
  expect((await post(dsn, JSON.stringify(event), { endpoint: "store" })).status).toBe(200);
  expect(await listIssues(server, session)).toMatchObject([{ id: Number(id), title: event.message, event_count: 1 }]);
  expect(await database.sql("select issue_id from issue_hashes")).toBe(id);
});
