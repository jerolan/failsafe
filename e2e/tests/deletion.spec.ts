import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Smtp } from "../smtp.ts";
import { createToken, setUp, until, createProject, dsnFor, expect, logIn, owner, Server, test } from "../harness.ts";
import { envelope, newId, post } from "../corpus.ts";
import { queuedWrites } from "../queued-writes.ts";

test("owner can stop and restore an organization", async ({ context, database, server }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  const change = (name: string, cancelDeletion = false) => fetch(server.url + "/internal/organization", {
    method: "DELETE", headers: { cookie, "X-Organization": "acme" }, body: JSON.stringify({ name, cancelDeletion }),
  });
  expect((await change("wrong")).status).toBe(400);
  expect((await change("Acme")).status).toBe(204);
  expect((await post(dsn, envelope(newId()))).status).toBe(403);
  expect((await fetch(server.url + "/internal/projects", { headers: { cookie, "X-Organization": "acme" } })).status).toBe(404);
  expect((await change("Acme", true)).status).toBe(204);
  expect((await post(dsn, envelope(newId()))).ok).toBe(true);
  expect(await database.sql("select count(*) from events")).toBe("1");
});

test("the last operator keeps access", async ({ context, server }) => {
  const cookie = await logIn(server, context);
  const response = await fetch(server.url + "/api/0/users/me/", { method: "DELETE", headers: { cookie }, body: JSON.stringify({ email: owner.email, organizations: ["acme"] }) });
  expect(response.status).toBe(409);
  expect(await response.text()).toContain("active operator");
});

// A new table needs an explicit decision even if this fixture leaves it empty.
const instance = `alert_progress api_tokens authenticators environment_backfill event_days failsafe_migrations cron_clock heartbeat_clock identity_mail login_identities oidc_flows
  operator_audit passkey_logins password_links pending_logins rate_limits recovery_codes secondary_emails sessions setup trace_backfill transaction_backfill transaction_chunk_gaps query_packs query_backfill detector_key finding_packs users`;
const organization = `alert_deliveries alert_issues alert_recipients alert_rules alerts archive_copy archive_objects assignment_activity
  deploy_projects deploys events feedback fixing_commits ingestion_outcomes invitation_teams invitations issue_assignments issue_comments
  issue_commits issue_counters issue_hashes issue_moves issue_numbers issue_resolutions issue_tags issues member_alert_queue members monitors cron_runs monitor_checks status_pages status_services monitor_hours monitor_transitions uptime_alert_queue organization_identities organization_providers organization_aliases
  organizations project_aliases project_environments project_keys project_sources project_subscriptions projects quota_usage release_commits release_heads
  release_projects releases repositories source_files source_links source_names team_members team_projects teams logs log_archive_copy log_blocks log_usage spans span_days span_quota trace_links transactions transaction_chunks transaction_days query_days query_roots query_findings finding_days finding_queue transaction_groups transaction_receipts transaction_quota transaction_windows upload_chunks`;

