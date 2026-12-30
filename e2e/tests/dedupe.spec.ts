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

function fingerprint(id: string, name: string) {
  return envelope(id, name).replace(/}\n$/, `,"fingerprint":["${name}"]}\n`);
}

test("retries with new fingerprints cannot create issues during a rolling upgrade", async ({ database }) => {
  // The last version before issue resolution reused the duplicate decision.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:80eb6f30daa56bf444754ea9f241aec16737549d" });
  const project = await createProject(old, await setUp(old));
  const current = await Server.start(database);
  const id = newId();
  expect((await post(dsnFor(project, old), fingerprint(id, "original"))).status).toBe(200);
  const hashes = await database.sql("select hash from issue_hashes order by hash");
  await database.sql(`do $$ declare d date := current_date-1; begin
    execute format('create table if not exists events_%s partition of events for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    update events set day=d; end $$`);
  await current.kill();
  await current.restart();
  for (const limited of [false, true]) {
    if (limited) await database.sql(`update project_keys set rate_limit='{"window":86400,"count":2}'`);
    const replies = await Promise.all([current, old, current].map((server, i) =>
      post(dsnFor(project, server), fingerprint(id, `retry-${limited}-${i}`))));
    expect(replies.map(r => r.status)).toEqual([200, 200, 200]);
    expect(await database.sql("select event_count from issues")).toBe("1");
    expect(await database.sql("select hash from issue_hashes order by hash")).toBe(hashes);
    expect(await database.sql("select current_date-day from events")).toBe("1");
  }
  expect((await post(dsnFor(project, current), fingerprint(newId(), "fresh"))).status).toBe(200);
  expect(await database.sql("select count(*),sum(event_count) from issues")).toBe("2|2");
});

test("concurrent copies with different fingerprints create only the winning issue", async ({ database, server }) => {
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  const id = newId();
  const replies = await Promise.all(Array.from({ length: 24 }, (_, i) => post(dsn, fingerprint(id, `copy-${i}`))));
  expect(replies.every(r => r.status === 200)).toBe(true);
  expect(await database.sql("select event_count from issues")).toBe("1");
  expect(await database.sql("select count(*) from events e join issue_hashes h on h.issue_id=e.issue_id and h.hash=e.grouping_hash")).toBe("1");
});

test("a fresh fingerprint probes unsummarized history exactly once", async ({ database, server }) => {
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  const leaf = await database.sql("select 'events_'||to_char(current_date-8,'YYYYMMDD')");
  // Keep this leaf unsummarized and flush the writer's statistics at commit.
  const holder = database.sql(`begin; set application_name='hold_leaf';
    do $$ declare d date := current_date-8; begin
    execute format('create table ${leaf} partition of events for values from (%L) to (%L)',d,d+1); end $$;
    commit; begin; lock ${leaf} in row exclusive mode; select pg_sleep(50); rollback`).catch(() => undefined);
  const held = "from pg_stat_activity where datname=current_database() and application_name='hold_leaf'";
  try {
    await expect.poll(() => database.sql(`select count(*) ${held} and wait_event='PgSleep'`)).toBe("1");
    await database.sql(`create function flush_stats() returns trigger language plpgsql as $$ begin
      perform pg_stat_force_next_flush(); return null; end $$;
      create trigger flush_stats after insert on events for each statement execute function flush_stats()`);
    const scans = () => database.sql(`select idx_scan+seq_scan from pg_stat_user_tables where relname='${leaf}'`);
    for (const name of ["unrestricted", "limited"]) {
      if (name === "limited") await database.sql(`update project_keys set rate_limit='{"window":86400,"count":2}'`);
      const before = Number(await scans());
      expect((await post(dsn, fingerprint(newId(), name))).status).toBe(200);
      await expect.poll(scans).toBe(String(before + 1));
    }
    expect(await database.sql("select count(*) from issues")).toBe("2");
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${held}`);
    await holder;
  }
});
