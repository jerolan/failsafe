import { sendTransactions } from "../transactions.ts";
import { envelope, newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, listIssues, logIn, Server, setUp, test } from "../harness.ts";
import { runSdk } from "../sdks.ts";

function transaction(name: string, duration = 0.25) {
  const id = newId();
  const timestamp = Date.now() / 1000;
  return `{"event_id":"${id}"}\n{"type":"transaction"}\n${JSON.stringify({
    event_id: id, transaction: name, transaction_info: { source: "url" }, environment: "prod",
    timestamp, start_timestamp: timestamp - duration, contexts: { trace: { trace_id: newId(), span_id: id.slice(0, 16), op: "http.server", status: "ok" } },
    request: { method: "GET" }, spans: [{ description: "private" }],
  })}\n`;
}

test("find transactions from four SDKs", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const dsn = dsnFor(project, server);
  for (const sdk of ["go", "python-1"] as const) {
    const result = await runSdk(sdk, "telemetry", dsn);
    expect(result.code, result.output).toBe(0);
  }
  await sendTransactions(dsn);
  await page.goto(`${server.url}/organizations/acme/performance`);
  await expect(page.getByRole("row").filter({ hasText: "checkout" })).toHaveCount(2);
  await expect(page.getByText("POST /orders")).toBeVisible();
  await expect(page.getByText("Reserve inventory")).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(4);
  await page.getByRole("combobox", { name: "Order", exact: true }).selectOption("slowest");
  await page.getByRole("combobox", { name: "Project", exact: true }).selectOption(project.slug);
  await page.getByRole("searchbox", { name: "Transaction name" }).fill("inventory");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await page.reload();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr")).toContainText("Reserve inventory");
  await expect(page.getByRole("combobox", { name: "Order", exact: true })).toHaveValue("slowest");
  await expect(page.getByRole("combobox", { name: "Project", exact: true })).toHaveValue(project.slug);
});

test("a transaction retry after a crash or upgrade consumes a single slot", async ({ database }) => {
  // Last image before transaction storage. Its error path must survive the migration.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:52272fecfe52f63be6e84d41055ca127d5c4154e" });
  const session = await setUp(old);
  const project = await createProject(old, session);
  const server = await Server.start(database);
  const second = await Server.start(database);
  const dsn = dsnFor(project, second);
  const key = `${second.url}/internal/projects/${project.slug}/keys/${new URL(dsn).username}`;
  expect((await fetch(key, { method: "PUT", headers: session, body: JSON.stringify({ rateLimit: { count: 1, window: 86400 } }) })).ok).toBe(true);
  const body = transaction("/cart/12345?token=private");
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => post(i % 2 ? dsn : dsnFor(project, server), body)));
  expect(results.every(r => r.ok)).toBe(true);
  await server.kill();
  expect((await post(dsn, body)).status).toBe(200);
  expect(await listIssues(second, session)).toEqual([]);
  expect((await post(dsnFor(project, old), envelope(newId()))).status).toBe(200);
  expect((await post(dsn, envelope(newId()))).status).toBe(429);
  expect((await post(dsn, transaction("other"))).status).toBe(200);
  const api = async (path: string) => (await fetch(`${second.url}/internal/${path}`, { headers: session })).json();
  expect(await api("performance?environment=prod&op=http.server&status=ok")).toMatchObject([{ name: "other" }, { name: "/cart/*", duration: 250, status: "ok", op: "http.server", project: "Shop" }]);
  expect(await api("performance?environment=dev")).toEqual([]);
  expect(await api("usage")).toMatchObject([{ transactions: 2, accepted: 1 }]);
});

for (const [setting, days] of [["PERFORMANCE_RETENTION_DAYS", 2], ["RETENTION_DAYS", 3], ["RETENTION_DAYS", 90]] as const) {
  test(`transaction partitions expire with ${setting}=${days}`, async ({ database }) => {
    const server = await Server.start(database, { env: { [setting]: String(days) } });
    const session = await setUp(server);
    const project = await createProject(server, session);
    const dsn = dsnFor(project, server);
    const retained = transaction("boundary");
    for (const body of [retained, transaction("expired")]) expect((await post(dsn, body)).ok).toBe(true);
    await server.kill();
    const cutoff = Math.min(30, days);
    await database.sql(`do $$ declare d date; begin
      for d in select current_date-n from generate_series(${cutoff},${cutoff + 1}) n loop
        execute format('create table spans_%s partition of spans for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
        execute format('create table transactions_%s partition of transactions for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
      end loop; end $$;
      update spans s set day=current_date-${cutoff}-(t.name='expired')::int from transactions t where t.trace_id=s.trace_id;
      update span_days d set day=s.day from spans s where d.trace_id=s.trace_id;
      update transactions set day=current_date-${cutoff}-(name='expired')::int`);
    await server.restart();
    expect((await post(dsnFor(project, server), retained)).ok).toBe(true);
    await expect.poll(() => database.sql("select count(*) from span_days")).toBe("1");
    await expect.poll(() => database.sql(`select string_agg(encode(span_id,'hex'),',') from spans`)).toBe(JSON.parse(retained.split("\n")[2]!).contexts.trace.span_id);
    await expect.poll(() => database.sql("select string_agg(name,',') from transactions")).toBe("boundary");
  });
}

