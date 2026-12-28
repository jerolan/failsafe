import { OpenID } from "./OpenID";
import { EmailStatus } from "./Registration";
import { MFA } from "./MFA";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { api, projectsQuery, type Member, type Session } from "../api";
import { Field, useForm } from "../components/forms";
import { ErrorMessage } from "../components/feedback";
import { ExactTime } from "../preferences";
import { useTitle } from "../title";

export function Profile({ member, owned }: { member: Member; owned: Session["owned"] }) {
  useTitle("Profile");
  const client = useQueryClient();
  const [saved, setSaved] = useState(false);
  const o = member.options;
  const form = useForm(async ({ name, timezone, clock, preferredTheme, stacktraceOrder }) => {
    setSaved(false);
    const options = { timezone, preferredTheme, stacktraceOrder: Number(stacktraceOrder), clock24Hours: clock === "24" };
    await api("/api/0/users/me/", { method: "PUT", body: { name, options } });
    await client.invalidateQueries({ queryKey: ["session"] });
    setSaved(true);
  });
  if (member.scoped && !member.onboarding) return <div className="narrow profile">
    <h1>Profile</h1>
    <p>Signed in with {member.provider} for {member.organization.name}. Log in with your Failsafe account to change your profile or security settings.</p>
  </div>;
  return <div className="narrow profile">
    <h1>Profile</h1>
    {member.scoped ? <FirstAddress member={member} /> : <Addresses member={member} />}
    <h2>Preferences</h2>
    <form onSubmit={form.onSubmit} onChange={() => setSaved(false)}>
      <Field label="Display name" name="name" defaultValue={member.name} maxLength={255} error={form.errorFor("name")} />
      <Field label="Time zone" name="timezone" list="zones" defaultValue={o.timezone} placeholder="Browser time zone" error={form.errorFor("timezone")} />
      <datalist id="zones">{["UTC", ...Intl.supportedValuesOf("timeZone")].map(z => <option key={z} value={z} />)}</datalist>
      <label className="field">Clock<select name="clock" defaultValue={(o.clock24Hours ?? !Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12) ? "24" : "12"}>
        <option value="12">12 hours</option><option value="24">24 hours</option>
      </select></label>
      <label className="field">Theme<select name="preferredTheme" defaultValue={o.preferredTheme}>
        <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
      </select></label>
      <label className="field">Stack trace order<select name="stacktraceOrder" defaultValue={o.stacktraceOrder}>
        <option value="-1">Default</option><option value="1">Most recent call last</option><option value="2">Most recent call first</option>
      </select></label>
      {form.formError && <ErrorMessage error={form.formError} />}
      <button className="primary" disabled={form.busy}>Save profile</button>
      {saved && <p role="status">Profile saved</p>}
    </form>
    {!member.scoped && <>
    <AlertEmail member={member} />
    {(member.openID || member.social) && <OpenID social={member.social} generic={!!member.openID} member={member} />}
    <h2>{member.passwordless ? "Set a password" : "Change password"}</h2>
    <p>Changing your password signs out all other sessions. API tokens keep working.</p>
    <PasswordForm first={member.passwordless} />
    <MFA email={member.email} />
    <Sessions email={member.email} />
    <CloseAccount owned={owned} email={member.email} />
    </>}
  </div>;
}

export function ResetPassword({ token }: { token: string }) {
  useTitle("Reset password");
  return <main className="narrow"><h1>Reset password</h1>
    <p>Setting a new password signs you out everywhere.</p>
    <PasswordForm token={token} />
  </main>;
}

function PasswordForm({ token, first }: { token?: string; first?: boolean }) {
  const reset = token !== undefined;
  const ref = useRef<HTMLFormElement>(null);
  const [saved, setSaved] = useState(false);
  const client = useQueryClient();
  const form = useForm(async body => {
    setSaved(false);
    await api(reset ? "/reset-password" : "/api/0/users/me/password/", { method: "PUT", body: { ...body, token } });
    ref.current?.reset();
    if (reset) return window.location.replace("/login");
    if (first) await client.invalidateQueries({ queryKey: ["session"] });
    await client.invalidateQueries({ queryKey: ["sessions"] });
    setSaved(true);
  });
  return <form ref={ref} onSubmit={form.onSubmit} onChange={() => setSaved(false)}>
    {!reset && !first && <Field label="Current password" name="password" type="password" autoComplete="current-password" required error={form.errorFor("password")} />}
    <Field label="New password" name="passwordNew" type="password" autoComplete="new-password" required hint="8 to 256 characters" error={form.errorFor("passwordNew")} />
    <Field label="Confirm new password" name="passwordVerify" type="password" autoComplete="new-password" required error={form.errorFor("passwordVerify")} />
    {form.formError && <ErrorMessage error={form.formError} />}
    <button className="primary" disabled={form.busy}>{reset || first ? "Set new password" : "Change password"}</button>
    {saved && <p role="status">Password changed</p>}
  </form>;
}

