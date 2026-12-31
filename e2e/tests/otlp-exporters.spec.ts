import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { built } from "../sdks.ts";
import { createProject, docker, dsnFor, expect, logIn, test, until } from "../harness.ts";

function python(endpoint:string, key:string, body:string, ...options:string[]) {
  const child = spawn(join(built,"otel/bin/python"),["sdks/python/otlp.py",endpoint,key,body,...options]);
  let output = "";
  child.stderr.on("data",chunk=>output+=chunk);
  return {output:()=>output, finished:once(child,"close").then(([code])=>expect(code,output).toBe(0))};
}

test("Python retries a failed commit and stops on a permanent error",async ({server,context,database})=>{
  const {origin,username} = new URL(dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server));
  await database.sql("alter table logs add constraint offline check (false)");
  const sender = python(`${origin}/v1/logs`,username,"Recovered payment");
  await expect.poll(sender.output).toContain("retrying");
  expect(await database.sql("select count(*) from logs")).toBe("0");
  await database.sql("alter table logs drop constraint offline");
  await sender.finished;
  expect(await database.sql("select body from logs")).toBe("Recovered payment");
  const permanent = python(`${origin}/v1/metrics`,username,"Unsupported");
  await permanent.finished;
  expect(permanent.output()).toContain("400");
  expect(permanent.output()).not.toContain("retrying");
});

test("Read Python and Collector exports together after quota backoff",async ({server,context,database,page})=>{
  test.setTimeout(120_000);
  const {origin,username,pathname} = new URL(dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server));
  await python(`${origin}/v1/logs`,username,"Payment requested").finished;
  const run = process.env.E2E_RUN!;
  const name = `${server.container}-otel`;
  const endpoint = `http://${server.container}:8000/api${pathname}/integration/otlp/v1/logs`;
  const config = {
    receivers:{otlp:{protocols:{http:{endpoint:"0.0.0.0:4318"}}}},
    exporters:Object.fromEntries(["json","proto"].map(encoding=>[`otlphttp/${encoding}`,{
      logs_endpoint:endpoint,headers:{"X-Sentry-Auth":`Sentry sentry_key=${username}`},encoding,compression:"gzip",
      retry_on_failure:{initial_interval:"1s",max_elapsed_time:"90s",max_interval:"5s"},
    }])),
    service:{pipelines:{logs:{receivers:["otlp"],exporters:["otlphttp/json","otlphttp/proto"]}}},
  };
  await docker("run","--pull=never","-d","--name",name,"--network",run,"--label",`failsafe-e2e=${run}`,"-p","127.0.0.1::4318","-e",`CONFIG=${JSON.stringify(config)}`,`${run}:collector`,"--config=env:CONFIG");
  try {
    const url = `http://${await docker("port",name,"4318/tcp")}/v1/logs`;
    await until("Collector receiver",async()=> (await fetch(url)).status===405);
    await database.sql("update projects set logs_per_minute=0");
    const body = JSON.stringify({resourceLogs:[{resource:{attributes:[{key:"service.name",value:{stringValue:"billing"}}]},scopeLogs:[{logRecords:[{body:{stringValue:"Payment confirmed"},severityNumber:9}]}]}]});
    const r = await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body});
    expect(r.status).toBe(200);
    await expect.poll(async()=>Number(await database.sql("select refused from log_usage"))).toBeGreaterThanOrEqual(2);
    await database.sql("update projects set logs_per_minute=null");
    await expect.poll(()=>database.sql("select count(*) from logs where body='Payment confirmed'"),{timeout:90_000}).toBe("2");
    await page.goto(`${origin}/organizations/acme/logs`);
    await expect(page.getByText("Payment requested",{exact:true})).toBeVisible();
    await expect(page.getByText("Payment confirmed",{exact:true})).toHaveCount(2);
    for (const colorScheme of ["light","dark"] as const) {
      await page.emulateMedia({colorScheme});
      await page.setViewportSize({width:colorScheme==="light"?1200:360,height:760});
      await page.screenshot({path:`../.tmp/evidence/561/logs-${colorScheme}.png`,fullPage:true});
    }
  } finally {
    await docker("rm","-f",name);
  }
});

test("Python keeps NaN on the resource and the log", async ({server, context, database}) => {
  const {origin, username} = new URL(dsnFor(await createProject(server, {cookie:await logIn(server,context)}), server));
  const sender = python(`${origin}/v1/logs`, username, "Missing ratio", "nan");
  await sender.finished;
  expect(await database.sql(`select concat_ws(':',body,attributes->'resource.ratio'->>'value',attributes->'ratio'->>'value') from logs`), sender.output()).toBe("Missing ratio:NaN:NaN");
});
