import { createServer } from "node:http";
import { once } from "node:events";
import { createToken, expect, Server, setUp, test, until } from "../harness.ts";

const options = { env: { ALLOW_PRIVATE_MONITORS: "true" } };
const path = "/api/0/organizations/acme/monitors/";
const local = { name: "Shop", monitorType: "GET", url: "http://127.0.0.1:8000/healthz", interval: 1 };
async function client(server: Server) {
  const token = await createToken(server, await setUp(server), ["org:read", "project:write"]);
  return (method: string, suffix = "", data?: unknown) => fetch(server.url + path + suffix, {
    method, headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(data),
  });
}

test("monitor API blocks private destinations by default", async ({ server }) => {
  const call = await client(server);
  expect((await call("GET")).status).toBe(200);
  for (const url of [local.url, "http://localhost", "http://[::ffff:127.0.0.1]", "https://user:pass@localhost"]) {
    expect((await call("POST", "", { ...local, url })).status).toBe(400);
  }
});

test("two replicas confirm outages, recover and fence interrupted POSTs", async ({ database }) => {
  const server = await Server.start(database, options);
  const call = await client(server);
  const other = await Server.start(database, options);
  const hits: string[] = [];
  let status = 503;
  const receiver = createServer((req, res) => {
    hits.push(req.method!);
    if (status === 0) return;
    res.writeHead(status);
    res.write("fo");
    setImmediate(() => res.end("und"));
  }).listen(0);
  await once(receiver, "listening");
  try {
    const address = receiver.address();
    if (!address || typeof address === "string") throw Error("missing port");
    const target = { ...local, monitorType: "POST", expectedBody: "found", recoveryThreshold: 2, timeout: 2, url: `http://host.docker.internal:${address.port}/secret-target` };
    const saved = await call("POST", "", target);
    expect(saved.status).toBe(201);
    const id = `${(await saved.json()).id}/`;
    const read = async () => (await call("GET", id)).json();
    await until("third failure", async () => (await read()).isUp === false);
    expect(hits).toEqual(["POST", "POST", "POST"]);
    expect((await read()).checks).toHaveLength(3);
    status = 200;
    await until("two successes", async () => (await read()).isUp === true);
    expect(hits).toHaveLength(5);
    status = 0;
    await until("request arrives", async () => hits.length === 6);
    await Promise.all([server.kill(), other.kill()]);
    status = 200;
    await server.restart();
    await until("next complete slot", async () => (await read()).checks[0].isUp === true && hits.length >= 7);
    const result = await read();
    expect(result.checks[1].isUp).toBeNull();
    expect(result.isUp).toBe(true);
    expect(result.checks).toHaveLength(hits.length);
    expect(await server.logs()).not.toContain("secret-target");
    expect((await call("DELETE", id)).status).toBe(204);
    expect((await call("GET", id)).status).toBe(404);
  } finally { receiver.closeAllConnections(); receiver.close(); }
});

