import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createProject, Database, docker, dsnFor, expect, listIssues, Server, setUp, startPostgres, test, until } from "../harness.ts";
import { envelope, newId, post } from "../corpus.ts";
import { runSdk } from "../sdks.ts";

const repository = join(import.meta.dirname, "../..");

test("the image starts on an empty database and serves the UI", { tag: "@check-1" }, async ({ server, page }) => {
  await page.goto(server.url);
  await expect(page.getByRole("heading", { name: "Set up Failsafe" })).toBeVisible();
  expect(await docker("image", "inspect", "-f", "{{.Config.User}}", process.env.FAILSAFE_IMAGE!)).not.toMatch(/^(|0|root)$/);
});

test("the oldest supported PostgreSQL works", async () => {
  const database = await Database.create(await startPostgres("postgres16", "postgres:16-alpine"));
  const server = await Server.start(database);
  expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
});

test("the server works with one database connection", async ({ database }) => {
  const server = await Server.start(database, { env: { DATABASE_URL: `${database.url}?pool_max_conns=1` } });
  const session = await setUp(server);
  await createProject(server, session);
  // All periodic work ends too, and gives its connection back.
  await until("the alert rules are evaluated", async () => (await database.sql("select evaluated_at > now() - interval '20 seconds' and (select count(*) from pg_locks where locktype = 'advisory') = 0 from alert_progress")) === "t");
  expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
  await docker("rm", "-f", server.container);
});

test("a newer image migrates once when several replicas start together", async ({ server, database }) => {
  test.setTimeout(180_000);
  await server.kill();
  const before = await database.sql("select max(version) from failsafe_migrations");
  const next = await buildNextImage();
  try {
    const replicas = await Promise.all([1, 2, 3, 4].map(() => Server.start(database, { image: next })));
    expect(await database.sql("select count(*) from next_release")).toBe("1");
    expect(Number(await database.sql("select max(version) from failsafe_migrations"))).toBeGreaterThan(Number(before));

    // An older image must not run on the newer schema.
    const old = await Server.launch(database);
    expect((await old.failure()).message).toContain("migrated by a newer version of Failsafe");
    await Promise.all(replicas.map((replica) => replica.kill()));
  } finally {
    await docker("rmi", "-f", next);
  }
});

test("an upgrade from the first published image, and a restored backup, keep the data", async ({ database }) => {
  test.setTimeout(120_000);
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:4f9d69685539236cb63a39efd8284f29dd338b2e" });
  const session = await setUp(old);
  const project = await createProject(old, session);
  await runSdk("python", "crash", dsnFor(project, old));
  const legacyId = Number(await database.sql("select id from issues"));
  await docker("stop", old.container);

  // The commands of the README.
  const file = `/tmp/${database.name}.dump`;
  await docker("exec", database.server, "pg_dump", "-U", "postgres", "-Fc", "-f", file, database.name);
  const restored = await Database.create();
  await docker("exec", restored.server, "pg_restore", "-U", "postgres", "--no-owner", "--exit-on-error", "-d", restored.name, file);

  for (const current of [database, restored]) {
    const server = await Server.start(current);
    expect((await fetch(server.url + "/internal/operator/system", { headers: session })).status).toBe(200);
    // The first recurrence opens a new issue. Later recurrences join it.
    await runSdk("python", "crash", dsnFor(project, server));
    await runSdk("python", "crash", dsnFor(project, server));
    const issues = await listIssues(server, session);
    expect(issues).toMatchObject([
      { title: "ValueError: Invoice has no lines", event_count: 2 },
      { id: legacyId, title: "ValueError: Invoice has no lines", event_count: 1 },
    ]);
    const oldest = await current.sql("select replace(event_id::text, '-', '') from events order by received_at limit 1");
    const event = await fetch(`${server.url}/internal/issues/${legacyId}/events/${oldest}`, { headers: { cookie: session.cookie } });
    expect(await event.text()).toContain("Invoice has no lines");
    await docker("rm", "-f", server.container);
  }
});

