import { withBlockedLogReads } from "../blocked-log-read.ts";
import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { runSdk, serveBrowserApp } from "../sdks.ts";
import { queuedWrites } from "../queued-writes.ts";
import { createToken, type Database, docker, Server, setUp } from "../harness.ts";
import { newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, logIn, test } from "../harness.ts";

function batch(items: unknown[]) {
  return `{}\n${JSON.stringify({type:"log",content_type:"application/vnd.sentry.items.log+json",item_count:items.length})}\n${JSON.stringify({items})}\n`;
}

test("logs commit before success and keep identical siblings", async ({server, context, database}) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, {cookie}), server);
  const record = {timestamp: Date.now()/1000, trace_id:newId(), body:"Retry", level:"fatal"};
  expect((await post(dsn, batch([record, {}, record]))).ok).toBe(true);
  expect(await database.sql("select count(*) from logs where body='Retry' and severity=21")).toBe("2");
  expect(await database.sql("select count(*) from issues")).toBe("0");
  expect(await database.sql("select accepted||':'||bytes||':'||invalid from log_usage")).toBe("2:10:1");
});

test("follow logs from an error and page through tied times", async ({server, page, context}) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, {cookie}), server);
  const trace_id = newId();
  async function evidence(state: string) {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({colorScheme});
      await page.setViewportSize({width:colorScheme === "light" ? 1200 : 360, height:760});
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
      if (state === "error") {
        await page.screenshot({path:`../.tmp/evidence/560/error-full-${colorScheme}.png`,fullPage:true});
        await page.getByText("Checking payment 51", {exact:true}).scrollIntoViewIfNeeded();
      }
      await page.screenshot({path:`../.tmp/evidence/560/${state}-${colorScheme}.png`});
    }
  }
  await page.goto(`${server.url}/organizations/acme/logs`);
  await expect(page.getByText("No logs yet")).toBeVisible();
  await evidence("empty");
  const timestamp = Date.now()/1000;
  const items = Array.from({length:52}, (_, i) => ({trace_id:i>48 ? trace_id : newId(), timestamp, level:i%2 ? "warn":"info", body:`Checking payment ${i}`,attributes:{"sentry.service":{type:"string",value:"checkout"}}}));
  expect((await post(dsn,batch(items))).ok).toBe(true);
  await page.reload();
  await expect(page.getByText("Checking payment 51", {exact:true})).toBeVisible();
  await evidence("list");
  expect((await post(dsn,batch([{...items[0],body:"New arrival"},{...items[0],timestamp:timestamp-10,body:"Late arrival"}]))).ok).toBe(true);
  await page.getByRole("button", {name:"Load more"}).click();
  await expect(page.getByText("Checking payment 0", {exact:true})).toBeVisible();
  await expect(page.locator(".log-list li div > code")).toHaveText([...items.map(item=>item.body).reverse(),"Late arrival"]);
  const error = {event_id:newId(),message:"Card expired",contexts:{trace:{trace_id,span_id:newId().slice(0,16)}}};
  expect((await post(dsn, `{}\n{"type":"event"}\n${JSON.stringify(error)}\n`)).ok).toBe(true);
  await page.goto(`${server.url}/organizations/acme/issues`);
  await page.getByRole("link", {name:/Card expired/}).first().click();
  await expect(page.getByText("Checking payment 51", {exact:true})).toBeVisible();
  await expect(page.getByText("Checking payment 48", {exact:true})).toHaveCount(0);
  await evidence("error");
  await page.getByRole("link", {name:"Open trace"}).first().click();
  await expect(page).toHaveURL(new RegExp(`/traces/${trace_id}`));
});

for (const sdk of ["browser", "node", "python", "go"] as const) {
  test(`read a ${sdk} SDK log`, async ({server, page, context, database}) => {
    const cookie = await logIn(server, context);
    const dsn = dsnFor(await createProject(server, {cookie}), server);
    if (sdk === "browser") {
      await using app = await serveBrowserApp();
      await app.open(page, "logs", dsn);
      await expect.poll(() => database.sql("select count(*) from logs")).toBe("1");
    } else {
      const result = await runSdk(sdk,"logs",dsn);
      expect(result.code,result.output).toBe(0);
    }
    await page.goto(`${server.url}/organizations/acme/logs`);
    await expect(page.getByText("Checkout started", {exact:true})).toBeVisible();
    await page.getByRole("link",{name:"Open trace"}).click();
    await expect(page.getByText("No spans or errors in this trace.")).toBeVisible();
    await expect(page.getByText("Checkout started", {exact:true})).toBeVisible();
  });
}

test("two replicas share monthly log bytes independently of errors", async ({server, database, context}) => {
  const project = await createProject(server, {cookie:await logIn(server,context)});
  const other = await Server.start(database);
  await database.sql("update organizations set monthly_log_bytes=5");
  const data = batch([{timestamp:Date.now()/1000,trace_id:newId(),body:"Retry",level:"warn"}]);
  const send = (target:Server) => post(dsnFor(project,target),data);
  const responses = await queuedWrites(database, () => send(server), () => send(other), "select pg_advisory_xact_lock(560,hashint8(id)) from organizations");
  expect(responses.map(r => r.status).sort()).toEqual([200,429]);
  expect(responses.find(r => r.status===429)!.headers.get("x-sentry-rate-limits")).toContain(":log_byte:organization:");
  await server.kill();
  await server.restart();
  expect((await send(server)).status).toBe(429);
  expect(await database.sql("select count(*) from logs")).toBe("1");
  expect((await post(dsnFor(project,server), `{}\n{"type":"event"}\n${JSON.stringify({event_id:newId(),message:"Independent"})}\n`)).status).toBe(200);
});

test("legacy records, privacy, health checks and SDK discards", async ({server,context,database}) => {
  const dsn = dsnFor(await createProject(server,{cookie:await logIn(server,context)}), server);
  await database.sql(`update projects set privacy='{"filterHealthChecks":true,"scrubEmails":true,"dataScrubber":true,"sensitiveFields":["service.name"]}'`);
  const legacy = {time_unix_nano:String(Date.now())+"000000",severity_text:"WARNING",body:{string_value:"Card for ana@example.com"},attributes:[{key:"service.name",value:{string_value:"canary"}}]};
  const report = {discarded_events:[{category:"log_item",quantity:2,reason:"queue_overflow"},{category:"log_byte",quantity:600,reason:"queue_overflow"}]};
  const data = `{}\n{"type":"otel_log"}\n${JSON.stringify(legacy)}\n{"type":"client_report"}\n${JSON.stringify(report)}\n`;
  expect((await post(dsn,data)).status).toBe(200);
  expect(await database.sql("select body||':'||service||':'||severity from logs")).toBe("Card for [email]:[Filtered]:13");
  expect(await database.sql("select attributes::text from logs")).not.toContain("canary");
  const row = {timestamp:Date.now()/1000,trace_id:newId(),level:"info",body:"GET /health"};
  expect((await post(dsn,batch([row,{...row,body:"Request",attributes:{path:{type:"string",value:"/health"}}}]))).ok).toBe(true);
  expect(await database.sql("select accepted||':'||filtered||':'||discarded||':'||discarded_bytes from log_usage")).toBe("1:2:2:600");
});

