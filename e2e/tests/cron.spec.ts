import { randomUUID } from "node:crypto";
import { runSdk } from "../sdks.ts";
import { dsnFor, createProject, expect, Server, setUp, test, until } from "../harness.ts";

test.use({trace:"off", screenshot:"off"});
const schedule = { type:"interval", value:5, unit:"minute" };
test("cron pairs overlapping runs across replicas and recovers once", async ({database,server}) => {
  const session = await setUp(server);
  const dsn = new URL((await createProject(server,session)).dsn);
  const b = await Server.start(database);
  const path = `/api${dsn.pathname}/cron/imports/${dsn.username}/`;
  const send = async (id:string,status:string, replica=server, env="production") => {
    const body = JSON.stringify({monitor_slug:"imports",check_in_id:id,status,environment:env,monitor_config:{schedule,recovery_threshold:2}});
    const response = await fetch(`${replica.url}/api${dsn.pathname}/envelope/?sentry_key=${dsn.username}`,{method:"POST",body:`{}\n{"type":"check_in"}\n${body}\n`});
    expect(response.status).toBe(200);
  };
  const one=randomUUID(), two=randomUUID();
  await Promise.all([send(one,"in_progress"),send(two,"in_progress",b)]);
  expect(await database.sql("select count(*) from monitors")).toBe("1");
  await Promise.all([send(two,"error"),send(two,"error",b)]);
  expect(await database.sql("select count(*) from issues where downtime")).toBe("1");
  await send(one,"ok");
  expect(await database.sql("select status from issues where downtime")).toBe("unresolved");
  expect((await fetch(server.url+path+"?status=ok")).status).toBe(202);
  expect(await database.sql("select status from issues where downtime")).toBe("resolved");
  expect(await database.sql("select count(*) from monitor_checks")).toBe("3");
  await send(randomUUID(),"in_progress",b,"preview");
  expect(await database.sql("select count(*) from monitors")).toBe("2");
  expect((await server.logs()).includes(dsn.username)).toBe(false);
});

import { AxeBuilder } from "@axe-core/playwright";
import { createToken, logIn } from "../harness.ts";

test("cron editor and schedule preview work by keyboard on mobile", async ({server,page}) => {
  const cookie = await logIn(server,page.context());
  await createProject(server,{cookie});
  await page.setViewportSize({width:360,height:780});
  await page.goto(server.url+"/organizations/acme/uptime/new");
  await page.getByLabel("Monitor name").fill("Ledger close");
  await page.getByLabel("Check type").selectOption("Cron");
  await page.getByRole("combobox",{name:"Project"}).selectOption("1");
  await page.getByLabel("Job slug").fill("ledger");
  await page.getByRole("combobox",{name:"Schedule"}).selectOption("crontab");
  await page.getByLabel("Crontab expression").fill("0 12 * * MON-FRI");
  await page.getByLabel("Time zone").fill("America/New_York");
  const save = page.getByRole("button", { name: "Save monitor" });
  await expect(save).toBeEnabled();
  await save.press("Enter");
  await expect(page.getByRole("heading", { name: "Ledger close", exact: true })).toBeVisible();
  await expect(page.getByText("Upcoming runs (your local time)")).toBeVisible();
  await expect(page.locator("ol time")).toHaveCount(5);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);
  await page.screenshot({path:"../.tmp/cron-mobile.png",fullPage:true});
  await page.getByRole("button",{name:"Edit monitor"}).press("Enter");
  await page.getByRole("combobox",{name:"Schedule"}).selectOption("interval");
  await page.getByLabel("Run every").fill("2");
  await page.getByLabel("Mute this environment").check();
  await page.setViewportSize({width:1280,height:900});
  await page.screenshot({path:"../.tmp/cron-editor.png",fullPage:true});
  await page.getByRole("button",{name:"Save monitor"}).press("Enter");
  await expect(page.getByText(/Alerts muted/)).toBeVisible();
  await expect(page.getByText(/Every 2 day/)).toBeVisible();
});

