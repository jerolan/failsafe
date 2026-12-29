import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { api, ApiError } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";
import { Time } from "../components/Time";
import { Waterfall, type Span } from "../components/Waterfall";
import { useTitle } from "../title";
import { NotFound } from "./NotFound";

interface Detail {
  root: Span;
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
    <p>{data.project} · {data.environment || "No environment"} · <Time at={data.started} /> · Trace <code>{data.trace}</code></p>
    <h2>Errors in this trace</h2>
    {!data.errors.length && <p>No linked errors</p>}
    {data.errors.slice(0,100).map(e => <p key={`${e.slug}:${e.id}`}><Link to={`/issues/${e.issue}/events/${e.id}`}>{e.slug} · {e.title}</Link></p>)}
    {data.errors.length > 100 && <p>Showing the first 100 errors.</p>}
    {data.truncated && <p className="notice">Only the first 20,000 children are shown and included in operation times.</p>}
    <Waterfall key={path} root={data.root} spans={data.spans} />
  </div>;
}
