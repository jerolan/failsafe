import { runSdk, serveBrowserApp } from "../sdks.ts";
import { queuedWrites } from "../queued-writes.ts";
import { Server, setUp } from "../harness.ts";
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
  await expect(page.locator(".log-list li div > code")).toHaveText(items.map(item=>item.body).reverse());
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
    pending.push(post(dsn,batch([row])),post(dsn,batch([row])));
    await expect.poll(()=>database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event='advisory'")).toBe("2");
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

test("search typed logs and continue across empty ranges", async ({server,context,page}) => {
  const cookie = await logIn(server,context);
  const dsn = dsnFor(await createProject(server,{cookie}),server);
  const record = {timestamp:Date.now()/1000,trace_id:newId(),body:"Payment 10%_ cleared",level:"info",attributes:{region:{type:"string",value:"west"},amount:{type:"integer",value:42}}};
  expect((await post(dsn,batch([record,{...record,body:"Declined",attributes:{}}]))).ok).toBe(true);
  await page.goto(`${server.url}/organizations/acme/logs`);
  async function capture(state:string) {
    for (const colorScheme of ["light","dark"] as const) for (const width of [1200,360]) {
      await page.emulateMedia({colorScheme});
      await page.setViewportSize({width,height:850});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({path:`../.tmp/evidence/562/${state}-${colorScheme}-${width}.png`,fullPage:true});
    }
  }
  await expect(page.getByText("Declined")).toBeVisible();
  await capture("list");
  const input = page.getByLabel("Search logs");
  await page.getByLabel("Interval").selectOption("now-1h");
  await input.fill('10%_ region:west region:w* !region:east amount:>=42');
  await input.press("Enter");
  await expect(page.getByText("Declined")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(record.body)).toBeVisible();
  await capture("filtered");
  await page.getByText("Details",{exact:true}).press("Enter");
  await expect(page.getByText(/integer/)).toBeVisible();
  await capture("detail");
  await input.fill("foo OR bar");
  await input.press("Enter");
  await expect(page.getByText(/Unsupported search/)).toBeVisible();
  await capture("error");
  await page.getByLabel("Interval").selectOption("now-30d");
  await input.fill("absent");
  await input.press("Enter");
  const more = page.getByRole("button",{name:"Continue search"});
  await expect(more).toBeVisible();
  await capture("partial");
  const before = await page.getByRole("status").filter({hasText:"Searched"}).innerText();
  await more.click();
  await expect(page.getByText(before)).toHaveCount(0);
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
  await expect.poll(()=>database.sql(`select count(*) from pg_indexes where tablename ~ '^logs_[0-9]{8}$' and indexname like '%_gin'`)).toBe("2");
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
