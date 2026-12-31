import { once } from "node:events";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { newId, post } from "../corpus.ts";
import { createProject, dsnFor, expect, Server, setUp, test, until } from "../harness.ts";

// Run separately under the same machine lock as the load suite.
test("dispatch lag and concurrent ingestion at 60 and 5 seconds @alone", async ({ database }) => {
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
