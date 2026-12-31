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

