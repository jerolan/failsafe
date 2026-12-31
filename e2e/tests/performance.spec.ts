import { sendTransactions } from "../transactions.ts";
import { envelope, newId, post } from "../corpus.ts";
import { createToken, createProject, dsnFor, expect, listIssues, logIn, Server, setUp, test } from "../harness.ts";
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
  await expect(page.getByRole("table", { name: "Transaction groups" })).toBeVisible();
  await page.getByRole("link", { name: "Individual transactions" }).click();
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

test("exact group statistics over a half-open interval", async ({ server, page, context, database }) => {
  const session = { cookie: await logIn(server, context) };
  const shop = await createProject(server, session);
  const other = await createProject(server, session, "", "Other");
  const start = Math.floor(Date.now() / 1000) - 60;
  const iso = (offset: number) => new Date((start + offset) * 1000).toISOString();
  async function send(offset: number, ms: number, status = "ok", project = shop, method = "GET", op = "http.server") {
    const id = newId();
    const data = { transaction: "Checkout", request: { method }, start_timestamp: iso(offset), timestamp: iso(offset + ms / 1000),
      contexts: { trace: { trace_id: newId(), span_id: id.slice(0, 16), op, status } } };
    const header = { event_id: id, trace: { sample_rate: offset === 0 ? "0.25" : "1" } };
    expect((await post(dsnFor(project, server), `${JSON.stringify(header)}\n{"type":"transaction"}\n${JSON.stringify(data)}\n`)).ok).toBe(true);
  }
  await send(-1, 900);
  const values = [125, 500, 125, 250, 750];
  for (const [i, ms] of values.entries()) await send(i, ms, ["ok", "unknown", "cancelled", "internal_error", "aborted"][i]);
  await send(values.length, 950);
  await send(1, 10, "ok", other);
  await send(1, 20, "ok", shop, "POST");
  await send(1, 30, "ok", shop, "GET", "task");
  const headers = { authorization: `Bearer ${await createToken(server, session, ["event:read"])}` };
  const url = `${server.url}/api/0/organizations/acme/transaction-groups/`;
  const range = `start=${iso(0)}&end=${iso(values.length)}`;
  const query = `${range}&query=CHECK&project=${new URL(shop.dsn).pathname.slice(1)}&sort=-count`;
  const response = await fetch(`${url}?${query}&per_page=1`, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("link")).toContain('rel="next"; results="true"; cursor="1"');
  const [group] = await response.json();
  expect(group).toMatchObject({ project: Number(new URL(shop.dsn).pathname.slice(1)), transaction: "Checkout", op: "http.server", method: "GET", count: values.length,
    avgDuration: values.reduce((a, b) => a + b) / values.length, errorCount: 2, errorRate: 40, sampled: true, throughput: 75 });
  const sorted = values.toSorted((a, b) => a - b);
  for (const p of [50, 75, 95, 99]) {
    const position = (sorted.length - 1) * p / 100;
    const lower = sorted[Math.floor(position)]!;
    expect(group[`p${p}`]).toBeCloseTo(lower + (sorted[Math.ceil(position)]! - lower) * (position % 1), 8);
  }
  expect(await (await fetch(`${url}${group.id}/?${range}`, { headers })).json()).toEqual(group);
  expect(await (await fetch(`${url}?${query}&cursor=1`, { headers })).json()).toHaveLength(2);
  expect(await (await fetch(`${url}?${query}&project=${new URL(other.dsn).pathname.slice(1)}`, { headers })).json()).toHaveLength(4);
  for (const invalid of ["sort=bogus", "start=now-2x", "start=now&end=now-1h", "per_page=101", "cursor=-1"]) {
    expect((await fetch(`${url}?${invalid}`, { headers })).status).toBe(400);
  }
  const ascending = await (await fetch(`${url}?start=now-1h&end=now&sort=avg_duration&project=${new URL(shop.dsn).pathname.slice(1)}`, { headers })).json();
  expect(ascending.map((g: { count: number }) => g.count)).toEqual([1, 1, 7]);
  expect(ascending[0]).toMatchObject({ method: "POST", sampled: false, throughput: null, p99: 20 });
  // A closed receipt day can contain starts on both sides of a filter.
  // Move four samples there; the last observation stays on the open day.
  await database.sql(`do $$ declare d date := current_date-1; begin
    execute format('create table if not exists transactions_%s partition of transactions for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end $$;
    update transactions set day=current_date-1 where started_at >= '${iso(0)}' and started_at < '${iso(4)}';
    select pack_transaction_day(current_date-1)`);
  expect(await database.sql(`select sum(octet_length(samples)/25) from transaction_days where project_id=${group.project}`)).toBe("6");
  expect(await (await fetch(`${url}${group.id}/?${range}`, { headers })).json()).toEqual(group);
  expect(await (await fetch(`${url}${group.id}/?start=${iso(1)}&end=${iso(4)}`, { headers })).json()).toMatchObject({ count: 3, p50: 250, sampled: false, errorCount: 1 });
  expect(await (await fetch(`${url}${group.id}/?${range}&status=cancelled`, { headers })).json()).toMatchObject({ count: 1, p50: 125, errorCount: 0 });
  await page.goto(`${server.url}/organizations/acme/performance?${range}&project=${shop.slug}`);
  await expect(page.getByText(/SDK sampling/)).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(3);
  await page.setViewportSize({ width: 360, height: 760 });
  await page.emulateMedia({ colorScheme: "dark" });
  const titles = page.getByRole("link", { name: "Checkout", exact: true });
  await expect(titles).toHaveCount(3);
  const left = await titles.evaluateAll(links => links.map(link => link.getBoundingClientRect().left));
  expect(new Set(left).size).toBe(1);
  const http = page.getByRole("row").filter({ hasText: "http.server" });
  await expect(http.filter({ hasText: "POST" })).toHaveCount(1);
  await http.filter({ hasText: "GET" }).getByRole("link", { name: "Checkout" }).click();
  await page.reload();
  await expect(page.locator("tbody tr")).toHaveCount(values.length);
});

