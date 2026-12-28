import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ProjectTeams } from "./Teams";
import { useState } from "react";
import { Link, Navigate, useLocation, NavLink, useNavigate, useParams } from "react-router";
import { api, type Project } from "../api";
import { Copy } from "../components/Copy";
import { ErrorMessage, Loading } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { platforms } from "../platforms";
import { useTitle } from "../title";

export function ProjectSettings({ keys = false, environments = false, links = false, canEdit }: { keys?: boolean; environments?: boolean; links?: boolean; canEdit: boolean }) {
  const location = useLocation();
  const slug = useParams().slug!;
  const path = `/projects/${encodeURIComponent(slug)}`;
  const project = useQuery({ queryKey: ["projects", slug], queryFn: ({ signal }) => api<Project>(path, { signal }) });
  useTitle(`${environments ? "Environments" : links ? "Source links" : keys ? "Client Keys (DSN)" : "General"} · ${project.data?.name ?? "Project settings"}`);
  if (project.isPending) return <Loading />;
  if (project.isError) return <ErrorMessage error={project.error} onRetry={() => project.refetch()} />;
  if (project.data.slug !== slug) {
    const pathname = location.pathname.replace(/^\/projects\/[^/]+/, `/projects/${project.data.slug}`);
    return <Navigate replace to={{ pathname, search: location.search, hash: location.hash }} />;
  }
  return (
    <div className="sections">
      <header>
        <Link to={path}>{project.data.name}</Link>
        <h1>Project settings</h1>
        <nav aria-label="Project settings" className="project-tabs">
          <NavLink end to={`${path}/settings`}>General</NavLink>
          <NavLink to={`${path}/settings/keys`}>Client Keys (DSN)</NavLink>
          <NavLink to={`${path}/settings/environments`}>Environments</NavLink>
          <NavLink to={`${path}/settings/source-links`}>Source links</NavLink>
        </nav>
      </header>
      {!canEdit && <p className="notice">These settings are read-only. Ask a manager, owner or admin to make changes.</p>}
      {environments ? (
        <Environments key={slug} path={`${path}/environments`} canEdit={canEdit} />
      ) : links ? (
        <SourceLinks key={slug} path={`${path}/source-links`} canEdit={canEdit} />
      ) : keys ? (
        <Keys key={slug} path={`${path}/keys`} canEdit={canEdit} />
      ) : canEdit ? (
        <General key={slug} project={project.data} path={path} />
      ) : (
        <section>
          <h2>General</h2>
          <dl>
            <dt>Project name</dt><dd>{project.data.name}</dd>
            <dt>Slug</dt><dd>{project.data.slug}</dd>
            <dt>Platform</dt><dd>{platforms.find(p => p.id === project.data.platform)?.name}</dd>
          </dl>
        </section>
      )}
      {!keys && !links && !environments && <ProjectTeams project={slug} />}
    </div>
  );
}

