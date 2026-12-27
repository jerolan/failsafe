// Requests at the limits of the protocol. `reference.ts record` stores how
// GlitchTip answers, and the tests compare Failsafe with it.
import { compress, corpus, replay } from "../corpus.ts";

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
  ];
}

export interface Observation {
  status: number;
  events: number;
}

/** Runs all cases, each one in its own project. */
export async function observe(dsns: string[], count: () => Promise<number[]>): Promise<Record<string, Observation>> {
  const all = await cases();
  const statuses: number[] = [];
  for (const [i, { send }] of all.entries()) statuses.push(await send(dsns[i]!, dsns.at(-1)!));
  const events = await count();
  return Object.fromEntries(all.map(({ name }, i) => [name, { status: statuses[i]!, events: events[i]! }]));
}
