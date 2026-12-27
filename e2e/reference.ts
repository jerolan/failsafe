// Starts GlitchTip 7.0.0 for side-by-side comparison. It stays on until
// `node reference.ts down`. `node reference.ts record` starts a new one and
// records its behavior for the tests, so that CI does not need GlitchTip.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { docker, until } from "./harness.ts";
import { alerts, cases, lifecycle, observe, releases, retention, searches, sourceMaps } from "./reference/cases.ts";

const image = "glitchtip/glitchtip:7.0.0";
const network = "failsafe-reference";
const postgres = `${network}-postgres`;
const app = `${network}-app`;
export const url = "http://127.0.0.1:18210";
// GlitchTip gives this fixed token to its development environment.
const token = "d".repeat(64);

export const manage = (code: string) => docker("exec", app, "python", "manage.py", "shell", "-v", "0", "-c", code);

export const api = async (path: string, change?: unknown) => {
  const response = await fetch(`${url}/api/0/${path}`, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(change !== undefined && { method: "PUT", body: JSON.stringify(change) }),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
};

/** Creates projects with their own keys, so that cases do not mix. */
export async function createProjects(count: number) {
  const out = await manage(`
from uuid import uuid4
from apps.projects.models import Project, ProjectKey
from apps.organizations_ext.models import Organization
for _ in range(${count}):
    slug = "p" + uuid4().hex[:8]
    p = Project.objects.create(slug=slug, name=slug, organization=Organization.objects.get(slug="org"))
    print("KEY", slug, p.id, ProjectKey.objects.get(project=p).public_key.hex)`);
  return [...out.matchAll(/KEY (\w+) (\d+) (\w+)/g)].map(([, slug, id, key]) => ({
    slug: slug!,
    id: id!,
    dsn: `${url.replace("//", `//${key}@`)}/${id}`,
  }));
}

/** Stores the behavior of a new GlitchTip in `reference/ingest.json`, `events.json`, `searches.json`, `statuses.json`, `releases.json`, `sourcemaps.json`, `alerts.json`, and `retention.json`. */
async function record() {
  await down();
  await up();
  const projects = await createProjects((await cases()).length + 1);
  const observations = await observe(
    projects.map(({ dsn }) => dsn),
    async () => {
      // GlitchTip processes events after it answers.
      await sleep(15_000);
      const out = await manage(`
import json
from django.db.models import Count
from apps.issue_events.models import Issue
for id in [${projects.map(({ id }) => id)}]:
    issues = Issue.objects.filter(project_id=id).annotate(events=Count("issueevent"))
    print("ISSUES", json.dumps([f"{i.title} | {i.get_level_display()} | {i.events}" for i in issues]))`);
      return [...out.matchAll(/^ISSUES (.*)$/gm)].map(([, issues]) => JSON.parse(issues!) as string[]);
    },
  );
  await writeFile(join(import.meta.dirname, "reference/ingest.json"), `${JSON.stringify(observations, null, 1)}\n`);
  const names = (await cases()).map(({ name }) => name).filter((name) => name.startsWith("sdk "));
  const out = await manage(`
import json
from apps.issue_events.models import Issue, IssueEvent
for id in [${projects.slice(0, names.length).map(({ id }) => id)}]:
    seen = {}
    for issue in Issue.objects.filter(project_id=id):
        e = IssueEvent.objects.filter(issue=issue).order_by("-timestamp", "-id").first()
        values = lambda name: (lambda v: v.get("values", []) if isinstance(v, dict) else v or [])(e.data.get(name))
        seen[issue.title] = {
            "tags": e.tags,
            "user": e.data.get("user") or {},
            "exceptions": [[x.get("type"), x.get("value"), len((x.get("stacktrace") or {}).get("frames") or [])] for x in values("exception")],
            "breadcrumbs": [b.get("message") for b in values("breadcrumbs")],
            "contexts": sorted(e.data.get("contexts") or {}),
        }
    print("EVENTS", json.dumps(seen, sort_keys=True))`);
  const events = [...out.matchAll(/^EVENTS (.*)$/gm)].map(([, seen], i) => [names[i]!, JSON.parse(seen!)]);
  const found: Record<string, string[]> = {};
  const slugs = new Map(names.map((name, i) => [projects[i]!.slug, name]));
  for (const search of searches) {
    const issues = (await api(`organizations/org/issues/?limit=100&${search}&${names.map((_, i) => `project=${projects[i]!.id}`).join("&")}`)) as { title: string; project: { slug: string } }[];
    found[search] = issues.map(({ title, project }) => `${slugs.get(project.slug)} | ${title}`).sort();
  }
  await writeFile(join(import.meta.dirname, "reference/searches.json"), `${JSON.stringify(found, null, 1)}\n`);
  const [one] = await createProjects(1);
  const issue = async () => (await api(`organizations/org/issues/?project=${one!.id}&query=`))[0] as { id: string; status: string };
  const statuses = await lifecycle(
    one!.dsn,
    async (status) => api(`issues/${(await issue()).id}/`, { status }),
    async () => {
      await sleep(8_000);
      return (await issue()).status;
    },
  );
  await writeFile(join(import.meta.dirname, "reference/statuses.json"), `${JSON.stringify(statuses, null, 1)}\n`);
  const [other] = await createProjects(1);
  await writeFile(join(import.meta.dirname, "reference/releases.json"), `${JSON.stringify(await releases(url, token, "org", other!.slug), null, 1)}\n`);
  await writeFile(join(import.meta.dirname, "reference/sourcemaps.json"), `${JSON.stringify(await recordSourceMaps(), null, 1)}\n`);
  await writeFile(join(import.meta.dirname, "reference/alerts.json"), `${JSON.stringify(await recordAlerts(), null, 1)}\n`);
  await writeFile(join(import.meta.dirname, "reference/retention.json"), `${JSON.stringify(await recordRetention(), null, 1)}\n`);
  await writeFile(join(import.meta.dirname, "reference/events.json"), `${JSON.stringify(Object.fromEntries(events), null, 1)}\n`);
}

export function recordAlerts() {
  const issueId = async (id: string) => ((await api(`organizations/org/issues/?project=${id}&query=`))[0] as { id: string }).id;
  return alerts({
    create: async () => {
      const [project] = await createProjects(1);
      return { project: project!.id, dsn: project!.dsn };
    },
    // GlitchTip processes events after it answers.
    age: () => sleep(75_000),
    addRule: (id, { quantity, minutes, environments = [] }) =>
      manage(`
import json
from apps.alerts.models import ProjectAlert
from apps.alerts.schema import ProjectAlertIn
rule = ProjectAlertIn(quantity=${quantity}, timespanMinutes=${minutes}, uptime=False, environments=json.loads('${JSON.stringify(environments)}'))
ProjectAlert.objects.create(project_id=${id}, quantity=rule.quantity, timespan_minutes=rule.timespan_minutes, environments=rule.environments)`),
    setStatus: async (id, status) => api(`issues/${await issueId(id)}/`, { status }),
    evaluate: async () => {
      await sleep(8_000);
      await manage(`
from asgiref.sync import async_to_sync
from apps.alerts.tasks import process_event_alerts
async_to_sync(process_event_alerts.func)()`);
    },
    read: async (id) => {
      const out = await manage(`
import json
from apps.alerts.models import Notification
print("ALERTS", json.dumps([i.title for n in Notification.objects.filter(project_alert__project_id=${id}) for i in n.issues.all()]))`);
      return JSON.parse(/^ALERTS (.*)$/m.exec(out)![1]!) as string[];
    },
  });
}

export async function recordRetention() {
  const projects = new Map<number, string>();
  return retention({
    create: async (days) => {
      const [project] = await createProjects(1);
      projects.set(days, project!.id);
      return project!.dsn;
    },
    // The time of an event is in its ID, which selects its partition.
    age: async () => {
      await sleep(10_000);
      await manage(`
from datetime import datetime, timedelta, UTC
from django.db import connection
from glitchtip.partition_manager import PartitionManager
today = datetime.now(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
for days, project in ${JSON.stringify([...projects].filter(([days]) => days))}:
    day = today - timedelta(days=days)
    PartitionManager().create_partitions_for_date_range(parent_table="issue_events_issueevent", start_date=day, end_date=day + timedelta(days=1), partition_interval="DAY", hash_buckets=None, hash_column="organization_id", key_type="uuid7")
    with connection.cursor() as c:
        c.execute("""update issue_events_issueevent e set timestamp = timestamp - make_interval(days => %s),
            id = (lpad(to_hex(('x' || left(replace(e.id::text, '-', ''), 12))::bit(48)::bigint - %s::bigint * 86400000), 12, '0') || right(replace(e.id::text, '-', ''), 20))::uuid
            from issue_events_issue i where i.id = e.issue_id and i.project_id = %s""", [days, days, project])
        assert c.rowcount == 1
        c.execute("update issue_events_issueindex x set last_seen = last_seen - make_interval(days => %s) from issue_events_issue i where i.id = x.issue_id and i.project_id = %s", [days, project])
        assert c.rowcount == 1`);
    },
    clean: () =>
      manage(`
from asgiref.sync import async_to_sync
from django.core.management import call_command
from apps.issue_events.maintenance import cleanup_old_issues
call_command("maintain_partitions")
async_to_sync(cleanup_old_issues)()`),
    read: async (days) => {
      const out = await manage(`
from apps.issue_events.models import Issue, IssueEvent
print("LEFT", Issue.objects.filter(project_id=${projects.get(days)}).count(), IssueEvent.objects.filter(issue__project_id=${projects.get(days)}).count())`);
      const [, issues, events] = /^LEFT (\d+) (\d+)$/m.exec(out)!;
      return { issues: Number(issues), events: Number(events) };
    },
  });
}

export async function recordSourceMaps() {
  const [project] = await createProjects(1);
  let last = 0;
  return sourceMaps({ url, token, org: "org", project: project!.slug }, project!.dsn, async () => {
    const out = await until("GlitchTip processes the event", async () => {
      const text = await manage(`
import json
from apps.issue_events.models import IssueEvent
events = IssueEvent.objects.filter(issue__project_id=${project!.id})
if events.count() == ${last + 1}:
    e = events.order_by("-timestamp", "-id").first()
    frames = [{
        "file": f.get("filename") or "", "function": f.get("function") or "", "line": f.get("lineno") or 0, "column": f.get("colno") or 0,
        "code": f.get("context_line") or "", "before": f.get("pre_context") or [], "after": f.get("post_context") or [], "in_app": bool(f.get("in_app")),
    } for f in (e.data["exception"]["values"] if "values" in e.data["exception"] else e.data["exception"])[0]["stacktrace"]["frames"]]
    print("SEEN", json.dumps({"title": e.issue.title, "culprit": e.transaction or "", "frames": frames}))`);
      return /^SEEN (.*)$/m.exec(text)?.[1];
    });
    last++;
    return JSON.parse(out);
  });
}

export async function up() {
  if (await docker("ps", "-q", "--filter", `name=^${app}$`)) return;
  await down();
  await docker("network", "create", "--subnet", "10.231.200.0/24", network);
  await docker(
    "run", "-d", "--name", postgres, "--network", network, "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "--tmpfs", "/var/lib/postgresql",
    "postgres:18-alpine", "-c", "max_locks_per_transaction=512",
  );
  await until("PostgreSQL is ready", async () => (await docker("exec", postgres, "pg_isready", "-h", "127.0.0.1", "-U", "postgres")) !== "");
  const env = {
    DATABASE_URL: `postgres://postgres:postgres@${postgres}:5432/postgres`,
    VALKEY_URL: "",
    SECRET_KEY: "reference",
    DEBUG: "true",
    GLITCHTIP_BOOTSTRAP_DEV: "true",
    ENABLE_ORGANIZATION_CREATION: "true",
    GLITCHTIP_URL: url,
    EMAIL_BACKEND: "django.core.mail.backends.console.EmailBackend",
  };
  await docker(
    "run", "-d", "--name", app, "--network", network, "-p", "127.0.0.1:18210:8000",
    ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    image, "./bin/run-all-in-one.sh",
  );
  await until("GlitchTip is ready", async () => Array.isArray(await api("organizations/")), 180_000);
}

export async function down() {
  await docker("rm", "-f", "-v", app, postgres).catch(() => {});
  await docker("network", "rm", network).catch(() => {});
}

if (import.meta.main) await { up, down, record }[process.argv[2] ?? "up"]!();
