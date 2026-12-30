import { displaySQL } from "../sql";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { api } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";
import { Bars } from "../components/Trend";
import { useTitle } from "../title";

interface Point {
  date: string;
  count: number;
  avgDuration: number;
  markers?: string[];
}

interface Rank {
  op: string;
  description: string;
  slug: string;
  example?: string;
  count: number;
  avgDuration: number;
  totalTime: number;
}

const ms = (value: number) => `${value.toLocaleString("en", { maximumFractionDigits: 2 })} ms`;
const day = 86400000;

function Chart({ points }: { points: Point[] }) {
  if (!points.length) return <p>No transactions in this interval.</p>;
  const dates = new Map(points.map(p => [Date.parse(p.date), p]));
  const start = Date.parse(points[0]!.date);
  const end = Date.parse(points.at(-1)!.date);
  const days: Point[] = [];
  for (let at = start; at <= end; at += day) {
    days.push(dates.get(at) ?? { date: new Date(at).toISOString(), count: 0, avgDuration: 0 });
  }
  const marks = days.map(p => !!p.markers?.length);
  return <section className="duration-chart" aria-label="Daily trend">
    {(["avgDuration", "count"] as const).map(key => {
      const values = days.map(p => p[key]);
      const peak = Math.max(...values);
      const label = key === "count" ? "Transaction count" : "Average duration";
      return <div key={key}>
        <div className="chart-scale"><strong>{label}</strong><span>Peak {key === "count" ? peak.toLocaleString("en") : ms(peak)}</span></div>
        <Bars label={`${label} by UTC day. See Daily values for details.`} counts={values} marks={marks} />
      </div>;
    })}
    <div className="chart-scale"><span>{days[0]!.date.slice(0, 10)}</span><span>UTC</span><span>{days.at(-1)!.date.slice(0, 10)}</span></div>
    {days.filter(p => p.markers).map(p => <p className="change-marker" key={p.date}>{p.date.slice(0, 10)} · {p.markers!.join(" · ")}</p>)}
    <details><summary>Daily values</summary>
      <table className="list transactions" aria-label="Daily values">
        <thead><tr><th scope="col">Date (UTC)</th><th scope="col">Average</th><th scope="col">Count</th><th scope="col">Changes</th></tr></thead>
        <tbody>{days.map(p => <tr key={p.date}><td>{p.date.slice(0, 10)}</td><td data-label="Average">{p.count ? ms(p.avgDuration) : "—"}</td>
          <td data-label="Count">{p.count}</td><td data-label="Changes">{p.markers?.join(" · ") || "—"}</td></tr>)}</tbody>
      </table>
    </details>
  </section>;
}

export function GroupTrend() {
  useTitle("Trend and queries");
  const [params, setParams] = useSearchParams();
  const spans = new URLSearchParams(params);
  spans.set("view", "spans");
  const trend = new URLSearchParams(params);
  trend.delete("order");
  const points = useQuery({ queryKey: ["performance", trend.toString()], queryFn: ({ signal }) => api<Point[]>(`/performance?${trend}`, { signal }) });
  const ranks = useQuery({ queryKey: ["performance", spans.toString()], queryFn: ({ signal }) => api<Rank[]>(`/performance?${spans}`, { signal }) });
  function change(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.set(key, value);
    if (key === "start") next.delete("end");
    setParams(next);
  }
  return <div className="group-trend">
    <Link to="/performance">Transaction groups</Link>
    <div className="page-header"><h1>{params.get("name") || "Duration trend"}</h1>
      <label>Interval <select value={params.get("start") ?? "now-14d"} onChange={e => change("start", e.target.value)}>
        {params.has("end") && <option value={params.get("start") ?? ""}>Custom interval</option>}
        <option value="now-1h">Last hour</option><option value="now-24h">Last 24 hours</option>
        {[7, 14, 30, 90].map(n => <option key={n} value={`now-${n}d`}>Last {n} days</option>)}
      </select></label>
    </div>
    <p className="performance-note">{["project", "op", "environment", "status"].map(key => params.get(key)).filter(Boolean).join(" · ")}</p>
    {points.isError ? <ErrorMessage error={points.error} onRetry={() => points.refetch()} /> : points.data ? <Chart points={points.data} /> : <Loading />}
    <div className="page-header"><h2>Slow queries</h2>
      <label>Order by <select value={params.get("order") ?? "total"} onChange={e => change("order", e.target.value)}>
        <option value="total">Total time</option><option value="average">Average duration</option><option value="count">Count</option>
      </select></label>
    </div>
    {ranks.isError ? <ErrorMessage error={ranks.error} onRetry={() => ranks.refetch()} /> : !ranks.data ? <Loading /> : !ranks.data.length ? <p>No database queries in this interval.</p> :
      <table className="list transactions" aria-label="Slow queries">
        <thead><tr><th scope="col">Query</th>{["Total time", "Average", "Count"].map(name => <th key={name} scope="col" className="number">{name}</th>)}</tr></thead>
        <tbody>{ranks.data.map((q, i) => <tr key={i}>
          <td>{q.example ? <Link to={`/performance/${q.slug}/${q.example}`}><code>{displaySQL(q.description)}</code></Link> : <code>{displaySQL(q.description)}</code>}<small>{q.op}</small></td>
          <td className="number" data-label="Total time">{ms(q.totalTime)}</td><td className="number" data-label="Average">{ms(q.avgDuration)}</td>
          <td className="number" data-label="Count">{q.count.toLocaleString("en")}</td>
        </tr>)}</tbody>
      </table>}
  </div>;
}