function General({ project, path }: { project: Project; path: string }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [saved, setSaved] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const form = useForm(async body => {
    const updated = await api<Project>(path, { method: "PUT", body });
    client.setQueryData(["projects", updated.slug], updated);
    navigate(`/projects/${updated.slug}/settings`, { replace: true });
    await client.invalidateQueries();
    setSaved(true);
  });
  const remove = useForm(async body => {
    await api(path, { method: "DELETE", body });
    navigate("/projects", { replace: true });
    await client.invalidateQueries();
  });
  return (
    <>
      <section>
        <h2>General</h2>
        <form className="page-form" onSubmit={form.onSubmit} onChange={() => setSaved(false)}>
          <Field name="name" label="Project name" defaultValue={project.name} maxLength={100} required error={form.errorFor("name")} />
          <Field name="slug" label="Slug" defaultValue={project.slug} maxLength={100} required error={form.errorFor("slug")} hint="Old links work until another project takes the slug. Your DSNs stay the same." />
          <label>Platform <select name="platform" defaultValue={project.platform}>
            {platforms.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select></label>
          {form.errorFor("platform") && <p role="alert">{form.errorFor("platform")}</p>}
          {form.formError && <ErrorMessage error={form.formError} />}
          <div><button className="primary" disabled={form.busy}>Save changes</button></div>
          {saved && <p role="status">Changes saved.</p>}
        </form>
      </section>
      <section>
        <Privacy project={project} path={path} />
      </section>
      <section>
        <h2>Delete project</h2>
        <p>All DSNs stop working immediately. Events, issues and alert rules are permanently deleted in the background.</p>
        <form className="page-form" onSubmit={remove.onSubmit}>
          <Field name="name" label={`Type ${project.name} to confirm`} value={confirmation} onChange={e => setConfirmation(e.target.value)} required error={remove.errorFor("name")} />
          {remove.formError && <ErrorMessage error={remove.formError} />}
          <div><button disabled={remove.busy || confirmation !== project.name}>Delete project</button></div>
        </form>
      </section>
    </>
  );
}

function Privacy({ project, path }: { project: Project; path: string }) {
  const client = useQueryClient();
  const [saved, setSaved] = useState(false);
  const fields = (text: string) => text.split(",").map(value => value.trim()).filter(Boolean);
  const form = useForm(async values => {
    const body = {
      filterHealthChecks: !!values.filterHealthChecks,
      dataScrubber: !!values.dataScrubber, dataScrubberDefaults: !!values.dataScrubberDefaults,
      scrubIPAddresses: !!values.scrubIPAddresses, scrubEmails: !!values.scrubEmails,
      sensitiveFields: fields(values.sensitiveFields!), safeFields: fields(values.safeFields!),
    };
    const updated = await api<Project>(path, { method: "PUT", body });
    client.setQueryData(["projects", updated.slug], updated);
    await client.invalidateQueries({ queryKey: ["projects"] });
    setSaved(true);
  });
  return (
    <>
      <h2>Data scrubbing</h2>
      <p>New projects scrub secrets by default. Existing projects keep their previous settings until you change them. Stored events stay unchanged.</p>
      <form className="page-form" onSubmit={form.onSubmit} onChange={() => setSaved(false)}>
        <label><input type="checkbox" name="dataScrubber" defaultChecked={project.dataScrubber} /> Scrub sensitive fields</label>
        <label><input type="checkbox" name="dataScrubberDefaults" defaultChecked={project.dataScrubberDefaults} /> Include default rules for passwords, tokens, cards and private keys</label>
        <Field name="sensitiveFields" label="Extra sensitive fields" hint="Comma-separated parts of field names. Case does not matter." defaultValue={project.sensitiveFields.join(", ")} error={form.errorFor("sensitiveFields")} />
        <Field name="safeFields" label="Safe fields" hint="Exact field names, separated by commas. Value patterns still apply." defaultValue={project.safeFields.join(", ")} error={form.errorFor("safeFields")} />
        <label><input type="checkbox" name="filterHealthChecks" defaultChecked={project.filterHealthChecks} /> Ignore health check transactions</label>
        <label><input type="checkbox" name="scrubEmails" defaultChecked={project.scrubEmails} /> Hide email addresses</label>
        <label><input type="checkbox" name="scrubIPAddresses" defaultChecked={project.scrubIPAddresses} /> Hide IP addresses</label>
        {form.formError && <ErrorMessage error={form.formError} />}
        <div><button className="primary" disabled={form.busy}>Save privacy settings</button></div>
        {saved && <p role="status">Privacy settings saved.</p>}
      </form>
    </>
  );
}

interface ClientKey {
  id: string;
  name: string;
  isActive: boolean;
  dsn: { public: string };
}

function Keys({ path, canEdit }: { path: string; canEdit: boolean }) {
  const client = useQueryClient();
  const keys = useQuery({ queryKey: ["projects", path], queryFn: ({ signal }) => api<ClientKey[]>(path, { signal }) });
  const refresh = () => client.invalidateQueries({ queryKey: ["projects"] });
  const [name, setName] = useState("");
  const add = useForm(async body => {
    await api(path, { method: "POST", body });
    setName("");
    await refresh();
  });
  const change = useMutation({
    mutationFn: ({ id, remove, isActive }: { id: string; remove?: boolean; isActive?: boolean }) =>
      api(`${path}/${id}`, remove ? { method: "DELETE" } : { method: "PUT", body: { isActive } }),
    onSuccess: refresh,
  });
  return (
    <>
      <section>
        <h2>Client Keys (DSN)</h2>
        {canEdit && (
          <>
            <p>Deploy a new DSN before disabling the old one. You can enable a disabled key again.</p>
            <form className="page-form" onSubmit={add.onSubmit}>
              <Field label="New key name" name="name" value={name} onChange={e => setName(e.target.value)} required maxLength={100} error={add.errorFor("name")} />
              {add.formError && <ErrorMessage error={add.formError} />}
              <div><button className="primary" disabled={add.busy}>Add key</button></div>
            </form>
          </>
        )}
      </section>
      {keys.isPending && <Loading />}
      {keys.isError && <ErrorMessage error={keys.error} onRetry={() => keys.refetch()} />}
      {change.error && <ErrorMessage error={change.error} />}
      {keys.data?.length === 0 && <p role="status">No client keys.</p>}
      {keys.data?.map(({ id, name, isActive, dsn }) => (
        <section key={id}>
          <h2>{name}</h2>
          <p role="status">{isActive ? "Active" : "Disabled"}</p>
          <Copy label={`DSN: ${name}`} text={dsn.public} />
          {canEdit && (
            <div className="key-actions" role="group" aria-label={`Actions for ${name}`}>
              <button disabled={change.isPending} aria-label={`${isActive ? "Disable" : "Enable"} ${name}`} onClick={() => change.mutate({ id, isActive: !isActive })}>
                {isActive ? "Disable" : "Enable"}
              </button>
              <button disabled={change.isPending} aria-label={`Delete ${name}`} onClick={() => {
                if (window.confirm(`Permanently delete ${name}? Applications using this DSN will stop sending events.`)) change.mutate({ id, remove: true });
              }}>Delete</button>
            </div>
          )}
        </section>
      ))}
    </>
  );
}

interface Environment {
  id: number;
  name: string;
  isHidden: boolean;
}

function Environments({ path, canEdit }: { path: string; canEdit: boolean }) {
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ["environments", path],
    queryFn: ({ signal }) => api<Environment[]>(`${path}?visibility=all`, { signal }),
  });
  const change = useMutation({
    mutationFn: ({ name, isHidden }: Environment) =>
      api(path, { method: "PUT", body: { name, isHidden: !isHidden } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["environments"] }),
  });
  return (
    <section>
      <h2>Environments</h2>
      <p>Hide an environment to remove it from this project’s filters. Existing links still work and events keep arriving.</p>
      {list.isPending && <Loading />}
      {list.isError && <ErrorMessage error={list.error} onRetry={() => list.refetch()} />}
      {change.error && <ErrorMessage error={change.error} />}
      {list.data?.length === 0 && <p role="status">No events have reported an environment yet.</p>}
      {list.data?.map(item => (
        <div className="environment-row" key={item.id}>
          <strong>{item.name}</strong>
          <span role="status">{item.isHidden ? "Hidden" : "Visible"}</span>
          {canEdit && (
            <button aria-label={`${item.isHidden ? "Show" : "Hide"} ${item.name}`} disabled={change.isPending} onClick={() => change.mutate(item)}>
              {item.isHidden ? "Show" : "Hide"}
            </button>
          )}
        </div>
      ))}
    </section>
  );
}

