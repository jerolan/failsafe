import { AxeBuilder } from "@axe-core/playwright";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, logIn, Server, setUp, test } from "../harness.ts";

const id = (n: number) => n.toString(16).padStart(16, "0");
const secret = "never-store-556";
function checkout() {
  const start = Math.floor(Date.now()/1000)-3;
  return {event_id:newId(), transaction:"Checkout", contexts:{trace:{trace_id:newId(),span_id:id(1),op:"request"}},
    start_timestamp:start,timestamp:start+2,spans:Array.from({length:6}, (_,i) => ({
      span_id:id(i+2),parent_span_id:id(1),op:"db.sql",start_timestamp:start+i*.02,timestamp:start+i*.02+(i ? .015 : 1),
      description:i ? `SELECT price, stock FROM books WHERE isbn = '${secret}'` : "SELECT count(*) FROM orders",
    }))};
}
function classic(t: ReturnType<typeof checkout>) {
  return `{}\n{"type":"transaction"}\n${JSON.stringify(t)}\n`;
}
function streamed(t: ReturnType<typeof checkout>) {
  const {trace_id,span_id} = t.contexts.trace;
  const attr = (value:string) => ({type:"string",value});
  const root = {trace_id,span_id,status:"ok",name:"checkout",is_segment:true,start_timestamp:t.start_timestamp,end_timestamp:t.timestamp};
  const children = t.spans.map(s => ({trace_id,span_id:s.span_id,parent_span_id:span_id,status:"ok",name:"lookup",is_segment:false,
    start_timestamp:s.start_timestamp,end_timestamp:s.timestamp,attributes:{"sentry.op":attr(s.op),"sentry.segment.id":attr(span_id),"db.query.text":attr(s.description)}}));
  return {root,children};
}
function stream(...items: object[]) {
  return `{}\n${JSON.stringify({type:"span",content_type:"application/vnd.sentry.items.span.v2+json",item_count:items.length})}\n${JSON.stringify({items})}\n`;
}
const path = "/internal/performance/findings";

