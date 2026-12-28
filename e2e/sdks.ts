// Runs small applications with the real Sentry SDKs.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { build } from "esbuild";
import { platforms } from "../web/src/platforms.ts";

const exec = promisify(execFile);
const sources = join(import.meta.dirname, "sdks");
export const built = join(import.meta.dirname, ".sdks");

/** Installs the SDKs. The result stays on disk for the next run. */
export async function prepareSdks() {
  await mkdir(built, { recursive: true });
  await Promise.all([
    build({
      entryPoints: [join(sources, "browser/app.js")],
      bundle: true,
      outfile: join(built, "browser/app.js"),
      logLevel: "error",
    }),
    exec("go", ["build", "-o", join(built, "go-app"), "."], { cwd: join(sources, "go") }),
    installPython("python", "sentry-sdk==3.1.0"),
    installPython("python-1", "sentry-sdk==1.39.2"),
  ]);
}

async function installPython(name: string, requirement: string) {
  const python = join(built, name, "bin/python");
  if (!existsSync(python)) await exec("python3", ["-m", "venv", join(built, name)]);
  await exec(python, ["-m", "pip", "install", "-q", "--disable-pip-version-check", requirement]);
}

export type Case = "feedback" | "crash" | "rich" | "message" | "telemetry" | "fingerprint" | "grouping";

const commands = {
  node: ["node", "--import", join(sources, "node/instrument.mjs"), join(sources, "node/app.mjs")],
  python: [join(built, "python/bin/python"), join(sources, "python/app.py")],
  // This version still sends errors to the legacy store endpoint. It needs
  // Python 3.12 or earlier: on later versions it fails before it sends.
  "python-1": [join(built, "python-1/bin/python"), join(sources, "python/app.py")],
  go: [join(built, "go-app")],
};
export type ServerSdk = keyof typeof commands;
export const serverSdks = Object.keys(commands) as ServerSdk[];

// sentry-cli sends its complete environment with each event, so a test must
// not give it the environment of the developer or of CI.
const bareEnvironment = { PATH: process.env.PATH!, HOME: built, TZ: "UTC", LANG: "C.UTF-8" };

export async function sendWithCli(dsn: string, ...args: string[]) {
  const cli = join(import.meta.dirname, "node_modules", clis["4"]);
  const { stdout } = await exec(process.execPath, [cli, ...args], { env: { ...bareEnvironment, PATH: "/usr/bin:/bin", SENTRY_DSN: dsn } });
  return stdout;
}

// Version 4 is a new program with other requests. Many builds use 2 and 3.
const clis = { "2": "sentry-cli-2/bin/sentry-cli", "3": "sentry-cli-3/bin/sentry-cli", "4": "@sentry/cli/dist/bin.cjs" };
export type CliVersion = keyof typeof clis;
export const cliVersions = Object.keys(clis) as CliVersion[];

/** Runs sentry-cli as a build does: only the environment has the server and the token. */
export async function runCli(version: CliVersion | "1", server: { cwd?: string; url: string; token: string; org?: string; project?: string }, ...args: string[]) {
  const env = {
    ...bareEnvironment, PATH: "/usr/bin:/bin", HOME: await mkdtemp(join(built, "cli-")), SENTRY_URL: server.url, SENTRY_AUTH_TOKEN: server.token,
    ...(server.org && { SENTRY_ORG: server.org }), ...(server.project && { SENTRY_PROJECT: server.project }),
  };
  const legacy = join(built, "sentry-cli-1");
  if (version === "1") {
    if (!existsSync(legacy)) {
      await exec("curl", ["-fsSL", "https://github.com/getsentry/sentry-cli/releases/download/1.77.3/sentry-cli-Linux-x86_64", "-o", legacy]);
    }
    const { createHash } = await import("node:crypto");
    if (createHash("sha256").update(await readFile(legacy)).digest("hex") !== "3188668e55aad1fec58d13ca695d2c31131ba90f30ea39885778cfba64429288") throw Error("Unexpected CLI binary");
    await exec("chmod", ["700", legacy]);
  }
  const command = version === "1" ? legacy : process.execPath;
  const argv = version === "1" ? args : [join(import.meta.dirname, "node_modules", clis[version]), ...args];
  return new Promise<{ code: number; output: string }>((resolve) => {
    execFile(command, argv, { cwd: server.cwd, env, timeout: 60_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code ?? -1) : 0, output: stdout + stderr }),
    );
  });
}

/** Runs one case until the application ends. A crash gives an exit code. */
export async function runSdk(sdk: ServerSdk, name: Case, dsn: string, env: Record<string, string> = {}) {
  const [command, ...args] = commands[sdk] as [string, ...string[]];
  const legacy = join(built, "sentry-cli-1");
  if (version === "1") {
    if (!existsSync(legacy)) {
      await exec("curl", ["-fsSL", "https://github.com/getsentry/sentry-cli/releases/download/1.77.3/sentry-cli-Linux-x86_64", "-o", legacy]);
    }
    const { createHash } = await import("node:crypto");
    if (createHash("sha256").update(await readFile(legacy)).digest("hex") !== "3188668e55aad1fec58d13ca695d2c31131ba90f30ea39885778cfba64429288") throw Error("Unexpected CLI binary");
    await exec("chmod", ["700", legacy]);
  }
  const command = version === "1" ? legacy : process.execPath;
  const argv = version === "1" ? args : [join(import.meta.dirname, "node_modules", clis[version]), ...args];
  return new Promise<{ code: number; output: string }>((resolve) => {
    execFile(command, args, { env: { ...bareEnvironment, SENTRY_DSN: dsn, CASE: name, ...env }, timeout: 30_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code ?? -1) : 0, output: stdout + stderr }),
    );
  });
}

