import { gzipSync, zstdDecompressSync } from "node:zlib";
import { compress, corpus, envelope, newId, post, problem, replay } from "../corpus.ts";
import { createProject, Database, docker, dsnFor, expect, listIssues, logIn, Server, setUp, startPostgres, test, until } from "../harness.ts";
import { runDocumentedSteps, runSdk, sendWithCli, serveBrowserApp, serverSdks } from "../sdks.ts";

/** The JSON of the stored events. No public interface shows it yet. */
async function stored(database: Database) {
  const rows = await database.sql("select encode(data, 'hex') from events order by received_at");
  return rows ? rows.split("\n").map((hex) => JSON.parse(zstdDecompressSync(Buffer.from(hex, "hex")).toString())) : [];
}

test("Python SDK keeps useful titles, search and source lines under privacy rules", async ({ server, database, page, context }) => {
  const session = { cookie: await logIn(server, context) };
  const dsn = dsnFor(await createProject(server, session), server);
  expect((await fetch(`${server.url}/internal/projects/shop`, {
    method: "PUT", headers: session, body: JSON.stringify({ scrubEmails: true }),
  })).status).toBe(200);
  expect((await runSdk("python", "message", dsn, { TEXT: "Cannot invoice ana@example.com" })).code).toBe(0);
  await page.goto(`${server.url}/issues/SHOP-1`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Cannot invoice [email]");
  expect(await listIssues(server, session, "query=Cannot%20invoice")).toMatchObject([{ title: "Cannot invoice [email]" }]);
  expect(await listIssues(server, session, "query=ana%40example.com")).toEqual([]);
  expect((await runSdk("python", "privacy", dsn)).code).toBe(0);
  const events = await stored(database);
  expect(JSON.stringify(events)).not.toContain("ana@example.com");
  const frames = events.find(event => event.exception).exception.values.at(-1).stacktrace.frames;
  expect(frames.at(-1).pre_context.join("\n")).toContain('password = request["x"]');
  expect(frames.at(-1).context_line).toContain("Cannot validate password");
});

for (const sdk of serverSdks) {
  test(`${sdk}: an unhandled error of the real SDK is stored`, async ({ server, database }) => {
    const project = await createProject(server, await setUp(server));
    const { code, output } = await runSdk(sdk, "crash", dsnFor(project, server));
    expect(code).not.toBe(0);
    const [event, ...others] = await until(`the event is stored. Output of the SDK: ${output}`, async () => {
      const events = await stored(database);
      return events.length > 0 && events;
    });
    expect(others).toEqual([]);
    // Go sends a list, and the other SDKs send an object with "values".
    const exceptions = Array.isArray(event.exception) ? event.exception : event.exception.values;
    expect(exceptions.at(-1).stacktrace.frames.length).toBeGreaterThan(0);
  });
}

for (const platform of ["javascript", "node", "python", "go"]) {
  test(`the steps of the project page work: ${platform}`, async ({ server, database, page }) => {
    const project = await createProject(server, await setUp(server), platform);
    await runDocumentedSteps(platform, dsnFor(project, server), page);
    await until("the event is stored", async () => JSON.stringify(await stored(database)).includes("Failsafe test"));
  });
}

test("sentry-cli sends an event", async ({ server, database }) => {
  const project = await createProject(server, await setUp(server));
  await sendWithCli(dsnFor(project, server), "send-event", "-m", "Backup failed");
  expect(JSON.stringify(await stored(database))).toContain("Backup failed");
});

test("the project page shows the first event from a browser application on another site", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie }, "javascript");
  await page.goto(`${server.url}/projects/${project.slug}`);
  const status = page.getByRole("status");
  await expect(status).toContainText("Waiting for the first event");

  await using app = await serveBrowserApp();
  const shop = await context.newPage();
  await app.open(shop, "crash", dsnFor(project, server));
  // The first page is not reloaded.
  await expect(status).toContainText("The first event arrived on", { timeout: 15_000 });
});

test("both endpoints accept every compression", async ({ server, database }) => {
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  const ids: string[] = [];
  for (const encoding of ["gzip", "deflate", "br", "zstd"]) {
    for (const endpoint of ["envelope", "store"]) {
      const id = newId();
      const body = endpoint === "envelope" ? envelope(id) : `{"event_id":"${id}","message":"Payment failed"}`;
      const response = await post(dsn, compress(encoding, body), { endpoint, headers: { "Content-Encoding": encoding } });
      expect(await response.json()).toEqual({ id });
      ids.push(id);
    }
  }
  expect((await stored(database)).map((event) => event.event_id).sort()).toEqual(ids.sort());
  const broken = await post(dsn, "not compressed", { headers: { "Content-Encoding": "gzip" } });
  expect(broken.status).toBe(400);
});

