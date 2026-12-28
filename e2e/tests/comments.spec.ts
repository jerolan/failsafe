import { envelope, newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, listIssues, logIn, owner, setUp, test } from "../harness.ts";

test("a member writes safe Markdown, edits in place and deletes", async ({ server, database, context, page }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  await post(dsn, envelope(newId(), "Invoice missing"));
  await database.sql("update members set role='member'");
  const requests: string[] = [];
  page.on("request", request => { if (request.url().includes("leak.invalid")) requests.push(request.url()); });
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${server.url}/issues`);
  await expect(page.getByRole("row").filter({ hasText: "Invoice missing" })).not.toContainText("comment");
  await page.getByRole("link", { name: "Invoice missing" }).click();
  const comments = page.getByRole("region", { name: "Comments" });
  const input = comments.getByRole("textbox", { name: "New comment" });
  const add = comments.getByRole("button", { name: "Add comment" });
  await input.fill("   ");
  await expect(add).toBeDisabled();
  await input.fill(`**Look** at [logs](https://example.org/)

<script>window.ran=true</script>

<img src="https://leak.invalid/raw" onerror="window.ran=true">

[run](javascript:alert(1)) [data](data:text/html,evil) [encoded](JaVaScRiPt&#58;alert(1)) ![pixel](https://leak.invalid/md)`);
  await add.click();
  const item = comments.getByRole("article");
  await expect(item.locator("strong").filter({ hasText: "Look" })).toBeVisible();
  await expect(item).toContainText(owner.email);
  await expect(item.locator("time")).toHaveText("just now");
  const created = await item.locator("time").getAttribute("datetime");
  await expect(item.locator("script,img,[onerror],iframe,svg")).toHaveCount(0);
  await expect(item.locator("a")).toHaveText(["logs"]);
  await expect(item.locator("a")).toHaveAttribute("href", "https://example.org/");
  expect(await page.evaluate(() => Reflect.has(window, "ran"))).toBe(false);
  expect(requests).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await item.getByRole("button", { name: "Edit" }).click();
  await item.getByRole("textbox").fill("Fixed in `checkout`");
  await item.getByRole("button", { name: "Save" }).click();
  await expect(item.locator("code")).toHaveText("checkout");
  await expect(item.locator("time")).toHaveAttribute("datetime", created!);
  await page.goto(`${server.url}/issues`);
  await expect(page.getByRole("row").filter({ hasText: "Invoice missing" })).toContainText("1 comment");
  await page.getByRole("link", { name: "Invoice missing" }).click();
  await expect(item.locator("code")).toHaveText("checkout");
  page.once("dialog", dialog => dialog.accept());
  await item.getByRole("button", { name: "Delete" }).click();
  await expect(item).toHaveCount(0);
  await page.reload();
  await expect(comments.getByText("No comments yet")).toBeVisible();
});

test("comments follow the survivor, newest first, and disappear with the issue", async ({ server, context, page, database }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  for (const name of ["Tea", "Coffee"]) {
    await post(dsn, envelope(newId(), name).replace(/}\n$/, `,"fingerprint":["${name}"]}\n`));
    await page.goto(`${server.url}/issues`);
    await page.getByRole("link", { name, exact: true }).click();
    await page.getByRole("textbox", { name: "New comment" }).fill(`Check ${name}`);
    await page.getByRole("button", { name: "Add comment" }).click();
    await expect(page.getByText(`Check ${name}`)).toBeVisible();
  }
  const old = page.url();
  await page.goto(`${server.url}/issues`);
  page.on("dialog", dialog => dialog.accept());
  const all = page.getByRole("checkbox", { name: "Select all" });
  await all.check();
  await page.getByRole("button", { name: "Merge" }).click();
  await expect(page.getByText(/2 comments/)).toBeVisible();
  await page.goto(old);
  await expect(page.getByRole("region", { name: "Comments" }).getByRole("article")).toHaveText([/Check Coffee/, /Check Tea/]);
  await expect.poll(() => database.sql("select count(*) from issues")).toBe("1");
  await page.goto(`${server.url}/issues`);
  await all.check();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(() => database.sql("select count(*) from issue_comments")).toBe("0");
});

test("scoped tokens use both Sentry routes; retiring the project hides and removes its comments", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  await post(dsnFor(project, server), envelope(newId()));
  const issue = (await listIssues(server, session))[0]!;
  const token = await createToken(server, session, ["event:write", "project:admin"]);
  const read = await createToken(server, session, ["event:read"]);
  const call = (path: string, method = "GET", text?: string, key = token) => fetch(`${server.url}/api/0/${path}`, {
    method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: text === undefined ? undefined : JSON.stringify({ text }),
  });
  const path = `organizations/acme/issues/${issue.id}/notes/`;
  expect((await call(path, "POST", "private", read)).status).toBe(403);
  expect((await call(path.replace("acme", "other"), "POST", "private")).status).toBe(404);
  const response = await call(path, "POST", "private");
  expect(response.status).toBe(201);
  const note = await response.json();
  expect((await call(path, "POST", " private ")).status).toBe(400);
  expect(await (await call(`issues/${issue.id}/comments/`, "GET", undefined, read)).json()).toEqual([expect.objectContaining({ id: note.id, data: { text: "private" } })]);
  expect((await call(`${path}${note.id}/`, "PUT", "updated")).status).toBe(200);
  expect(await (await call(`issues/${issue.id}/`)).json()).toMatchObject({ numComments: 1 });
  expect((await call("projects/acme/shop/", "DELETE")).status).toBe(204);
  expect((await call(path)).status).toBe(404);
  await expect.poll(() => database.sql("select count(*) from issue_comments")).toBe("0");
});

test("only the author changes a comment", async ({ server, database, context, page }) => {
  const cookie = await logIn(server, context);
  await post(dsnFor(await createProject(server, { cookie }), server), envelope(newId()));
  const issue = (await listIssues(server, { cookie }))[0]!;
  const token = await createToken(server, { cookie }, ["event:write"]);
  const call = (path = "", method = "GET", text?: string) => fetch(`${server.url}/api/0/issues/${issue.id}/comments/${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: text && JSON.stringify({ text }),
  });
  const note = await (await call("", "POST", "From a colleague")).json();
  await call("", "POST", "From me");
  // No page can invite a second member yet.
  await database.sql(`with colleague as (insert into users(email,password_hash) values ('colleague@example.com','-') returning id)
    update issue_comments set user_id=(select id from colleague) where id=${note.id}`);
  expect((await call(`${note.id}/`, "PUT", "changed")).status).toBe(404);
  expect((await call(`${note.id}/`, "DELETE")).status).toBe(404);
  await page.goto(`${server.url}/issues/${issue.id}`);
  const theirs = page.getByRole("article").filter({ hasText: "colleague@example.com" });
  await expect(theirs).toContainText("From a colleague");
  await expect(theirs.getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("article").filter({ hasText: "From me" }).getByRole("button")).toHaveText(["Edit", "Delete"]);
});
