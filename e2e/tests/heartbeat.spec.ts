import { AxeBuilder } from "@axe-core/playwright";
import { setTimeout as delay } from "node:timers/promises";
import { createToken, expect, logIn, Server, setUp, test, until } from "../harness.ts";

// Never persist the one-time URL in Playwright diagnostics.
test.use({ trace: "off", screenshot: "off" });

type Check = { isUp: boolean | null; startCheck: string };
const root = "/api/0/organizations/acme/monitors/";
const job = { name: "Backup", monitorType: "Heartbeat", interval: 1, confirmationThreshold: 2 };

test("heartbeat deadlines survive competing replicas and distinguish a blind interval", async ({ database }) => {
  const a = await Server.start(database);
  const session = await setUp(a);
  const key = await createToken(a, session, ["org:read", "project:write"]);
  const reader = await createToken(a, session, ["org:read"]);
  const b = await Server.start(database);
  const call = (suffix = "", method = "GET", data?: unknown, token = key) => fetch(a.url + root + suffix, {
    method, headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(data),
  });
  const created = await call("", "POST", job);
  expect(created.status).toBe(201);
  const id = `${(await created.json()).id}/`;
  const read = async () => (await call(id)).json();
  const rotate = async () => new URL((await (await call(id+"rotate/", "POST")).json()).heartbeatEndpoint).pathname;
  const post = (path: string, server = a) => fetch(server.url + path, { method: "POST" });
  expect((await call(id+"rotate/", "POST", undefined, reader)).status).toBe(403);
  const old = await rotate();
  const url = await rotate();
  expect((await post(old)).status).toBe(404);
  expect((await post(url.replace("/acme/", "/other/"))).status).toBe(404);
  expect((await post(url+"trailing/")).status).toBe(404);
  const first = await post(url, b);
  expect(first.status).toBe(200);
  expect(first.headers.get("referrer-policy")).toBe("no-referrer");
  // GlitchTip 7.0.0 uses snake case only for this anonymous response.
  const result = await first.json();
  expect(result).toEqual({start_check: expect.any(String), is_up:true, reason:null});
  const receipt = result.start_check;
  expect((await read()).checks[0]).toMatchObject({isUp:true, reason:null, responseTime:null});
  await until("second missed deadline", async () => (await read()).isUp === false);
  const down = await read();
  expect(Date.parse(down.lastReceipt)).toBe(Date.parse(receipt));
  expect(down.checks.slice(0,3).map((c: Check) => Date.parse(c.startCheck)-Date.parse(receipt))).toEqual([2000,1000,0]);
  await delay(Math.max(0,Date.parse(receipt)+3000-Date.now()));
  expect((await post(url)).status).toBe(200);
  const recovered = await read();
  expect(recovered.isUp).toBe(true);
  // Preserve database microseconds at the boundary instead of rounding the
  // elapsed interval up when the receipt is just before the deadline.
  const microseconds = (stamp:string) => Date.parse(stamp)*1000 + Number((stamp.split(".")[1]?.match(/^\d+/)?.[0] ?? "").padEnd(6,"0").slice(3,6));
  const elapsed = (microseconds(recovered.lastReceipt)-microseconds(receipt))/1000;
  expect(recovered.checks.filter((c:Check) => c.isUp === false)).toHaveLength(Math.floor(elapsed/1000));
  await Promise.all([a.kill(),b.kill()]);
  await delay(2200);
  await a.restart();
  await until("unknown check", async () => (await read()).checks.some((c:Check) => c.isUp === null));
  expect((await read()).isUp).toBe(true);
  const secret = url.split("/").at(-2)!;
  const page = await fetch(a.url + "/internal/status-pages", {
    method:"POST", headers:{cookie:session.cookie},
    body:JSON.stringify({name:"Jobs",monitors:[Number.parseInt(id)],isPublic:true}),
  });
  expect(page.status).toBe(201);
  const html = await (await fetch(a.url+"/status-pages/acme/jobs/")).text();
  expect(html.includes(job.name)).toBe(true);
  const stored = await database.sql("select to_jsonb(m)::text from monitors m");
  for (const text of [stored, html, await (await call()).text(), JSON.stringify(await read()), await a.logs(), await b.logs()]) expect(text.includes(secret)).toBe(false);
  const statuses = await Promise.all(Array.from({length: 14}, async () => (await post(url)).status));
  expect(statuses).toContain(429);
  expect((await call(id,"PUT",{name:"Web",url:"https://example.org"})).status).toBe(200);
  expect((await post(url)).status).toBe(404);
  expect((await call(id,"PUT",job)).status).toBe(200);
  expect((await post(url)).status).toBe(404);
  const final = await rotate();
  expect((await call(id,"DELETE")).status).toBe(204);
  expect((await post(final)).status).toBe(404);
});

