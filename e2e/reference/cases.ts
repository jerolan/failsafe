// Requests at the limits of the protocol. `reference.ts record` stores how
// GlitchTip answers, and the tests compare Failsafe with it.
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { compress, corpus, replay, newId, post } from "../corpus.ts";
import { built, runCli } from "../sdks.ts";

export interface Case {
  name: string;
  /** Sends the requests and returns the HTTP status of the last one. */
  send: (dsn: string, otherDsn: string) => Promise<number>;
}

const id = (n: number) => n.toString(16).padStart(32, "a");
const event = (n: number, extra = "") => `{"event_id":"${id(n)}","message":"Case ${n}","platform":"other"${extra}}`;
const item = (payload: string, type = "event", extra = "") => `{"type":"${type}"${extra}}\n${payload}\n`;

interface Raw {
  body?: string | Buffer;
  endpoint?: string;
  method?: string;
  headers?: Record<string, string>;
  query?: string;
  slash?: string;
  repeat?: number;
}

const raw = (name: string, options: Raw | ((dsn: URL, other: URL) => Raw)): Case => ({
  name,
  send: async (dsn, otherDsn) => {
    const url = new URL(dsn);
    const o = typeof options === "function" ? options(url, new URL(otherDsn)) : options;
    let status = 0;
    for (let i = 0; i < (o.repeat ?? 1); i++) {
      const response = await fetch(`${url.origin}/api${url.pathname}/${o.endpoint ?? "envelope"}${o.slash ?? "/"}${o.query ?? `?sentry_key=${url.username}`}`, {
        method: o.method ?? "POST",
        headers: o.headers,
        body: typeof o.body === "string" || !o.body ? o.body : new Uint8Array(o.body),
      });
      await response.arrayBuffer();
      status = response.status;
    }
    return status;
  },
});

const frames = '"stacktrace":{"frames":[{"module":"app.cart","filename":"cart.py","function":"load","in_app":true},{"module":"lib.http","filename":"http.py","function":"send","in_app":false}]}';
const error = (type: string, value: string, extra = "") => `{"type":"${type}","value":"${value}"${extra}}`;
const failed = (exceptions: string, extra = "") => `{"platform":"python","exception":{"values":[${exceptions}]}${extra}}`;
const bad = failed(error("ValueError", "Bad cart", `,${frames}`));

/** Sends events to one project, to see which ones share an issue. */
let next = 1000;
const group = (name: string, ...events: string[]): Case => {
  const items = events.map((text) => item(text.replace("{", `{"event_id":"${id(next++)}"${text === "{}" ? "" : ","}`)));
  return {
    name: `group: ${name}`,
    // GlitchTip processes one envelope at a time, so the first event always names the issue.
    send: raw(name, { body: `{}\n${items.join("")}` }).send,
  };
};

