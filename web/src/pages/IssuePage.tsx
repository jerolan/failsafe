import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { ApiError, api, type Event, type Issue } from "../api";
import { EventDetail } from "../components/EventDetail";
import { ErrorMessage, Loading } from "../components/feedback";
import { StatusButtons } from "../components/StatusButtons";
import { Time } from "../components/Time";
import { useTitle } from "../title";
import { NotFound } from "./NotFound";

export function IssuePage() {
  const params = useParams();
  const path = `/issues/${encodeURIComponent(params.issue!)}`;
  const eventID = params.event ?? "latest";
  const issue = useQuery({ queryKey: ["issue", params.issue], queryFn: ({ signal }) => api<Issue>(path, { signal }) });
  const event = useQuery({
    queryKey: ["issue", params.issue, "event", eventID],
    queryFn: ({ signal }) => api<Event>(`${path}/events/${encodeURIComponent(eventID)}`, { signal }),
  });
  useTitle(issue.data?.title ?? "Issue");

  const failed = [issue, event].find(({ isError }) => isError);
  if (failed?.error instanceof ApiError && failed.error.status === 404) return <NotFound />;
  if (failed) return <ErrorMessage error={failed.error!} onRetry={() => failed.refetch()} />;
  if (!issue.data) return <Loading />;
  const { title, culprit, level, project, event_count, first_seen, last_seen, status, regressed_at } = issue.data;
  return (
    <>
      <header className="issue-header">
        <h1>{title}</h1>
        {culprit && <p className="facts">{culprit}</p>}
        <p className="facts">
          <span className="level" data-level={level}>
            {level}
          </span>
          {status !== "unresolved" && <strong>{status === "resolved" ? "Resolved" : "Ignored"}</strong>}
          {regressed_at && (
            <span className="regression">
              Regression <Time at={regressed_at} />
            </span>
          )}
          <Link to={`/projects/${project.slug}`}>{project.name}</Link>
          <span>{event_count === 1 ? "1 event" : `${event_count.toLocaleString("en")} events`}</span>
          <span>
            First seen <Time at={first_seen} />
          </span>
          <span>
            Last seen <Time at={last_seen} />
          </span>
        </p>
        <div className="actions">
          <StatusButtons ids={[issue.data.id]} current={status} />
        </div>
      </header>
      {event.data ? (
        <>
          <div className="event-bar">
            <span>
              Event <code>{event.data.id}</code> <Time at={event.data.received_at} />
            </span>
            <Pager issue={issue.data.id} event={event.data} />
          </div>
          <EventDetail key={event.data.id} event={event.data} />
        </>
      ) : (
        <Loading />
      )}
    </>
  );
}

function Pager({ issue, event }: { issue: number; event: Event }) {
  const targets = [
    ["First", event.previous && event.first],
    ["Previous", event.previous],
    ["Next", event.next],
    ["Last", event.next && event.last],
  ] as const;
  return (
    <nav className="pager" aria-label="Events">
      {targets.map(([name, id]) =>
        id ? (
          <Link key={name} className="button" to={`/issues/${issue}/events/${id}`}>
            {name}
          </Link>
        ) : (
          <span key={name} className="button" aria-disabled="true">
            {name}
          </span>
        ),
      )}
    </nav>
  );
}
