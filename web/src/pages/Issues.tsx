import { Assignment, assignment } from "../components/Assignment";
import { useOutletContext } from "react-router";
import type { Member } from "../api";
import { CreateProjectLink } from "../components/CreateProjectLink";
import { Period, Trend } from "../components/Trend";
import { IssueMoves } from "../components/IssueMoves";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router";
import { api, type IssuePage, projectsQuery, type Status } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { Pager } from "../components/Pager";
import { StatusButtons } from "../components/StatusButtons";
import { Time } from "../components/Time";
import { useTitle } from "../title";

const statuses = { "": "Unresolved", resolved: "Resolved", ignored: "Ignored", all: "All" };
const periods = { "": "Any time", "1h": "Last hour", "24h": "Last 24 hours", "7d": "Last 7 days", "14d": "Last 14 days", "30d": "Last 30 days", "90d": "Last 90 days" };
const sorts = { "": "Last seen", first_seen: "First seen", events: "Events" };
const changes = { unresolved: "Reopened", resolved: "Resolved", ignored: "Ignored" };
const filters = ["assigned", "query", "project", "environment", "status", "period", "start", "end"];

export function Issues() {
  const actor = useOutletContext<Member>();
  useTitle("Issues");
  const [params, setParams] = useSearchParams();
  const [changed, setChanged] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setChanged(""), 6_000);
    return () => clearTimeout(timer);
  }, [changed]);
  const projects = useQuery(projectsQuery);
  const list = useQuery({
    queryKey: ["issues", params.toString()],
    queryFn: ({ signal }) => api<IssuePage>(`/issues?${params}`, { signal }),
    refetchInterval: 15_000,
    placeholderData: keepPreviousData,
  });
  if (!list.isPlaceholderData && list.data?.direct) return <Navigate replace to={`/issues/${list.data.issues[0]!.id}`} />;
  if (projects.isError) return <ErrorMessage error={projects.error} onRetry={() => projects.refetch()} />;
  if (!projects.data) return <Loading />;
  if (projects.data.length === 0) {
    if (!actor.openMembership && !actor.scopes.includes("org:write")) return (
      <Empty page title="No projects available"><p>Ask a manager to add you to a team with project access.</p><Link to="/teams">View teams</Link></Empty>
    );
    return (
      <Empty page title="Create your first project">
        <p>Failsafe groups the errors of your applications into issues. Create a project to get a DSN.</p>
        <CreateProjectLink />
      </Empty>
    );
  }
  const filtered = filters.some((name) => params.has(name));
  if (!filtered && list.data?.issues.length === 0 && !projects.data.some((project) => project.first_event_at)) {
    return (
      <Empty page title="No issues yet">
        <p>An issue shows here when an application sends its first error.</p>
        <Link className="button" to={projects.data.length === 1 ? `/projects/${projects.data[0]!.slug}` : "/projects"}>
          Show the setup steps
        </Link>
      </Empty>
    );
  }
  // A new filter or order starts at the first page.
  const change = (changes: Record<string, string>) => {
    setChanged("");
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries({ ...changes, after: "", before: "" })) {
      if (value) next.set(name, value);
      else next.delete(name);
    }
    setParams(next);
  };
  const projectNames = Object.fromEntries(
    projects.data.map(({ slug, name }, _, all) => [slug, all.some((other) => other.slug !== slug && other.name === name) ? `${name} (${slug})` : name]),
  );
  return (
    <>
      <div className="page-header">
        <h1>Issues</h1>
        <Period value={params.get("statsPeriod") ?? "24h"} change={statsPeriod => change({ statsPeriod })} />
      </div>
      <Filters params={params} projects={projectNames} onChange={change} />
      {list.isError ? (
        <ErrorMessage error={list.error} onRetry={() => list.refetch()} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.issues.length === 0 ? (
        <Empty title={filtered ? "No issues match" : "No unresolved issues"}>
          <p>{filtered ? "Change the filters or the search text to see other issues." : "New errors show here."}</p>
          {filtered && (
            <Link className="button" to="/issues">
              Clear filters
            </Link>
          )}
        </Empty>
      ) : (
        <Table notify={setChanged} key={params.toString()} page={list.data} loading={list.isPlaceholderData} params={params} onChanged={(status, count) => setChanged(`${changes[status]} ${count === 1 ? "1 issue" : `${count} issues`}`)} />
      )}
      <p className="toast" role="status" hidden={!changed}>
        {changed}
      </p>
    </>
  );
}

