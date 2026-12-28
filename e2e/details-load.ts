// Compare images on identical histories. Run once per image in e2e/:
// FAILSAFE_IMAGE=failsafe:519 node details-load.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { newId, post } from "./corpus.ts";
import { createProject, Database, docker, dsnFor, Server, setUp, until } from "./harness.ts";

const run = `failsafe-details-${randomBytes(4).toString("hex")}`;
process.env.E2E_RUN = run;
assert(process.env.FAILSAFE_IMAGE);
const postgres = `${run}-postgres`;
const total = 100_000;
const peak = async (container: string) => {
  const id = await docker("inspect", "-f", "{{.Id}}", container);
  return Math.ceil(Number(await readFile(`/sys/fs/cgroup/system.slice/docker-${id}.scope/memory.peak`, "utf8")) / 2 ** 20);
};

async function measure() {
  await docker("run", "-d", "--name", postgres, "--network", run, "--label", `failsafe-e2e=${run}`,
    "--cpus", "1", "--memory", "1g", "--memory-swap", "1g", "-e", "POSTGRES_PASSWORD=postgres", "postgres:18-alpine");
  await until("PostgreSQL accepts connections", async () => {
    await docker("exec", postgres, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
    return true;
  });
  const db = await Database.create();
  const image = await docker("image", "inspect", "-f", "{{.Id}}", process.env.FAILSAFE_IMAGE!);
  const server = await Server.start(db, { memory: "512m", image });
  const running = await docker("inspect", "-f", "{{.Image}}", server.container);
  assert.equal(running, image);
  console.log("running", process.env.FAILSAFE_IMAGE, running);
  await docker("update", "--cpus", "1", server.container);
  const { cookie } = await setUp(server);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  const send = async (n: number) => {
    const event = { event_id: newId(), platform: "python", fingerprint: ["payment"],
      tags: { region: n === 0 ? "rare" : "west", tenant: `shop-${n}`, method: "card" }, environment: "production", release: "shop@1.0",
      exception: { values: [{ type: "PaymentError", value: `Cannot charge order ${n}`, stacktrace: {
        frames: Array.from({ length: 8 }, (_, i) => ({ filename: "checkout.py", function: `step_${i}`, lineno: 30 + i, in_app: true })),
      } }] },
    };
    const response = await post(dsn, JSON.stringify(event), { endpoint: "store" });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  };
  await send(0);
  await Promise.all(Array.from({ length: 99 }, (_, i) => send(i + 1)));
  const type = await db.sql(`select data_type from information_schema.columns where table_name='events' and column_name='search_tags'`);
  const column = type ? ", search_tags" : "";
  console.log("column", type || "none");
  // The rare row stays oldest. Reuse the 99 other real compressed payloads
  // across ten daily partitions. Preserve the image's actual tag encoding.
  await db.sql(`do $$ declare d date; begin
    for d in select (now() at time zone 'utc')::date - n from generate_series(1, 9) n loop
      execute format('create table if not exists events_%s partition of events for values from (%L) to (%L)', to_char(d, 'YYYYMMDD'), d, d + 1);
    end loop; end $$;
    update events set day=day-9, received_at=received_at-interval '9 days' where received_at=(select min(received_at) from events);
    create temporary table sample as select row_number() over (order by event_id) as pos, * from events where day=(now() at time zone 'utc')::date;
    insert into events (day,project_id,event_id,issue_id,received_at,data,environment,grouping_hash${column})
    select day-(n%9),project_id,gen_random_uuid(),issue_id,received_at-(n%9)*interval '1 day',data,environment,grouping_hash${column}
    from generate_series(1,${total - 100}) n join sample on pos=1+n%99;
    update issues set event_count=${total};`);
  await db.sql("vacuum analyze events");
  console.log("mean bytes: compressed, row, column", await db.sql(`select round(avg(pg_column_size(data)),1),round(avg(pg_column_size(e)),1),${type ? "round(avg(pg_column_size(search_tags)),1)" : "0"} from events e`));
  const read = async (tags: boolean) => {
    const start = performance.now();
    const res = await fetch(`${server.url}/internal/issues/1/${tags ? "tags" : "events?query=region:rare"}`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    if (tags) {
      assert.equal(body.events, total);
      const region = body.tags.find((t: {key: string}) => t.key === "region");
      assert.deepEqual(region.topValues.map((v: {count: number}) => v.count), [total - 1, 1]);
    } else {
      assert.equal(body.events.length, 1);
      assert.equal(body.next, "");
    }
    return Math.round(performance.now() - start);
  };
  const times: number[] = [];
  for (let round = 0; round < 3; round++) {
    const group = await Promise.all([read(true), read(false), read(true), read(false)]);
    console.log("ms tags/rare/tags/rare", group);
    times.push(...group);
  }
  console.log("server peak MiB", await peak(server.container));
  // Measure the row insert separately from HTTP. Include partition routing,
  // indexes, foreign keys and WAL. Same transaction, 100 batches of 100.
  console.log("100-row insert ms p50/p95", await db.sql(`begin;
    create temporary table elapsed (ms double precision);
    create temporary table sample as select * from events order by received_at desc limit 100;
    do $$ declare t timestamptz; begin
      for i in 1..100 loop
        t := clock_timestamp();
        insert into events(day,project_id,event_id,issue_id,received_at,data,environment,grouping_hash${column})
          select day,project_id,gen_random_uuid(),issue_id,received_at,data,environment,grouping_hash${column} from sample;
        insert into elapsed values (1000*extract(epoch from clock_timestamp()-t));
      end loop;
    end $$;
    select percentile_disc(array[0.5,0.95]) within group(order by ms) from elapsed; rollback`));
  // Include client encoding, acknowledgement and commit. The two writers
  // may split one wave into several transactions.
  const waves: number[] = [];
  for (let round = 0; round < 21; round++) {
    const start = performance.now();
    await Promise.all(Array.from({ length: 100 }, (_, i) => send(1 + i % 99)));
    if (round) waves.push(Math.round(performance.now() - start));
  }
  waves.sort((a, b) => a - b);
  console.log("100 concurrent SDK requests ms p50/p95", waves[9], waves[18]);
  assert.equal(await db.sql("select count(*) from events"), String(total + 2100));
  assert(Math.max(...times) < 1000, "Every concurrent read must finish in under one second");
}

await docker("network", "create", "--subnet", "10.231.245.0/24", run);
try {
  await measure();
} finally {
  const ids = await docker("ps", "-aq", "--filter", `label=failsafe-e2e=${run}`);
  if (ids) await docker("rm", "-fv", ...ids.split("\n"));
  await docker("network", "rm", run);
}
