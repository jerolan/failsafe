import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api, projectsQuery } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { useTitle } from "../title";

type Check = { startCheck: string; isUp: boolean | null; responseTime: number | null; detail: string | null };
type Cron = {
  schedule: {type: string; unit?: string; value: string | number}; timezone: string;
  checkin_margin: number; max_runtime: number; failure_issue_threshold: number; recovery_threshold: number;
};
type Monitor = {
  cron?: Cron; slug?: string; muted: boolean; disabled: boolean; preview?: string[]; running: number;
  id: number; name: string; monitorType: string; url: string; interval: number; timeout: number | null;
  expectedStatus: number | null; expectedBody: string; confirmationThreshold: number; recoveryThreshold: number;
  projectID: string | null; projectName: string | null; environmentID: number | null; envName: string | null;
  hasHeartbeatURL: boolean; lastReceipt: string | null;
  incidentID: number | null; isUp: boolean | null; lastChange: string | null; checks: Check[];
};
const state = (up: boolean | null) => up === null ? "Unknown" : up ? "Up" : "Down";
const date = (value: string) => <time dateTime={value}>{new Date(value).toLocaleString()}</time>;

export function Uptime({ canEdit }: { canEdit: boolean }) {
  const { monitor } = useParams();
  useTitle("Uptime");
  const [params, setParams] = useSearchParams();
  const sort = params.get("sort") ?? "-created";
  const cursor = params.get("cursor") ?? "";
  const list = useQuery({ queryKey: ["monitors", sort, cursor], enabled: !monitor, refetchInterval: 5000,
    queryFn: ({ signal }) => api<{ items: Monitor[]; previous: string; next: string }>(
      `/monitors?${new URLSearchParams({ sort, cursor, pageInfo: "1" })}`, { signal }) });
  if (monitor === "new" && canEdit) return <Editor />;
  if (monitor) return <Detail key={monitor} id={monitor} canEdit={canEdit} />;
  return <>
    <div className="page-header"><h1>Uptime</h1>{canEdit && <Link className="button primary" to="/uptime/new">Create monitor</Link>}</div>
    <p><Link to="/uptime/status-pages">Status pages</Link></p>
    {list.error ? <ErrorMessage error={list.error} onRetry={() => list.refetch()} /> : !list.data ? <Loading /> : !list.data.items.length && cursor ? <Link to="/uptime">Return to the first page</Link> : !list.data.items.length ?
      <Empty title="No monitors"><p>Watch a website, TCP service or recurring job.</p></Empty> : <>
        <label>Sort by <select value={sort} onChange={e => setParams({ sort: e.target.value })}>
          <option value="-created">Newest first</option><option value="created">Oldest first</option><option value="name">Name</option>
          <option value="-name">Name (Z–A)</option><option value="project">Project</option><option value="-project">Project (Z–A)</option><option value="status">Down first</option><option value="-status">Up first</option>
        </select></label>
        <table className="list uptime"><thead><tr><th>Monitor</th><th>Status</th></tr></thead><tbody>
          {list.data.items.map(m => <tr key={m.id}><td><Link to={`/uptime/${m.id}`}>{m.name}</Link><br />{m.projectName ?? "Organization"} · {m.monitorType}{m.cron && ` · ${m.envName}${m.disabled ? " · Disabled" : ""}`}</td>
            <td>{state(m.isUp)}{m.lastChange && <><br />Since {date(m.lastChange)}</>}</td></tr>)}
        </tbody></table>
        <nav aria-label="Monitor pages">
          <button disabled={!list.data.previous} onClick={() => setParams({ sort, cursor: list.data!.previous })}>Previous</button>{" "}
          <button disabled={!list.data.next} onClick={() => setParams({ sort, cursor: list.data!.next })}>Next</button>
        </nav>
      </>}
  </>;
}

