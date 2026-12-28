import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, type Report } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { Time } from "../components/Time";
import { useTitle } from "../title";

function Answer({ report }: { report: Report }) {
  return (
    <>
      <div className="facts">
        <strong>{report.name || report.email || "Anonymous"}</strong>
        {report.name && report.email && <span>{report.email}</span>}
        <Time at={report.created} />
      </div>
      <p style={{ whiteSpace: "pre-wrap" }}>{report.message}</p>
    </>
  );
}

export function EventFeedback({ report }: { report: Report }) {
  return (
    <section className="comments" aria-labelledby="feedback-title">
      <h2 id="feedback-title">User feedback</h2>
      <article><Answer report={report} /></article>
    </section>
  );
}

export function FeedbackPage() {
  useTitle("User feedback");
  return <Feedback />;
}

export function Feedback({ issue, current }: { issue?: number; current?: string }) {
  const path = issue ? `/issues/${issue}/feedback` : "/feedback";
  const reports = useInfiniteQuery({
    queryKey: ["feedback", path],
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => api<{ items: Report[]; more: boolean }>(path + pageParam, { signal }),
    getNextPageParam: page => page.more ? `?before=${page.items.at(-1)!.id}` : undefined,
  });
  if (reports.isPending) return issue ? null : <Loading />;
  const items = reports.data?.pages.flatMap(page => page.items).filter(report => report.id !== current);
  if (!items?.length && !reports.error && !reports.hasNextPage) {
    if (issue) return null;
    return (
      <Empty page title="No feedback yet">
        <p>Add <code>Sentry.feedbackIntegration()</code> to your browser SDK integrations to let people report a problem.</p>
        <p>After capturing an error, call <code>Sentry.showReportDialog({"{ eventId }"})</code> to ask what happened.</p>
      </Empty>
    );
  }
  const title = issue ? "other-feedback-title" : "feedback-title";
  const Heading = issue ? "h2" : "h1";
  return (
    <section className="comments" aria-labelledby={title}>
      <Heading id={title}>{issue ? "Other feedback" : "User feedback"}</Heading>
      {items?.map(report => (
        <article key={report.id}>
          <Answer report={report} />
          {!issue && <div className="facts">
            <span>{report.project}</span>
            {report.issue && <Link to={`/issues/${report.issue}`}>{report.title}</Link>}
          </div>}
        </article>
      ))}
      {reports.error && <ErrorMessage error={reports.error} onRetry={() => reports.refetch()} />}
      {reports.hasNextPage && <button disabled={reports.isFetching} onClick={() => reports.fetchNextPage()}>Older feedback</button>}
    </section>
  );
}