function Sessions({ email }: { email: string }) {
  const list = useQuery({ queryKey: ["sessions", email], queryFn: () => api<{ id: string; started: string; current: boolean }[]>("/sessions") });
  const end = useMutation({ mutationFn: (id: string) => api(`/sessions/${id}`, { method: "DELETE" }), onSuccess: () => list.refetch() });
  return <section><h2>Active sessions</h2>
    {list.error && <ErrorMessage error={list.error} />}
    {end.error && <ErrorMessage error={end.error} />}
    {list.data?.map(s => <p key={s.id}><ExactTime at={s.started} /> · {s.current ? "This browser" :
      <button className="link" disabled={end.isPending} onClick={() => end.mutate(s.id)}>End session</button>}</p>)}
  </section>;
}

interface Address {
  email: string;
  isPrimary: boolean;
  isVerified: boolean;
}

function Addresses({ member }: { member: Member }) {
  const path = "/api/0/users/me/emails/";
  const client = useQueryClient();
  const list = useQuery({ queryKey: ["addresses", member.email], queryFn: () => api<Address[]>(path) });
  const [message, setMessage] = useState("");
  const [value, setValue] = useState("");
  const change = useMutation({
    mutationFn: ({ email, method }: { email: string; method: string }) =>
      api(method === "resend" ? path + "confirm/" : path, { method: method === "resend" ? "POST" : method, body: { email } }),
    onMutate: () => setMessage(""),
    onSuccess: async (_, { method }) => {
      if (method === "POST") setValue("");
      if (method === "PUT") await client.invalidateQueries({ queryKey: ["session"] });
      await list.refetch();
      setMessage(method === "PUT" ? "Primary address changed." : method === "DELETE" ? "Address removed." : "Confirmation email queued. Only the latest link works, for 48 hours.");
    },
  });
  return <section>
    <h2>Email addresses</h2>
    <p style={{ overflowWrap: "anywhere" }}>{member.email} · Primary</p>
    <EmailStatus member={member} />
    {!member.mail && <p>Adding an address or changing your primary address requires SMTP. Ask your server operator to configure it.</p>}
    {member.mail && member.confirmed && <p>Use your primary address to sign in and reset your password. Changing it ends other sessions, cancels reset links and notifies the old address.</p>}
    {list.error && <ErrorMessage error={list.error} />}
    {list.data?.filter(a => !a.isPrimary).map(({ email, isVerified }) => <div key={email} role="group" aria-label={email}>
      <p style={{ overflowWrap: "anywhere" }}>{email} · {isVerified ? "Confirmed" : "Unconfirmed"}</p>
      {member.mail && <button disabled={change.isPending} onClick={() => change.mutate({ email, method: isVerified ? "PUT" : "resend" })}>{isVerified ? "Make primary" : "Resend confirmation"}</button>}{" "}
      <button disabled={change.isPending} onClick={() => change.mutate({ email, method: "DELETE" })}>Remove address</button>
    </div>)}
    {member.mail && member.confirmed && <form onSubmit={event => {
      event.preventDefault();
      change.mutate({ email: value, method: "POST" });
    }}>
      <Field label="Additional email" name="email" type="email" required maxLength={254} value={value} onChange={event => setValue(event.target.value)} />
      <button disabled={change.isPending}>Add address</button>
    </form>}
    {change.error && <ErrorMessage error={change.error} />}
    {message && <p role="status">{message}</p>}
  </section>;
}