const grouping = [
  group("equal errors", bad, bad),
  group("different text", bad, bad.replace("Bad cart", "Bad order")),
  group("different type", bad, bad.replace("ValueError", "TypeError")),
  group("different function of the application", bad, bad.replace("load", "save")),
  group("different function of a library", bad, bad.replace("send", "receive")),
  group("different transaction", bad.replace("{", '{"transaction":"/a",'), bad.replace("{", '{"transaction":"/b",')),
  group("other data", bad, bad.replace("{", '{"release":"2.0","level":"fatal","user":{"id":"7"},')),
  group("fingerprint joins", ...["Bad cart", "Bad order"].map((text) => bad.replace("Bad cart", text).replace("{", '{"fingerprint":["cart"],'))),
  group("fingerprint splits", ...["a", "b"].map((part) => bad.replace("{", `{"fingerprint":["${part}"],`))),
  group("default fingerprint", bad, bad.replace("{", '{"fingerprint":["{{ default }}"],')),
  group("default fingerprint without spaces", bad, bad.replace("{", '{"fingerprint":["{{default}}"],')),
  group("default fingerprint and more", bad, ...["a", "b"].map((part) => bad.replace("{", `{"fingerprint":["{{ default }}","${part}"],`))),
  group("default fingerprint and more, different errors", ...["Bad cart", "Bad order"].map((text) => bad.replace("Bad cart", text).replace("{", '{"fingerprint":["{{ default }}","a"],'))),
  group("fingerprint parts that join to equal text", bad.replace("{", '{"fingerprint":["ab","c"],'), bad.replace("{", '{"fingerprint":["a","bc"],')),
  group("fingerprint with a number", bad.replace("{", '{"fingerprint":[404],'), bad.replace("{", '{"fingerprint":["404"],')),
  group("empty fingerprint", bad, bad.replace("{", '{"fingerprint":[],')),
  group("chained errors", failed(`${error("KeyError", "a")},${error("ValueError", "Bad cart", `,${frames}`)}`)),
  group("error with more than one line", failed(error("ValueError", "Line 1\\nLine 2"))),
  group("long error", failed(error("ValueError", "ñ".repeat(300)))),
  group("error without a value", failed('{"type":"ValueError"}')),
  group("error without a type", failed('{"value":"Bad cart"}')),
  group("javascript error", '{"platform":"javascript","exception":{"values":[{"type":"TypeError","value":"x is not a function","stacktrace":{"frames":[{"filename":"/app.js","function":"run","in_app":true}]}}]}}'),
  group("synthetic error", failed(error("Error", "Stock is low", `,"mechanism":{"type":"generic","synthetic":true},${frames}`))),
  group("synthetic error without a value", failed(`{"type":"Error","mechanism":{"type":"generic","synthetic":true},${frames}}`)),
  group("stack trace only in the thread", '{"platform":"go","exception":[{"type":"Error","value":"x"}],"threads":{"values":[{"id":"1","current":true,"crashed":true,' + frames + "}]}}"),
  group("messages with different levels", '{"message":"Stock is low","level":"warning"}', '{"message":"Stock is low","level":"info"}'),
  group("message with parameters", '{"logentry":{"message":"%s has %d","params":["Shop",3]}}', '{"logentry":{"message":"%s has %d","params":["Shop",4]}}'),
  group("formatted message", '{"logentry":{"formatted":"Shop has 3","message":"%s has %d","params":["Shop",3]}}'),
  group("message with more than one line", '{"message":"Line 1\\nLine 2"}'),
  group("message with a URL", '{"message":"Stock is low","request":{"url":"https://shop.example/cart"}}'),
  group("message and error with equal text", '{"message":"ValueError: Bad cart"}', failed(error("ValueError", "Bad cart"))),
  group("empty exception", '{"exception":{"values":[]},"message":"Stock is low"}'),
  group("unknown level", '{"message":"Stock is low","level":"loud"}'),
];

