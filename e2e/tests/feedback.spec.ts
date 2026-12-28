import { envelope, newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, listIssues, logIn, Server, setUp, test } from "../harness.ts";
import { serveBrowserApp } from "../sdks.ts";

const attack = '</script><img src=x onerror="window.ran=true">';

test("browser dialog, captureFeedback and widget on another origin", async ({ server, context, page }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  await using shop = await serveBrowserApp();
  await shop.open(page, "feedback", dsn);
  const buy = page.getByRole("button", { name: "Buy" });
  await buy.click();
  const dialog = page.getByRole("dialog", { name: /confirm your payment/ });
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "Send feedback" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(buy).toBeFocused();
  await buy.click();
  const message = "I clicked Pay after entering my shipping address. The spinner stopped, but I never saw an order number.";
  await dialog.getByLabel("What happened?").fill(message);
  await dialog.getByRole("button", { name: "Send feedback" }).click();
  await expect(dialog).toContainText("Thank you");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Report a Bug" }).click();
  await page.locator("textarea").fill("The cart lost my discount code.");
  const sent = page.waitForResponse(r => !!r.request().postData()?.includes("lost my discount"));
  await page.getByRole("button", { name: "Send Bug Report" }).click();
  expect((await sent).status()).toBe(200);
  await page.goto(`${server.url}/feedback`);
  await expect(page.getByRole("article")).toHaveCount(3);
  await expect(page.getByText(/summary is hard/)).toBeVisible();
  await expect(page.getByText(/lost my discount/)).toBeVisible();
  await page.getByRole("link", { name: /Payment confirmation/ }).first().click();
  const section = page.getByRole("region", { name: "User feedback" });
  for (const text of [message, "Ana Reyes", "ana@example.com"]) await expect(section).toContainText(text);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 360, height: 720 });
  await page.goto(`${shop.origin}/?${new URLSearchParams({ case: "feedback", dsn, title: attack })}`);
  await buy.click();
  await expect(page.getByRole("heading", { name: attack })).toBeVisible();
  await expect(page.locator("dialog img")).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.has(window, "ran"))).toBe(false);
});

test("early user reports survive retries, replica loss and issue deletion", async ({ server, database, context, page }) => {
  const session = { cookie: await logIn(server, context) };
  const project = await createProject(server, session);
  const other = await Server.start(database);
  const id = newId();
  const report = `{}\n{"type":"user_report"}\n${JSON.stringify({ event_id: id, name: attack, email: "ana@example.com", comments: "Missing receipt" })}`;
  expect((await post(dsnFor(project, other), report)).status).toBe(200);
  await other.kill();
  await post(dsnFor(project, server), envelope(id, "Receipt failed"));
  await page.goto(`${server.url}/feedback`);
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.getByRole("link", { name: /Receipt failed/ }).click();
  await expect(page.getByText(attack)).toBeVisible();
  await expect(page.getByText("Missing receipt")).toBeVisible();
  expect((await post(dsnFor(project, server), report)).status).toBe(200);
  await page.reload();
  await expect(page.getByText("Missing receipt")).toHaveCount(1);
  await page.goto(`${server.url}/issues`);
  page.on("dialog", dialog => dialog.accept());
  await page.getByRole("checkbox", { name: "Select all" }).check();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(() => database.sql("select count(*) from feedback")).toBe("0");
});

