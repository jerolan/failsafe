import type { Page } from "@playwright/test";
import { envelope, newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, listIssues, logIn, type Server, setUp, test } from "../harness.ts";
import { runSdk, serveBrowserApp } from "../sdks.ts";

/** Sends one event. A text is the exact JSON. */
const send = (dsn: string, event: object | string, id = newId()) =>
  post(dsn, `{"event_id":"${id}"}\n{"type":"event"}\n${typeof event === "string" ? event : JSON.stringify(event)}\n`);

const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const pager = (page: Page, name: string) => page.getByRole("navigation", { name: "Events" }).getByRole("link", { name });

/** Moves to another event, and waits until the page shows it. */
async function go(page: Page, name: string) {
  const url = page.url();
  await pager(page, name).click();
  await expect(page).not.toHaveURL(url);
  await expect(page.getByText(new URL(page.url()).pathname.split("/").at(-1)!)).toBeVisible();
}

async function openIssue(server: Server, page: Page, title: string | RegExp) {
  await page.goto(`${server.url}/issues`);
  await page.getByRole("table").getByRole("link", { name: title }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
}

// What each application in sdks/ sends in its case "rich". The first item is the
// error, and the second one is its cause.
const python = {
  errors: ["RuntimeError: Cannot charge 20", "ZeroDivisionError: division by zero"],
  code: ['raise RuntimeError(f"Cannot charge {amount}") from error', "return amount / 0"],
  place: /app\.py:\d+ in charge/, breadcrumb: "Added book", tag: "release billing@2.0.1",
};
const real = {
  python,
  "python-1": python,
  node: {
    errors: ["Error: Cannot load order 1234", /^SyntaxError: /],
    code: ["throw new Error(`Cannot load order ${id}`, { cause });", 'JSON.parse("{broken");'],
    place: /app\.mjs:\d+:\d+ in loadOrder/, breadcrumb: "Added book", tag: "user.username ana",
  },
  go: {
    errors: ["*fmt.wrapError: cannot load order 1234: connection refused", "*errors.errorString: connection refused"],
    code: [], place: /main\.go:\d+ in rich/, breadcrumb: "Added book", tag: "release worker@0.9.0",
  },
  browser: {
    errors: ["Error: Cannot show the cart", /^TypeError: Cannot read properties of null/],
    code: [], place: /app\.js:\d+:\d+ in Object\.rich/, breadcrumb: "The cart is old", tag: /^browser\.name .*Chrome/,
  },
};
for (const [sdk, sent] of Object.entries(real)) {
  test(`the page of an error from the real ${sdk} SDK shows its details`, async ({ server, context, page }) => {
    const session = { cookie: await logIn(server, context) };
    const dsn = dsnFor(await createProject(server, session), server);
    if (sdk === "browser") {
      await using app = await serveBrowserApp();
      await app.open(page, "rich", dsn);
      await expect.poll(async () => (await listIssues(server, session)).length).toBe(1);
    } else {
      await runSdk(sdk as "python", "rich", dsn);
    }
    await openIssue(server, page, sent.errors[0]!);

    const errors = region(page, "Exception").getByRole("article");
    await expect(errors.getByRole("heading")).toHaveText(sent.errors);
    for (const [i, line] of sent.code.entries()) await expect(errors.nth(i).locator("mark").first()).toContainText(line);
    await expect(errors.first().getByRole("listitem").filter({ hasText: sent.place }).first()).toBeVisible();
    await expect(region(page, "Breadcrumbs")).toContainText(sent.breadcrumb);
    await expect(region(page, "Tags").getByRole("row", { name: "payment card" })).toBeVisible();
    await expect(region(page, "Tags").getByRole("row", { name: sent.tag })).toBeVisible();
    await expect(region(page, "User").getByRole("row", { name: "email ana@example.com" })).toBeVisible();
    await expect(region(page, "order").getByRole("row", { name: "total 19.5" })).toBeVisible();
    if (sdk === "browser") await expect(region(page, "Request")).toContainText("http://127.0.0.1");
    else await expect(region(page, "Request")).toHaveCount(0);
  });
}

const frame = (name: string, in_app: boolean) => ({
  filename: `${name}.py`, function: name, lineno: 12, in_app,
  pre_context: ["", "def x():"], context_line: `    call_${name}()`, post_context: ["    return 1"], vars: { size: `${name} is large` },
});

test("application frames show first, and library frames when the developer asks", async ({ server, context, page }) => {
  const dsn = dsnFor(await createProject(server, { cookie: await logIn(server, context) }), server);
  const frames = [frame("server", false), frame("cart", true), frame("orm", false), frame("model", true), frame("driver", false)];
  await send(dsn, { exception: { values: [{ type: "ValueError", value: "Bad cart", stacktrace: { frames } }] } });
  await openIssue(server, page, "ValueError: Bad cart");
  const names = region(page, "Exception").getByRole("listitem");
  await expect(names).toHaveText([/model/, /cart/]);
  // The most recent call in the application is open.
  await expect(page.getByText("call_model()")).toBeVisible();
  await expect(page.getByText("model is large")).toBeVisible();
  await expect(page.getByText("call_cart()")).toBeHidden();
  await names.nth(1).click();
  await expect(page.getByText("call_cart()")).toBeVisible();
  await page.getByRole("button", { name: "Show 3 library frames" }).click();
  await expect(names).toHaveText([/driver/, /model/, /orm/, /cart/, /server/]);
  await page.getByRole("button", { name: "Hide library frames" }).click();
  await expect(names).toHaveText([/model/, /cart/]);

  // If the SDK found no application frame, all frames show.
  await send(dsn, { exception: { values: [{ type: "KeyError", value: "x", stacktrace: { frames: [frame("one", false), frame("two", false)] } }] } });
  await openIssue(server, page, "KeyError: x");
  await expect(names).toHaveText([/two/, /one/]);
});

test("a server request shows its address, headers, and body", async ({ server, context, page }) => {
  const dsn = dsnFor(await createProject(server, { cookie: await logIn(server, context) }), server);
  await send(dsn, { message: "Bad request", request: { method: "POST", url: "https://shop.example.com/pay", query_string: "?step=2&name=Ana%20B", headers: [["Accept", "text/html"]], cookies: "theme=dark; lang=es", data: { card: "[Filtered]" } } });
  await openIssue(server, page, "Bad request");
  const request = region(page, "Request");
  await expect(request).toContainText("POST https://shop.example.com/pay");
  for (const name of ["step 2", "name Ana B", "Accept text/html", "theme dark", "lang es"]) await expect(request.getByRole("row", { name })).toBeVisible();
  await expect(request).toContainText('"card": "[Filtered]"');
});

test("a developer moves between the events of an issue", async ({ server, context, page }) => {
  const dsn = dsnFor(await createProject(server, { cookie: await logIn(server, context) }), server);
  const event = (n: string) => ({ message: "Payment failed", tags: { n } });
  for (const n of ["1", "2", "3"]) await send(dsn, event(n));
  await send(dsn, { message: "Another issue" });
  // These events can share one commit, and then they have the same time.
  await Promise.all(Array.from({ length: 30 }, (_, i) => send(dsn, event(`p${i}`))));

  await openIssue(server, page, "Payment failed");
  const n = region(page, "Tags").getByRole("row", { name: /^n / }).getByRole("cell");
  await expect(n).toHaveText(/^p/);
  await expect(pager(page, "Next")).toHaveCount(0);
  await expect(pager(page, "Last")).toHaveCount(0);
  await go(page, "First");
  await expect(n).toHaveText("1");
  await expect(pager(page, "Previous")).toHaveCount(0);
  await expect(pager(page, "First")).toHaveCount(0);
  const seen = [await n.innerText()];
  while (await pager(page, "Next").count()) {
    await go(page, "Next");
    seen.push(await n.innerText());
  }
  expect(seen.slice(0, 3)).toEqual(["1", "2", "3"]);
  expect(seen).toHaveLength(33);
  expect(new Set(seen).size, "no event shows two times").toBe(33);
  await go(page, "Previous");
  await expect(n).toHaveText(seen[31]!);
  await go(page, "Last");
  await expect(n).toHaveText(seen[32]!);
  // The address of an event can be shared.
  await page.reload();
  await expect(n).toHaveText(seen[32]!);
});

test("an event with missing or unusual fields opens", async ({ server, context, page }) => {
  test.setTimeout(90_000);
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  const huge = "a number that JavaScript cannot hold";
  const odd = [5, "text", null, [], {}, [null, 7, "x", [], { a: { b: [1] } }], { values: 5 }, { values: [null, 7, "x", {}] }, true, huge, "\u0000\uD800"];
  const fields = ["exception", "breadcrumbs", "tags", "user", "request", "contexts", "extra", "threads", "message", "logentry", "modules", "sdk", "timestamp", "level", "platform", "release", "stacktrace"];
  const events: object[] = [{}];
  for (const value of odd) {
    events.push(Object.fromEntries(fields.map((field) => [field, value])));
    // The same value one level below.
    const frame = { function: value, lineno: value, colno: value, context_line: value, pre_context: value, post_context: value, vars: value, in_app: value, filename: value };
    events.push({
      exception: { values: [{ type: "Odd", value, mechanism: value, stacktrace: value }, { type: value, value: "Odd", stacktrace: { frames: [frame, value] } }] },
      breadcrumbs: { values: [{ timestamp: value, message: value, data: value, category: value, level: value, type: value }] },
      request: { url: value, headers: value, data: value, query_string: value, cookies: value, env: value, method: value },
      contexts: { odd: value, trace: value }, tags: { odd: value }, user: { id: value }, sdk: { name: value, version: value },
    });
  }
  for (const event of events) expect((await send(dsn, JSON.stringify(event).replaceAll(`"${huge}"`, "1e400"))).status).toBe(200);

  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(String(error)));
  let opened = 0;
  for (const { id } of await listIssues(server, session)) {
    await page.goto(`${server.url}/issues/${id}`);
    await expect(page.getByRole("navigation", { name: "Events" })).toBeVisible();
    for (opened++; await pager(page, "Previous").count(); opened++) await go(page, "Previous");
  }
  expect(opened).toBe(events.length);
  expect(failures).toEqual([]);
});

