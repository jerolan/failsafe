// Starts the real image with a real PostgreSQL database. Tests use only the
// public interfaces of the server.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { type BrowserContext, test as base } from "@playwright/test";

const exec = promisify(execFile);

export async function docker(...args: string[]): Promise<string> {
  const { stdout } = await exec("docker", args, { maxBuffer: 64 << 20 });
  return stdout.trim();
}

const run = () => process.env.E2E_RUN!;
// A worker runs one test at a time, so its servers all belong to that test.
const testLabel = `failsafe-e2e-worker=${process.pid}`;
export const image = () => process.env.FAILSAFE_IMAGE!;

export async function startPostgres(name: string, postgresImage = "postgres:18-alpine") {
  const container = `${run()}-${name}`;
  await docker(
    "run", "-d", "--name", container, "--network", run(), "--label", `failsafe-e2e=${run()}`,
    "-e", "POSTGRES_PASSWORD=postgres", "--tmpfs", "/var/lib/postgresql", postgresImage,
    "-c", "max_connections=400", "-c", "fsync=off", "-c", "max_wal_size=128MB",
  );
  // The image starts a temporary server first, which has no TCP listener.
  await until(`${name} accepts connections`, async () => {
    await docker("exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
    return true;
  });
  return container;
}

class StoppedError extends Error {}

/** Polls until the check returns a value. An error counts as "not yet". */
export async function until<T>(what: string, check: () => Promise<T | undefined | false>, timeout = 30_000): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
      last = undefined;
    } catch (error) {
      if (error instanceof StoppedError) throw error;
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`Timed out: ${what}${last ? `. Last error: ${last}` : ""}`);
}

export class Database {
  readonly name: string;
  readonly server: string;
  constructor(name: string, server = `${run()}-postgres`) {
    this.name = name;
    this.server = server;
  }

  static async create(server?: string) {
    const database = new Database(`t_${randomBytes(6).toString("hex")}`, server);
    await docker("exec", database.server, "createdb", "-U", "postgres", database.name);
    return database;
  }

  get url() {
    return `postgres://postgres:postgres@${this.server}:5432/${this.name}`;
  }

  /** For test preconditions and for effects that no public interface shows. */
  async sql(query: string): Promise<string> {
    return docker("exec", this.server, "psql", "-U", "postgres", "-d", this.name, "-v", "ON_ERROR_STOP=1", "-qAtc", query);
  }
}

export class Server {
  url = "";
  readonly container: string;
  readonly database: Database;
  private constructor(container: string, database: Database) {
    this.container = container;
    this.database = database;
  }

  static async launch(database: Database, options: { env?: Record<string, string>; image?: string; memory?: string; files?: Record<string, string>; archive?: string } = {}) {
    const container = `${run()}-server-${randomBytes(4).toString("hex")}`;
    const env = { DATABASE_URL: database.url, ...options.env };
    await docker(
      "run", "-d", "--name", container, "--network", run(), "--label", `failsafe-e2e=${run()}`, "--label", testLabel,
      "--add-host", "host.docker.internal:host-gateway", "-p", "127.0.0.1::8000",
      ...(options.memory ? ["--memory", options.memory, "--memory-swap", options.memory] : []),
      ...Object.entries(options.files ?? {}).flatMap(([inside, file]) => ["-v", `${file}:${inside}:ro`]),
      ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      ...(options.archive ? ["-v", `${options.archive}:/archive`] : []),
      options.image ?? image(),
    );
    return new Server(container, database);
  }

  static async start(database: Database, options: Parameters<typeof Server.launch>[1] = {}) {
    const server = await Server.launch(database, options);
    await server.ready();
    return server;
  }

  async ready() {
    await until("the server is ready", async () => {
      if ((await this.state()) === "exited") throw new StoppedError(await this.logs());
      await this.findURL();
      return (await fetch(`${this.url}/healthz`)).ok;
    }).catch(async (error) => {
      throw new Error(`${error}\n${await this.logs()}`);
    });
  }

  // Docker can choose a new host port after each start.
  private async findURL() {
    this.url = `http://${(await docker("port", this.container, "8000/tcp")).split("\n")[0]}`;
  }

  state = () => docker("inspect", "-f", "{{.State.Status}}", this.container);

  async logs() {
    const { stdout, stderr } = await exec("docker", ["logs", this.container]);
    return stdout + stderr;
  }