test("legacy log bodies and array attributes survive alongside a bad record", async ({server,context}) => {
  const headers = {cookie:await logIn(server,context)};
  const dsn = dsnFor(await createProject(server,headers),server);
  const timeUnixNano = `${Date.now()}000000`;
  const records = [
    {}, {body:42}, {body:{int_value:"9223372036854775807"}},
    {body:{stringValue:4}}, {body:{boolValue:false}},
    {body:{array_value:{values:[{int_value:"1"},{int_value:"2"}]}},
      attributes:[{key:"labels",value:{arrayValue:{values:[{stringValue:"red"},{stringValue:"blue"}]}}}]},
    {body:"last",attributes:{codes:{array_value:{values:[{int_value:"7"}]}}}},
  ];
  const payload = "{}\n" + records.map(record => `{"type":"otel_log"}\n${JSON.stringify({timeUnixNano,...record})}\n`).join("");
  expect((await post(dsn,payload)).status).toBe(200);
  const token = await createToken(server,headers,["event:read"]);
  const response = await fetch(server.url+"/api/0/organizations/acme/logs/",{headers:{Authorization:`Bearer ${token}`}});
  expect(await response.json()).toMatchObject([
    {body:"last",data:{codes:[7]}}, {body:"[1,2]",data:{labels:["red","blue"]}},
    {body:"false"}, {body:"9223372036854775807"}, {body:"42"}, {body:""},
  ]);
});

test("Usage sets independent per-minute project limits and shows refused logs", async ({server, page, context}) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, {cookie});
  const dsn = dsnFor(project,server);
  await page.goto(`${server.url}/organizations/acme/usage`);
  await page.getByLabel(/Logs per minute/).fill("0");
  await page.getByRole("button", {name:"Save log limits"}).click();
  await expect(page.getByText("Log limits saved")).toBeVisible();
  const response = await post(dsn,batch([{timestamp:Date.now()/1000,trace_id:newId(),level:"error",body:"Retry"}]));
  expect(response.status).toBe(429);
  expect(response.headers.get("x-sentry-rate-limits")).toContain(":log_item:project:");
  await page.reload();
  await expect(page.getByText(/1 refused \(5 bytes\)/)).toBeVisible();
});

test("kill during a blocked log write and retain every acknowledged row", async ({server, database, context}) => {
  const dsn = dsnFor(await createProject(server,{cookie:await logIn(server, context)}),server);
  const send = (body:string) => post(dsn,batch([{trace_id:newId(),timestamp:Date.now()/1000,body,level:"info"}]));
  expect((await send("Committed")).status).toBe(200);
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_logs' and wait_event='PgSleep'";
  const blocker = database.sql(`begin; set application_name='hold_logs'; lock table only logs in access exclusive mode; select pg_sleep(40); rollback`).catch(() => undefined);
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    const pending = send("Pending").then(r => r.ok, () => false);
    await expect.poll(() => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query ilike '%logs%'")).toBe("1");
    await server.kill();
    expect(await pending).toBe(false);
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await blocker;
  }
  await server.restart();
  expect(await database.sql("select body from logs")).toBe("Committed");
  expect(await database.sql("select accepted from log_usage")).toBe("1");
});

test("pre-log replica keeps writing errors while a new replica expires receipt days", async ({database}) => {
  // Last published code before the log migration.
  const old = await Server.start(database,{image:"ghcr.io/jerolan/failsafe:c8cb53126cfe65f06975a474f43dcef13b2a828d"});
  const session = await setUp(old);
  const project = await createProject(old,session);
  const current = await Server.start(database);
  const row = {timestamp:Date.now()/1000,trace_id:newId(),level:"info",body:"Rolling upgrade"};
  expect((await post(dsnFor(project,current),batch([row]))).ok).toBe(true);
  expect((await post(dsnFor(project,old),`{}\n{"type":"event"}\n${JSON.stringify({event_id:newId(),message:"Upgrading"})}\n`)).ok).toBe(true);
  expect(await database.sql("select count(*) from events")).toBe("1");
  await database.sql(`do $$ declare d date := (now() at time zone 'UTC')::date-3; begin
    execute format('create table logs_%s partition of logs for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    update logs set day=d;
  end $$`);
  await Server.start(database,{env:{LOGS_RETENTION_DAYS:"30",RETENTION_DAYS:"2"}});
  await expect.poll(() => database.sql("select to_regclass('logs_'||to_char((now() at time zone 'UTC')::date-3,'YYYYMMDD')) is null")).toBe("t");
  expect(await database.sql("select accepted from log_usage")).toBe("1");
});

test("malformed log items count as invalid without swallowing the following error", async ({server,database,context}) => {
  const dsn = dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  const trap = Buffer.from([0,10,255,10]);
  const bad = ["log","otel_log"].flatMap(type => [Buffer.from(`{"type":"${type}","length":${trap.length}}\n`),trap,Buffer.from(`\n{"type":"${type}"}\n{"message":"not an error"}\n`)]);
  const event = {event_id:newId(),message:"Still received"};
  const response = await post(dsn,Buffer.concat([Buffer.from("{}\n"),...bad,Buffer.from(`{"type":"event"}\n${JSON.stringify(event)}\n`),...bad]));
  expect(await response.json()).toEqual({id:event.event_id});
  expect(await database.sql("select count(*) from logs")).toBe("0");
  expect(await database.sql("select invalid from log_usage")).toBe("8");
  expect(await database.sql("select count(*) from events")).toBe("1");
});

test("log admission counts canonical bytes and keeps client reports out of error usage", async ({server, database, context}) => {
  const cookie = await logIn(server,context);
  const project = await createProject(server,{cookie});
  const dsn = dsnFor(project,server);
  const set = async (monthly: object, rate: object) => {
    const r = await fetch(`${server.url}/internal/log-limits`,{method:"PUT",headers:{cookie,"X-Organization":"acme"},body:JSON.stringify({monthly,projects:{[project.slug]:rate}})});
    expect(r.status).toBe(204);
  };
  const item = {timestamp:Date.now()/1000,trace_id:newId(),level:"debug",body:"é",attributes:{id:{type:"integer",value:17},ok:{type:"boolean",value:true}}};
  await set({}, {bytes:14});
  const refused = await post(dsn,batch([item]));
  expect(refused.status).toBe(429);
  expect(refused.headers.get("x-sentry-rate-limits")).toContain(":log_byte:project:");
  await set({items:1}, {bytes:15});
  expect((await post(dsn,batch([item]))).status).toBe(200);
  const second = await createProject(server,{cookie},"","Second");
  const limited = await post(dsnFor(second,server),batch([item]));
  expect(limited.status).toBe(429);
  expect(limited.headers.get("x-sentry-rate-limits")).toContain(":log_item:organization:");
  expect(await database.sql("select sum(accepted)||':'||sum(bytes)||':'||sum(refused_bytes) from log_usage")).toBe("1:15:30");
});