test("published and upgraded receivers recognize each other's transaction retries", async ({ database }) => {
  // The last version before transaction groups. Transaction-only ingestion.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:b1e1584eac05c353dacdf01ffec24dae013dfe2b" });
  const session = await setUp(old);
  const project = await createProject(old, session);
  const before = transaction("Checkout", 0.125);
  const legacy = transaction("Checkout", 0.25);
  const fresh = transaction("Checkout", 0.375);
  const send = async (receiver: Server, body: string) => expect((await post(dsnFor(project, receiver), body)).status).toBe(200);
  await send(old, before);
  const current = await Server.start(database);
  await send(old, legacy);
  await send(current, fresh);
  await send(current, before);
  await send(current, legacy);
  await send(old, fresh);
  for (const receiver of [old, current]) {
    const list = await fetch(`${receiver.url}/internal/performance?project=${project.slug}`, { headers: session });
    expect(await list.json()).toHaveLength(3);
  }
  const groups = await fetch(`${current.url}/internal/performance?view=groups`, { headers: session });
  expect(await groups.json()).toMatchObject([{ transaction: "Checkout", count: 3, p50: 250, avgDuration: 250, sampled: false }]);
});

test("maintenance keeps aggregates after a published receiver drops detail", async ({ database }) => {
  // The last version before duration trends and query packs.
  const server = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:d5a3ed0f6540e91db54731075233a248325e930f" });
  const session = await setUp(server);
  const project = await createProject(server, session);
  expect((await post(dsnFor(project, server), transaction("Before cleanup"))).status).toBe(200);
  await server.kill();
  await database.sql(`do $$ declare d date := current_date-31; begin
    execute format('create table transactions_%s partition of transactions for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    update transactions set day=d;
    update transaction_receipts set day=d;
    perform pack_transaction_day(d);
    execute format('drop table transactions_%s',to_char(d,'YYYYMMDD'));
    end $$`);
  expect(await database.sql("select count(*) from transaction_days")).toBe("1");
  await Server.start(database);
  await expect.poll(() => database.sql("select count(*) from transaction_days")).toBe("1");
  await expect.poll(() => database.sql("select count(*) from transaction_receipts")).toBe("0");
});

test("a batch of roots resolves repeated keys and retains sampling per root", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const ids = [newId(), newId(), newId()];
  // The span writer can submit several admitted roots from a single batch.
  await database.sql(`select store_transaction_roots(1,array[${ids.map((id, i) =>
    `row('${id}',gen_random_uuid(),int8send(${i}),null,now()-interval '1 second',${100+i},'Checkout','http.server','${i === 2 ? "POST" : "GET"}','ok','prod','',${i === 1})::transaction_root`).join(",")}])`);
  const list = async () => (await fetch(`${server.url}/internal/performance?view=groups&sort=-count`, { headers: session })).json();
  const expected = [{ method: "GET", count: 2, sampled: true, avgDuration: 100.5 }, { method: "POST", count: 1, sampled: false, avgDuration: 102 }];
  expect(await list()).toMatchObject(expected);
  for (const id of ids) {
    const retry = transaction("Checkout").replaceAll(/"event_id":"[a-f0-9]+"/g, `"event_id":"${id}"`);
    expect((await post(dsnFor(project, server), retry)).status).toBe(200);
  }
  expect(await list()).toMatchObject(expected);
});

