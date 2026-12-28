import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { envelope, newId, post } from "../corpus.ts";
import { createProject, type Database, docker, dsnFor, expect, listIssues, logIn, Server, test, until } from "../harness.ts";

const env = { ARCHIVE_DIR: "/archive", ARCHIVE_DAYS: "1" };
async function age(db: Database) {
  await db.sql(`do $$ declare d date := (now() at time zone 'utc')::date - 3; begin
    execute format('create table events_%s partition of events for values from (%L) to (%L)', to_char(d,'YYYYMMDD'),d,d+1);
    update events set day=d, received_at=received_at-interval '3 days';
  end $$`);
}
const live = (db: Database) => db.sql("select count(*) from archive_objects where live");

test("a verified day survives crashes, retries, late delivery and removal of the setting", async ({ database, context, page }) => {
  const archive = await mkdtemp(`${tmpdir()}/failsafe-e2e-`);
  try {
    const server = await Server.start(database);
    const cookie = await logIn(server, context);
    const project = await createProject(server, { cookie });
    const id = newId();
    const send = (s: Server, key: string) => post(dsnFor(project, s), envelope(key));
    await send(server, id);
    const [issue] = await listIssues(server, { cookie });
    const path = `/issues/${issue!.id}/events/${id}`;
    const open = (s: Server) => fetch(`${s.url}/internal${path}`, { headers: { cookie } });
    await server.kill();
    await age(database);
    const a = await Server.start(database, { env, archive });
    await until("storage failure", async () => (await a.logs()).includes("archive events"));
    expect(await live(database)).toBe("0");
    expect((await open(a)).ok).toBeTruthy();
    await a.kill();
    await chmod(archive, 0o777);
    await Promise.all([a.restart(), Server.start(database, { env, archive })]);
    await until("one archived event", async () => await live(database) === "1");
    const objects = await readdir(archive);
    expect(objects).toHaveLength(1);
    const object = `${archive}/${objects[0]}`;
    const bytes = await readFile(object);
    await chmod(archive, 0o777);
    await rm(object);
    await writeFile(object, bytes.subarray(1));
    expect((await open(a)).status).toBe(503);
    await writeFile(object, bytes);
    await send(a, id);
    await send(a, newId());
    expect((await listIssues(a, { cookie }))[0]!.event_count).toBe(2);
    await page.setViewportSize({ width: 1200, height: 760 });
    await page.goto(a.url + path);
    await expect(page.getByRole("navigation", { name: "Events" })).toBeVisible();
    if (process.env.ARCHIVE_SCREENSHOT) await page.screenshot({ path: process.env.ARCHIVE_SCREENSHOT });
    await server.restart();
    expect((await open(server)).status).toBe(503);
    await server.kill();
    await Server.start(database, { env: { ...env, RETENTION_DAYS: "2" }, archive });
    await until("expired object removed", async () => (await readdir(archive)).length === 0);
    expect(await database.sql("select count(*) from events")).toBe("1");
  } finally {
    await rm(archive, { force: true, recursive: true });
  }
});