function Filters({ params, projects, onChange }: { params: URLSearchParams; projects: Record<string, string>; onChange: (changes: Record<string, string>) => void }) {
  const project = params.get("project") ?? "";
  const environments = useQuery({
    queryKey: ["environments", project],
    queryFn: ({ signal }) => api<string[]>(`/environments?project=${encodeURIComponent(project)}`, { signal }),
  });
  const dates = params.has("start") || params.has("end");
  const [custom, setCustom] = useState(dates);
  const query = params.get("query") ?? "";
  const box = useRef<HTMLInputElement>(null);
  const searched = useRef(query);
  useEffect(() => {
    // After a search the member can continue to type. Replace the text only
    // when something else changed the address, such as the Back button.
    if (query === searched.current) return;
    searched.current = query;
    box.current!.value = query;
    setCustom(dates);
  }, [query, dates]);
  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    let query = box.current!.value.trim();
    // Sentry users write the status in the text.
    const status = query.match(/(?:^|\s)is:(unresolved|resolved|ignored)(?=\s|$)/);
    if (status) query = query.replace(status[0], "").trim();
    searched.current = query;
    box.current!.value = query;
    onChange({ query, ...(status && { status: status[1] === "unresolved" ? "" : status[1]! }) });
  };
  const choice = (label: string, name: string, options: Record<string, string>) => {
    const value = params.get(name) ?? "";
    return <Choice label={label} value={value} options={value in options ? options : { ...options, [value]: value }} onChange={(next) => onChange({ [name]: next })} />;
  };
  return (
    <div className="filters">
      <form role="search" onSubmit={search}>
        <input ref={box} type="search" name="query" aria-label="Search issues" placeholder="Text of the error, or a tag such as release:shop@1.0" defaultValue={query} />
        <button>Search</button>
      </form>
      {choice("Project", "project", { "": "All projects", ...projects })}
      {choice("Environment", "environment", { "": "All environments", ...Object.fromEntries((environments.data ?? []).map((name) => [name, name])) })}
      {choice("Status", "status", statuses)}
      {choice("Assignee", "assigned", { "": "Anyone", me: "Me", my_teams: "My teams", none: "Unassigned" })}
      <Choice
        label="Time"
        value={custom ? "custom" : (params.get("period") ?? "")}
        options={{ ...periods, custom: "Between dates" }}
        onChange={(period) => {
          setCustom(period === "custom");
          onChange({ period: period === "custom" ? "" : period, start: "", end: "" });
        }}
      />
      {custom &&
        (["start", "end"] as const).map((name) => (
          <label key={name}>
            <span>{name === "start" ? "From (UTC)" : "To (UTC)"}</span>
            <input type="date" value={params.get(name) ?? ""} onChange={({ target }) => onChange({ [name]: target.value })} />
          </label>
        ))}
      {choice("Sort by", "sort", sorts)}
    </div>
  );
}

function Choice({ label, value, options, onChange }: { label: string; value: string; options: Record<string, string>; onChange: (value: string) => void }) {
  return (
    <label>
      <span>{label}</span>
      <select value={value} onChange={({ target }) => onChange(target.value)}>
        {Object.entries(options).map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

function Table({ page, loading, params, onChanged, notify }: { notify: (message: string) => void; page: IssuePage; loading: boolean; params: URLSearchParams; onChanged: (status: Status, count: number) => void }) {
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  // New data can remove a selected issue from the page.
  const selected = page.issues.map(({ id }) => id).filter((id) => checked.has(id));
  const sameProject = new Set(page.issues.filter((i) => checked.has(i.id)).map((i) => i.project.slug)).size === 1;
  const all = selected.length === page.issues.length;
  const move = (name: "after" | "before", cursor: string) => {
    const next = new URLSearchParams(params);
    next.delete("after");
    next.delete("before");
    next.set(name, cursor);
    return `/issues?${next}`;
  };
  return (
    <>
      <div className="selection">
        <label>
          <input
            type="checkbox"
            checked={all}
            ref={(box) => {
              if (box) box.indeterminate = selected.length > 0 && !all;
            }}
            onChange={() => setChecked(new Set(all ? [] : page.issues.map(({ id }) => id)))}
          />
          Select all
        </label>
        <StatusButtons
          ids={selected}
          sameProject={sameProject}
          onChanged={(status, count) => {
            setChecked(new Set());
            onChanged(status, count);
          }}
        />
        {selected.length > 0 && <Assignment ids={selected} done={() => { setChecked(new Set()); notify("Assignment updated"); }} />}
        <IssueMoves ids={selected} sameProject={sameProject} done={(message) => { setChecked(new Set()); notify(message); }} />
        {selected.length > 0 && <span>{selected.length} selected</span>}
      </div>
      <table className="list issues" aria-busy={loading}>
        <thead>
          <tr>
            <th scope="col">Issue</th>
            <th scope="col">Project</th>
            <th scope="col" className="number">
              Events
            </th>
            <th scope="col">First seen</th>
            <th scope="col">Last seen</th>
          </tr>
        </thead>
        <tbody>
          {page.issues.map((issue) => (
            <tr key={issue.id} data-level={issue.level}>
              <td>
                <div className="issue">
                  <input
                    type="checkbox"
                    aria-label={issue.title}
                    checked={checked.has(issue.id)}
                    onChange={() => {
                      const next = new Set(checked);
                      if (!next.delete(issue.id)) next.add(issue.id);
                      setChecked(next);
                    }}
                  />
                  <div>
                    <Link className="title" to={`/issues/${issue.id}`}>
                      {issue.title}
                    </Link>
                    <small>
                      {issue.regressed_at && <span className="regression">Regression</span>}{" "}
                      {[issue.shortId, issue.numComments > 0 && (issue.numComments === 1 ? "1 comment" : `${issue.numComments} comments`), issue.moving && "Moving events", issue.level, issue.status !== "unresolved" && issue.status, issue.culprit].filter(Boolean).join(" · ")}
                    </small>
                    <small role="img" aria-label={assignment(issue.assignedTo)}>{assignment(issue.assignedTo)}</small>
                    <Trend stats={issue.stats} />
                  </div>
                </div>
              </td>
              <td>
                <Link to={`/projects/${issue.project.slug}`}>{issue.project.name}</Link>
              </td>
              <td className="number" data-label="Events">
                {issue.event_count.toLocaleString("en")}
              </td>
              <td data-label="First seen">
                <Time at={issue.first_seen} />
              </td>
              <td data-label="Last seen">
                <Time at={issue.last_seen} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {/* The cursors of the previous list have no meaning in the new one. */}
      {!loading && <Pager page={page} link={move} />}
    </>
  );
}
