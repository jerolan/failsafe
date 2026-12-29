import { newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, logIn, Server, setUp, test } from "../harness.ts";
import { runSdk } from "../sdks.ts";

function stream(...items: object[]) {
  return `{}\n${JSON.stringify({type:"span", content_type:"application/vnd.sentry.items.span.v2+json", item_count:items.length})}\n${JSON.stringify({items})}\n`;
}

test("stream checkout from Node and Python", async ({server, database, page, context}) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, {cookie});
  for (const sdk of ["node", "python"] as const) {
    const result = await runSdk(sdk, "telemetry", dsnFor(project, server));
    expect(result.code, result.output).toBe(0);
    expect(await database.sql("select count(*) from spans where segment_id=span_id")).toBe(sdk === "node" ? "1" : "2");
  }
  await page.goto(`${server.url}/organizations/acme/performance`);
  await expect(page.locator("tbody tr").filter({hasText:"checkout"})).toHaveCount(2);
  await page.goto(`${server.url}/organizations/acme/usage`);
  await expect(page.getByRole("table", {name:"Span usage"}).locator('[data-label="Accepted"]')).toHaveText("2");
});

test("children before roots survive retries across replicas and a crash", async ({database}) => {
  const first = await Server.start(database);
  const session = await setUp(first);
  const project = await createProject(first,session);
  const second = await Server.start(database);
  const dsn = dsnFor(project,second);
  const trace_id = newId(), span_id = newId().slice(0,16), child = newId().slice(0,16);
  const end_timestamp = Date.now()/1000, start_timestamp = end_timestamp-1;
  const base = {trace_id, start_timestamp, end_timestamp, status:"ok"};
  const attr = (value:string) => ({type:"string",value});
  const query = stream({...base, span_id:child, parent_span_id:span_id, name:"lookup", is_segment:false,
    attributes:{"sentry.op":attr("db.sql"),"sentry.segment.id":attr(span_id),"db.query.text":attr("SELECT name FROM users WHERE id IN (123,456)"),password:attr("secret")}});
  const root = stream({...base,span_id,name:"checkout",is_segment:true});
  expect((await post(dsnFor(project,first),query)).ok).toBe(true);
  expect(await database.sql("select count(*) from transactions")).toBe("0");
  const transaction = `{}\n{"type":"transaction"}\n${JSON.stringify({transaction:"checkout",event_id:newId(),start_timestamp,timestamp:end_timestamp,contexts:{trace:{trace_id,span_id}},spans:[child,newId().slice(0,16)].map(id=>({span_id:id,parent_span_id:span_id,trace_id,start_timestamp,timestamp:end_timestamp,op:"db.sql",description:"SELECT name FROM users WHERE id IN ('secret')"}))})}\n`;
  const results = await Promise.all(Array.from({length:12},(_,i)=>post(i%2 ? dsn : dsnFor(project,first),i%2 ? root : transaction)));
  expect(results.every(r=>r.ok)).toBe(true);
  await first.kill();
  for (const payload of [root,query,transaction]) expect((await post(dsn,payload)).ok).toBe(true);
  expect(await database.sql("select count(*) from transactions")).toBe("1");
  expect(await database.sql("select count(*) from spans")).toBe("3");
  expect(await database.sql("select count(distinct group_hash) from spans where category='db' and parent_span_id=segment_id")).toBe("1");
  const rows = await database.sql("select row_to_json(s) from spans s");
  expect(rows).toContain("users");
  expect(rows).not.toMatch(/secret|123,456/);
  expect(await (await fetch(`${second.url}/internal/usage`,{headers:session})).json()).toMatchObject([{spans:3,transactions:1}]);
});

test("charge only fresh spans and keep error capacity", async ({server,database}) => {
  const session = await setUp(server);
  const project = await createProject(server,session);
  const dsn = dsnFor(project,server);
  const key = `${server.url}/internal/projects/${project.slug}/keys/${new URL(dsn).username}`;
  expect((await fetch(key,{method:"PUT",headers:session,body:JSON.stringify({rateLimit:{count:1,window:86400}})})).ok).toBe(true);
  expect((await fetch(`${server.url}/internal/limits`,{method:"PUT",headers:session,body:JSON.stringify({monthly:2,shares:{}})})).ok).toBe(true);
  const end_timestamp = Date.now()/1000;
  const span = {trace_id:newId(),span_id:newId().slice(0,16),name:"GET secret",status:"ok",is_segment:false,start_timestamp:end_timestamp-0.5,end_timestamp,
    attributes:{"sentry.op":{type:"string",value:"cache.get"}}};
  const next = {...span,span_id:newId().slice(0,16)};
  expect((await post(dsn,stream(span))).status).toBe(200);
  expect((await post(dsn,stream(span,next))).status).toBe(200);
  expect((await post(dsn,stream(next))).status).toBe(200);
  const refused = await post(dsn,stream({...span,span_id:newId().slice(0,16)}));
  expect(refused.status).toBe(429);
  expect(refused.headers.get("x-sentry-rate-limits")).toContain(":span:organization:organization_quota");
  expect(await database.sql("select count(*) from spans where description='GET *' and duration=500")).toBe("2");
  expect((await post(dsn,'{}\n{"type":"event"}\n{"message":"still here"}\n')).status).toBe(200);
  await post(dsn,'{}\n{"type":"client_report"}\n{"discarded_events":[{"category":"span","reason":"sample_rate","quantity":4}]}\n');
  await expect.poll(async () => (await fetch(`${server.url}/internal/usage`,{headers:session})).json()).toMatchObject([{accepted:1,spans:2,discardedSpans:4,refusedSpans:1,refused:0}]);
});

