import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams, useParams } from "react-router";
import { api, projectsQuery } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { useTitle } from "../title";
import "./Logs.css";

const levels = ["trace", "debug", "info", "warn", "error", "fatal"];
type Row = {cursor:string; project:string; time:string; trace:string; body:string; severity:number; service:string; environment:string; host:string; spanID:string; raw:string};
type Page = {items:Row[]; next:string; more:boolean; from:string; until:string};

export function Logs() {
  useTitle("Logs");
  const [params, setParams] = useSearchParams();
  const projects = useQuery(projectsQuery);
  const start = params.get("start") ?? "now-7d";
  const end = params.get("end");
  const custom = end !== null || !["now-1h","now-24h","now-7d","now-14d","now-30d"].includes(start);
  return <>
    <div className="page-header"><h1>Logs</h1></div>
    <form className="filters performance" key={params.toString()} onSubmit={e => {
      e.preventDefault();
      const next = new URLSearchParams();
      new FormData(e.currentTarget).forEach((value, key) => { if (value) next.set(key, String(value)); });
      if (next.get("start") === "custom") {
        next.set("start", start);
        if (end) next.set("end", end);
      }
      setParams(next);
    }}>
      <label>Project<select key={String(projects.isSuccess)} name="project" defaultValue={params.get("project") ?? ""}>
        <option value="">All projects</option>
        {projects.data?.map(p => <option key={p.slug} value={p.slug}>{p.name}</option>)}
      </select></label>
      <label>Environment<input name="environment" defaultValue={params.get("environment") ?? ""} /></label>
      <label>Service<input name="service" defaultValue={params.get("service") ?? ""} /></label>
      <label>Host<input name="host" defaultValue={params.get("host") ?? ""} /></label>
      <label>Trace ID<input name="trace" defaultValue={params.get("trace") ?? ""} /></label>
      <label>Level<select name="level" defaultValue={params.get("level") ?? ""}>
        <option value="">All levels</option>
        {levels.map(level => <option key={level} value={level}>{level.toUpperCase()}</option>)}
      </select></label>
      <label>Interval<select name="start" defaultValue={custom ? "custom" : start}>
        {custom && <option value="custom">{start} to {end ?? "now"}</option>}
        <option value="now-1h">Last hour</option><option value="now-24h">Last 24 hours</option>
        <option value="now-7d">Last 7 days</option><option value="now-14d">Last 14 days</option><option value="now-30d">Last 30 days</option>
      </select></label>
      <label>Search logs<input type="search" name="query" aria-describedby="log-help" defaultValue={params.get("query") ?? ""} /></label>
      <button className="primary">Apply</button>
      {!!params.size && <Link to="/logs">Clear filters</Link>}
    </form>
    <p id="log-help">Search messages by case-sensitive text or combine filters: <code>message:*paid* region:[west,east] !status:failed amount:&gt;=10</code>.</p>
    {projects.isError && <ErrorMessage error={projects.error} onRetry={() => projects.refetch()} />}
    <LogList query={params.toString()} />
  </>;
}

export function LogList({query, embedded = false}: {query:string; embedded?:boolean}) {
  const embeddedTrace = useParams().trace;
  const list = useInfiniteQuery({
    queryKey:["logs",query,embedded], initialPageParam:"",
    queryFn:({signal,pageParam}) => {
      const params = new URLSearchParams(query);
      if (pageParam) params.set("cursor",pageParam);
      if (embedded && !params.has("start")) params.set("start","now-30d");
      params.set("page","1");
      return api<Page>(`/logs?${params}`, {signal});
    },
    getNextPageParam: page => page.next || undefined,
    refetchOnWindowFocus:false,
  });
  if (list.isError) return <ErrorMessage error={list.error} onRetry={() => list.refetch()} />;
  if (!list.data) return <Loading />;
  const rows = list.data.pages.flatMap(page => page.items);
  const last = list.data.pages.at(-1)!;
  if (!rows.length && !last.next) return embedded ? <p>No logs for this trace.</p> : <Empty title={query ? "No matching logs" : "No logs yet"}>
    {query ? <Link to="/logs">Clear filters</Link> : <p>Enable logs in your Sentry SDK and send a message with your project DSN.</p>}
  </Empty>;
  return <>
    {last.next && <p className="log-progress" role="status">Searched {last.from} to {list.data.pages[0]!.until}. Showing {rows.length} logs. Older results may remain.</p>}
    <ol className="log-list" aria-label="Logs, newest first">
      {rows.map(row => {
        const level = levels[Math.floor((row.severity-1)/4)];
        const iso = new Date(Number(BigInt(row.time)/1000000n)).toISOString();
        return <li key={row.cursor}>
          <strong data-level={level}>{level?.toUpperCase()}</strong>
          <time dateTime={iso} title={iso}>{iso.slice(5,23).replace("T"," ")} UTC</time>
          <span>{row.service || row.project}</span>
          <div><code>{row.body}</code>
            <details><summary>Details</summary>
              <dl>
                <dt>Project</dt><dd>{row.project}</dd>
                <dt>Environment</dt><dd>{row.environment || "—"}</dd>
                <dt>Service</dt><dd>{row.service || "—"}</dd>
                <dt>Host</dt><dd>{row.host || "—"}</dd>
                <dt>Trace ID</dt><dd>{row.trace || "—"}</dd>
                <dt>Span ID</dt><dd>{row.spanID || "—"}</dd>
                <dt>Severity</dt><dd>{row.severity}</dd>
                <dt>Attributes</dt><dd><pre>{row.raw}</pre></dd>
              </dl>
            </details>
          </div>
          {row.trace && !embeddedTrace && <Link to={`/traces/${row.trace}`}>Open trace</Link>}
        </li>;
      })}
    </ol>
    {list.hasNextPage && <button disabled={list.isFetchingNextPage} onClick={() => list.fetchNextPage()}>{last.more ? "Load more" : "Continue search"}</button>}
  </>;
}
