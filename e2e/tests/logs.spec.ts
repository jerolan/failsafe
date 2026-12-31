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
      await page.screenshot({path:`../.tmp/evidence/560/${state}-${colorScheme}.png`,fullPage:state === "error"});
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
  await page.getByRole("button", {name:"Load more"}).click();
  await expect(page.getByText("Checking payment 0", {exact:true})).toBeVisible();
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