test("upgrade and restart during organization cleanup", async ({ database }) => {
  // Last published image before organization deletion. It must still read the upgraded schema.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:e2df4113980fe49b7b1abfe4ff9652a8cf41e20c" });
  const session = await setUp(old);
  const project = await createProject(old, session);
  const server = await Server.start(database);
  expect((await post(dsnFor(project, old), envelope(newId()))).status).toBe(200);
  await old.kill();
  const monitor = await fetch(server.url + "/internal/monitors", { method: "POST", headers: session, body: JSON.stringify({ name: "Shop", url: "https://shop.example.invalid/" }) });
  expect(monitor.status).toBe(201);
  const monitorId = (await monitor.json()).id;
  await until("monitor history", async () => (await (await fetch(server.url + "/internal/monitors/" + monitorId, { headers: session })).json()).checks.length > 0);
  await until("monitor hour recorded", async () => await database.sql("select sum(total)>0 from monitor_hours") === "t");
  const job = await fetch(server.url + "/internal/monitors", {
    method: "POST", headers: session, body: JSON.stringify({ name: "Backup", monitorType: "Heartbeat", interval: 3600 }),
  });
  expect(job.status).toBe(201);
  const jobId = (await job.json()).id;
  const rotated = await fetch(`${server.url}/internal/monitors/${jobId}/rotate`, { method: "POST", headers: session });
  expect(rotated.status).toBe(200);
  const endpoint = new URL((await rotated.json()).heartbeatEndpoint);
  const beat = (host: string) => fetch(host + endpoint.pathname, { method: "POST", redirect: "manual" });
  expect((await beat(server.url)).status).toBe(200);
  const page = await fetch(server.url + "/internal/status-pages", {
    method: "POST", headers: session, body: JSON.stringify({ name: "Shop health", monitors: [monitorId], isPublic: true }),
  });
  expect(page.status).toBe(201);
  const publicPage = server.url + "/status-pages/acme/shop-health/";
  const preview = await fetch(publicPage);
  expect(preview.status).toBe(200);
  expect(await preview.text()).toContain("<strong>Shop</strong>");
  const cron = {monitor_slug:"daily", status:"in_progress", monitor_config:{schedule:{type:"interval",value:1,unit:"day"}}};
  expect((await post(dsnFor(project,server),`{}\n{"type":"check_in"}\n${JSON.stringify(cron)}\n`)).status).toBe(200);
  expect(await database.sql("select count(*) from cron_runs")).toBe("1");
  const log = {timestamp:Date.now()/1000,trace_id:newId(),level:"info",body:"Erase me"};
  expect((await post(dsnFor(project,server),`{}\n{"type":"log","item_count":1,"content_type":"application/vnd.sentry.items.log+json"}\n${JSON.stringify({items:[log]})}\n`)).ok).toBe(true);
  expect(await database.sql("select count(*) from logs")).toBe("1");
  await database.sql(`insert into transaction_groups(project_id,name,op,method) values(1, 'checkout', 'task', '')`);
  await database.sql(`select store_transaction_roots(1,array[row(gen_random_uuid(),gen_random_uuid(),int8send(1),null,
    now(),100,'checkout','task','','ok','prod','',false)::transaction_root])`);
  expect(await database.sql("select count(*) from transaction_chunks")).toBe("1");
  const token = await createToken(server, session, ["org:admin", "org:read"]);
  const headers = { authorization: `Bearer ${token}` };
  const url = server.url + "/api/0/organizations/acme/";
  await database.sql(`insert into events(day,project_id,event_id,issue_id,received_at,data)
    select e.day,1,gen_random_uuid(),e.issue_id,now(),e.data from generate_series(1,4096),(select * from events limit 1) e`);
  expect((await fetch(url, { method: "DELETE", headers, body: JSON.stringify({ name: "Acme" }) })).status).toBe(204);
  expect((await fetch(url, { headers })).status).toBe(404);
  expect((await fetch(publicPage)).status).toBe(404);
  expect((await beat(server.url)).status).toBe(404);
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_cleanup' and wait_event='PgSleep'";
  const blocker = database.sql(`begin; set application_name='hold_cleanup'; select event_id from events order by day desc,event_id desc limit 1 for update; select pg_sleep(50); rollback`).catch(() => undefined);
  try {
    await until("last event locked", async () => await database.sql(`select count(*) ${holding}`) === "1");
    await database.sql("update organizations set delete_after=now()-interval '1 second'");
    await until("first batch removed", async () => Number(await database.sql("select count(*) from events")) < 4097);
    expect((await fetch(server.url + "/internal/organization", { method: "DELETE", headers: { ...session, "X-Organization": "acme" }, body: JSON.stringify({ name: "Acme", cancelDeletion: true }) })).status).toBe(409);
    await server.kill();
    expect(Number(await database.sql("select count(*) from events"))).toBeGreaterThan(0);
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await blocker;
  }
  const replicas = await Promise.all([Server.start(database), Server.start(database)]);
  await until("organization removed", async () => await database.sql("select count(*) from organizations") === "0");
  for (const replica of replicas) expect((await beat(replica.url)).status).toBe(404);
  const tables = await database.sql(`select string_agg(relname,' ' order by relname) from pg_class where relkind in ('r','p') and not relispartition and relnamespace='public'::regnamespace`);
  expect(tables.split(" ").sort()).toEqual(`${instance} ${organization}`.split(/\s+/).sort());
  const counts = organization.split(/\s+/).map(table => `select '${table}' where exists(select from ${table})`);
  expect(await database.sql(counts.join(" union all "))).toBe("");
  expect(await database.sql("select count(*) from operator_audit")).not.toBe("0");
});

