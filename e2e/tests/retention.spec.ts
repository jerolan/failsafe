import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { newId, post, problem } from "../corpus.ts";
import { createProject, createToken, type Database, docker, dsnFor, expect, listIssues, logIn, type Project, Server, setUp, test, until } from "../harness.ts";
import { retention } from "../reference/cases.ts";
import { buildMinifiedApp, openMinifiedApp, runCli } from "../sdks.ts";

const envelope = (message: string, id = newId(), tags = {}) => `{"event_id":"${id}"}\n{"type":"event"}\n${JSON.stringify({ event_id: id, message, tags })}\n`;
const env = { RETENTION_DAYS: "30" };

/** Moves all stored data to the past, as if the server got it that many days ago. */
const age = (database: Database, days: number, where = "true") =>
  database.sql(`
    do $$ declare d date; begin
      for d in select distinct day - ${days} from events loop
        execute format('create table if not exists events_%s partition of events for values from (%L) to (%L)', to_char(d, 'YYYYMMDD'), d, d + 1);
      end loop;
    end $$;
    update events set day = day - ${days}, received_at = received_at - interval '${days} days' where ${where};
    update issues set first_seen = first_seen - interval '${days} days', last_seen = last_seen - interval '${days} days' where ${where};
    update issue_tags set day = day - ${days};
    update source_files set used_on = used_on - ${days};
    update releases set used_on = used_on - ${days}, created_at = created_at - interval '${days} days';
    do $$ declare p text; used boolean; begin
      for p in select relname from pg_class where relname ~ '^events_\\d{8}$' and relname < 'events_' || to_char(now() at time zone 'utc', 'YYYYMMDD') loop
        execute format('select exists (select from %I)', p) into used;
        if not used then execute format('drop table %I', p); end if;
      end loop;
    end $$`);

const partitions = async (database: Database) =>
  (await database.sql("select (to_date(right(c.relname, 8), 'YYYYMMDD') - (now() at time zone 'utc')::date) from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'events'::regclass order by 1")).split("\n").map(Number);
const nextDays = [0, 1, 2, 3, 4, 5, 6, 7];
/** The server answers before it makes the partitions of the next days. */
const allDays = (database: Database) => until("the partitions of the next days exist", async () => (await partitions(database)).join().endsWith(nextDays.join()));
const messages = async (database: Database) => (await database.sql("select i.title from events e join issues i on i.id = e.issue_id order by 1")).split("\n").filter(Boolean);

test("expired events go, and current events stay", { tag: "@check-8" }, async ({ database, context, page }) => {
  let server = await Server.start(database, { env });
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const send = async (...names: string[]) => {
    for (const name of names) expect((await post(dsnFor(project, server), envelope(name, newId(), { step: name.split(" ")[0] }))).status).toBe(200);
  };
  // The ages add up: 31, 30, and 0 days.
  await send("Forgotten");
  await send("Repeated old");
  await age(database, 1);
  await send("Limit");
  await allDays(database);
  await age(database, 30);
  await send("Repeated old", "Current");
  expect(await partitions(database)).toEqual([-31, -30, ...nextDays]);

  await docker("restart", server.container);
  await server.ready();
  await until("the old issue goes", async () => (await listIssues(server, { cookie }, "status=all")).length === 3);
  expect(await partitions(database)).toEqual([-30, ...nextDays]);
  expect(await messages(database)).toEqual(["Current", "Limit", "Repeated old"]);

  // The browser needs a new login only because Docker chose a new port.
  const [name, value] = cookie.split("=") as [string, string];
  await context.addCookies([{ name, value, url: server.url }]);
  await page.goto(`${server.url}/issues`);
  await expect(page.getByRole("table").locator(".title")).toHaveText(["Current", "Repeated old", "Limit"]);
  const repeated = (await listIssues(server, { cookie })).find(({ title }) => title === "Repeated old")!;
  const counts = await (await fetch(`${server.url}/internal/issues/${repeated.id}/tags`, { headers: { cookie } })).json();
  expect(repeated.event_count).toBe(2);
  await expect(page.getByRole("img", { name: /1 event in 24 hours/ })).toHaveCount(2);
  const usage = await fetch(`${server.url}/internal/usage?statsPeriod=14d`, { headers: { cookie } });
  expect(await usage.json()).toMatchObject([{ accepted: 2 }]);
  expect(counts).toMatchObject({ events: 1, tags: [{ key: "step", topValues: [{ value: "Repeated", count: 1 }] }] });
  await page.goto(`${server.url}/issues/${repeated.id}/events/${newId()}`);
  await expect(page.getByRole("heading", { name: "Event not found" })).toBeVisible();
  await page.getByRole("link", { name: "Open the latest event" }).click();
  await expect(page.getByRole("navigation", { name: "Events" })).toBeVisible();

  // Search finds a tag only while it has an event.
  const found = async (query: string) => (await listIssues(server, { cookie }, `status=all&query=${encodeURIComponent(query)}`)).map(({ title }) => title);
  expect(await found("step:Limit")).toEqual(["Limit"]);
  expect(await found("step:Forgotten")).toEqual([]);
  expect(await database.sql("select count(*) from issue_tags where day < (now() at time zone 'utc')::date - 30")).toBe("0");
  await docker("rm", "-f", server.container);
});

