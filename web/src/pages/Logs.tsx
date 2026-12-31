import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams, useParams } from "react-router";
import { api, projectsQuery } from "../api";
import { Empty, ErrorMessage } from "../components/feedback";
import { useTitle } from "../title";
import { LogVolume } from "./LogVolume";
import "./Logs.css";

const levels = ["trace", "debug", "info", "warn", "error", "fatal"];
type Row = {cursor:string; project:string; time:string; trace:string; body:string; severity:number; service:string; environment:string; host:string; spanID:string; fields:Record<string,{value:string;type:string;unit?:string}>};
type Page = {start:string; items:Row[]; next:string; more:boolean; from:string; until:string};

export function Logs() {
  useTitle("Logs");
  const [params, setParams] = useSearchParams();
  const projects = useQuery({...projectsQuery, refetchOnWindowFocus:false});
  const start = params.get("start") ?? "now-7d";
  const end = params.get("end");
  const custom = end !== null || !["now-1h","now-24h","now-7d","now-14d","now-30d"].includes(start);
  const boundary = Date.parse(end ?? start);
  const compact = Number.isFinite(boundary) ? `${end ? "To" : "From"} ${new Date(boundary).toISOString().slice(0,10)}` : "Custom";
  return <>
    <div className="page-header"><h1>Logs</h1></div>
    <form role="search" className="filters performance" key={params.toString()} onSubmit={e => {
      e.preventDefault();
      const next = new URLSearchParams();
      new FormData(e.currentTarget).forEach((value, key) => { if (value) next.set(key, String(value)); });
      if (next.get("start") === "custom") {
        next.set("start", start);
        if (end) next.set("end", end);
      }
      setParams(next);
    }}>
      <label className="log-search">Search logs
        <input type="search" name="query" aria-describedby="log-help" placeholder="Search messages or filter by attribute" defaultValue={params.get("query") ?? ""} />
      </label>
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
      <label className="log-interval">Interval<select name="start" aria-describedby={custom ? "log-range" : undefined} defaultValue={custom ? "custom" : start}>
        {custom && <option value="custom">{compact}</option>}
        <option value="now-1h">Last hour</option><option value="now-24h">Last 24 hours</option>
        <option value="now-7d">Last 7 days</option><option value="now-14d">Last 14 days</option><option value="now-30d">Last 30 days</option>
      </select></label>
      <button className="primary">Apply</button>
      {!!params.size && <Link to="/logs">Clear filters</Link>}
      {custom && <p id="log-range">{displayBound(start)} to {displayBound(end ?? "now")} UTC</p>}
    </form>
    <p id="log-help">Search messages by case-sensitive text or combine filters: <code>message:*paid* region:[west,east] !status:failed amount:&gt;=10</code>.</p>
    {projects.isError && <ErrorMessage error={projects.error} onRetry={() => projects.refetch()} />}
    <LogList query={params.toString()} />
  </>;
}

const pageSize = 50;
const utc = new Intl.DateTimeFormat("en-GB", {
  timeZone:"UTC", day:"numeric", month:"short", year:"numeric", hour:"2-digit", minute:"2-digit", second:"2-digit",
});

function displayBound(value:string) {
  const date = Date.parse(value);
  return Number.isFinite(date) ? utc.format(date) : value;
}

export function LogList({query, embedded = false}: {query:string; embedded?:boolean}) {
  return <LogResults key={query} query={query} embedded={embedded} />;
}