export async function cases(): Promise<Case[]> {
  const recorded = Map.groupBy(await corpus(), ({ name }) => name.replace(/-\d+$/, ""));
  return [
    ...[...recorded].map(([name, requests]) => ({
      name: `sdk ${name}`,
      send: async (dsn: string) => {
        let status = 0;
        for (const request of requests) {
          const response = await replay(request, dsn);
          await response.arrayBuffer();
          status = Math.max(status, response.status);
        }
        return status;
      },
    })),
    raw("envelope", { body: `{}\n${item(event(1))}` }),
    raw("envelope without a final slash", { body: `{}\n${item(event(2))}`, slash: "" }),
    raw("store", { endpoint: "store", body: event(3) }),
    raw("the same event twice", { body: `{}\n${item(event(4))}`, repeat: 2 }),
    raw("two events in one envelope", { body: `{}\n${item(event(5))}${item(event(6))}` }),
    raw("event id only in the envelope", { body: `{"event_id":"${id(7)}"}\n${item('{"message":"Case 7"}')}` }),
    raw("no event id", { body: `{}\n${item('{"message":"Case 8"}')}` }),
    raw("event id with dashes", { body: `{}\n${item('{"event_id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","message":"Case 9"}')}` }),
    raw("event id is not valid", { body: `{}\n${item('{"event_id":"zz","message":"Case 10"}')}` }),
    raw("empty event", { body: `{}\n${item("{}")}` }),
    raw("empty store event", { endpoint: "store", body: "{}" }),
    raw("unsupported items around an event", {
    body: `{}\n${["transaction", "session", "sessions", "client_report", "user_report", "attachment", "check_in", "log", "span", "replay_event", "statsd"]
      .map((type) => item("{}", type)).join("")}${item(event(90))}${item("{}", "session")}`,
  }),
  raw("only unsupported items", { body: `{}\n${item("{}", "session")}${item("{}", "client_report")}` }),
  raw("unknown item before an event", { body: `{}\n${item("{}", "future_type")}${item(event(11))}` }),
    raw("attachment before an event", { body: `{}\n${item("a\nb", "attachment", ',"length":3,"filename":"a"')}${item(event(12))}` }),
    raw("event that is not JSON before an event", { body: `{}\n${item("{")}${item(event(13))}` }),
    raw("only an event that is not JSON", { body: `{}\n${item("{")}` }),
    raw("store that is not JSON", { endpoint: "store", body: "{" }),
    raw("item header that is not JSON after an event", { body: `{}\n${item(event(14))}oops\n{}\n` }),
    raw("length over the end", { body: `{}\n${item(event(15), "event", ',"length":9999')}` }),
    raw("envelope header that is not JSON", { body: `oops\n${item(event(16))}` }),
    raw("empty body", { body: "" }),
    raw("envelope without items", { body: "{}" }),
    raw("wrong types in the event", { body: `{}\n${item(event(17, ',"level":5,"tags":7,"breadcrumbs":"x","user":[]'))}` }),
    raw("text with a NUL character", { body: `{}\n${item(event(18, ',"extra":{"a":"\\u0000"}'))}` }),
    raw("time of the event is old", { body: `{}\n${item(event(19, ',"timestamp":"2001-01-01T00:00:00Z"'))}` }),
    raw("time of the event is in the future", { body: `{}\n${item(event(20, ',"timestamp":"2199-01-01T00:00:00Z"'))}` }),
    raw("GET", { method: "GET" }),
    raw("no key", { query: "", body: `{}\n${item(event(21))}` }),
    raw("unknown key", { query: `?sentry_key=${id(22)}`, body: `{}\n${item(event(22))}` }),
    raw("key of another project", (_, other) => ({ query: `?sentry_key=${other.username}`, body: `{}\n${item(event(23))}` })),
    raw("key in X-Sentry-Auth", (dsn) => ({ query: "", headers: { "X-Sentry-Auth": `Sentry sentry_key=${dsn.username}` }, body: `{}\n${item(event(24))}` })),
    raw("key in Authorization", (dsn) => ({ query: "", headers: { Authorization: `Sentry sentry_key=${dsn.username}` }, body: `{}\n${item(event(25))}` })),
    raw("key as a bearer token", (dsn) => ({ query: "", headers: { Authorization: `Bearer ${dsn.username}` }, body: `{}\n${item(event(26))}` })),
    raw("key only in the envelope header", (dsn) => ({ query: "", body: `{"dsn":"${dsn}"}\n${item(event(27))}` })),
    ...["gzip", "deflate", "br", "zstd"].map((encoding, i) =>
      raw(encoding, { headers: { "Content-Encoding": encoding }, body: compress(encoding, `{}\n${item(event(28 + i))}`) }),
    ),
    raw("unknown encoding", { headers: { "Content-Encoding": "snappy" }, body: `{}\n${item(event(32))}` }),
    raw("body does not match its encoding", { headers: { "Content-Encoding": "gzip" }, body: `{}\n${item(event(33))}` }),
    raw("event of 4 MB", { body: `{}\n${item(event(34, `,"extra":{"a":"${"x".repeat(4 << 20)}"}`))}` }),
    raw("compressed event of 30 MB", { headers: { "Content-Encoding": "gzip" }, body: compress("gzip", `{}\n${item(event(35, `,"extra":{"a":"${"x".repeat(30 << 20)}"}`))}`) }),
    ...grouping,
  ];
}

export interface Observation {
  status: number;
  /** "title | level | events" of each issue. GlitchTip groups by culprit, but does not show it. */
  issues: string[];
}

/** Runs all cases, each one in its own project. `list` returns the issues of all projects. */
export async function observe(dsns: string[], list: () => Promise<string[][]>): Promise<Record<string, Observation>> {
  const all = await cases();
  const statuses: number[] = [];
  for (const [i, { send }] of all.entries()) statuses.push(await send(dsns[i]!, dsns.at(-1)!));
  const issues = await list();
  return Object.fromEntries(all.map(({ name }, i) => [name, { status: statuses[i]!, issues: issues[i]!.sort() }]));
}

