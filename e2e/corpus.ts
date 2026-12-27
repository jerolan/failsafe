// The corpus holds requests of real SDKs. `npm run corpus` records it again.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, deflateSync, gunzipSync, gzipSync, inflateSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { chromium } from "@playwright/test";
import { type Case, prepareSdks, runSdk, sendWithCli, serveBrowserApp, serverSdks } from "./sdks.ts";

const folder = join(import.meta.dirname, "corpus");
export const KEY = "00000000000000000000000000000001";
const PROJECT = "987654321";

/** One recorded request. The body is text, without its content encoding. */
export interface Recorded {
  name: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

const codecs: Record<string, [(b: Buffer) => Buffer, (b: Buffer) => Buffer]> = {
  gzip: [gzipSync, gunzipSync],
  deflate: [deflateSync, inflateSync],
  br: [brotliCompressSync, brotliDecompressSync],
  zstd: [zstdCompressSync, zstdDecompressSync],
};
export const compress = (encoding: string, body: string | Buffer) => codecs[encoding]![0](Buffer.from(body));

export async function corpus(filter = ""): Promise<Recorded[]> {
  const files = (await readdir(folder)).filter((file) => file.endsWith(".json") && file.includes(filter)).sort();
  return Promise.all(files.map(async (file) => ({ name: file.slice(0, -5), ...JSON.parse(await readFile(join(folder, file), "utf8")) })));
}

/** Sends a recorded request to a project, encoded in the same way. */
export async function replay(recorded: Recorded, dsn: string, change: (body: string) => string = (body) => body) {
  const { origin, username, pathname } = new URL(dsn);
  const place = (text: string) => text.replaceAll(KEY, username).replaceAll(PROJECT, pathname.slice(1));
  const encoding = recorded.headers["content-encoding"];
  const body = rewrite(recorded.path, recorded.body, (text) => change(place(text)));
  return fetch(origin + place(recorded.path), {
    method: "POST",
    headers: Object.fromEntries(Object.entries(recorded.headers).map(([name, value]) => [name, place(value)])),
    body: encoding ? new Uint8Array(compress(encoding, body)) : body,
  });
}

const kept = ["content-type", "content-encoding", "x-sentry-auth", "authorization", "user-agent", "origin"];

/** One envelope as text. An item keeps its explicit length only if it had one. */
export interface Envelope {
  header: string;
  items: { header: Record<string, unknown>; payload: string }[];
}

export function parseEnvelope(body: string): Envelope {
  const rest = Buffer.from(body);
  let at = 0;
  const line = () => {
    const end = rest.indexOf(10, at);
    const text = rest.toString("utf8", at, end < 0 ? rest.length : end);
    at = end < 0 ? rest.length : end + 1;
    return text;
  };
  const envelope: Envelope = { header: line(), items: [] };
  while (at < rest.length) {
    const text = line();
    if (!text) continue;
    const header = JSON.parse(text) as Record<string, unknown>;
    if (typeof header.length === "number") {
      envelope.items.push({ header, payload: rest.toString("utf8", at, at + header.length) });
      at += header.length + 1;
    } else {
      envelope.items.push({ header, payload: line() });
    }
  }
  return envelope;
}

export function formatEnvelope({ header, items }: Envelope) {
  return [
    header,
    ...items.flatMap((item) => [
      JSON.stringify("length" in item.header ? { ...item.header, length: Buffer.byteLength(item.payload) } : item.header),
      item.payload,
    ]),
  ].join("\n") + "\n";
}

/** Changes text in an envelope or a store body and keeps the lengths correct. */
function rewrite(path: string, body: string, change: (text: string) => string) {
  if (!path.includes("/envelope/")) return change(body);
  const { header, items } = parseEnvelope(body);
  return formatEnvelope({ header: change(header), items: items.map((item) => ({ ...item, payload: change(item.payload) })) });
}

/** Removes what identifies this computer. */
function clean(text: string, dsnHost: string, appHost: string) {
  return text
    .replaceAll(encodeURIComponent(dsnHost), "errors.example.com")
    .replaceAll(appHost, "shop.example.com")
    .replaceAll(dsnHost, "errors.example.com")
    .replaceAll(import.meta.dirname, "/srv/app")
    .replaceAll(homedir(), "/home/app")
    .replaceAll(hostname(), "app-host")
    .replaceAll(new RegExp(`\\b${userInfo().username}\\b(?=/)`, "g"), "app");
}

async function record() {
  await prepareSdks();
  let requests: { path: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    response.setHeader("Access-Control-Allow-Origin", "*").setHeader("Access-Control-Allow-Headers", "*");
    if (request.method === "POST") requests.push({ path: request.url!, headers: request.headers, body: Buffer.concat(chunks) });
    response.setHeader("Content-Type", "application/json").end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dsn = `http://${KEY}@${host}/${PROJECT}`;

  await using app = await serveBrowserApp();
  const appHost = new URL(app.origin).host;
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder);
  const save = async (name: string) => {
    if (requests.length === 0) throw new Error(`${name} sent nothing`);
    for (const [i, { path, headers, body }] of requests.entries()) {
      const encoding = headers["content-encoding"];
      const text = (encoding ? codecs[encoding]![1](body) : body).toString("utf8");
      const file = {
        path,
        headers: Object.fromEntries(kept.flatMap((key) => (headers[key] ? [[key, clean(String(headers[key]), host, appHost)]] : []))),
        body: rewrite(path, text, (part) => clean(part, host, appHost)),
      };
      await writeFile(join(folder, `${name}-${i + 1}.json`), `${JSON.stringify(file, null, 1)}\n`);
    }
    console.log(name, requests.length);
    requests = [];
  };

  for (const sdk of serverSdks) {
    const cases: Case[] = ["crash", "rich", "message", "telemetry", ...(sdk === "node" ? (["fingerprint"] as const) : [])];
    for (const name of cases) {
      const { code, output } = await runSdk(sdk, name, dsn);
      if ((code !== 0) !== (name === "crash")) throw new Error(`${sdk} ${name}: exit code ${code}\n${output}`);
      await save(`${sdk}-${name}`);
    }
  }

  const browser = await chromium.launch();
  for (const name of ["crash", "rich", "message", "telemetry"] as const) {
    const page = await browser.newPage({ timezoneId: "UTC" });
    await app.open(page, name, dsn);
    await page.waitForTimeout(2500);
    await page.close();
    await save(`browser-${name}`);
  }
  await browser.close();

  await sendWithCli(dsn, "send-event", "-m", "Backup failed", "-t", "job:nightly", "-r", "ops@1.0");
  await save("cli-event");
  server.close();
}

if (import.meta.main) await record();

/** Sends a request that no SDK made. */
export function post(dsn: string, body: string | Buffer, options: { endpoint?: string; headers?: Record<string, string> } = {}) {
  const { origin, username, pathname } = new URL(dsn);
  return fetch(`${origin}/api${pathname}/${options.endpoint ?? "envelope"}/?sentry_key=${username}`, {
    method: "POST",
    headers: options.headers,
    body: typeof body === "string" ? body : new Uint8Array(body),
  });
}

// Numeric values in messages no longer distinguish issues.
export const problem = (n: number) => `Problem ${String.fromCharCode(65 + Math.floor(n / 26), 65 + n % 26)}`;

export const newId = () => randomUUID().replaceAll("-", "");
export const envelope = (id: string, message = "Payment failed") => `{"event_id":"${id}"}\n{"type":"event"}\n{"event_id":"${id}","message":"${message}"}\n`;
