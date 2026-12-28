import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { api, projectsQuery } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { Time } from "../components/Time";
import { useTitle } from "../title";

interface Transaction {
  id: string;
  project: string;
  slug: string;
  name: string;
  op: string;
  status: string;
  environment: string;
  duration: number;
  started: string;
}

const milliseconds = new Intl.NumberFormat("en", { maximumFractionDigits: 3 });

export function Performance() {
  useTitle("Performance");
  const [params, setParams] = useSearchParams();
  const projects = useQuery(projectsQuery);
  const list = useQuery({
    queryKey: ["performance", params.toString()],
    queryFn: ({ signal }) => api<Transaction[]>(`/performance?${params}`, { signal }),
  });
  const page = Number(params.get("page") || 0);
  function change(fields: Record<string, string>) {
    const next = new URLSearchParams(params);
    next.delete("page");
    for (const [key, value] of Object.entries(fields)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next);
  }
  function apply(form: HTMLFormElement) {
    const data = new FormData(form);
    change(Object.fromEntries(Array.from(data, ([key, value]) => [key, String(value)])));
  }
  const filtered = ["project", "environment", "name", "op", "status"].some(key => params.has(key));
  return <>
    <div className="page-header"><h1>Performance</h1></div>
    <form className="filters performance" key={params.toString()} onSubmit={event => {
      event.preventDefault();
      apply(event.currentTarget);
    }}>
      <label>Project<select name="project" value={params.get("project") ?? ""} onChange={e => apply(e.currentTarget.form!)}>
        <option value="">All projects</option>
        {projects.data?.map(p => <option key={p.slug} value={p.slug}>{p.name} ({p.slug})</option>)}
      </select></label>
      <label>Order<select name="sort" value={params.get("sort") ?? ""} onChange={e => apply(e.currentTarget.form!)}>
        <option value="">Newest first</option><option value="oldest">Oldest first</option>
        <option value="slowest">Slowest first</option><option value="fastest">Fastest first</option>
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
        <table className="list transactions" aria-label="Transactions">
          <thead><tr>{["Transaction", "Project", "Environment", "Operation", "Status", "Duration", "Started"].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{list.data.slice(0, 50).map(t => <tr key={`${t.slug}:${t.id}`}>
            <td><strong>{t.name}</strong></td>
            <td data-label="Project"><Link to={`/projects/${t.slug}`}>{t.project}</Link></td>
            <td data-label="Environment">{t.environment || "None"}</td>
            <td data-label="Operation">{t.op}</td>
            <td data-label="Status">{t.status}</td>
            <td data-label="Duration" className="number">{milliseconds.format(t.duration)} ms</td>
            <td data-label="Started"><Time at={t.started} /></td>
          </tr>)}</tbody>
        </table>
        {(page > 0 || list.data.length > 50) && <nav className="actions list-pager" aria-label="Transaction pages">
          <button disabled={!page} onClick={() => change({ page: String(page - 1) })}>Previous</button>
          <button disabled={list.data.length <= 50} onClick={() => change({ page: String(page + 1) })}>Next</button>
        </nav>}
      </>}
  </>;
}