test("queued log batches leave connections for readers", async ({server,context,database}) => {
  const cookie = await logIn(server,context);
  const dsn = dsnFor(await createProject(server,{cookie}),server);
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_quota' and wait_event='PgSleep'";
  const blocker = database.sql(`begin; set application_name='hold_quota'; select pg_advisory_xact_lock(560,hashint8(id)) from organizations; select pg_sleep(40); rollback`).catch(() => undefined);
  const writes:Promise<Response>[] = [];
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    const body = batch([{timestamp:Date.now()/1000,trace_id:newId(),level:"info",body:"Queued"}]);
    for (let i=0;i<30;i++) writes.push(post(dsn,body));
    await expect.poll(() => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event='advisory'")).not.toBe("0");
    const response = await fetch(`${server.url}/internal/projects`, {headers:{cookie}, signal:AbortSignal.timeout(5000)});
    expect(response.status).toBe(200);
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await blocker;
  }
  expect((await Promise.all(writes)).filter(r=>r.ok)).toHaveLength(30);
  expect(await database.sql("select count(*) from logs")).toBe("30");
});

test("queued envelopes can fill the last slots of a monthly quota", async ({server,context,database}) => {
  const dsn = dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  await database.sql("update organizations set monthly_logs=7");
  const body = batch([{timestamp:Date.now()/1000,trace_id:newId(),body:"Retry",level:"info"}]);
  const responses = await Promise.all(Array.from({length:30},()=>post(dsn,body)));
  expect(responses.filter(r=>r.status===200)).toHaveLength(7);
  expect(responses.filter(r=>r.status===429)).toHaveLength(23);
  expect(await database.sql("select count(*) from logs")).toBe("7");
  expect(await database.sql("select accepted||':'||refused from log_usage")).toBe("7:23");
});

test("disconnects cannot cancel another sender or occupy more than two log connections", async ({server,context,database}) => {
  const dsn = dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_abort' and wait_event='PgSleep'";
  const blocker = database.sql(`begin; set application_name='hold_abort'; select pg_advisory_xact_lock(560,hashint8(id)) from organizations; select pg_sleep(40); rollback`).catch(() => undefined);
  const waits = () => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event='advisory' and query like '%pg_advisory_xact_lock(560%'");
  const {origin, username, pathname} = new URL(dsn);
  const send = (body:string, signal?:AbortSignal) => fetch(`${origin}/api${pathname}/envelope/?sentry_key=${username}`,{
    method:"POST",signal,body:batch([{timestamp:Date.now()/1000,trace_id:newId(),body,level:"info"}]),
  });
  const pending: Promise<Response>[] = [];
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    const client = new AbortController();
    const first = send("Disconnected",client.signal).then(r=>r.status, e=>e.name);
    await expect.poll(waits).toBe("1");
    pending.push(send("Live 0"));
    await expect.poll(waits).toBe("2");
    for (let i=1;i<25;i++) pending.push(send(`Live ${i}`));
    client.abort();
    expect(await first).toBe("AbortError");
    expect(await waits()).toBe("2");
    expect(await database.sql("select count(*) from logs")).toBe("0");
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await blocker;
  }
  expect((await Promise.all(pending)).map(r=>r.status)).toEqual(Array(25).fill(200));
  expect(await database.sql("select count(*)||':'||count(distinct body) from logs where body like 'Live %'")).toBe("25:25");
});

test("replicas split queued batches at envelope boundaries before counting any logs", async ({server,context,database}) => {
  const project = await createProject(server,{cookie:await logIn(server,context)});
  const other = await Server.start(database);
  await database.sql("update organizations set monthly_logs=8");
  const send = (target:Server, name:string, n:number) => post(dsnFor(project,target),batch(Array.from({length:n},()=>({timestamp:Date.now()/1000,trace_id:newId(),body:name,level:"info"}))));
  const results = await Promise.all(Array.from({length:20},(_,i)=>send(i%2?server:other,`Group${String(i).padStart(2,"0")}`,3)));
  expect(results.filter(r=>r.status===200)).toHaveLength(2);
  expect(results.filter(r=>r.status===429)).toHaveLength(18);
  const accepted = results.flatMap((r,i)=>r.ok?[`Group${String(i).padStart(2,"0")}`]:[]);
  expect(await database.sql("select string_agg(body,',' order by body) from (select body from logs group by body having count(*)=3) g")).toBe(accepted.join(","));
  expect((await send(other,"LastTwo",2)).status).toBe(200);
  expect(await database.sql("select count(*) from logs")).toBe("8");
  expect(await database.sql("select sum(accepted)||':'||sum(bytes)||':'||sum(refused)||':'||sum(refused_bytes) from log_usage")).toBe("8:56:54:378");
});

function numericLog(body:string, number:string) {
  return batch([{timestamp:Date.now()/1000,trace_id:newId(),level:"info",body,attributes:{a:{type:"double",value:"NUMBER"}}}]).replace('"NUMBER"',number);
}