test("one field of a wrong type does not hide the fields after it", async ({ server, context, page }) => {
  const dsn = dsnFor(await createProject(server, { cookie: await logIn(server, context) }), server);
  await send(dsn, '{"exception":{"values":[{"type":"ValueError","value":"Bad cart","stacktrace":{"frames":[{"function":"load","module":7,"in_app":"yes","lineno":"x"}]}}]},"breadcrumbs":[{"message":7},{"message":"Added book"}],"tags":[["shop","one"],{"key":"color","value":"red"},5],"user":{"id":12345678901234567890},"transaction":"/pay"}');
  await openIssue(server, page, "ValueError: Bad cart");
  await expect(page.getByText("/pay", { exact: true })).toBeVisible();
  for (const name of ["shop one", "color red"]) await expect(region(page, "Tags").getByRole("row", { name })).toBeVisible();
  // A large number keeps all its digits.
  await expect(region(page, "User")).toContainText("12345678901234567890");
  await expect(region(page, "Breadcrumbs")).toContainText("Added book");
});

test("data from an event cannot run code in the browser", async ({ server, context, page }) => {
  const dsn = dsnFor(await createProject(server, { cookie: await logIn(server, context) }), server);
  const attack = `"><img src=x onerror="window.pwned=1"><script>window.pwned=1</script><svg onload=window.pwned=1>`;
  const link = "javascript:window.pwned=1";
  const all = { a: attack, b: link, [attack]: attack };
  await send(dsn, {
    exception: { values: [{ type: attack, value: attack, mechanism: { type: attack }, stacktrace: { frames: [{ filename: link, abs_path: link, function: attack, module: attack, context_line: attack, pre_context: [attack], post_context: [attack], vars: all, in_app: true, lineno: 1 }] } }] },
    breadcrumbs: [{ message: attack, category: attack, type: attack, level: attack, data: { ...all, url: link } }],
    request: { url: link, method: attack, headers: { ...all, Referer: link }, query_string: attack, data: attack, cookies: all, env: all },
    message: attack, user: { ...all, email: attack }, tags: { ...all, url: link }, contexts: { [attack]: all, order: all }, extra: all, modules: all,
    transaction: attack, release: attack, environment: attack, server_name: attack, platform: attack, sdk: { name: attack, version: attack }, level: attack,
  });
  await openIssue(server, page, /img src=x/);
  await expect(region(page, "Request")).toContainText(attack);
  await expect(region(page, "Exception").locator("mark")).toHaveText(attack);
  await page.locator("summary", { hasText: "Packages" }).click();
  const main = page.getByRole("main");
  await expect(main.locator("img, script, svg:not(.trend), iframe, object")).toHaveCount(0);
  expect(await main.locator("a").evaluateAll((links) => (links as HTMLAnchorElement[]).map(({ protocol }) => protocol).filter((protocol) => protocol !== "http:"))).toEqual([]);
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);
  // A second layer: the browser refuses inline code on this page.
  await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "window.pwned = 1";
    document.body.append(script);
  });
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);
});

