// FAILSAFE_IMAGE=failsafe:555 node query-load.ts
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createProject, Database, docker, Server, setUp, until } from "./harness.ts";

const run = `failsafe-queries-${randomBytes(4).toString("hex")}`;
process.env.E2E_RUN = run;
const postgres = `${run}-postgres`;
await docker("network", "create", "--subnet", "10.231.250.0/24", "--label", `failsafe-e2e=${run}`, run);
try {
  await docker("run", "-d", "--name", postgres, "--network", run, "--label", `failsafe-e2e=${run}`,
    "--cpus", "1", "--memory", "1g", "--memory-swap", "1g", "-e", "POSTGRES_PASSWORD=postgres", "postgres:18-alpine");
  await until("PostgreSQL", async () => {
    await docker("exec", postgres, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
    return true;
  });
  const db = await Database.create();
  const server = await Server.start(db, { memory: "512m" });
  await docker("update", "--cpus", "1", server.container);
  const session = await setUp(server);
  await createProject(server, session);
  await db.sql(`insert into transaction_groups(project_id,name,op,method) select 1,'task '||n,'task','' from generate_series(1,5000) n`);
  for (let day = 29; day >= 0; day--) {
    const many = day === 0 ? 33343 : 33333;
    // Each trace has one transaction and ten database children. Load the
    // historical partitions before packing, without firing late-write triggers.
    await db.sql(`do $$ declare d date := current_date-${day}; begin
      execute format('create table if not exists spans_%s partition of spans for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
      execute format('create table if not exists transactions_%s partition of transactions for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
      end $$;
      insert into transactions(day,project_id,event_id,trace_id,span_id,started_at,duration,name,op,method,status,environment,release,group_id)
        select current_date-${day},1,gen_random_uuid(),gen_random_uuid(),int8send(0),current_date-${day},100,g.name,g.op,g.method,'ok','prod','',g.id
        from generate_series(1,${many}) n join transaction_groups g on g.id=1+n%5000;
      insert into span_days select project_id,trace_id,day from transactions where day=current_date-${day};
      set local session_replication_role=replica;
      insert into spans(day,project_id,trace_id,span_id,segment_id,started_at,duration,op,category,status,description,group_hash)
        select day,1,trace_id,int8send(n),span_id,started_at,n,'db.sql','db','ok','SELECT price FROM products_'||n||' WHERE id = ?',int8send(n)
        from transactions cross join generate_series(1,10) n where day=current_date-${day};
      set local session_replication_role=origin;
      select pack_query_day(current_date-${day}); select pack_transaction_day(current_date-${day})`);
  }
  await db.sql("analyze span_days; analyze query_days; analyze query_roots; analyze spans; analyze transactions");
  console.log(await db.sql("select count(*),pg_size_pretty(pg_total_relation_size('query_days')),pg_size_pretty(pg_total_relation_size('query_roots')) from query_days"));
  if (await db.sql("select count(*) from spans") !== "10000000") throw Error("Incomplete history");
  const expected = await db.sql(`select count(*),sum(s.duration) from spans s join query_roots r using(project_id,trace_id,segment_id) where r.group_id=1`);
  const times = [];
  for (let i = 0; i < 25; i++) {
    const start = performance.now();
    const response = await fetch(`${server.url}/internal/performance?view=spans&group=1&start=now-30d`, { headers: session });
    const rows: { count: number; totalTime: number }[] = await response.json();
    times.push(performance.now() - start);
    if (!response.ok || rows.length !== 10 || `${rows.reduce((n,r) => n+r.count,0)}|${rows.reduce((n,r) => n+r.totalTime,0)}` !== expected) throw Error(JSON.stringify(rows));
  }
  const p95 = times.sort((a,b) => a-b)[23]!;
  console.log({ expected, p95 });
  const source = await readFile("../internal/issues/trend.go", "utf8");
  const sql = source.match(/const querySamples = `([^`]+)`/)![1];
  console.log(await db.sql(`prepare ranking(bigint,bigint,text,text,timestamptz,timestamptz) as ${sql};
    explain (analyze,buffers) execute ranking(1,1,'','',now()-interval '1 day',now())`));
  if (p95 >= 1000) throw Error("Ranking exceeded 1 s");
} finally {
  const ids = await docker("ps", "-aq", "--filter", `label=failsafe-e2e=${run}`);
  if (ids) await docker("rm", "-fv", ...ids.split("\n"));
  await docker("network", "rm", run);
}