test("a numeric underflow cannot poison a sibling or a queued sender",async ({server, context, database}) => {
  const dsn = dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  const row = {timestamp:Date.now()/1000,trace_id:newId(),level:"info",body:"Sibling"};
  const mixed = batch([row,{...row,body:"Bad",attributes:{a:{type:"double",value:"NUMBER"}}}]).replace('"NUMBER"','1e-99999');
  expect.soft((await post(dsn,mixed)).status).toBe(200);
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_numeric' and wait_event='PgSleep'";
  const holder = database.sql(`begin; set application_name='hold_numeric'; select pg_advisory_xact_lock(560,hashint8(id)) from organizations; select pg_sleep(40); rollback`).catch(()=>undefined);
  const pending:Promise<Response>[] = [];
  try {
    await expect.poll(()=>database.sql(`select count(*) ${holding}`)).toBe("1");
    for (const count of ["1", "2"]) {
      pending.push(post(dsn,batch([row])));
      await expect.poll(()=>database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event='advisory'")).toBe(count);
    }
    for(let i=0;i<12;i++) pending.push(post(dsn,numericLog("Bad","1e-99999")),post(dsn,batch([{...row,body:`Other ${i}`}])));
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await holder;
  }
  expect.soft((await Promise.all(pending)).map(r=>r.status)).toEqual(Array(26).fill(200));
  expect(await database.sql("select count(*)||':'||count(distinct body) from logs where body<>'Bad'")).toBe("15:13");
  expect(await database.sql("select accepted+invalid from log_usage")).toBe("28");
});

test("PostgreSQL stores every accepted SDK and legacy record across numeric and text boundaries",async ({server,context,database}) => {
  const dsn = dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  await database.sql(`update projects set privacy='{"scrubEmails":true,"dataScrubber":true,"dataScrubberDefaults":true}'`);
  const numbers = ["1e-99999","0e999999999","0e-999999999","1e100000","1e-"+"9".repeat(200),"-1.7e308","5e-324","1.234","0","1.0e-5"];
  const valid = {timestamp:Date.now()/1000,trace_id:newId(),level:"info",body:"safe"};
  const items = numbers.flatMap((_,i)=>["NUMBER"+i,["NUMBER"+i]].map(value=>({...valid,attributes:{value:{type:"double",value}}})));
  const invalid = [
    {x:{type:"string",value:"\0"}}, {"x\0":{type:"string",value:"v"}}, {x:{type:"string",value:"v",unit:"m\0"}},
    {x:{type:"string\0",value:"v"}}, {x:{type:"string",value:[["nested"]]}}, {x:{type:"integer",value:Array(300000).fill(0)}},
    {"service.name":{type:"string",value:"x".repeat(3000)}},
  ];
  let data = batch([...items,...invalid.map(attributes=>({...valid,attributes})),{...valid,body:"a@example.com",attributes:{"service.name":{type:"string",value:"a@example.com"}}}]);
  for (const [i,n] of numbers.entries()) data=data.replaceAll(`"NUMBER${i}"`,n);
  const legacy = numbers.map(n=>`{"type":"otel_log"}\n{"timeUnixNano":"${Date.now()}000000","body":{"stringValue":"legacy"},"attributes":[{"key":"n","value":{"doubleValue":${n}}}]}\n`).join("");
  const malformed = [
    {key:"bad\0",value:{stringValue:"text"}}, {key:"name",value:{stringValue:"\0"}},
    {key:"name",value:{stringValue:[["nested"]]}}, {key:"n",value:{doubleValue:Array(300000).fill(0)}},
    {key:"n",value:{intValue:"9223372036854775808"}}, {key:"service.name",value:{stringValue:"a".repeat(3000)}},
  ].map(attribute=>`{"type":"otel_log"}\n${JSON.stringify({timeUnixNano:`${Date.now()}000000`,body:{stringValue:"legacy"},attributes:[attribute]})}\n`).join("");
  expect((await post(dsn,data+legacy+malformed)).status).toBe(200);
  expect(await database.sql("select count(*) from logs where service='[email]' and body='[email]'")).toBe("1");
  expect(await database.sql("select count(*) from logs")).toBe("16");
  expect(await database.sql("select accepted||':'||invalid from log_usage")).toBe("16:28");
});

test("an invalid event and refused logs both count in one envelope",async ({server,context,database})=>{
  const dsn = dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  await database.sql("update organizations set monthly_logs=0");
  const response = await post(dsn,numericLog("Refused","1")+'{"type":"event"}\n[]\n');
  expect(response.headers.get("x-sentry-rate-limits")).toContain(":log_item:organization:");
  expect(await database.sql("select refused from log_usage")).toBe("1");
  await expect.poll(()=>database.sql("select coalesce(sum(refused),0) from ingestion_outcomes")).toBe("1");
  expect(response.status).toBe(400);
});

test("old log records expire at admission and far future logs display at receipt",async ({server,context,database})=>{
  const dsn = dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  const now = Date.now()/1000;
  const items = [-31*86400,3600,-30].map((delta,i)=>({timestamp:now+delta,trace_id:newId(),level:"info",body:["Old","Future","Recent"][i]}));
  expect((await post(dsn,batch(items))).status).toBe(200);
  expect(await database.sql("select string_agg(body,',' order by event_ns desc) from logs where event_ns<=extract(epoch from now())*1000000000")).toBe("Future,Recent");
  expect(await database.sql("select accepted||':'||invalid from log_usage")).toBe("2:1");
});

async function capture(page:Page,state:string) {
    for (const colorScheme of ["light","dark"] as const) for (const width of [1200,360]) {
      await page.emulateMedia({colorScheme});
      await page.setViewportSize({width,height:850});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if ((width===360 && colorScheme==="dark") || (width===1200 && colorScheme==="light")) {
        const result=await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]).analyze();
        expect(result.violations.map(v=>[v.id,v.nodes.map(n=>n.target)])).toEqual([]);
      }
      await page.screenshot({path:`../.tmp/evidence/562/${state}-${colorScheme}-${width}.png`,fullPage:true});
    }
  }

test("search typed logs and continue across empty ranges", async ({server,context,page}) => {
  const cookie = await logIn(server,context);
  const dsn = dsnFor(await createProject(server,{cookie}),server);
  const record = {timestamp:Date.now()/1000,trace_id:newId(),body:"Payment 10%_ cleared",level:"info",attributes:{region:{type:"string",value:"west"},amount:{type:"integer",value:42,unit:"millisecond"},order_id:{type:"integer",value:"exact-integer"},labels:{type:"string[]",value:["paid","priority"]},reference:{type:"string",value:"x".repeat(120)}}};
  expect((await post(dsn,batch([record,{...record,body:"Declined",attributes:{}}]).replace('"exact-integer"',"9223372036854775807"))).ok).toBe(true);
  await page.goto(`${server.url}/organizations/acme/logs`);
  await expect(page.getByText("Declined")).toBeVisible();
  await capture(page,"list");
  const input = page.getByLabel("Search logs");
  await page.getByLabel("Interval").selectOption("now-1h");
  await input.fill('10%_ region:west region:w* !region:east amount:>=42');
  await input.press("Enter");
  await expect(page.getByText("Declined")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(record.body)).toBeVisible();
  await capture(page,"filtered");
  await page.getByText("Details",{exact:true}).press("Enter");
  const attrs=page.getByRole("table",{name:"Attributes"});
  await expect(attrs.getByRole("rowheader")).toHaveText(["amount","labels","order_id","reference","region"]);
  await expect(attrs.getByRole("row").filter({hasText:"order_id"})).toContainText("9223372036854775807");
  await expect(attrs.getByRole("row").filter({hasText:"amount"})).toContainText(/42.*integer.*millisecond/);
  await expect(attrs.getByRole("row").filter({hasText:"labels"})).toContainText(/paid.*priority.*string/);
  await capture(page,"detail");
  await input.fill("foo OR bar");
  await input.press("Enter");
  await expect(page.getByText(/Unsupported search/)).toBeVisible();
  await capture(page,"error");
  await page.getByLabel("Interval").selectOption("now-30d");
  await input.fill("absent");
  await input.press("Enter");
  await expect(page.getByText("No matching logs")).toBeVisible();
});

test("a database owner can install pg_trgm; restricted installations can search without it",async ({database})=>{
  const role = `owner_${database.name}`;
  await database.sql(`create role ${role} login password 'test-only'; alter database ${database.name} owner to ${role}`);
  await database.sql(`set role ${role}; create extension pg_trgm; drop extension pg_trgm`);
  await database.sql(`alter database ${database.name} owner to postgres; grant usage,create on schema public to ${role}`);
  const server = await Server.start(database,{env:{DATABASE_URL:database.url.replace("postgres:postgres@",`${role}:test-only@`)}});
  expect(await database.sql("select count(*) from pg_extension where extname='pg_trgm'")).toBe("0");
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server,session),server);
  const record = {timestamp:Date.now()/1000,trace_id:newId(),level:"info",body:"fallback-search"};
  expect((await post(dsn,batch([record]))).ok).toBe(true);
  const r = await fetch(`${server.url}/internal/logs?query=fallback`,{headers:session});
  expect(await r.json()).toMatchObject([{body:record.body}]);
});