  /**
   * The operator reads the setup code in the server log. The server writes it
   * before it is ready, but Docker can show it a moment later.
   */
  setupCode() {
    return until("the log shows the setup code", async () => (await this.logs()).match(/\/setup#(\w+)/)?.[1]);
  }

  /** Waits for a server that must refuse to start, and returns its message. */
  async failure() {
    const code = await docker("wait", this.container);
    return { code: Number(code), message: await this.logs() };
  }

  kill = () => docker("kill", this.container);
  async restart() {
    await docker("start", this.container);
    await this.ready();
  }
}

export const owner = { email: "owner@example.com", password: "correct horse" };

/** Creates the first user without a browser, and returns the session cookie. */
export async function setUp(server: Server) {
  const response = await fetch(`${server.url}/internal/setup`, {
    method: "POST",
    body: JSON.stringify({ code: await server.setupCode(), organization: "Acme", ...owner }),
  });
  if (!response.ok) throw new Error(`Setup failed: ${response.status} ${await response.text()}`);
  const header = response.headers.get("set-cookie")!;
  return { header, cookie: header.split(";")[0]! };
}

export interface Project {
  slug: string;
  name: string;
  dsn: string;
}

export async function createProject(server: Server, session: { cookie: string }, platform = "", name = "Shop"): Promise<Project> {
  const response = await fetch(`${server.url}/internal/projects`, {
    method: "POST",
    headers: { cookie: session.cookie },
    body: JSON.stringify({ name, platform }),
  });
  if (!response.ok) throw new Error(`Cannot create a project: ${response.status} ${await response.text()}`);
  return response.json();
}

/** Creates an API token, for example for sentry-cli. */
export async function createToken(server: Server, session: { cookie: string }, scopes: string[]): Promise<string> {
  const response = await fetch(`${server.url}/internal/tokens`, {
    method: "POST",
    headers: { cookie: session.cookie },
    body: JSON.stringify({ name: scopes.join(" "), scopes }),
  });
  if (response.status !== 201) throw new Error(`Cannot create a token: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { token: string }).token;
}

export interface Issue {
  shortId: string;
  status: string;
  regressed_at: string | null;
  id: number;
  culprit: string;
  title: string;
  level: string;
  project: { slug: string };
  event_count: number;
}

/** Reads all pages of the issue list. The query is the same as in the address of the page. */
export async function listIssues(server: Server, session: { cookie: string }, query = ""): Promise<Issue[]> {
  const all: Issue[] = [];
  let after = "";
  do {
    const response = await fetch(`${server.url}/internal/issues?${query}&after=${after}`, { headers: { cookie: session.cookie } });
    if (!response.ok) throw new Error(`Cannot list the issues: ${response.status} ${await response.text()}`);
    const page = (await response.json()) as { issues: Issue[]; next: string };
    all.push(...page.issues);
    after = page.next;
  } while (after);
  return all;
}

/** The DSN with the port that Docker chose. An operator sets FAILSAFE_URL instead. */
export function dsnFor(project: Project, server: Server) {
  const dsn = new URL(project.dsn);
  dsn.host = new URL(server.url).host;
  return dsn.toString();
}

/** Sets up the server and puts the session in the browser. */
export async function logIn(server: Server, context: BrowserContext) {
  const { cookie } = await setUp(server);
  const [name, value] = cookie.split("=") as [string, string];
  await context.addCookies([{ name, value, url: server.url }]);
  return cookie;
}

export const test = base.extend<{ database: Database; server: Server; cleanup: void }>({
  // A server that stays after its test takes CPU from all later tests: its
  // health check starts a process each 10 seconds.
  cleanup: [async ({}, use) => {
    await use();
    const servers = await docker("ps", "-aq", "--filter", `label=${testLabel}`);
    if (servers) await docker("rm", "-fv", ...servers.split("\n"));
  }, { auto: true }],
  database: async ({}, use) => {
    const database = await Database.create();
    await use(database);
    // The databases are in memory. Servers that a test did not stop can still use it.
    await docker("exec", database.server, "dropdb", "-U", "postgres", "--force", database.name);
  },
  server: async ({ database }, use, info) => {
    const server = await Server.start(database);
    await use(server);
    if (info.status !== info.expectedStatus) {
      await info.attach("server log", { body: await server.logs(), contentType: "text/plain" });
    }
    await docker("rm", "-f", server.container);
  },
});
export { expect } from "@playwright/test";
