import { LogList } from "./Logs";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { api, ApiError } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";
import { Time } from "../components/Time";
import { Waterfall, type Finding, type Span } from "../components/Waterfall";
import { useTitle } from "../title";
import { NotFound } from "./NotFound";

interface Detail {
  root: Span;
  findings: Finding[];
  spans: Span[];
  started: string;
  project: string;
  environment: string;
  trace: string;
  truncated: boolean;
  errors: {slug: string; issue: number; id: string; title: string}[];
}

export function TransactionDetail() {
  const {slug, transaction} = useParams();
  const path = `/performance/${encodeURIComponent(slug!)}/${encodeURIComponent(transaction!)}`;
  const {data, error, refetch} = useQuery({
    queryKey: ["transaction", path],
    queryFn: ({signal}) => api<Detail>(path, {signal}),
  });
  useTitle(data?.root.description ?? "Transaction");
  if (error instanceof ApiError && error.status === 404) return <NotFound />;
  if (error) return <ErrorMessage error={error} onRetry={() => refetch()} />;
  if (!data) return <Loading />;
  return <div className="transaction-detail">
    <Link to="/performance?view=transactions">Individual transactions</Link>
    <h1>{data.root.description}</h1>
    <p>{data.project} · {data.environment || "No environment"} · <Time at={data.started} /> · Trace <code>{data.trace}</code> · <Link to={`/traces/${data.trace}`}>View trace</Link></p>
    <h2>Errors in this trace</h2>
    {!data.errors.length && <p>No linked errors</p>}
    {data.errors.slice(0,100).map(e => <p key={`${e.slug}:${e.id}`}><Link to={`/issues/${e.issue}/events/${e.id}`}>{e.slug} · {e.title}</Link></p>)}
    {data.errors.length > 100 && <p>Showing the first 100 errors.</p>}
    {data.truncated && <p className="notice">Only the first 20,000 children are shown and included in operation times.</p>}
    <Waterfall key={path} root={data.root} findings={data.findings} spans={data.spans} />
  </div>;
}

interface Part extends Span {
  slug: string;
  event?: string;
  issue?: number;
}

function timeline(data: {started: string; parts: Part[]; partial: boolean; truncated: boolean}) {
  // Prefer a local parent. A cross-service reference must be unambiguous.
  const local = new Map<string, string>();
  const global = new Map<string, string>();
  const spans = data.parts.map((part, index) => {
    const id = String(index);
    if (part.id) {
      local.set(`${part.slug}:${part.id}`, id);
      global.set(part.id, global.has(part.id) ? "" : id);
    }
    const href = part.issue ? `/issues/${part.issue}/events/${part.event}` :
      part.event ? `/performance/${part.slug}/${part.event}` : undefined;
    return {...part, id, href};
  });
  let partial = data.partial;
  for (const span of spans) {
    if (!span.parent) continue;
    span.parent = local.get(`${span.slug}:${span.parent}`) ?? global.get(span.parent) ?? "";
    if (!span.parent) partial = true;
  }
  return {...data, spans, partial};
}

export function Trace() {
  const {trace} = useParams();
  const path = `/traces/${encodeURIComponent(trace!)}`;
  const {data, error, refetch} = useQuery({
    queryKey: ["trace", path],
    queryFn: ({signal}) => api<Parameters<typeof timeline>[0]>(path, {signal}),
    select: timeline,
  });
  useTitle("Trace");
  if (error instanceof ApiError && error.status === 404) return <NotFound />;
  if (error) return <ErrorMessage error={error} onRetry={() => refetch()} />;
  if (!data) return <Loading />;
  return <div className="transaction-detail">
    <h1>Trace</h1>
    <p><code>{trace}</code> · <Time at={data.started} /></p>
    <p>Times are relative to the first visible part. Service clocks may differ.</p>
    {data.partial && <p className="notice">Some parts of this trace are unavailable.</p>}
    {data.truncated && <p className="notice">Only the first 20,000 visible parts are shown.</p>}
    {data.spans.length ? <Waterfall key={path} spans={data.spans} /> : <p>No spans or errors in this trace.</p>}
    <h2>Logs in this trace</h2>
    <LogList query={`trace=${encodeURIComponent(trace!)}`} embedded />
  </div>;
}
