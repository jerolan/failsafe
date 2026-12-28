import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { newId, post, problem } from "../corpus.ts";
import { createProject, createToken, docker, dsnFor, expect, type Issue, listIssues, logIn, Server, setUp, test } from "../harness.ts";
import { lifecycle } from "../reference/cases.ts";

const envelope = (message: string, id = newId()) => `{"event_id":"${id}"}\n{"type":"event"}\n${JSON.stringify({ event_id: id, message })}\n`;
const titles = (page: Page) => page.getByRole("table").getByRole("row").locator(".title");

const change = (server: Server, cookie: string, body: unknown) =>
  fetch(`${server.url}/internal/issues`, { method: "PATCH", headers: { cookie, "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("a developer resolves, ignores, and reopens an issue, and sees a regression", { tag: "@check-5" }, async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  await post(dsn, envelope("Payment failed"));
  await page.goto(`${server.url}/issues`);
  await page.getByRole("link", { name: "Payment failed" }).click();
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(page.getByText("Resolved", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Resolve" })).toHaveCount(0);
  await page.getByRole("link", { name: "Issues", exact: true }).click();
  await expect(page.getByRole("heading", { name: "No unresolved issues" })).toBeVisible();

  await post(dsn, envelope("Payment failed"));
  await page.reload();
  await expect(titles(page)).toHaveText(["Payment failed"]);
  await expect(page.getByRole("table").getByText("Regression")).toBeVisible();
  await page.getByRole("link", { name: "Payment failed" }).click();
  await expect(page.getByText(/^Regression/)).toBeVisible();

  await page.getByRole("button", { name: "Ignore" }).click();
  await expect(page.getByText("Ignored", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Regression/)).toHaveCount(0);
  await post(dsn, envelope("Payment failed"));
  await page.goto(`${server.url}/issues`);
  await expect(page.getByRole("heading", { name: "No unresolved issues" })).toBeVisible();
  await page.goto(`${server.url}/issues?status=ignored`);
  await expect(page.getByRole("table").getByRole("cell").nth(2)).toHaveText("3");
  await page.getByRole("link", { name: "Payment failed" }).click();
  await page.getByRole("button", { name: "Reopen" }).click();
  await expect(page.getByRole("button", { name: "Reopen" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Resolve" })).toBeVisible();
  await page.goto(`${server.url}/issues`);
  await expect(titles(page)).toHaveText(["Payment failed"]);
  await expect(page.getByText("Regression")).toHaveCount(0);
});

test("a developer changes several issues at the same time", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  for (const n of [1, 2, 3, 4]) await post(dsn, envelope(problem(n)));
  await page.goto(`${server.url}/issues`);
  await expect(page.getByRole("button", { name: "Resolve" })).toBeDisabled();
  await page.getByRole("checkbox", { name: problem(1) }).check();
  await page.getByRole("checkbox", { name: problem(3) }).check();
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(titles(page)).toHaveText([problem(4), problem(2)]);
  await expect(page.getByRole("status")).toHaveText("Resolved 2 issues");
  await page.getByRole("checkbox", { name: "Select all" }).check();
  await page.getByRole("button", { name: "Ignore" }).click();
  await expect(page.getByRole("heading", { name: "No unresolved issues" })).toBeVisible();

  await page.getByRole("combobox", { name: "Status" }).selectOption("all");
  await expect(titles(page)).toHaveCount(4);
  // A selection does not go to another view.
  await page.getByRole("checkbox", { name: problem(2) }).check();
  await page.getByRole("combobox", { name: "Status" }).selectOption("resolved");
  await expect(titles(page)).toHaveText([problem(3), problem(1)]);
  await expect(page.getByRole("button", { name: "Reopen" })).toBeDisabled();
  await page.getByRole("checkbox", { name: "Select all" }).check();
  await page.getByRole("button", { name: "Reopen" }).click();
  await expect(page.getByRole("heading", { name: "No issues match" })).toBeVisible();
  expect((await listIssues(server, { cookie })).map(({ title }) => title)).toEqual([problem(3), problem(1)]);
  expect((await listIssues(server, { cookie }, "status=ignored")).map(({ title }) => title)).toEqual([problem(4), problem(2)]);
});

test("the status of an issue follows events as in GlitchTip", async ({ server }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const issue = async () => (await listIssues(server, session, "status=all"))[0]!;
  const observed = await lifecycle(
    dsn,
    async (status) => expect((await change(server, session.cookie, { ids: [(await issue()).id], status })).status).toBe(204),
    async () => (await issue()).status,
  );
  const expected = JSON.parse(await readFile(new URL("../reference/statuses.json", import.meta.url), "utf8"));
  expect(observed).toEqual(expected);
});

const day = 24 * 60 * 60 * 1000;
for (const [name, time] of [["without a time", undefined], ["with its time", -2 * day], ["from a clock that is ahead", 3 * day]] as const) test(`an old event ${name} that arrives again is not a regression`, async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const id = newId();
  const timestamp = time && new Date(Date.now() + time).toISOString();
  const old = `{"event_id":"${id}"}\n{"type":"event"}\n${JSON.stringify({ event_id: id, timestamp, message: "Payment failed" })}\n`;
  await post(dsn, old);
  const [issue] = await listIssues(server, session);
  // The first copy came on another day.
  const stored = new Date(Date.now() - 2 * day).toISOString().slice(0, 10);
  await database.sql(`create table events_old partition of events for values from ('${stored}') to (date '${stored}' + 1); update events set day = '${stored}'`);
  expect((await change(server, session.cookie, { ids: [issue!.id], status: "resolved" })).status).toBe(204);
  for (let i = 0; i < 3; i++) expect((await post(dsn, old)).status).toBe(200);
  expect(await listIssues(server, session)).toEqual([]);
  expect(await listIssues(server, session, "status=resolved")).toMatchObject([{ status: "resolved", regressed_at: null, event_count: 1 }]);
});

test("status changes and events at two replicas do not lose or block each other", async ({ server, database }) => {
  const second = await Server.start(database);
  const session = await setUp(server);
  const project = await createProject(server, session);
  const names = Array.from({ length: 12 }, (_, i) => problem(i));
  await Promise.all(names.map((name) => post(dsnFor(project, server), envelope(name))));
  const ids = (await listIssues(server, session)).map(({ id }) => id);
  const statuses: number[] = [];
  let sending = true;
  const developers = [server, second].map(async (replica, r) => {
    for (let i = 0; sending; i++) {
      const order = r ? ids : ids.toReversed();
      statuses.push((await change(replica, session.cookie, { ids: order, status: ["resolved", "ignored", "unresolved"][i % 3] })).status);
    }
  });
  for (let round = 0; round < 20; round++) {
    const sent = names.flatMap((name, i) => [post(dsnFor(project, i % 2 ? server : second), envelope(name)), post(dsnFor(project, i % 2 ? second : server), envelope(name))]);
    statuses.push(...(await Promise.all(sent)).map(({ status }) => status));
  }
  sending = false;
  await Promise.all(developers);
  expect(new Set(statuses)).toEqual(new Set([200, 204]));
  expect((await change(second, session.cookie, { ids, status: "resolved" })).status).toBe(204);
  await Promise.all(names.map((name) => post(dsnFor(project, server), envelope(name))));
  const issues = await listIssues(server, session);
  expect(issues.map(({ event_count, regressed_at }) => [event_count, !!regressed_at])).toEqual(names.map(() => [42, true]));
  for (const replica of [server, second]) expect(await replica.logs()).not.toMatch(/deadlock|cannot store/);
  await docker("rm", "-f", second.container);
});

test("a member can change only issues of the organization", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  await post(dsn, envelope("Payment failed"));
  const { id } = (await listIssues(server, session))[0] as Issue;
  for (const body of [{}, { ids: [id] }, { ids: [], status: "resolved" }, { ids: [id], status: "all" }, { ids: ["x"], status: "resolved" }, { ids: Array(1001).fill(id), status: "resolved" }]) {
    expect((await change(server, session.cookie, body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
  }
  expect((await change(server, "", { ids: [id], status: "resolved" })).status).toBe(401);
  expect((await change(server, session.cookie, { ids: [999], status: "resolved" })).status).toBe(404);
  await database.sql("insert into organizations (name, slug) values ('Other', 'other'); update projects set organization_id = (select id from organizations where slug = 'other')");
  expect((await change(server, session.cookie, { ids: [id], status: "resolved" })).status).toBe(404);
  expect(await database.sql("select status from issues")).toBe("unresolved");
});

for (const method of ["PATCH", "PUT"] as const) {
  test(`${method} skips a missing issue during a status change`, async ({ server }) => {
    const session = await setUp(server);
    const project = await createProject(server, session);
    await post(dsnFor(project, server), envelope("Payment failed"));
    const [issue] = await listIssues(server, session);
    const ids = [issue!.id, 999999];
    if (method === "PATCH") {
      expect((await change(server, session.cookie, { ids, status: "resolved" })).status).toBe(204);
    } else {
      const token = await createToken(server, session, ["event:write"]);
      const url = `${server.url}/api/0/projects/acme/${project.slug}/issues/?id=${ids.join("&id=")}`;
      const response = await fetch(url, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ status: "resolved" }),
      });
      expect(response.status).toBe(200);
    }
    expect(await listIssues(server, session, "status=all")).toMatchObject([{ id: issue!.id, status: "resolved" }]);
  });
}