test("replicas index only closed days and retain late writes",async ({server,database})=>{
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server,session),server);
  const record = {timestamp:Date.now()/1000,trace_id:newId(),level:"info",body:"before rollover"};
  expect((await post(dsn,batch([record]))).ok).toBe(true);
  await database.sql(`do $$ declare d date := (now() at time zone 'UTC')::date-1; begin
    execute format('create table logs_%s partition of logs for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    update logs set day=d;
  end $$`);
  await server.kill();
  await Promise.all([server.restart(),Server.start(database)]);
  await expect.poll(()=>database.sql(`select count(*) from pg_index where indrelid=to_regclass('logs_'||to_char((now() at time zone 'UTC')::date-1,'YYYYMMDD')) and indisvalid and indexrelid::regclass::text like '%_gin'`)).toBe("2");
  await database.sql(`update logs set body='late arrival'`);
  const r = await fetch(`${server.url}/internal/logs?query=late`,{headers:session});
  expect(await r.json()).toMatchObject([{body:"late arrival"}]);
});

for (const expire of [false,true]) test(expire ? "retention races a concurrent log index" : "SIGKILL leaves an invalid log index and two replicas repair it", async ({server,database})=>{
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server,session),server);
  const record = {timestamp:Date.now()/1000,trace_id:newId(),level:"info",body:"search during build"};
  expect((await post(dsn,batch([record]))).ok).toBe(true);
  await server.kill();
  const table = await database.sql(`select 'logs_'||to_char((now() at time zone 'UTC')::date-3,'YYYYMMDD')`);
  await database.sql(`alter database ${database.name} set client_connection_check_interval='50ms';
    do $$ declare d date := (now() at time zone 'UTC')::date-3; begin
      execute format('create table ${table} partition of logs for values from (%L) to (%L)',d,d+1);
      update logs set day=d;
    end $$`);
  const holding = `from pg_stat_activity where datname=current_database() and application_name='log_writer' and wait_event='PgSleep'`;
  const blocker = database.sql(`begin;set application_name='log_writer';lock table ${table} in row exclusive mode;select pg_sleep(55);rollback`).catch(()=>undefined);
  const release = async()=>{
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await blocker;
  };
  const indexes = () => database.sql(`select count(*)||':'||count(*) filter(where indisvalid) from pg_index join pg_class on pg_class.oid=indexrelid join pg_am on pg_am.oid=relam where indrelid=to_regclass('${table}') and amname='gin'`);
  const read = async (app:Server) => {
    const r = await fetch(`${app.url}/internal/logs?query=during`,{headers:session});
    expect(r.status).toBe(200);
    return r.json();
  };
  try {
    await expect.poll(()=>database.sql(`select count(*) ${holding}`)).toBe("1");
    await server.restart();
    const building = () => database.sql(`select count(*) from pg_stat_progress_create_index where datname=current_database() and relid=to_regclass('${table}') and command='CREATE INDEX CONCURRENTLY' and phase='waiting for writers before build'`);
    await expect.poll(building).toBe("1");
    expect(await indexes()).toBe("1:0");
    expect(await read(server)).toMatchObject([{body:record.body}]);
    if (expire) {
      // Release the writer exactly when the retention worker queues behind the build.
      const dropping = database.sql(`do $$ begin loop
        exit when exists(select from pg_locks where database=(select oid from pg_database where datname=current_database()) and relation=to_regclass('${table}') and mode='AccessExclusiveLock' and not granted);
        if clock_timestamp()-statement_timestamp()>interval '15 seconds' then raise exception 'no retention waiter'; end if;
        perform pg_sleep(0.01);
      end loop; perform pg_terminate_backend(pid) ${holding}; end $$`);
      await Promise.all([dropping,Server.start(database,{env:{LOGS_RETENTION_DAYS:"2"}})]);
      await expect.poll(()=>database.sql(`select to_regclass('${table}') is null`)).toBe("t");
      expect(await read(server)).toEqual([]);
      expect(await indexes()).toBe("0:0");
    } else {
      await server.kill();
      await expect.poll(building).toBe("0");
      expect(await indexes()).toBe("1:0");
      const [,other] = await Promise.all([server.restart(),Server.start(database)]);
      expect(await read(other)).toMatchObject([{body:record.body}]);
      await release();
      await expect.poll(indexes).toBe("2:2");
      expect(await read(server)).toMatchObject([{body:record.body}]);
    }
  } finally { await release(); }
});

test("a log cursor exposes no sequence watermark and keeps the first interval",async ({server,database})=>{
  const session=await setUp(server);
  await createProject(server,session);
  const end=new Date().toISOString();
  const ns=BigInt(Date.parse(end)-1000)*1000000n;
  const insert=`insert into logs(project_id,event_ns,severity,environment,service,host,body,attributes,bytes) select 1,${ns},9,'','','',i::text,'{}',1 from generate_series(1,52) i`;
  await database.sql(insert);
  const path=server.url+"/internal/logs?page=1&start=now-1h&end="+end;
  const get=async (url:string)=>{const r=await fetch(url,{headers:session});expect(r.status).toBe(200);return r.json()};
  // Hold a writer with both a tie and an older event across page one.
  const holding="from pg_stat_activity where datname=current_database() and application_name='page_writer' and wait_event='PgSleep'";
  const writer=database.sql(`begin;set application_name='page_writer';insert into logs(project_id,event_ns,severity,environment,service,host,body,attributes,bytes) values (1,${ns},9,'','','','tie','{}',1),(1,${ns-1n},9,'','','','older','{}',1);do $$ begin perform pg_sleep(40); exception when query_canceled then null; end $$;commit`);
  let first;
  try {
    await expect.poll(()=>database.sql(`select count(*) ${holding}`)).toBe("1");
    first=await get(path);
  } finally {
    await database.sql(`select pg_cancel_backend(pid) ${holding}`);
    await writer;
  }
  expect.soft(Buffer.from(first.next,"base64url").toString()).not.toContain("Watermark");
  const next=await get(path.replace("now-1h","now-0m")+"&cursor="+first.next);
  expect(next.until).toBe(first.until);
  expect([...first.items,...next.items].map(row=>row.body)).toEqual([...Array.from({length:52},(_,i)=>String(52-i)),"older"]);
  const a=await get(server.url+"/internal/logs?page=1&start=now-1h");
  expect((await get(server.url+"/internal/logs?page=1&cursor="+a.next)).until).toBe(a.until);
});

