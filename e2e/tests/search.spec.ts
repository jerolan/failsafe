import type { Page } from "@playwright/test";
import { newId, post, problem } from "../corpus.ts";
import { createProject, docker, dsnFor, expect, listIssues, logIn, type Project, Server, setUp, test } from "../harness.ts";

async function send(server: Server, project: Project, event: Record<string, unknown>) {
  const id = newId();
  const body = `{"event_id":"${id}"}\n{"type":"event"}\n${JSON.stringify({ event_id: id, ...event })}\n`;
  expect((await post(dsnFor(project, server), body)).status).toBe(200);
  return id;
}

const titles = (page: Page) => page.getByRole("table").getByRole("row").locator(".title");

test("a developer finds issues with each filter, search, and order", async ({ server, database, context, page }) => {
  const cookie = await logIn(server, context);
  const shop = await createProject(server, { cookie });
  const billing = await createProject(server, { cookie }, "", "Billing");
  await send(server, shop, {
    exception: { values: [{ type: "ZeroDivisionError", value: "division by zero" }, { type: "RuntimeError", value: `Cannot charge ${"and more ".repeat(20)}the end` }] },
    environment: "production", release: "shop@1.0", tags: { "payment card": "visa gold" }, user: { email: "ana@example.com" }, transaction: "/checkout",
  });
  for (const environment of ["staging", "staging", "production"]) await send(server, shop, { message: "Stock is 50% low", environment, level: "warning" });
  const id = await send(server, billing, { message: "Invoice is late", environment: "staging", release: "billing@2" });
  await send(server, billing, { message: "Old problem" });
  await send(server, billing, { message: "Known noise" });
  // Only issue ages and states change here. No interface can send an event in the past.
  for (const [title, first, last, status] of [
    ["RuntimeError", "3 days", "2 hours", "unresolved"],
    ["Stock", "20 days", "10 days", "unresolved"],
    ["Invoice", "2 hours", "1 minute", "unresolved"],
    ["Old", "60 days", "50 days", "resolved"],
    ["Known", "1 day", "30 minutes", "ignored"],
  ]) {
    await database.sql(`update events set received_at = now() - interval '${last}' where issue_id = (select id from issues where title like '${title}%')`);
    await database.sql(`update issues set first_seen = now() - interval '${first}', last_seen = now() - interval '${last}', status = '${status}' where title like '${title}%'`);
  }
  const runtime = /^RuntimeError: Cannot charge/, stock = "Stock is 50% low", invoice = "Invoice is late", old = "Old problem", noise = "Known noise";
  await page.goto(`${server.url}/issues`);
  await expect(titles(page)).toHaveText([invoice, runtime, stock]);

  const choose = (label: string, option: string) => page.getByRole("combobox", { name: label, exact: true }).selectOption({ label: option });
  await choose("Sort by", "First seen");
  await expect(titles(page)).toHaveText([invoice, runtime, stock]);
  await choose("Status", "All");
  await expect(titles(page)).toHaveText([invoice, noise, runtime, stock, old]);
  await choose("Sort by", "Last seen");
  await expect(titles(page)).toHaveText([invoice, noise, runtime, stock, old]);
  await choose("Sort by", "Events");
  await expect(titles(page).first()).toHaveText(stock);
  await choose("Sort by", "Last seen");
  await choose("Status", "Resolved");
  await expect(titles(page)).toHaveText([old]);
  await choose("Status", "Ignored");
  await expect(titles(page)).toHaveText([noise]);
  await choose("Status", "Unresolved");

  for (const [option, expected] of [["Last hour", [invoice]], ["Last 24 hours", [invoice, runtime]], ["Last 7 days", [invoice, runtime]], ["Last 14 days", [invoice, runtime, stock]], ["Any time", [invoice, runtime, stock]]] as const) {
    await choose("Time", option);
    await expect(titles(page)).toHaveText([...expected]);
  }
  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
  await choose("Time", "Between dates");
  await page.getByLabel("From (UTC)").fill(day(11));
  await page.getByLabel("To (UTC)").fill(day(10));
  await expect(titles(page)).toHaveText([stock]);
  // The issue was open on these days, but it had no events.
  await page.getByLabel("From (UTC)").fill(day(15));
  await page.getByLabel("To (UTC)").fill(day(12));
  await expect(page.getByRole("heading", { name: "No issues match" })).toBeVisible();
  await page.getByRole("link", { name: "Clear filters" }).click();
  await expect(titles(page)).toHaveCount(3);

  await choose("Project", "Shop");
  await expect(titles(page)).toHaveText([runtime, stock]);
  await choose("Environment", "staging");
  await expect(titles(page)).toHaveText([stock]);
  await choose("Project", "All projects");
  await expect(titles(page)).toHaveText([invoice, stock]);

  const search = async (text: string) => {
    await page.getByRole("searchbox", { name: "Search issues" }).fill(text);
    await page.getByRole("button", { name: "Search" }).click();
  };
  await search("LATE invoice");
  await expect(titles(page)).toHaveText([invoice]);
  // The address has the complete view, also for another browser tab.
  const shared = await context.newPage();
  await shared.goto(page.url());
  await expect(titles(shared)).toHaveText([invoice]);
  await expect(shared.getByRole("searchbox")).toHaveValue("LATE invoice");
  await expect(shared.getByRole("combobox", { name: "Environment" })).toHaveValue("staging");
  await shared.close();
  await page.goBack();
  await expect(titles(page)).toHaveText([invoice, stock]);
  await expect(page.getByRole("searchbox")).toHaveValue("");

  await page.goto(`${server.url}/issues`);
  for (const [text, expected] of [
    ["50%", [stock]],
    ["%", [stock]],
    ["_", []],
    ["division by zero", [runtime]], // a cause
    [`"Cannot charge ${"and more ".repeat(20)}the end"`, [runtime]], // the title is shorter than this
    ["checkout", [runtime]],
    ["release:shop@1.0", [runtime]],
    ["release:shop", []],
    ['"payment card":"visa gold"', [runtime]],
    ["user.email:ana@example.com", [runtime]],
    ["has:release", [invoice, runtime]],
    ["has:release late", [invoice]],
    ["level:warning", [stock]],
    ["RuntimeError: Cannot", [runtime]],
    [id, [invoice]],
    ["is:ignored", [noise]],
    ["is:unresolved charge", [runtime]],
  ] as const) {
    // An empty list in between, because the list of the last search can be equal.
    if (expected.length) {
      await search("no such text");
      await expect(page.getByRole("heading", { name: "No issues match" })).toBeVisible();
    }
    await search(text);
    await expect(titles(page), text).toHaveText([...expected]);
  }
});

