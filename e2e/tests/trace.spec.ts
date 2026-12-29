import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, logIn, test } from "../harness.ts";

function service(dsn: string, headers?: string) {
  return promisify(execFile)(process.execPath, ["sdks/node/trace.mjs", ...(headers ? [headers] : [])],
    {env: {SENTRY_DSN: dsn, PATH: process.env.PATH}});
}

test("follow two SDK services and reload for late spans and errors", async ({server, page, context}) => {
  const session = {cookie: await logIn(server, context)};
  const shop = await createProject(server, session);
  const api = await createProject(server, session, "", "Payments API");
  const {stdout} = await service(dsnFor(shop, server));
  const headers = JSON.parse(stdout);
  expect(headers.baggage).toContain("sentry-trace_id=" + headers["sentry-trace"].split("-")[0]);
  await page.goto(`${server.url}/organizations/acme/performance?view=transactions`);
  await page.getByRole("link", {name:"POST /checkout"}).click();
  await page.getByRole("link", {name:"View trace"}).press("Enter");
  const rows = page.locator("ol.waterfall li");
  await expect(rows).toHaveCount(2);
  await service(dsnFor(api, server), stdout);
  await page.reload();
  await expect(rows).toHaveCount(5);
  await expect(rows.nth(2)).toContainText(/Level 3.*Payments API.*POST \/payments/);
  await expect(rows.nth(3)).toContainText(/Level 4.*db.sql/);
  await expect(rows.last()).toContainText("Payment declined");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({colorScheme});
    await page.setViewportSize({width: colorScheme === "light" ? 1200 : 360, height:760});
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
    if (process.env.TRACE_EVIDENCE) await page.screenshot({path:`../.tmp/evidence/554/${colorScheme}.png`});
  }
  await rows.last().getByRole("link").press("Enter");
  await page.getByRole("link", {name:"View trace"}).press("Enter");
  await expect(rows).toHaveCount(5);
});

test("error alone, streamed children with a missing parent and colliding IDs", async ({server, page, context}) => {
  const session = {cookie: await logIn(server, context)};
  const shop = await createProject(server, session);
  const api = await createProject(server, session, "", "Payments");
  const trace_id = newId(), span_id = newId().slice(0,16);
  const error = {event_id:newId(), message:"Card expired", contexts:{trace:{trace_id,span_id}}};
  expect((await post(dsnFor(shop,server), `{}\n{"type":"event"}\n${JSON.stringify(error)}\n`)).ok).toBe(true);
  await page.goto(`${server.url}/organizations/acme/issues`);
  await page.getByRole("link", {name:/Card expired/}).first().click();
  await page.getByRole("link", {name:"View trace"}).click();
  const rows = page.locator("ol.waterfall li");
  await expect(rows).toHaveCount(1);
  const end_timestamp = Date.now()/1000;
  for (const project of [shop,api]) {
    const items = [{trace_id,span_id,parent_span_id:"abcdabcdabcdabcd",name:"lookup",is_segment:false,status:"ok",start_timestamp:end_timestamp-1,end_timestamp}];
    expect((await post(dsnFor(project,server), `{}\n{"type":"span","content_type":"application/vnd.sentry.items.span.v2+json","item_count":1}\n${JSON.stringify({items})}\n`)).ok).toBe(true);
  }
  await page.reload();
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({hasText:"lookup"})).toHaveCount(2);
  await expect(page.getByText("Some parts of this trace are unavailable.")).toBeVisible();
});