test("enforce the v2 container limits", async ({server,database}) => {
  const dsn = dsnFor(await createProject(server,await setUp(server)),server);
  const span = {trace_id:newId(),span_id:newId().slice(0,16),start_timestamp:1,end_timestamp:2,status:"ok",name:"lookup"};
  expect((await post(dsn,stream({...span,name:"z".repeat(10<<20)}))).status).toBe(413);
  expect((await post(dsn,stream(span)+stream(span).slice(3))).status).toBe(413);
  expect((await post(dsn,stream(span).replace('"item_count":1','"item_count":2'))).status).toBe(400);
  expect(await database.sql("select count(*) from spans")).toBe("0");
});

test("a blocked span batch leaves the error writer available", async ({server,database}) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server,session),server);
  const holder = database.sql("begin; set application_name='hold_spans'; lock table only spans in access exclusive mode; select pg_sleep(40); rollback").catch(() => undefined);
  const blocked = "from pg_stat_activity where datname=current_database() and application_name='hold_spans' and wait_event='PgSleep'";
  const pending: Promise<Response>[] = [];
  try {
    await expect.poll(() => database.sql(`select count(*) ${blocked}`)).toBe("1");
    const end_timestamp = Date.now()/1000;
    for (let i=0;i<30;i++) pending.push(post(dsn,stream({trace_id:newId(),span_id:newId().slice(0,16),status:"ok",name:"waiting",start_timestamp:end_timestamp-1,end_timestamp})));
    await expect.poll(async () => Number(await database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%store_transaction_spans%'"))).toBeGreaterThan(0);
    expect((await post(dsn,'{}\n{"type":"event"}\n{"message":"independent"}\n')).status).toBe(200);
    expect(await database.sql("select count(*) from events")).toBe("1");
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${blocked}`);
    await holder;
    expect((await Promise.all(pending)).every(response => response.ok)).toBe(true);
  }
  expect(await database.sql("select count(*) from spans")).toBe("30");
});

test("both formats retain the same scrubbed operation", async ({server,database}) => {
  const session = await setUp(server);
  const project = await createProject(server,session);
  const dsn = dsnFor(project,server);
  expect((await fetch(`${server.url}/internal/projects/${project.slug}`,{method:"PUT",headers:session,body:JSON.stringify({scrubEmails:true,sensitiveFields:["sentry.release"]})})).ok).toBe(true);
  const trace_id = newId(), root = newId().slice(0,16), end_timestamp = Date.now()/1000, start_timestamp = end_timestamp-1;
  const base = {trace_id,start_timestamp,parent_span_id:root};
  const attr = (value:string) => ({type:"string",value});
  const legacy = {transaction:"checkout",contexts:{trace:{trace_id,span_id:root}},start_timestamp,timestamp:end_timestamp,
    spans:[{...base,span_id:newId().slice(0,16),timestamp:end_timestamp,op:"http.client",description:"GET https://api.example.com/private?email=test@example.org",status:"internal_error"}]};
  expect((await post(dsn,`{}\n{"type":"transaction"}\n${JSON.stringify(legacy)}\n`)).status).toBe(200);
  const http = {...base,span_id:newId().slice(0,16),end_timestamp,name:"request",status:"error",attributes:{
    "sentry.segment.id":attr(root),"http.request.method":attr("GET"),"url.full":attr("https://cdn.example.com/private"),"sentry.kind":attr("client")}};
  const other = {...base,span_id:newId().slice(0,16),end_timestamp,name:"notify test@example.org",status:"ok",is_segment:true,attributes:{"sentry.release":attr("private")}};
  expect((await post(dsn,stream(http,other,{...http,span_id:"bad"}))).status).toBe(200);
  expect(await database.sql(`select count(*) from spans where status='error' and category='http' and op='http.client' and duration=1000 and segment_id=parent_span_id and description='GET https://*.example.com'`)).toBe("2");
  expect(await database.sql("select count(distinct group_hash) from spans where category='http'")).toBe("1");
  expect(await database.sql("select row_to_json(s) from spans s union all select row_to_json(t) from transactions t")).not.toMatch(/test@example|private/);
});

function checkout(children: number) {
  const trace_id = newId(), span_id = newId().slice(0,16), timestamp = Date.now()/1000;
  const timing = {start_timestamp:timestamp-1, timestamp};
  return `{}\n{"type":"transaction"}\n${JSON.stringify({event_id:newId(),transaction:"checkout",...timing,
    contexts:{trace:{trace_id,span_id}},spans:Array.from({length:children},()=>({...timing,trace_id,span_id:newId().slice(0,16),parent_span_id:span_id,op:"db",description:"SELECT id FROM cart"}))})}\n`;
}

test("a DSN window only charges errors and a span refusal keeps the transaction", async ({server,database}) => {
  const session = await setUp(server);
  const project = await createProject(server,session);
  const dsn = dsnFor(project,server);
  const put = (path:string,body:unknown) => fetch(`${server.url}/internal/${path}`,{method:"PUT",headers:session,body:JSON.stringify(body)});
  expect((await put(`projects/${project.slug}/keys/${new URL(dsn).username}`,{rateLimit:{count:1,window:86400}})).ok).toBe(true);
  expect((await post(dsn,checkout(3))).status).toBe(200);
  expect(await database.sql("select count(*) from spans")).toBe("4");
  expect((await put("limits",{monthly:4,shares:{}})).ok).toBe(true);
  const body = checkout(2);
  for (const payload of [body,body]) expect((await post(dsn,payload)).status).toBe(200);
  expect(await database.sql("select count(*) from transactions")).toBe("2");
  expect(await database.sql("select count(*) from spans")).toBe("4");
  await expect.poll(async () => (await fetch(`${server.url}/internal/usage`,{headers:session})).json()).toMatchObject([{transactions:2,refusedSpans:3,refusedTransactions:0}]);
});

test("filter streamed children by segment name before charging quota", async ({server,database}) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server,session),server);
  expect((await fetch(`${server.url}/internal/limits`,{method:"PUT",headers:session,body:JSON.stringify({monthly:1,shares:{}})})).ok).toBe(true);
  const trace_id = newId(), span_id = newId().slice(0,16), end_timestamp = Date.now()/1000;
  const base = {trace_id,span_id,start_timestamp:end_timestamp-1,end_timestamp,status:"ok",attributes:{"sentry.segment.name":{type:"string",value:"GET /healthz"}}};
  expect((await post(dsn,stream({...base,parent_span_id:span_id,span_id:newId().slice(0,16),name:"SELECT 1"}))).ok).toBe(true);
  expect((await post(dsn,stream({...base,name:"probe",is_segment:true}))).ok).toBe(true);
  expect((await post(dsn,stream({...base,span_id:newId().slice(0,16),name:"healthcheck",attributes:{"sentry.segment.name":{type:"string",value:"GET /cart"}}}))).ok).toBe(true);
  expect(await database.sql("select count(*) from transactions")).toBe("0");
  expect(await database.sql("select count(*) from spans")).toBe("1");
  await expect.poll(async () => (await fetch(`${server.url}/internal/usage`,{headers:session})).json()).toMatchObject([{spans:1,filteredSpans:2,refusedSpans:0}]);
});

test("transaction retries across the last transaction-only image", async ({database}) => {
  // Last transaction writer before migration 0049. Its prepared calls must still work.
  const old = await Server.start(database,{image:"ghcr.io/jerolan/failsafe:b1e1584eac05c353dacdf01ffec24dae013dfe2b"});
  const session = await setUp(old);
  const project = await createProject(old,session);
  const current = await Server.start(database);
  const before = dsnFor(project,old), after = dsnFor(project,current);
  const key = `${current.url}/internal/projects/${project.slug}/keys/${new URL(after).username}`;
  expect((await fetch(key,{method:"PUT",headers:session,body:JSON.stringify({rateLimit:{count:1,window:86400}})})).ok).toBe(true);
  for (const dsns of [[before,after],[after,before],[before,after]] as const) {
    const body = checkout(2);
    for (const dsn of dsns) expect((await post(dsn,body)).status).toBe(200);
  }
  const concurrent = checkout(1);
  expect((await Promise.all([before,after].map(dsn=>post(dsn,concurrent)))).every(r=>r.ok)).toBe(true);
  expect(await database.sql("select count(*) from transactions")).toBe("4");
  expect(await database.sql("select count(*) from transaction_windows")).toBe("0");
});

test("a late retry finds the original receipt partition", async ({server,database}) => {
  const dsn = dsnFor(await createProject(server,await setUp(server)),server);
  const end_timestamp = Date.now()/1000;
  const span = {trace_id:newId(),span_id:newId().slice(0,16),name:"lookup",status:"ok",start_timestamp:end_timestamp-1,end_timestamp};
  expect((await post(dsn,stream(span))).ok).toBe(true);
  await database.sql(`do $$ declare d date := current_date-29; begin
    execute format('create table spans_%s partition of spans for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    update spans set day=d; update span_days set day=d; end $$`);
  expect((await post(dsn,stream(span,{...span,span_id:newId().slice(0,16)}))).ok).toBe(true);
  expect(await database.sql("select count(*) from spans")).toBe("2");
  expect(await database.sql("select count(*) from spans where day=current_date-29")).toBe("1");
});