test("navigate Uptime by keyboard on a phone, edit and remove a monitor", async ({ database, page }) => {
  const server = await Server.start(database, options);
  const { logIn } = await import("../harness.ts");
  await logIn(server, page.context());
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(server.url + "/organizations/acme/uptime");
  await page.getByRole("link", { name: "Create monitor" }).press("Enter");
  await page.getByLabel("Monitor name").fill("Service health");
  await page.getByLabel("Target").fill(local.url);
  await page.getByRole("button", { name: "Save monitor" }).press("Enter");
  await expect(page.getByRole("heading", { name: "Service health" })).toBeVisible();
  await expect(page.getByText("Up", { exact: true }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await expect(page.getByText("100% successful", { exact: true })).toBeVisible();
  await page.getByLabel("History period").selectOption("90");
  await page.getByLabel("Changes only").press("Space");
  await expect(page.getByRole("img", { name: /Mean response time/ })).toBeVisible();
  await expect(page.getByLabel("Changes only")).toBeChecked();
  await page.screenshot({ path: "../.tmp/history-phone.png", fullPage: true });
  await page.getByRole("button", { name: "Edit monitor" }).press("Enter");
  await page.getByLabel("Monitor name").fill("Renamed");
  await page.getByRole("button", { name: "Save monitor" }).press("Enter");
  await expect(page.getByRole("heading", { name: "Renamed" })).toBeVisible();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Delete monitor" }).press("Enter");
  await expect(page.getByText("No monitors")).toBeVisible();
});

test("GlitchTip 7 monitor contract with documented policy differences", async ({ server }) => {
  const { readFile } = await import("node:fs/promises");
  const reference = JSON.parse(await readFile(new URL("../reference/monitors.json", import.meta.url), "utf8"));
  const { createProject } = await import("../harness.ts");
  const session = await setUp(server);
  const project = await createProject(server, session);
  const token = await createToken(server, session, ["org:read", "project:write"]);
  const input = { name: "Website", monitorType: "GET", url: "https://shop.example.invalid/", interval: 60, expectedBody: "", expectedStatus: 200, timeout: null, project: "1" };
  const compare = async (key: string, method: string, suffix = "", body?: unknown) => {
    const res = await fetch(server.url + path + suffix, { method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const data = res.status === 204 ? {} : await res.json();
    const expected = { ...reference[key] };
    if (key === "get") expected.confirmationThreshold = 3;
    if (expected.status === 422) expected.status = 400;
    if (key === "missingProject") { expected.status = 400; delete expected.projectID; expected.field = "project"; }
    if (key === "missingStatus") { expected.status = 201; expected.expectedStatus = null; }
    expect({ ...data, status: res.status }, key).toMatchObject(expected);
    return data;
  };
  const saved = await compare("get", "POST", "", input);
  expect(saved).toMatchObject({ projectID: "1", projectName: project.name, environmentID: null, checks: [], isUp: null });
  const id = `${saved.id}/`;
  await compare("edit", "PUT", id, { ...input, name: "Edited", interval: 5, confirmationThreshold: 3 });
  await compare("detail", "GET", id);
  expect(Array.isArray(await compare("checks", "GET", id + "checks/"))).toBe(true);
  for (const [key, fields] of Object.entries({
    ping: { monitorType: "Ping", expectedStatus: null }, post: { monitorType: "POST" }, tcp: { monitorType: "TCP Port", url: "shop.example.invalid:443", expectedStatus: null },
    minimum: { interval: 1 }, maximum: { interval: 86400 }, invalid: { interval: 0 }, missingStatus: { expectedStatus: null }, missingProject: { project: "999999" },
    private: { url: "http://127.0.0.1:18210/" }, privatePort: { monitorType: "TCP Port", url: "127.0.0.1:18210" },
  })) await compare(key, "POST", "", { ...input, ...fields });
  expect((await compare("list", "GET", "?sort=name"))[0].name).toBe("Edited");
  await compare("delete", "DELETE", id);
});

test("controlled checks cover GET, HEAD, TCP, TLS, redirects, response limits and timeout", async ({ database }) => {
  const server = await Server.start(database, options);
  const call = await client(server);
  const methods = new Set<string>();
  const receiver = createServer((req, res) => {
    methods.add(`${req.method} ${req.url}`);
    if (req.url === "/wait") return;
    if (req.url === "/redirect") res.writeHead(302, { location: "/ok" });
    if (req.url === "/bad") res.writeHead(503);
    if (req.url === "/big") res.write("x".repeat(2_000_000));
    res.end("private-response");
  }).listen(0);
  await once(receiver, "listening");
  try {
    const address = receiver.address();
    if (!address || typeof address === "string") throw Error("missing port");
    const host = `host.docker.internal:${address.port}`;
    for (const [url, fields, detail] of [
      [`http://${host}/redirect`, { expectedBody: "private-response" }, null],
      [`http://${host}/bad`, { monitorType: "Ping" }, null],
      [`http://${host}/bad`, { expectedStatus: 503 }, null],
      [`http://${host}/bad`, { expectedStatus: 204 }, "Wrong status"],
      [`http://${host}/big`, { expectedBody: "private-response" }, "Missing text"],
      [`http://${host}/wait`, { timeout: 1 }, "Timeout"],
      [`https://${host}/`, {}, "TLS error"],
      [host, { monitorType: "TCP Port" }, null],
      ["127.0.0.1:1", { monitorType: "TCP Port" }, "Network error"],
    ] as const) {
      const saved = await call("POST", "", { ...local, interval: 60, ...fields, url });
      expect(saved.status).toBe(201);
      const id = `${(await saved.json()).id}/`;
      const check = await until("completed check", async () => {
        const c = (await (await call("GET", id + "checks/")).json())[0];
        return c?.responseTime != null && c;
      });
      expect(check, url).toMatchObject({ isUp: !detail, detail });
      if (detail === "Timeout") expect(check.responseTime).toBeLessThan(2000);
    }
    expect(methods.has("HEAD /bad")).toBe(true);
    expect(methods.has("GET /ok")).toBe(true);
    expect(await server.logs()).not.toContain("private-response");
  } finally { receiver.closeAllConnections(); receiver.close(); }
});

test("rolling migration keeps old projects live and expires history without losing state", async ({ database }) => {
  // Last image before monitors: it must keep serving the migrated database.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:b0fb1929351bd5ca8ae276683f159414816403c2" });
  const session = await setUp(old);
  const current = await Server.start(database, options);
  const { createProject } = await import("../harness.ts");
  expect((await createProject(old, session)).name).toBe("Shop");
  const create = await fetch(current.url + "/internal/monitors", { method: "POST", headers: session, body: JSON.stringify({ ...local, interval: 86400, project: "1" }) });
  expect(create.status).toBe(201);
  const path = "/internal/monitors/" + (await create.json()).id;
  const read = async () => (await fetch(current.url + path, { headers: session })).json();
  await until("first up", async () => (await read()).isUp === true);
  const { lastChange } = await read();
  await current.kill();
  // Move a real check to a day beyond retention; only the clock is a fixture.
  // Lock the referenced table before the partition parent, as the scheduler does.
  await database.sql(`lock table monitors in share row exclusive mode;
    do $$ declare d date := (now() at time zone 'UTC')::date - 400; begin
    execute format('create table monitor_checks_%s partition of monitor_checks for values from (%L) to (%L)', to_char(d,'YYYYMMDD'),d,d+1);
    update monitor_checks set started_at=d::timestamp at time zone 'UTC'; end $$`);
  await current.restart();
  await until("expired", async () => (await read()).checks.length === 0);
  expect(await read()).toMatchObject({ isUp: true, lastChange });
  const history = await fetch(current.url + path + "/checks?summary=1&days=90", { headers: session });
  expect(await history.json()).toMatchObject({ total: 0, successPercent: null, meanMs: null });
});

test("editing and deleting while the receiver is busy discard late results", async ({ database }) => {
  const server = await Server.start(database, options);
  const call = await client(server);
  const pending: (() => void)[] = [];
  const receiver = createServer((_, response) => {
    pending.push(() => { response.writeHead(503); response.end(); });
  }).listen(0);
  await once(receiver, "listening");
  try {
    const addr = receiver.address();
    if (!addr || typeof addr === "string") throw Error("missing port");
    const body = { ...local, url: `http://host.docker.internal:${addr.port}`, confirmationThreshold: 1, interval: 60 };
    const id = `${(await (await call("POST", "", body)).json()).id}/`;
    await until("first pending", async () => pending.length === 1);
    expect((await call("PUT", id, { ...local, interval: 60 })).status).toBe(200);
    pending[0]!();
    const read = async () => (await call("GET", id)).json();
    await until("edited monitor up", async () => (await read()).isUp === true);
    expect((await read()).checks).toMatchObject([{ isUp: true }, { isUp: null }]);
    expect((await call("PUT", id, body)).status).toBe(200);
    await until("second pending", async () => pending.length === 2);
    expect((await call("DELETE", id)).status).toBe(204);
    pending[1]!();
    expect((await call("GET", id + "checks/")).status).toBe(404);
    expect(await (await call("GET")).json()).toEqual([]);
  } finally { receiver.closeAllConnections(); receiver.close(); }
});

test("a worker rechecks DNS at dispatch even when a prior writer allowed the host", async ({ database }) => {
  const writer = await Server.start(database, options);
  const session = await setUp(writer);
  const hits: string[] = [];
  const receiver = createServer((req, res) => {
    hits.push(req.url!);
    res.writeHead(302, { location: "http://secret:credential@host.docker.internal/forbidden" });
    res.end();
  }).listen(0);
  await once(receiver, "listening");
  try {
    const addr = receiver.address();
    if (!addr || typeof addr === "string") throw Error("missing port");
    const base = "/internal/monitors";
    const saved = await fetch(writer.url + base, { method: "POST", headers: session,
      body: JSON.stringify({ ...local, interval: 3, url: `http://host.docker.internal:${addr.port}/first` }) });
    expect(saved.status).toBe(201);
    const path = base + "/" + (await saved.json()).id;
    const read = async (server: Server) => (await fetch(server.url + path, { headers: session })).json();
    await until("credential redirect blocked", async () => (await read(writer)).checks[0]?.detail === "Blocked destination");
    expect(await writer.logs()).not.toContain("credential@");
    await writer.kill();
    const worker = await Server.start(database);
    await until("private host blocked before connecting", async () => {
      const { checks } = await read(worker);
      return checks.length >= 2 && checks[0].detail === "Blocked destination";
    });
    expect(hits).toEqual(["/first"]);
  } finally { receiver.closeAllConnections(); receiver.close(); }
});

test("kill after receiver response but before commit leaves the POST unknown for the rest of its minute", async ({ database }) => {
  const server = await Server.start(database, options);
  const call = await client(server);
  const replies: (() => void)[] = [];
  const receiver = createServer((_, response) => {
    replies.push(() => { response.writeHead(503); response.end(); });
  }).listen(0);
  await once(receiver, "listening");
  try {
    const addr = receiver.address();
    if (!addr || typeof addr === "string") throw Error("missing port");
    const saved = await call("POST", "", { ...local, monitorType: "POST", interval: 60, timeout: 3, confirmationThreshold: 1,
      url: `http://host.docker.internal:${addr.port}/once` });
    expect(saved.status).toBe(201);
    const id = `${(await saved.json()).id}/`;
    await until("receiver has POST", async () => replies.length === 1);
    // Keep the result transaction waiting on its monitor until the process is dead.
    const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_monitor' and wait_event='PgSleep'";
    const lock = database.sql("begin; set application_name='hold_monitor'; select id from monitors for update; select pg_sleep(40); rollback").catch(() => undefined);
    try {
      await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
      replies[0]!();
      await expect.poll(() => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%update monitor_checks%'")).toBe("1");
      await server.kill();
    } finally {
      await database.sql(`select pg_terminate_backend(pid) ${holding}`);
      await lock;
    }
    await server.restart();
    const probe = await call("POST", "", local);
    const second = `${(await probe.json()).id}/`;
    await until("scheduler progressed past the previous lease", async () => (await (await call("GET", second)).json()).checks.length >= 6);
    expect(replies).toHaveLength(1);
    expect(await (await call("GET", id)).json()).toMatchObject({ isUp: null, lastChange: null, checks: [{ isUp: null, responseTime: null }] });
  } finally { receiver.closeAllConnections(); receiver.close(); }
});

test("project and environment must match on create and edit, even for owners", async ({ server }) => {
  const { createProject, dsnFor } = await import("../harness.ts");
  const { newId, post } = await import("../corpus.ts");
  const session = await setUp(server);
  const first = await createProject(server, session);
  await createProject(server, session, "", "Other");
  const event = { event_id: newId(), message: "probe", environment: "staging" };
  expect((await post(dsnFor(first, server), `{}\n{"type":"event"}\n${JSON.stringify(event)}\n`)).ok).toBe(true);
  const env = await until("project environment", async () => (await (await fetch(server.url + "/internal/projects/shop/environments", { headers: session })).json())[0]);
  const target = { name: "Website", url: "https://shop.example.invalid/", environmentID: env.id };
  const base = server.url + "/internal/monitors";
  const save = (project: string | null, suffix = "") => fetch(base + suffix, { method: suffix ? "PUT" : "POST", headers: session, body: JSON.stringify({ ...target, project }) });
  expect((await save(null)).status).toBe(400);
  expect((await save("2")).status).toBe(400);
  const valid = await save("1");
  expect(valid.status).toBe(201);
  const suffix = "/" + (await valid.json()).id;
  expect((await save("2", suffix)).status).toBe(400);
  expect(await (await fetch(base + suffix, { headers: session })).json()).toMatchObject({ projectID: "1", environmentID: env.id, envName: "staging" });
});

test("monitor cursors traverse equal names and statuses in both directions without leaking projects", async ({ database, page: browserPage }) => {
  test.setTimeout(120_000);
  const server = await Server.start(database, options);
  const session = await setUp(server);
  const { createProject } = await import("../harness.ts");
  await createProject(server, session);
  const token = await createToken(server, session, ["org:read", "project:write"]);
  const headers = { authorization: `Bearer ${token}` };
  const ids: number[] = [];
  for (let i = 0; i < 107; i++) {
    const res = await fetch(server.url + path, { method: "POST", headers, body: JSON.stringify({ ...local, interval: 86400, project: i % 2 ? "1" : null }) });
    expect(res.status).toBe(201);
    ids.push((await res.json()).id);
  }
  const page = async (suffix: string) => {
    const res = await fetch(server.url + path + suffix, { headers });
    expect(res.status).toBe(200);
    const rows: {id:number; isUp:boolean|null}[] = await res.json();
    const link = (direction: string) => {
      const header = res.headers.get("link") ?? "";
      const match = header.match(new RegExp(`<([^>]+)>; rel="${direction}"; results="true"; cursor="([^"]+)"`));
      if (!match) return "";
      const url = new URL(match[1]!, server.url);
      expect(url.pathname).toBe(path);
      expect(url.searchParams.get("cursor")).toBe(match[2]);
      return url.search;
    };
    return { ids: rows.map(m => m.id), up: rows.every(m => m.isUp), next: link("next"), previous: link("previous") };
  };
  await until("all monitors up", async () => (await page("?sort=status&limit=1")).up);
  for (const sort of ["name", "-name", "status", "-status", "created", "-created", "project", "-project"]) {
    const sorted = sort.endsWith("project") ? [...ids.filter((_,i) => i%2 === 0), ...ids.filter((_,i) => i%2 !== 0)] : ids;
    const order = sort.startsWith("-") ? [...sorted].reverse() : sorted;
    let suffix = `?sort=${sort}&limit=31`;
    let last;
    for (let i = 0; i < 4; i++) {
      const current = await page(suffix);
      expect(current.ids, sort).toEqual(order.slice(i*31, (i+1)*31));
      expect(Boolean(current.previous)).toBe(i > 0);
      expect(Boolean(current.next)).toBe(i < 3);
      suffix = current.next;
      last = current;
    }
    for (let i = 2; i >= 0; i--) {
      last = await page(last!.previous);
      expect(last.ids).toEqual(order.slice(i*31,(i+1)*31));
      expect(Boolean(last.previous)).toBe(i > 0);
    }
  }

  const [name, value] = session.cookie.split("=") as [string, string];
  await browserPage.context().addCookies([{ name, value, url: server.url }]);
  await browserPage.goto(server.url + "/organizations/acme/uptime?sort=name");
  const next = browserPage.getByRole("button", { name: "Next", exact: true });
  const previous = browserPage.getByRole("button", { name: "Previous", exact: true });
  const rows = browserPage.getByRole("table").getByRole("link");
  await expect(rows).toHaveCount(50);
  await expect(previous).toBeDisabled();
  await next.press("Enter");
  await expect(rows.first()).toHaveAttribute("href", /\/uptime\/51$/);
  await next.press("Enter");
  await expect(rows).toHaveCount(7);
  await expect(next).toBeDisabled();
  await previous.press("Enter");
  await expect(rows.first()).toHaveAttribute("href", /\/uptime\/51$/);
  await browserPage.getByLabel("Sort by").selectOption("-name");
  await expect(rows.first()).toHaveAttribute("href", /\/uptime\/107$/);
  await expect(previous).toBeDisabled();
  const first = await page("?sort=name&limit=5");
  await database.sql("update organizations set open_membership=false; delete from team_members; update members set role='admin'");
  expect((await page(first.next)).ids).toEqual(ids.slice(6,15).filter((_,i) => i%2 === 0));
  expect((await fetch(`${server.url}${path}${ids[1]}/checks/?summary=1`, { headers })).status).toBe(404);
  expect((await fetch(`${server.url}${path}${ids[0]}/checks/?summary=1`, { headers })).status).toBe(200);
  expect((await fetch(server.url+path+"?cursor=bad", {headers})).status).toBe(400);
});

test("history distinguishes unknown from empty and pages changes independently of totals", async ({ server, database }) => {
  const call = await client(server);
  // Lock the referenced table before the partition parent, as the scheduler does.
  await database.sql(`lock table monitors in share row exclusive mode;
    do $$ declare d date := current_date-1; begin
    execute format('create table if not exists monitor_checks_%s partition of monitor_checks for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end $$`);
  const saved = { id: await database.sql(`insert into monitors(organization_id,config,due) values(1,'{"interval":60}',now()+interval '1 day') returning id`) };
  const path = `${saved.id}/checks/?summary=1&limit=2`;
  const read = async (suffix = "") => (await call("GET", path + suffix)).json();
  expect(await read()).toMatchObject({ items: [], total: 0, successPercent: null, meanMs: null });
  await database.sql(`insert into monitor_checks(monitor_id,started_at) values(${saved.id},now()-interval '5 minutes')`);
  expect(await read()).toMatchObject({ total: 1, unknown: 1, successPercent: null, meanMs: null });
  await database.sql(`insert into monitor_checks(monitor_id,started_at,is_up,duration_ms,is_change)
    select ${saved.id},now()-n*interval '1 minute',n<3,n*10,n<>2 from generate_series(1,4) n`);
  const plain = await call("GET", `${saved.id}/checks/?limit=2`);
  expect(plain.headers.get("link")).toContain('rel="next"; results="true"');
  expect(await plain.json()).toMatchObject([{ isUp: true, responseTime: 10 }, { isUp: true, responseTime: 20 }]);
  expect((await call("GET", path+"&cursor=bad")).status).toBe(400);
  const first = await read();
  expect(first).toMatchObject({ total: 5, unknown: 1, successPercent: 50, meanMs: 25 });
  expect(first.buckets.reduce((n: number, b: { total: number }) => n+b.total, 0)).toBe(5);
  expect(first.items.map((c: { responseTime: number }) => c.responseTime)).toEqual([10,20]);
  const next = await read(`&cursor=${first.next}`);
  expect(next.items.map((c: { responseTime: number }) => c.responseTime)).toEqual([30,40]);
  expect((await read(`&cursor=${next.previous}`)).items).toEqual(first.items);
  const changes = await read("&is_change=true");
  expect(changes.items.map((c: { responseTime: number }) => c.responseTime)).toEqual([10,30]);
  expect((await read(`&is_change=true&cursor=${changes.next}`)).items).toHaveLength(1);
});

test("published monitor writer keeps recording after history migration", async ({ database }) => {
  // Last published image before uptime notifications, with active checks.
  const old = await Server.start(database, { ...options, image: "ghcr.io/jerolan/failsafe:df4cf5d81e803140d46e6882a57b04cadfe080b2" });
  const token = await createToken(old, await setUp(old), ["org:read", "project:write"]);
  const headers = { authorization: `Bearer ${token}` };
  const call = (method: string, suffix: string, data?: unknown) => fetch(old.url+path+suffix, { method, headers, body: JSON.stringify(data) });
  const saved = await (await call("POST", "", local)).json();
  const detail = async () => (await (await call("GET", `${saved.id}/`)).json());
  await until("old baseline", async () => (await detail()).isUp === true);
  const current = await Server.start(database, options);
  const before = (await detail()).checks.length;
  await current.kill();
  await until("old image commits after migration", async () => (await detail()).checks.length > before);
  await old.kill();
  await current.restart();
  const history = await (await fetch(`${current.url}${path}${saved.id}/checks/?summary=1`, { headers })).json();
  expect(history.total).toBeGreaterThan(before);
  expect(history.successPercent).toBe(100);
});


test("three successes match the GlitchTip 7 check array, filters and limit", async ({ server, database }) => {
  // Captured on GlitchTip 7.0.0 after three successful heartbeat POSTs.
  const call = await client(server);
  const id = await database.sql(`insert into monitors(organization_id,config,due) values(1,'{"interval":60}',now()+interval '1 day') returning id`);
  await database.sql(`insert into monitor_checks(monitor_id,started_at,is_up,is_change)
    select ${id},now()-n*interval '1 millisecond',true,n=3 from generate_series(1,3) n`);
  for (const [filter, count] of [["", 3], ["?is_change=true", 1], ["?is_change=false", 2], ["?limit=1", 1]] as const) {
    const response = await call("GET", `${id}/checks/${filter}`);
    expect(response.status).toBe(200);
    expect(response.headers.has("link")).toBe(true);
    const checks = await response.json();
    expect(checks).toHaveLength(count);
    for (const check of checks) expect(check).toMatchObject({ startCheck: expect.any(String), isUp: true, responseTime: null, reason: 0 });
  }
});