function LogResults({query, embedded}: {query:string; embedded:boolean}) {
  const embeddedTrace = useParams().trace;
  const client = useQueryClient();
  const queryKey = useMemo(() => ["logs",query,embedded], [query,embedded]);
  const [target,setTarget] = useState(pageSize);
  const [pause,setPause] = useState<"stopped" | "deadline" | null>(null);
  const [resumed,setResumed] = useState(false);
  const {data, error, isFetching, fetchNextPage} = useInfiniteQuery({
    queryKey, initialPageParam:"", enabled:false, retry:false, gcTime:0,
    queryFn:({signal,pageParam}) => {
      const params = new URLSearchParams(query);
      if (pageParam) params.set("cursor",pageParam);
      if (embedded && !params.has("start")) params.set("start","now-30d");
      params.set("page","1");
      return api<Page>(`/logs?${params}`, {signal});
    },
    getNextPageParam: page => page.next || undefined,
  });
  const rows = data?.pages.flatMap(page => page.items) ?? [];
  const last = data?.pages.at(-1);
  const complete = !!last && !last.next;
  const running = !error && !pause && !complete && rows.length < target;
  const stop = useCallback((reason:"stopped" | "deadline") => {
    setPause(reason);
    void client.cancelQueries({queryKey,exact:true});
  }, [client,queryKey]);

  // The clock spans empty slices. A completed request is the only trigger
  // for the next one, and only its cursor advances the checked interval.
  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => stop("deadline"), resumed ? 30_000 : 15_000);
    return () => window.clearTimeout(timer);
  }, [running,resumed,stop]);
  useEffect(() => {
    if (running && !isFetching) void fetchNextPage({cancelRefetch:false});
  }, [running,isFetching,last,fetchNextPage]);

  const first = data?.pages[0];
  const volume = !embedded && first && <LogVolume query={query} start={first.start} end={first.until} />;
  if (!rows.length && complete) return embedded ? <p>No logs for this trace.</p> : <>{volume}<Empty title={query ? "No matching logs" : "No logs yet"}>
    {query ? <Link to="/logs">Clear filters</Link> : <p>Enable logs in your Sentry SDK and send a message with your project DSN.</p>}
  </Empty></>;
  const found = `${rows.length} ${rows.length === 1 ? "log" : "logs"} found.`;
  return <>
    {volume}
    <div className="log-progress">
      <span role="status">{running ? "Searching logs…" : pause === "deadline" ? "Search paused. More time is needed." : pause ? "Search stopped." : complete ? "Search complete." : "Search incomplete."}</span>
      {last && <span>Searched {utc.format(new Date(last.from))} to {utc.format(new Date(last.until))} UTC. {found}</span>}
      {running && <button onClick={() => stop("stopped")}>Stop</button>}
      {pause && <button onClick={() => {setResumed(true); setPause(null)}}>Continue search</button>}
    </div>
    {error && <ErrorMessage error={error} onRetry={() => {setResumed(true); void fetchNextPage({cancelRefetch:false})}} />}
    <ol className="log-list" aria-label="Logs, newest first">
      {rows.slice(0,target).map(row => {
        const level = levels[Math.floor((row.severity-1)/4)];
        const iso = new Date(Number(BigInt(row.time)/1000000n)).toISOString();
        return <li key={row.cursor}>
          <strong data-level={level}>{level?.toUpperCase()}</strong>
          <time dateTime={iso} title={iso}>{iso.slice(5,23).replace("T"," ")} UTC</time>
          <span>{row.service || row.project}</span>
          <div><code>{row.body}</code></div>
          {row.trace && !embeddedTrace && <Link to={`/traces/${row.trace}`}>Open trace</Link>}
          <LogDetails row={row} />
        </li>;
      })}
    </ol>
    {rows.length >= target && (!complete || rows.length > target) && <button onClick={() => {
      setTarget(target+pageSize);
      setResumed(false);
    }}>Load more</button>}
  </>;
}

function LogDetails({row}: {row:Row}) {
  const metadata = {Project:row.project, Environment:row.environment, Service:row.service, Host:row.host,
    "Trace ID":row.trace, "Span ID":row.spanID, Severity:row.severity};
  const names = Object.keys(row.fields).sort();
  return <details>
    <summary>Details</summary>
    <table className="fields" aria-label="Log details"><tbody>
      {Object.entries(metadata).map(([name,value]) => value !== "" && <tr key={name}>
        <th scope="row">{name}</th><td>{value}</td>
      </tr>)}
    </tbody></table>
    {names.length > 0 && <table className="fields"><caption>Attributes</caption><tbody>
      {names.map(name => {
        const field = row.fields[name]!;
        return <tr key={name}>
          <th scope="row">{name}</th>
          <td>{field.value} <small>{field.type}{field.unit && ` · ${field.unit}`}</small></td>
        </tr>;
      })}
    </tbody></table>}
  </details>;
}