test("log read limits, partial links and nanosecond date bounds",async ({server})=>{
  const session=await setUp(server);
  const token=await createToken(server,session,["event:read"]);
  for(const path of ["/internal/logs","/api/0/organizations/acme/logs/","/api/0/organizations/acme/logs/resources/","/internal/logs/stats","/api/0/organizations/acme/logs/stats/"]){
    const headers=path.startsWith("/internal")?session:{Authorization:`Bearer ${token}`};
    const get=(q:string)=>fetch(server.url+path+"?"+q,{headers});
    for(const key of ["query","service","level","project","cursor","host","traceId","environment","resource_type"]){
      expect.soft((await get(key+"="+"x".repeat(2050))).status,key).toBe(400);
    }
    if(path.includes("resources"))continue;
    expect.soft((await get("start=1600-01-01&end=2400-01-01")).status).toBe(400);
    const r=await get('start=now-30d&query=XZ&'+"level=info&".repeat(100));
    expect(r.status).toBe(200);
    if(path.includes("/stats")){
      const data=await r.json();
      if(path.startsWith("/internal"))expect(data.next).toBeTruthy();
      else expect(data).toEqual({intervals:[],series:[]});
      continue;
    }
    expect.soft(r.headers.get("link")).toContain('rel="next"; results="true"');
    expect.soft(r.headers.get("x-hits-scope")).toBe("slice");
  }
});

test("search each log filter alone with and without closed day indexes",async ({server,database})=>{
  const session=await setUp(server);
  const dsn=dsnFor(await createProject(server,session),server);
  const trace_id=newId();
  const attr=(value:string)=>({type:"string",value});
  const record={timestamp:Date.now()/1000-120,trace_id,span_id:"1234567890abcdef",body:"Café PAID",level:"warn",attributes:{"sentry.environment":attr("prod"),"host.name":attr("h1"),"sentry.service":attr("shop"),region:attr("München"),amount:{type:"integer",value:42},cached:{type:"boolean",value:true},labels:{type:"string[]",value:["red","blue"]}}};
  expect((await post(dsn,batch([record]))).ok).toBe(true);
  const verify=async()=>{
    const get=async(k:string,v:string)=>fetch(server.url+"/internal/logs?page=1&"+new URLSearchParams({[k]:v}),{headers:session});
    for(const [key,yes,no] of [["project","shop","missing"],["level","warn","info"],["trace",trace_id,newId()],["start","now-1h","now-1m"],["service","shop","store"],["environment","prod","stage"],["host","h1","h2"],["query","Café","café"],["query","region:München","region:münchen"],["query","region:Mün*","region:mün*"],["query","!region:west","!region:München"],["query","amount:>=42","amount:>42"],["query","amount:42","amount:4*"],["query","cached:true","cached:t*"],["query","labels[*]:r*","labels:*red*"],["query","labels[*]:blue","labels[*]:orange"]] as const){
      for(const v of [yes,no]){
        const r=await get(key,v);
        expect.soft((await r.json()).items,`${key}=${v}`).toHaveLength(v===yes?1:0);
      }
    }
    for (const [field,match,miss] of [
      ["severity","warn","error"], ["level","warn","info"],
      ["trace",trace_id,newId()], ["span_id","1234567890abcdef","1234567890abcdee"],
    ]) {
      for (const term of [`${field}:${match}`,`!${field}:${miss}`,`${field}:[${match},${miss}]`]) {
        expect.soft((await (await get("query",term)).json()).items,term).toHaveLength(1);
      }
      for (const term of [`${field}:${miss}`,`!${field}:${match}`]) {
        expect.soft((await (await get("query",term)).json()).items,term).toHaveLength(0);
      }
    }
    for (const term of ["severity:unknown","!trace:bad","span_id:*","level:>2","!severity[*]:error"]) {
      expect.soft((await get("query",term)).status,term).toBe(400);
    }
    for(const q of ["labels[*]:[a,b]","labels[*]:>1","tags[amount,number]:4*"])expect.soft((await get("query",q)).status).toBe(400);
  };
  await verify();
  await server.kill();
  await database.sql(`do $$ declare d date := (now() at time zone 'UTC')::date-1; begin execute format('create table logs_%s partition of logs for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);update logs set day=d; end $$`);
  await server.restart();
  await expect.poll(()=>database.sql(`select count(*) from pg_index where indrelid=to_regclass('logs_'||to_char((now() at time zone 'UTC')::date-1,'YYYYMMDD')) and indisvalid and indexrelid::regclass::text like '%_gin'`)).toBe("2");
  await verify();
});

test("a shared absolute log range survives Apply and slow projects preserve edits",async ({server,context,page})=>{
  await createProject(server,{cookie:await logIn(server,context)});
  let release!:()=>void;
  const gate=new Promise<void>(r=>release=r);
  await page.route("**/internal/projects",async route=>{await gate;await route.continue()});
  await page.goto(`${server.url}/organizations/acme/logs?start=2026-01-01&end=2026-01-02&project=shop`);
  const search=page.getByLabel("Search logs");
  await search.fill("draft");release();
  await expect(page.locator("select[name=project]").locator('option[value=shop]')).toHaveCount(1);
  await expect.soft(search).toHaveValue("draft",{timeout:1000});
  await expect.soft(page.getByLabel("Interval").locator('option:checked')).toContainText("2026-01-02",{timeout:1000});
  await search.press("Enter");
  await expect(page).toHaveURL(/query=draft/);
  expect(new URL(page.url()).searchParams.get("end")).toBe("2026-01-02");
});

test("a 200 row log request bounds memory and returns a continuation",async ({database})=>{
  const app=await Server.start(database,{memory:"512m"});
  const session=await setUp(app);
  await createProject(app,session);
  const token=await createToken(app,session,["event:read"]);
  await database.sql(`insert into logs(project_id,event_ns,severity,environment,service,host,body,attributes,bytes) select 1,(extract(epoch from now())*1e9)::bigint-i,9,'','','',repeat('x',2097152),'{}',2097152 from generate_series(1,200)i`);
  const id=await docker("inspect","-f","{{.Id}}",app.container);
  const peak=async()=>Number(await (await import("node:fs/promises")).readFile(`/sys/fs/cgroup/system.slice/docker-${id}.scope/memory.peak`,"utf8"));
  console.log("large page before",await peak());
  try {
    const r=await fetch(app.url+"/api/0/organizations/acme/logs/?limit=200",{headers:{Authorization:`Bearer ${token}`}});
    expect(r.status).toBe(200);
    expect(r.headers.get("link")).toContain('rel="next"; results="true"');
    const data=await r.arrayBuffer();
    expect(data.byteLength).toBeLessThan(12<<20);
    console.log("large page bytes and peak",data.byteLength,await peak());
  } finally {console.log("large page OOM",await docker("inspect","-f","{{.State.OOMKilled}}",app.container))}
});

