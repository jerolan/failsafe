import { envelope, newId, post } from "../corpus.ts";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import type { Page } from "@playwright/test";
import { buildMinifiedApp, type CliVersion, cliVersions, runCli, serveFolder } from "../sdks.ts";
import { docker, image, createProject, createToken, dsnFor, expect, listIssues, logIn, type Project, Server, setUp, test, until } from "../harness.ts";

const scope = ["project:releases"];

interface Frame {
  file: string;
  function: string;
  line: number;
  in_app: boolean;
  before: string[] | null;
  code: string;
  after: string[] | null;
  generated: string;
  problem: string;
}

async function prepare(server: Server) {
  const session = await setUp(server);
  const project = await createProject(server, session);
  const token = await createToken(server, session, scope);
  return { session, project, token };
}

async function run(version: CliVersion, server: Server, token: string, ...args: string[]) {
  const result = await runCli(version, { url: server.url, token, org: "acme", project: "shop" }, ...args);
  expect(result, `${args.join(" ")}: ${result.output}`).toMatchObject({ code: 0 });
  return result.output;
}

/** Opens the application in a browser, where it fails, and returns the frames of its last event. */
async function fail(page: Page, folder: string, server: Server, session: { cookie: string }, project: Project, options: Record<string, string> = {}) {
  const count = async () => (await listIssues(server, session, "status=all")).reduce((sum, { event_count }) => sum + event_count, 0);
  const before = await count();
  await using app = await serveFolder(folder);
  await page.goto(`${app.origin}/?${new URLSearchParams({ dsn: dsnFor(project, server), ...options })}`);
  await until("the event arrives", async () => (await count()) > before);
  return latest(server, session);
}

async function latest(server: Server, session: { cookie: string }) {
  const issues = await listIssues(server, session, "status=all&sort=last_seen");
  const issue = issues[0]!;
  const response = await fetch(`${server.url}/internal/issues/${issue.id}/events/latest`, { headers: { cookie: session.cookie } });
  const event = (await response.json()) as { exceptions: { frames: Frame[] }[] };
  return { issue, frames: event.exceptions[0]!.frames };
}

/** Sends an event with one frame, as the browser SDK does. */
async function send(server: Server, project: Project, frame: Record<string, unknown>, event: Record<string, unknown> = {}, signal?: AbortSignal) {
  const dsn = new URL(dsnFor(project, server));
  const response = await fetch(`${server.url}/api${dsn.pathname}/store/?sentry_key=${dsn.username}`, {
    method: "POST",
    signal,
    body: JSON.stringify({
      platform: "javascript",
      exception: { values: [{ type: "Error", value: randomBytes(8).toString("hex"), stacktrace: { frames: [{ filename: frame.abs_path, function: "a", in_app: true, ...frame }] } }] },
      ...event,
    }),
  });
  expect(response.status).toBe(200);
}

const sha1 = (data: Buffer) => createHash("sha1").update(data).digest("hex");
const api = (server: Server, token: string, path: string, init: RequestInit = {}) =>
  fetch(`${server.url}/api/0/organizations/acme/${path}`, { ...init, headers: { Authorization: `Bearer ${token}` } });

function sendChunk(server: Server, token: string, data: Buffer, name = sha1(data), field = "file_gzip") {
  const form = new FormData();
  form.append(field, new Blob([new Uint8Array(field === "file_gzip" ? gzipSync(data) : data)]), name);
  return api(server, token, "chunk-upload/", { method: "POST", body: form });
}

const assemble = async (server: Server, token: string, body: Record<string, unknown>) => {
  const response = await api(server, token, "artifactbundle/assemble/", { method: "POST", body: JSON.stringify({ projects: ["shop"], ...body }) });
  return { status: response.status, ...((await response.json()) as { state?: string; missingChunks?: string[]; detail?: string }) };
};

test("source links use the original file and line after mapping", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  const token = await createToken(server, { cookie }, scope);
  const folder = await buildMinifiedApp();
  await run("4", server, token, "sourcemaps", "upload", folder);
  const { issue, frames } = await fail(page, folder, server, { cookie }, project);
  const original = frames[0]!;
  expect(original.file).toMatch(/minified\/cart\.ts$/);
  const response = await fetch(`${server.url}/internal/projects/shop/source-links`, {
    method: "POST", headers: { cookie }, body: JSON.stringify({ repository: "shop", url: "https://github.com/acme/shop",
      provider: "GitHub", branch: "main", stack: original.file.slice(0, -7), source: "src" }),
  });
  expect(response.status).toBe(201);
  await page.goto(`${server.url}/issues/${issue.id}`);
  await expect(page.getByRole("link", { name: /cart\.ts:/ }).first()).toHaveAttribute("href", `https://github.com/acme/shop/blob/main/src/cart.ts#L${original.line}`);
  await expect(page.getByRole("link", { name: /app\.min\.js/ })).toHaveCount(0);
});