test("several replicas prepare an empty database together", async ({ database }) => {
  const replicas = await Promise.all([1, 2, 3, 4].map(() => Server.start(database)));
  const counts = await database.sql("select count(*) = count(distinct version) from failsafe_migrations");
  expect(counts).toBe("t");
  await Promise.all(replicas.map((replica) => replica.kill()));
});

test("startup refuses a database with tables of another application", async ({ database }) => {
  await database.sql("create table customers (id int); insert into customers values (7)");
  const { code, message } = await (await Server.launch(database)).failure();
  expect(code).toBe(1);
  expect(message).toContain("public.customers");
  expect(message).toContain("Use an empty database");
  expect(await database.sql("select string_agg(tablename, ',') from pg_tables where schemaname = 'public'")).toBe("customers");
  expect(await database.sql("select id from customers")).toBe("7");
});

test("startup refuses a foreign table that was added later", async ({ server, database }) => {
  await server.kill();
  await database.sql("create schema shop; create table shop.orders (id int)");
  expect((await (await Server.launch(database)).failure()).message).toContain("shop.orders");
});

test("startup names each wrong setting and the fix", async ({ database }) => {
  const settings: [Record<string, string>, string[]][] = [
    [{ DATABASE_URL: "", PORT: "web", FAILSAFE_URL: "example.com" }, ["DATABASE_URL is not set. Set it to", "PORT is \"web\". Use", "FAILSAFE_URL is \"example.com\". Use"]],
    [{ DATABASE_URL: database.url.replace(":postgres@", ":secret-wrong@") }, ["DATABASE_URL", "Check its user, password"]],
    [{ DATABASE_URL: `${database.url}_missing` }, ["DATABASE_URL", "database name"]],
  ];
  for (const [env, expected] of settings) {
    const { code, message } = await (await Server.launch(database, { env })).failure();
    expect(code).toBe(1);
    for (const text of expected) expect(message).toContain(text);
    expect(message).not.toContain("secret-wrong");
  }
});

test("the health check fails while the database is away, and recovers", async () => {
  const postgres = await startPostgres("health");
  const database = await Database.create(postgres);
  const server = await Server.start(database);
  await docker("exec", server.container, "/failsafe", "healthcheck");

  await docker("pause", postgres);
  expect((await fetch(`${server.url}/healthz`)).status).toBe(503);
  await expect(docker("exec", server.container, "/failsafe", "healthcheck")).rejects.toThrow("503");

  await docker("unpause", postgres);
  await until("health recovers", async () => (await fetch(`${server.url}/healthz`)).ok);
});

test("the server waits for a database that starts late", async ({ database }) => {
  await docker("network", "inspect", process.env.E2E_RUN!);
  const late = new Database("postgres", `${process.env.E2E_RUN}-late`);
  const server = await Server.launch(database, { env: { DATABASE_URL: late.url } });
  await until("the server waits", async () => (await server.logs()).includes("waiting for PostgreSQL"));
  await startPostgres("late");
  await server.ready();
});

/** Builds this repository again with one more migration: the next release. */
async function buildNextImage() {
  const context = await mkdtemp(join(tmpdir(), "failsafe-next-"));
  const tag = `failsafe-next:${randomBytes(4).toString("hex")}`;
  try {
    for (const path of ["Dockerfile", ".dockerignore", "go.mod", "go.sum", "cmd", "internal", "web"]) {
      await cp(join(repository, path), join(context, path), {
        recursive: true,
        filter: (source) => !source.includes("node_modules"),
      });
    }
    await writeFile(
      join(context, "internal/database/migrations/9999_next_release.sql"),
      "create table next_release (id int); insert into next_release values (1);",
    );
    // A build that outlives the test would also block the builds of later runs.
    await promisify(execFile)("docker", ["build", "--load", "-q", "-t", tag, context], { maxBuffer: 64 << 20, timeout: 150_000 });
    return tag;
  } finally {
    await rm(context, { recursive: true });
  }
}

