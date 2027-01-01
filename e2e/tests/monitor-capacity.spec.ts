import { once } from "node:events";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, Server, setUp, test, until } from "../harness.ts";

// Run separately under the same machine lock as the load suite.
test("dispatch lag and concurrent ingestion at 60 and 5 seconds", async ({ database }) => {
  test.skip(!process.env.MEASURE_MONITORS, "Opt-in minute-long capacity experiment");
  test.setTimeout(120_000);
  const options = { env: { ALLOW_PRIVATE_MONITORS: "true" } };
  const server = await Server.start(database, options);
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  await Server.start(database, options);
  const hits = new Map<string, number[]>();
  const receiver = createServer((req, res) => {
    hits.get(req.url!)!.push(Date.now());
    res.end("ready");
  }).listen(0);
  await once(receiver, "listening");
  try {
    const address = receiver.address();
    if (!address || typeof address === "string") throw Error("no TCP port");
    const targets: { interval: number; calls: number[]; created: number }[] = [];
    for (const interval of [60, 5]) for (let i = 0; i < 10; i++) {
      const path = `/${interval}/${i}`;
      const calls: number[] = [];
      hits.set(path, calls);
      const response = await fetch(server.url + "/internal/monitors", { method: "POST", headers: session,
        body: JSON.stringify({ name: path, interval, url: `http://host.docker.internal:${address.port}${path}` }) });
      expect(response.status).toBe(201);
      const m = await response.json();
      targets.push({ interval, calls, created: Date.parse(m.created) });
    }
    const times: number[] = [];
    let next = performance.now();
    await until("two minute slots", async () => {
      if (performance.now() >= next) {
        next += 1000;
        const start = performance.now();
        const response = await post(dsn, `{}\n{"type":"event"}\n${JSON.stringify({ event_id: newId(), message: "concurrent error" })}\n`);
        expect(response.ok).toBe(true);
        times.push(performance.now() - start);
      }
      return targets.every(t => t.calls.length >= 1 + 60 / t.interval);
    }, 80000);
    for (const interval of [60, 5]) {
      const lag = targets.filter(t => t.interval === interval).flatMap(t => t.calls.map((hit, i) => hit - t.created - i * interval * 1000)).sort((a,b) => a-b);
      console.log({ interval, count: lag.length, p95: lag[Math.ceil(lag.length * .95)-1], min: lag[0], max: lag.at(-1) });
      expect(lag).toHaveLength(10 * (1 + 60 / interval));
      expect(lag[0]).toBeGreaterThanOrEqual(-1);
      expect(lag.at(-1)).toBeLessThan(1000);
    }
    console.log({ ingested: times.length, maxMs: Math.ceil(Math.max(...times)) });
  } finally { receiver.closeAllConnections(); receiver.close(); }
});

test("history and response chart at 100 minute monitors for 90 days @alone", async ({ server, database }) => {
  test.skip(!process.env.MEASURE_HISTORY, "Opt-in 12,960,000 check experiment");
  test.setTimeout(600_000);
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  // Lock the referenced table before the partition parent, as the scheduler does.
  await database.sql(`lock table monitors in share row exclusive mode;
    insert into monitors(organization_id,config,due)
    select 1,jsonb_build_object('name','Shop '||n,'interval',60),now()+interval '1 day' from generate_series(1,100) n;
    do $$ begin for n in 1..90 loop
      execute format('create table if not exists monitor_checks_%s partition of monitor_checks for values from (%L) to (%L)',
        to_char(current_date-n,'YYYYMMDD'),current_date-n,current_date-n+1);
    end loop; end $$`);
  const end = await database.sql(`select date_trunc('minute',now())`);
  for (let day = 0; day < 90; day++) {
    await database.sql(`insert into monitor_checks(monitor_id,started_at,duration_ms,is_up,is_change,reason)
      select m,'${end}'::timestamptz-j*interval '1 minute',10+j%50,j%100>4,j%100 in (2,99),
        case when j%100<=4 then 'Wrong status' end
      from generate_series(${day*1440},${day*1440+1439}) j cross join generate_series(1,100) m`);
  }
  await database.sql("analyze monitor_checks");
  for (const mixed of [false,true]) {
    let sent = 0;
    let stop = false;
    const ingest = async () => {
      while (mixed && !stop) {
        const response = await post(dsn, `{}\n{"type":"event"}\n${JSON.stringify({ event_id: newId(), message: "Concurrent error" })}\n`);
        if (!response.ok) return response.status;
        sent++;
      }
    };
    const traffic = ingest();
    try {
      for (const days of [1,7,90]) for (const mode of ["summary=1","is_change=true","limit=60"]) {
        const times = [];
        for (let i = 0; i < 30; i++) {
          const cursor = new Date(Date.parse(end) - days*12*3600*1000).toISOString();
          const start = performance.now();
          const url = `${server.url}/internal/monitors/${1+(i*17)%100}/checks?days=${days}&${mode}&cursor=n${cursor}`;
          const response = await fetch(url, { headers: session });
          const data = await response.json();
          times.push(performance.now()-start);
          expect(response.status).toBe(200);
          if (mode.startsWith("summary")) {
            expect(data.total).toBeGreaterThanOrEqual(days*1440-12);
            expect(data.successPercent).toBeCloseTo(95,0);
            expect(data.buckets.length).toBeGreaterThanOrEqual(24);
                      expect(data.items).toHaveLength(60);
          } else {
            expect(data.length).toBeGreaterThan(10);
            expect(Date.parse(data[0].startCheck)).toBeLessThan(Date.parse(cursor));
          }
        }
        const p95 = times.sort((a,b) => a-b)[28]!;
        console.log({ days, mixed, mode, p95, sent });
        expect(p95).toBeLessThan(1000);
      }
    } finally { stop = true; expect(await traffic).toBeUndefined(); }
    if (mixed) expect(sent).toBeGreaterThan(0);
  }
});
