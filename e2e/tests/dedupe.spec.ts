import { envelope, newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, Server, setUp, test } from "../harness.ts";

// Hold only the historical lookup. A writer waiting for this partition
// must leave the issue available for updates by other requests.
test("a blocked duplicate lookup leaves the issue unlocked", async ({server, database}) => {
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  expect((await post(dsn, envelope(newId()))).status).toBe(200);
  const day = await database.sql("select to_char(current_date-60,'YYYYMMDD')");
  await database.sql(`create table events_${day} partition of events for values from ('${day}') to ('${await database.sql("select to_char(current_date-59,'YYYYMMDD')")}')`);
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_history' and wait_event='PgSleep'";
  const holder = database.sql(`begin; set application_name='hold_history'; lock events_${day} in access exclusive mode; select pg_sleep(50); rollback`).catch(() => undefined);
  let request: Promise<Response> | undefined;
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    request = post(dsn, envelope(newId()));
    await expect.poll(() => database.sql(`select count(*) from pg_locks waiting
      where waiting.database=(select oid from pg_database where datname=current_database())
        and waiting.relation='events_${day}'::regclass and not waiting.granted
        and exists (select from pg_locks held where held.pid=waiting.pid
          and held.locktype='advisory' and held.classid=516 and held.granted)`)).toBe("1");
    expect(await database.sql("select event_count from issues for no key update skip locked")).toBe("1");
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await holder;
    await request;
  }
  expect(await database.sql("select event_count from issues")).toBe("2");
});

test("a retry after days stays local to its project during a rolling upgrade", async ({database}) => {
  // The published writer must serialize with the new writer on the same ID.
  const old = await Server.start(database, {image:"ghcr.io/jerolan/failsafe:a3f68f3f0bd45189a9f45c294e9e9c1440ae56fd"});
  const session = await setUp(old);
  const project = await createProject(old, session);
  const other = await createProject(old, session, "", "Second");
  const current = await Server.start(database);
  const body = envelope(newId());
  await database.sql(`do $$ declare d date := current_date-8; begin
    execute format('create table events_%s partition of events for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end $$`);
  expect((await post(dsnFor(project, old), body)).status).toBe(200);
  await database.sql(`update events set day=current_date-8`);
  const fresh = envelope(newId());
  const results = await Promise.all([current, old].flatMap(server => [post(dsnFor(project, server), body),
    post(dsnFor(other, server), body), post(dsnFor(project, server), fresh)]));
  expect(results.map(r => r.status)).toEqual(Array(6).fill(200));
  expect(await database.sql("select current_date-day,count(*) from events group by day order by day")).toBe("8|1\n0|2");
  expect(await database.sql("select event_count from issues order by project_id")).toBe("2\n1");
});

test("killing a writer waiting for an issue leaves its event retryable", async ({database, server}) => {
  const project = await createProject(server, await setUp(server));
  const second = await Server.start(database);
  const dsn = dsnFor(project, server);
  expect((await post(dsn, envelope(newId()))).status).toBe(200);
  const body = envelope(newId());
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_issue' and wait_event='PgSleep'";
  const holder = database.sql("begin; set application_name='hold_issue'; select from issues for update; select pg_sleep(50); rollback").catch(() => undefined);
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    const sending = post(dsn, body).catch(() => undefined);
    await expect.poll(() => database.sql(`select count(*) from pg_stat_activity where datname=current_database()
      and wait_event_type='Lock' and query like '%select from issues where id in%' and pid<>pg_backend_pid()`)).toBe("1");
    await server.kill();
    await sending;
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await holder;
  }
  for (let i=0; i<2; i++) expect((await post(dsnFor(project, second), body)).status).toBe(200);
  expect(await database.sql("select count(*),count(distinct event_id) from events")).toBe("2|2");
  expect(await database.sql("select event_count from issues")).toBe("2");
});