test("copy a heartbeat by keyboard on mobile", async ({server,page}) => {
  await logIn(server,page.context());
  await page.context().grantPermissions(["clipboard-read","clipboard-write"]);
  await page.setViewportSize({width:360,height:780});
  await page.goto(server.url+"/organizations/acme/uptime/new");
  await page.getByLabel("Monitor name").fill(job.name);
  await page.getByLabel("Check type").selectOption("Heartbeat");
  await page.getByRole("button",{name:"Save monitor"}).press("Enter");
  await page.getByRole("button",{name:"Generate heartbeat URL"}).press("Enter");
  await page.getByRole("button",{name:"Copy URL"}).press("Enter");
  await expect(page.getByText("Copied",{exact:true})).toBeVisible();
  const url = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(url.pathname.startsWith("/api/0/organizations/acme/heartbeat_check/")).toBe(true);
  expect((await fetch(server.url+url.pathname,{method:"POST"})).status).toBe(200);
  await expect(page.getByText(/^Last receipt:/).locator("time")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);
  await page.reload();
  await expect(page.getByRole("button",{name:"Rotate heartbeat URL"})).toBeVisible();
  await page.screenshot({path:"../.tmp/heartbeat-phone.png",fullPage:true});
  await page.setViewportSize({width:1280,height:900});
  await page.screenshot({path:"../.tmp/heartbeat-desktop.png",fullPage:true});
});

test("previous scheduler skips heartbeat and previous writer revokes on conversion", async ({database}) => {
  const previous = await Server.start(database,{image:"ghcr.io/jerolan/failsafe:b9a63a1b72f85f3c1f805af46ae9a36d0fd88149",env:{ALLOW_PRIVATE_MONITORS:"true"}});
  const session = await setUp(previous);
  // Either scheduler can claim the loopback probe after conversion.
  const current = await Server.start(database,{env:{ALLOW_PRIVATE_MONITORS:"true"}});
  const call = (server: Server, suffix: string, method: string, body?: unknown) => fetch(server.url+"/internal/monitors"+suffix,{
    method,headers:{cookie:session.cookie},body:JSON.stringify(body),
  });
  const saved = await call(current,"","POST",{...job,interval:30});
  expect(saved.status).toBe(201);
  const path = `/${(await saved.json()).id}`;
  const url = new URL((await (await call(current,path+"/rotate","POST")).json()).heartbeatEndpoint).pathname;
  await delay(1300);
  expect((await (await call(previous,path,"GET")).json()).checks).toEqual([]);
  expect((await call(previous,path,"PUT",{name:"Probe",url:"http://127.0.0.1:8000/healthz"})).status).toBe(200);
  expect((await fetch(current.url+url,{method:"POST"})).status).toBe(404);
  await until("active probe resumes",async () => (await (await call(current,path,"GET")).json()).isUp === true);
});

test("a delayed heartbeat sweep keeps every healthy deadline", async ({server,database}) => {
  const session = await setUp(server);
  const request = (path:string, body?:unknown) => fetch(server.url+"/internal/monitors"+path, {
    method:body ? "POST" : "GET",headers:{cookie:session.cookie},body:JSON.stringify(body),
  });
  const saved = await request("",job);
  expect(saved.status).toBe(201);
  const path = `/${(await saved.json()).id}`;
  const url = new URL((await (await request(path+"/rotate",{})).json()).heartbeatEndpoint).pathname;
  const beat = () => fetch(server.url+url,{method:"POST"});
  const start = (await (await beat()).json()).start_check;
  // Hold only the monitor. The shared clock must keep observing coverage.
  const lock = database.sql("begin; set application_name='hold_job'; select id from monitors for update; select pg_sleep(3.3); rollback");
  await until("monitor locked",async () => await database.sql("select count(*) from pg_stat_activity where datname=current_database() and application_name='hold_job' and wait_event='PgSleep'") === "1");
  const pending = beat();
  await lock;
  expect((await pending).status).toBe(200);
  const history = (await (await request(path)).json()).checks;
  expect(history.map((check:Check) => check.isUp)).toEqual([true,false,false,false,true]);
  expect(history.slice(1).map((check:Check) => Date.parse(check.startCheck)-Date.parse(start))).toEqual([3000,2000,1000,0]);
});

test("heartbeat backend errors never disclose the capability", async ({server,database}) => {
  const session = await setUp(server);
  const create = (suffix:string, body:unknown) => fetch(server.url+"/internal/monitors"+suffix, {
    method:"POST", headers:{cookie:session.cookie}, body:JSON.stringify(body),
  });
  const saved = await create("",{...job,interval:60});
  expect(saved.status).toBe(201);
  const issued = await create(`/${(await saved.json()).id}/rotate`,{});
  expect(issued.status).toBe(200);
  const path = new URL((await issued.json()).heartbeatEndpoint).pathname;
  const secret = path.split("/").at(-2)!;
  const send = (address:string) => fetch(server.url+address,{method:"POST",redirect:"manual"});
  expect((await send(path)).status).toBe(200);
  // Fail the actual check insert after authentication, exercising WriteError.
  await database.sql(`create function interrupt_receipt() returns trigger language plpgsql as $$
    begin raise exception 'heartbeat storage unavailable'; end $$;
    create trigger interrupt_receipt before insert on monitor_checks for each statement execute function interrupt_receipt()`);
  for (const address of [path,path.slice(0,-1)]) {
    const failure = await send(address);
    expect(failure.status).toBe(500);
    expect(failure.headers.has("location")).toBe(false);
    expect(failure.headers.get("referrer-policy")).toBe("no-referrer");
    expect(JSON.stringify([...failure.headers]).includes(secret)).toBe(false);
    const body = await failure.text();
    expect(body.includes(secret)).toBe(false);
    expect(body.includes("heartbeat storage unavailable")).toBe(false);
  }
  const logs = await server.logs();
  expect(logs.includes("heartbeat storage unavailable")).toBe(true);
  expect(logs.includes(secret)).toBe(false);
});