test("a key works only for its own project", async ({ server, database, page }) => {
  const session = await setUp(server);
  const [one, two] = [await createProject(server, session), await createProject(server, session)].map((p) => new URL(dsnFor(p, server)));
  const send = (key: string, project: string) =>
    fetch(`${server.url}/api/${project}/envelope/${key && `?sentry_key=${key}`}`, { method: "POST", body: envelope(newId()) });
  for (const response of [
    await send(one!.username, two!.pathname.slice(1)),
    await send(newId(), one!.pathname.slice(1)),
    await send("not-a-key", one!.pathname.slice(1)),
    await send("", one!.pathname.slice(1)),
    await send(one!.username, "999999"),
    await send(one!.username, "x"),
  ]) {
    expect(response.status).toBe(403);
  }
  expect(await stored(database)).toEqual([]);
  expect((await send(one!.username, one!.pathname.slice(1))).status).toBe(200);

  // A browser on another site can read the reason, also after a preflight.
  await using app = await serveBrowserApp();
  await page.goto(app.origin);
  const answer = await page.evaluate(async (url) => {
    const response = await fetch(url, { method: "POST", headers: { "X-Sentry-Auth": "Sentry sentry_key=bad" }, body: "{}" });
    return { status: response.status, text: await response.text() };
  }, `${server.url}/api/1/envelope/`);
  expect(answer).toEqual({ status: 403, text: expect.stringContaining("DSN is not valid") });
});

test("a large attachment does not reject the error of its envelope", async ({ server, database }) => {
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  const file = "x\n".repeat(10 << 20); // 20 MB
  const attachment = `{"type":"attachment","length":${file.length},"filename":"dump"}\n${file}\n`;
  const [before, after] = [newId(), newId()];
  const event = (id: string) => `{"type":"event"}\n{"event_id":"${id}","message":"Payment failed"}\n`;
  expect((await post(dsn, `{}\n${attachment}${event(before)}`)).status).toBe(200);
  // The key can be only in the header of the envelope.
  const { pathname, origin } = new URL(dsn);
  const body = gzipSync(`{"dsn":"${dsn}"}\n${event(after)}${attachment}`);
  const response = await fetch(`${origin}/api${pathname}/envelope/`, { method: "POST", headers: { "Content-Encoding": "gzip" }, body });
  expect(await response.json()).toEqual({ id: after });
  expect((await stored(database)).map((event) => event.event_id)).toEqual([before, after]);
});

test("many oversized requests do not exhaust the memory", async () => {
  const database = await Database.create();
  const server = await Server.start(database, { memory: "256m" });
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  const large = (size: number) => envelope(newId(), "x".repeat(size));
  const attached = (size: number) => `${large(1)}{"type":"attachment"}\n${"x".repeat(size)}\n`;
  const zipped = { headers: { "Content-Encoding": "gzip" } };
  // The event has a limit of 1 MB, and the request has one of 200 MB.
  expect((await post(dsn, large(2 << 20))).status).toBe(413);
  expect((await post(dsn, large(2 << 20).split("\n")[2]!, { endpoint: "store" })).status).toBe(413);
  const bomb = gzipSync(attached(201 << 20)); // 200 KB that expand to 201 MB
  expect((await post(dsn, bomb, zipped)).status).toBe(413);

  const event = gzipSync(large(200 << 20));
  const brotli = compress("br", large(20 << 20));
  const statuses = await Promise.all(
    Array.from({ length: 300 }, (_, i) =>
      (i % 10 === 0 ? post(dsn, bomb, zipped) : i % 2 ? post(dsn, event, zipped) : post(dsn, brotli, { headers: { "Content-Encoding": "br" } })).then(
        (response) => response.status,
      ),
    ),
  );
  expect(statuses.filter((status) => status !== 413 && status !== 503)).toEqual([]);
  expect(await stored(database)).toEqual([]);
  // Contents that the server discards need no memory.
  const files = gzipSync(attached(20 << 20));
  expect(new Set(await Promise.all(Array.from({ length: 100 }, () => post(dsn, files, zipped).then((response) => response.status))))).toEqual(new Set([200]));
  expect(await server.state()).toBe("running");
  // The largest event that the limit allows is still accepted.
  expect((await post(dsn, large((1 << 20) - 200))).status).toBe(200);
  await docker("rm", "-f", server.container);
});

