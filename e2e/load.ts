// Load test at the target volume: 1 million events per month, with peaks. It
// needs about 8 GB of disk and 15 minutes.
//
//   FAILSAFE_IMAGE=ghcr.io/jerolan/failsafe:main node load.ts
//
// PostgreSQL writes to a real disk with its default settings. Each container
// gets one CPU: PostgreSQL has 1 GB of memory, and Failsafe has 512 MB. The
// database starts with 3 million events, 3,303,300 spans over 33 days and a million transactions in 5,000 groups.
// Their payloads are small, so the size on disk is measured with new events.
import { seedSpans } from "./span-history.ts";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { cpus } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { corpus, envelope, newId, post, replay } from "./corpus.ts";
import { createProject, Database, docker, dsnFor, listIssues, Server, setUp, until } from "./harness.ts";

const phases = [
  { name: "average", rate: 0.4, seconds: 60 }, // 1 million events in 30 days
  { name: "peak", rate: 50, seconds: 120 },
  { name: "burst", rate: 500, seconds: 10 },
  { name: "after the burst", rate: 50, seconds: 30 },
];
// The limits, in milliseconds. No event may fail or get lost.
const limits = { peak: 1000, burst: 5000, page: 1000 };
const groupPage = "performance?view=groups&start=now-30d";
const groupCount = 5000;
const seededTransactions = 1_000_000;
const seeded = 3_000_000;

// Counts the time when a disk of this computer has writes in progress and
// finishes none. Every commit waits then. It explains a slow result, and it
// never excuses one: the limits apply all the same.
function watchDisks() {
  const last = new Map<string, { writes: string; since: number }>();
  let longest = 0, stopped = 0, active = true;
  const done = (async () => {
    while (active) {
      const now = performance.now();
      for (const line of (await readFile("/proc/diskstats", "utf8")).split("\n")) {
        const fields = line.trim().split(/\s+/);
        const [name, writes, inProgress] = [fields[2], fields[7], fields[11]];
        if (!name || !writes || !/^(sd[a-z]+|vd[a-z]+|nvme\d+n\d+)$/.test(name)) continue;
        const before = last.get(name);
        const pause = before ? now - before.since : 0;
        if (before && before.writes === writes && Number(inProgress) > 0) {
          longest = Math.max(longest, pause);
          continue;
        }
        if (pause >= 200) stopped += pause;
        last.set(name, { writes, since: now });
      }
      await sleep(50);
    }
  })();
  return async () => {
    active = false;
    await done;
    return longest >= 200 ? `the disk finished no writes for up to ${Math.round(longest)} ms at a time, ${Math.round(Math.max(stopped, longest))} ms in total` : "the disk did not stop";
  };
}

const run = `failsafe-load-${randomBytes(4).toString("hex")}`;
process.env.E2E_RUN = run;
process.env.FAILSAFE_IMAGE ??= "failsafe:dev";
const percentile = (times: number[], part: number) => Math.round(times.toSorted((a, b) => a - b)[Math.ceil(times.length * part) - 1] ?? 0);

