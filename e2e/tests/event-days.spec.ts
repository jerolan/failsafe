import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { queuedWrites } from "../queued-writes.ts";
import { envelope, newId, post } from "../corpus.ts";
import { createProject, type Database, dsnFor, expect, Server, setUp, test } from "../harness.ts";

const published = "ghcr.io/jerolan/failsafe:a3f68f3f0bd45189a9f45c294e9e9c1440ae56fd";
const day = "(now() at time zone 'UTC')::date - 8";
const summary = `from event_days where day=${day}`;
const schedule = { timeout: 25_000, intervals: [100, 250, 500] };

async function seed(database: Database, server: Server) {
  const project = await createProject(server, await setUp(server));
  const dsn = dsnFor(project, server);
  const body = envelope(newId());
  expect((await post(dsn, body)).status).toBe(200);
  const partition = await database.sql(`select 'events_' || to_char(${day},'YYYYMMDD')`);
  const create = `do $$ declare d date := ${day}; begin
    execute format('create table ${partition} partition of events for values from (%L) to (%L)',d,d+1);
    end $$`;
  const close = `begin; ${create}; update events set day=${day}; commit`;
  return { project, dsn, body, partition, create, close };
}

async function built(database: Database, partition: string) {
  await expect.poll(() => database.sql(`select count(*) ${summary} and partition_id='${partition}'::regclass
    and length(bits)>0 and length(digest)>0`), schedule).toBe("1");
}

async function countedOnce(database: Database) {
  expect(await database.sql(`select count(*),count(*) filter(where day=${day}) from events`)).toBe("1|1");
  expect(await database.sql("select event_count from issues")).toBe("1");
}

