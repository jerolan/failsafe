import { useState } from "react";
import { Period, Trend } from "../components/Trend";
import { EventFeedback, Feedback } from "./Feedback";
import { Comments } from "../components/Comments";
import { Fingerprints } from "../components/IssueMoves";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { ApiError, api, type Event, type Issue } from "../api";
import { EventDetail } from "../components/EventDetail";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { StatusButtons } from "../components/StatusButtons";
import { Time } from "../components/Time";
import { useTitle } from "../title";
import { NotFound } from "./NotFound";
import { Evidence, HistoryLinks } from "./History";

export function IssuePage() {
  const params = useParams();
  const path = `/issues/${encodeURIComponent(params.issue!)}`;
  const eventID = params.event ?? "latest";
  const [period, setPeriod] = useState("24h");
  const issue = useQuery({
    queryKey: ["issue", params.issue, period],
    queryFn: ({ signal }) => api<Issue>(`${path}?statsPeriod=${period}`, { signal }),
    // Keep the comment form mounted while refreshing this issue's chart.
    placeholderData: (previous, query) => query?.queryKey[1] === params.issue ? previous : undefined,
  });
  const event = useQuery({
    queryKey: ["issue", params.issue, "event", eventID],
    queryFn: ({ signal }) => api<Event>(`${path}/events/${encodeURIComponent(eventID)}`, { signal }),
  });
  useTitle(issue.data?.title ?? "Issue");

  // The issue stays for some days after its last events expire.
  const noEvent = isNotFound(event.error);
  const failed = [issue, event].find(({ error }) => error && !(error === event.error && noEvent));
  if (isNotFound(issue.error)) return <NotFound />;
  if (failed) return <ErrorMessage error={failed.error!} onRetry={() => failed.refetch()} />;
  if (!issue.data) return <Loading />;
  const { title, culprit, level, project, event_count, first_seen, last_seen, status, statusDetails, regressed_at } = issue.data;
  return (
    <>
      <header className="issue-header">
        <h1>{title}</h1>
        {culprit && <p className="facts">{culprit}</p>}
        <p className="facts">
          <code>{issue.data.shortId}</code>
          <span className="level" data-level={level}>
            {level}
          </span>
          {status !== "unresolved" && <strong>{status === "ignored" ? "Ignored" : statusDetails?.inNextRelease ? "Resolved in the next release" : statusDetails?.inRelease ? `Resolved in ${statusDetails.inRelease}` : "Resolved"}</strong>}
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
        <HistoryLinks path={path} />
        <Period value={period} change={setPeriod} />
        <Trend stats={issue.data.stats} />
        {issue.data.moving ? <p role="status">Moving events and tags. Refresh to see the updated history.</p> : <Fingerprints key={path} path={path} />}
      </header>
      {event.data?.report && <EventFeedback report={event.data.report} />}
      {event.data ? (
        <>
          <div className="event-bar">
            <span>
              Event <code>{event.data.id}</code> <Time at={event.data.received_at} />
            </span>
            <Pager issue={issue.data.id} event={event.data} />
          </div>
          <Evidence key={event.data.id} path={path} event={event.data} />
          <EventDetail key={event.data.id} event={event.data} />
        </>
      ) : noEvent && eventID === "latest" ? (
        <Empty title="The events of this issue expired">
          <p>Failsafe keeps events for a limited time. If the error happens again, its new events show here.</p>
        </Empty>
      ) : noEvent ? (
        <Empty title="Event not found">
          <p>The address is wrong, or the event expired.</p>
          <Link to={`/issues/${issue.data.id}`}>Open the latest event</Link>
        </Empty>
      ) : (
        <Loading />
      )}
      {!event.isPending && <Feedback issue={issue.data.id} current={event.data?.report?.id} />}
      <Comments key={issue.data.id} issue={issue.data.id} />
    </>
  );
}

const isNotFound = (error: unknown) => error instanceof ApiError && error.status === 404;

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