test("embed rejects forged DSNs, invalid IDs and oversized answers", async ({ server }) => {
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  const url = (key: string, eventId = newId()) => `${server.url}/api/embed/error-page/?${new URLSearchParams({ dsn: key, eventId })}`;
  for (const invalid of [attack, dsn.replace(/\/\/.*@/, `//${newId()}@`), dsn + "0", dsn.replace("http:", "javascript:")]) {
    expect((await fetch(url(invalid))).status).toBe(403);
  }
  expect((await fetch(url(dsn, attack))).status).toBe(400);
  const script = await fetch(url(dsn));
  expect(script.headers.get("access-control-allow-origin")).toBe("*");
  expect(script.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  for (const [size, status] of [[0, 400], [4097, 400], [70000, 413]] as const) {
    const body = new URLSearchParams({ name: "Ana", email: "ana@example.com", comments: "x".repeat(size) });
    expect((await fetch(url(dsn), { method: "POST", body })).status).toBe(status);
  }
});

test("standalone feedback paginates, expires and leaves with its project", async ({ server, database, page, context }) => {
  const session = { cookie: await logIn(server, context) };
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  await page.goto(`${server.url}/feedback`);
  await expect(page.getByText(/feedbackIntegration/)).toBeVisible();
  const send = (i: number, id = newId()) => post(dsn, `{"event_id":"${id}"}\n{"type":"feedback"}\n${JSON.stringify({ contexts: { feedback: { message: `Report ${i}` } } })}`);
  const id = newId();
  for (let i = 0; i < 51; i++) expect((await send(i, i === 0 ? id : newId())).status).toBe(200);
  expect((await send(0, id)).status).toBe(200);
  await page.setViewportSize({ width: 360, height: 720 });
  await page.reload();
  await expect(page.getByRole("article")).toHaveCount(50);
  await page.getByRole("button", { name: "Older feedback" }).click();
  await expect(page.getByRole("article")).toHaveCount(51);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  expect(await database.sql("select count(*) from issues")).toBe("0");
  await database.sql("update feedback set created_at=now()-interval '100 days' where message='Report 0'");
  await server.kill();
  await server.restart();
  const count = () => database.sql("select count(*) from feedback");
  await expect.poll(count).toBe("50");
  const token = await createToken(server, session, ["project:admin", "project:write"]);
  const headers = { Authorization: `Bearer ${token}` };
  const path = `${server.url}/api/0/projects/acme/shop/`;
  const key = new URL(dsn).username;
  expect((await fetch(`${path}keys/${key}/`, { method: "PUT", headers, body: JSON.stringify({ isActive: false }) })).status).toBe(200);
  const params = new URLSearchParams({ dsn: dsnFor(project, server), eventId: id });
  expect((await fetch(`${server.url}/api/embed/error-page/?${params}`)).status).toBe(403);
  expect((await fetch(path, { method: "DELETE", headers })).status).toBe(204);
  await expect.poll(count).toBe("0");
});

test("feedback follows its event through merge and unmerge", async ({ server, database, page, context }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  for (const name of ["Coffee", "Tea"]) {
    const id = newId();
    const report = { event_id: newId(), contexts: { feedback: { message: `Missing ${name}`, associated_event_id: id } } };
    await post(dsn, envelope(id, name).replace(/}\n$/, `,"fingerprint":["${name}"]}\n`));
    expect((await post(dsn, `{}\n{"type":"feedback"}\n${JSON.stringify(report)}`)).status).toBe(200);
  }
  await page.goto(`${server.url}/issues`);
  page.on("dialog", dialog => dialog.accept());
  await page.getByRole("checkbox", { name: "Select all" }).check();
  await page.getByRole("button", { name: "Merge" }).click();
  await expect.poll(() => database.sql("select count(*) from issues")).toBe("1");
  await page.goto(`${server.url}/feedback`);
  const links = page.getByRole("article").getByRole("link");
  await expect(links).toHaveCount(2);
  expect(await links.first().getAttribute("href")).toBe(await links.last().getAttribute("href"));
  await links.first().click();
  await expect(page.getByRole("region", { name: "User feedback" }).getByRole("article")).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Other feedback" }).getByRole("article")).toHaveCount(1);
  await page.getByText("Fingerprints", { exact: true }).click();
  await page.locator("details").filter({ hasText: "Fingerprints" }).getByRole("checkbox").first().check();
  await page.getByRole("button", { name: "Unmerge" }).click();
  await expect.poll(() => database.sql("select count(*) from issues where event_count=1")).toBe("2");
  await expect.poll(() => database.sql("select count(*) from issue_moves")).toBe("0");
  await page.goto(`${server.url}/feedback`);
  for (const name of ["Coffee", "Tea"]) {
    await expect(page.getByRole("article").filter({ hasText: `Missing ${name}` }).getByRole("link")).toHaveText(name);
  }
});

test("dialog revises an answer; legacy SDK writes have time limits", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const id = newId();
  const url = `${server.url}/api/embed/error-page/?${new URLSearchParams({ dsn, eventId: id })}`;
  const send = (comments: string) => fetch(url, { method: "POST", body: new URLSearchParams({ name: "Ana", email: "ana@example.com", comments }) });
  const legacy = () => post(dsn, `{}\n{"type":"user_report"}\n${JSON.stringify({ event_id: id, comments: "Updated" })}`);
  expect((await send("First answer")).status).toBe(200);
  expect((await send("Correction")).status).toBe(200);
  const read = async () => (await (await fetch(`${server.url}/internal/feedback`, { headers: session })).json()).items;
  expect(await read()).toEqual([expect.objectContaining({ message: "Correction", issue: null })]);
  expect((await legacy()).status).toBe(200);
  await database.sql("update feedback set created_at=now()-interval '6 minutes'");
  expect((await legacy()).status).toBe(409);
  await post(dsn, envelope(id));
  await database.sql("update feedback set created_at=now(); update events set received_at=now()-interval '31 minutes'");
  expect((await legacy()).status).toBe(409);
  expect(await read()).toEqual([expect.objectContaining({ message: "Updated", issue: expect.any(Number) })]);
});