test("the default is 90 days", async ({ server, database }) => {
  const project = await createProject(server, await setUp(server));
  await post(dsnFor(project, server), envelope("Too old"));
  await allDays(database);
  await age(database, 1);
  await post(dsnFor(project, server), envelope("Old"));
  await age(database, 90);
  await server.kill();
  await server.restart();
  await until("the partition goes", async () => !(await partitions(database)).includes(-91));
  expect(await partitions(database)).toEqual([-90, ...nextDays]);
  expect(await messages(database)).toEqual(["Old"]);
});

test("an issue goes with its last event", async ({ server, database }) => {
  const session = await setUp(server);
  const projects = new Map<number, Project>();
  const observed = await retention({
    create: async (days) => {
      projects.set(days, await createProject(server, session, "", `Shop ${days}`));
      return dsnFor(projects.get(days)!, server);
    },
    age: async () => {
      for (const [days, { dsn }] of projects) if (days) await age(database, days, `project_id = ${new URL(dsn).pathname.slice(1)}`);
    },
    clean: async () => {
      await server.kill();
      await server.restart();
      await until("the cleanup ends", async () => (await listIssues(server, session, "status=all")).length === 2);
    },
    read: async (days) => {
      const id = new URL(projects.get(days)!.dsn).pathname.slice(1);
      const [issues, events] = (await database.sql(`select (select count(*) from issues where project_id = ${id}), (select count(*) from events where project_id = ${id})`)).split("|").map(Number);
      return { issues: issues!, events: events! };
    },
  });
  const expected = JSON.parse(await readFile(new URL("../reference/retention.json", import.meta.url), "utf8"));
  // GlitchTip keeps an issue for 7 more days. Sentry does not.
  for (const days of ["92 days", "96 days"]) expected[days].issues = 0;
  expect(observed).toEqual(expected);
});

/** Stores issues that expired, and more days without events, so that a cleanup needs time. */
async function expired(database: Database, server: Server, project: Project, names: string[]) {
  for (const name of names) expect((await post(dsnFor(project, server), envelope(name))).status).toBe(200);
  await allDays(database);
  await age(database, 60);
  await database.sql(`do $$ declare d date; begin
    for d in select generate_series(current_date - 160, current_date - 100, interval '1 day')::date loop
      execute format('create table events_%s partition of events for values from (%L) to (%L)', to_char(d, 'YYYYMMDD'), d, d + 1);
    end loop; end $$`);
}