for (const version of cliVersions) {
  test(`a minified error shows its source code after an upload with sentry-cli ${version}`, { tag: "@check-4" }, async ({ server, page, context }) => {
    const cookie = await logIn(server, context);
    const project = await createProject(server, { cookie });
    const token = await createToken(server, { cookie }, scope);
    const folder = await buildMinifiedApp();
    await run(version, server, token, "sourcemaps", "inject", folder);
    await run(version, server, token, "sourcemaps", "upload", folder);

    const { issue, frames } = await fail(page, folder, server, { cookie }, project);
    const source = (await readFile(join(import.meta.dirname, "../sdks/minified/cart.ts"), "utf8")).split("\n");
    const line = source.findIndex((text) => text.includes("cart.items.length")) + 1;
    expect(frames[0]).toMatchObject({
      file: expect.stringMatching(/minified\/cart\.ts$/), function: "countItems", line, in_app: true, code: source[line - 1],
      before: source.slice(Math.max(0, line - 6), line - 1), problem: "",
    });
    expect(frames[0]!.generated).toMatch(/\/static\/app\.min\.js:\d+:\d+/);

    // The issue list and the page of the issue show the source code, not the minified file.
    await page.goto(`${server.url}/issues`);
    await expect(page.getByRole("row", { name: /countItems/ })).toContainText("cart.ts");
    await page.goto(`${server.url}/issues/${issue.id}`);
    await expect(page.getByLabel("Source code").locator("mark").first()).toHaveText(source[line - 1]!);
    await expect(page.getByText(/cart\.ts:\d+/).first()).toBeVisible();
    await expect(page.getByText(/app\.min\.js:\d+:\d+/).first()).toBeVisible();
  });

  test(`sentry-cli ${version} uploads files for a release and a dist`, async ({ server, page }) => {
    const { session, project, token } = await prepare(server);
    const folder = await buildMinifiedApp();
    // Version 4 adds debug IDs in each upload, and they need no release.
    const exact = version === "4" ? ["--no-rewrite"] : [];
    await run(version, server, token, "sourcemaps", "upload", "--release", "web@1", "--dist", "7", ...exact, folder);
    const found = await fail(page, folder, server, session, project, { release: "web@1", dist: "7" });
    expect(found.frames[0]).toMatchObject({ function: "countItems", file: expect.stringContaining("cart.ts") });

    const otherDist = await fail(page, folder, server, session, project, { release: "web@1", dist: "8" });
    expect(otherDist.frames[0]!.problem).toContain("only for a different dist");
    expect(otherDist.frames[0]!.file).toContain("app.min.js");
    const otherRelease = await fail(page, folder, server, session, project, { release: "web@2" });
    expect(otherRelease.frames[0]!.problem).toContain("Release web@2 has no source map");
  });
}

test("a large upload arrives in parts, and all replicas can use it", async ({ server, database, page }) => {
  const replica = await Server.start(database);
  const { session, project, token } = await prepare(server);
  const folder = await buildMinifiedApp();
  // Random text does not get much smaller, so the upload needs several parts.
  await writeFile(join(folder, "static/large.min.js"), `// ${randomBytes(9 << 20).toString("base64")}\n`);
  await run("2", server, token, "sourcemaps", "inject", folder);
  await run("2", server, token, "sourcemaps", "upload", folder);
  expect(Number(await database.sql("select count(*) from upload_chunks"))).toBeGreaterThan(1);
  const { frames } = await fail(page, folder, replica, session, project);
  expect(frames[0]).toMatchObject({ function: "countItems" });
  // An equal upload does not store its files again.
  const files = await database.sql("select count(*) from source_files");
  await run("2", server, token, "sourcemaps", "upload", folder);
  expect(await database.sql("select count(*) from source_files")).toBe(files);
});

