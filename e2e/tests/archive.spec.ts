import { execFileSync } from "node:child_process";
import { chmod, constants, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { envelope, newId, post } from "../corpus.ts";
import { createProject, createToken, type Database, docker, dsnFor, expect, listIssues, logIn, Server, setUp, test, until } from "../harness.ts";

const env = { ARCHIVE_DIR: "/archive", ARCHIVE_DAYS: "1" };
async function age(db: Database) {
  await db.sql(`do $$ declare d date := (now() at time zone 'utc')::date - 3; begin
    execute format('create table events_%s partition of events for values from (%L) to (%L)', to_char(d,'YYYYMMDD'),d,d+1);
    update events set day=d, received_at=received_at-interval '3 days';
  end $$`);
}
const live = (db: Database) => db.sql("select count(*) from archive_objects where live");

test("a verified day survives crashes, retries, late delivery and removal of the setting", async ({ database, context, page }) => {
  const archive = await mkdtemp(`${tmpdir()}/failsafe-e2e-`);
  try {
    const server = await Server.start(database);
    const cookie = await logIn(server, context);
    const project = await createProject(server, { cookie });
    const id = newId();
    const send = (s: Server, key: string) => post(dsnFor(project, s), JSON.stringify({
      event_id: key, timestamp: Math.floor(Date.now() / 1000) - 3 * 86400, message: "Payment failed", platform: "python", release: "checkout@1.4.2", environment: "production",
      tags: { region: "west" }, request: { url: "https://shop.example.com/checkout", method: "POST", headers: { Authorization: "secret-532" } },
      exception: { values: [{ type: "PaymentError", value: "Card authorization failed", stacktrace: { frames: [
        { filename: "checkout.py", lineno: 74, function: "submit_order", in_app: true },
        { filename: "billing.py", lineno: 28, function: "authorize", in_app: true, context_line: "raise PaymentError(response.message)" },
      ] } }] },
    }), { endpoint: "store" });
    await send(server, id);
    const [issue] = await listIssues(server, { cookie });
    const path = `/issues/${issue!.id}/events/${id}`;
    const open = (s: Server) => fetch(`${s.url}/internal${path}`, { headers: { cookie } });
    await server.kill();
    await age(database);
    const a = await Server.start(database, { env, archive });
    await until("storage failure", async () => (await a.logs()).includes("archive events"));
    expect(await live(database)).toBe("0");
    expect((await open(a)).ok).toBeTruthy();
    await a.kill();
    await chmod(archive, 0o777);
    await Promise.all([a.restart(), Server.start(database, { env, archive })]);
    await until("one archived event", async () => {
      if (await live(database) === "1") return true;
      throw new Error((await a.logs()).split("\n").filter(line => line.includes("archive events")).join("\n"));
    }, 10000);
    const objects = await readdir(archive);
    expect(objects).toHaveLength(1);
    const object = `${archive}/${objects[0]}`;
    await docker("cp", `${a.container}:/archive/${objects[0]}`, `${archive}/backup`);
    const bytes = await readFile(`${archive}/backup`);
    await rm(`${archive}/backup`);
    await rm(object);
    await writeFile(object, bytes.subarray(1));
    await chmod(object, 0o644);
    expect((await open(a)).status).toBe(503);
    await writeFile(object, bytes);
    const token = await createToken(a, { cookie }, ["event:read"]);
    const response = await fetch(`${a.url}/api/0/organizations/acme/issues/${issue!.id}/events/`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(id);
    expect(await (await open(a)).text()).not.toContain("secret-532");
    await send(a, id);
    const late = newId();
    await send(a, late);
    expect(await (await open(a)).json()).toMatchObject({ first: id, next: late, last: late, previous: "" });
    const latest = await fetch(`${a.url}/internal/issues/${issue!.id}/events/latest`, { headers: { cookie } });
    expect(await latest.json()).toMatchObject({ id: late, previous: id, first: id });
    expect(await database.sql("select count(*) from events where day=(now() at time zone 'utc')::date")).toBe("1");
    const json = await fetch(`${a.url}/internal${path}/json`, { headers: { cookie } });
    expect(json.status).toBe(200);
    const exported = await json.text();
    expect(exported).toContain("checkout@1.4.2");
    expect(exported).not.toContain("secret-532");
    expect((await listIssues(a, { cookie }))[0]!.event_count).toBe(2);
    await page.setViewportSize({ width: 1200, height: 760 });
    await page.goto(a.url + path);
    await expect(page.getByRole("navigation", { name: "Events" })).toBeVisible();
    if (process.env.ARCHIVE_SCREENSHOT) await page.screenshot({ path: process.env.ARCHIVE_SCREENSHOT });
    await server.restart();
    expect((await open(server)).status).toBe(503);
    await server.kill();
    const expiring = await Server.start(database, { env: { ...env, RETENTION_DAYS: "2" }, archive });
    await until("expired partition removed", async () => await database.sql("select count(*) from events") === "1");
    await expiring.kill();
    await expiring.restart();
    await until("expired object removed", async () => (await readdir(archive)).length === 0);
    expect(await database.sql("select count(*) from events")).toBe("1");
  } finally {
    await rm(archive, { force: true, recursive: true });
  }
});

// Optional real-server exercise. The bucket is private; both addressing modes
// must authenticate. No MinIO dependency for the ordinary test suite.
for (const target of ["project", "organization"]) test(`S3 archive signs writes, reads and deletes of the ${target}`, async ({ database, server }) => {
  test.skip(!process.env.ARCHIVE_MINIO_IMAGE, "set ARCHIVE_MINIO_IMAGE to a MinIO image");
  const run = process.env.E2E_RUN!;
  const name = `${run}-minio-${target}`;
  const host = `${target}.objects.test`;
  const dir = await mkdtemp(`${tmpdir()}/failsafe-e2e-s3-`);
  const secret = newId();
  try {
    await mkdir(`${dir}/cold`);
    await docker("run", "-d", "--name", name, "--label", `failsafe-e2e=${run}`, "--network", run,
      "--network-alias", host, "--network-alias", `cold.${host}`, "-e", `MINIO_DOMAIN=${host}`,
      "-e", "MINIO_ROOT_USER=operator", "-e", `MINIO_ROOT_PASSWORD=${secret}`, "--user", `${process.getuid!()}:${process.getgid!()}`,
      "-v", `${dir}:/data`, "--entrypoint", "minio", process.env.ARCHIVE_MINIO_IMAGE!, "server", "/data").catch(() => {
        throw new Error("Cannot start the MinIO test container");
      });
    const session = await setUp(server);
    const project = await createProject(server, session);
    const id = newId();
    await post(dsnFor(project, server), envelope(id));
    const [issue] = await listIssues(server, session);
    const record = {timestamp:Date.now()/1000,trace_id:newId(),body:"S3 log",level:"info"};
    expect((await post(dsnFor(project,server),`{}\n{"type":"log","content_type":"application/vnd.sentry.items.log+json","item_count":1}\n${JSON.stringify({items:[record]})}\n`)).ok).toBe(true);
    await server.kill();
    await age(database);
    await database.sql(`do $$ declare d date := (now() at time zone 'utc')::date-2; begin
      execute format('create table logs_%s partition of logs for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
      update logs set day=d; end $$`);
    const settings = {
      LOGS_ARCHIVE_DAYS: "1", ARCHIVE_DAYS: "1", ARCHIVE_S3_ENDPOINT: `http://${host}:9000`, ARCHIVE_S3_REGION: "us-east-1",
      ARCHIVE_S3_BUCKET: "cold", ARCHIVE_S3_PREFIX: "tenant/events", ARCHIVE_S3_ACCESS_KEY: "operator", ARCHIVE_S3_SECRET_KEY: secret,
    };
    await until("MinIO", async () => (await docker("logs", name)).includes("API:") || (await readdir(dir)).includes(".minio.sys"));
    const writer = await Server.start(database, { env: { ...settings, ARCHIVE_S3_PATH_STYLE: "true" } });
    await until("verified S3 object", async () => {
      if ((await writer.logs()).includes("scheduled work failed")) throw new Error((await writer.logs()).split("\n").filter(line => line.includes("archive events")).join("\n").replaceAll(secret, "redacted"));
      return await live(database) === "1";
    });
    await until("verified S3 log block",async ()=>{
      const failures=(await writer.logs()).split("\n").filter(line=>line.includes("archive logs") || line.includes("log archive deferred"));
      if(failures.length) throw new Error(failures.join("\n").replaceAll(secret,"redacted"));
      return await database.sql("select count(*) from logs where archive_block is not null")==="1";
    },10000);
    await writer.kill();
    const reader = await Server.start(database, { env: settings });
    const response = await fetch(`${reader.url}/internal/issues/${issue!.id}/events/${id}`, { headers: { cookie: session.cookie } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Payment failed");
    const logs = await fetch(reader.url+"/internal/logs?query=S3",{headers:session});
    expect(await logs.json()).toMatchObject([{body:"S3 log"}]);
    if (target === "project") {
      const token = await createToken(reader, session, ["project:admin"]);
      expect((await fetch(`${reader.url}/api/0/projects/acme/shop/`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } })).status).toBe(204);
    } else {
      const deletion = await fetch(reader.url + "/internal/organization", {
        method: "DELETE", headers: { ...session, "X-Organization": "acme" }, body: JSON.stringify({ name: "Acme" }),
      });
      expect(deletion.status).toBe(204);
      expect(await database.sql("select count(*) from archive_objects")).not.toBe("0");
      await database.sql("update organizations set delete_after=now()-interval '1 second'");
      await reader.kill();
      await reader.restart();
    }
    await until(`${target} deleted`, async () => await database.sql("select count(*) from events") === "0");
    // Event deletion is the first batch. Log blocks outlive all batches
    // until the project itself has gone, then the next pass collects them.
    await expect.poll(()=>database.sql("select count(*) from projects")).toBe("0");
    await reader.kill();
    await reader.restart();
    await until("S3 deletion", async () => await database.sql("select count(*) from archive_objects") === "0");
    await expect.poll(()=>database.sql("select count(*) from log_blocks")).toBe("0");
    expect(await readdir(`${dir}/cold/tenant/events`).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [];
      throw err;
    })).toHaveLength(0);
    expect((await writer.logs()).includes(secret) || (await reader.logs()).includes(secret)).toBe(false);
  } finally {
    await docker("rm", "-f", name).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("archived feedback, tags and event JSON follow a merge and split, then disappear on deletion", async ({ database, context, page }) => {
  const archive = await mkdtemp(`${tmpdir()}/failsafe-e2e-`);
  try {
    await chmod(archive, 0o777);
    const old = await Server.start(database, { image: process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:b7d68d6669ee49457e1653649580e2bb30008689" });
    const cookie = await logIn(old, context);
    const project = await createProject(old, { cookie });
    const names = ["Coffee", "Tea"];
    const ids = names.map(() => newId());
    for (const [i, name] of names.entries()) {
      const id = ids[i]!;
      const event = envelope(id, name).replace(/}\n$/, `,"fingerprint":["${name}"],"tags":{"kind":"${name}"}}\n`);
      expect((await post(dsnFor(project, old), event)).status).toBe(200);
    }
    await age(database);
    const current = await Server.start(database);
    const issues = await listIssues(current, { cookie });
    const path = `/internal/issues/${issues[0]!.id}/events/latest`;
    for (const replica of [old, current]) expect((await fetch(replica.url + path, { headers: { cookie } })).status).toBe(200);
    expect(await live(database)).toBe("0");
    await old.kill();
    for (const [i, name] of names.entries()) {
      const report = { event_id: newId(), contexts: { feedback: { message: `Missing ${name}`, associated_event_id: ids[i] } } };
      expect((await post(dsnFor(project, current), `{}\n{"type":"feedback"}\n${JSON.stringify(report)}`)).status).toBe(200);
    }
    await current.kill();
    const reader = await Server.start(database, { env, archive });
    await until("both archived", async () => await live(database) === "2");
    await page.goto(`${reader.url}/issues`);
    page.on("dialog", dialog => dialog.accept());
    const all = page.getByRole("checkbox", { name: "Select all" });
    await all.check();
    await page.getByRole("button", { name: "Merge" }).click();
    await expect.poll(() => database.sql("select count(*) from issues")).toBe("1");
    await page.goto(`${reader.url}/feedback`);
    await page.getByRole("article").getByRole("link").first().click();
    await expect(page.getByRole("region", { name: "User feedback" })).toContainText("Missing");
    await page.getByText("Event JSON", { exact: true }).click();
    await expect(page.getByRole("button", { name: "Copy event JSON" })).toBeVisible();
    await page.reload();
    await page.getByText("Fingerprints", { exact: true }).click();
    await page.locator("details").filter({ hasText: "Fingerprints" }).getByRole("checkbox").first().check();
    // Stop between the tag batch and finishSplit. A FIFO then holds a real
    // archive read open while both issues receive a newer event.
    await database.sql(`create function pause_batch() returns trigger language plpgsql as $$ begin
      perform pg_sleep(2); return new; end $$;
      create trigger pause_batch before update of after_time on issue_moves for each row execute function pause_batch()`);
    const key = (await readdir(archive))[0]!;
    const file = `${archive}/${key}`;
    await docker("cp", `${reader.container}:/archive/${key}`, `${file}.saved`);
    const bytes = await readFile(`${file}.saved`);
    await rm(`${file}.saved`);
    await page.getByRole("button", { name: "Unmerge" }).click();
    await until("tag batch", async () => await database.sql("select exists(select from pg_stat_activity where datname=current_database() and wait_event='PgSleep')") === "t");
    await page.goto("about:blank");
    await rm(file);
    execFileSync("mkfifo", ["-m", "644", file]);
    await expect.poll(() => database.sql("select count(*) from issues where event_count=1")).toBe("2");
    const pipe = await until("split reading storage", () => open(file, constants.O_WRONLY | constants.O_NONBLOCK));
    try {
      for (const name of names) {
        const event = envelope(newId(), `New ${name}`).replace(/}\n$/, `,"fingerprint":["${name}"]}\n`);
        expect((await post(dsnFor(project, reader), event)).status).toBe(200);
      }
    } finally {
      await rm(file);
      await writeFile(file, bytes, { mode: 0o644 });
      await pipe.writeFile(bytes);
      await pipe.close();
    }
    await expect.poll(() => database.sql("select count(*) from issue_moves")).toBe("0");
    for (const name of names) expect((await listIssues(reader, { cookie }, `query=kind:${name}`)).map(i => i.title)).toEqual([`New ${name}`]);
    await page.goto(`${reader.url}/issues`);
    await all.check();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await until("events deleted", async () => await database.sql("select count(*) from events") === "0");
    await reader.kill();
    await reader.restart();
    await until("objects deleted", async () => (await readdir(archive)).length === 0);
  } finally {
    await rm(archive, { force: true, recursive: true });
  }
});

test("interrupted upload, failed verification and a large archived day on 512 MB", { tag: "@alone" }, async ({ database, server }) => {
  test.setTimeout(180_000);
  // Use a RAM-backed mount for repeated crash runs on Linux CI.
  const archive = await mkdtemp(`${process.platform === "linux" ? "/dev/shm" : tmpdir()}/failsafe-e2e-`);
  let active: Server | undefined;
  try {
    await chmod(archive, 0o777);
    const session = await setUp(server);
    const project = await createProject(server, session);
    const id = newId();
    const { randomBytes } = await import("node:crypto");
    const body = JSON.stringify({ event_id: id, message: "Shipment delayed", extra: { sample: randomBytes(16384).toString("hex") } });
    expect((await post(dsnFor(project, server), body, { endpoint: "store" })).status).toBe(200);
    const [issue] = await listIssues(server, session);
    await server.kill();
    await age(database);
    await database.sql(`insert into events(day,project_id,event_id,received_at,issue_id,data,search_tags)
      select day,project_id,gen_random_uuid(),received_at,issue_id,data,search_tags from events cross join generate_series(1,4095);
      update issues set event_count=4096; analyze events`);
    const before = await database.sql("select sum(octet_length(data)) from events");
    const writer = await Server.launch(database, { env, archive, memory: "512m" });
    active = writer;
    await until("first upload", async () => (await readdir(archive)).length > 0);
    await writer.kill();
    expect(await live(database)).toBe("0");
    expect(await database.sql("select sum(octet_length(data)) from events")).toBe(before);
    const old = new Set(await readdir(archive));
    await docker("start", writer.container);
    const key = await until("new upload", async () => {
      const next = (await readdir(archive)).find(key => !old.has(key));
      if (next) return next;
      throw new Error((await writer.logs()).split("\n").filter(line => line.includes("archive events")).join("\n"));
    });
    await rm(`${archive}/${key}`);
    await writeFile(`${archive}/${key}`, "damaged");
    await chmod(`${archive}/${key}`, 0o644);
    await until("refused damaged upload", async () => {
      const logs = await writer.logs();
      if (logs.includes("archive checksum mismatch")) return true;
      throw new Error(`${(await readdir(archive)).length} objects; ${logs.split("\n").filter(line => line.includes("archive events"))}`);
    });
    expect(await live(database)).toBe("0");
    expect(await database.sql("select sum(octet_length(data)) from events")).toBe(before);
    await writer.kill();
    // Hold the committing transaction after the swap. Killing the client here
    // must leave the original partition in place, including all its bodies.
    await database.sql(`create function hold_swap() returns trigger language plpgsql as $$ begin
      perform pg_sleep(20); return new; end $$;
      create constraint trigger hold_swap after update on archive_objects deferrable initially deferred
      for each row when (new.live) execute function hold_swap()`);
    await writer.restart();
    await until("commit reached", async () => await database.sql("select exists(select from pg_stat_activity where datname=current_database() and wait_event='PgSleep')") === "t");
    await writer.kill();
    await database.sql("select pg_terminate_backend(pid) from pg_stat_activity where datname=current_database() and wait_event='PgSleep'");
    await database.sql("drop trigger hold_swap on archive_objects; drop function hold_swap()");
    expect(await live(database)).toBe("0");
    expect(await database.sql("select sum(octet_length(data)) from events")).toBe(before);
    await writer.restart();
    await until("day verified", async () => await live(database) === "4096");
    expect((await readdir(archive)).length).toBe(4096);
    await writer.kill();
    const reader = await Server.start(database, { env, archive, memory: "512m" });
    const memory = () => docker("stats", "--no-stream", "--format", "{{.MemUsage}}", reader.container);
    const startMemory = await memory();
    const start = performance.now();
    const response = await fetch(`${reader.url}/internal/issues/${issue!.id}/events/${id}`, { headers: { cookie: session.cookie } });
    const text = await response.text();
    const elapsed = performance.now() - start;
    expect(response.status).toBe(200);
    expect(text).toContain("Shipment delayed");
    console.log("Archived bytes, first detail ms, container before and after:", before, elapsed, startMemory, await memory());
    expect(await database.sql("select count(*) from events")).toBe("4096");
  } finally {
    if (active) await docker("rm", "-f", active.container);
    await rm(archive, { force: true, recursive: true });
  }
});

test("a reader delays only publication; the replacement retains new columns and inherited constraints", async ({ server, database }) => {
  const archive = await mkdtemp(`${tmpdir()}/failsafe-e2e-`);
  try {
    await chmod(archive, 0o777);
    const session = await setUp(server);
    const project = await createProject(server, session);
    const send = () => post(dsnFor(project, server), envelope(newId()));
    expect((await send()).status).toBe(200);
    await age(database);
    await database.sql(`alter table events add column "future value" text; update events set "future value"='keep me'`);
    const day = await database.sql("select tableoid::regclass from events limit 1");
    const shape = () => database.sql(`select contype,pg_get_constraintdef(oid),conparentid<>0 from pg_constraint where conrelid='${day}'::regclass order by 1,2;
      select indisprimary,indisunique,indkey,i.inhparent::regclass from pg_index x left join pg_inherits i on i.inhrelid=x.indexrelid where indrelid='${day}'::regclass order by 1,2,3`);
    const ordinary = await shape();
    const hold = database.sql("begin; lock table only events in access share mode; select pg_sleep(3); commit");
    await until("reader", async () => await database.sql("select exists(select from pg_stat_activity where datname=current_database() and wait_event='PgSleep')") === "t");
    const writer = await Server.launch(database, { env, archive });
    const keys = await until("uploaded", async () => {
      const files = await readdir(archive);
      return files.length === 1 && files;
    });
    await until("waiting for the reader", async () => await database.sql("select exists(select from pg_locks where relation='events'::regclass and mode='AccessExclusiveLock' and not granted)") === "t");
    for (let i = 0; i < 5; i++) expect((await send()).status).toBe(200);
    await hold;
    await until("published without another upload", async () => await live(database) === "1", 10000);
    expect(await readdir(archive)).toEqual(keys);
    expect(await database.sql(`select "future value" from ${day}`)).toBe("keep me");
    expect(await shape()).toBe(ordinary);
    expect(await database.sql("select count(*) from events")).toBe("6");
    expect(await writer.logs()).not.toContain('work="archive events"');
  } finally {
    await rm(archive, { recursive: true, force: true });
  }
});

test("archive skips expired partitions even when retention has not dropped them yet", async ({server,database}) => {
  const archive = await mkdtemp(`${tmpdir()}/failsafe-e2e-`);
  try {
    await chmod(archive,0o777);
    const dsn = dsnFor(await createProject(server,await setUp(server)),server);
    for (const message of ["expired","retained"]) {
      expect((await post(dsn,JSON.stringify({event_id:newId(),message}),{endpoint:"store"})).ok).toBe(true);
    }
    await server.kill();
    await age(database);
    await database.sql(`do $$ declare d date := (now() at time zone 'utc')::date - 5; begin
      execute format('create table events_%s partition of events for values from (%L) to (%L)', to_char(d,'YYYYMMDD'),d,d+1);
      update events set day=d where event_id=(select event_id from events limit 1);
    end $$`);
    // Keep retention on another connection until publication finishes.
    let key = 2166136261;
    for (const c of "delete expired data") key = Math.imul(key ^ c.charCodeAt(0),16777619);
    const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_expiry' and wait_event='PgSleep'";
    const lock = database.sql(`set application_name='hold_expiry'; select pg_advisory_lock(7237122,${key}); select pg_sleep(45)`).catch(()=>{});
    try {
      await expect.poll(()=>database.sql(`select count(*) ${holding}`)).toBe("1");
      await Server.start(database,{archive,env:{...env,RETENTION_DAYS:"4"}});
      await expect.poll(()=>database.sql("select count(*) from archive_objects where live and day=(now() at time zone 'utc')::date-3")).toBe("1");
      expect(await live(database)).toBe("1");
      expect(await readdir(archive)).toHaveLength(1);
    } finally {
      await database.sql(`select pg_terminate_backend(pid) ${holding}`);
      await lock;
    }
  } finally { await rm(archive,{recursive:true,force:true}); }
});