test("the grouping migration preserves resolved events and accepts old and new writers", async ({ database }) => {
  const folder = join(repository, "internal/database/migrations");
  const files = (await readdir(folder)).filter((file) => file.endsWith(".sql")).sort();
  const upgrade = files.findIndex((file) => file.endsWith("_grouping.sql"));
  expect(upgrade).toBeGreaterThan(0);
  for (const file of files.slice(0, upgrade)) await database.sql(await readFile(join(folder, file), "utf8"));
  await database.sql(`
    insert into organizations (name, slug) values ('Shop', 'shop');
    insert into projects (organization_id, name, slug) values (1, 'Cart', 'cart');
    create table events_legacy partition of events default;
    insert into issues (project_id, fingerprint, title, culprit, level, event_count, first_seen, last_seen, status)
      values (1, gen_random_uuid(), 'Offline', '', 'error', 1, now(), now(), 'resolved');
    insert into events (day, project_id, event_id, issue_id, received_at, data)
      values (current_date, 1, gen_random_uuid(), 1, now(), 'original')`);
  const legacy = `select i.id, i.fingerprint, i.status, i.event_count, e.event_id, e.data from issues i join events e on e.issue_id = i.id`;
  const before = await database.sql(legacy);
  expect(before).toContain("|resolved|1|");
  await database.sql(await readFile(join(folder, files[upgrade]!), "utf8"));
  expect(await database.sql(legacy)).toBe(before);
  expect(await database.sql("select grouping_hash is null from events")).toBe("t");
  expect(await database.sql(`select h.issue_id from issues i join issue_hashes h
    on h.project_id = i.project_id and h.hash = i.fingerprint`)).toBe("1");
  await database.sql(`
    insert into issues (project_id, fingerprint, title, culprit, level, first_seen, last_seen)
      values (1, gen_random_uuid(), 'Old writer', '', 'error', now(), now());
    insert into events (day, project_id, event_id, issue_id, received_at, data)
      values (current_date, 1, gen_random_uuid(), 2, now(), 'legacy');
    insert into issues (project_id, title, culprit, level, first_seen, last_seen)
      values (1, 'New writer', '', 'error', now(), now())`);
  expect(await database.sql("select title, fingerprint is null from issues where id > 1 order by id")).toBe("Old writer|f\nNew writer|t");
});

test("a server that waits for the database stays healthy", async ({ database }) => {
  const server = await Server.start(database, { env: { DATABASE_URL: `${database.url}?pool_max_conns=2` } });
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_events' and wait_event='PgSleep'";
  const lock = database.sql("begin; set application_name='hold_events'; lock table events; select pg_sleep(30); rollback").catch(() => undefined);
  await until("the events are locked", async () => await database.sql(`select count(*) ${holding}`) === "1");
  const posts = [1, 2, 3].map(() => post(dsn, envelope(newId())));
  await until("both connections wait", async () => await database.sql(
    "select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock'") === "2");
  expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
  await database.sql(`select pg_terminate_backend(pid) ${holding}`);
  await lock;
  expect((await Promise.all(posts)).map(response => response.status)).toEqual([200, 200, 200]);
});

test("a rolling upgrade recovers when PostgreSQL aborts the migration in a deadlock", async ({ database }) => {
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:972f6e050ee4001c0aaaa5fca122a41260587fdd" });
  const session = await setUp(old);
  const project = await createProject(old, session);
  await old.kill();

  // Hold the check table while the migration takes monitors. Let PostgreSQL
  // detect the cycle in the upgrading connection, so it loses the transaction.
  const reader = database.sql(`begin;
    set local deadlock_timeout = '10s';
    set local statement_timeout = '20s';
    lock table monitor_checks in row exclusive mode;
    do $$ begin
      while not exists(select from pg_locks where relation='monitor_checks'::regclass
        and database=(select oid from pg_database where datname=current_database()) and not granted) loop
        perform pg_sleep(0.01);
      end loop;
    end $$;
    select count(*) from monitors;
    commit`);
  await until("the previous writer holds monitor_checks", async () => await database.sql(`select exists(
    select from pg_locks where relation='monitor_checks'::regclass and mode='RowExclusiveLock'
      and database=(select oid from pg_database where datname=current_database()) and granted)`) === "t");
  const [server] = await Promise.all([Server.start(database), reader]);
  expect((await post(dsnFor(project, server), envelope(newId(), "After migration"))).status).toBe(200);
  expect((await listIssues(server, session)).map(issue => issue.title)).toContain("After migration");
});