test("page through a wide trace across three projects", async ({server, context, page, database}) => {
  const session = {cookie: await logIn(server, context)};
  const trace_id = newId();
  const start = Math.floor(Date.now()/1000)-60;
  const projects = await Promise.all(["Shop", "Payments", "Ledger"].map(name => createProject(server, session, "", name)));
  const id = (n: number) => n.toString(16).padStart(16,"0");
  for (let i=1; i<=100; i++) {
    const start_timestamp = start + i/10;
    const trace = {trace_id, span_id:id(i),op:"task"};
    const spans = Array.from({length:100}, (_,j) => ({span_id:id(i*1000+j),parent_span_id:id(i),op:"work",
      start_timestamp,timestamp:start_timestamp+.01,description:`step ${i}.${j}`}));
    const data = {event_id:newId(),transaction:`job ${i}`,contexts:{trace},start_timestamp,timestamp:start_timestamp+.05,spans};
    expect((await post(dsnFor(projects[i%3]!,server), `{}\n{"type":"transaction"}\n${JSON.stringify(data)}\n`)).ok).toBe(true);
  }
  await page.goto(`${server.url}/organizations/acme/traces/${trace_id}`);
  await expect(page.getByText("1–50 of 10100 parts")).toBeVisible();
  await page.getByRole("button", {name:"Last page"}).click();
  await expect(page.locator("ol.waterfall li").last()).toContainText("step 100.99");
  if (process.env.TRACE_PLAN) {
    const {readFile} = await import("node:fs/promises");
    const source = await readFile("../internal/issues/waterfall.go", "utf8");
    const query = source.split("`with visible")[1]!.split("`, identity")[0]!
      .replace("`+identity.Projects(ctx)+`", "active_projects").replaceAll("$1", "1").replaceAll("$2", `'${trace_id}'::uuid`);
    const plan = await database.sql(`explain (analyze,buffers) with visible${query}`);
    console.log(plan.split("\n").filter(line => /Time:|Buffers:|_\d{8} |Subplans Removed/.test(line) && !line.includes("never executed")).slice(0,45));
  }
});

test("a delayed error falls between requests by SDK time", async ({server, page, context}) => {
  const session = {cookie: await logIn(server, context)};
  const dsn = dsnFor(await createProject(server, session),server);
  const trace_id = newId();
  const start = Math.floor(Date.now()/1000)-7200;
  for (const offset of [0, 10]) {
    const trace = {trace_id,span_id:newId().slice(0,16),op:"http.server"};
    const data = {event_id:newId(),transaction:offset ? "Retry payment" : "Authorize payment",contexts:{trace},
      start_timestamp:start+offset,timestamp:start+offset+1};
    expect((await post(dsn, `{}\n{"type":"transaction"}\n${JSON.stringify(data)}\n`)).ok).toBe(true);
  }
  const error = {event_id:newId(),message:"Offline timeout",timestamp:new Date((start+5)*1000).toISOString(),contexts:{trace:{trace_id}}};
  expect((await post(dsn, `{}\n{"type":"event"}\n${JSON.stringify(error)}\n`)).ok).toBe(true);
  await page.goto(`${server.url}/organizations/acme/traces/${trace_id}`);
  const rows = page.locator("ol.waterfall li");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toContainText(/Offline timeout.*Start 5,000 ms/);
  await expect(rows.last()).toContainText("Retry payment");
});

test("missing, invalid, far past and far future times use receipt; small skew is preserved", async ({server, context, database}) => {
  const session = {cookie: await logIn(server, context)};
  const dsn = dsnFor(await createProject(server, session),server);
  const trace_id = newId();
  const soon = Math.floor(Date.now()/1000)+30;
  for (const timestamp of [undefined, "bad", 1, soon+3600, soon]) {
    const error = {event_id:newId(),message:"Timeout",timestamp,contexts:{trace:{trace_id}}};
    expect((await post(dsn, `{}\n{"type":"event"}\n${JSON.stringify(error)}\n`)).ok).toBe(true);
  }
  const response = await fetch(`${server.url}/internal/traces/${trace_id}`, {headers:session});
  const trace = await response.json();
  expect(trace.parts).toHaveLength(5);
  expect(Date.parse(trace.started)+trace.parts[4].start).toBeCloseTo(soon*1000, -1);
  expect(await database.sql("select count(*) from trace_links where event_time=received_at")).toBe("4");
});
