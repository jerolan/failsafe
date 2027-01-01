import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, logIn, Server, setUp, test } from "../harness.ts";
import { runSdk } from "../sdks.ts";

// Last image with PostgreSQL-only log readers.
const image = "ghcr.io/jerolan/failsafe:972f6e050ee4001c0aaaa5fca122a41260587fdd";
const env = { ARCHIVE_DIR: "/archive", ARCHIVE_DAYS: "1" };
const enabled = {...env, LOGS_ARCHIVE_DAYS:"1"};
const age = `do $$ declare d date := (now() at time zone 'utc')::date - 2; begin
  execute format('create table logs_%s partition of logs for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
  update logs set day=d;
end $$`;

test("upgrade, opt in and read compressed SDK logs across replicas",async ({database,context,page})=>{
  const archive = await mkdtemp(`${tmpdir()}/failsafe-e2e-`);
  try {
    await chmod(archive,0o777);
    const old = await Server.start(database,{image,env,archive});
    const session = {cookie:await logIn(old,context)};
    const project = await createProject(old,session);
    const dsn = dsnFor(project,old);
    const sdk = await runSdk("node","logs",dsn);
    expect(sdk.code,sdk.output).toBe(0);
    const timestamp=Date.now()/1000, trace_id=newId();
    const send = (body:string)=>post(dsn,`{}\n{"type":"log","content_type":"application/vnd.sentry.items.log+json","item_count":1}\n${JSON.stringify({items:[{timestamp,trace_id,level:"info",body,attributes:{amount:{type:"integer",value:"exact-integer"}}}]}).replace('"exact-integer"',"9223372036854775807")}\n`);
    expect((await send("cold invoice")).ok).toBe(true);
    await database.sql(age);
    const upgrade = await Server.start(database,{env,archive});
    expect((await send("hot invoice")).ok).toBe(true);
    const token=await createToken(upgrade,session,["event:read"]);
    const api="/api/0/organizations/acme/logs/";
    const read=async (s:Server,path:string)=>fetch(s.url+path,{headers:path.startsWith(api)?{Authorization:`Bearer ${token}`}:session});
    const list=async (s:Server,path:string)=>{
      const response=await read(s,path);
      expect(response.status,path).toBe(200);
      return response.text();
    };
    const records=JSON.parse(await list(old,api));
    expect(records.map((r:{body:string})=>r.body)).toEqual(["hot invoice","cold invoice","Checkout started"]);
    const interval=`start=${new Date(Date.now()-3600000).toISOString()}&end=${new Date().toISOString()}`;
    const paths=[api,api+records[1].id+"/",api+"?query=INVOICE",api+"resources/",api+"stats/?"+interval,"/internal/logs?trace="+trace_id,"/internal/logs?query=amount:>9007199254740992","/internal/logs/stats?query=cold&"+interval];
    const before=await Promise.all(paths.map(path=>list(upgrade,path)));
    expect(before[1]).toContain("9223372036854775807");
    expect(before[6]).toContain("cold invoice");
    expect(await readdir(archive)).toHaveLength(0);
    await Promise.all([old.kill(),upgrade.kill()]);
    const [a,b]=await Promise.all([1,2].map(()=>Server.start(database,{env:enabled,archive})));
    await expect.poll(()=>database.sql("select count(*) from logs where body=''" )).toBe("2");
    expect(await readdir(archive)).toHaveLength(1);
    for(const s of [a!,b!]) expect(await Promise.all(paths.map(path=>list(s,path)))).toEqual(before);
    const first=await read(a!,api+"?limit=1");
    const cursor=first.headers.get("link")!.match(/cursor="([^"]+)"/)![1];
    expect((await first.json())[0].body).toBe("hot invoice");
    expect(JSON.parse(await list(b!,api+"?limit=1&cursor="+cursor))[0].body).toBe("cold invoice");
    await page.goto(a!.url+"/organizations/acme/logs");
    await expect(page.getByText("Checkout started",{exact:true})).toBeVisible();
    await page.screenshot({path:"../.tmp/log-archive.png"});
    await page.getByRole("link",{name:"Open trace"}).first().click();
    await expect(page.getByText("cold invoice",{exact:true})).toBeVisible();
    await expect(page.getByText("hot invoice",{exact:true})).toBeVisible();
    const object=`${archive}/${(await readdir(archive))[0]}`;
    await rm(object);
    await writeFile(object,"broken");
    for(const path of [paths[1]!,paths[7]!,api+"?query=absent"]) expect((await read(a!,path)).status).toBe(503);
    expect(await list(b!,api+"stats/?"+interval)).toEqual(before[4]);
  } finally { await rm(archive,{recursive:true,force:true}); }
});