test("cron separates DSN and management rights, limits messages and preserves mixed items", async ({server,database}) => {
  const session=await setUp(server);
  const dsn=new URL((await createProject(server,session)).dsn);
  const other=new URL((await createProject(server,session,"","Other")).dsn);
  const token=await createToken(server,session,["org:read"]);
  const root="/api/0/organizations/acme/monitors/";
  const headers={authorization:`Bearer ${token}`};
  const cron={project:"1",name:"Daily",monitorType:"Cron",slug:"daily",cron:{schedule}};
  expect((await fetch(server.url+root,{headers,method:"POST",body:JSON.stringify(cron)})).status).toBe(403);
  const path=`/api${dsn.pathname}/cron/daily/${dsn.username}`;
  const payload={monitor_slug:"wrong",status:"ok",monitor_config:{schedule,url:"https://example.org",recipients:[{}]}};
  const json={method:"POST",body:JSON.stringify(payload),headers:{"content-type":"application/json"}};
  expect((await fetch(server.url+path.replace(dsn.username,other.username),json)).status).toBe(403);
  expect((await fetch(server.url+path,json)).status).toBe(202);
  const read=async()=> (await (await fetch(server.url+root,{headers})).json())[0];
  expect(await read()).toMatchObject({slug:"daily",monitorType:"Cron",url:"",cron:{schedule}});
  expect(await database.sql("select count(*) from alert_recipients")).toBe("0");
  const envelope=`{}\n{"type":"check_in"}\n${JSON.stringify({monitor_slug:"daily",status:"ok",duration:2.5})}\n{"type":"event"}\n{"message":"mixed error"}\n`;
  expect((await fetch(`${server.url}/api${dsn.pathname}/envelope/?sentry_key=${dsn.username}`,{method:"POST",body:envelope})).status).toBe(200);
  expect(await database.sql("select count(*) from events")).toBe("1");
  expect((await read()).checks[0].responseTime).toBe(2500);
  for(let i=0;i<12;i++) expect((await fetch(server.url+path+"/?status=ok",{method:"POST"})).status).toBe(202);
  expect(await database.sql("select max(n) from (select count(*) n from monitor_checks group by date_trunc('minute',started_at)) c")).toBe("6");
  const id=(await read()).id;
  const edit=async(disabled:boolean)=>fetch(server.url+"/internal/monitors/"+id,{headers:session,method:"PUT",body:JSON.stringify({...cron,disabled})});
  expect((await edit(true)).status).toBe(200);
  const before=await read();
  expect(before.disabled).toBe(true);
  expect((await fetch(server.url+path,json)).status).toBe(202);
  expect(await read()).toEqual(before);
  expect((await edit(false)).status).toBe(200);
  expect((await fetch(server.url+root+id+"/",{method:"DELETE",headers})).status).toBe(403);
  expect((await fetch(server.url+"/internal/monitors/"+id,{method:"DELETE",headers:session})).status).toBe(204);
  expect(await database.sql("select count(*) from cron_runs")).toBe("0");
});