test("log slices include each lower edge once and reach the oldest day",async({server,database})=>{
  const session=await setUp(server);
  await createProject(server,session);
  const url=server.url+"/internal/logs?page=1&start=2026-01-01&end=2026-01-31";
  await database.sql(`insert into logs(project_id,event_ns,severity,environment,service,host,body,attributes,bytes) select 1,extract(epoch from (date '2026-01-01'+i)::timestamp at time zone 'UTC')::bigint*1000000000,9,'','','',case when i=0 then 'oldest' else i::text end,'{}',1 from generate_series(-1,30)i`);
  for(const filter of ["","&query=oldest"]){
    const bodies=[];
    let cursor="";
    do {
      const r=await fetch(url+filter+cursor,{headers:session});
      expect(r.status).toBe(200);
      const data=await r.json();
      expect(data.until).toBe("2026-01-31T00:00:00Z");
      bodies.push(...data.items.map((x:{body:string})=>x.body));
      cursor=data.next?"&cursor="+data.next:"";
    } while(cursor);
    expect(bodies).toEqual(filter?["oldest"]:[...Array.from({length:29},(_,i)=>String(29-i)),"oldest"]);
  }
});

test("one broken index cannot starve another closed day",async({server,database})=>{
  await server.kill();
  await database.sql(`do $$ declare d date;begin for d in select (now() at time zone 'UTC')::date-i from generate_series(1,2)i loop
    execute format('create table logs_%s partition of logs for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end loop; end $$`);
  const yesterday=await database.sql(`select 'logs_'||to_char((now() at time zone 'UTC')::date-1,'YYYYMMDD')`);
  // A name collision is permanent. A blocked writer should only delay one pass.
  await database.sql(`create index ${yesterday}_attributes_gin on projects(id)`);
  const holding="from pg_stat_activity where datname=current_database() and application_name='log_idle_writer' and state='idle in transaction'";
  const {spawn}=await import('node:child_process');
  const writer=spawn('docker',['exec','-i',database.server,'psql','-U','postgres','-d',database.name]);
  writer.stdin.write(`begin;set application_name='log_idle_writer';lock table ${yesterday} in row exclusive mode;\n`);
  const valid=()=>database.sql(`select count(*) from pg_index where indrelid=to_regclass('logs_'||to_char((now() at time zone 'UTC')::date-2,'YYYYMMDD')) and indisvalid and indexrelid::regclass::text like '%_gin'`);
  try {
    await expect.poll(()=>database.sql(`select count(*) ${holding}`)).toBe('1');
    await server.restart();
    await expect.poll(valid,{timeout:15000}).toBe('2');
    expect(await database.sql(`select indisvalid from pg_index where indexrelid=to_regclass('${yesterday}_body_gin')`)).toBe('f');
  } finally { writer.stdin.end('rollback;\n'); }
  await database.sql(`drop index ${yesterday}_attributes_gin`);
  await server.kill();await server.restart();
  await expect.poll(()=>database.sql(`select count(*) from pg_index where indrelid='${yesterday}'::regclass and indisvalid and indexrelid::regclass::text like '%_gin'`)).toBe('2');
});

test("log read budgets end lock waits and return an explicit error",async({server,database})=>{
  const session=await setUp(server);
  await createProject(server,session);
  const token=await createToken(server,session,["event:read"]);
  await withBlockedLogReads(database, async () => {
    for(const path of ["/internal/logs","/api/0/organizations/acme/logs/","/api/0/organizations/acme/logs/resources/","/internal/logs/stats","/api/0/organizations/acme/logs/stats/"]){
      const r=await fetch(server.url+path,{headers:path.startsWith("/internal")?session:{Authorization:`Bearer ${token}`}});
      expect(r.status).toBe(503);
      expect((await r.json()).detail).toContain("timed out");
    }
  });
  expect((await fetch(server.url+"/internal/logs",{headers:session})).status).toBe(200);
});

async function cancelFirstLogScan(database: Database, url: string, cookie: string) {
  // Hold only until the first reader abandons its lock request. The second
  // transaction has a different virtual transaction ID even on the same PID.
  const blocker=database.sql(`begin;set application_name='slow_slice';lock only logs in access exclusive mode;
    do $$ declare first_reader text;begin loop
      select virtualtransaction into first_reader from pg_locks where database=(select oid from pg_database where datname=current_database()) and relation='logs'::regclass and mode='AccessShareLock' and not granted limit 1;
      exit when first_reader is not null;
      if clock_timestamp()-statement_timestamp()>interval '10 seconds' then raise exception 'no reader'; end if;
      perform pg_sleep(0.01);
    end loop;
    while exists(select from pg_locks where virtualtransaction=first_reader and relation='logs'::regclass and not granted) loop perform pg_sleep(0.01); end loop;
    end $$;commit`);
  await expect.poll(()=>database.sql(`select count(*) from pg_stat_activity where datname=current_database() and application_name='slow_slice' and wait_event='PgSleep'`)).toBe("1");
  const [response]=await Promise.all([fetch(url,{headers:{cookie}}),blocker]);
  return response;
}

test("dense retry resumes across tied timestamps without dropping older matches", async ({server,database})=>{
  const session=await setUp(server);
  await createProject(server,session);
  await database.sql(`insert into logs(project_id,event_ns,severity,environment,service,host,body,attributes,bytes)
    select 1,(extract(epoch from now()-interval '1 minute')*1000000000)::bigint,9,'','','',
      case when i=1 then 'Invoice old' when i=904 then 'Invoice below' when i=905 then 'Invoice boundary'
        when i=5000 then 'Invoice new' else 'Checkout started' end,'{}',16
    from generate_series(1,5000) i order by i`);
  const url=server.url+"/internal/logs?page=1&start=now-1d&query=Invoice";
  const direct=await fetch(url,{headers:session});
  expect(direct.status).toBe(200);
  expect((await direct.json()).items).toMatchObject([{body:"Invoice new"},{body:"Invoice boundary"}]);
  const r=await cancelFirstLogScan(database,url,session.cookie);
  expect(r.status).toBe(200);
  const page=await r.json();
  expect(page.items).toMatchObject([{body:"Invoice new"},{body:"Invoice boundary"}]);
  expect(page.next).toBeTruthy();
  const next=await fetch(url+"&cursor="+page.next,{headers:session});
  expect(next.status).toBe(200);
  expect(await next.json()).toMatchObject({items:[{body:"Invoice below"},{body:"Invoice old"}],next:""});

  const rare=url.replace("query=Invoice","query=old");
  const empty=await cancelFirstLogScan(database,rare,session.cookie);
  expect(empty.status).toBe(200);
  const partial=await empty.json();
  expect(partial.items).toEqual([]);
  expect(partial.next).toBeTruthy();
  const later=await fetch(rare+"&cursor="+partial.next,{headers:session});
  expect(later.status).toBe(200);
  expect(await later.json()).toMatchObject({items:[{body:"Invoice old"}],next:""});
});

test("a cancelled scan retries a smaller suffix without skipping the prefix",async({server,database})=>{
  const session=await setUp(server);
  const dsn=dsnFor(await createProject(server,session),server);
  const rows=[1,5].map(hours=>({timestamp:Date.now()/1000-hours*3600,trace_id:newId(),level:"info",body:`retry ${hours}`}));
  expect((await post(dsn,batch(rows))).ok).toBe(true);
  const path=server.url+"/internal/logs?page=1&start=now-1d&query=retry";
  const r=await cancelFirstLogScan(database,path,session.cookie);
  expect(r.status).toBe(200);
  const first=await r.json();
  expect(first.items).toMatchObject([{body:"retry 1"}]);
  expect(first.next).toBeTruthy();
  const last=await (await fetch(path+"&cursor="+first.next,{headers:session})).json();
  expect(last.items).toMatchObject([{body:"retry 5"}]);
  expect(last.next).toBe("");
});