test("parallel builds and a server that stops leave only complete uploads", async ({ server, database }) => {
  const replica = await Server.start(database);
  const { token } = await prepare(server);
  const folder = await buildMinifiedApp();
  const upload = (to: Server) => runCli("2", { url: to.url, token, org: "acme", project: "shop" }, "sourcemaps", "upload", "--release", "web@1", folder);
  const stored = () => database.sql("select (select count(*) from project_sources) || ' ' || (select count(*) from source_files)");
  // The same version often builds for several platforms at the same time.
  const results = await Promise.all([server, replica, server, replica, server, replica].map(upload));
  for (const { code, output } of results) expect(code, output).toBe(0);
  const complete = await stored();
  expect(Number(complete.split(" ")[0])).toBeGreaterThanOrEqual(2);

  await replica.kill();
  // Many files need some time to store, and each stop hits another moment.
  await Promise.all(Array.from({ length: 1500 }, (_, i) => writeFile(join(folder, `static/part-${i}.js`), `// ${randomBytes(2000).toString("hex")}\n`)));
  let stopped = 0;
  for (const delay of [300, 600, 900, 1200, 1500]) {
    const running = upload(server);
    await sleep(delay);
    await server.kill();
    if ((await running).code !== 0) stopped++;
    const names = Number((await stored()).split(" ")[0]);
    if (names !== Number(complete.split(" ")[0])) expect(names).toBeGreaterThanOrEqual(1500);
    await server.restart();
  }
  expect(stopped).toBeGreaterThan(0);
  const { code, output } = await upload(server);
  expect(code, output).toBe(0);
  expect(Number((await stored()).split(" ")[0])).toBeGreaterThanOrEqual(1500);
});

test("events are stored if the browser closes the page before the answer", async ({ server, database }) => {
  const { session, project } = await prepare(server);
  // The search for the source code waits for this lock.
  const slow = database.sql("begin; lock table project_sources; select pg_sleep(2); commit");
  await sleep(500);
  const page = new AbortController();
  const answers = Array.from({ length: 12 }, () =>
    send(server, project, { abs_path: "https://e.com/app.js", lineno: 1, colno: 9 }, { release: "web@1" }, page.signal));
  await sleep(500);
  page.abort();
  for (const answer of await Promise.allSettled(answers)) expect(answer.status).toBe("rejected");
  await slow;
  await until("all events arrive", async () => (await listIssues(server, session))[0]?.event_count === 12);
  expect(await listIssues(server, session)).toHaveLength(1);
});

test("the largest source maps do not stop a server with 512 MB", { tag: "@alone" }, async ({ database }) => {
  test.setTimeout(90_000);
  const server = await Server.start(database, { memory: "512m" });
  const { session, project, token } = await prepare(server);
  const folder = await buildMinifiedApp();
  // Each map is almost 64 MB and has 9 million places.
  const mappings = "AAAAA" + (";" + Array.from({ length: 999 }, (_, i) => (i % 2 ? "CAAC" : "IAAIA")).join(",")).repeat(9000);
  for (const i of [1, 2, 3]) {
    await writeFile(join(folder, `static/big${i}.js`), `function a(){}\n//# sourceMappingURL=big${i}.js.map\n`);
    await writeFile(join(folder, `static/big${i}.js.map`), JSON.stringify({ version: 3, sources: [`big${i}.ts`], sourcesContent: ["x\n".repeat(5_000_000)], names: ["n"], mappings }));
  }
  await Promise.all(["1", "2", "3"].map((release) => run("2", server, token, "sourcemaps", "upload", "--release", release, folder)));
  await Promise.all([1, 2, 3].map((i) => send(server, project, { abs_path: `https://e.com/static/big${i}.js`, lineno: 5000, colno: 900 }, { release: "1" })));
  const issues = await listIssues(server, session);
  expect(issues.map(({ culprit }) => /big\d\.ts/.exec(culprit)?.[0]).sort()).toEqual(["big1.ts", "big2.ts", "big3.ts"]);
});

