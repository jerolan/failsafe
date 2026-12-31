import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams, useParams } from "react-router";
import { api, projectsQuery } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { useTitle } from "../title";
import "./Logs.css";

const levels = ["trace", "debug", "info", "warn", "error", "fatal"];
type Row = {cursor:string; project:string; time:string; trace:string; body:string; severity:number; service:string; environment:string};

export function Logs() {
  useTitle("Logs");
  const [params, setParams] = useSearchParams();
  const projects = useQuery(projectsQuery);
  return <>
    <div className="page-header"><h1>Logs</h1></div>
    <form className="filters performance" key={params.toString()} onSubmit={e => {
      e.preventDefault();
      const next = new URLSearchParams();
      new FormData(e.currentTarget).forEach((value, key) => { if (value) next.set(key, String(value)); });
      setParams(next);
    }}>
      <label>Project<select name="project" defaultValue={params.get("project") ?? ""}>
        <option value="">All projects</option>
        {projects.data?.map(p => <option key={p.slug} value={p.slug}>{p.name}</option>)}
      </select></label>
      <label>Environment<input name="environment" defaultValue={params.get("environment") ?? ""} /></label>
      <label>Level<select name="level" defaultValue={params.get("level") ?? ""}>
        <option value="">All levels</option>
        {levels.map(level => <option key={level} value={level}>{level.toUpperCase()}</option>)}
      </select></label>
      <label>Interval<select name="start" defaultValue={params.get("start") ?? ""}>
        <option value="now-1h">Last hour</option><option value="now-24h">Last 24 hours</option>
        <option value="now-7d">Last 7 days</option><option value="">Last 14 days</option><option value="now-30d">Last 30 days</option>
      </select></label>
      <button className="primary">Apply</button>
      {!!params.size && <Link to="/logs">Clear filters</Link>}
    </form>
    {projects.isError && <ErrorMessage error={projects.error} onRetry={() => projects.refetch()} />}
    <LogList query={params.toString()} />
  </>;
}

export function LogList({query, embedded = false}: {query:string; embedded?:boolean}) {
  const embeddedTrace = useParams().trace;
  const list = useInfiniteQuery({
    queryKey:["logs",query], initialPageParam:"",
    queryFn:({signal,pageParam}) => {
      const params = new URLSearchParams(query);
      if (pageParam) params.set("cursor",pageParam);
      return api<Row[]>(`/logs?${params}`, {signal});
    },
    getNextPageParam: rows => rows.length > 50 ? rows[49]!.cursor : undefined,
  });
  if (list.isError) return <ErrorMessage error={list.error} onRetry={() => list.refetch()} />;
  if (!list.data) return <Loading />;
  const rows = list.data.pages.flatMap(page => page.slice(0,50));
  if (!rows.length) return embedded ? <p>No logs for this trace.</p> : <Empty title={query ? "No matching logs" : "No logs yet"}>
    {query ? <Link to="/logs">Clear filters</Link> : <p>Enable logs in your Sentry SDK and send a message with your project DSN.</p>}
  </Empty>;
  return <>
    <ol className="log-list" aria-label="Logs, newest first">
      {rows.map(row => {
        const level = levels[Math.floor((row.severity-1)/4)];
        const iso = new Date(Number(BigInt(row.time)/1000000n)).toISOString();
        return <li key={row.cursor}>
          <strong data-level={level}>{level?.toUpperCase()}</strong>
          <time dateTime={iso} title={iso}>{iso.slice(5,23).replace("T"," ")} UTC</time>
          <span>{row.service || row.project}</span>
          <code>{row.body}</code>
          {row.trace && !embeddedTrace && <Link to={`/traces/${row.trace}`}>Open trace</Link>}
        </li>;
      })}
    </ol>
    {list.hasNextPage && <button disabled={list.isFetchingNextPage} onClick={() => list.fetchNextPage()}>Load more</button>}
  </>;
}
