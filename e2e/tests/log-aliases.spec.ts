import { createProject, dsnFor, expect, setUp, test } from "../harness.ts";
import { newId, post } from "../corpus.ts";

test("log aliases select built-in values without masking custom attributes", async ({server}) => {
  const headers = await setUp(server);
  const dsn = dsnFor(await createProject(server, headers), server);
  const attr = (value:string) => ({type:"string",value});
  const record = {
    timestamp:Date.now()/1000, trace_id:newId(), level:"warn", severity_number:14, body:"Paid",
    attributes:{
      severity_number:{type:"integer",value:2}, "log.body":attr("Decoy"),
      "sentry.browser.name":attr("Firefox"), "sentry.sdk.version":attr("42"), "sentry.replay_id":attr("replay"),
      "sentry.message.parameter.order":attr("abc"), "log.custom":attr("custom"),
      "app.severity_number":{type:"integer",value:7},
    },
  };
  const payload = `{}\n{"type":"log","content_type":"application/vnd.sentry.items.log+json","item_count":1}\n${JSON.stringify({items:[record]})}\n`;
  expect((await post(dsn,payload)).status).toBe(200);
  const search = (query:string,path="/internal/logs") => fetch(server.url+path+"?"+new URLSearchParams({query,page:"1"}),{headers});
  for (const term of ["severity_number:14","log.severity_number:>=14","severity_number:[13,14]",
    "severity_text:warn","log.severity_text:[error,warn]","log.body:P*","browser.name:Firefox","sdk.version:42",
    "replay.id:replay","replay_id:replay","message.parameter.order:abc","log.custom:custom","app.severity_number:>6"]) {
    expect.soft((await (await search(term)).json()).items,term).toHaveLength(1);
    expect.soft((await (await search("!"+term)).json()).items,"!"+term).toHaveLength(0);
  }
  for (const term of ["severity_number:2","log.severity_number:>14","log.body:Decoy","severity_text:error"]) {
    expect.soft((await (await search(term)).json()).items,term).toHaveLength(0);
  }
  for (const term of ["severity_number:high","!log.severity_number:1*","log.severity_text[*]:warn","log.body:>1","sdk.version:>1",
    "!observed_timestamp:10","timestamp_precise:42","payload_size:5","id:abc","project.id:1","organization.id:1","release.version:1"]) {
    const response = await search(term);
    expect.soft(response.status,term).toBe(400);
    expect.soft(await response.text(),term).toContain("Unsupported search");
  }
  expect((await search("!payload_size:5","/internal/logs/stats")).status).toBe(400);
});