// A separate psql session holds the barrier until the observer releases it.
async function hold(database: Database, sql: string, observe: () => Promise<void>) {
  const holder = database.sql(`begin; set application_name='day_barrier'; ${sql}; select pg_sleep(50); rollback`).catch(() => undefined);
  const activity = "from pg_stat_activity where datname=current_database() and application_name='day_barrier'";
  try {
    await expect.poll(() => database.sql(`select count(*) ${activity} and wait_event='PgSleep'`)).toBe("1");
    await observe();
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${activity}`);
    await holder;
  }
}

test("a retry on a summarized day counts once and a late insert invalidates the summary", async ({ database, server }) => {
  const { dsn, body, partition, close } = await seed(database, server);
  await database.sql(close);
  await built(database, partition);
  expect((await post(dsn, body)).status).toBe(200);
  await countedOnce(database);
  const late = envelope(newId());
  expect((await post(dsn, late)).status).toBe(200);
  expect(await database.sql(`begin; update events set day=${day} where day=current_date; select count(*) ${summary}; commit`)).toBe("0");
  expect((await post(dsn, late)).status).toBe(200);
  expect(await database.sql(`select count(*),count(distinct event_id) from events where day=${day}`)).toBe("2|2");
  expect(await database.sql("select event_count from issues")).toBe("2");
});

test("a complete summary starts only one partition scan and a stale negative cannot hide a retry", async ({ database, server }) => {
  const { dsn, body, partition, create } = await seed(database, server);
  await database.sql(create);
  await built(database, partition);
  // An empty fallback still initializes every partition. Inspect the nested
  // plan in this session only; index scan counters miss unused branches.
  const { stderr } = await promisify(execFile)("docker", ["exec", database.server, "psql", "-U", "postgres", "-d", database.name, "-XqAt", "-v", "ON_ERROR_STOP=1", "-c", `
    load 'auto_explain'; set auto_explain.log_level=notice;
    set auto_explain.log_nested_statements=on; set auto_explain.log_min_duration=0;
    select event_duplicates(array[1::bigint],array[gen_random_uuid()],array[day],array[day+1],array[day],array[digest]) ${summary}`]);
  expect(stderr.match(new RegExp(`Scan .*on ${partition} `, "g"))).toHaveLength(1);

  // Both writers prepare their negative answers before the move commits.
  const retry = () => post(dsn, body);
  const replies = await queuedWrites(database, retry, retry, `
    select pg_advisory_xact_lock(516,hashtext(project_id::text || event_id::text)) from events;
    update events set day=${day}`, true);
  expect(replies.map(r => r.status)).toEqual([200, 200]);
  await countedOnce(database);
});

test("a missing summary overrides a cached negative after a late delivery", async ({ database, server }) => {
  const { dsn, body, partition, create } = await seed(database, server);
  await database.sql(create);
  await built(database, partition);
  // The cached empty leaf excludes every ID. Hold off rebuilding while the
  // late delivery commits, invalidates the row and is retried.
  await hold(database, `lock ${partition} in row exclusive mode`, async () => {
    await database.sql(`update events set day=${day}`);
    expect(await database.sql(`select count(*) ${summary}`)).toBe("0");
    expect((await post(dsn, body)).status).toBe(200);
    await countedOnce(database);
  });
});

test("a damaged summary cannot hide a retained event after restart", async ({ database, server }) => {
  const { project, body, partition, close } = await seed(database, server);
  await database.sql(close);
  await built(database, partition);
  await server.kill();
  expect(await database.sql(`update event_days set bits=decode(repeat('00',length(bits)),'hex') where day=${day} returning 1`)).toBe("1");
  await server.restart();
  expect((await post(dsnFor(project, server), body)).status).toBe(200);
  await countedOnce(database);
});

test("a newly created gap partition is searched even with older summaries cached", async ({ database, server }) => {
  const { dsn, body, partition, create } = await seed(database, server);
  await database.sql(`begin; ${create}; do $$ declare d date := ${day}+2; begin
    execute format('create table events_%s partition of events for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end $$; commit`);
  await built(database, partition);
  await database.sql(`do $$ declare d date := ${day}+1; begin
    execute format('create table events_%s partition of events for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end $$; update events set day=${day}+1`);
  expect((await post(dsn, body)).status).toBe(200);
  expect(await database.sql("select count(*) from events")).toBe("1");
});

test("a limited retry after a closed day does not spend capacity twice", async ({ database, server }) => {
  const { dsn, body, partition, close } = await seed(database, server);
  await database.sql(close);
  await built(database, partition);
  await database.sql(`update project_keys set rate_limit='{"window":86400,"count":1}'`);
  expect((await post(dsn, body)).status).toBe(200);
  expect((await post(dsn, envelope(newId()))).status).toBe(200);
  expect((await post(dsn, envelope(newId()))).status).toBe(429);
  expect(await database.sql("select window_used,window_refused from project_keys")).toBe("1|1");
});

test("a day dropped by an older replica leaves no summary", async ({ database, server }) => {
  const { partition, close } = await seed(database, server);
  await database.sql(close);
  await built(database, partition);
  await database.sql(`drop table ${partition}`);
  await expect.poll(() => database.sql(`select count(*) ${summary}`), schedule).toBe("0");
});

async function duringBuild(database: Database, partition: string, observe: () => Promise<void>) {
  await hold(database, "lock event_days in share mode", async () => {
    await expect.poll(() => database.sql(`select count(*) from pg_locks held join pg_locks waiting using(pid,database)
      where held.database=(select oid from pg_database where datname=current_database())
        and held.relation='${partition}'::regclass and held.granted and held.mode='ShareRowExclusiveLock'
        and waiting.relation='event_days'::regclass and not waiting.granted`), schedule).toBe("1");
    expect(await database.sql(`select count(*) ${summary}`)).toBe("0");
    await observe();
  });
}

test("a retry during publication finds the event before the summary commits", async ({ database, server }) => {
  const { dsn, body, partition, close } = await seed(database, server);
  await database.sql(close);
  await duringBuild(database, partition, async () => {
    expect((await post(dsn, body)).status).toBe(200);
    await countedOnce(database);
  });
  await built(database, partition);
});

test("killing the builder leaves no partial summary and restart rebuilds the day", async ({ database, server }) => {
  const { project, body, partition, close } = await seed(database, server);
  await database.sql(close);
  await duringBuild(database, partition, async () => {
    await server.kill();
  });
  await expect.poll(() => database.sql(`select count(*) from pg_locks where database=(select oid from pg_database where datname=current_database())
    and relation='${partition}'::regclass and mode='ShareRowExclusiveLock'`)).toBe("0");
  expect(await database.sql(`select count(*) ${summary}`)).toBe("0");
  await server.restart();
  await built(database, partition);
  expect((await post(dsnFor(project, server), body)).status).toBe(200);
  await countedOnce(database);
});

test("an open insert at day close is included after the writer commits", async ({ database, server }) => {
  const { dsn, body, partition, create } = await seed(database, server);
  // Make both leaves visible before the writer locks the parent.
  await database.sql(`begin; ${create}; do $$ declare d date := ${day}+1; begin
    execute format('create table events_%s partition of events for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end $$; commit`);
  // A literal lets PostgreSQL prune the witness before acquiring write locks.
  const today = await database.sql("select day from events");
  let writer: Promise<string> | undefined;
  await hold(database, "select pg_advisory_xact_lock(73101)", async () => {
    writer = database.sql(`begin; set application_name='closing_writer'; update events set day=${day} where day=date '${today}';
      select pg_advisory_xact_lock(73101); commit`);
    await expect.poll(() => database.sql(`select count(*) from pg_stat_activity where datname=current_database()
      and application_name='closing_writer' and wait_event='advisory'`)).toBe("1");
    // Another closed day witnesses a scheduler pass while the first writer is open.
    await expect.poll(() => database.sql(`select count(*) from event_days where day=${day}+1`), schedule).toBe("1");
    expect(await database.sql(`select count(*) ${summary}`)).toBe("0");
  });
  await writer;
  await built(database, partition);
  expect((await post(dsn, body)).status).toBe(200);
  await countedOnce(database);
});

test("published and current writers agree on retries after the upgrade summarizes history", async ({ database }) => {
  const old = await Server.start(database, { image: published });
  const { project, body, partition, close } = await seed(database, old);
  await database.sql(close);
  const current = await Server.start(database);
  await built(database, partition);
  const fresh = envelope(newId());
  const responses = await Promise.all([old, current].flatMap(s => [post(dsnFor(project, s), body), post(dsnFor(project, s), fresh)]));
  expect(responses.map(r => r.status)).toEqual([200, 200, 200, 200]);
  expect(await database.sql(`select count(*),count(distinct event_id),count(*) filter(where day=${day}) from events`)).toBe("2|2|1");
  expect(await database.sql("select event_count from issues")).toBe("2");
});

test("retention removes the summary with its partition and accepts the expired ID again", async ({ database, server }) => {
  const { project, body, partition, close } = await seed(database, server);
  await database.sql(close);
  await built(database, partition);
  await server.kill();
  const cleaner = await Server.start(database, { env: { RETENTION_DAYS: "7" } });
  await expect.poll(() => database.sql(`select to_regclass('${partition}') is null,count(*) ${summary}`), schedule).toBe("t|0");
  expect((await post(dsnFor(project, cleaner), body)).status).toBe(200);
  expect(await database.sql("select count(*) from events where day=current_date")).toBe("1");
});

test("a restarted server loads the summaries before it accepts events", async ({ database, server }) => {
  const { partition, close } = await seed(database, server);
  await database.sql(close);
  await built(database, partition);
  await server.kill();
  let ready = false;
  let restarted: Promise<void> | undefined;
  await hold(database, "lock event_days in access exclusive mode", async () => {
    restarted = server.restart().then(() => { ready = true; });
    restarted.catch(() => undefined);
    // A server that reads the summaries in the background is ready long
    // before its read has waited this long.
    await expect.poll(() => database.sql(`select count(*) from pg_locks l join pg_stat_activity a using(pid)
      where not l.granted and l.relation='event_days'::regclass and a.datname=current_database()
        and clock_timestamp()-a.query_start > interval '4 seconds'`), schedule).toBe("1");
    expect(ready).toBe(false);
  });
  await restarted;
});

test("a server starts and counts once when the summaries cannot be read", async ({ database, server }) => {
  const { project, body, partition, close } = await seed(database, server);
  await database.sql(close);
  await built(database, partition);
  await server.kill();
  await hold(database, "lock event_days in access exclusive mode", async () => {
    await server.restart();
    expect(await server.logs()).toContain("cannot load event ID summaries before the start");
  });
  expect((await post(dsnFor(project, server), body)).status).toBe(200);
  await countedOnce(database);
});