/** Follows the steps that the project page shows for a platform. */
export async function runDocumentedSteps(platform: string, dsn: string, page: Page) {
  const code = platforms.find(({ id }) => id === platform)!.steps!(dsn).map((step) => step.code);
  const folder = await mkdtemp(join(built, `${platform}-`));
  const run = (command: string, ...args: string[]) =>
    new Promise<void>((resolve) => execFile(command, args, { cwd: folder, env: { ...bareEnvironment, GOPATH: process.env.GOPATH ?? `${process.env.HOME}/go`, GOCACHE: join(built, "go-cache") } }, () => resolve()));
  // The first step of each platform installs the SDK, which is already here.
  if (platform === "javascript") {
    const { outputFiles } = await build({ stdin: { contents: code.slice(1).join("\n"), resolveDir: folder }, bundle: true, write: false });
    await using app = await serveBrowserApp();
    await page.goto(`${app.origin}/empty`);
    await page.addScriptTag({ content: outputFiles[0]!.text });
  } else if (platform === "node") {
    await writeFile(join(folder, "instrument.mjs"), code[1]!);
    await writeFile(join(folder, "app.mjs"), code[3]!);
    const [command, ...args] = code[2]!.split(" ") as [string, ...string[]];
    await run(command, ...args);
  } else if (platform === "python") {
    await writeFile(join(folder, "app.py"), code.slice(1).join("\n"));
    await run(join(built, "python/bin/python"), "app.py");
  } else {
    await writeFile(join(folder, "main.go"), code[1]!);
    for (const file of ["go.mod", "go.sum"]) await copyFile(join(sources, "go", file), join(folder, file));
    await run("go", "run", ".");
  }
}

/** Serves the browser application from its own origin. */
export async function serveBrowserApp() {
  const files: Record<string, string> = { "/": join(sources, "browser/index.html"), "/app.js": join(built, "browser/app.js") };
  const app = await serve((path) => files[path]);
  return { ...app, open: (page: Page, name: Case, dsn: string) => page.goto(`${app.origin}/?case=${name}&dsn=${encodeURIComponent(dsn)}`) };
}

async function serve(find: (path: string) => string | undefined) {
  const server = createServer(async (request, response) => {
    const file = find(new URL(request.url!, "http://app").pathname);
    if (!file || !existsSync(file)) return void response.writeHead(404).end();
    response.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : "text/html");
    response.end(await readFile(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    [Symbol.asyncDispose]: async () => void server.close(),
  };
}

/** Builds an application as a team does for production, and returns its folder. */
export async function buildMinifiedApp() {
  const folder = await mkdtemp(join(built, "minified-"));
  await build({
    entryPoints: [join(sources, "minified/main.ts")], bundle: true, minify: true, sourcemap: true,
    outfile: join(folder, "static/app.min.js"), logLevel: "error",
  });
  await writeFile(join(folder, "index.html"), '<!doctype html><title>Shop</title><script src="/static/app.min.js"></script>');
  return folder;
}

/** Serves a folder from its own origin. */
export const serveFolder = (folder: string) =>
  serve((path) => join(folder, path === "/" ? "index.html" : path));

/** Opens the minified application, and returns after it sent its error. */
export async function openMinifiedApp(folder: string, dsn: string, release = "") {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  try {
    await using app = await serveFolder(folder);
    const page = await browser.newPage();
    // The SDK also sends the session.
    const sent = page.waitForResponse((response) => !!response.request().postData()?.includes('"type":"event"'));
    await page.goto(`${app.origin}/?${new URLSearchParams({ dsn, ...(release && { release }) })}`);
    return (await sent).status();
  } finally {
    await browser.close();
  }
}

// `node sdks.ts <sdk> <case> <dsn>` sends one case by hand. `node sdks.ts build`
// makes a minified application, and `node sdks.ts open <folder> <dsn> [release]`
// opens it in a browser, where it fails.
if (import.meta.main) {
  const [sdk, name, dsn] = process.argv.slice(2) as [string, Case, string];
  await prepareSdks();
  if (sdk === "build") {
    console.log(await buildMinifiedApp());
  } else if (sdk === "open") {
    console.log(await openMinifiedApp(name, dsn, process.argv[5]));
  } else if (sdk === "cli") {
    console.log(await sendWithCli(dsn, "send-event", "-m", "Backup failed"));
  } else if (sdk === "browser") {
    const { chromium } = await import("@playwright/test");
    const browser = await chromium.launch();
    await using app = await serveBrowserApp();
    const page = await browser.newPage();
    page.on("response", (response) => response.request().method() === "POST" && console.log(response.status(), response.url().split("?")[0]));
    await app.open(page, name, dsn);
    await page.waitForTimeout(2500);
    await browser.close();
  } else {
    // Pass only the named fixture inputs through to the SDK.
    console.log(await runSdk(sdk as ServerSdk, name, dsn, Object.fromEntries(["TEXT", "ROUTE", "REFUND"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []))));
  }
}
