import { envelope, newId, post } from "../corpus.ts";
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
  // The SDK sends them at the same time, and the one that arrives first gives the title.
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
      ...ids.map((id, i) => post(dsnFor(project, server), envelope(id, `Round ${round}, ${i % 4}`))),
      ...ids.map((id, i) => ({ id, i })).reverse().map(({ id, i }) => post(dsnFor(project, second), envelope(id, `Round ${round}, ${i % 4}`))),
    ];
    expect(new Set((await Promise.all(sent)).map(({ status }) => status))).toEqual(new Set([200]));
  }
  const issues = await listIssues(server, session);
  expect(new Set(issues.map(({ title }) => title)).size).toBe(rounds * 4);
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
