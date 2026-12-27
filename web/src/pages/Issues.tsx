import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, type Issue, projectsQuery } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { Time } from "../components/Time";
import { useTitle } from "../title";

export function Issues() {
  useTitle("Issues");
  const projects = useQuery(projectsQuery);
  const issues = useQuery({ queryKey: ["issues"], queryFn: ({ signal }) => api<Issue[]>("/issues", { signal }), refetchInterval: 15_000 });
  const failed = [projects, issues].find(({ isError }) => isError);
  if (failed) return <ErrorMessage error={failed.error!} onRetry={() => failed.refetch()} />;
  if (!projects.data || !issues.data) return <Loading />;
  if (projects.data.length === 0) {
    return (
      <Empty title="Create your first project">
        <p>Failsafe groups the errors of your applications into issues. Create a project to get a DSN.</p>
        <Link className="button primary" to="/projects/new">
          Create project
        </Link>
      </Empty>
    );
  }
  if (issues.data.length === 0) {
    return (
      <Empty title="No issues yet">
        <p>An issue shows here when an application sends its first error.</p>
        <Link className="button" to={projects.data.length === 1 ? `/projects/${projects.data[0]!.slug}` : "/projects"}>
          Show the setup steps
        </Link>
      </Empty>
    );
  }
  return (
    <>
      <div className="page-header">
        <h1>Issues</h1>
      </div>
      <table className="issues">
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
          {issues.data.map((issue) => (
            <tr key={issue.id} data-level={issue.level}>
              <td>
                <Link className="title" to={`/issues/${issue.id}`}>
                  {issue.title}
                </Link>
                <small>{[issue.level, issue.culprit].filter(Boolean).join(" · ")}</small>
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
    </>
  );
}