test("a killed server loses no accepted event and repeats none, with two replicas", { tag: "@check-7" }, async ({ server, database }) => {
  const second = await Server.start(database);
  const session = await setUp(server);
  const project = await createProject(server, session);
  const replicas = [server, second];
  const accepted: string[] = [];
  let sending = true;
  let failures = 0;

  // Each client repeats an event until a server accepts it. It sends to both
  // replicas at once, so one event also arrives twice at the same time.
  const client = async () => {
    while (sending) {
      const id = newId();
      for (;;) {
        const answers = await Promise.allSettled(
          replicas.map(async (replica) => {
            // The first digit of the ID selects one of 16 issues.
            const response = await post(dsnFor(project, replica), envelope(id, problem(parseInt(id[0]!, 16))));
            await response.arrayBuffer();
            return response.status;
          }),
        );
        if (answers.some((answer) => answer.status === "fulfilled" && answer.value === 200)) break;
        failures++;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      accepted.push(id);
    }
  };
  const clients = Array.from({ length: 16 }, client);
  for (let round = 0; round < 4; round++) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    if (round % 2) {
      await Promise.all(replicas.map((replica) => replica.kill()));
      const before = accepted.length;
      // Everything that a client saw as accepted is stored while no server runs.
      const ids = new Set((await stored(database)).map((event) => event.event_id));
      expect(accepted.slice(0, before).filter((id) => !ids.has(id))).toEqual([]);
      await Promise.all(replicas.map((replica) => replica.restart()));
    } else {
      await second.kill();
      await second.restart();
    }
  }
  sending = false;
  await Promise.all(clients);
  expect(failures).toBeGreaterThan(0);
  expect(accepted.length).toBeGreaterThan(200);
  expect((await stored(database)).map((event) => event.event_id).sort()).toEqual(accepted.sort());
  // Each issue exists once, and counts each event once.
  const issues = await listIssues(server, session);
  const expected = Object.entries(Object.groupBy(accepted, (id) => id[0]!)).map(([digit, ids]) => [problem(parseInt(digit, 16)), ids!.length]);
  expect(issues.map(({ title, event_count }) => [title, event_count]).sort()).toEqual(expected.sort());
  await docker("rm", "-f", second.container);
});

test("the SDK gets no success while PostgreSQL cannot store the event", async () => {
  const postgres = await startPostgres(`paused-${newId().slice(0, 6)}`);
  const database = await Database.create(postgres);
  const server = await Server.start(database);
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  const id = newId();
  expect((await post(dsn, envelope(newId()))).status).toBe(200);

  // The table is locked, so the key is valid but the event cannot be written.
  const lock = database.sql("begin; lock table events in access exclusive mode; select pg_sleep(2); commit");
  await until("the table is locked", async () => (await database.sql("select count(*) from pg_locks where mode = 'AccessExclusiveLock' and relation = 'events'::regclass and granted")) === "1");
  let answered = false;
  const sent = post(dsn, envelope(id)).then((response) => ((answered = true), response));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(answered).toBe(false);
  await lock;
  expect((await sent).status).toBe(200);

  await docker("stop", "-t", "0", postgres);
  const failed = await post(dsn, envelope(newId()));
  expect(failed.status).toBe(503);
  expect(failed.headers.get("retry-after")).toBeTruthy();
  await docker("rm", "-f", "-v", server.container, postgres);
});

test("events are in daily partitions, and an old event is not stored again", async ({ server, database }) => {
  const dsn = dsnFor(await createProject(server, await setUp(server)), server);
  const id = newId();
  expect((await post(dsn, envelope(id))).status).toBe(200);
  const day = await database.sql("select to_char(now() at time zone 'utc', 'YYYYMMDD')");
  expect(await database.sql("select tableoid::regclass from events")).toBe(`events_${day}`);
  // Partitions for the next days exist before they are necessary.
  await expect.poll(() => database.sql("select count(*) from pg_inherits where inhparent = 'events'::regclass")).toBe("8");

  await database.sql(
    "create table events_old partition of events for values from ('2020-01-01') to ('2020-01-02'); update events set day = '2020-01-01'",
  );
  expect((await post(dsn, envelope(id))).status).toBe(200);
  expect(await stored(database)).toHaveLength(1);
});

test("recorded requests of all SDKs keep their event unchanged", async ({ server, database }) => {
  const session = await setUp(server);
  const dsn = dsnFor(await createProject(server, session), server);
  for (const request of await corpus()) {
    expect((await replay(request, dsn)).status, request.name).toBe(200);
  }
  const events = await stored(database);
  const text = JSON.stringify(events);
  for (const part of ["ana@example.com", "Added book", "Checkout failed", "Backup failed"]) expect(text).toContain(part);
});
