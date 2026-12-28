import { usePreferences } from "../preferences";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { api, type Event, type Field, type Frame } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";
import { Pager } from "../components/Pager";
import { Time } from "../components/Time";
import { useTitle } from "../title";

export function HistoryLinks({ path }: { path: string }) {
  return <nav className="actions" aria-label="Issue history">
    <Link to={path}>Latest event</Link>
    <Link to={`${path}/events`}>All events</Link>
    <Link to={`${path}/tags`}>All tags</Link>
  </nav>;
}

interface TagPage {
  events: number;
  tags: { key: string; topValues: { value: string; count: number }[] }[];
}

interface Timeline {
  events: { id: string; dateReceived: string; tags: Field[] }[];
  previous: string;
  next: string;
}

export function History({ tags }: { tags: boolean }) {
  const path = `/issues/${encodeURIComponent(useParams().issue!)}`;
  const [params, setParams] = useSearchParams();
  const field = tags ? "key" : "query";
  const query = params.get(field) ?? "";
  const title = tags ? "All tags" : "All events";
  useTitle(title);
  const url = `${path}/${tags ? "tags" : "events"}?${params}`;
  const result = useQuery({ queryKey: ["issue", path, url], queryFn: ({ signal }) => api<TagPage | Timeline>(url, { signal }) });
  const data = result.data;
  return <section className="issue-history">
    <h1>{title}</h1>
    <HistoryLinks path={path} />
    <form className="actions" onSubmit={(e) => {
      e.preventDefault();
      setParams({ [field]: String(new FormData(e.currentTarget).get("query")).trim() });
    }}>
      <input key={query} type="search" name="query" aria-label={tags ? "Filter by tag key" : "Search events by tag"} defaultValue={query} placeholder={tags ? "environment" : "environment:production"} />
      <button>Search</button>
    </form>
    {result.error ? <ErrorMessage error={result.error} onRetry={() => result.refetch()} /> : !data ? <Loading /> : "tags" in data ? <>
      <p>Share of {data.events.toLocaleString("en")} retained events, including events without the tag.</p>
      {!data.tags.length && <p>No tags found.</p>}
      {data.tags.map(tag => <section key={tag.key}>
        <h2>{tag.key}</h2>
        <ul>{tag.topValues.map(({ value, count }) => <li key={value}>
          <strong>{value}</strong> · {count.toLocaleString("en")} ({(count / data.events).toLocaleString("en", { style: "percent", maximumFractionDigits: 3 })})
        </li>)}</ul>
      </section>)}
    </> : <>
      {!data.events.length && <p>No events found.</p>}
      <ol>{data.events.map(e => <li key={e.id}>
        <Link to={`${path}/events/${e.id}`}>{e.id}</Link> · <Time at={e.dateReceived} />
        <p>{e.tags.map(t => `${t.key}: ${t.value}`).join(" · ")}</p>
      </li>)}</ol>
      <Pager page={data} link={(name, cursor) => `?${new URLSearchParams({ query, [name]: cursor })}`} />
    </>}
  </section>;
}

function line(f: Frame, platform: string) {
  const file = f.file || f.path || f.module || "?";
  const place = file + (f.line ? `:${f.line}` : "");
  const fn = f.function || "?";
  if (["javascript", "node", "nodejs"].includes(platform)) return `    at ${fn} (${place}${f.column ? `:${f.column}` : ""})`;
  if (["java", "android"].includes(platform)) return `    at ${f.module ? f.module + "." : ""}${fn}(${place})`;
  const python = platform === "python";
  const source = f.file || f.path ? `File "${file}"` : f.module ? `Module "${f.module}"` : "?";
  return `  ${source}${f.line ? `, line ${f.line}` : ""}${!python && f.column ? `, col ${f.column}` : ""}${f.function ? `, in ${fn}` : ""}${python && f.code ? `\n    ${f.code.trim()}` : ""}`;
}

function trace(event: Event, order: number) {
  const last = order === 1 || (order === -1 && event.platform === "python");
  const errors = (event.exceptions ?? []).map(error => {
    const summary = [error.type, error.value].filter(Boolean).join(": ");
    const frames = (error.frames ?? []).map(f => line(f, event.platform));
    return (last ? [event.platform === "python" ? "Traceback (most recent call last):" : "", ...frames.reverse(), summary] : [summary, ...frames]).filter(Boolean).join("\n");
  });
  return last ? errors.reverse().join("\n\nThe above exception was the direct cause of the following exception:\n\n") : errors.join("\nCaused by: ");
}

function CopyText({ label, text }: { label: string; text: string }) {
  const [status, setStatus] = useState("");
  return <>
    <button onClick={async () => {
      try {
        await navigator.clipboard.writeText(text);
        setStatus("Copied");
      } catch {
        setStatus("Select and copy the text below. Clipboard access is unavailable.");
      }
    }}>Copy {label}</button> <span role="status">{status}</span>
    <pre tabIndex={0} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "60vh", overflow: "auto" }}>{text}</pre>
  </>;
}

export function Evidence({ path, event }: { path: string; event: Event }) {
  const [open, setOpen] = useState(false);
  const { stacktraceOrder } = usePreferences();
  const [raw, setRaw] = useState(false);
  const json = useQuery({ queryKey: ["issue", path, event.id, "json"], enabled: open,
    queryFn: ({ signal }) => api<object>(`${path}/events/${event.id}/json`, { signal }) });
  return <>
    {!!event.exceptions?.length && <details onToggle={e => setRaw(e.currentTarget.open)}><summary>Raw stack trace</summary>{raw && <CopyText label="raw stack trace" text={trace(event, stacktraceOrder)} />}</details>}
    <details onToggle={e => setOpen(e.currentTarget.open)}><summary>Event JSON</summary>
      {open && (json.error ? <ErrorMessage error={json.error} onRetry={() => json.refetch()} /> : json.data ? <CopyText label="event JSON" text={JSON.stringify(json.data, null, 2)} /> : <Loading />)}
    </details>
  </>;
}