test("two operators cannot both close their accounts", async ({ database, server }) => {
  const first = await setUp(server);
  const other = await Server.start(database);
  const email = "second@example.org";
  await database.sql(`insert into users(email,password_hash,is_operator) select '${email}',password_hash,true from users`);
  const login = await fetch(other.url + "/internal/login", { method: "POST", body: JSON.stringify({ ...owner, email }) });
  const second = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
  const close = (host: Server, headers: typeof second, email: string, organizations: string[]) => fetch(host.url + "/api/0/users/me/", {
    method: "DELETE", headers, body: JSON.stringify({ email, organizations }),
  });
  expect((await close(server, first, owner.email, [])).status).toBe(409);
  const results = await queuedWrites(database, () => close(server, first, owner.email, ["acme"]), () => close(other, second, email, []));
  expect(results.map(r => r.status)).toEqual([204, 409]);
  expect(await database.sql("select email from users where is_operator and not suspended")).toBe(email);
  expect(await database.sql("select count(*) from sessions where user_id=1")).toBe("0");
  expect(await database.sql("select count(*) from organizations where delete_after>now()")).toBe("1");
});

test("owners can cancel from an empty account and keep other people's history", async ({ database, server, page, context }) => {
  const cookie = await logIn(server, context);
  const dsn = dsnFor(await createProject(server, { cookie }), server);
  expect((await post(dsn, envelope(newId()))).status).toBe(200);
  await page.goto(server.url + "/organizations/acme/organization");
  await page.getByLabel("Type Acme to confirm").fill("Acme");
  await page.getByRole("button", { name: "Delete organization" }).click();
  await page.getByRole("button", { name: "Cancel deletion" }).click();
  await expect(page.getByLabel("Organization name", { exact: true })).toHaveValue("Acme");
  const token = await createToken(server, { cookie }, ["org:read"]);
  await database.sql(`insert into users(email,password_hash,is_operator) select 'second@example.org',password_hash,true from users;
    insert into members(organization_id,user_id,role) values(1,2,'owner');
    update users set name='First owner' where id=1;
    insert into secondary_emails values(1,'alt@example.org',true);
    insert into authenticators(user_id,kind,credential) values(1,'totp','sample');
    insert into recovery_codes values(1,'salt','digest');
    insert into login_identities values('https://id.example.org','subject',1);
    insert into password_links values(1,'token',now()+interval '1 hour');
    insert into issue_assignments(issue_id,member_id) select 1,id from members where user_id=1;
    insert into invitations(organization_id,inviter_id,email,role,token_hash) select 1,id,'pending@example.org','member','invite' from members where user_id=1;
    insert into issue_comments(issue_id,user_id,body) values (1,1,'First'),(1,2,'Second');
    insert into assignment_activity(issue_id,actor_id,assignee) values (1,1,'First'),(1,2,'Second');
    insert into organizations(name,slug) values ('North','north');
    insert into members(organization_id,user_id,role) values(2,1,'owner')`);
  await page.goto(server.url + "/organizations/acme/profile");
  const close = page.getByRole("button", { name: "Close account" });
  await page.getByLabel("Delete North (you are the only owner)").check();
  await page.getByLabel(`Type ${owner.email} to confirm`).fill(owner.email);
  for (const [width, colorScheme] of [[1280, "light"], [360, "dark"]] as const) {
    await page.setViewportSize({ width, height: 860 });
    await page.emulateMedia({ colorScheme });
    await close.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (process.env.EVIDENCE_546) await page.screenshot({ path: `../.tmp/evidence/${colorScheme}-${width}.png` });
  }
  await close.click();
  await expect(page).toHaveURL(/\/login$/);
  expect((await fetch(server.url + "/api/0/organizations/", { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
  for (const table of ["login_identities", "secondary_emails", "authenticators", "recovery_codes", "password_links", "issue_assignments", "invitations", "api_tokens"]) {
    expect(await database.sql(`select count(*) from ${table}`), table).toBe("0");
  }
  expect(await database.sql("select slug from organizations where delete_after is not null")).toBe("north");
  expect(await database.sql("select body,user_id,former_author from issue_comments order by id")).toBe("First||First owner\nSecond|2|");
  expect(await database.sql("select assignee,actor_id,former_actor from assignment_activity order by id")).toBe("First||First owner\nSecond|2|");
});

test("only one replica restores a pending organization", async ({ database, server }) => {
  const { cookie } = await setUp(server);
  const replica = await Server.start(database);
  const change = (host: Server, cancelDeletion: boolean) => fetch(host.url + "/internal/organization", {
    method: "DELETE", headers: { cookie, "X-Organization": "acme" }, body: JSON.stringify({ name: "Acme", cancelDeletion }),
  });
  expect((await change(server, false)).status).toBe(204);
  const responses = await queuedWrites(database, () => change(server, true), () => change(replica, true), "select id from organizations for update");
  expect(responses.map(r => r.status)).toEqual([204, 409]);
  expect(await database.sql("select slug from organizations where delete_after is null")).toBe("acme");
});

test("closure requires a recent session and the current primary address", async ({ database, server }) => {
  const { cookie } = await setUp(server);
  const close = (email: string) => fetch(server.url + "/api/0/users/1/", { method: "DELETE", headers: { cookie }, body: JSON.stringify({ email, organizations: ["acme"] }) });
  expect((await close("wrong@example.org")).status).toBe(400);
  await database.sql("update sessions set created_at=now()-interval '3 hours'");
  expect((await close(owner.email)).status).toBe(403);
  expect(await database.sql("select slug from organizations where delete_after is null")).toBe("acme");
});

test("owners receive notice, retain both slugs and restore invitations", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const server = await Server.start(database, smtp.options({}));
    const { cookie } = await setUp(server);
    const token = await createToken(server, { cookie }, ["org:admin"]);
    const headers = { authorization: `Bearer ${token}` };
    const path = server.url + "/api/0/organizations/";
    const put = (body: object) => fetch(path + "renamed/", { method: "PUT", headers, body: JSON.stringify(body) });
    expect((await fetch(path + "acme/", { method: "PUT", headers, body: JSON.stringify({ slug: "renamed" }) })).status).toBe(200);
    const invite = await fetch(server.url + "/internal/members", { method: "POST", headers: { cookie }, body: JSON.stringify({ email: "invited@example.org", orgRole: "member", sendInvite: false }) });
    const link = new URL((await invite.json()).inviteLink);
    const preview = () => fetch(server.url + "/internal/invitation", { method: "POST", body: JSON.stringify({ token: link.hash.slice(1) }) });
    expect((await preview()).status).toBe(200);
    expect((await fetch(path + "renamed/", { method: "DELETE", headers, body: JSON.stringify({ name: "Acme" }) })).status).toBe(204);
    expect((await preview()).status).toBe(404);
    expect(smtp.mails.filter(m => m.mail.subject === "Organization scheduled for deletion").map(m => m.to)).toEqual([[owner.email]]);
    for (const slug of ["acme", "renamed"]) {
      const result = await fetch(server.url + "/internal/organizations", { method: "POST", headers: { cookie }, body: JSON.stringify({ name: "Another", slug }) });
      expect(result.status).toBe(400);
    }
    expect((await put({ name: "Forbidden" })).status).toBe(404);
    expect((await put({ cancelDeletion: true })).status).toBe(204);
    expect((await preview()).status).toBe(200);
  } finally { await smtp.stop(); }
});

test("cleanup retires archived objects and a second replica cannot reverse it", async ({ database }) => {
  const archive = await mkdtemp(`${tmpdir()}/failsafe-546-`);
  try {
    await chmod(archive, 0o777);
    const initial = await Server.start(database);
    const { cookie } = await setUp(initial);
    const project = await createProject(initial, { cookie });
    expect((await post(dsnFor(project, initial), envelope(newId()))).status).toBe(200);
    await initial.kill();
    await database.sql(`do $$ declare d date := (now() at time zone 'utc')::date - 3; begin
      execute format('create table if not exists events_%s partition of events for values from (%L) to (%L)', to_char(d,'YYYYMMDD'),d,d+1);
      update events set day=d, received_at=received_at-interval '3 days';
    end $$`);
    const options = { env: { ARCHIVE_DIR: "/archive", ARCHIVE_DAYS: "1" }, archive };
    const a = await Server.start(database, options);
    await until("archive live", async () => await database.sql("select count(*) from archive_objects where live") === "1");
    expect(await readdir(archive)).toHaveLength(1);
    const b = await Server.start(database, options);
    const change = (host: Server, cancelDeletion: boolean) => fetch(host.url + "/internal/organization", {
      method: "DELETE", headers: { cookie, "X-Organization": "acme" }, body: JSON.stringify({ name: "Acme", cancelDeletion }),
    });
    expect((await change(a, false)).status).toBe(204);
    // Both requests see the old deadline before the lock. Commit the new
    // deadline while they wait, so neither can revive the project.
    const attempts = await queuedWrites(database, () => change(a, true), () => change(b, true),
      "update organizations set delete_after=now()-interval '1 second'", true);
    expect(attempts.map(r => r.status)).toEqual([409, 409]);
    await until("organization gone", async () => await database.sql("select count(*) from organizations") === "0");
    await a.kill();
    await a.restart();
    await until("archive collected", async () => await database.sql("select count(*) from archive_objects") === "0");
    expect(await readdir(archive)).toEqual([]);
  } finally { await rm(archive, { recursive: true, force: true }); }
});