test("filter before admission, scrub stored fields and account by category", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  const put = (path: string, body: unknown) => fetch(server.url + "/internal/" + path, { method: "PUT", headers: session, body: JSON.stringify(body) });
  expect((await put(`projects/${project.slug}`, { scrubEmails: true, scrubIPAddresses: true, sensitiveFields: ["environment"] })).ok).toBe(true);
  expect((await put("limits", { monthly: 1, shares: {} })).ok).toBe(true);
  expect((await post(dsn, transaction("GET /healthz"))).status).toBe(200);
  expect((await post(dsn, transaction("notify ana@example.org at 192.0.2.1"))).status).toBe(200);
  const denied = await post(dsn, transaction("too many"));
  expect(denied.headers.get("x-sentry-rate-limits")).toContain(":transaction:organization:");
  expect((await post(dsn, envelope(newId()))).ok).toBe(true);
  const stored = await database.sql("select row_to_json(t) from transactions t");
  expect(stored).not.toMatch(/ana@example|192\.0\.2|private|prod|healthz/);
  expect(JSON.parse(stored).environment).toBe("[Filtered]");
  await post(dsn, '{}\n{"type":"client_report"}\n{"discarded_events":[{"category":"transaction","reason":"sample_rate","quantity":5}]}\n');
  await expect.poll(async () => (await fetch(`${server.url}/internal/usage`, { headers: session })).json()).toMatchObject([{
    accepted: 1, transactions: 1, discardedTransactions: 5, filteredTransactions: 1, refusedTransactions: 1, refused: 0,
  }]);
});

test("health checks are ignored until the project asks to keep them", async ({ server }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  const names = async () => (await (await fetch(`${server.url}/internal/performance?sort=oldest`, { headers: session })).json()).map((t: { name: string }) => t.name);
  expect((await post(dsn, transaction("GET /healthz"))).status).toBe(200);
  expect((await post(dsn, transaction("GET /orders"))).status).toBe(200);
  expect(await names()).toEqual(["GET /orders"]);
  expect((await fetch(`${server.url}/internal/projects/${project.slug}`, { method: "PUT", headers: session, body: JSON.stringify({ filterHealthChecks: false }) })).ok).toBe(true);
  expect((await post(dsn, transaction("GET /healthz"))).status).toBe(200);
  expect(await names()).toEqual(["GET /orders", "GET /healthz"]);
});

test("a blocked transaction writer cannot hold up an error", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const holder = database.sql("begin; set application_name='block_tracing'; lock table only transactions in access exclusive mode; select pg_sleep(40); rollback").catch(() => undefined);
  const blocked = "from pg_stat_activity where datname=current_database() and application_name='block_tracing' and wait_event='PgSleep'";
  const pending: Promise<Response>[] = [];
  try {
    await expect.poll(() => database.sql(`select count(*) ${blocked}`)).toBe("1");
    for (let i = 0; i < 30; i++) pending.push(post(dsn, transaction("worker")));
    await expect.poll(async () => Number(await database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%store_transaction%'") )).toBeGreaterThan(0);
    expect((await post(dsn, envelope(newId(), "Still available"))).status).toBe(200);
    expect((await listIssues(server, session))[0]!.title).toBe("Still available");
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${blocked}`);
    await holder;
    expect((await Promise.all(pending)).every(response => response.ok)).toBe(true);
  }
  expect(await database.sql("select count(*) from transactions")).toBe("30");
});

test("a malformed transaction cannot hide the error in its envelope", async ({server}) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const invalid = transaction("bad", -1);
  expect((await post(dsn, invalid)).status).toBe(400);
  const mixed = invalid + envelope(newId(), "Independent error").split("\n").slice(1).join("\n");
  expect((await post(dsn, mixed)).ok).toBe(true);
  expect(await listIssues(server, session)).toMatchObject([{ title: "Independent error", event_count: 1 }]);
});

test("overlapping deliveries on two replicas survive a kill and preserve duration order", async ({ database, server }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const replica = await Server.start(database);
  const first = dsnFor(project, server);
  const second = dsnFor(project, replica);
  const bodies = Array.from({ length: 64 }, (_, i) => transaction("process", (i + 1) / 8));
  const deliveries = bodies.map(body => post(first, body).catch(() => undefined));
  const retries = bodies.toReversed().map(body => post(second, body));
  await Promise.any(deliveries.map(async result => {
    if (!(await result)?.ok) throw Error("No acknowledgement");
  }));
  await server.kill();
  await Promise.all(deliveries);
  expect((await Promise.all(retries)).every(response => response.ok)).toBe(true);
  const durations = async (page: number) => {
    const response = await fetch(`${replica.url}/internal/performance?sort=slowest&page=${page}`, { headers: session });
    return (await response.json()).slice(0, 50).map((item: { duration: number }) => item.duration);
  };
  expect([...(await durations(0)), ...(await durations(1))]).toEqual(bodies.map((_, i) => (64 - i) * 125));
  expect(await listIssues(replica, session)).toEqual([]);
});
