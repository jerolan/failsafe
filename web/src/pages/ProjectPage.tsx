import { ExactTime } from "../preferences";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router";
import { api, type Project, projectsQuery } from "../api";
import { Copy } from "../components/Copy";
import { ErrorMessage, Loading } from "../components/feedback";
import { platforms } from "../platforms";
import { useTitle } from "../title";

export function ProjectPage() {
  const location = useLocation();
  const slug = useParams().slug!;
  const navigate = useNavigate();
  const project = useQuery({
    queryKey: ["projects", slug],
    queryFn: ({ signal }) => api<Project>(`/projects/${encodeURIComponent(slug)}`, { signal }),
    // The page shows the first event without a manual refresh.
    refetchInterval: ({ state }) => (state.data && !state.data.first_event_at ? 2000 : false),
  });
  const all = useQuery(projectsQuery);
  useTitle(project.data?.name ?? "Project");

  if (project.isPending) return <Loading />;
  if (project.isError) return <ErrorMessage error={project.error} onRetry={() => project.refetch()} />;
  if (project.data.slug !== slug) {
    const pathname = location.pathname.replace(/^\/projects\/[^/]+/, `/projects/${project.data.slug}`);
    return <Navigate replace to={{ pathname, search: location.search, hash: location.hash }} />;
  }
  return (
    <>
      <div className="page-header">
        <h1>{project.data.name}</h1>
        <Link to={`/projects/${slug}/settings`}>Project settings</Link>
        <select aria-label="Project" value={slug} onChange={(event) => navigate(`/projects/${event.target.value}`)}>
          {(all.data ?? [project.data]).map(({ slug, name }, _, list) => (
            <option key={slug} value={slug}>
              {list.filter((other) => other.name === name).length > 1 ? `${name} (${slug})` : name}
            </option>
          ))}
        </select>
      </div>
      <FirstEvent at={project.data.first_event_at} />
      {project.data.dsn ? <Instructions key={slug} project={project.data} /> : (
        <p>No active DSN. <Link to={`/projects/${slug}/settings/keys`}>Manage client keys</Link></p>
      )}
    </>
  );
}

function FirstEvent({ at }: { at: string | null }) {
  return (
    <p role="status" className="notice first-event">
      {at ? (
        <span>
          The first event arrived on <ExactTime at={at} />.
        </span>
      ) : (
        "Waiting for the first event. This page shows when it arrives."
      )}
    </p>
  );
}

function Instructions({ project }: { project: Project }) {
  const [platform, setPlatform] = useState(project.platform);
  const dsn = new URL(project.dsn);
  const reports = `${dsn.origin}/api${dsn.pathname}/security/?sentry_key=${dsn.username}`;
  const selected = platforms.find(({ id }) => id === platform)!;
  return (
    <div className="sections">
      <section>
        <h2 id="dsn">DSN</h2>
        <p>The DSN tells a Sentry SDK where to send events. If your application already uses a Sentry SDK, change only its DSN.</p>
        <Copy label="DSN" text={project.dsn} />
      </section>
      <section>
        <h2>Content Security Policy</h2>
        <p>Use this address with report-uri or as a Reporting-Endpoints destination for report-to. Browsers can report blocked resources without an SDK.</p>
        <Copy label="CSP report address" text={reports} />
      </section>
      <section>
        <div className="section-header">
          <h2>Set up the SDK</h2>
          <select aria-label="Platform" value={platform} onChange={(event) => setPlatform(event.target.value)}>
            {platforms.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </div>
        {selected.steps ? (
          selected.steps(project.dsn).map(({ title, code }) => (
            <div key={title} className="step">
              <h3>{title}</h3>
              <Copy label={title} text={code} />
            </div>
          ))
        ) : (
          <p>Install the Sentry SDK of your platform and give it the DSN of this project. Many SDKs also read the DSN from the variable SENTRY_DSN.</p>
        )}
      </section>
      <section>
        <h2>Alerts</h2>
        <p>
          <Link to={`/alerts/new?project=${project.slug}`}>Create an alert rule</Link> to hear about new issues of this project.
        </p>
      </section>
    </div>
  );
}
