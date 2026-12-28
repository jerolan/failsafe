import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, type Member, type Session } from "../api";
import { Copy } from "../components/Copy";
import { ErrorMessage, Loading } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { useTitle } from "../title";
import { Login } from "./Login";
import { teamsQuery } from "./Teams";

export interface Pending {
  id: string;
  email: string;
  role: string;
  teams: string[];
  expiresAt: string;
  needsNewLink: boolean;
}

interface Delivery { email: string; inviteLink: string; delivery: "queued" | "copy" }

export function Invitations({ actor, pending }: { actor: Member; pending: Pending[] }) {
  const client = useQueryClient();
  const teams = useQuery(teamsQuery);
  const [delivery, setDelivery] = useState<Delivery>();
  const refresh = async (result?: Delivery) => {
    setDelivery(result);
    await client.invalidateQueries({ queryKey: ["members"] });
  };
  const form = useForm(async ({ email, orgRole, ...checked }) => {
    const result = await api<Delivery>("/members", { method: "POST", body: { email, orgRole, teams: Object.keys(checked).map(key => key.slice(5)) } });
    await refresh(result);
  });
  const change = useMutation({
    mutationFn: ({ id, cancel }: { id: string; cancel: boolean }) => api<Delivery | undefined>(`/members/${id}?pending=true`, {
      method: cancel ? "DELETE" : "PUT", body: cancel ? undefined : { regenerate: true },
    }),
    onSuccess: refresh,
  });
  return <>
    <section className="invite-form">
      <h2>Invite by link</h2>
      <form onSubmit={form.onSubmit}>
        <Field label="Invitation email" name="email" type="email" required error={form.errorFor("email")} />
        <label>Invitation role <select name="orgRole">{actor.assignable.map(role => <option key={role}>{role}</option>)}</select></label>
        {teams.isError && <ErrorMessage error={teams.error} />}
        <fieldset><legend>Teams</legend>{teams.data?.map(t => <label key={t.slug}><input type="checkbox" name={`team:${t.slug}`} /> #{t.slug}</label>)}</fieldset>
        {form.errorFor("teams") && <p role="alert">{form.errorFor("teams")}</p>}
        {form.formError && <ErrorMessage error={form.formError} />}
        <button className="primary" disabled={form.busy || !teams.data}>Invite member</button>
      </form>
      {delivery && <div key={delivery.inviteLink}>
        <p role="status">{delivery.delivery === "queued" ? "Invitation email queued. You can also share the copy below." : "Email is not configured. Share the link yourself."} Only share this link with {delivery.email}. It expires in 30 days.</p>
        <Copy label="Invitation link" text={delivery.inviteLink} />
      </div>}
    </section>
    {pending.length > 0 && <section><h2>Pending invitations</h2>
      <ul className="cards members">{pending.map(p => <li key={p.id}>
        <strong>{p.email}</strong><span>{p.role} {p.teams.map(t => `#${t}`).join(" ")}</span>
        <span>{p.needsNewLink ? "New link needed: expired or inviter no longer authorized" : `Expires ${new Date(p.expiresAt).toLocaleString()}`}</span>
        {actor.assignable.includes(p.role) && <>
          <button disabled={change.isPending} onClick={() => change.mutate({ id: p.id, cancel: false })}>New link</button>
          <button disabled={change.isPending} onClick={() => change.mutate({ id: p.id, cancel: true })}>Cancel invitation</button>
        </>}
      </li>)}</ul>{change.isError && <ErrorMessage error={change.error} />}
    </section>}
    <h2>Current members</h2>
  </>;
}

interface Offer { wrongAddress: boolean; orgUser: { organization: { name: string; slug: string }; role: string } }

export function Accept({ token, session }: { token: string; session: Session }) {
  useTitle("Invitation");
  const client = useQueryClient();
  const [login, setLogin] = useState(false);
  const offer = useQuery({ queryKey: ["invitation", session.member?.email], retry: false,
    queryFn: () => api<Offer>("/invitation", { method: "POST", body: { token } }),
  });
  const form = useForm(async values => {
    const result = await api<Offer>("/invitation", { method: "POST", body: { token, acceptInvite: true, ...values } });
    window.location.replace(`/organizations/${encodeURIComponent(result.orgUser.organization.slug)}/issues`);
  });
  const logout = useMutation({ mutationFn: () => api("/logout", { method: "POST" }), onSuccess: () => client.invalidateQueries({ queryKey: ["session"] }) });
  if (offer.isPending) return <Loading />;
  if (offer.isError) return <main className="narrow"><h1>Invitation unavailable</h1><ErrorMessage error={offer.error} /></main>;
  if (login && !session.member) return <Login social={session.social} openID={session.openID} invitation={token} keyOrigin={session.keyOrigin} />;
  const { organization, role } = offer.data.orgUser;
  return <main className="narrow">
    <h1>Join {organization.name}</h1><p>Invited role: {role}</p>
    {offer.data.wrongAddress ? <>
      <p>Log in with the invited address or ask for a new invitation to this address.</p>
      <button disabled={logout.isPending} onClick={() => logout.mutate()}>Switch account</button>
      {logout.isError && <ErrorMessage error={logout.error} />}
    </> : <>
      {!session.member && <><button onClick={() => setLogin(true)}>Log in to accept</button><h2>New to Failsafe?</h2></>}
      <form onSubmit={form.onSubmit}>
        {!session.member && <>
          <Field label="Invited email" type="email" name="email" autoComplete="username" required />
          <Field label="New password" type="password" name="password" autoComplete="new-password" required error={form.errorFor("password")} />
        </>}
        {form.formError && <ErrorMessage error={form.formError} />}
        <button className="primary" disabled={form.busy}>{session.member ? "Accept invitation" : "Create account and join"}</button>
      </form>
    </>}
  </main>;
}