test("a developer continues to type after a search", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  for (const message of ["Invoice is late", "Order is late"]) await send(server, project, { message });
  await page.goto(`${server.url}/issues`);
  const box = page.getByRole("searchbox", { name: "Search issues" });
  await box.fill("invoice");
  await box.press("Enter");
  await expect(titles(page)).toHaveText(["Invoice is late"]);
  await page.keyboard.type(" order");
  await expect(box).toHaveValue("invoice order");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "No issues match" })).toBeVisible();
  // The text follows the address when something else changes it.
  await page.goBack();
  await expect(box).toHaveValue("invoice");
  await page.getByRole("link", { name: "Issues", exact: true }).click();
  await expect(box).toHaveValue("");
  await expect(titles(page)).toHaveCount(2);
});

test("a developer moves through a long list while new events arrive", async ({ server, database, context, page }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  await send(server, project, { message: "Real" });
  // 120 issues, and many of them have the same time and count.
  await database.sql(`insert into issues (project_id, fingerprint, title, culprit, level, event_count, first_seen, last_seen)
    select (select id from projects), gen_random_uuid(), 'Issue ' || n, '', 'error', 1 + n % 3, now() - n % 4 * interval '1 hour', now() - interval '1 minute' * (1 + n % 5) from generate_series(1, 120) n`);
  for (const sort of ["Last seen", "First seen", "Events"]) {
    await page.goto(`${server.url}/issues`);
    await page.getByLabel("Sort by").selectOption({ label: sort });
    await expect(page).toHaveURL(sort === "Last seen" ? /issues$/ : /sort=/);
    // The rows of the previous order stay until the new ones arrive.
    if (sort !== "Last seen") await expect(page.getByRole("link", { name: "Next" })).toHaveAttribute("href", /sort=/);
    const seen: string[][] = [];
    for (const size of [50, 50, 21]) {
      await expect(titles(page)).toHaveCount(size);
      seen.push(await titles(page).allTextContents());
      // An issue that the developer saw moves to the start of the list.
      await send(server, project, { message: "Real" });
      if (size === 50) {
        const url = page.url();
        await page.getByRole("link", { name: "Next" }).click();
        await expect(page).not.toHaveURL(url);
        await expect(titles(page).first()).not.toHaveText(seen.at(-1)![0]!);
      }
    }
    expect(new Set(seen.flat()).size).toBe(121);
    expect(seen.flat()).toHaveLength(121);
    await expect(page.getByRole("link", { name: "Next" })).toHaveCount(0);
    await page.getByRole("link", { name: "Previous" }).click();
    await expect(titles(page).first()).toHaveText(seen[1]![0]!);
    expect(await titles(page).allTextContents()).toEqual(seen[1]);
    await page.getByRole("link", { name: "Previous" }).click();
    await expect(page.getByRole("link", { name: "Previous" })).toHaveCount(0);
    await expect(titles(page)).toHaveCount(50);
  }
});