test("an event without a usable source map stays readable and shows the reason", async ({ server, page, context }) => {
  const cookie = await logIn(server, context);
  const session = { cookie };
  const project = await createProject(server, session);
  const token = await createToken(server, session, scope);
  const folder = await buildMinifiedApp();

  const missing = await fail(page, folder, server, session, project);
  expect(missing.frames[0]).toMatchObject({ file: expect.stringContaining("app.min.js"), problem: expect.stringContaining("no debug ID"), generated: "" });

  await run("2", server, token, "sourcemaps", "inject", folder);
  const unknown = await fail(page, folder, server, session, project);
  expect(unknown.frames[0]!.problem).toMatch(/No uploaded source map has the debug ID [0-9a-f-]{36}/);
  await page.goto(`${server.url}/issues/${unknown.issue.id}`);
  await expect(page.getByText(/No uploaded source map has the debug ID/).first()).toBeVisible();
  await expect(page.getByText(/app\.min\.js:\d+:\d+/).first()).toBeVisible();

  const map = join(folder, "static/app.min.js.map");
  const content = JSON.parse(await readFile(map, "utf8"));
  await writeFile(map, JSON.stringify({ ...content, mappings: "!!!" }));
  await run("2", server, token, "sourcemaps", "upload", "--no-rewrite", folder);
  const invalid = await fail(page, folder, server, session, project);
  expect(invalid.frames[0]).toMatchObject({ file: expect.stringContaining("app.min.js"), problem: expect.stringContaining("is not valid: its mappings are not valid") });

  // A new upload with the same debug ID replaces the wrong file.
  await writeFile(map, JSON.stringify(content));
  await run("2", server, token, "sourcemaps", "upload", folder);
  const fixed = await fail(page, folder, server, session, project);
  expect(fixed.issue.id).not.toBe(invalid.issue.id);
  const original = await fetch(`${server.url}/internal/issues/${invalid.issue.id}/events/latest`, { headers: { cookie: session.cookie } });
  expect((await original.json()).exceptions[0].frames[0].problem).toContain("is not valid");
  expect(fixed.frames[0]).toMatchObject({ function: "countItems", problem: "" });
});

test("events that need no source map show no reason", async ({ server }) => {
  const { session, project } = await prepare(server);
  await send(server, project, { abs_path: "/srv/app/cart.js", lineno: 12, colno: 8 }, { platform: "node", release: "api@1" });
  expect((await latest(server, session)).frames[0]).toMatchObject({ file: "/srv/app/cart.js", problem: "", generated: "" });
});

test("files with equal names need the address of the frame", async ({ server, page }) => {
  const { session, project, token } = await prepare(server);
  const one = await buildMinifiedApp();
  await run("2", server, token, "sourcemaps", "upload", "--release", "web@1", "--url-prefix", "~/admin", one);
  await run("2", server, token, "sourcemaps", "upload", "--release", "web@1", "--url-prefix", "~/shop", one);
  await send(server, project, { abs_path: "https://example.com/shop/static/app.min.js?v=2", lineno: 1, colno: 1 }, { release: "web@1" });
  expect((await latest(server, session)).frames[0]!.problem).not.toContain("more than one file");
  await send(server, project, { abs_path: "https://example.com/other/app.min.js", lineno: 1, colno: 1 }, { release: "web@1" });
  expect((await latest(server, session)).frames[0]!.problem).toContain("more than one file with the name app.min.js");
  await page.close();
});

