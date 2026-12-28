import { useOutletContext } from "react-router";
import type { Member } from "../api";
import { CreateProjectLink } from "../components/CreateProjectLink";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { projectsQuery } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { platformName } from "../platforms";
import { useTitle } from "../title";

export function Projects() {
  const actor = useOutletContext<Member>();
  useTitle("Projects");
  const projects = useQuery(projectsQuery);
  if (projects.isPending) return <Loading />;
  if (projects.isError) return <ErrorMessage error={projects.error} onRetry={() => projects.refetch()} />;
  if (projects.data.length === 0) {
    if (!actor.openMembership && !actor.scopes.includes("org:write")) return (
      <Empty page title="No projects available"><p>Ask a manager to add you to a team with project access.</p><Link to="/teams">View teams</Link></Empty>
    );
    return (
      <Empty page title="Create your first project">
        <p>Use one project for each application. Each project has its own DSN.</p>
        <CreateProjectLink />
      </Empty>
    );
  }
  return (
    <>
      <div className="page-header">
        <h1>Projects</h1>
        <CreateProjectLink />
      </div>
      <ul className="cards">
        {projects.data.map((project) => (
          <li key={project.slug}>
            <h2>
              <Link to={`/projects/${project.slug}`}>{project.name}</Link>
            </h2>
            <small>{platformName(project.platform)}</small>
            <small>{project.first_event_at ? "Receives events" : "Waits for its first event"}</small>
          </li>
        ))}
      </ul>
    </>
  );
}