test("cron distinguishes deadlines, late duration and blind windows with an old writer",async ({database})=>{
  const old=await Server.start(database,{image:process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:1c9c264b851b7d7b85185bcc7b88d859b4dfc8a2"});
  const session=await setUp(old);
  const dsn=new URL((await createProject(old,session)).dsn);
  const a=await Server.start(database);
  const b=await Server.start(database);
  const id=randomUUID();
  const send=(status:string)=>fetch(`${a.url}/api${dsn.pathname}/cron/reconcile/`,{
    method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${dsn.username}`},
    body:JSON.stringify({monitor_slug:"reconcile",check_in_id:id,status,duration:75,monitor_config:{schedule}})});
  expect((await send("in_progress")).status).toBe(202);
  expect(await database.sql("select due='infinity' and heartbeat_due is null from monitors")).toBe("t");
  await database.sql("update cron_runs set deadline=now()+interval '250 milliseconds'");
  await until("timeout",async()=>await database.sql("select count(*) from monitor_checks where reason='Timed out'")==="1");
  expect((await send("ok")).status).toBe(202);
  expect(await database.sql("select reason,duration_ms from monitor_checks")).toBe("Timed out|75000");
  await database.sql("update monitors set cron_next=now()-interval '60 seconds',cron_due=now(); update cron_clock set observed_since=now()-interval '90 seconds',observed_until=now()");
  await until("missed start",async()=>await database.sql("select count(*) from monitor_checks where reason='Missed start'")==="1");
  expect(await database.sql("select count(*) from issues where downtime")).toBe("1");
  await Promise.all([a.kill(),b.kill()]);
  await database.sql("update monitors set cron_next=now()-interval '60 seconds',cron_due=now(); select pg_sleep(0.8)");
  expect(await database.sql("select count(*) from monitor_checks")).toBe("2");
  await a.restart();
  await until("blind interval",async()=>await database.sql("select count(*) from monitor_checks where reason='Observation interrupted' and is_up is null")==="1");
  expect(await database.sql("select streak,claim is null from monitors")).toBe("-2|t");
  expect(await database.sql("select count(*) from issues where downtime")).toBe("1");
});

test("cron configuration updates all environments without sharing incidents or leaking keys",async ({server,database})=>{
  const session=await setUp(server);
  const dsn=new URL((await createProject(server,session)).dsn);
  const path=`/api${dsn.pathname}/cron/build/${dsn.username}/`;
  const send=(environment:string,status:string,value?:number)=>fetch(server.url+path,{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({monitor_slug:"build",environment,status,monitor_config:value?{schedule:{...schedule,value}}:undefined})});
  expect((await send("staging","ok",5)).status).toBe(202);
  expect((await send("production","error",10)).status).toBe(202);
  const read=async()=> (await (await fetch(server.url+"/internal/monitors",{headers:session})).json());
  const monitors=await read();
  expect(monitors).toHaveLength(2);
  expect(monitors[0]).toMatchObject({envName:"production",isUp:false,cron:{schedule:{value:10}}});
  expect(monitors[1]).toMatchObject({envName:"staging",isUp:true,incidentID:null,cron:{schedule:{value:10}}});
  const edit=await fetch(server.url+"/internal/monitors/"+monitors[1].id,{method:"PUT",headers:session,body:JSON.stringify({
    project:"1",name:"build",monitorType:"Cron",environment:"staging",slug:"build",muted:true,cron:monitors[1].cron})});
  expect(edit.status).toBe(200);
  expect((await send("staging","error")).status).toBe(202);
  expect((await read())[1]).toMatchObject({isUp:false,muted:true,incidentID:null,cron:{schedule:{value:10}}});
  expect(await database.sql("select count(*) from issues where downtime")).toBe("1");
  const mute=await fetch(server.url+"/internal/monitors/"+monitors[0].id,{method:"PUT",headers:session,body:JSON.stringify({
    project:"1",name:"Release build",monitorType:"Cron",environment:"production",slug:"build",muted:true,cron:monitors[0].cron})});
  expect(mute.status).toBe(200);
  expect(await mute.json()).toMatchObject({name:"Release build",incidentID:monitors[0].incidentID,muted:true});
  expect((await send("production","ok")).status).toBe(202);
  expect(await database.sql("select status from issues where downtime")).toBe("resolved");
  expect((await read())[0].incidentID).toBeNull();
  await database.sql(`create function refuse_run() returns trigger language plpgsql as $$ begin raise exception 'run unavailable'; end $$;
    create trigger refuse_run before insert on cron_runs for each statement execute function refuse_run()`);
  const failure=await send("production","ok");
  expect(failure.status).toBe(500);
  expect(failure.headers.get("referrer-policy")).toBe("no-referrer");
  for(const text of [await failure.text(),JSON.stringify(await read()),await server.logs()]) expect(text.includes(dsn.username)).toBe(false);
});

for (const sdk of ["node","python","go"] as const) {
  test(`cron: ${sdk} sends a configured start and an unconfigured finish`,async ({server,database})=>{
    const session=await setUp(server);
    const project=await createProject(server,session);
    const {code}=await runSdk(sdk,"cron",dsnFor(project,server));
    expect(code).toBe(0);
    const monitors=await (await fetch(server.url+"/internal/monitors",{headers:session})).json();
    expect(monitors).toHaveLength(1);
    expect(monitors[0]).toMatchObject({slug:"stock",running:0,envName:sdk==="python"?"staging":"production",
      cron:{schedule:{type:"interval",unit:"hour",value:3}},checks:[{isUp:true,responseTime:1500}]});
    expect(await database.sql("select count(*) from events")).toBe("0");
  });
}

test("cron HTTP routes validate input and never let query parameters create a job",async({server,database})=>{
  const session=await setUp(server);
  const dsn=new URL((await createProject(server,session)).dsn);
  const base=server.url+`/api${dsn.pathname}/cron/cleanup`;
  const headers={"X-Sentry-Auth":`Sentry sentry_key=${dsn.username}`};
  for(const suffix of ["","/",`/${dsn.username}`,`/${dsn.username}/`]) {
    for(const method of ["GET","POST"]) {
      const result=await fetch(base+suffix+"?status=ok&monitor_config=ignored",{method,headers,redirect:"manual"});
      expect(result.status).toBe(202);
      expect(result.headers.get("cache-control")).toBe("no-store");
    }
  }
  expect(await database.sql("select count(*) from monitors")).toBe("0");
  for(const query of ["","status=ok&duration=oops","status=ok&check_in_id=broken"]) {
    expect((await fetch(base+"?"+query,{headers})).status).toBe(400);
  }
  const json={...headers,"content-type":"application/json"};
  expect((await fetch(base,{method:"POST",headers:json,body:"{"})).status).toBe(400);
  expect((await fetch(base,{method:"POST",headers:json,body:"x".repeat(1048577)})).status).toBe(413);
  for(const [status,environment] of [["missed","production"],["ok","a".repeat(65)]]) {
    expect((await fetch(base,{method:"POST",headers:json,body:JSON.stringify({status,environment,monitor_config:{schedule}})})).status).toBe(202);
  }
  expect(await database.sql("select count(*) from monitors")).toBe("0");
});
