import { ExactTime } from "../preferences";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";

interface Counts { used: number; refused: number; resets: string }
interface Key extends Counts { name: string; id: string; rateLimit: { count: number; window: number } | null }
interface LogUsage {
  items:number|null; bytes:number|null; accepted:number; acceptedBytes:number; refused:number;
  refusedBytes:number; filtered:number; invalid:number; discarded:number; discardedBytes:number;
}
interface Project extends Omit<Counts, "resets"> { name: string; slug: string; share: number | null; logs?: LogUsage; keys: Key[] }
interface Quotas extends Counts { monthly: number | null; monthlyLogs?:number|null; monthlyLogBytes?:number|null; projects: Project[] }

function status(name: string, count: number | null, { used, refused, resets }: Counts, key = name) {
  if (count === null) return null;
  const active = used >= count;
  return <tr key={key} className={active ? "limit-active" : undefined}>
    <td className="wrap">{name}{active && <strong>Limit active</strong>}</td>
    <td className="number" data-label="Accepted">{used.toLocaleString("en")} of {count.toLocaleString("en")}</td>
    <td className="number" data-label="Refused">{refused.toLocaleString("en")}</td>
    <td data-label="Resets"><ExactTime at={resets} /></td>
  </tr>;
}

function number(data: FormData, field: string) {
  return data.get(field) === "" ? null : Number(data.get(field));
}

export function Limits({ canEdit }: { canEdit: boolean }) {
  const query = useQuery({ queryKey: ["limits"], queryFn: ({ signal }) => api<Quotas>("/limits", { signal }) });
  const save = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => api(path, { method: "PUT", body }),
    onSuccess: () => query.refetch(),
  });
  const data = query.data;
  if (query.isError) return <ErrorMessage error={query.error} onRetry={() => query.refetch()} />;
  if (!data) return <Loading />;
  const reserved = (p: Project) => Math.max(0, Math.floor((data.monthly ?? 0) * (p.share ?? 0) / 100) - p.used);
  const pool = (data.monthly ?? 0) - data.projects.reduce((sum, p) => sum + reserved(p), 0);
  return <section className="limits">
    <h2>Event limits</h2>
    <p>Blank means unlimited. DSN windows apply only to errors and security events. The monthly limit applies separately to errors, transactions and spans. Zero monthly events stops all three. Only owners, managers and admins can change limits.</p>
    {(data.monthly !== null || data.projects.some(p => p.keys.some(k => k.rateLimit))) &&
      <table className="list" aria-label="Event limits">
        <thead><tr><th scope="col">Name</th><th className="number" scope="col">Accepted of limit</th><th className="number" scope="col">Refused</th><th scope="col">Resets</th></tr></thead>
        <tbody>{status("Organization", data.monthly, data)}</tbody>
        {data.projects.map(p => <tbody key={p.slug}>
          {status(p.name, data.monthly === null ? null : p.used + Math.max(0, pool + reserved(p) - data.used), { ...p, resets: data.resets })}
          {p.keys.map(k => status(`${p.name} / ${k.name} DSN`, k.rateLimit?.count ?? null, k, k.id))}
        </tbody>)}
      </table>}
    {save.isError && <ErrorMessage error={save.error} />}
    {save.isSuccess && <p role="status">{save.variables.path === "/limits" ? "Quotas saved" : "DSN limit saved"}</p>}
    <h3>Monthly quota</h3>
    <p>Shares reserve a percentage for each project, rounded down. Projects can also use the shared remainder. Resets on the first day of each month at 00:00 UTC.</p>
    <form onChange={() => save.reset()} onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const shares = Object.fromEntries(data.projects.map(p => [p.slug, number(form, `share-${p.slug}`)]));
      save.mutate({ path: "/limits", body: { monthly: number(form, "monthly"), shares } });
    }}>
      <label>Monthly events<input name="monthly" type="number" min="0" defaultValue={data.monthly ?? ""} disabled={!canEdit} /></label>
      {data.projects.map(p => <label key={p.slug} className="wrap">Project share (%) · {p.name}<input name={`share-${p.slug}`} type="number" min="0" max="100" defaultValue={p.share ?? ""} disabled={!canEdit} /></label>)}
      {canEdit && <button className="primary" disabled={save.isPending}>Save quotas</button>}
    </form>
    {data.monthlyLogs !== undefined && <LogLimits data={data} canEdit={canEdit} reload={() => query.refetch()} />}
    <h3>DSN limits</h3>
    <p>Set a count per fixed window. Zero or blank in either field removes the DSN limit.</p>
    {data.projects.map(p => p.keys.map(k => <form key={k.id} onChange={() => save.reset()} onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const count = number(form, "count");
      const rateLimit = count === null ? null : { count, window: number(form, "window") };
      save.mutate({ path: `/projects/${p.slug}/keys/${k.id}`, body: { rateLimit } });
    }}>
      <strong className="wrap">{p.name} / {k.name} · {k.id.slice(0, 8)}</strong>
      <label>Event count<input name="count" type="number" min="0" defaultValue={k.rateLimit?.count ?? ""} disabled={!canEdit} /></label>
      <label>Window in seconds<input name="window" type="number" min="0" max="86400" defaultValue={k.rateLimit?.window ?? 60} disabled={!canEdit} /></label>
      {canEdit && <button className="primary" disabled={save.isPending}>Save DSN limit</button>}
    </form>))}
  </section>;
}

function LogLimits({data, canEdit, reload}: {data:Quotas; canEdit:boolean; reload:()=>void}) {
  const save = useMutation({
    mutationFn:(logs:unknown) => api("/log-limits", {method:"PUT",body:logs}),
    onSuccess:reload,
  });
  return <>
    <h3>Log limits</h3>
    <p>Usage since the start of the UTC month. A blank limit allows unlimited logs. Zero stops logs.</p>
    <form onChange={() => save.reset()} onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const projects = Object.fromEntries(data.projects.map(p => [p.slug, {items:number(form,`items-${p.slug}`),bytes:number(form,`bytes-${p.slug}`)}]));
      save.mutate({monthly:{items:number(form,"items"),bytes:number(form,"bytes")},projects});
    }}>
      <label>Monthly logs<input type="number" min="0" name="items" disabled={!canEdit} defaultValue={data.monthlyLogs ?? ""} /></label>
      <label>Monthly log bytes<input type="number" min="0" name="bytes" disabled={!canEdit} defaultValue={data.monthlyLogBytes ?? ""} /></label>
      {data.projects.map(({slug,name,logs}) => logs && <div key={slug} className="wrap">
        <p><strong>{name}</strong> · {logs.accepted} accepted ({logs.acceptedBytes} bytes), {logs.refused} refused ({logs.refusedBytes} bytes), {logs.invalid} invalid, {logs.filtered} filtered, {logs.discarded} discarded by SDKs ({logs.discardedBytes} bytes)</p>
        <label>Logs per minute · {name}<input type="number" min="0" name={`items-${slug}`} disabled={!canEdit} defaultValue={logs.items ?? ""} /></label>
        <label>Log bytes per minute · {name}<input type="number" min="0" name={`bytes-${slug}`} disabled={!canEdit} defaultValue={logs.bytes ?? ""} /></label>
      </div>)}
      {canEdit && <button className="primary" disabled={save.isPending}>Save log limits</button>}
      {save.isError && <ErrorMessage error={save.error} />}
      {save.isSuccess && <p role="status">Log limits saved</p>}
    </form>
  </>;
}
