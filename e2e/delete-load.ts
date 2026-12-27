// FAILSAFE_IMAGE=failsafe:517 node delete-load.ts. Disposable PostgreSQL on disk.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { envelope, newId, post } from "./corpus.ts";
import { createProject, Database, docker, dsnFor, Server, setUp, until } from "./harness.ts";

const run = `failsafe-delete-${randomBytes(4).toString("hex")}`;
process.env.E2E_RUN = run;
const total = 200_000;
async function measure() {
  const pg = `${run}-postgres`;
  await docker("run", "-d", "--name", pg, "--network", run, "--label", `failsafe-e2e=${run}`, "--cpus", "1", "--memory", "1g",
    "-e", "POSTGRES_PASSWORD=postgres", "postgres:18-alpine");
  await until("postgres", async () => {
    await docker("exec", pg, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
    return true;
  });
  const db = await Database.create();
  const server = await Server.start(db, { memory: "512m" });
  await docker("update", "--cpus", "1", server.container);
  const { cookie } = await setUp(server);
  const p = await createProject(server, { cookie });
  const live = dsnFor(await createProject(server, { cookie }, "go", "Worker"), server);
  if (!(await post(dsnFor(p, server), envelope(newId()))).ok) throw Error("seed event failed");
  await db.sql(`do $$ declare d date; begin
    for d in select current_date - n from generate_series(1, 4) n loop
      execute format('create table if not exists events_%s partition of events for values from (%L) to (%L)', to_char(d, 'YYYYMMDD'), d, d + 1);
    end loop; end $$;
    insert into issues (project_id, fingerprint, title, culprit, level, first_seen, last_seen, search, event_count)
      select 1, gen_random_uuid(), 'error', 'worker', 'error', now()-interval '4 days', now(), 'error', 100 from generate_series(1,2000);
    insert into events(day, project_id, event_id, issue_id, received_at, data)
      select current_date - 1 - n%4, 1, gen_random_uuid(), 2+n%2000, current_date - 1 - n%4, (select data from events limit 1)
      from generate_series(1,${total}) n;
    insert into issue_tags select id, 'tag-'||n, 'value', current_date from issues, generate_series(1,5) n where id > 1`);
  await db.sql("vacuum analyze");
  await db.sql("checkpoint");
  const count = async () => db.sql("select count(*) from events where project_id=1");
  if (Number(await count()) !== total + 1) throw Error("seed count");
  console.log("seed", await count(), "events, tags", await db.sql("select count(*) from issue_tags"));
  const source = await readFile(new URL("../internal/projects/delete.go", import.meta.url), "utf8");
  const query = source.split("const deleteEvents = `")[1]!.split("`")[0]!;
  // Keep dead tuples in the same partition for a second measurement near the end.
  const sql = query.replaceAll("$1", "1").replaceAll("$2", "current_date - 4").replaceAll("$3", "'00000000-0000-0000-0000-000000000000'::uuid");
  console.log(await db.sql(`begin; explain (analyze,buffers) ${sql}; rollback`));
  const cursor = await db.sql("select event_id from events where day=current_date-4 order by event_id offset 46000 limit 1");
  console.log(await db.sql(`begin; delete from events where day=current_date-4 and event_id<'${cursor}';
    explain (analyze,buffers) ${sql.replace("00000000-0000-0000-0000-000000000000", cursor)}; rollback`));
  const times: number[] = [];
  const start = performance.now();
  const response = await fetch(`${server.url}/internal/projects/shop`, { method: "DELETE", headers: { cookie }, body: JSON.stringify({ name: p.name }) });
  if (!response.ok) throw Error(`delete ${response.status}`);
  let done = false;
  const requests: Promise<void>[] = [];
  const writer = (async () => {
    while (!done) {
      const sent = performance.now();
      requests.push(post(live, envelope(newId())).then(async r => {
        await r.arrayBuffer();
        if (r.ok) times.push(performance.now() - sent);
      }));
      await sleep(20);
    }
  })();
  try {
    await until("project removed", async () => (await db.sql("select count(*) from projects where id=1")) === "0", 120_000);
  } finally {
    done = true;
    await writer;
    await Promise.all(requests);
  }
  const seconds = (performance.now() - start) / 1000;
  const stored = Number(await db.sql("select count(*) from events where project_id=2"));
  if (Number(await count()) || stored !== requests.length || stored !== times.length || !stored) throw Error(`sent ${requests.length}, accepted ${times.length}, stored ${stored}`);
  times.sort((a, b) => a - b);
  console.log({ seconds, rowsPerSecond: Math.round((total+1)/seconds), stored, failures: 0, p50: times[Math.floor(stored*.5)], p99: times[Math.ceil(stored*.99)-1], max: times.at(-1) });
}
await docker("network", "create", "--subnet", "10.231.249.0/24", run);
try {
  await measure();
} finally {
  const ids = await docker("ps", "-aq", "--filter", `label=failsafe-e2e=${run}`);
  if (ids) await docker("rm", "-fv", ...ids.split("\n"));
  await docker("network", "rm", run);
}