function Detail({ id, canEdit }: { id: string; canEdit: boolean }) {
  const [editing, setEditing] = useState(false);
  const navigate = useNavigate();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["monitor", id], queryFn: ({ signal }) => api<Monitor>(`/monitors/${id}`, { signal }), refetchInterval: editing ? false : 2000 });
  const remove = useMutation({ mutationFn: () => api(`/monitors/${id}`, { method: "DELETE" }), onSuccess: async () => {
    await client.invalidateQueries({ queryKey: ["monitors"] });
    navigate("/uptime", { replace: true });
  }});
  const m = query.data;
  if (query.error) return <ErrorMessage error={query.error} onRetry={() => query.refetch()} />;
  if (!m) return <Loading />;
  if (editing) return <Editor monitor={m} close={() => setEditing(false)} />;
  return <div className="uptime">
    <Link to="/uptime">All monitors</Link>
    <div className="page-header"><h1>{m.name}</h1>{canEdit && <button onClick={() => setEditing(true)}>Edit monitor</button>}</div>
    <p><strong>{state(m.isUp)}</strong>{m.lastChange && <> since {date(m.lastChange)}</>}</p>
    {m.cron ? <>
      <p>{m.projectName} · {m.envName} · {m.slug}</p>
      <p>{m.disabled ? "Disabled" : `${m.running} in progress`}{m.muted && " · Alerts muted"}</p>
      <p>{m.cron.schedule.type === "interval" ? `Every ${m.cron.schedule.value} ${m.cron.schedule.unit}(s)` : m.cron.schedule.value} · {m.cron.timezone}</p>
      <p>Start margin: {m.cron.checkin_margin} min. Maximum runtime: {m.cron.max_runtime} min.</p>
      {m.preview && <><h2>Upcoming runs (your local time)</h2><ol>{m.preview.map(run => <li key={run}>{date(run)}</li>)}</ol></>}
    </> : <p>{m.projectName ?? "Organization"} {m.envName} · {m.monitorType} every {m.interval} s{m.monitorType !== "Heartbeat" && <> · Timeout {m.timeout ?? 5} s</>}</p>}
    {m.monitorType === "Heartbeat" && <>
      <p>Last receipt: {m.lastReceipt ? date(m.lastReceipt) : "None"}</p>
      {canEdit && <Heartbeat monitor={m} />}
    </>}
    <p>{m.url}</p><p>Down after {m.cron?.failure_issue_threshold ?? m.confirmationThreshold} consecutive failures. Up after {m.cron?.recovery_threshold ?? m.recoveryThreshold} consecutive successes.</p>
    {m.incidentID && <p><Link to={`/issues/${m.incidentID}`}>View downtime issue</Link></p>}
    {!m.projectID && <p>Link this monitor to a project to open issues and send downtime alerts.</p>}
    <History id={m.id} recent={m.checks} />
    {remove.error && <ErrorMessage error={remove.error} />}
    {canEdit && <button disabled={remove.isPending} onClick={() => { if (confirm("Delete this monitor and its check history?")) remove.mutate(); }}>Delete monitor</button>}
  </div>;
}

function Heartbeat({ monitor }: { monitor: Monitor }) {
  const [address, setAddress] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const rotating = monitor.hasHeartbeatURL || !!address;
  async function generate() {
    if (rotating && !confirm("Invalidate the current heartbeat URL immediately?")) return;
    setBusy(true);
    setAddress("");
    setMessage("");
    try {
      const result = await api<{ heartbeatEndpoint: string }>(`/monitors/${monitor.id}/rotate`, { method: "POST" });
      setAddress(result.heartbeatEndpoint);
    } catch {
      setMessage("Could not generate the URL. Try again.");
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setMessage("Copied");
    } catch {
      setMessage("Select the URL and copy it manually.");
    }
  }
  return <section aria-label="Heartbeat setup">
    <p>Send a POST after each successful run. Keep the URL secret. You can only see it when you generate it.</p>
    <button disabled={busy} onClick={generate}>{rotating ? "Rotate" : "Generate"} heartbeat URL</button>
    {address && <><label className="field">Secret URL<input readOnly value={address} onFocus={e => e.target.select()} /></label>
      <button onClick={copy}>Copy URL</button>{" "}<button onClick={() => { setAddress(""); setMessage(""); }}>Hide URL</button></>}
    <p role="status">{message}</p>
  </section>;
}