test("published span batches and upgraded receivers share receipts", async ({ database }) => {
  // First published combined writer. CI skipped 1435c63; only an alerts test changed.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:25c406d80ed196572d5b5a86b7e14fd4e1f6db2e" });
  const session = await setUp(old);
  const project = await createProject(old, session);
  const send = async (receiver: Server, body: string) => expect((await post(dsnFor(project, receiver), body)).status).toBe(200);
  const before = transaction("Checkout");
  await send(old, before);
  const current = await Server.start(database);
  // Prove at least one statement projected multiple independent roots.
  await database.sql(`create table batches(n int);
    create function record_batch() returns trigger language plpgsql as $$ begin
      insert into batches select count(*) from inserted; return null; end $$;
    create trigger record_batch after insert on transactions referencing new table as inserted
      for each statement execute function record_batch()`);
  const legacy = Array.from({ length: 48 }, () => transaction("Checkout"));
  await Promise.all(legacy.map(body => send(old, body)));
  expect(Number(await database.sql("select max(n) from batches"))).toBeGreaterThan(1);
  expect(await database.sql("select count(*) from transactions where group_id is not null")).toBe("48");
  const fresh = transaction("Checkout");
  await send(current, fresh);
  await Promise.all([before, ...legacy].map(body => send(current, body)));
  await Promise.all([fresh, ...legacy].map(body => send(old, body)));
  await expect.poll(() => database.sql("select count(*) from transaction_receipts")).toBe("50");
  expect(await database.sql(`select count(*),count(distinct t.event_id),count(distinct r.group_id)
    from transactions t join transaction_receipts r using(project_id,event_id,day)
    where t.group_id is null or t.group_id=r.group_id`)).toBe("50|50|1");
  expect(await database.sql("select count(*) from spans")).toBe("50");
  await expect.poll(() => database.sql("select count(*) from trace_links where not is_error")).toBe("50");
  const original = JSON.parse(before.split("\n")[2]!);
  const detail = await fetch(`${current.url}/internal/performance/${project.slug}/${original.event_id}`, {headers: session});
  expect(await detail.json()).toMatchObject({trace: original.contexts.trace.trace_id, root: {description: "Checkout"}});
  const groups = await fetch(`${current.url}/internal/performance?view=groups`, { headers: session });
  expect(await groups.json()).toMatchObject([{ transaction: "Checkout", count: 50, avgDuration: 250 }]);
});

test("independent roots keep their envelope sampling flags", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);
  await Promise.all(Array.from({ length: 48 }, async (_, i) => {
    const body = transaction(i % 2 ? "Partial" : "Full");
    const payload = i % 2 ? body.replace("{", '{"trace":{"sample_rate":"0.2"},') : body;
    expect((await post(dsn, payload)).status).toBe(200);
  }));
  expect(await database.sql(`select name,sampled,count(*) from transactions group by name,sampled order by name`))
    .toBe("Full|f|24\nPartial|t|24");
});

test("recover interrupted daily packing and retain totals beyond detail", async ({ database, server }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const data = JSON.parse(transaction("Checkout").split("\n")[2]!);
  // Route the original inserts to old partitions, including all insert triggers.
  await database.sql(`do $$ declare d date := current_date-31; begin
    execute format('create table transactions_%s partition of transactions for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    execute format('create table spans_%s partition of spans for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end $$;
    alter table transactions alter day set default current_date-31;
    alter table spans alter day set default current_date-31`);
  data.start_timestamp -= 31 * 86400;
  data.timestamp -= 31 * 86400;
  const root = data.contexts.trace;
  data.spans = [{ trace_id: root.trace_id, parent_span_id: root.span_id, span_id: newId().slice(0, 16),
    op: "db.sql", description: "SELECT * FROM orders WHERE id=42", start_timestamp: data.start_timestamp, timestamp: data.timestamp }];
  expect((await post(dsnFor(project, server), `{}\n{"type":"transaction"}\n${JSON.stringify(data)}\n`)).ok).toBe(true);
  await server.kill();
  expect(await database.sql("select count(*),min(current_date-day) from query_roots")).toBe("1|31");
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_pack' and wait_event='PgSleep'";
  const holder = database.sql("begin; set application_name='hold_pack'; lock query_days in share mode; select pg_sleep(60); rollback").catch(() => undefined);
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    await server.restart();
    await expect.poll(() => database.sql(`select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%pack_query_day%'`)).toBe("1");
    await server.kill();
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await holder;
  }
  await server.restart();
  await expect.poll(() => database.sql("select count(*) from spans")).toBe("0");
  const group = await database.sql("select id from transaction_groups");
  const read = async (view: string) => (await fetch(`${server.url}/internal/performance?group=${group}&start=now-90d&view=${view}`, { headers: session })).json();
  expect(await read("trend")).toMatchObject([{ count: 1, avgDuration: 250 }]);
  const rows = await read("spans");
  expect(rows).toMatchObject([{ totalTime: 250, count: 1 }]);
  expect(rows[0]).not.toHaveProperty("example");
});