test("only members of the organization read an event", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const id = newId();
  await post(dsnFor(project, server), envelope(id));
  const [issue] = await listIssues(server, session);
  const status = async (path: string, headers: Record<string, string> = { cookie: session.cookie }) => (await fetch(`${server.url}/internal/issues/${path}`, { headers })).status;
  const paths = [`${issue!.id}`, `${issue!.id}/events/latest`, `${issue!.id}/events/${id}`];
  for (const path of paths) expect([await status(path), await status(path, {})]).toEqual([200, 401]);
  for (const path of ["999", "x", "99999999999999999999", `${issue!.id}/events/x`, `${issue!.id}/events/${newId()}`]) expect(await status(path), path).toBe(404);
  // No interface makes a second organization yet.
  await database.sql("insert into organizations (name, slug) values ('Other', 'other'); update projects set organization_id = (select id from organizations where slug = 'other')");
  for (const path of paths) expect(await status(path)).toBe(404);
});

test("node_modules frames marked in app stay out of the culprit and initial stack", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  for (const fn of ["connect", "reconnect"]) {
    const frames = [
      { filename: "/app.js", function: "charge", in_app: true },
      { filename: "/node_modules/client/index.js", function: fn, in_app: true },
    ];
    expect((await send(dsn, { platform: "node", exception: { values: [{ type: "Fault", value: "Offline", stacktrace: { frames } }] } })).status).toBe(200);
  }
  expect(await listIssues(server, { cookie })).toMatchObject([{ culprit: "charge(/app.js)", event_count: 2 }]);
  await openIssue(server, page, "Fault: Offline");
  const names = region(page, "Exception").getByRole("listitem");
  await expect(names).toHaveText([/charge/]);
  await page.getByRole("button", { name: /Show 1 library frame/ }).click();
  await expect(names).toHaveText([/reconnect/, /charge/]);
});
