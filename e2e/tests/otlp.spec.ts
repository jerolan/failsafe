import { gzipSync } from "node:zlib";
import { createProject, dsnFor, expect, logIn, test } from "../harness.ts";

const payload = (logRecords:unknown[]) => JSON.stringify({resourceLogs:[{scopeLogs:[{logRecords}]}]});
const json = {"Content-Type":"application/json"};

test("PostgreSQL stores accepted OTLP boundaries despite rejected siblings",async ({server,context,database})=>{
  const {origin,username} = new URL(dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server));
  await database.sql(`update projects set privacy='{"filterHealthChecks":true,"scrubEmails":true,"dataScrubber":true,"dataScrubberDefaults":true}'`);
  const numbers = ["1e-99999","0e999999999","1e100000","-1.7e308","5e-324","0"];
  const attr = (value:unknown,key="n")=>({attributes:[{key,value}]});
  let body = payload([...numbers.map((_,i)=>attr({doubleValue:`N${i}`})),attr({intValue:"9223372036854775807"}),attr({intValue:"9223372036854775808"}),attr({stringValue:"\0"}),attr({stringValue:"x"},"a\0"),attr({stringValue:"x".repeat(2001)},"service.name"),{body:{stringValue:"GET /health"}},{timeUnixNano:"1"},{body:{stringValue:"ana@example.com"},...attr({stringValue:"canary"},"password")}]);
  numbers.forEach((v,i)=>body=body.replace(`"N${i}"`,v));
  const r = await fetch(`${origin}/v1/logs`,{method:"POST",headers:{...json,Authorization:`Bearer ${username}`,"Content-Encoding":"gzip"},body:gzipSync(body)});
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({partialSuccess:{rejectedLogRecords:"9",errorMessage:expect.any(String)}});
  expect(await database.sql("select accepted||':'||invalid||':'||filtered from log_usage")).toBe("5:8:1");
  expect(await database.sql("select count(*) from logs")).toBe("5");
  expect(await database.sql("select attributes->'password'->>'value' from logs where body='[email]' ")).toBe("[Filtered]");
});

test("OTLP credentials, CORS, formats and permanent refusals",async ({server,context,database})=>{
  const cookie = await logIn(server,context);
  const {origin,username:key,pathname} = new URL(dsnFor(await createProject(server,{cookie}),server));
  const other = new URL(dsnFor(await createProject(server,{cookie},"","Other"),server)).username;
  const relay = `${origin}/api${pathname}/integration/otlp/v1/`;
  const gt = `${origin}/v1/`;
  for(const base of [relay,gt]) {
    for(const suffix of ["","/"]) {
      const url = base+"logs"+suffix;
      const cors = await fetch(url,{method:"OPTIONS"});
      expect(cors.status).toBe(204);
      expect(cors.headers.get("access-control-allow-headers")).toContain("Authorization");
      for(const signal of ["metrics","traces"]) {
        const r = await fetch(base+signal+suffix,{method:"POST",headers:json,body:"{}"});
        expect(r.status).toBe(400);
        expect(await r.json()).toMatchObject({code:12,message:expect.stringContaining(signal)});
      }
      const sentry = `Sentry sentry_key=${key}`;
      const credentials: Record<string,string>[] = [
        {"X-Sentry-Auth":sentry}, {Authorization:sentry},
        {Authorization:base===gt?`Bearer ${key}`:`Basic ${Buffer.from(key+":").toString("base64")}`},
      ];
      for(const headers of credentials) {
        const r = await fetch(url,{method:"POST",headers:{...json,...headers},body:"{}"});
        expect(r.status).toBe(200);
        expect(await r.json()).toEqual({});
      }
      const data = Buffer.from("0a0a120812062a040a026f6b","hex");
      const r = await fetch(`${url}?${base===gt?"glitchtip":"sentry"}_key=${key}`,{method:"POST",headers:{"Content-Type":"application/x-protobuf","Content-Encoding":suffix?"gzip":"identity"},body:suffix?gzipSync(data):data});
      expect(r.status).toBe(200);
      expect((await r.arrayBuffer()).byteLength).toBe(0);
    }
  }
  expect(await database.sql("select count(*) from logs where body='ok'")).toBe("4");
  for(const [query,headers,status] of [["",{},401],[`?sentry_key=${other}`,{},403],["",{Authorization:`Bearer ${key}`},401],[`?sentry_key=${key}`,{"X-Sentry-Auth":`Sentry sentry_key=${other}`},401],[`?sentry_key=${key}`,{"Content-Type":"text/plain"},415],[`?sentry_key=${key}`,{},400]] as const){
    const r = await fetch(relay+"logs"+query,{method:"POST",headers:{...json,...headers},body:"{"});
    expect(r.status).toBe(status);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  }
});

test("OTLP bounds, partial protobuf and whole-export backoff",async ({server,context,database})=>{
  const {origin,username} = new URL(dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server));
  const url = `${origin}/v1/logs?sentry_key=${username}`;
  for(const data of [Buffer.alloc((12<<20)+1),Buffer.from(payload(Array(10001).fill({}))),Buffer.from("[".repeat(100)+"]".repeat(100))]) {
    for(const gzip of [true,false]) expect((await fetch(url,{method:"POST",headers:{...json,"Content-Encoding":gzip?"gzip":"identity"},body:gzip?gzipSync(data):data})).status).toBe(413);
  }
  const r = await fetch(url,{method:"POST",headers:{"Content-Type":"application/x-protobuf"},body:Buffer.from("0a0b1209120012052a030a0100","hex")});
  expect(r.status).toBe(200);
  expect(Buffer.from(await r.arrayBuffer()).subarray(2,5)).toEqual(Buffer.from([8,1,18]));
  await database.sql("update projects set logs_per_minute=0");
  const refused = await fetch(url,{method:"POST",headers:json,body:payload([{},{}])});
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(refused.headers.get("x-sentry-rate-limits")).toContain(":log_item:project:");
  expect(await refused.json()).toMatchObject({code:8});
  expect(await database.sql("select accepted||':'||refused from log_usage")).toBe("1:2");
});

