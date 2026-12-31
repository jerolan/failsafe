import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib";
import { envelope, newId, parseEnvelope, post } from "../corpus.ts";
import { createProject, type Database, dsnFor, expect, listIssues, type Server, setUp, test } from "../harness.ts";
import { runSdk, serveBrowserApp } from "../sdks.ts";

/** Passes requests to the server, and keeps what the SDK sent and what it received. */
async function watch(server: Server) {
  const seen: { body: string; status: number; types: string[] }[] = [];
  const proxy = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !["host", "connection", "content-length", "transfer-encoding"].includes(name)));
    const answer = await fetch(server.url + request.url, { method: request.method, headers: headers as Record<string, string>, body: raw.length ? raw : undefined });
    if (request.method === "POST") {
      const decode = { gzip: gunzipSync, br: brotliDecompressSync, zstd: zstdDecompressSync }[request.headers["content-encoding"] ?? ""];
      const body = (decode ? decode(raw) : raw).toString("utf8");
      const types = request.url!.includes("/envelope/") ? parseEnvelope(body).items.map((item) => String(item.header.type)) : ["store"];
      seen.push({ body, status: answer.status, types });
    }
    response.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => !["content-length", "connection"].includes(name))));
    response.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, seen, [Symbol.asyncDispose]: async () => void (proxy.closeAllConnections(), proxy.close()) };
}

/** The number of rows in each table. */
// The server adds empty daily partitions after its start, so an empty table is no difference.
const rows = async (database: Database) =>
  (await database.sql(`select string_agg(relname || '=' || (xpath('//c/text()', query_to_xml('select count(*) as c from ' || oid::regclass, false, true, '')))[1], ' ' order by relname)
    from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace`)).split(" ").filter((table) => !table.endsWith("=0")).join(" ");

const sent = {
  node: ["attachment", "event", "log", "session", "span"],
  python: ["attachment", "event", "log", "session", "span"],
  "python-1": ["attachment", "event", "session", "transaction"],
  go: ["attachment", "event", "log", "transaction"],
  browser: ["attachment", "event", "log", "session", "span"],
};
for (const sdk of Object.keys(sent) as (keyof typeof sent)[]) {
  test(`${sdk}: tracing, sessions, logs, and attachments do not disturb an error`, async ({ server, database, page }) => {
    const session = await setUp(server);
    const project = await createProject(server, session);
    await using proxy = await watch(server);
    const dsn = dsnFor(project, { url: proxy.url } as Server);
    const types = () => [...new Set(proxy.seen.flatMap((request) => request.types))].sort();
    if (sdk === "browser") {
      await using app = await serveBrowserApp();
      await app.open(page, "telemetry", dsn);
      await expect.poll(types, { timeout: 15_000 }).toEqual(sent.browser);
    } else {
      const { code, output } = await runSdk(sdk, "telemetry", dsn);
      expect(code, output).toBe(0);
      expect(types()).toEqual(sent[sdk]);
    }
    expect(proxy.seen.filter((request) => request.status !== 200)).toEqual([]);
    expect(new Set(proxy.seen.map((request) => request.body)).size, "no request is sent again").toBe(proxy.seen.length);

    const issues = await listIssues(server, session);
    expect(issues.map((issue) => [issue.title.toLowerCase(), issue.event_count])).toEqual([[expect.stringContaining("checkout failed"), 1]]);
    // A v2 segment and a legacy transaction both produce a root.
    expect(await database.sql("select count(*) from logs where body='Checkout started'")).toBe(sdk === "python-1" ? "0" : "1");
    expect(await database.sql("select count(*) from transactions")).toBe("1");
    expect(await database.sql("select count(*) from spans where span_id=segment_id")).toBe("1");
    expect(await database.sql("select count(*) from events")).toBe("1");
  });
}

test("an envelope keeps its error event between items of every other type", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  const unsupported = [
    "attachment", "check_in", "client_report", "feedback", "metric_buckets", "profile", "profile_chunk", "raw_security", "replay_event",
    "replay_recording", "replay_video", "session", "sessions", "span", "statsd", "trace_metric", "user_report", "a type of the future",
  ];
  // Binary data with line ends and text that looks like an event.
  const trap = Buffer.concat([Buffer.from([0, 10, 255, 10]), Buffer.from('{"type":"event"}\n{"message":"trap"}\n'), Buffer.from([10])]);
  const others = Buffer.concat(
    unsupported.flatMap((type) => [
      Buffer.from(`{"type":"${type}","length":${trap.length}}\n`), trap, Buffer.from("\n"), // with a length
      Buffer.from(`{"type":"${type}"}\n{"message":"not an error"}\n`), // without a length
    ]),
  );
  const before = await rows(database);
  expect((await post(dsn, Buffer.concat([Buffer.from("{}\n"), others]))).status).toBe(200);
  expect(await rows(database), "nothing is stored").toBe(before);

  const id = newId();
  const [header, ...event] = envelope(id, "Payment failed").split("\n");
  const response = await post(dsn, Buffer.concat([Buffer.from(`${header}\n`), others, Buffer.from(event.join("\n")), others]));
  expect([response.status, await response.json()]).toEqual([200, { id }]);
  expect((await listIssues(server, session)).map((issue) => [issue.title, issue.event_count])).toEqual([["Payment failed", 1]]);
  expect(await database.sql("select count(*) from events")).toBe("1");
});