function Editor({ monitor: m, close }: { monitor?: Monitor; close?: () => void }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const [kind, setKind] = useState(m?.monitorType ?? "GET");
  const cron = kind === "Cron";
  const [schedule, setSchedule] = useState(m?.cron?.schedule.type ?? "interval");
  const [project, setProject] = useState(m?.projectID ?? "");
  const projects = useQuery(projectsQuery);
  const slug = projects.data?.find(p => String(p.id) === project)?.slug;
  const envs = useQuery({ queryKey: ["monitor-environments", slug], enabled: !!slug,
    queryFn: ({ signal }) => api<{id: number; name: string}[]>(`/projects/${slug}/environments?visibility=all`, { signal }) });
  const form = useForm(async v => {
    const result = await api<Monitor>(m ? `/monitors/${m.id}` : "/monitors", { method: m ? "PUT" : "POST", body: {
      ...(cron ? {slug: v.job, environment: v.env, muted: !!v.mute, disabled: !!v.disable,
        cron: { schedule: schedule === "interval" ? {type:schedule, value:Number(v.frequency), unit:v.unit} : {type:schedule, value:v.expression},
          timezone:v.timezone, checkin_margin:Number(v.margin), max_runtime:Number(v.runtime),
          failure_issue_threshold:Number(v.failures), recovery_threshold:Number(v.recovery) }} : {}),
      name: v.name, monitorType: kind, url: v.url, project: project || null, environmentID: Number(v.environment) || null,
      expectedStatus: Number(v.status) || null, expectedBody: v.body ?? "", interval: Number(v.interval), timeout: Number(v.timeout) || null,
      confirmationThreshold: Number(v.failures), recoveryThreshold: Number(v.recovery),
    }});
    client.setQueryData(["monitor", String(result.id)], result);
    await client.invalidateQueries({ queryKey: ["monitors"] });
    close?.();
    navigate(`/uptime/${result.id}`);
  });
  return <><h1>{m ? "Edit" : "Create"} monitor</h1>
    <form className="page-form uptime" onSubmit={form.onSubmit}>
      <Field label="Monitor name" name="name" defaultValue={m?.name} maxLength={200} required error={form.errorFor("name")} />
      <label className="field">Check type<select disabled={!!m?.cron} value={kind} onChange={e => setKind(e.target.value)}>
        <option>GET</option><option>POST</option><option value="Ping">Ping (HEAD)</option><option>TCP Port</option><option>Heartbeat</option>{(!m || m.cron) && <option>Cron</option>}</select></label>
      {!cron && kind !== "Heartbeat" && <Field label="Target" name="url" required maxLength={2000} defaultValue={m?.url} placeholder={kind === "TCP Port" ? "host:443" : "https://example.org/health"} error={form.errorFor("url")} />}
      {kind === "POST" && <p>Use an endpoint that accepts repeated empty POST requests.</p>}
      {(kind === "GET" || kind === "POST") && <><Field label="Expected status" name="status" placeholder="Any 2xx" type="number" min={100} max={599} defaultValue={m?.expectedStatus ?? ""} />
        <Field label="Expected text" name="body" defaultValue={m?.expectedBody} maxLength={2000} /></>}
      <label className="field">Project<select required={cron} disabled={!!m?.cron} value={project} onChange={e => setProject(e.target.value)}><option value="">Organization only</option>
        {projects.data?.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      {!cron && project && envs.data && <label className="field">Environment<select key={project} name="environment" defaultValue={project === m?.projectID ? m.environmentID ?? "" : ""}>
        <option value="">None</option>{envs.data.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select></label>}
      {cron ? <>
        <Field label="Job slug" name="job" required readOnly={!!m} defaultValue={m?.slug} maxLength={50} hint="Use this slug in your SDK check-ins." />
        <Field label="Job environment" name="env" required readOnly={!!m} defaultValue={m?.envName ?? "production"} maxLength={64} />
        <label><input type="checkbox" name="mute" defaultChecked={m?.muted} /> Mute this environment</label>
        <p>All environments for this job share the schedule and thresholds. SDK configuration can update them.</p>
        <label className="field">Schedule<select value={schedule} onChange={e => setSchedule(e.target.value)}><option value="interval">Interval</option><option value="crontab">Crontab</option></select></label>
        {schedule === "interval" ? <>
          <Field label="Run every" name="frequency" required type="number" min={1} defaultValue={m?.cron?.schedule.type === "interval" ? m.cron.schedule.value : 1} />
          <label className="field">Unit<select name="unit" defaultValue={m?.cron?.schedule.unit ?? "day"}>{["minute","hour","day","week","month","year"].map(u => <option key={u}>{u}</option>)}</select></label>
        </> : <Field label="Crontab expression" name="expression" required defaultValue={m?.cron?.schedule.type === "crontab" ? m.cron.schedule.value : "0 9 * * *"} />}
        <Field label="Time zone" name="timezone" required defaultValue={m?.cron?.timezone ?? "UTC"} hint="For example, America/New_York" />
        <Field label="Start margin (minutes)" name="margin" type="number" required min={1} max={40320} defaultValue={m?.cron?.checkin_margin ?? 1} />
        <Field label="Maximum runtime (minutes)" name="runtime" type="number" required min={1} max={10080} defaultValue={m?.cron?.max_runtime ?? 30} />
        <label><input type="checkbox" name="disable" defaultChecked={m?.disabled} /> Disable this job in all environments</label>
      </> : <Field label="Interval (seconds)" name="interval" type="number" required min={1} max={86400} defaultValue={m?.interval ?? 60} />}
      {!cron && kind !== "Heartbeat" && <Field label="Timeout (seconds)" name="timeout" type="number" min={1} max={60} defaultValue={m?.timeout ?? ""} placeholder="5" />}
      <Field label="Failures before down" name="failures" type="number" required min={1} max={cron ? 720 : 100} defaultValue={m?.cron?.failure_issue_threshold ?? m?.confirmationThreshold ?? 3} />
      <Field label="Successes before up" name="recovery" type="number" required min={1} max={cron ? 720 : 100} defaultValue={m?.cron?.recovery_threshold ?? m?.recoveryThreshold ?? 1} />
      {projects.error && <ErrorMessage error={projects.error} />}{envs.error && <ErrorMessage error={envs.error} />}
      {["project", "environmentID"].map(key => form.errorFor(key) && <p key={key} role="alert">{form.errorFor(key)}</p>)}
      {form.formError && <ErrorMessage error={form.formError} />}
      <div><button className="primary" disabled={form.busy || (!!project && !envs.data)}>Save monitor</button>{" "}
        {close ? <button type="button" onClick={close}>Cancel</button> : <Link to="/uptime">Cancel</Link>}</div>
    </form></>;
}

type Bucket = { start: string; total: number; unknown: number; meanMs: number | null };
type HistoryPage = Omit<Bucket, "start"> & {
  items: Check[]; previous: string; next: string; buckets: Bucket[]; successPercent: number | null;
};

function History({ id, recent }: { id: number; recent: Check[] }) {
  const [days, setDays] = useState("1");
  const [changes, setChanges] = useState(false);
  const [cursor, setCursor] = useState("");
  const params = new URLSearchParams({ summary: "1", days, cursor, limit: "25" });
  if (changes) params.set("is_change", "true");
  const query = useQuery({ queryKey: ["checks", id, days, changes, cursor], refetchInterval: cursor ? false : 5000,
    queryFn: ({ signal }) => api<HistoryPage>(`/monitors/${id}/checks?${params}`, { signal }) });
  const h = query.data;
  const peak = Math.max(0, ...(h?.buckets.map(b => b.meanMs ?? 0) ?? []));
  return <>
    <h2>Recent checks</h2>
    {recent.length ? <div className="check-strip" aria-label="Latest results, oldest first" role="list">
      {recent.slice().reverse().map(c => <span key={c.startCheck} role="listitem" data-state={state(c.isUp)} aria-label={`${new Date(c.startCheck).toLocaleString()} · ${state(c.isUp)}`} title={`${new Date(c.startCheck).toLocaleString()} · ${state(c.isUp)}`}>
        {c.isUp === null ? "?" : c.isUp ? "✓" : "×"}</span>)}
    </div> : <p>Waiting for the first check…</p>}
    <h2>History</h2>
    <label>History period <select value={days} onChange={e => { setDays(e.target.value); setCursor(""); }}>
      <option value="1">Last 24 hours</option><option value="7">Last 7 days</option><option value="90">Last 90 days</option>
    </select></label>
    {query.error ? <ErrorMessage error={query.error} onRetry={() => query.refetch()} /> : !h ? <Loading /> : <>
      <p><strong>{!h.total ? "No checks" : h.successPercent === null ? "Unknown" : `${h.successPercent}% successful`}</strong>
        {` · ${h.total} checks · ${h.unknown} unknown · Mean: ${h.meanMs === null ? "—" : `${h.meanMs} ms`}`}</p>
      <h3>Response time</h3>
      <div className="response-chart" role="img" aria-label={`Mean response time by ${days === "90" ? "day" : "hour"}, ${h.meanMs === null ? "no measurements" : `maximum ${peak} ms`}. Gaps have no measurements.`}>
        {h.buckets.map(b => <span key={b.start} title={`${new Date(b.start).toLocaleString()} · ${!b.total ? "No checks" : b.meanMs === null ? "Unknown" : `${b.meanMs} ms`}`}
          style={{ height: b.meanMs === null ? 0 : `${Math.max(2,100*b.meanMs/Math.max(1,peak))}%` }} />)}
      </div>
      <p>{days === "90" ? "Daily" : "Hourly"} mean · Peak {h.meanMs === null ? "—" : `${peak} ms`} · Oldest first</p>
      <details><summary>Response times by {days === "90" ? "day" : "hour"}</summary>
        <table className="list"><thead><tr><th>Period start</th><th>Checks</th><th>Mean</th></tr></thead>
          <tbody>{h.buckets.map(b => <tr key={b.start}><td>{date(b.start)}</td><td>{b.total} ({b.unknown} unknown)</td>
            <td>{!b.total ? "No checks" : b.meanMs === null ? "Unknown" : `${b.meanMs} ms`}</td></tr>)}</tbody>
        </table>
      </details>
    </>}
    <label><input type="checkbox" checked={changes} onChange={e => { setChanges(e.target.checked); setCursor(""); }} /> Changes only</label>
    {h && (h.items.length ? <table className="list"><thead><tr><th>Started</th><th>Result</th><th>Duration</th></tr></thead>
      <tbody>{h.items.map(c => <tr key={c.startCheck}><td>{date(c.startCheck)}</td><td>{state(c.isUp)}{c.detail && <><br />{c.detail}</>}</td>
        <td>{c.responseTime === null ? "—" : `${c.responseTime} ms`}</td></tr>)}</tbody></table> : <p>No matching checks.</p>)}
    <nav aria-label="Check history">
      <button disabled={!h?.previous} onClick={() => setCursor(h!.previous)}>Previous</button>{" "}
      <button disabled={!h?.next} onClick={() => setCursor(h!.next)}>Next</button>{" "}
      {cursor && <button onClick={() => setCursor("")}>Latest</button>}
    </nav>
  </>;
}