test("uploads have limits, and a wrong upload gets a clear answer", async ({ database }) => {
  const server = await Server.start(database, { memory: "512m" });
  const { token, session } = await prepare(server);
  const settings = (await (await api(server, token, "chunk-upload/")).json()) as { chunkSize: number; maxFileSize: number };

  const chunk = randomBytes(1000);
  expect((await sendChunk(server, token, chunk, sha1(Buffer.from("other")))).status).toBe(400);
  expect((await sendChunk(server, token, chunk, sha1(chunk), "other")).status).toBe(400);
  expect((await api(server, token, "chunk-upload/", { method: "POST", body: "text" })).status).toBe(400);
  // A small request can have a very large content.
  expect((await sendChunk(server, token, Buffer.alloc(settings.chunkSize + 1))).status).toBe(413);
  expect((await sendChunk(server, token, randomBytes(settings.chunkSize + (1 << 20)), "x", "file")).status).toBe(413);

  expect(await assemble(server, token, { checksum: sha1(chunk), chunks: [sha1(chunk)] })).toMatchObject({ status: 200, state: "not_found", missingChunks: [sha1(chunk)] });
  expect((await sendChunk(server, token, chunk, sha1(chunk), "file")).status).toBe(200);
  expect(await assemble(server, token, { checksum: sha1(chunk), chunks: [sha1(chunk)] })).toMatchObject({ status: 200, state: "error", detail: expect.stringContaining("not a complete ZIP file") });
  expect(await assemble(server, token, { checksum: sha1(Buffer.from("x")), chunks: [sha1(chunk)] })).toMatchObject({ state: "error", detail: expect.stringContaining("checksum") });
  const many = Array(Math.ceil(settings.maxFileSize / settings.chunkSize) + 1).fill(sha1(chunk));
  expect((await assemble(server, token, { checksum: sha1(chunk), chunks: many })).status).toBe(400);
  expect((await assemble(server, token, { checksum: sha1(chunk), chunks: ["zz"] })).status).toBe(400);
  expect((await assemble(server, token, { checksum: sha1(chunk), chunks: [sha1(chunk)], projects: ["missing"] })).status).toBe(400);

  // Other tokens and organizations have no access.
  const reader = await createToken(server, session, ["org:read", "project:read"]);
  expect((await sendChunk(server, reader, chunk)).status).toBe(403);
  expect((await assemble(server, reader, { checksum: sha1(chunk), chunks: [sha1(chunk)] })).status).toBe(403);
  expect((await fetch(`${server.url}/api/0/organizations/other/chunk-upload/`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(404);
  expect(await server.state()).toBe("running");
});

// Keep the seed on the published API. Add new kinds of data here once published.
async function seedUpgrade(old: Server) {
  const { session, project, token } = await prepare(old);
  const other = await createProject(old, session, "go", "Worker");
  const headers = { cookie: session.cookie, "Content-Type": "application/json" };
  for (const status of ["ignored", "resolved"]) {
    expect((await post(dsnFor(other, old), envelope(newId(), status))).status).toBe(200);
    const issue = (await listIssues(old, session)).find(i => i.title === status)!;
    expect((await fetch(`${old.url}/internal/issues`, { headers, method: "PATCH", body: JSON.stringify({ ids: [issue.id], status }) })).status).toBe(204);
  }
  const rule = { project: other.slug, name: "Worker failures", quantity: 100, minutes: 5, recipients: [{ kind: "webhook", address: "https://example.com/hook" }] };
  expect((await fetch(`${old.url}/internal/alert-rules`, { headers, method: "POST", body: JSON.stringify(rule) })).status).toBe(201);
  const folder = await buildMinifiedApp();
  await run("2", old, token, "releases", "new", "web@1");
  await run("2", old, token, "sourcemaps", "upload", "--release", "web@1", folder);
  return { session, project, token, folder, other, headers, issues: await listIssues(old, session, "status=all") };
}

test("upgrade the published image with its data", async ({ database, page }) => {
  const published = process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:main";
  const version = (tag: string) => docker("run", "--rm", tag, "version");
  const previous = await version(published).catch(error => { throw new Error(`Cannot start published image ${published}: ${error}`); });
  expect(await version(image()), `Candidate and published image both report ${previous}; select an earlier FAILSAFE_PUBLISHED_IMAGE`).not.toBe(previous);
  const old = await Server.start(database, { image: published });
  const { session, project, token, folder, other, headers, issues } = await seedUpgrade(old);
  expect(issues.map(i => i.status).sort()).toEqual(["ignored", "resolved"]);
  const before = await (await fetch(`${old.url}/internal/projects`, { headers })).json();
  const current = await Server.start(database);
  // New fields can appear, but no old one changes. A project from before the
  // scrubbing settings keeps its events as they are.
  const scrubbing = { dataScrubber: false, scrubEmails: false, scrubIPAddresses: false };
  expect(await (await fetch(`${current.url}/internal/projects`, { headers })).json())
    .toMatchObject(before.map((project: object) => ({ ...scrubbing, ...project })));
  expect(await (await fetch(`${current.url}/internal/alert-rules`, { headers })).json()).toMatchObject([
    { name: "Worker failures", quantity: 100, minutes: 5, project: { slug: other.slug }, recipients: [{ address: "https://example.com/hook" }] },
  ]);
  expect(await (await api(current, token, "releases/web@1/")).json()).toMatchObject({ version: "web@1", projects: [{ slug: project.slug }] });
  await Promise.all([old, current].map(async server => {
    for (let i = 0; i < 5; i++) expect((await post(dsnFor(other, server), envelope(newId()))).status).toBe(200);
  }));
  await old.kill();
  const found = await fail(page, folder, current, session, project, { release: "web@1" });
  expect(found.frames[0]).toMatchObject({ function: "countItems", file: expect.stringContaining("cart.ts") });
  const after = await listIssues(current, session, "status=all");
  // A grouping change can split recurring errors once. Preserve historical issues
  // and count every accepted event across both groups.
  for (const { id, title, status, event_count } of issues) {
    expect(after.find(i => i.id === id)).toMatchObject({ title, status, event_count });
    expect((await fetch(`${current.url}/internal/issues/${id}/events/latest`, { headers })).ok).toBe(true);
  }
  expect(after.reduce((total, i) => total + i.event_count, 0)).toBe(13);
});

test("deleting a project removes private releases and maps but keeps shared releases", async ({ server, database }) => {
  const { session, token } = await prepare(server);
  const other = await createProject(server, session, "go", "Worker");
  const headers = { cookie: session.cookie };
  const folder = await buildMinifiedApp();
  await run("2", server, token, "sourcemaps", "upload", "--release", "private", folder);
  expect(Number(await database.sql("select count(*) from project_sources where release_id is not null"))).toBeGreaterThan(0);
  expect((await api(server, token, "releases/", { method: "POST", body: JSON.stringify({ version: "shared", projects: ["shop", other.slug] }) })).status).toBe(201);
  for (const version of ["private", "shared"]) {
    expect((await api(server, token, `releases/${version}/`, { method: "PUT", body: JSON.stringify({ commits: [{ id: "abc" }] }) })).status).toBe(200);
    expect((await api(server, token, `releases/${version}/deploys/`, { method: "POST", body: JSON.stringify({ environment: "production" }) })).status).toBe(201);
  }
  const rule = { project: "shop", name: "Errors", quantity: 1, minutes: 1, recipients: [{ kind: "webhook", address: "https://example.com/hook" }] };
  const rules = `${server.url}/internal/alert-rules`;
  expect((await fetch(rules, { headers, method: "POST", body: JSON.stringify(rule) })).status).toBe(201);
  const remove = (name: string) => fetch(`${server.url}/internal/projects/shop`, { headers, method: "DELETE", body: JSON.stringify({ name }) });
  expect((await remove("Wrong")).status).toBe(400);
  expect((await remove("Shop")).status).toBe(204);
  expect(await (await fetch(rules, { headers })).json()).toEqual([]);
  expect((await api(server, token, "releases/private/")).status).toBe(404);
  expect(await (await api(server, token, "releases/")).json()).toMatchObject([{ version: "shared", projects: [{ slug: other.slug }] }]);
  await until("the deleted project is gone", async () => (await database.sql("select count(*) from projects")) === "1");
  for (const table of ["alert_rules", "alert_recipients", "project_sources", "source_files"]) {
    expect(await database.sql(`select count(*) from ${table}`), table).toBe("0");
  }
  expect(await database.sql("select version from releases")).toBe("shared");
  for (const table of ["deploys", "release_commits", "release_heads"]) {
    expect(await database.sql(`select version from ${table} join releases on release_id = releases.id`)).toBe("shared");
  }
});

test("deleting the last release name removes its blob, while another release still resolves shared files", async ({ server, database, page }) => {
  const { session, token, project } = await prepare(server);
  const folder = await buildMinifiedApp();
  for (const version of ["first", "second"]) {
    await run("2", server, token, "sourcemaps", "upload", "--release", version, folder);
  }
  const files = async (version: string) => (await api(server, token, `releases/${version}/files/`)).json() as Promise<{ id: string; name: string }[]>;
  const first = await files("first");
  expect(first.length).toBeGreaterThan(1);
  for (const version of ["first", "second"]) {
    const list = await files(version);
    expect(list.map(f => f.name)).toEqual(first.map(f => f.name));
    for (const file of list) {
      const path = `releases/${version}/files/${file.id}/`;
      expect(await (await api(server, token, path)).json()).toMatchObject({ name: file.name });
      expect((await api(server, token, path, { method: "DELETE" })).status).toBe(204);
      expect((await api(server, token, path)).status).toBe(404);
    }
    expect(await files(version)).toEqual([]);
    if (version === "first") {
      const found = await fail(page, folder, server, session, project, { release: "second" });
      expect(found.frames[0]).toMatchObject({ function: "countItems", file: expect.stringContaining("cart.ts") });
    }
  }
  expect(await database.sql("select count(*) from source_files")).toBe("0");
});

test("an upload keeps files that a member or a project deletion removes elsewhere at the same time", async ({ server, database }) => {
  const { session, token } = await prepare(server);
  const other = await createProject(server, session, "go", "Worker");
  const folder = await buildMinifiedApp();
  const last = join(folder, "static/zzz.js");
  await writeFile(last, "// old\n");
  const upload = (project: string, version: string) =>
    runCli("2", { url: server.url, token, org: "acme", project }, "sourcemaps", "upload", "--release", version, folder);
  const files = async (version: string) => (await api(server, token, `releases/${version}/files/`)).json() as Promise<{ id: string; name: string }[]>;
  const waits = (query: string) => until(`a wait of ${query}`, async () =>
    (await database.sql(`select count(*) from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%${query}%' and pid <> pg_backend_pid()`)) !== "0");
  const hold = (name: string, lock: string) => {
    const held = database.sql(`begin; set application_name = '${name}'; ${lock}; select pg_sleep(60); rollback`).catch(() => undefined);
    return async () => {
      await database.sql(`select pg_terminate_backend(pid) from pg_stat_activity where application_name = '${name}'`);
      await held;
    };
  };
  expect((await upload("shop", "first")).code).toBe(0);
  const names = (await files("first")).map(f => f.name);
  expect(names.length).toBeGreaterThan(2);

  // The files are stored, but their names are not, when the last use goes away.
  const release = hold("hold_releases", "lock table releases in share mode");
  await until("the lock", async () => (await database.sql("select count(*) from pg_stat_activity where application_name = 'hold_releases' and query like '%pg_sleep%'")) === "1");
  let running = upload(other.slug, "second");
  await waits("insert into releases");
  for (const file of await files("first")) {
    expect((await api(server, token, `releases/first/files/${file.id}/`, { method: "DELETE" })).status).toBe(204);
  }
  await release();
  let result = await running;
  expect(result.code, result.output).toBe(0);
  expect((await files("second")).map(f => f.name)).toEqual(names);

  // The names are written, but not visible, when the deletion looks for them.
  await database.sql("delete from project_sources; delete from source_files");
  expect((await upload("shop", "first")).code).toBe(0);
  const only = await mkdtemp(join(tmpdir(), "failsafe-last-"));
  await mkdir(join(only, "static"));
  await writeFile(join(only, "static/zzz.js"), "// another\n");
  result = await runCli("2", { url: server.url, token, org: "acme", project: other.slug }, "sourcemaps", "upload", "--release", "third", only);
  expect(result.code, result.output).toBe(0);
  // The deletion waits 200 ms at most, so the lock must end inside PostgreSQL.
  const held = database.sql(`begin; set application_name = 'hold_name';
    select from project_sources where name like '%zzz.js' and release_id = (select id from releases where version = 'third') for update;
    do $$ begin
      for i in 1..6000 loop
        perform pg_stat_clear_snapshot();
        exit when exists (select from pg_stat_activity where wait_event_type = 'Lock' and query like '%source_files%' and pid <> pg_backend_pid());
        perform pg_sleep(0.01);
      end loop;
    end $$; commit`);
  await until("the lock", async () => (await database.sql("select count(*) from pg_stat_activity where application_name = 'hold_name' and wait_event = 'PgSleep'")) === "1");
  running = upload(other.slug, "third");
  await waits("insert into project_sources");
  expect((await fetch(`${server.url}/internal/projects/shop`, { headers: { cookie: session.cookie }, method: "DELETE", body: JSON.stringify({ name: "Shop" }) })).status).toBe(204);
  await held;
  result = await running;
  expect(result.code, result.output).toBe(0);
  await until("the deleted project is gone", async () => (await database.sql("select count(*) from projects")) === "1");
  expect((await files("third")).map(f => f.name)).toEqual(names);
});

for (const debug of [true, false]) test(`independent uploads by project: ${debug ? "debug ID" : "release"}`, async ({ server, page, database }) => {
  const { session, project, token } = await prepare(server);
  const other = await createProject(server, session, "", "Worker");
  const folder = await buildMinifiedApp();
  if (debug) await run("2", server, token, "sourcemaps", "inject", folder);
  const upload = async (slug: string) => {
    const result = await runCli("2", { url: server.url, token, org: "acme", project: slug }, "sourcemaps", "upload", ...debug ? [] : ["--release", "1.0.0"], folder);
    expect(result.code, result.output).toBe(0);
  };
  if (debug) await upload("shop");
  else {
    const both = await runCli("2", { url: server.url, token, org: "acme" }, "sourcemaps", "upload", "-p", "shop", "-p", "worker", "--release", "1.0.0", folder);
    expect(both.code, both.output).toBe(0);
    expect((await fail(page, folder, server, session, other, { release: "1.0.0" })).frames[0]!.file).toContain("cart.ts");
  }
  const path = "releases/1.0.0/files/";
  const files = async () => (await api(server, token, path)).json() as Promise<{ id: string }[]>;
  const original = debug ? [] : await files();
  const map = join(folder, "static/app.min.js.map");
  await writeFile(map, (await readFile(map, "utf8")).replaceAll("cart.ts", "worker.ts"));
  await database.sql("update organizations set open_membership=false; update members set role='member'; delete from team_projects where project_id=1");
  await upload("worker");
  await database.sql("update members set role='owner'");
  const resolve = async (p: Project) => (await fail(page, folder, server, session, p, { release: "1.0.0" })).frames[0]!.file;
  expect(await resolve(project)).toContain("cart.ts");
  expect(await resolve(other)).toContain("worker.ts");
  if (debug) {
    expect((await fetch(server.url + "/internal/projects/worker", { headers: session, method: "DELETE", body: JSON.stringify({ name: "Worker" }) })).status).toBe(204);
    await until("worker is gone", async () => (await database.sql("select count(*) from projects")) === "1");
    expect(await resolve(project)).toContain("cart.ts");
    expect(await database.sql("select count(*) from source_files f where not exists(select from project_sources where file_id=f.id)")).toBe("0");
  }
  if (!debug) {
    await database.sql("update organizations set open_membership=false; update members set role='member'; delete from team_projects where project_id=1");
    const mine = await files();
    expect(mine.length).toBeGreaterThan(0);
    for (const { id } of original) expect((await api(server, token, path + id + "/", { method: "DELETE" })).status).toBe(404);
    for (const { id } of mine) expect((await api(server, token, path + id + "/", { method: "DELETE" })).status).toBe(204);
    await database.sql("update members set role='owner'");
    expect(await resolve(project)).toContain("cart.ts");
  }
});

test("independent uploads: a version of a hidden project accepts files, but no change of its data", async ({ database, page }) => {
  // The last version before teams.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:e81b3e86706f8b2caa1757c3b783f6ac7c37f8c0" });
  const { session, token, project } = await prepare(old);
  const worker = await createProject(old, session, "", "Worker");
  const folder = await buildMinifiedApp();
  await run("2", old, token, "sourcemaps", "upload", "--release", "common", folder);
  const server = await Server.start(database);
  await run("2", old, token, "sourcemaps", "upload", "--release", "common", folder);
  await database.sql("update organizations set open_membership=false; update members set role='member'; delete from team_projects where project_id=1");
  const response = await api(server, token, "releases/", { method: "POST", body: JSON.stringify({ version: "common", projects: ["worker"], ref: "worker-only" }) });
  expect(response.status).toBe(400);
  expect(JSON.stringify(await response.json())).not.toContain("shop");
  const inProject = await fetch(server.url + "/api/0/projects/acme/worker/releases/", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ version: "common" }) });
  expect(inProject.status).toBe(400);
  expect((await api(server, token, "releases/common/")).status).toBe(404);
  // An event of the project adds it to the version, but gives it no files.
  expect((await fail(page, folder, server, session, worker, { release: "common" })).frames[0]!.file).toContain("app.min.js");
  expect(await (await api(server, token, "releases/common/files/")).json()).toEqual([]);
  for (const method of ["PUT", "DELETE"]) {
    expect((await api(server, token, "releases/common/", { method, body: JSON.stringify({ ref: "other" }) })).status).toBe(404);
  }
  const map = join(folder, "static/app.min.js.map");
  await writeFile(map, (await readFile(map, "utf8")).replaceAll("cart.ts", "worker.ts"));
  const upload = await runCli("2", { url: server.url, token, org: "acme", project: "worker" }, "sourcemaps", "upload", "--release", "common", folder);
  expect(upload.code, upload.output).toBe(0);
  await database.sql("update members set role='owner'");
  expect((await fail(page, folder, server, session, project, { release: "common" })).frames[0]!.file).toContain("cart.ts");
});

test("independent uploads: warn before disabling legacy debug IDs", async ({ database, page, context }) => {
  // The last version before teams.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:e81b3e86706f8b2caa1757c3b783f6ac7c37f8c0" });
  const cookie = await logIn(old, context);
  await createProject(old, { cookie });
  const token = await createToken(old, { cookie }, scope);
  const current = await Server.start(database);
  await page.goto(current.url + "/organizations/acme/organization");
  await expect(page.getByLabel(/Open membership/)).toBeVisible();
  const warning = page.getByText(/re-upload.*debug ID/i);
  await expect(warning).toHaveCount(0);
  const folder = await buildMinifiedApp();
  await run("4", old, token, "sourcemaps", "upload", folder);
  await page.reload();
  await expect(warning).toBeVisible();
});
