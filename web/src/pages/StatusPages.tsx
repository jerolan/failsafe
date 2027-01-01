import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, organizationSlug } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { useTitle } from "../title";
import "./status-pages.css";

type Choice = { id: number; name: string; project: string | null };
type StatusPage = { name: string; slug: string; isPublic: boolean; monitors: { id: number }[] };
type Pages = { items: StatusPage[]; previous: string; next: string };

export function StatusPages({ canEdit }: { canEdit: boolean }) {
  useTitle("Status pages");
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [name, setName] = useState("");
  const cursor = params.get("cursor") ?? "";
  const pages = useQuery({ queryKey: ["status-pages", cursor], queryFn: ({ signal }) =>
    api<Pages>(`/status-pages?${new URLSearchParams({ cursor, pageInfo: "1" })}`, { signal }) });
  const choices = useQuery({ queryKey: ["status-choices"], enabled: canEdit,
    queryFn: ({ signal }) => api<Choice[]>("/status-pages?choices=1", { signal }) });
  const create = useForm(async () => {
    await api("/status-pages", { method: "POST", body: { name } });
    setName("");
    setParams({});
    await client.invalidateQueries({ queryKey: ["status-pages"] });
  });
  return <div className="status-pages">
    <Link to="/uptime">Uptime</Link>
    <h1>Status pages</h1>
    <p>Private pages are visible to members with access to all selected projects.</p>
    {canEdit && <form onSubmit={create.onSubmit}>
      <Field label="Page name" name="name" required maxLength={200} value={name} onChange={e => setName(e.target.value)} error={create.errorFor("name")} />
      {create.formError && <ErrorMessage error={create.formError} />}
      <button className="primary" disabled={create.busy}>Create private page</button>
    </form>}
    {choices.error && <ErrorMessage error={choices.error} onRetry={() => choices.refetch()} />}
    {pages.error ? <ErrorMessage error={pages.error} onRetry={() => pages.refetch()} /> : !pages.data ? <Loading /> : <>
      {!pages.data.items.length && <p>No status pages</p>}
      {pages.data.items.map(page => <PageEditor key={page.slug} page={page} choices={canEdit ? choices.data : undefined} />)}
      {(cursor || pages.data.next) && <nav className="actions" aria-label="Status page navigation">
        <button disabled={!pages.data.previous} onClick={() => setParams({ cursor: pages.data!.previous })}>Previous</button>
        <button disabled={!pages.data.next} onClick={() => setParams({ cursor: pages.data!.next })}>Next</button>
      </nav>}
    </>}
  </div>;
}

function PageEditor({ page, choices }: { page: StatusPage; choices?: Choice[] }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<number[]>();
  const selected = draft ?? page.monitors.map(m => m.id);
  const save = useMutation({
    mutationFn: (body: { monitors: number[] } | { isPublic: boolean }) => api(`/status-pages/${page.slug}`, { method: "PUT", body }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["status-pages"] });
      setDraft(undefined);
    },
  });
  return <section aria-label={page.name}>
    <h2>{page.name}</h2>
    <div className="actions"><strong>{page.isPublic ? "Public" : "Private"}</strong>
      <a href={`/status-pages/${organizationSlug}/${page.slug}/`}>{page.isPublic ? "Open public page" : "Preview"}</a>
    </div>
    {choices && <>
      <p>Publishing shares the title, selected monitor names, state and last change with anyone. Saved changes are immediately visible on public pages.</p>
      <fieldset disabled={save.isPending}><legend>Services</legend>
        {!choices.length && <p>Create a monitor in Uptime to add a service.</p>}
        {choices.map(m => <label key={m.id}><input type="checkbox" checked={selected.includes(m.id)} onChange={e => {
          save.reset();
          setDraft(e.target.checked ? [...selected, m.id] : selected.filter(id => id !== m.id));
        }} /> {m.name} ({m.project ?? "Organization"}, #{m.id})</label>)}
      </fieldset>
      <div className="actions">
        <button disabled={!draft || save.isPending} onClick={() => save.mutate({ monitors: selected })}>Save selection</button>
        <button disabled={save.isPending || (!page.isPublic && !!draft)} onClick={() => save.mutate({ isPublic: !page.isPublic })}>{page.isPublic ? "Unpublish" : "Publish"}</button>
      </div>
      {save.error && <ErrorMessage error={save.error} />}
      <div role="status">{save.isSuccess && ("monitors" in save.variables ? "Selection saved" : page.isPublic ? "Page published" : "Page unpublished")}</div>
    </>}
  </section>;
}