test("feedback requires a session and never links across projects", async ({ server }) => {
  const session = await setUp(server);
  const first = dsnFor(await createProject(server, session), server);
  const second = dsnFor(await createProject(server, session, "", "Accounts"), server);
  const id = newId();
  expect((await post(first, envelope(id))).status).toBe(200);
  expect((await post(second, `{}\n{"type":"user_report"}\n{"event_id":"${id}","comments":"Private"}`)).status).toBe(200);
  const url = `${server.url}/internal/feedback`;
  expect((await fetch(url)).status).toBe(401);
  expect(await (await fetch(url, { headers: session })).json()).toMatchObject({ items: [{ issue: null, project: "Accounts" }] });
});

const answer = (id: string, comments: string) => `{"type":"user_report"}\n${JSON.stringify({ event_id: id, name: "Sara", email: "sara@example.com", comments })}\n`;

test("a refused report cannot discard the next error", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const old = newId();
  await post(dsn, `{}\n${answer(old, "Original")}`);
  await database.sql("update feedback set created_at=now()-interval '6 minutes'");
  const result = await post(dsn, envelope(newId(), "Still stored").replace("\n", `\n${answer(old, "Too late")}`));
  expect((await listIssues(server, session)).map(i => i.title)).toEqual(["Still stored"]);
  expect(result.status).toBe(409);
  expect(await database.sql("select message from feedback")).toBe("Original");
});

test("proxy host rewrites preserve dialog access", async ({ server }) => {
  const dsn = new URL(dsnFor(await createProject(server, await setUp(server)), server));
  dsn.host = "errors.example.org";
  const url = `${server.url}/api/embed/error-page/?${new URLSearchParams({ dsn: dsn.href, eventId: newId() })}`;
  expect((await fetch(url)).status).toBe(200);
  const body = new URLSearchParams({ name: "Sara", email: "sara@example.com", comments: "No receipt" });
  expect((await fetch(url, { method: "POST", body })).status).toBe(200);
});

test("public reports, event and count follow a merge with event scopes", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const ids = [newId(), newId()];
  for (const id of ids) {
    await post(dsn, envelope(id, id).replace(/}\n$/, `,"fingerprint":["${id}"]}\n`));
    await post(dsn, `{}\n${answer(id, `About ${id}`)}`);
  }
  const [child, parent] = await listIssues(server, session);
  const read = await createToken(server, session, ["event:read"]);
  const write = await createToken(server, session, ["event:write"]);
  const denied = await createToken(server, session, ["project:read"]);
  const api = (path: string, token = read, method = "GET") => fetch(`${server.url}/api/0/${path}`, {
    method, headers: { Authorization: `Bearer ${token}` }, body: method === "PUT" ? '{"merge":true}' : undefined,
  });
  const base = `issues/${parent!.id}/`;
  const org = `organizations/acme/${base}`;
  const reports = `${base}user-reports/`;
  expect.soft((await api(reports, denied)).status).toBe(403);
  expect.soft((await api(`organizations/elsewhere/${reports}`)).status).toBe(404);
  expect.soft(await (await api(base)).json()).toMatchObject({ userReportCount: 1 });
  expect.soft(await (await api(`${org}events/latest/`)).json()).toMatchObject({ userReport: { comments: `About ${ids[0]}` } });
  expect((await api(`organizations/acme/issues/?id=${parent!.id}&id=${child!.id}`, write, "PUT")).status).toBe(200);
  await expect.poll(() => database.sql("select count(*) from issues")).toBe("1");
  for (const path of [base, org]) {
    expect.soft(await (await api(path)).json()).toMatchObject({ userReportCount: 2 });
    const response = await api(`${path}user-reports/`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ids.slice().reverse().map(eventId => ({
      eventId, event: { eventId }, name: "Sara", email: "sara@example.com", comments: `About ${eventId}`,
      id: expect.any(Number), dateCreated: expect.any(String), user: null,
    })));
  }
  expect(await (await api(`${base}events/${ids[1]}/`, write)).json()).toMatchObject({ userReport: { eventId: ids[1] } });
});

test("only the open event report precedes the event", async ({ server, context, page }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  const ids = [newId(), newId()];
  for (const id of ids) {
    await post(dsn, envelope(id));
    await post(dsn, `{}\n${answer(id, `About ${id}`)}`);
  }
  const issue = (await listIssues(server, session))[0]!;
  for (const id of ids) {
    await page.goto(`${server.url}/issues/${issue.id}/events/${id}`);
    const above = page.getByRole("region", { name: "User feedback", exact: true });
    await expect(above).toContainText(`About ${id}`);
    await expect(above.getByRole("article")).toHaveCount(1);
    const below = page.getByRole("region", { name: "Other feedback" });
    await expect(below).toContainText(`About ${ids.find(other => other !== id)}`);
    await expect(below.getByRole("article")).toHaveCount(1);
    expect(await page.locator('#feedback-title,.event-bar,#other-feedback-title,#comments-title').evaluateAll(nodes => nodes.map(n => n.id))).toEqual(["feedback-title", "", "other-feedback-title", "comments-title"]);
  }
});
