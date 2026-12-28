import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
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
  const [params] = useSearchParams();
  const version = params.get("version");
  if (version) return <Details key={version} version={version} />;
  return <ReleaseList />;
}

function ReleaseList() {
  useTitle("Releases");
  const [params] = useSearchParams();
  const releases = useQuery({
    queryKey: ["releases", params.toString()],
    queryFn: ({ signal }) => api<ReleasePage>(`/releases?${params}`, { signal }),

    refetchInterval: 15_000,
  });
  if (releases.isPending) return <Loading />;
  if (releases.isError) return <ErrorMessage error={releases.error} onRetry={() => releases.refetch()} />;
  const archived = params.get("status") === "archived";
  const header = (
    <div className="page-header">
      <h1>{archived ? "Archived releases" : "Releases"}</h1>
      <Link className="button" to={archived ? "/releases" : "/releases?status=archived"}>{archived ? "Open releases" : "Archived"}</Link>
    </div>
  );
  if (archived && !releases.data.releases.length) return <>{header}<Empty title="No archived releases" /></>;
  if (releases.data.releases.length === 0) {
    return (
      <>{header}<Empty title="No releases yet">
        <p>
          The first event of a version creates its release. Your build can also create it with <code>sentry-cli</code> and an API token.
        </p>
        <Copy label="Command" text="sentry-cli releases new --finalize shop@1.0" />
        <Link className="button primary" to="/tokens">
          Create API token
        </Link>
      </Empty><Repositories /></>
    );
  }
  return (
    <>
      {header}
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
                <Link className="title" to={`/releases?${new URLSearchParams({ version: release.version })}`}>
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
      <Pager page={releases.data} link={(name, cursor) => `/releases?${archived ? "status=archived&" : ""}${name}=${cursor}`} />
      <Repositories />
    </>
  );
}


interface Repository { id: string; name: string; url: string | null; provider: { name: string } }
interface Commit { id: string; message: string; repository: Repository; author: { name: string; email: string }; dateCreated: string }
interface Deploy { id: string; environment: string; name: string | null; url: string | null; dateStarted: string | null; dateFinished: string }
interface FileEntry { id: string; name: string; dist: string | null; size: number }
interface Issue { id: string; title: string; project: string }

function Resource({ name, url }: { name: string; url: string | null }) {
  return url && /^https?:\/\//i.test(url) ? <a href={url} rel="noreferrer">{name}</a> : <>{name}</>;
}

function Collection<T extends { id: string }>({ title, path, children }: { title: string; path: string; children: (item: T) => ReactNode }) {
  const result = useInfiniteQuery({
    queryKey: ["release-history", path],
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) => api<{ items: T[]; next: string }>(`${path}?cursor=${pageParam}&per_page=10`, { signal }),
    getNextPageParam: (page) => page.next || undefined,
  });
  const items = result.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section className="release-section" aria-label={title}>
      <h2>{title}</h2>
      {result.isPending ? <Loading /> : result.isError ? <ErrorMessage error={result.error} onRetry={() => result.refetch()} /> :
        items.length ? <ul>{items.map((item, index) => <li key={`${index}:${item.id}`}>{children(item)}</li>)}</ul> : <p>No {title.toLowerCase()}.</p>}
      {result.hasNextPage && <button disabled={result.isFetching} onClick={() => result.fetchNextPage()}>More {title.toLowerCase()}</button>}
    </section>
  );
}

function Repositories() {
  return (
    <Collection<Repository> title="Repositories" path="/repos">
      {(repo) => <div className="section-header"><Resource {...repo} /><small>{repo.provider.name}</small></div>}
    </Collection>
  );
}

function Details({ version }: { version: string }) {
  useTitle(version);
  const path = `/releases/${encodeURIComponent(version)}`;
  const client = useQueryClient();
  const release = useQuery({
    queryKey: ["releases", path],
    queryFn: ({ signal }) => api<{ status: string; projects: { name: string }[]; dateCreated: string }>(path, { signal }),
  });
  const archived = release.data?.status === "archived";
  const change = useMutation({
    mutationFn: (file?: string) => file
      ? api(`${path}/files/${file}`, { method: "DELETE" })
      : api(path, { method: "PUT", body: { status: archived ? "open" : "archived" } }),
    onSuccess: (_, file) => client.invalidateQueries({ queryKey: file ? ["release-history", `${path}/files`] : ["releases"] }),
  });
  if (release.isPending) return <Loading />;
  if (release.isError) return <ErrorMessage error={release.error} onRetry={() => release.refetch()} />;
  return (
    <div className="release-detail">
      <Link to={archived ? "/releases?status=archived" : "/releases"}>← {archived ? "Archived releases" : "Releases"}</Link>
      <div className="page-header">
        <div>
          <h1>{version}</h1>
          <span role="status">{archived ? "Archived" : "Open"}</span> · {release.data.projects.map((p) => p.name).join(", ")} · Created <Time at={release.data.dateCreated} />
        </div>
        <div className="section-header">
          <Link className="button" to={issuesOf(version)}>All issues</Link>
          <button disabled={change.isPending} onClick={() => change.mutate(undefined)}>{archived ? "Restore" : "Archive"}</button>
        </div>
      </div>
      {change.error && <ErrorMessage error={change.error} />}
      <div className="release-grid">
        <Collection<Commit> title="Commits" path={`${path}/commits`}>
          {(c) => <><strong>{c.message || c.id}</strong><small><code>{c.id.slice(0, 8)}</code> · <Resource {...c.repository} /> · {c.author.name || c.author.email || "Unknown author"} · <Time at={c.dateCreated} /></small></>}
        </Collection>
        <Collection<Deploy> title="Deploys" path={`${path}/deploys`}>
          {(d) => <><strong><Resource name={d.name || d.environment} url={d.url} /></strong>
            <small>{d.environment} · {d.dateStarted && <>Started <Time at={d.dateStarted} /> · </>}Finished <Time at={d.dateFinished} /></small></>}
        </Collection>
        <Collection<FileEntry> title="Files" path={`${path}/files`}>
          {(file) => <div className="section-header">
            <div>{file.name}<small>{file.size.toLocaleString()} bytes{file.dist && ` · ${file.dist}`}</small></div>
            <button aria-label={`Delete file ${file.name}`} disabled={change.isPending} onClick={() => {
              if (confirm(`Delete ${file.name} from ${version}?`)) change.mutate(file.id);
            }}>Delete</button>
          </div>}
        </Collection>
        <Collection<Issue> title="New issues" path={`${path}/issues`}>
          {(issue) => <><Link to={`/issues/${issue.id}`}>{issue.title}</Link><small>{issue.project}</small></>}
        </Collection>
      </div>
    </div>
  );
}