test("replicas delete once, during ingestion and after a kill, and lose no event", async ({ database }) => {
  test.slow();
  const first = await Server.start(database, { env: { RETENTION_DAYS: "365" } });
  const session = await setUp(first);
  const project = await createProject(first, session);
  const names = Array.from({ length: 40 }, (_, i) => problem(i));
  await expired(database, first, project, names);
  expect((await partitions(database)).length).toBe(62 + nextDays.length);

  // The first server gets events of the issues that expire at this moment.
  let sending = true;
  const accepted: string[] = [];
  const senders = Array.from({ length: 8 }, async (_, sender) => {
    for (let i = sender; sending; i++) {
      const id = newId();
      expect((await post(dsnFor(project, first), envelope(names[i % names.length]!, id))).status).toBe(200);
      accepted.push(id);
    }
  });
  const cleaners = await Promise.all([1, 2, 3].map(() => Server.launch(database, { env })));
  await until("the cleanup is in progress", async () => (await partitions(database)).length < 62);
  await Promise.all(cleaners.map(({ container }) => docker("kill", container)));
  const left = (await partitions(database)).length;
  expect(left, "the servers were killed before the end").toBeGreaterThan(nextDays.length);
  await Promise.all(cleaners.map((server) => server.restart()));
  await until("the cleanup ends", async () => (await partitions(database)).length === nextDays.length);
  await sleep(2000);
  sending = false;
  await Promise.all(senders);

  const stored = (await database.sql("select encode(uuid_send(event_id), 'hex') from events")).split("\n");
  expect(accepted.filter((id) => !stored.includes(id))).toEqual([]);
  expect(stored).toHaveLength(accepted.length);
  expect(await database.sql("select count(*) from events e where not exists (select from issues i where i.id = e.issue_id)")).toBe("0");
  const deleted = (await Promise.all(cleaners.map((server) => server.logs()))).join("").match(/partition=events_\d+/g)!;
  // A kill can come after the change and before its line in the log.
  expect(new Set(deleted).size).toBe(deleted.length);
  expect(deleted.length).toBeGreaterThanOrEqual(61);
  expect((await Promise.all([first, ...cleaners].map((server) => server.logs()))).join("")).not.toContain("ERROR");
  await docker("rm", "-f", ...[first, ...cleaners].map(({ container }) => container));
});

test("an issue that gets an event during its removal stays", async ({ server, database }) => {
  const project = await createProject(server, await setUp(server));
  await post(dsnFor(project, server), envelope("Payment failed"));
  await age(database, 200);
  await database.sql(`drop table events_${await database.sql("select to_char((now() at time zone 'utc')::date - 200, 'YYYYMMDD')")}`);
  await post(dsnFor(project, server), envelope("Other problem"));
  // The server finds the old issue, and then waits to store the event: another
  // transaction has an event with the same ID and does not end yet.
  const id = newId();
  const pause = database.sql(`begin; insert into events (day, project_id, event_id, issue_id, received_at, data) select day, project_id, '${id}', issue_id, received_at, data from events; select pg_sleep(6); rollback`);
  await sleep(500);
  const sent = post(dsnFor(project, server), envelope("Payment failed", id));
  await sleep(500);
  const cleaner = await Server.start(database);
  await pause;
  expect((await sent).status).toBe(200);
  await sleep(2000);
  expect((await messages(database)).sort()).toEqual(["Other problem", "Payment failed"]);
  await docker("rm", "-f", cleaner.container);
});