test("one Apply searches oldest logs sequentially and follows an old trace",async({server,page,context})=>{
  const dsn=dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  const trace_id=newId();
  const items=[29.5,20].map(age=>({timestamp:Date.now()/1000-age*86400,body:age===20?"Trace twenty days ago":"Rarest marker",trace_id,level:"info"}));
  expect((await post(dsn,batch(items))).ok).toBe(true);
  await page.goto(server.url+"/organizations/acme/logs");
  await expect(page.getByText("No logs yet")).toBeVisible();
  let active=0,peak=0,calls=0;
  const searched=(url:string)=>new URL(url).pathname==="/internal/logs" && new URL(url).searchParams.get("query")==="Rarest";
  page.on("request",r=>{if(searched(r.url())){calls++;peak=Math.max(peak,++active)}});
  page.on("requestfinished",r=>{if(searched(r.url()))active--});
  await page.getByLabel("Interval").selectOption("now-30d");
  await page.getByLabel("Search logs").fill("Rarest");
  await page.getByRole("button",{name:"Apply"}).press("Enter");
  await expect(page.getByText("Rarest marker")).toBeVisible();
  expect(peak).toBe(1);expect(calls).toBe(30);
  await page.getByRole("link",{name:"Open trace"}).press("Enter");
  await expect(page.getByText("Trace twenty days ago")).toBeVisible();
  await expect(page.getByText("Rarest marker")).toBeVisible();
  await capture(page,"old-trace");
});

for(const action of ["Stop","filter","leave","503"])test(`later log request: ${action}`,async({server,page,context,database})=>{
  const dsn=dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  const items=[0,2].map(age=>({timestamp:Date.now()/1000-age*86400,body:age?"Order completed":"Order started",trace_id:newId(),level:"info"}));
  expect((await post(dsn,batch(items))).ok).toBe(true);
  const cursors:string[]=[];
  let release!:()=>void;
  const gate=new Promise<void>(r=>release=r);
  await page.route("**/internal/logs?*",async route=>{
    const params=new URL(route.request().url()).searchParams;
    if(params.get("query")==="Order"){
      cursors.push(params.get("cursor")??"");
      if(cursors.length===2){
        await gate;
      }
    }
    await route.continue();
  });
  try {
    await page.goto(server.url+"/organizations/acme/logs?query=Order&start=now-7d");
    await expect(page.getByText("Order started")).toBeVisible();
    await expect.poll(()=>cursors.length,{timeout:3000}).toBe(2);
    if(action==="503"){
      // The table lock affects both readers. Let the independent count finish first.
      await expect(page.getByRole("region",{name:"Log volume"})).toContainText("2 logs total");
      await withBlockedLogReads(database, async () => {
        const response = page.waitForResponse(r => r.url().includes("/internal/logs?") && r.url().includes("cursor="));
        release();
        expect((await response).status()).toBe(503);
        await expect(page.getByRole("alert")).toContainText("shorter interval");
      });
      await expect(page.getByText("Order started")).toBeVisible();
      await capture(page,"retry");
      await page.getByRole("button",{name:/Retry|Try again/}).press("Enter");
    }else{
      const cancelled=page.waitForEvent("requestfailed",r=>r.url().includes("/internal/logs?")&&r.url().includes("cursor="));
      if(action==="Stop"){
        await expect(page.getByText(/Searched .*UTC/)).toBeVisible();
        await capture(page,"searching");
        await page.getByRole("button",{name:"Stop",exact:true}).press("Enter");
      }else if(action==="filter"){
        await page.getByLabel("Search logs").fill("unrelated");
        await page.getByLabel("Search logs").press("Enter");
      }else await page.getByRole("link",{name:"Issues",exact:true}).first().click();
      // Let React commit the navigation before releasing the held response.
      // Otherwise it can finish before the old list unmounts.
      if(action==="filter")await expect(page.getByText("No matching logs")).toBeVisible();
      if(action==="leave"){
        await expect(page).toHaveURL(server.url+"/organizations/acme/issues");
        // This project only received logs. The Issues heading is transient while the list loads.
        await expect(page.getByRole("heading",{name:"No issues yet",exact:true})).toBeVisible();
      }
      release();await cancelled;
      if(action!=="Stop"){
        await expect(page.getByText("Order started")).toHaveCount(0);
        await expect(page.getByText("Order completed")).toHaveCount(0);
        return;
      }
      await expect(page.getByText("Order started")).toBeVisible();
      await capture(page,"partial");
      await page.getByRole("button",{name:"Continue search"}).press("Enter");
    }
    await expect(page.getByText("Order completed")).toBeVisible();
    await expect(page.getByText("Order started")).toHaveCount(1);
    expect(cursors[2]).toBe(cursors[1]);
    expect(cursors.filter(c=>!c)).toHaveLength(1);
    await expect(page.getByRole("alert")).toHaveCount(0);
  }finally{release()}
});

test("automatic search pauses on its deadline and never declares an unfinished range empty",async({server,page,context})=>{
  await logIn(server,context);
  await page.clock.install();
  let release!:()=>void;
  const gate=new Promise<void>(r=>release=r);
  let calls=0;
  await page.route("**/internal/logs?*",async route=>{
    if(++calls===2)await gate;
    await route.continue();
  });
  try {
    await page.goto(server.url+"/organizations/acme/logs?query=missing&start=now-30d");
    await expect.poll(()=>calls).toBe(2);
    await page.clock.fastForward(16000);
    await expect(page.getByText(/Search paused/)).toBeVisible();
    await expect(page.getByText("No matching logs")).toHaveCount(0);
    release();
    await page.getByRole("button",{name:"Continue search"}).press("Enter");
    await expect(page.getByText("No matching logs")).toBeVisible();
  }finally{release()}
});

test("a full log page stops at fifty even when a slice crosses the boundary",async({server,context,page})=>{
  const dsn=dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server);
  const now=Date.now()/1000;
  const items=Array.from({length:75},(_,i)=>({timestamp:now-Math.floor(i/30)*86400,trace_id:newId(),body:`Invoice ${i}`,level:"info"}));
  expect((await post(dsn,batch(items))).ok).toBe(true);
  await page.goto(server.url+"/organizations/acme/logs?query=Invoice&start=now-7d");
  const list=page.getByRole("list",{name:"Logs, newest first"});
  await expect(list.getByRole("listitem")).toHaveCount(50);
  await page.getByRole("button",{name:"Load more"}).press("Enter");
  await expect(list.getByRole("listitem")).toHaveCount(75);
  await expect(page.getByRole("button",{name:"Stop",exact:true})).toHaveCount(0);
});
