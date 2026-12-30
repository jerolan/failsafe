import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { api, projectsQuery } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";
import { displaySQL } from "../sql";
import { useTitle } from "../title";

interface Row {
  slug: string;
  kind: string;
  op: string;
  description: string;
  count: number;
  examples: string[];
}

export function QueryFindings() {
  useTitle("Query findings");
  const [params, setParams] = useSearchParams();
  const project = params.get("project") ?? "";
  const projects = useQuery(projectsQuery);
  const list = useQuery({
    queryKey: ["query-findings", project],
    queryFn: ({signal}) => api<Row[]>(`/performance/findings?project=${encodeURIComponent(project)}`, {signal}),
  });
  return <div className="group-trend">
    <Link to="/performance">Performance</Link>
    <div className="page-header"><h1>Query findings</h1>
      <label>Project <select value={project} onChange={e => setParams({view:"findings", project:e.target.value})}>
        <option value="">All projects</option>
        {projects.data?.map(p => <option key={p.slug} value={p.slug}>{p.name} ({p.slug})</option>)}
      </select></label>
    </div>
    <p className="performance-note">Up to 100 queries with the most findings across retained days. Select a query to inspect an example.</p>
    {list.error ? <ErrorMessage error={list.error} onRetry={() => list.refetch()} /> : !list.data ? <Loading /> : !list.data.length ?
      <p>No slow queries or N+1 patterns found.</p> :
      <table className="list transactions" aria-label="Query findings">
        <thead><tr>{["Query", "Finding", "Count", "Examples"].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{list.data.map((row,i) => {
          const url = `/performance/${row.slug}/`;
          const sql = <code>{displaySQL(row.description)}</code>;
          return <tr key={i}>
            <td>{row.examples.length ? <Link to={url+row.examples[0]}>{sql}</Link> : sql}<small>{row.slug} · {row.op}</small></td>
            <td data-label="Finding">{row.kind === "slow" ? "Slow query" : "N+1"}</td>
            <td data-label="Count">{row.count.toLocaleString("en")}</td>
            <td data-label="Examples">{row.examples.length ? row.examples.map((id,j) => <Link key={id} to={url+id}>Example {j+1} </Link>) : "Expired"}</td>
          </tr>;
        })}</tbody>
      </table>}
  </div>;
}