function AlertEmail({ member }: { member: Member }) {
  const path = "/api/0/users/me/notifications/";
  const defaults = useQuery({ queryKey: [path, member.email], queryFn: () => api<{ subscribeByDefault: boolean }>(path) });
  const overrides = useQuery({ queryKey: [path, "alerts", member.email], queryFn: () => api<Record<string, number>>(path + "alerts/") });
  const projects = useQuery({ ...projectsQuery, enabled: !!member.organization.slug });
  const [pending, setPending] = useState<boolean | Record<string, number>>();
  const save = useMutation({
    onSettled: () => setPending(undefined),
    mutationFn: async (value: boolean | Record<string, number>) => {
      const global = typeof value === "boolean";
      await api(global ? path : path + "alerts/", { method: "PUT", body: global ? { subscribeByDefault: value } : value });
      await (global ? defaults : overrides).refetch();
    },
  });
  function change(value: boolean | Record<string, number>) {
    setPending(value);
    save.mutate(value);
  }
  const error = save.error ?? defaults.error ?? overrides.error ?? projects.error;
  return <section className="alert-email" aria-labelledby="alert-email">
    <h2 id="alert-email">Alert email</h2>
    <p>Team alerts go to your primary address. A project setting overrides the default. Rules that list your address directly still send email.</p>
    {!member.mail && <p role="status">Email is not configured. You can save your settings, but no email will leave this server.</p>}
    {defaults.data && <label><input type="checkbox" checked={typeof pending === "boolean" ? pending : defaults.data.subscribeByDefault} disabled={save.isPending} onChange={e => change(e.target.checked)} /> Email me by default</label>}
    {overrides.data && projects.data?.map(project => <div className="field" key={project.id}>
      <label htmlFor={`notify-${project.id}`}>{project.name}</label>
      <select id={`notify-${project.id}`} value={(typeof pending === "object" ? pending[project.id] : undefined) ?? overrides.data[project.id] ?? -1} disabled={save.isPending} onChange={e => change({ [project.id]: Number(e.target.value) })}>
        <option value={-1}>Use default</option><option value={1}>On</option><option value={0}>Off</option>
      </select>
    </div>)}
    {save.isSuccess && <p role="status">Alert email saved</p>}
    {error && <ErrorMessage error={error} />}
  </section>;
}

function CloseAccount({ owned, email }: { owned: Session["owned"]; email: string }) {
  const form = useForm(async values => {
    const organizations = owned.filter(o => values[`delete-${o.slug}`] === "on").map(o => o.slug);
    await api("/api/0/users/me/", { method: "DELETE", body: { email: values.email, organizations } });
    window.location.assign("/login");
  });
  return <form className="deletion" onSubmit={form.onSubmit}>
    <h2>Close account</h2>
    <p>This permanently removes your login and API tokens. Comments and issue history keep your display name. Sign in within three hours of closing your account.</p>
    {owned.length > 0 && <p>Choose which organizations to delete. If you are the only owner, select the organization or appoint another owner first. Access stops now and data is deleted after 24 hours.</p>}
    {owned.map(o => o.pending ? <p key={o.slug}>{o.name} is already scheduled for deletion.</p> :
      <label key={o.slug}><input type="checkbox" name={`delete-${o.slug}`} /> Delete {o.name} {o.sole && "(you are the only owner)"}</label>)}
    <Field name="email" type="email" label={`Type ${email} to confirm`} required autoComplete="off" error={form.errorFor("email")} />
    {form.formError && <ErrorMessage error={form.formError} />}
    <button className="danger" disabled={form.busy}>Close account</button>
  </form>;
}

function FirstAddress({ member }: { member: Member }) {
  const [sent, setSent] = useState(false);
  const form = useForm(async body => {
    await api("/api/0/users/me/emails/", { method: "POST", body });
    setSent(true);
  });
  return <section className="openid">
    <h2>Set up a Failsafe account</h2>
    <p>Signed in with {member.provider}. Your provider cannot confirm an email for you.</p>
    {member.mail ? <form onSubmit={form.onSubmit}>
      <Field label="Account email" type="email" name="email" autoComplete="email" required error={form.errorFor("email")} />
      {form.formError && <ErrorMessage error={form.formError} />}
      <button disabled={form.busy}>Send confirmation</button>
      {sent && <p role="status">Confirm the latest link in your inbox. Then log out and use Forgot password? to set your password.</p>}
    </form> : <p>Email is unavailable. Ask the operator to verify you and run <code>password-link {member.account}</code>. After setting a password, enter <strong>{member.account}</strong> in the Email field at login.</p>}
  </section>;
}