test("Relay precedence, named events and nanosecond times",async ({server,context,database})=>{
  const {origin,username} = new URL(dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server));
  const pair = (key:string,stringValue:string)=>({key,value:{stringValue}});
  const resource = {attributes:[pair("service.name","basket"),pair("deployment.environment.name","test"),pair("host.name","abc"),pair("telemetry.sdk.language","nodejs")]};
  const scope = {name:"checkout",version:"2",attributes:[pair("region","north")]};
  const timeUnixNano = `${Date.now()-500}123456`;
  const observedTimeUnixNano = `${Date.now()-100}000001`;
  const traceId = "0123456789ABCDEF".repeat(2);
  const logRecords = [{timeUnixNano,observedTimeUnixNano,traceId,spanId:traceId.slice(0,16),severityNumber:18,severityText:"DEBUG",eventName:"payment",attributes:[pair("service.name","card")],body:{bytesValue:"T0s="}},{observedTimeUnixNano,severityNumber:25,severityText:"WARNING"}];
  const body = JSON.stringify({resourceLogs:[{resource,scopeLogs:[{scope,logRecords}]}]});
  const r = await fetch(`${origin}/v1/logs?sentry_key=${username}`,{method:"POST",headers:json,body});
  expect(await r.json()).toEqual({});
  expect(await database.sql(`select concat_ws(':',body,service,environment,host,severity,event_ns,replace(trace::text,'-',''),span,attributes->'event.name'->>'value',attributes->'instrumentation.name'->>'value',attributes->'instrumentation.version'->>'value',attributes->'instrumentation.region'->>'value',attributes->'resource.service.name'->>'value',attributes->'sentry.platform'->>'value') from logs where body='OK'`)).toBe(`OK:card:test:abc:18:${timeUnixNano}:${traceId.toLowerCase()}:0123456789abcdef:payment:checkout:2:north:basket:node`);
  expect(await database.sql("select concat_ws(':',service,severity,event_ns,trace is not null) from logs where body='' ")).toBe(`basket:13:${observedTimeUnixNano}:t`);
});

test("JSON nonfinite doubles survive and invalid metadata affects only its own records", async ({server, context, database}) => {
  const {origin,username} = new URL(dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server));
  const attrs = (value:unknown,key="ratio") => ({attributes:[{key,value}]});
  const resourceLogs = [
    {resource:attrs({stringValue:"bad"},"key\0"),scopeLogs:[{logRecords:[{},{}]}]},
    {resource:attrs({doubleValue:"NaN"}),scopeLogs:[
      {scope:attrs({intValue:"9223372036854775808"}),logRecords:[{}]},
      {scope:attrs({stringValue:"INVALID"}),logRecords:[{}]},
      {scope:attrs({doubleValue:"Infinity"}),logRecords:[attrs({doubleValue:"-Infinity"})]},
    ]},
  ];
  const body = Buffer.from(JSON.stringify({resourceLogs}));
  body[body.indexOf("INVALID")] = 0xff;
  const r = await fetch(`${origin}/v1/logs?sentry_key=${username}`,{method:"POST",headers:json,body});
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({partialSuccess:{rejectedLogRecords:"4"}});
  expect(await database.sql(`select concat_ws(':',attributes->'resource.ratio'->>'value',attributes->'instrumentation.ratio'->>'value',attributes->'ratio'->>'value') from logs`)).toBe("NaN:Infinity:-Infinity");
  expect(await database.sql("select accepted||':'||invalid from log_usage")).toBe("1:4");
});

test("protobuf isolates invalid resource and scope attributes and preserves infinities", async ({server, context, database}) => {
  const {origin,username} = new URL(dsnFor(await createProject(server,{cookie:await logIn(server,context)}),server));
  // All fixture messages fit a single length byte.
  const field = (id:number,...data:Buffer[]) => {
    const bytes = Buffer.concat(data);
    expect(bytes.length).toBeLessThan(128);
    return Buffer.concat([Buffer.from([id*8+2,bytes.length]),bytes]);
  };
  const pair = (value:Buffer,key="n") => Buffer.concat([field(1,Buffer.from(key)),field(2,value)]);
  const group = (attribute:Buffer) => field(1,field(1,field(1,attribute)),field(2,field(2)));
  const scope = (attribute:Buffer) => field(2,field(1,field(3,attribute)),field(2));
  const bad = pair(field(1,Buffer.from([255])));
  const overflow = pair(Buffer.from([24,...Array(9).fill(255),2]));
  const infinity = (sign:number) => pair(Buffer.from([33,0,0,0,0,0,0,240,sign]));
  const body = Buffer.concat([group(bad),group(pair(field(1),"\0")),group(overflow),group(infinity(127)),field(1,scope(bad),scope(overflow),scope(infinity(255)))]);
  const r = await fetch(`${origin}/v1/logs?sentry_key=${username}`,{method:"POST",headers:{"Content-Type":"application/x-protobuf"},body});
  expect(r.status).toBe(200);
  expect(Buffer.from(await r.arrayBuffer()).subarray(2,5)).toEqual(Buffer.from([8,5,18]));
  expect(await database.sql("select accepted||':'||invalid from log_usage")).toBe("2:5");
  expect(await database.sql(`select coalesce(attributes->'resource.n',attributes->'instrumentation.n')->>'value' from logs order by id`)).toBe("Infinity\n-Infinity");
});