test("a long backup does not stop ingestion, a start, or the cleanup after it", async ({ database }) => {
  test.slow();
  const server = await Server.start(database, { env });
  const project = await createProject(server, await setUp(server));
  await expired(database, server, project, ["Payment failed"]);
  const tomorrow = await database.sql("select to_char((now() at time zone 'utc')::date + 7, 'YYYYMMDD')");
  await database.sql(`drop table events_${tomorrow}`);
  // pg_dump holds this lock on all tables until it ends. This one ends when the test cancels it.
  const backup = database.sql("begin; lock table events, issues, projects in access share mode; select pg_sleep(120); commit").catch(String);
  await until("the backup holds its lock", async () => (await database.sql("select count(*) from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'")) === "1");
  expect((await partitions(database)).length).toBe(62 + nextDays.length - 1);
  await docker("restart", server.container);
  await server.ready();
  const end = Date.now() + 8000;
  let slowest = 0;
  while (Date.now() < end) {
    const start = Date.now();
    expect((await post(dsnFor(project, server), envelope("Payment failed"))).status).toBe(200);
    slowest = Math.max(slowest, Date.now() - start);
  }
  expect(slowest).toBeLessThan(2000);
  expect((await partitions(database)).length).toBe(62 + nextDays.length - 1);
  expect(await database.sql("select count(pg_cancel_backend(pid)) from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'")).toBe("1");
  expect(await backup).toContain("canceling statement due to user request");
  await until("the cleanup ends", async () => (await partitions(database)).join() === nextDays.join());
  await docker("rm", "-f", server.container);
});

test("source maps stay while events use them", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const token = await createToken(server, session, ["project:releases"]);
  const folder = await buildMinifiedApp();
  const upload = await runCli("3", { url: server.url, token, org: "acme", project: "shop" }, "sourcemaps", "upload", "--release", "web@1", folder);
  expect(upload.code, upload.output).toBe(0);
  const names = () => database.sql("select count(*) filter (where is_map), count(*) filter (where not is_map) from project_sources");
  const before = await names();
  expect(before).toBe("1|1");
  const cleaned = async () => {
    await database.sql("insert into upload_chunks (organization_id, checksum, data, created_at) select id, '', '', now() - interval '1 day' from organizations");
    await server.kill();
    await server.restart();
    await until("the cleanup ends", async () => (await database.sql("select count(*) from upload_chunks where checksum = ''")) === "0");
  };
  await age(database, 91);
  expect(await openMinifiedApp(folder, dsnFor(project, server), "web@1")).toBe(200);
  await cleaned();
  expect(await names()).toBe(before);
  await age(database, 91);
  await cleaned();
  expect(await names()).toBe("0|0");
});

