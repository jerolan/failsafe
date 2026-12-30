import { QueryFindings } from "./QueryFindings";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { api, projectsQuery } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { GroupTrend } from "./GroupTrend";
import { Time } from "../components/Time";
import { useTitle } from "../title";

interface Transaction {
  id: string;
  project: string;
  slug: string;
  name: string;
  op: string;
  status: string;
  method: string;
  sampled: boolean;
  environment: string;
  duration: number;
  started: string;
}

interface Group {
  id: number;
  transaction: string;
  projectName: string;
  slug: string;
  op: string;
  method: string;
  count: number;
  avgDuration: number;
  p50: number;
  p75: number;
  p95: number;
  p99: number;
  errorRate: number;
  sampled: boolean;
}

const milliseconds = new Intl.NumberFormat("en", { maximumFractionDigits: 3 });

export function Performance() {
  const [params] = useSearchParams();
  if (params.get("view") === "findings") return <QueryFindings />;
  return params.get("view") === "trend" ? <GroupTrend /> : <PerformanceList />;
}

function PerformanceList() {
  useTitle("Performance");
  const [params, setParams] = useSearchParams();
  const projects = useQuery(projectsQuery);
  const groups = params.get("view") !== "transactions";
  const query = new URLSearchParams(params);
  if (groups) query.set("view", "groups");
  function view(group?: Group, destination = "transactions") {
    const next = new URLSearchParams(params);
    next.delete("page");
    next.delete("sort");
    next.delete("group");
    if (groups) next.set("view", destination);
    else next.delete("view");
    if (group) {
      next.set("group", String(group.id));
      next.set("project", group.slug);
      next.set("name", group.transaction);
      next.set("op", group.op);
    }
    return `/performance?${next}`;
  }
  const list = useQuery({
    queryKey: ["performance", params.toString()],
    queryFn: ({ signal }) => api<(Group | Transaction)[]>(`/performance?${query}`, { signal }),
  });
  const page = Number(params.get("page") || 0);
  function change(fields: Record<string, string>) {
    const next = new URLSearchParams(params);
    next.delete("page");
    for (const [key, value] of Object.entries(fields)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (["project", "name", "op"].some(key => key in fields && next.get(key) !== params.get(key))) next.delete("group");
    if (fields.start !== undefined && fields.start !== (params.get("start") ?? "")) next.delete("end");
    setParams(next);
  }
  function apply(form: HTMLFormElement) {
    const data = new FormData(form);
    change(Object.fromEntries(Array.from(data, ([key, value]) => [key, String(value)])));
  }
  const filtered = ["project", "environment", "name", "op", "status", "group", "start", "end"].some(key => params.has(key));
  return <>
    <div className="page-header"><h1>Performance</h1>
      <Link to={`/performance?view=findings&project=${encodeURIComponent(params.get("project") ?? "")}`}>Query findings</Link>
      <Link to={view()}>{groups ? "Individual transactions" : "Transaction groups"}</Link>
    </div>
    <form className="filters performance" key={params.toString()} onSubmit={event => {
      event.preventDefault();
      apply(event.currentTarget);
    }}>
      <label>Project<select name="project" value={params.get("project") ?? ""} onChange={e => apply(e.currentTarget.form!)}>
        <option value="">All projects</option>
        {projects.data?.map(p => <option key={p.slug} value={p.slug}>{p.name} ({p.slug})</option>)}
      </select></label>
      <label>Interval<select name="start" value={params.get("start") ?? ""} onChange={e => apply(e.currentTarget.form!)}>
        {params.has("end") && <option value={params.get("start") ?? ""}>Custom interval</option>}
        <option value="now-1h">Last hour</option><option value="now-24h">Last 24 hours</option>
        <option value="now-7d">Last 7 days</option><option value="">Last 14 days</option>
        <option value="now-30d">Last 30 days</option><option value="now-90d">Last 90 days</option>
      </select></label>
      <label>Order<select name="sort" value={params.get("sort") ?? ""} onChange={e => apply(e.currentTarget.form!)}>
        {groups ? <>
          <option value="">Highest average</option><option value="-count">Most transactions</option>
          {[50, 75, 95, 99].map(p => <option key={p} value={`-p${p}`}>Highest p{p}</option>)}
          <option value="-failures">Highest failure rate</option>
        </> : <>
        <option value="">Newest first</option><option value="oldest">Oldest first</option>
        <option value="slowest">Slowest first</option><option value="fastest">Fastest first</option>
        </>}
      </select></label>
      <label>Transaction name<input name="name" type="search" defaultValue={params.get("name") ?? ""} placeholder="Search names" /></label>
      <label>Environment<input name="environment" defaultValue={params.get("environment") ?? ""} /></label>
      <label>Operation<input name="op" defaultValue={params.get("op") ?? ""} /></label>
      <label>Status<input name="status" defaultValue={params.get("status") ?? ""} /></label>
      <button className="primary">Apply</button>
      {filtered && <Link to="/performance">Clear filters</Link>}
    </form>
    {projects.isError ? <ErrorMessage error={projects.error} onRetry={() => projects.refetch()} />
      : list.isError ? <ErrorMessage error={list.error} onRetry={() => list.refetch()} />
      : !list.data ? <Loading />
      : !list.data.length ? <Empty title={filtered || page ? "No matching transactions" : "No transactions yet"}>
        {filtered || page ? <Link to="/performance">Show all transactions</Link> : <p>Enable tracing in your Sentry SDK and send a transaction with your project DSN.</p>}
      </Empty> : <>
        <p className="performance-note">Only stored transactions are shown. {list.data.some(t => t.sampled) && "SDK sampling is active. Counts are not extrapolated."}</p>
        {groups ? <>
          <table className="list transactions groups" aria-label="Transaction groups">
            <thead><tr><th scope="col">Transaction</th>
              {["Count", "Average", "p50", "p75", "p95", "p99", "Failure rate"].map(label => <th className="number" scope="col" key={label}>{label}</th>)}
            </tr></thead>
            <tbody>{list.data.slice(0, 50).map(g => "transaction" in g && <tr key={g.id}>
              <td><Link className="title" to={view(g)}>{g.transaction}</Link>
                <small>{g.method && <strong>{g.method} · </strong>}{g.projectName} · {g.op}</small>
                <Link to={view(g, "trend")}>Trend and queries</Link></td>
              <td className="number" data-label="Count">{g.count.toLocaleString("en")}</td>
              {(["avgDuration", "p50", "p75", "p95", "p99"] as const).map(key =>
                <td key={key} className="number" data-label={key === "avgDuration" ? "Average" : key}>{milliseconds.format(g[key])} ms</td>)}
              <td className="number" data-label="Failure rate">{g.errorRate}%</td>
            </tr>)}</tbody>
          </table>
        </> : <table className="list transactions" aria-label="Transactions">
          <thead><tr>{["Transaction", "Project", "Environment", "Operation", "Status", "Duration", "Started"].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{list.data.slice(0, 50).map(t => "started" in t && <tr key={`${t.slug}:${t.id}`}>
            <td><Link className="title" to={`/performance/${t.slug}/${t.id}`}>{t.name}</Link><small>{t.method}</small></td>
            <td data-label="Project"><Link to={`/projects/${t.slug}`}>{t.project}</Link></td>
            <td data-label="Environment">{t.environment || "None"}</td>
            <td data-label="Operation">{t.op}</td>
            <td data-label="Status">{t.status}</td>
            <td data-label="Duration" className="number">{milliseconds.format(t.duration)} ms</td>
            <td data-label="Started"><Time at={t.started} /></td>
          </tr>)}</tbody>
        </table>}
        {(page > 0 || list.data.length > 50) && <nav className="actions list-pager" aria-label="Transaction pages">
          <button disabled={!page} onClick={() => change({ page: String(page - 1) })}>Previous</button>
          <button disabled={list.data.length <= 50} onClick={() => change({ page: String(page + 1) })}>Next</button>
        </nav>}
      </>}
  </>;
}
