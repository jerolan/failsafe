import { Limits } from "./Limits";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { api } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { Period } from "../components/Trend";
import { useTitle } from "../title";

interface Totals {
  slug: string;
  name: string;
  accepted: number;
  spans: number;
  discardedSpans: number;
  refusedSpans: number;
  filteredSpans: number;
  transactions: number;
  discardedTransactions: number;
  refusedTransactions: number;
  filteredTransactions: number;
  discarded: number;
  refused: number;
  filtered: number;
}

export function Usage({ canEdit }: { canEdit: boolean }) {
  useTitle("Usage");
  const [params, setParams] = useSearchParams();
  const period = params.get("statsPeriod") === "14d" ? "14d" : "24h";
  const usage = useQuery({
    queryKey: ["usage", period],
    queryFn: ({ signal }) => api<Totals[]>(`/usage?statsPeriod=${period}`, { signal }),
  });
  return <>
    <div className="page-header">
      <h1>Usage</h1>
      <Period label="Period" value={period} change={statsPeriod => setParams({ statsPeriod })} />
    </div>
    <p>Includes the current UTC {period === "14d" ? "day" : "hour"}. Accepted counts stored errors and security events. Transactions and spans have separate monthly allowances. DSN windows apply only to errors and security events. Discarded counts errors the SDK reports dropping. Refused counts failed requests with a valid DSN and invalid reports in browser batches. Filtered counts CSP reports from known noise sources.</p>
    <p>Discarded, refused and filtered counts are estimates and may take a few seconds to appear.</p>
    {usage.isError ? <ErrorMessage error={usage.error} onRetry={() => usage.refetch()} />
      : !usage.data ? <Loading /> : !usage.data.length ? <Empty title="No projects yet">Create a project to see usage.</Empty>
      : <table className="list usage-table">
        <thead><tr><th scope="col">Project</th>{["Accepted", "Discarded", "Refused", "Filtered"].map(name => <th key={name} scope="col" className="number">{name}</th>)}</tr></thead>
        <tbody>{usage.data.map(row => <tr key={row.slug}>
          <td className="wrap"><Link to={`/projects/${row.slug}`}>{row.name} ({row.slug})</Link></td>
          <td className="number" data-label="Accepted">{row.accepted.toLocaleString("en")}</td>
          <td className="number" data-label="Discarded">{row.discarded.toLocaleString("en")}</td>
          <td className="number" data-label="Refused">{row.refused.toLocaleString("en")}</td>
          <td className="number" data-label="Filtered">{row.filtered.toLocaleString("en")}</td>
        </tr>)}</tbody>
      </table>}
    {usage.data && <TracingUsage rows={usage.data} kind="Transactions" />}
    {usage.data && <TracingUsage rows={usage.data} kind="Spans" />}
    <Limits canEdit={canEdit} />
  </>;
}

function TracingUsage({ rows, kind }: { rows: Totals[]; kind: "Transactions" | "Spans" }) {
  const accepted = kind === "Transactions" ? "transactions" : "spans";
  const columns = [accepted, `discarded${kind}`, `refused${kind}`, `filtered${kind}`] as const;
  const labels = ["Accepted", "Discarded", "Refused", "Filtered"];
  if (!rows.some(row => columns.some(key => row[key]))) return null;
  return <section className="limits">
    <h2>{kind}</h2>
    <p>{kind === "Spans" ? "Accepted includes each segment root and its children, whether streamed or sent together." : "Accepted counts observations received from SDKs. Filtered counts ignored health checks."}</p>
    <table className="list usage-table" aria-label={kind === "Transactions" ? "Transaction usage" : "Span usage"}>
      <thead><tr><th scope="col">Project</th>{labels.map(name => <th key={name} scope="col" className="number">{name}</th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.slug}>
        <td className="wrap"><Link to={`/performance?project=${row.slug}`}>{row.name} ({row.slug})</Link></td>
        {columns.map((key, i) => <td key={key} className="number" data-label={labels[i]}>{row[key].toLocaleString("en")}</td>)}
      </tr>)}</tbody>
    </table>
  </section>;
}
