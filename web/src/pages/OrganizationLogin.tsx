import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useParams } from "react-router";
import { api, type Member } from "../api";
import { Field, useForm } from "../components/forms";
import { ErrorMessage, Loading } from "../components/feedback";
import { Logo } from "../components/Logo";
import { useTitle } from "../title";

type Provider = { id: number; name: string; issuer: string; clientID?: string };

function Choices({ slug, connect = false }: { slug: string; connect?: boolean }) {
  const providers = useQuery({ queryKey: ["login", slug], queryFn: () => api<Provider[]>(`/oidc/providers/${encodeURIComponent(slug)}`) });
  const start = useMutation({ mutationFn: async (provider: number) => {
    const { url } = await api<{ url: string }>("/oidc/start", { method: "POST", body: { provider, connect } });
    sessionStorage.removeItem("oidcInvitation");
    location.assign(url);
  }});
  if (providers.isPending) return <Loading />;
  if (providers.error) return <ErrorMessage error={providers.error} />;
  if (!providers.data.length) return connect ? null : <p>No login providers available.</p>;
  return <section className="openid" style={{ overflowWrap: "anywhere" }}>
    {connect && <><h2>Connect an organization login</h2><p>Only connect a provider you trust. Its administrators can act as you in this organization, up to manager.</p></>}
    {providers.data.map(p => <div key={p.id}>
      <p>{p.issuer}</p>
      <button disabled={start.isPending} onClick={() => start.mutate(p.id)}>{connect ? "Connect" : "Log in with"} {p.name}</button>
    </div>)}
    {start.error && <ErrorMessage error={start.error} />}
  </section>;
}

export function OrganizationLogin() {
  const { slug } = useParams();
  useTitle("Organization login");
  return <main className="narrow" style={{ overflowWrap: "anywhere" }}>
    <Logo />
    <h1>Log in to {slug}</h1>
    <p>Your organization login works in this organization only. Your first login creates a separate membership.</p>
    <Choices slug={slug!} />
    <a href="/login">Use your Failsafe account</a>
  </main>;
}

export function OrganizationProviders({ member }: { member: Member }) {
  if (member.scoped) return <p>You are using {member.provider}. Sign in with your Failsafe account to manage login providers.</p>;
  const slug = member.organization.slug;
  const result = new URLSearchParams(location.search).get("oidc");
  return <>
    {result === "connected" && <p role="status">Organization login connected.</p>}
    {result === "failed" && <p role="alert">Could not connect this login. Check whether it already has a membership.</p>}
    {member.scopes.includes("org:write") && <Manage slug={slug} />}
    <Choices slug={slug} connect />
  </>;
}

function Manage({ slug }: { slug: string }) {
  const [google, setGoogle] = useState(false);
  const providers = useQuery({ queryKey: ["providers"], queryFn: () => api<Provider[]>("/providers") });
  const form = useForm(async body => {
    await api("/providers", { method: "POST", body });
    location.reload();
  });
  const remove = useMutation({ mutationFn: async (id: number) => {
    await api(`/providers/${id}`, { method: "DELETE" });
    location.reload();
  }});
  const address = `${location.origin}/login/${slug}`;
  return <section className="openid" style={{ overflowWrap: "anywhere" }}>
    <h2>Organization login</h2>
    <p>Share this login address: <a href={address}>{address}</a></p>
    <p>Anyone who can sign in through a provider can join as a member. Restrict access at the provider before sharing.</p>
    {providers.error && <ErrorMessage error={providers.error} />}
    {providers.data?.map(p => <div key={p.id}>
      <h3>{p.name}</h3>
      <p>{p.issuer} · {p.clientID}</p>
      <p>Register this callback: <code>{location.origin}/internal/oidc/callback/{p.id}</code></p>
      <RotateSecret provider={p} />
      <button className="danger" disabled={remove.isPending} onClick={() => {
        if (confirm(`Remove ${p.name}? This ends its sessions and removes connections. Members may need operator recovery.`)) remove.mutate(p.id);
      }}>Remove {p.name}</button>
    </div>)}
    {remove.error && <ErrorMessage error={remove.error} />}
    {providers.data && (providers.data.length >= 10 ? <p>All ten providers are in use.</p> : <form onSubmit={form.onSubmit}>
      <h3>Add an OpenID Connect provider</h3>
      <Field label="Provider name" name="name" maxLength={100} required />
      <label><input type="checkbox" name="preset" value="google" checked={google} onChange={e => setGoogle(e.target.checked)} /> Use Google (https://accounts.google.com)</label>
      {!google && <Field label="Issuer URL" type="url" name="issuer" required error={form.errorFor("issuer")} />}
      <Field label="Client ID" name="clientID" required maxLength={512} />
      <Field label="Client secret" name="secret" type="password" autoComplete="new-password" required />
      {form.formError && <ErrorMessage error={form.formError} />}
      <button disabled={form.busy} className="primary">Add provider</button>
    </form>)}
  </section>;
}

function RotateSecret({ provider }: { provider: Provider }) {
  const ref = useRef<HTMLFormElement>(null);
  const [saved, setSaved] = useState(false);
  const form = useForm(async body => {
    await api(`/providers/${provider.id}`, { method: "PUT", body });
    ref.current?.reset();
    setSaved(true);
  });
  return <details>
    <summary>Replace secret for {provider.name}</summary>
    <p>Existing connections, sessions and the callback stay the same.</p>
    <form ref={ref} onChange={() => setSaved(false)} onSubmit={form.onSubmit}>
      <Field label={`New secret for ${provider.name}`} type="password" autoComplete="new-password" name="secret" required error={form.errorFor("secret")} />
      {form.formError && <ErrorMessage error={form.formError} />}
      <button disabled={form.busy}>Replace secret</button>
      {saved && <p role="status">Secret replaced.</p>}
    </form>
  </details>;
}