test("rank queries received before and during a rolling upgrade", async ({ database }) => {
  // The last version before duration trends and query packs.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:d5a3ed0f6540e91db54731075233a248325e930f" });
  const session = await setUp(old);
  const project = await createProject(old, session);
  async function send(receiver: Server, table: string, count: number, seconds: number) {
    const data = JSON.parse(transaction("Checkout", 2).split("\n")[2]!);
    data.spans = Array.from({ length: count }, () => ({ trace_id: data.contexts.trace.trace_id, parent_span_id: data.contexts.trace.span_id,
      span_id: newId().slice(0, 16), op: "db.sql", description: `SELECT * FROM ${table} WHERE id=123`,
      start_timestamp: data.start_timestamp, timestamp: data.start_timestamp + seconds }));
    expect((await post(dsnFor(project, receiver), `{}\n{"type":"transaction"}\n${JSON.stringify(data)}\n`)).ok).toBe(true);
  }
  await send(old, "items", 3, 0.125);
  const current = await Server.start(database);
  await send(old, "payments", 1, 0.75);
  await send(current, "orders", 2, 0.5);
  const group = await database.sql("select id from transaction_groups");
  const rank = async (order: string) => (await fetch(`${current.url}/internal/performance?view=spans&group=${group}&order=${order}`, { headers: session })).json();
  await expect.poll(() => rank("total")).toMatchObject([{ totalTime: 1000 }, { totalTime: 750 }, { totalTime: 375 }]);
  expect(await rank("average")).toMatchObject([{ avgDuration: 750 }, { avgDuration: 500 }, { avgDuration: 125 }]);
  expect(await rank("count")).toMatchObject([{ count: 3 }, { count: 2 }, { count: 1 }]);
});

test("one insert across transaction partitions packs only the inserted rows and late arrivals stay visible", async ({ database, server }) => {
  const headers = await setUp(server);
  const project = await createProject(server, headers);
  expect((await post(dsnFor(project, server), transaction("Checkout"))).status).toBe(200);
  const groups = async () => (await fetch(`${server.url}/internal/performance?view=groups&environment=prod`, { headers })).json();
  const copy = `insert into transactions(day,project_id,event_id,trace_id,span_id,started_at,duration,name,op,method,status,environment,release,group_id)
    select current_date-age,project_id,case when n=0 then event_id else gen_random_uuid() end,gen_random_uuid(),span_id,started_at,duration,name,op,method,status,environment,release,group_id
    from (select * from transactions where day=current_date limit 1) t cross join (values(0,0),(0,1),(0,2),(1,3),(1,4)) v(age,n)
    on conflict do nothing`;
  await database.sql(`do $$ declare d date := current_date-1; begin
    execute format('create table if not exists transactions_%s partition of transactions for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end $$; ${copy}`);
  expect(await groups()).toMatchObject([{ transaction: "Checkout", count: 5 }]);
  const chunks = () => database.sql("select current_date-day,length(samples)/25 from transaction_chunks order by 1,2");
  expect(await chunks()).toBe("0|1\n0|2\n1|2");
  await database.sql("select pack_transaction_day(current_date-1)");
  expect(await chunks()).toBe("0|1\n0|2");
  expect(await groups()).toMatchObject([{ count: 5 }]);
  await database.sql(copy);
  expect(await groups()).toMatchObject([{ count: 9 }]);
  await database.sql("select pack_transaction_day(current_date-1)");
  expect(await groups()).toMatchObject([{ count: 9 }]);
});

test("receivers on both sides of the chunk upgrade see all open-day transactions", async ({ database }) => {
  // Published before chunks, with group IDs and the same root writer.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:0b7b2dca8d193d405dbdbaa75a900c5d7522b1c7" });
  const headers = await setUp(old);
  const project = await createProject(old, headers);
  const send = async (receiver: Server) => expect((await post(dsnFor(project, receiver), transaction("Checkout"))).status).toBe(200);
  await send(old);
  const current = await Server.start(database);
  await send(old);
  await send(current);
  expect(await database.sql("select sum(length(samples)/25) from transaction_chunks")).toBe("2");
  for (const receiver of [old, current]) {
    const groups = await fetch(`${receiver.url}/internal/performance?view=groups`, { headers });
    expect(await groups.json()).toMatchObject([{ transaction: "Checkout", count: 3 }]);
  }
});