test("releases go when no event, build, or issue uses them", async ({ server, database }) => {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const token = await createToken(server, session, ["project:releases"]);
  const build = (version: string) =>
    fetch(`${server.url}/api/0/organizations/acme/releases/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ version, projects: [project.slug] }),
    });
  const send = async (message: string, release: string) => {
    const id = newId();
    const event = JSON.stringify({ event_id: id, message, release });
    expect((await post(dsnFor(project, server), `{}\n{"type":"event"}\n${event}\n`)).status).toBe(200);
  };
  for (const version of ["unused", "used", "built again"]) expect((await build(version)).status).toBe(201);
  const change = (suffix: string, method: string, body: unknown) =>
    fetch(`${server.url}/api/0/organizations/acme/releases/unused/${suffix}`, {
      method, headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
  expect((await change("", "PUT", { commits: [{ id: "abc" }], status: "archived" })).status).toBe(200);
  expect((await change("deploys/", "POST", { environment: "test" })).status).toBe(201);
  await send("Payment failed", "first");
  await send("Payment failed", "second");
  await age(database, 60);
  await send("Payment failed", "used");
  await age(database, 31);
  expect((await build("built again")).status).toBe(201);
  await build("new");
  await server.kill();
  await server.restart();
  const versions = async () => (await database.sql("select version from releases order by 1")).split("\n");
  // The issue still has events, and "first" was its first release.
  await until("the cleanup ends", async () => (await versions()).length === 4);
  expect(await versions()).toEqual(["built again", "first", "new", "used"]);
  for (const table of ["deploys", "release_commits", "release_heads"]) {
    expect(await database.sql(`select count(*) from ${table}`)).toBe("0");
  }
});

test("usage and trends include the first UTC bucket and exclude the preceding one", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  for (let i = 0; i < 5; i++) await post(dsn, envelope("Payment delayed"));
  // Place existing deliveries on both sides of each period boundary.
  await database.sql(`do $$ declare d date; begin
    for d in select current_date - n from generate_series(1,14) n loop
      execute format('create table if not exists events_%s partition of events for values from (%L) to (%L)', to_char(d, 'YYYYMMDD'), d, d + 1);
    end loop;
  end $$;
  with times as (select event_id, (array[now(), date_trunc('hour',now()) - interval '23 hours',
    date_trunc('hour',now()) - interval '23 hours 1 microsecond', current_date - interval '13 days',
    current_date - interval '13 days 1 microsecond'])[(row_number() over(order by event_id))::int] as t from events)
  update events e set day=t::date,received_at=t from times where times.event_id=e.event_id`);
  const get = async (path: string) => (await fetch(`${server.url}/internal/${path}`, { headers: { cookie: session.cookie } })).json();
  for (const [period, count] of [["24h", 2], ["14d", 4]] as const) {
    const [project] = await get(`usage?statsPeriod=${period}`);
    expect(project.accepted).toBe(count);
    const { issues } = await get(`issues?statsPeriod=${period}`);
    const points = issues[0].stats[period] as [number, number][];
    expect(points[0]![1]).toBe(1);
    expect(points.reduce((total, [, value]) => total + value, 0)).toBe(count);
  }
});

test("trends do not read the days before their period", async ({ server, database }) => {
  const session = await setUp(server);
  await post(dsnFor(await createProject(server, session), server), envelope("Payment delayed"));
  const [issue] = await listIssues(server, session);
  const day = (await database.sql(`do $$ declare d date = (now() at time zone 'utc')::date - 20; begin
    execute format('create table events_%s partition of events for values from (%L) to (%L)', to_char(d, 'YYYYMMDD'), d, d + 1);
  end $$; select to_char((now() at time zone 'utc')::date - 20, 'YYYYMMDD')`)).split("\n").at(-1)!;
  const held = "from pg_stat_activity where datname=current_database() and application_name='hold_day' and wait_event='PgSleep'";
  const lock = database.sql(`begin; set application_name='hold_day'; lock table events_${day}; select pg_sleep(60); rollback`).catch(() => undefined);
  await until("the old day is locked", async () => await database.sql(`select count(*) ${held}`) === "1");
  for (const period of ["24h", "14d"]) {
    const response = await fetch(`${server.url}/internal/issues?statsPeriod=${period}`, { headers: { cookie: session.cookie }, signal: AbortSignal.timeout(10_000) });
    const { issues } = await response.json();
    expect(issues[0].id).toBe(issue!.id);
    expect(issues[0].stats[period].at(-1)[1]).toBe(1);
  }
  expect(await database.sql(`select count(*) ${held}`)).toBe("1");
  await database.sql(`select pg_terminate_backend(pid) ${held}`);
  await lock;
});

test("future monitor partitions survive a reader holding the parent lock", async ({ database, server }) => {
  const day = await database.sql("select to_char((now() at time zone 'utc')::date + 7,'YYYYMMDD')");
  const exists = () => database.sql(`select to_regclass('monitor_checks_${day}') is not null`);
  await until("the last future partition exists", async () => await exists() === "t");
  await server.kill();
  await database.sql(`drop table monitor_checks_${day}`);
  // Release the reader only after the first maintenance lock request has timed out.
  const lock = database.sql(`begin; set local statement_timeout='15s'; lock table only monitor_checks in access share mode;
    do $$ begin
      while not exists (select from pg_locks where relation='monitor_checks'::regclass and mode='AccessExclusiveLock' and not granted) loop
        perform pg_sleep(0.02);
      end loop;
      perform pg_sleep(1);
    end $$; commit`).catch(String);
  await until("reader has the monitor lock", async () => await database.sql(`select exists(select from pg_locks
    where relation='monitor_checks'::regclass and mode='AccessShareLock' and granted)`) === "t");
  await server.restart();
  expect(await lock).toBe("");
  expect(await server.logs()).not.toContain('ERROR scheduled work failed work="create event partitions"');
  await until("maintenance creates the missing day without another restart", async () => await exists() === "t", 10000);
});