/** Searches in the issues of all SDK cases. */
export const searches = [
  "environment=staging",
  "environment=production",
  "query=environment:staging",
  "query=release:billing@2.0.1",
  "query=release:billing",
  "query=has:user.email",
  "query=user.email:ana@example.com",
  "query=has:browser",
  "query=level:info",
  "query=level:error",
  "query=charge",
  "query=stock+low",
  "query=release:billing@2.0.1+charge",
  "query=nothing-has-this",
];

/** Changes the status of an issue between events. Returns the status after each step. */
export async function lifecycle(dsn: string, set: (status: string) => Promise<unknown>, read: () => Promise<string>): Promise<string[]> {
  const steps: string[] = [];
  const send = async (n: number) => {
    const { hostname, port, username, pathname } = new URL(dsn);
    const response = await fetch(`http://${hostname}:${port}/api${pathname}/envelope/?sentry_key=${username}`, {
      method: "POST",
      body: `{}\n${item(`{"event_id":"${id(n)}","message":"Status","platform":"other"}`)}`,
    });
    if (!response.ok) throw new Error(`The event was not accepted: ${response.status}`);
  };
  const step = async (name: string, action: Promise<unknown>) => {
    await action;
    steps.push(`${name}: ${await read()}`);
  };
  await step("first event", send(501));
  await step("resolve", set("resolved"));
  await step("same event again", send(501));
  await step("new event after resolve", send(502));
  await step("ignore", set("ignored"));
  await step("new event after ignore", send(503));
  await step("resolve the ignored issue", set("resolved"));
  await step("reopen", set("unresolved"));
  await step("new event after reopen", send(504));
  return steps;
}