interface Mapping {
  id: number;
  repository: string;
  url: string;
  provider: string;
  branch: string;
  stack: string;
  source: string;
}

function SourceLinks({ path, canEdit }: { path: string; canEdit: boolean }) {
  const client = useQueryClient();
  const mappings = useQuery({ queryKey: [path], queryFn: ({ signal }) => api<Mapping[]>(path, { signal }) });
  const form = useForm(async body => {
    await api(path, { method: "POST", body });
    await client.invalidateQueries();
  });
  const remove = useMutation({
    mutationFn: (id: number) => api(`${path}/${id}`, { method: "DELETE" }),
    onSuccess: () => client.invalidateQueries(),
  });
  if (mappings.isPending) return <Loading />;
  if (mappings.isError) return <ErrorMessage error={mappings.error} onRetry={() => mappings.refetch()} />;
  return (
    <section className="source-links">
      <h2>Source links</h2>
      <p>Open application frames at the release commit or, if unknown, on the default branch. The first matching root wins.</p>
      {mappings.data.map(m => (
        <div className="page-header" key={m.id}>
          <div>
            <strong>{m.repository}</strong> · {m.provider} · {m.branch}<br />
            <code>{m.stack || "Any path"} → {m.source || "/"}</code><br />
            <small>{m.url}</small>
          </div>
          {canEdit && <button disabled={remove.isPending} onClick={() => remove.mutate(m.id)} aria-label={`Remove mapping for ${m.stack || "any path"} in ${m.repository}`}>Remove</button>}
        </div>
      ))}
      {remove.error && <ErrorMessage error={remove.error} />}
      {canEdit && (
        <form onSubmit={form.onSubmit}>
          <Field name="repository" label="Repository name" placeholder="acme/shop" required hint="Use the name sent by your release build." error={form.errorFor("repository")} />
          <Field name="url" label="Repository URL" type="url" placeholder="https://github.com/acme/shop" required hint="Use the web address without credentials." />
          <div className="field">
            <label htmlFor="source-provider">Provider</label>
            <select id="source-provider" name="provider">{["GitHub", "GitLab", "Bitbucket", "Gitea"].map(name => <option key={name}>{name}</option>)}</select>
          </div>
          <Field name="branch" label="Default branch" defaultValue="main" required />
          <Field name="stack" label="Stack root" placeholder="/srv/app/" hint="Directory to remove from frame paths. Leave blank to match all." error={form.errorFor("stack")} />
          <Field name="source" label="Source root" placeholder="src/" hint="Directory to prepend inside the repository. Leave blank for its root." />
          {form.formError && <ErrorMessage error={form.formError} />}
          <div><button className="primary" disabled={form.busy}>Add mapping</button></div>
        </form>
      )}
    </section>
  );
}