test("show slow and repeated queries once across replicas without retaining SQL literals", async ({server,database,page,context}) => {
  const headers = {cookie:await logIn(server,context)};
  const shop = await createProject(server,headers);
  const other = await Server.start(database);
  const t = checkout();
  for (const response of await Promise.all([server,other].map(s => post(dsnFor(shop,s), classic(t))))) expect(response.status).toBe(200);
  const list = await fetch(server.url+path,{headers});
  expect(list.status).toBe(200);
  const rows = await list.json();
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(expect.objectContaining({kind:"n+1",count:1,description:"SELECT price , stock FROM books WHERE isbn = ?"}));
  const detail = await (await fetch(`${other.url}/internal/performance/shop/${t.event_id}`,{headers})).json();
  expect(detail.findings).toContainEqual(expect.objectContaining({kind:"n+1",source:id(2),parent:id(1),count:5,spans:t.spans.slice(1).map(s=>s.span_id)}));
  expect(JSON.stringify([rows,detail])).not.toContain(secret);
  for (const table of ["spans","query_findings","transactions"]) expect(await database.sql(`select row_to_json(t) from ${table} t`)).not.toContain(secret);
  expect(await database.sql("select count(nullif(detector,'')) from spans")).toBe("0");
  expect(await database.sql("select count(*) from issues")).toBe("0");
  expect(await database.sql("select count(*) from alerts")).toBe("0");
  await page.goto(`${server.url}/organizations/acme/performance`);
  await page.getByRole("link",{name:"Query findings"}).press("Enter");
  await expect(page.getByText("SELECT count(*) FROM orders", {exact:true})).toBeVisible();
  const check = async (name:string) => {
    for (const colorScheme of ["light","dark"] as const) {
      await page.emulateMedia({colorScheme});
      await page.setViewportSize({width:colorScheme === "light" ? 1200 : 360,height:850});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
      if (process.env.EVIDENCE_556) await page.screenshot({path:`../.tmp/evidence/556/${name}-${colorScheme}.png`,fullPage:true});
      expect((await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa","best-practice"]).analyze()).violations).toEqual([]);
    }
  };
  expect(await page.locator(".group-trend p").evaluate(p => p.nextElementSibling!.getBoundingClientRect().top - p.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(8);
  await check("list");
  await page.getByRole("link",{name:/SELECT price, stock/}).press("Enter");
  await page.getByRole("button",{name:/N\+1.*5/}).press("Enter");
  await expect(page.locator("ol.waterfall li").filter({hasText:"Repeated query"})).toHaveCount(5);
  await expect(page.getByText("Source query",{exact:true})).toBeVisible();
  await check("detail");
  expect((await fetch(server.url+"/internal/projects/shop",{method:"DELETE",headers,body:JSON.stringify({name:shop.name})})).status).toBe(204);
  await expect.poll(()=>database.sql("select count(*) from projects")).toBe("0");
  expect(await database.sql("select count(*) from query_findings")).toBe("0");
});

test("a text that is not a known query has a clear label instead of its stored placeholder",async ({server,page,context})=>{
  const headers = {cookie:await logIn(server,context)};
  const project = await createProject(server,headers);
  const t = checkout();
  t.spans = t.spans.slice(0,3);
  Object.assign(t.spans[1]!,{op:"db.query",description:`Find items ${secret}`});
  Object.assign(t.spans[2]!,{op:"http.client",description:`Fetch ${secret}`});
  expect((await post(dsnFor(project,server),classic(t))).status).toBe(200);
  await page.goto(`${server.url}/organizations/acme/performance/shop/${t.event_id}`);
  const rows = page.locator("ol.waterfall li");
  await expect(rows.filter({hasText:"db.query"})).toContainText("Unrecognized query");
  await expect(rows.filter({hasText:"http.client"})).toContainText("Description hidden");
  await expect(rows.filter({hasText:"db.sql"})).toContainText("SELECT count(*) FROM orders");
  await expect(page.getByText("*",{exact:true})).toHaveCount(0);
  await page.goto(`${server.url}/organizations/acme/performance`);
  await page.getByRole("link",{name:"Trend and queries"}).click();
  await expect(page.getByRole("link",{name:"Unrecognized query"})).toBeVisible();
});

for (const sdk of ["python-1","python"]) test(`SQLAlchemy ${sdk}: lazy, literal and eager loading`,async ({server,database})=>{
  const headers = await setUp(server);
  const dsn = dsnFor(await createProject(server,headers),server);
  const python = `.sdks/${sdk}/bin/python`;
  await promisify(execFile)(python,["-m","pip","install","--disable-pip-version-check","--no-cache-dir","SQLAlchemy==2.1.10"]);
  await promisify(execFile)(python,["sdks/python/orm.py"],{env:{PATH:process.env.PATH,SENTRY_DSN:dsn}});
  await expect.poll(()=>database.sql("select count(*) from transactions")).toBe("3");
  expect(await database.sql("select count(*) from spans where category='db' and length(detector)>0")).toBe(sdk === "python" ? "16" : "0");
  await expect.poll(()=>database.sql("select count(*) from finding_queue"),{timeout:25000}).toBe("0");
  expect(await database.sql("select t.name,f.kind,f.repetitions from query_findings f join transactions t using(project_id,event_id,day)")).toBe("lazy|n+1|6");
});

test("a killed worker rolls back, a second replica replaces findings after late activity",async ({server,database})=>{
  const headers = await setUp(server);
  const project = await createProject(server,headers);
  const dsn = dsnFor(project,server);
  const {root,children} = streamed(checkout());
  expect((await post(dsn,stream(...children))).ok).toBe(true);
  expect(await database.sql("select round(extract(epoch from due-activity)) from finding_queue")).toBe("60");
  expect(await (await fetch(server.url+path,{headers})).json()).toEqual([]);
  const hold = database.sql("begin; set application_name='hold_findings'; lock table query_findings in share mode; select pg_sleep(50); rollback").catch(()=>undefined);
  const lock = "from pg_stat_activity where datname=current_database() and application_name='hold_findings' and wait_event='PgSleep'";
  try {
    await expect.poll(()=>database.sql(`select count(*) ${lock}`)).toBe("1");
    expect((await post(dsn,stream(root))).ok).toBe(true);
    expect(await database.sql("select round(extract(epoch from due-activity)) from finding_queue")).toBe("10");
    await expect.poll(()=>database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%delete from query_findings%'"),{timeout:20000}).toBe("1");
    await server.kill();
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${lock}`);
    await hold;
  }
  expect(await database.sql("select count(*) from finding_queue")).toBe("1");
  const [,second] = await Promise.all([server.restart(),Server.start(database)]);
  await expect.poll(()=>database.sql("select count(*) from query_findings")).toBe("2");
  const late = {...children[2]!,span_id:id(50),start_timestamp:root.start_timestamp+.045,attributes:{...children[2]!.attributes,"sentry.op":{type:"string",value:"render"},"db.query.text":{type:"string",value:""}}};
  for (const s of [server,second]) expect((await post(dsnFor(project,s),stream(late))).ok).toBe(true);
  await expect.poll(()=>database.sql("select kind from query_findings"),{timeout:20000}).toBe("slow");
  expect(await database.sql("select row_to_json(s) from spans s")).not.toContain(secret);
});

test("pre-0056 transactions stay intact and retries never backfill findings",async ({database})=>{
  // Last published receiver before findings.
  const old = await Server.start(database,{image:"ghcr.io/jerolan/failsafe:0b7b2dca8d193d405dbdbaa75a900c5d7522b1c7"});
  const headers = await setUp(old);
  const project = await createProject(old,headers);
  const before = classic(checkout()), during = classic(checkout()), after = classic(checkout());
  const send = async (s:Server,data:string)=>expect((await post(dsnFor(project,s),data)).status).toBe(200);
  await send(old,before);
  const current = await Server.start(database);
  await Promise.all([send(old,during),send(current,after)]);
  await Promise.all([send(current,before),send(current,during),send(old,after)]);
  expect(await database.sql("select count(*) from transactions")).toBe("3");
  expect(await database.sql("select count(*) from spans")).toBe("21");
  expect(await database.sql("select count(*),count(distinct event_id) from query_findings")).toBe("2|1");
});

test("packed counts survive detail expiry and a late insert invalidates the day",async ({server,database})=>{
  const headers = await setUp(server);
  const project = await createProject(server,headers);
  const dsn = dsnFor(project,server);
  for (let i=0;i<2;i++) expect((await post(dsn,classic(checkout()))).ok).toBe(true);
  const day = await database.sql("select to_char(current_date-31,'YYYYMMDD')");
  await database.sql(`create table query_findings_${day} partition of query_findings for values from ('${day}') to ('${await database.sql("select to_char(current_date-30,'YYYYMMDD')")}');
    update query_findings set day=current_date-31 where event_id=(select event_id from query_findings limit 1);
    select pack_finding_day(current_date-31);
    update query_findings set day=current_date-31 where day=current_date`);
  expect(await database.sql("select count(*) from finding_days")).toBe("0");
  await server.kill();
  await server.restart();
  await expect.poll(()=>database.sql("select count(*) from query_findings")).toBe("0");
  const result = await (await fetch(server.url+path,{headers})).json();
  expect(result).toHaveLength(2);
  for (const item of result) {
    expect(item.count).toBe(2);
    expect(item.examples).toEqual([]);
  }
  expect((await fetch(server.url+"/internal/projects/shop",{method:"DELETE",headers,body:JSON.stringify({name:project.name})})).status).toBe(204);
  await expect.poll(()=>database.sql("select count(*) from finding_days")).toBe("0");
});

test("cached flags, shared parent and M:N patterns survive classic extraction",async ({server,database})=>{
  const headers = await setUp(server);
  const project = await createProject(server,headers);
  const send = async (spans:object[]) => {
    const t = {...checkout(),spans};
    expect((await post(dsnFor(project,server),`{}\n{"type":"transaction"}\n${JSON.stringify(t)}\n`)).ok).toBe(true);
    return (await (await fetch(`${server.url}/internal/performance/shop/${t.event_id}`,{headers})).json()).findings;
  };
  const t = checkout();
  const source = {...t.spans[0]!,timestamp:t.start_timestamp+.015};
  const children = t.spans.slice(1);
  const extra = {...source,span_id:id(99),start_timestamp:t.start_timestamp+.03,timestamp:t.start_timestamp+.035};
  for (const flag of [{tags:{cached:"TRUE"}},{data:{cached:true}}]) {
    expect(await send([source,children[0]!,{...extra,...flag},...children.slice(1)])).toMatchObject([{kind:"n+1",count:5}]);
  }
  expect(await send([source,children[0]!,extra,...children.slice(1)])).toEqual([]);
  expect(await send([source,...children.map((s,i)=>({...s,parent_span_id:i===2?id(2):id(1)}))])).toEqual([]);
  const pattern = [source,...children].map((s,i)=>({...s,op:i%2 ? "render" : "db",description:i%2 ? "view" : "SELECT total FROM sales"}));
  expect(await send(pattern)).toMatchObject([{kind:"n+1",count:3,spans:pattern.map(s=>s.span_id)}]);
  expect(await database.sql("select count(*) from issues")).toBe("0");
});

test("stream comparison tokens are private to the trace and retries preserve the quiet period",async ({server,database})=>{
  const dsn = dsnFor(await createProject(server,await setUp(server)),server);
  for (let i=0;i<2;i++) {
    const {children} = streamed(checkout());
    const payload = stream(...children);
    expect((await post(dsn,payload)).ok).toBe(true);
    const before = await database.sql("select activity,due from finding_queue order by trace_id");
    expect((await post(dsn,payload)).ok).toBe(true);
    expect(await database.sql("select activity,due from finding_queue order by trace_id")).toBe(before);
  }
  expect(await database.sql("select count(*),count(distinct detector),count(distinct group_hash),max(length(detector)) from spans where description like '%books%'")).toBe("10|2|1|13");
});

test("a root arriving after the rootless deadline recovers the original spans",async ({server,database})=>{
  const headers = await setUp(server);
  const dsn = dsnFor(await createProject(server,headers),server);
  const {root,children} = streamed(checkout());
  expect((await post(dsn,stream(...children))).ok).toBe(true);
  await database.sql("update finding_queue set due=now()-interval '1 second'");
  await expect.poll(()=>database.sql("select count(*) from finding_queue")).toBe("0");
  expect(await (await fetch(server.url+path,{headers})).json()).toEqual([]);
  expect((await post(dsn,stream(root))).ok).toBe(true);
  await expect.poll(()=>database.sql("select count(*) from query_findings"),{timeout:20000}).toBe("2");
  const rows = await (await fetch(server.url+path,{headers})).json();
  expect(rows).toContainEqual(expect.objectContaining({kind:"n+1",count:1}));
  expect(JSON.stringify(rows)).not.toContain(secret);
});

test("yesterday's streamed root accepts late findings after migration",async ({database})=>{
  // Last published version: its root predates both the queue and findings partitions.
  const old = await Server.start(database,{image:"ghcr.io/jerolan/failsafe:0b7b2dca8d193d405dbdbaa75a900c5d7522b1c7"});
  const headers = await setUp(old);
  const project = await createProject(old,headers);
  await database.sql(`do $$ declare d date:=current_date-1; begin
    execute format('create table if not exists transactions_%s partition of transactions for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    execute format('create table if not exists spans_%s partition of spans for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end $$;
    alter table transactions alter day set default current_date-1;
    alter table spans alter day set default current_date-1`);
  const {root,children} = streamed(checkout());
  expect((await post(dsnFor(project,old),stream(root))).ok).toBe(true);
  expect(await database.sql("select current_date-day from transactions")).toBe("1");
  await database.sql("alter table transactions alter day set default (now() at time zone 'UTC')::date; alter table spans alter day set default (now() at time zone 'UTC')::date");
  const current = await Server.start(database);
  await expect.poll(()=>database.sql("select count(*) from query_roots")).toBe("1");
  expect((await post(dsnFor(project,current),stream(...children))).ok).toBe(true);
  await database.sql("update finding_queue set due=now()");
  await expect.poll(()=>database.sql("select count(*) from query_findings where day=current_date-1"),{timeout:5000}).toBe("2");
  expect(await database.sql("select count(*) from finding_queue")).toBe("0");
  expect(await (await fetch(current.url+path,{headers})).json()).toHaveLength(2);
});

test("one failing segment cannot starve a healthy segment",async ({server,database})=>{
  const dsn = dsnFor(await createProject(server,await setUp(server)),server);
  const bad = streamed(checkout()), good = streamed(checkout());
  expect((await post(dsn,stream(bad.root,...bad.children,good.root,...good.children))).ok).toBe(true);
  const trace = bad.root.trace_id;
  await database.sql(`create function reject_one() returns trigger language plpgsql as $$ begin
    if exists(select from transactions where event_id=new.event_id and trace_id='${trace}') then raise exception 'reject one segment'; end if;
    return new; end $$;
    create trigger reject_one before insert on query_findings for each row execute function reject_one();
    update finding_queue set due=now()-case when trace_id='${trace}' then interval '2 seconds' else interval '1 second' end`);
  await expect.poll(()=>database.sql(`select count(*) from query_findings f join transactions t using(day,project_id,event_id) where t.trace_id='${good.root.trace_id}'`),{timeout:5000}).toBe("2");
  expect(await database.sql(`select count(*) from finding_queue where trace_id='${trace}' and due>now()`)).toBe("1");
  expect(await server.logs()).toContain("reject one segment");
  await database.sql("drop trigger reject_one on query_findings; update finding_queue set due=now()");
  await expect.poll(()=>database.sql("select count(*) from query_findings")).toBe("4");
});

test("streamed segment limit includes the root and clears stale findings on overflow",async ({server,database})=>{
  const dsn = dsnFor(await createProject(server,await setUp(server)),server);
  const {root,children} = streamed(checkout());
  expect((await post(dsn,stream(root,...children))).ok).toBe(true);
  const extra = (n:number)=>({...root,span_id:id(n),is_segment:false,parent_span_id:root.span_id,name:"render",start_timestamp:root.start_timestamp+.5,
    attributes:{"sentry.segment.id":{type:"string",value:root.span_id},"sentry.op":{type:"string",value:"render"}}});
  for (let i=8;i<=20000;i+=500) {
    expect((await post(dsn,stream(...Array.from({length:Math.min(500,20001-i)},(_,j)=>extra(i+j))))).ok).toBe(true);
  }
  expect(await database.sql("select count(*) from spans")).toBe("20000");
  await database.sql("update finding_queue set due=now()");
  await expect.poll(()=>database.sql("select count(*) from query_findings")).toBe("2");
  expect((await post(dsn,stream(extra(20001)))).ok).toBe(true);
  await database.sql("update finding_queue set due=now()");
  await expect.poll(()=>database.sql("select count(*) from finding_queue")).toBe("0");
  expect(await database.sql("select count(*) from query_findings")).toBe("0");
  expect(await database.sql("select count(*) from spans")).toBe("20001");
});
