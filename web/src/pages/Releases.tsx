import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { api, type ReleasePage } from "../api";
import { Copy } from "../components/Copy";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { Pager } from "../components/Pager";
import { Time } from "../components/Time";
import { useTitle } from "../title";

/** The search in the issue list cannot have quotes in a value. */
const issuesOf = (version: string) => `/issues?${new URLSearchParams({ query: `release:"${version.replaceAll('"', "")}"`, status: "all" })}`;

export function Releases() {
  useTitle("Releases");
  const [params] = useSearchParams();
  const releases = useQuery({
    queryKey: ["releases", params.toString()],
    queryFn: ({ signal }) => api<ReleasePage>(`/releases?${params}`, { signal }),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
  });
  if (releases.isPending) return <Loading />;
  if (releases.isError) return <ErrorMessage error={releases.error} onRetry={() => releases.refetch()} />;
  if (releases.data.releases.length === 0) {
    return (
      <Empty title="No releases yet">
        <p>
          The first event of a version creates its release. Your build can also create it with <code>sentry-cli</code> and an API token.
        </p>
        <Copy label="Command" text="sentry-cli releases new --finalize shop@1.0" />
        <Link className="button primary" to="/tokens">
          Create API token
        </Link>
      </Empty>
    );
  }
  return (
    <>
      <div className="page-header">
        <h1>Releases</h1>
      </div>
      <table className="list">
        <thead>
          <tr>
            <th scope="col">Version</th>
            <th scope="col">Projects</th>
            <th scope="col">Created</th>
            <th scope="col">Finalized</th>
          </tr>
        </thead>
        <tbody>
          {releases.data.releases.map((release) => (
            <tr key={release.id}>
              <td>
                <Link className="title" to={issuesOf(release.version)} title="Show the issues of this release">
                  {release.version}
                </Link>
                {release.ref && <small>{release.ref}</small>}
              </td>
              <td className="wrap">
                {release.projects.map(({ slug, name }, i) => (
                  <span key={slug}>
                    {i > 0 && ", "}
                    <Link to={`/projects/${slug}`}>{name}</Link>
                  </span>
                ))}
              </td>
              <td data-label="Created">
                <Time at={release.created_at} />
              </td>
              <td data-label={release.released_at ? "Finalized" : undefined}>{release.released_at ? <Time at={release.released_at} /> : "Not finalized"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Pager page={releases.data} link={(name, cursor) => `/releases?${name}=${cursor}`} />
    </>
  );
}