async function measure() {
  const postgres = `${run}-postgres`;
  await docker(
    "run", "-d", "--name", postgres, "--network", run, "--label", `failsafe-e2e=${run}`,
    "--cpus", "1", "--memory", "1g", "--memory-swap", "1g", "-e", "POSTGRES_PASSWORD=postgres", "postgres:18-alpine",
  );
  await until("PostgreSQL accepts connections", async () => {
    await docker("exec", postgres, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
    return true;
  });
  const database = await Database.create();
  const server = await Server.start(database, { memory: "512m", env: { PERFORMANCE_RETENTION_DAYS: "33" } });
  await docker("update", "--cpus", "1", server.container);
  const session = await setUp(server);
  const project = await createProject(server, session);
  const dsn = dsnFor(project, server);

  await post(dsn, envelope(newId(), "Old problem"));
  await database.sql(`do $$ declare d date; begin
    for d in select (now() at time zone 'utc')::date - n from generate_series(1, 89) n loop
      execute format('create table if not exists events_%s partition of events for values from (%L) to (%L)', to_char(d, 'YYYYMMDD'), d, d + 1);
    end loop; end $$`);
  await database.sql(`insert into issues (project_id, fingerprint, title, culprit, level, first_seen, last_seen, search)
    select 1, gen_random_uuid(), 'Old problem ' || n, 'old.py in job_' || n, 'error', now() - interval '89 days', now() - n * interval '10 seconds', 'old problem ' || n || E'\\nold.py in job_' || n
    from generate_series(1, 5000) n`);
  await database.sql(`insert into events (day, project_id, event_id, issue_id, received_at, data)
    select (at at time zone 'utc')::date, 1, gen_random_uuid(), 2 + n % 5000, at, (select data from events limit 1)
    from (select n, now() - interval '1 day' - n * interval '88 days' / ${seeded} as at from generate_series(1, ${seeded}) n) s`);
  await database.sql(`update issues set event_count = ${seeded / 5000} where id > 1`);
  await database.sql(`insert into issue_tags (issue_id, key, value, day)
    select i.id, k.key, k.key || '-' || (i.id * n % 200), current_date from issues i, (values ('environment'), ('release'), ('server_name'), ('url'), ('user')) k (key), generate_series(1, 5) n
    on conflict do nothing`);
  // Keep every group represented on every receipt day. Leave enough
  // margin at the start of the interval for seeding and all four phases.
  await database.sql(`do $$ declare d date; begin
    for d in select current_date - n from generate_series(1, 30) n loop
      execute format('create table if not exists transactions_%s partition of transactions for values from (%L) to (%L)', to_char(d, 'YYYYMMDD'), d, d + 1);
    end loop; end $$`);
  await database.sql(`insert into transaction_groups(project_id,name,op,method)
    select 1,'task ' || i,'task','' from generate_series(0,${groupCount - 1}) i`);
  await database.sql(`insert into transactions(day,project_id,event_id,trace_id,span_id,received_at,started_at,
    duration,name,op,method,status,environment,release,group_id)
    select at::date,1,gen_random_uuid(),gen_random_uuid(),int8send(n),at,at,(n::bigint*7919 % 100003)/100.0,
      g.name,g.op,g.method,case when n%17=0 then 'internal_error' else 'ok' end,'production','',g.id
    from (select n,now()-n * interval '719 hours' / ${seededTransactions} as at from generate_series(1,${seededTransactions}) n) s
    join transaction_groups g on g.name='task ' || (n%${groupCount})`);
  await database.sql("insert into transaction_receipts select project_id,event_id,group_id,day from transactions");
  // Run the same closed-day compaction as hourly maintenance.
  await database.sql("select pack_transaction_day(current_date-n) from generate_series(1,30) n");
  if (Number(await database.sql("select count(*) from transactions")) !== seededTransactions) throw Error("Missing transaction history");
  await seedSpans(database);
  await database.sql(`do $$ declare d date; begin
    for d in select current_date - n from generate_series(1,29) n loop
      execute format('create table if not exists logs_%s partition of logs for values from (%L) to (%L)', to_char(d,'YYYYMMDD'),d,d+1);
    end loop; end $$`);
  await database.sql(`insert into logs(day,project_id,event_ns,severity,environment,service,host,body,attributes,bytes)
    select current_date-((n-1)*30::bigint/1000000)::int,1,(extract(epoch from now())*1000000000)::bigint-n::bigint*2500000000,
      case when n%5=0 then 17 else 9 end,'production','checkout','worker','Invoice '||n,
      jsonb_build_object('invoice',jsonb_build_object('type','integer','value',n)),23+length(n::text)
    from generate_series(1,1000000) n`);
  if (await database.sql("select count(*) from logs") !== "1000000") throw Error("Missing log history");
  await database.sql("select pack_query_day(current_date-n) from generate_series(1,32) n");
  await database.sql("vacuum analyze");
  await database.sql("checkpoint"); // The seeded data is on disk before the test.
  const base = Number(await database.sql("select count(*) from events"));
  const spanSize = async () => Number(await database.sql("select pg_total_relation_size('span_days') + sum(pg_total_relation_size(relid)) from pg_partition_tree('spans') where isleaf"));
  const spanBase = Number(await database.sql("select count(*) from spans"));
  if (spanBase !== 33 * 9100 * 11) throw Error("Incomplete span history");
  const spanBytes = await spanSize();
  console.log(`Stored before: ${spanBase} spans across 33 days`);
  const size = () => database.sql("select sum(pg_total_relation_size(inhrelid)) from pg_inherits where inhparent = 'events'::regclass").then(Number);
  const sizeBefore = await size();
  console.log(`${cpus().length} CPUs, ${cpus()[0]!.model.trim()}. Stored before: ${base} events, ${await database.sql("select pg_size_pretty(pg_database_size(current_database()))")}`);

  const recorded = (await corpus()).filter(({ name, body }) => /crash|rich/.test(name) && /"exception"/.test(body));
  const problems: string[] = [];
  const memory: Record<string, number> = {};
  let accepted = 0;
  let transactions = 0;
  let logs = 0;
  const logSearchPages: Record<string, number[]> = {};
  const logSearch = "logs?page=1&start=now-7d&query=Invoice";
  const logPages: Record<string, number[]> = {};
  let phase = "";
  const pages: Record<string, number[]> = {};
  const groupPages: Record<string, number[]> = {};
  const group = await database.sql("select id from transaction_groups where name='task 0'");
  const views = ["trend", "spans"];
  const details: Record<string, number[]> = {};
  async function readDetail(view: string, label: string) {
    const start = performance.now();
    const response = await fetch(`${server.url}/internal/performance?view=${view}&group=${group}&start=now-30d`, { headers: session });
    const items = await response.json();
    (details[label + view] ??= []).push(performance.now() - start);
    if (!response.ok || !Array.isArray(items) || !items.length) problems.push(`${view}: HTTP ${response.status}`);
  }
  const performancePages: Record<string, number[]> = {};
  let active = true;
  async function readGroups(path: string, times: number[]) {
    const start = performance.now();
    const response = await fetch(`${server.url}/internal/${path}`, { headers: session });
    const groups = await response.json();
    times.push(performance.now() - start);
    const perGroup = seededTransactions / groupCount;
    // Every seventeenth seeded transaction fails. Each group's stride
    // is coprime to 17, so each has one of two possible failure counts.
    const floor = path.endsWith("status=ok") ? perGroup - Math.ceil(perGroup / 17) : perGroup;
    if (!response.ok || groups.length !== 51 || groups.some((g: { count: number }) => !(g.count >= floor))) {
      problems.push(`Incomplete transaction groups: ${path} HTTP ${response.status}`);
    }
  }
  function checkGroups(label: string, times: number[]) {
    const latency = percentile(times, 0.95);
    console.log(`${label}: ${times.length} transaction group pages, p95 ${latency} ms`);
    if (latency >= limits.page || times.length < 20) problems.push(`${label}: group page p95 ${latency} ms from ${times.length} samples`);
  }
  for (const filter of ["", "&environment=production", "&status=ok"]) {
    const times: number[] = [];
    for (let i = 0; i < 20; i++) await readGroups(groupPage + filter, times);
    checkGroups(`${groupCount} groups ${filter || "unfiltered"}`, times);
  }
  const reader = (async () => {
    while (active) {
      for (const path of ["issues", "issues?sort=events&status=all", "issues?query=problem+environment:environment-7", "issues/2/events/latest", "environments", "performance", groupPage, "logs", logSearch]) {
        if (path === groupPage) {
          await readGroups(path, groupPages[phase] ??= []);
          continue;
        }
        if (path === "performance") {
          for (const view of views) await readDetail(view, phase);
        }
        const start = performance.now();
        const response = await fetch(`${server.url}/internal/${path}`, { headers: { cookie: session.cookie } });
        await response.arrayBuffer();
        if (!response.ok) problems.push(`${path}: ${response.status}`);
        const readings = path === logSearch ? logSearchPages : path === "logs" ? logPages : path === "performance" ? performancePages : pages;
        const elapsed = performance.now() - start;
        if (elapsed >= limits.page) console.log(`${phase}: ${path} ${Math.round(elapsed)} ms`);
        (readings[phase] ??= []).push(elapsed);
      }
      await sleep(500);
    }
  })();
  const watcher = (async () => {
    while (active) {
      for (const container of [postgres, server.container]) {
        // The image of Failsafe has no shell, so the host reads the value.
        const id = await docker("inspect", "-f", "{{.Id}}", container);
        const bytes = Number(await readFile(`/sys/fs/cgroup/system.slice/docker-${id}.scope/memory.peak`, "utf8"));
        memory[container] = Math.max(memory[container] ?? 0, bytes);
      }
      await sleep(5000);
    }
  })();

  for (const { name, rate, seconds } of phases) {
    phase = name;
    const count = Math.round(rate * seconds);
    // PostgreSQL makes a checkpoint each 5 minutes, so the peak has one too.
    const checkpoint = name === "peak" ? sleep(60_000).then(() => database.sql("checkpoint")) : undefined;
    const disks = watchDisks();
    const begin = performance.now() + 100;
    // Additional fixed-schedule reads keep the short phases measurable
    // even if the mixed reader is busy on other pages.
    const extraReads = seconds <= 30 ? Array.from({ length: 20 }, async (_, i) => {
      await sleep(begin + i * seconds * 1000 / 20 - performance.now());
      await readGroups(groupPage, groupPages[name] ??= []);
      for (const view of views) await readDetail(view, name);
    }) : [];
    const times: number[] = [];
    // Events start on a fixed schedule, also when the server is slow, and the
    // time counts from the schedule.
    // One transaction per error at every rate, under the same p99 limits.
    const tracing: number[] = [];
    const sends = Array.from({ length: count }, async (_, i) => {
      const due = begin + (i * 1000) / rate;
      await sleep(due - performance.now());
      const id = newId();
      const timestamp = Date.now() / 1000;
      const trace_id = newId();
      const spans = Array.from({length: 10}, (_, j) => ({
        trace_id, span_id: newId().slice(0,16), parent_span_id: id.slice(0,16),
        start_timestamp: timestamp - 0.1 + j * 0.01, timestamp: timestamp - 0.095 + j * 0.01, status: "ok",
        ...[ {op:"db.sql", description:`SELECT price FROM products WHERE id = ${i+j}`},
          {op:"cache.get",description:`GET cart:${i}`},
          {op:"http.client",description:`GET https://inventory.example.com/store/${i}`} ][j % 3],
      }));
      const data = { spans, event_id: id, transaction: `task ${i % 200}`, start_timestamp: timestamp - 0.1, timestamp,
        environment: "production", contexts: { trace: { trace_id, span_id: id.slice(0, 16), op: "task", status: "ok" } } };
      try {
        const answer = await post(dsn, `{"event_id":"${id}"}\n{"type":"transaction"}\n${JSON.stringify(data)}\n`);
        await answer.arrayBuffer();
        if (answer.status === 200) transactions++;
        else problems.push(`${name}: transaction ${answer.status}`);
      } catch (error) {
        problems.push(`${name}: transaction ${error}`);
      }
      tracing.push(performance.now() - due);
    });
    const logTimes: number[] = [];
    const logRate = rate * 10;
    const batchSize = Math.min(logRate,100);
    const batches = Array.from({length: logRate*seconds/batchSize}, async (_, i) => {
      const due = begin + i*1000*batchSize/logRate;
      await sleep(due - performance.now());
      const items = Array.from({length:batchSize}, () => ({timestamp:Date.now()/1000, trace_id:newId(),
        level:"info",body:"Checkout started",attributes:{"sentry.service":{type:"string",value:"checkout"},"sentry.environment":{type:"string",value:"production"}}}));
      try {
        const response = await post(dsn, `{}\n{"type":"log","item_count":${batchSize},"content_type":"application/vnd.sentry.items.log+json"}\n${JSON.stringify({items})}\n`);
        await response.arrayBuffer();
        if (response.status === 200) logs += batchSize;
        else problems.push(`${name}: log ${response.status}`);
      } catch (error) {
        problems.push(`${name}: log ${error}`);
      }
      logTimes.push(performance.now()-due);
    });
    await Promise.all([...batches, ...sends, ...extraReads, ...Array.from({ length: count }, async (_, i) => {
      const due = begin + (i * 1000) / rate;
      await sleep(due - performance.now());
      const id = newId();
      const number = i % 200;
      // One client in 20 was offline for 60 days.
      const sent = Date.now() / 1000 - (i % 20 ? 0 : 60 * 86400);
      try {
        const response = await replay(recorded[i % recorded.length]!, dsn, (text) =>
          text.replace(/"event_id":\s*"\w+"/g, `"event_id":"${id}"`).replaceAll("Invoice has no lines", `Invoice ${number} has no lines`)
            .replace(/"timestamp":\s*("[^"]*"|[\d.]+)/g, `"timestamp":${sent}`));
        await response.arrayBuffer();
        if (response.status === 200) accepted++;
        else problems.push(`${name}: ${response.status}`);
      } catch (error) {
        problems.push(`${name}: ${error}`);
      }
      times.push(performance.now() - due);
    })]);
    await checkpoint;
    checkGroups(name, groupPages[name] ?? []);
    for (const view of views) {
      const samples = details[name + view] ?? [];
      const p95 = percentile(samples, 0.95);
      console.log(`${name}: ${samples.length} ${view} pages, p95 ${p95} ms`);
      if (p95 >= limits.page || samples.length < 20) problems.push(`${name}: ${view} p95 ${p95} ms from ${samples.length} samples`);
    }
    const searchLatency = percentile(logSearchPages[name] ?? [],0.95);
    console.log(`${name}: Logs search p95 ${searchLatency} ms`);
    if (!logSearchPages[name]?.length || searchLatency >= limits.page) problems.push(`${name}: Logs search p95 ${searchLatency} ms`);
    const logLatency = percentile(logTimes,0.99);
    const logPage = percentile(logPages[name] ?? [],0.95);
    console.log(`${name}: ${logRate*seconds} logs, p99 ${logLatency} ms, Logs p95 ${logPage} ms`);
    if (logLatency > (name === "burst" ? limits.burst : limits.peak)) problems.push(`${name}: logs p99 ${logLatency} ms`);
    if (!logPages[name]?.length || logPage > limits.page) problems.push(`${name}: Logs page p95 ${logPage} ms`);
    const pageLatency = percentile(performancePages[name] ?? [], 0.95);
    if (pageLatency > limits.page || !performancePages[name]?.length) problems.push(`${name}: Performance page p95 ${pageLatency} ms`);
    const latency = percentile(tracing, 0.99);
    console.log(`${name}: ${count} transactions, p99 ${latency} ms, Performance p95 ${pageLatency} ms`);
    if (latency > (name === "burst" ? limits.burst : limits.peak)) problems.push(`${name}: transaction p99 is ${latency} ms`);
    const took = (performance.now() - begin) / 1000;
    const result = { "events/s": Math.round((count / took) * 10) / 10, events: count, p50: percentile(times, 0.5), p99: percentile(times, 0.99), max: percentile(times, 1), "pages p95": percentile(pages[name] ?? [], 0.95), "pages max": percentile(pages[name] ?? [], 1) };
    console.log(name.padEnd(16), JSON.stringify(result));
    console.log(`${name}: ${await disks()}`);
    if (result.p99 > (name === "burst" ? limits.burst : limits.peak)) problems.push(`${name}: p99 is ${result.p99} ms`);
    if (result["pages p95"] > limits.page) problems.push(`${name}: p95 of the pages is ${result["pages p95"]} ms`);
  }
  active = false;
  await Promise.all([reader, watcher]);

  const storedLogs = Number(await database.sql("select count(*) from logs"))-1_000_000;
  console.log(`logs accepted ${logs}, stored ${storedLogs}`);
  if (storedLogs !== logs || logs !== 125240) problems.push("logs are missing");
  const observed = Number(await database.sql("select count(*) from transactions")) - seededTransactions;
  console.log(`transactions accepted ${transactions}, stored ${observed}`);
  if (observed !== transactions || transactions !== accepted) problems.push("transactions are missing");
  const spans = Number(await database.sql("select count(*) from spans")) - spanBase;
  const bytes = await spanSize() - spanBytes;
  console.log(`spans stored ${spans}, ${Math.round(bytes / spans)} bytes per span including indexes`);
  if (spans !== transactions * 11) problems.push("spans are missing");
  const stored = Number(await database.sql("select count(*) from events")) - base;
  const counted = (await listIssues(server, session, "status=all")).reduce((sum, issue) => sum + issue.event_count, 0) - base;
  console.log(`accepted ${accepted}, stored ${stored}, counted ${counted}`);
  if (stored !== accepted || counted !== accepted) problems.push("events are missing");
  console.log(`size: ${Math.round((await size() - sizeBefore) / stored / 102.4) / 10} KB for each event`);
  console.log(`memory at most: Failsafe ${Math.round(memory[server.container]! / 2 ** 20)} MB, PostgreSQL ${Math.round(memory[postgres]! / 2 ** 20)} MB with its file cache`);
  return problems;
}

await docker("network", "create", "--subnet", "10.231.251.0/24", "--label", `failsafe-e2e=${run}`, run);
try {
  const problems = await measure();
  console.log(problems.length ? `FAILED\n${[...new Set(problems)].slice(0, 20).join("\n")}` : "PASSED");
  process.exitCode = problems.length ? 1 : 0;
} finally {
  const ids = await docker("ps", "-aq", "--filter", `label=failsafe-e2e=${run}`);
  if (ids) await docker("rm", "-fv", ...ids.split("\n"));
  await docker("network", "rm", run);
}