test("a slow new order offers no page of the previous order", async ({ server, database, context, page }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  await send(server, project, { message: "Real" });
  await database.sql(`insert into issues (project_id, fingerprint, title, culprit, level, event_count, first_seen, last_seen)
    select (select id from projects), gen_random_uuid(), 'Issue ' || n, '', 'error', n, now(), now() - interval '1 minute' * n from generate_series(1, 60) n`);
  await page.goto(`${server.url}/issues`);
  const next = page.getByRole("link", { name: "Next" });
  await expect(next).toBeVisible();
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route(/internal\/issues\?sort=events/, async (route) => {
    await held;
    await route.continue();
  });
  const asked = page.waitForRequest(/internal\/issues\?sort=events/);
  await page.getByLabel("Sort by").selectOption({ label: "Events" });
  await asked;
  await expect(titles(page).first()).toHaveText("Real");
  await expect(next).toHaveCount(0);
  answer();
  await expect(titles(page).first()).toHaveText("Issue 60");
  await next.click();
  await expect(titles(page)).toHaveCount(11);
  await expect(titles(page).first()).toHaveText("Issue 10");
});

test("a wrong address of the list gives a clear answer", async ({ server }) => {
  const session = await setUp(server);
  await createProject(server, session);
  const get = (query: string, headers = { cookie: session.cookie }) => fetch(`${server.url}/internal/issues?${query}`, { headers });
  for (const query of ["status=open", "period=2y", "start=yesterday", "end=2026-02-30", "sort=title", "after=1", "before=a_b", "after=99999999999999999999_1"]) {
    const response = await get(query);
    expect(response.status, query).toBe(400);
    expect((await response.json()).detail, query).toBeTruthy();
  }
  for (const query of ["query=%00", "query=%ff%22", "project=%00", "environment=%ff", "after=9223372036854775807_9223372036854775807", "before=-9223372036854775808_0", "start=0000-01-01&end=9999-12-31", `query=${"a:b ".repeat(200)}`]) {
    expect((await get(query)).status, query).toBe(200);
  }
  for (const path of ["issues", "environments"]) expect((await fetch(`${server.url}/internal/${path}`)).status).toBe(401);
});

test("a member finds only the issues and environments of the organization", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  await send(server, project, { message: "Private", environment: "secret-stage" });
  await database.sql("insert into organizations (name, slug) values ('Other', 'other'); update projects set organization_id = (select id from organizations where slug = 'other')");
  expect(await listIssues(server, session, "status=all&query=environment:secret-stage")).toEqual([]);
  expect(await (await fetch(`${server.url}/internal/environments`, { headers: { cookie: session.cookie } })).json()).toEqual([]);
});

test("a developer finds each tag of errors that arrive at the same time at two replicas", async ({ server, database }) => {
  const second = await Server.start(database);
  const session = await setUp(server);
  const project = await createProject(server, session);
  for (let round = 0; round < 5; round++) {
    const sent = Array.from({ length: 80 }, (_, i) =>
      send(i % 2 ? server : second, project, {
        message: problem(i % 4),
        release: `r${round}`,
        // Each event has the tags in another order.
        tags: Object.fromEntries([["user", `${round}-${i}`], ...Array.from({ length: 10 }, (_, t) => [`t${(t + i) % 10}`, `${round}`])]),
      }),
    );
    await Promise.all(sent);
  }
  expect(await database.sql("select count(*), count(distinct value) from issue_tags where key = 'user'")).toBe("400|400");
  for (const query of ["release:r4", "t0:0", "t9:4"]) expect(await listIssues(server, session, `query=${query}`), query).toHaveLength(4);
  for (const replica of [server, second]) expect(await replica.logs()).not.toMatch(/deadlock|cannot store/);
  await docker("rm", "-f", second.container);
});