/** Uses the release API as a build does. Returns the status and the main fields of each answer. */
export async function releases(server: string, token: string, organization: string, project: string): Promise<Record<string, string>> {
  const answers: Record<string, string> = {};
  const show = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((one: { version?: string }) => one.version ?? one);
    const release = value as { version?: string; ref?: string; dateReleased?: string; projects?: { slug: string }[] };
    return release.version
      ? { version: release.version, ref: release.ref, released: release.dateReleased?.replace(/\.\d+/, "") ?? null, projects: release.projects?.map(({ slug }) => slug.replace(project, "shop")) }
      : undefined;
  };
  const step = async (name: string, method: string, path: string, body?: unknown, headers: Record<string, string> = { Authorization: `Bearer ${token}` }) => {
    const response = await fetch(`${server}/api/0/${path}`, {
      method,
      headers: { ...headers, ...(body !== undefined && { "Content-Type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const shown = response.ok && text ? show(JSON.parse(text)) : undefined;
    answers[name] = `${response.status}${shown === undefined ? "" : ` ${JSON.stringify(shown)}`}`;
  };
  const org = `organizations/${organization}/releases/`;
  const own = `projects/${organization}/${project}/releases/`;
  const projects = [project];
  const dateReleased = "2026-01-02T03:04:05Z";
  await step("no token", "GET", org, undefined, {});
  await step("wrong token", "GET", org, undefined, { Authorization: "Bearer wrong" });
  await step("unknown organization", "GET", "organizations/unknown/releases/");
  await step("unknown project", "GET", `projects/${organization}/unknown/releases/`);
  await step("empty list", "GET", own);
  await step("create with a date", "POST", org, { version: "a@1", projects, dateReleased });
  await step("create again without a date", "POST", org, { version: "a@1", projects });
  await step("create again with another date", "POST", org, { version: "a@1", projects, dateReleased: "2026-05-05T05:05:05Z" });
  await step("set the ref", "PUT", `${org}a@1/`, { ref: "main", dateReleased });
  await step("read", "GET", `${org}a@1/`);
  await step("read in the project", "GET", `${own}a@1/`);
  await step("read with an escaped path", "GET", `${org}a%401/`);
  await step("create without a date", "POST", org, { version: "a@2", projects });
  await step("finalize", "PUT", `${org}a@2/`, { projects, dateReleased });
  await step("create in the project", "POST", own, { version: "a@3", projects, dateReleased });
  await step("list of the project", "GET", own);
  await step("no version", "POST", org, { projects });
  await step("empty version", "POST", org, { version: "", projects });
  await step("line break in the version", "POST", org, { version: "b\n1", projects, dateReleased });
  await step("version of 256 characters", "POST", org, { version: "b".repeat(256), projects });
  await step("no projects", "POST", org, { version: "c@1", dateReleased });
  await step("empty projects", "POST", org, { version: "c@2", projects: [], dateReleased });
  await step("unknown project in the release", "POST", org, { version: "c@3", projects: ["unknown"], dateReleased });
  await step("wrong date", "POST", org, { version: "c@4", projects, dateReleased: "yesterday" });
  await step("read an unknown release", "GET", `${org}unknown/`);
  await step("change an unknown release", "PUT", `${org}unknown/`, { dateReleased });
  await step("delete an unknown release", "DELETE", `${org}unknown/`);
  await step("delete", "DELETE", `${org}a@1/`);
  await step("delete again", "DELETE", `${org}a@1/`);
  await step("delete in the project", "DELETE", `${own}a@3/`);
  await step("list after the deletion", "GET", own);
  return answers;
}

/** An issue and the frames of its last event. The first frame is the outer one. */
export interface Resolved {
  title: string;
  culprit: string;
  frames: { file: string; function: string; line: number; column: number; code: string; before: string[]; after: string[]; in_app: boolean }[];
}

/** Uploads a build with sentry-cli, sends events with places in it, and reads each issue. */
export async function sourceMaps(
  server: { url: string; token: string; org: string; project: string },
  dsn: string,
  read: () => Promise<Resolved>,
): Promise<Record<string, Resolved>> {
  const fixtures = join(import.meta.dirname, "../../internal/sourcemaps/testdata");
  const folder = await mkdtemp(join(built, "maps-"));
  for (const file of ["esbuild.js", "esbuild.js.map", "webpack.js", "webpack.js.map"]) await cp(join(fixtures, file), join(folder, "js", file));
  const cli = async (...args: string[]) => {
    const { code, output } = await runCli("2", server, "sourcemaps", ...args);
    if (code) throw new Error(output);
  };
  await cli("upload", "--release", "web@1", "--url-prefix", "~/js", join(folder, "js"));
  await cli("upload", "--release", "web@2", "--dist", "7", "--url-prefix", "~/js", join(folder, "js"));
  await cli("inject", join(folder, "js"));
  await cli("upload", join(folder, "js"));
  const debugIds = Object.fromEntries(
    await Promise.all(["esbuild", "webpack"].map(async (tool) => [tool, /debugId=([\w-]+)/.exec(await readFile(join(folder, "js", `${tool}.js`), "utf8"))![1]!])),
  ) as Record<string, string>;
  const code = async (path: string) => (await readFile(path, "utf8")).split("\n");
  /** The place in the build with debug IDs, which has more code at its start. */
  const moved = async (tool: string, line: number, column: number) => {
    const rest = (await code(join(fixtures, `${tool}.js`)))[line - 1]!.slice(column - 1);
    const lines = await code(join(folder, "js", `${tool}.js`));
    const at = lines.findIndex((text) => text.endsWith(rest));
    return [at + 1, lines[at]!.length - rest.length + 1] as const;
  };
  const stacks = JSON.parse(await readFile(join(fixtures, "stacks.json"), "utf8")) as Record<string, Record<string, [string, number, number][]>>;

  const { origin, pathname, username } = new URL(dsn);
  const found: Record<string, Resolved> = {};
  const step = async (name: string, change: { tool?: string; stack?: string; path?: string; debugId?: boolean; frame?: object; platform?: string; release?: string; dist?: string }) => {
    const { tool = "esbuild", stack = "method", path = `https://example.com/js/${tool}.js`, debugId, frame, ...event } = change;
    const frames = [];
    for (const [function_, line, column] of stacks[tool]![stack]!.toReversed()) {
      const [lineno, colno] = debugId ? await moved(tool, line, column) : [line, column];
      frames.push({ function: function_, filename: path, lineno, colno, in_app: true, ...frame });
    }
    const response = await fetch(`${origin}/api${pathname}/store/?sentry_key=${username}`, {
      method: "POST",
      body: JSON.stringify({
        event_id: randomUUID().replaceAll("-", ""), platform: "javascript", ...event,
        exception: { values: [{ type: "TypeError", value: name, stacktrace: { frames } }] },
        ...(debugId && { debug_meta: { images: [{ type: "sourcemap", code_file: path, debug_id: debugIds[tool] }] } }),
      }),
    });
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    found[name] = await read();
  };
  await step("debug ID", { debugId: true });
  await step("debug ID of webpack", { tool: "webpack", debugId: true });
  await step("debug ID at another address", { debugId: true, path: "https://cdn.example.com/other/name.js" });
  await step("debug ID in Node.js", { debugId: true, path: "/srv/js/esbuild.js", platform: "node" });
  await step("debug ID and an unknown release", { debugId: true, release: "web@9" });
  await step("release", { release: "web@1" });
  await step("release and a query", { release: "web@1", path: "https://example.com/js/esbuild.js?v=1" });
  await step("release at another address", { release: "web@1", path: "https://cdn.example.com/esbuild.js" });
  await step("release with a dist", { release: "web@2", dist: "7" });
  await step("release with another dist", { release: "web@2", dist: "8" });
  await step("release without the dist", { release: "web@2" });
  await step("unknown release", { release: "web@9" });
  await step("no release and no debug ID", {});
  await step("unknown file", { release: "web@1", path: "https://example.com/js/other.js" });
  await step("other platform", { release: "web@1", platform: "python" });
  await step("no column", { release: "web@1", frame: { colno: undefined } });
  await step("line after the end", { release: "web@1", frame: { lineno: 999 } });
  return found;
}

interface Sent {
  title: string;
  environment?: string;
  tag?: string;
  /** Sends the first event of the case again. */
  again?: boolean;
}

export interface Rule {
  quantity: number;
  minutes: number;
  environments?: string[];
}

interface AlertCase {
  rule: Rule;
  /** Events that are more than one minute old when the others arrive. */
  old?: Sent[];
  events: Sent[];
  /** A change after the first evaluation of the rule. */
  then?: { status?: string; events: Sent[] }[];
}

const times = (count: number, sent: Partial<Sent> = {}) => Array.from({ length: count }, () => ({ title: "Bad cart", ...sent }));

/** Which issues meet a rule. */
export const alertCases: Record<string, AlertCase> = {
  "one event": { rule: { quantity: 1, minutes: 1 }, events: times(1) },
  "two issues": { rule: { quantity: 1, minutes: 1 }, events: [{ title: "Bad cart" }, { title: "Bad order" }] },
  "fewer events": { rule: { quantity: 3, minutes: 1 }, events: times(2) },
  "exact number of events": { rule: { quantity: 3, minutes: 1 }, events: times(3) },
  "more events": { rule: { quantity: 3, minutes: 1 }, events: times(5) },
  "events of different issues": { rule: { quantity: 2, minutes: 1 }, events: [{ title: "Bad cart" }, { title: "Bad order" }] },
  "the same event twice": { rule: { quantity: 2, minutes: 1 }, events: times(2, { again: true }) },
  "only old events": { rule: { quantity: 1, minutes: 1 }, old: times(3), events: [{ title: "Bad order" }] },
  "old events before the time": { rule: { quantity: 3, minutes: 1 }, old: times(2), events: times(1) },
  "old events in the time": { rule: { quantity: 3, minutes: 10 }, old: times(2), events: times(1) },
  "environment": { rule: { quantity: 1, minutes: 1, environments: ["production"] }, events: times(1, { environment: "production" }) },
  "other environment": { rule: { quantity: 1, minutes: 1, environments: ["production"] }, events: times(1, { environment: "staging" }) },
  "no environment": { rule: { quantity: 1, minutes: 1, environments: ["production"] }, events: times(1) },
  "environment with other letters": { rule: { quantity: 1, minutes: 1, environments: ["production"] }, events: times(1, { environment: "Production" }) },
  "environment as a tag": { rule: { quantity: 1, minutes: 1, environments: ["production"] }, events: times(1, { tag: "production" }) },
  "environment with spaces in the rule": { rule: { quantity: 1, minutes: 1, environments: [" production ", ""] }, events: times(1, { environment: "production" }) },
  "one of two environments": { rule: { quantity: 2, minutes: 1, environments: ["production", "staging"] }, events: [...times(1, { environment: "production" }), ...times(1, { environment: "staging" })] },
  "too few events of the environment": { rule: { quantity: 2, minutes: 1, environments: ["production"] }, events: [...times(1, { environment: "production" }), ...times(4, { environment: "staging" })] },
  "more events after the alert": { rule: { quantity: 1, minutes: 1 }, events: times(1), then: [{ events: times(3) }] },
  "number reached later": { rule: { quantity: 3, minutes: 10 }, events: times(2), then: [{ events: times(1) }] },
  "ignored issue": { rule: { quantity: 2, minutes: 10 }, events: times(1), then: [{ status: "ignored", events: times(1) }] },
  "regression before the alert": { rule: { quantity: 2, minutes: 10 }, events: times(1), then: [{ status: "resolved", events: times(1) }] },
  "regression after the alert": { rule: { quantity: 1, minutes: 1 }, events: times(1), then: [{ status: "resolved", events: times(1) }] },
};

/** Runs all alert cases, each one in its own project. Returns the title of each issue in each alert. */
export async function alerts<P>(server: {
  create: () => Promise<{ project: P; dsn: string }>;
  /** Makes all events more than one minute old. */
  age: () => Promise<unknown>;
  addRule: (project: P, rule: Rule) => Promise<unknown>;
  setStatus: (project: P, status: string) => Promise<unknown>;
  evaluate: () => Promise<unknown>;
  read: (project: P) => Promise<string[]>;
}): Promise<Record<string, string[]>> {
  const all = [];
  for (const [name, one] of Object.entries(alertCases)) all.push({ name, ...one, ...(await server.create()), first: randomUUID().replaceAll("-", "") });
  const send = async ({ dsn, first }: { dsn: string; first: string }, events: Sent[] = []) => {
    const { origin, username, pathname } = new URL(dsn);
    for (const { title, environment, tag, again } of events) {
      const event = { event_id: again ? first : randomUUID().replaceAll("-", ""), message: title, platform: "other", environment, tags: tag && { environment: tag } };
      const response = await fetch(`${origin}/api${pathname}/envelope/?sentry_key=${username}`, { method: "POST", body: `{}\n${item(JSON.stringify(event))}` });
      if (!response.ok) throw new Error(`The event was not accepted: ${response.status}`);
    }
  };
  for (const one of all) await send(one, one.old);
  await server.age();
  for (const one of all) await server.addRule(one.project, one.rule);
  for (const one of all) await send(one, one.events);
  await server.evaluate();
  for (let round = 0; all.some(({ then }) => then?.[round]); round++) {
    for (const one of all) {
      const change = one.then?.[round];
      if (!change) continue;
      if (change.status) await server.setStatus(one.project, change.status);
      await send(one, change.events);
    }
    await server.evaluate();
  }
  const found: Record<string, string[]> = {};
  for (const { name, project } of all) found[name] = (await server.read(project)).sort();
  return found;
}

/** What stays of an issue and its only event, by age in days, after a cleanup with the default settings. */
export async function retention(server: {
  create(days: number): Promise<string>;
  age(): Promise<unknown>;
  clean(): Promise<unknown>;
  read(days: number): Promise<{ issues: number; events: number }>;
}): Promise<Record<string, { issues: number; events: number }>> {
  const ages = [0, 89, 92, 96, 98];
  for (const days of ages) {
    const response = await post(await server.create(days), `{"event_id":"${newId()}"}\n{"type":"event"}\n${JSON.stringify({ message: `Problem ${days}` })}\n`);
    if (response.status !== 200) throw new Error(`the event was not accepted: ${response.status}`);
  }
  await server.age();
  await server.clean();
  const seen: Record<string, { issues: number; events: number }> = {};
  for (const days of ages) seen[`${days} days`] = await server.read(days);
  return seen;
}