test("interrupted log promotion retries from PostgreSQL, then expires only its own objects",async ({server,database})=>{
  const archive=await mkdtemp(`${tmpdir()}/failsafe-e2e-`);
  try {
    await chmod(archive,0o777);
    await writeFile(`${archive}/unrelated`,"keep");
    const session=await setUp(server);
    const {origin,username}=new URL(dsnFor(await createProject(server,session),server));
    const records=Array.from({length:60},(_,i)=>({body:{stringValue:`retry ${i}`},severityNumber:9}));
    const send=()=>fetch(`${origin}/v1/logs`,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${username}`},body:JSON.stringify({resourceLogs:[{scopeLogs:[{logRecords:records}]}]})});
    for(let i=0;i<9;i++) expect(await (await send()).json()).toEqual({});
    await server.kill();
    await database.sql(age);
    // Pause after the first PUT, then after verification but before commit.
    await database.sql(`create function pause_archive() returns trigger language plpgsql as $$ begin
      if tg_op='UPDATE' or exists(select from log_blocks) then perform pg_sleep(45); end if; return new; end $$;
      create trigger pause_upload before insert on log_blocks for each row execute function pause_archive()`);
    for(const kind of ["upload","publication"]) {
      const worker=await Server.start(database,{archive,env:enabled});
      await expect.poll(()=>database.sql(`select count(*) from pg_stat_activity where datname=current_database() and wait_event='PgSleep' and query like '%log_blocks%'`)).toBe("1");
      expect(await readdir(archive)).toHaveLength(kind==="upload"?2:3);
      await worker.kill();
      // PostgreSQL only observes the disconnected client after the trigger returns.
      await database.sql(`select pg_cancel_backend(pid) from pg_stat_activity where datname=current_database() and wait_event='PgSleep' and query like '%log_blocks%'`);
      expect(await database.sql("select count(*) from logs where body like 'retry %'")).toBe("540");
      await database.sql(`drop trigger pause_${kind} on log_blocks`);
      if(kind==="upload") await database.sql(`create trigger pause_publication before update on log_blocks for each row execute function pause_archive()`);
    }
    const reader=await Server.start(database,{archive,env:enabled});
    await expect.poll(()=>database.sql("select count(*) from logs where archive_block is not null")).toBe("540");
    expect(await readdir(archive)).toHaveLength(3);
    const list=await fetch(`${reader.url}/internal/logs?page=1&query=retry`,{headers:session});
    expect((await list.json()).items).toHaveLength(50);
    await reader.kill();
    const missing=await Server.start(database,{env:{LOGS_RETENTION_DAYS:"1"}});
    await expect.poll(()=>missing.logs()).toContain("retention is paused");
    expect((await fetch(`${missing.url}/internal/logs`,{headers:session})).status).toBe(503);
    expect(await database.sql("select count(*) from logs")).toBe("540");
    await missing.kill();
    const expiring=await Server.start(database,{archive,env:{...env,LOGS_RETENTION_DAYS:"1"}});
    await expect.poll(()=>database.sql("select count(*) from logs")).toBe("0");
    await expiring.kill();
    await expiring.restart();
    await expect.poll(()=>readdir(archive)).toEqual(["unrelated"]);
  } finally { await rm(archive,{recursive:true,force:true}); }
});

test("cold search continues through tied misses and isolates damaged blocks by project",async ({server,database})=>{
  const archive=await mkdtemp(`${tmpdir()}/failsafe-e2e-`);
  try {
    await chmod(archive,0o777);
    const session=await setUp(server);
    const shop=await createProject(server,session);
    const other=await createProject(server,session,"","Other");
    const timestamp=Date.now()/1000;
    const send=async (project:typeof shop,body:string,count:number)=>{
      const items=Array.from({length:count},()=>({trace_id:newId(),timestamp,level:"info",body,attributes:{amount:{type:"double",value:0.125}}}));
      const r=await post(dsnFor(project,server),`{}\n{"type":"log","content_type":"application/vnd.sentry.items.log+json","item_count":${count}}\n${JSON.stringify({items})}\n`);
      expect(r.status).toBe(200);
    };
    await send(shop,"needle",1);
    for(let i=0;i<41;i++) await send(shop,"hay",100);
    await send(other,"unrelated",1);
    await server.kill();
    await database.sql(age);
    const reader=await Server.start(database,{env:enabled,archive});
    await expect.poll(()=>database.sql("select count(*) from logs where archive_block is not null")).toBe("4102");
    expect(await readdir(archive)).toHaveLength(10);
    const key=await database.sql("select replace(object_id::text,'-','') from log_blocks b join projects p on p.id=b.project_id where p.slug='other'");
    expect(key).toHaveLength(32);
    await rm(`${archive}/${key}`);
    const url=reader.url+"/internal/logs?page=1&project=shop&start=now-1h&query=needle%20amount:0.125";
    const first=await fetch(url,{headers:session});
    expect(first.status).toBe(200);
    const page=await first.json();
    expect(page.items).toEqual([]);
    expect(page.next).toBeTruthy();
    const next=await fetch(url+"&cursor="+page.next,{headers:session});
    expect((await next.json()).items).toMatchObject([{body:"needle",fields:{amount:{value:"0.125"}}}]);
    const stats=await fetch(reader.url+"/internal/logs/stats?project=shop&start=now-1h&query=hay",{headers:session});
    expect((await stats.json()).points).toMatchObject([{count:4100}]);
    expect((await fetch(url.replace("project=shop","project=other"),{headers:session})).status).toBe(503);
  } finally { await rm(archive,{recursive:true,force:true}); }
});

test("cold aliases preserve typed severity, UUID traces and missing span or trace in search and stats",async ({server,database})=>{
  const archive=await mkdtemp(`${tmpdir()}/failsafe-e2e-`);
  try {
    await chmod(archive,0o777);
    const headers=await setUp(server);
    const dsn=dsnFor(await createProject(server,headers),server);
    const traceId="0123456789abcdef0123456789abcdef", spanId="abcdef0123456789";
    // OTLP synthesizes a trace ID; legacy items preserve its absence.
    const timeUnixNano=`${Date.now()}000000`;
    const records=[{timeUnixNano,traceId,spanId,severityNumber:14,body:{stringValue:"Paid"}},{timeUnixNano,severityNumber:9,body:{stringValue:"Unlinked"}}];
    const payload=records.map(r=>`{"type":"otel_log"}\n${JSON.stringify(r)}\n`).join("");
    expect((await post(dsn,"{}\n"+payload)).status).toBe(200);
    await database.sql(age);
    const verify=async (s:Server)=>{
      for(const term of ["severity:warn","severity_number:>=14","trace:01234567-89AB-CDEF-0123-456789ABCDEF",`span_id:${spanId.toUpperCase()}`,"log.body:Pa*"]) {
        for(const negate of [false,true]) {
          const query=(negate?"!":"")+term;
          const params=new URLSearchParams({query,page:"1",start:"now-1h"});
          for(const path of ["/internal/logs","/internal/logs/stats"]) {
            const response=await fetch(`${s.url}${path}?${params}`,{headers});
            expect.soft(response.status,`${path} ${query}`).toBe(200);
            if(response.status!==200) continue;
            const data=await response.json();
            if(path.endsWith("stats")) expect.soft(data.points,query).toMatchObject([{level:negate?2:3,count:1}]);
            else expect.soft(data.items,query).toMatchObject([{body:negate?"Unlinked":"Paid",trace:negate?"":traceId,spanID:negate?"":spanId}]);
          }
        }
      }
    };
    await verify(server);
    await server.kill();
    const reader=await Server.start(database,{env:enabled,archive});
    await expect.poll(()=>database.sql("select count(*) from logs where archive_block is not null")).toBe("2");
    await verify(reader);
  } finally { await rm(archive,{recursive:true,force:true}); }
});
