import { newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, logIn, test } from "../harness.ts";

const id = (n: number) => n.toString(16).padStart(16, "0");
function checkout() {
  const start_timestamp = Math.floor(Date.now()/1000)-2;
  const trace = { trace_id: newId(), span_id: id(1), op: "http.server", status: "internal_error" };
  const span = (n: number, parent: number, op: string, description: string, start: number, end: number) => ({
    span_id: id(n), parent_span_id: id(parent), op, description, status: "ok",
    start_timestamp: start_timestamp + start, timestamp: start_timestamp + end,
  });
  const transaction = { event_id: newId(), transaction: "POST /checkout", environment: "production",
    start_timestamp, timestamp: start_timestamp + 1, contexts: {trace}, spans: [
      span(2, 1, "http.client", "POST payments.example.com", .2, .8),
      span(3, 2, "db.sql", "SELECT total FROM orders", .3, .5),
      span(4, 1, "cache.get", "cart", .05, .15),
      span(5, 2, "db.sql", "UPDATE orders SET paid = true", .4, .6),
    ] };
  return { transaction, trace, span };
}

async function send(dsn: string, type: string, data: object) {
  expect((await post(dsn, `{}\n${JSON.stringify({type})}\n${JSON.stringify(data)}\n`)).status).toBe(200);
}

test("follow a trace in both directions and count overlapping SQL once", async ({server, page, context}) => {
  const session = {cookie: await logIn(server, context)};
  const shop = await createProject(server, session);
  const payments = await createProject(server, session, "", "Payments");
  const {transaction, trace} = checkout();
  const error = newId();
  await send(dsnFor(payments, server), "event", {event_id: error, message: "Payment declined", contexts: {trace}});
  await send(dsnFor(shop, server), "transaction", transaction);
  await page.goto(`${server.url}/organizations/acme/performance?view=transactions`);
  await page.getByRole("link", {name:"POST /checkout"}).press("Enter");
  const list = page.getByRole("list", {name:"Span waterfall"});
  await expect(list.getByRole("listitem")).toHaveCount(5);
  expect(await list.ariaSnapshot()).toMatch(/Level 3.*db.sql/s);
  await expect(list.getByRole("listitem").nth(3)).toContainText(/Level 3.*db.sql.*300 ms.*200 ms.*ok/);
  await expect(page.getByRole("listitem").filter({hasText:/db.sql.*300 ms.*30%/})).toBeVisible();
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({colorScheme});
    await page.setViewportSize({width: colorScheme === "light" ? 1200 : 360, height:760});
    await expect(page.getByRole("link", {name:/Payment declined/})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
    if (process.env.WATERFALL_EVIDENCE) await page.screenshot({path:`../.tmp/evidence/553/${colorScheme}.png`});
  }
  await page.getByRole("link", {name:/Payment declined/}).press("Enter");
  await expect(page).toHaveURL(new RegExp(`/events/${error}$`));
  await page.getByRole("link", {name:/POST \/checkout/}).press("Enter");
  await expect(list).toBeVisible();
});

test("navigate ten thousand ingested children with skew, a missing parent and a cycle", async ({server, page, context, database}) => {
  const session = {cookie: await logIn(server, context)};
  const shop = await createProject(server, session);
  const {transaction, span} = checkout();
  transaction.spans = [span(2, 20000, "work", "early", -.2, .1), span(3, 4, "work", "loop", 0, .2), span(4, 3, "work", "late", .1, 2)];
  await send(dsnFor(shop, server), "transaction", transaction);
  for (let i = 5; i <= 10001; i += 500) {
    const items = Array.from({length:Math.min(500,10002-i)}, (_,j) => ({
      trace_id: transaction.contexts.trace.trace_id, span_id:id(i+j), parent_span_id:id(i+j === 5 ? 1 : i+j-1),
      name:`step ${i+j}`, status:"ok", is_segment:false, start_timestamp: transaction.start_timestamp+.3,
      end_timestamp:transaction.timestamp, attributes:{"sentry.segment.id":{type:"string", value:id(1)}},
    }));
    expect((await post(dsnFor(shop, server), `{}\n${JSON.stringify({type:"span",content_type:"application/vnd.sentry.items.span.v2+json",item_count:items.length})}\n${JSON.stringify({items})}\n`)).ok).toBe(true);
  }
  expect(await database.sql("select count(*) from spans")).toBe("10001");
  await page.goto(`${server.url}/organizations/acme/performance?view=transactions`);
  await page.evaluate(() => new PerformanceObserver(list => {for (const e of list.getEntries()) document.body.dataset.longest = String(Math.max(Number(document.body.dataset.longest ?? 0), e.duration));}).observe({type:"longtask"}));
  const start = Date.now();
  await page.getByRole("link", {name:"POST /checkout"}).click();
  await expect(page.getByText(/Missing parent/).first()).toBeVisible();
  await expect(page.getByText(/-200 ms/).first()).toBeVisible();
  await page.getByRole("button", {name:"Last page"}).press("Enter");
  await expect(page.getByText("late", {exact:true})).toBeVisible();
  await page.getByRole("button", {name:"Previous", exact:true}).press("Enter");
  await expect(page.getByText(/Cycle/).first()).toBeVisible();
  await expect(page.getByText("Level 9998", {exact:true})).toBeVisible();
  const elapsed = Date.now()-start;
  const longest = await page.evaluate(() => Number(document.body.dataset.longest ?? 0));
  console.log({elapsed, longest});
  expect(elapsed).toBeLessThan(3000);
  expect(longest).toBeLessThan(250);
});
