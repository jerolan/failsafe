import { useState } from "react";
import { api, type Member } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { useTitle } from "../title";

export function Register({ mail }: { mail: boolean }) {
  useTitle("Register");
  const form = useForm(async body => {
    await api("/register", { method: "POST", body });
    window.location.replace("/");
  });
  return <main className="narrow">
    <h1>Register</h1>
    <p>Creating an account does not join you to an organization.</p>
    <p>{mail ? "We’ll email you a link to confirm your address." : "Email confirmation is unavailable on this server. You can still register."}</p>
    <form onSubmit={form.onSubmit}>
      <Field label="Email" name="email" type="email" autoComplete="username" required error={form.errorFor("email")} />
      <Field label="Password" name="password" type="password" autoComplete="new-password" required error={form.errorFor("password")} />
      {form.formError && <ErrorMessage error={form.formError} />}
      <button className="primary" disabled={form.busy}>Register</button>
    </form>
    <a href="/login">Log in</a>
  </main>;
}

export function EmailStatus({ member }: { member: Member }) {
  const [queued, setQueued] = useState(false);
  const form = useForm(async () => {
    setQueued(false);
    await api("/resend-confirmation", { method: "POST", body: {} });
    setQueued(true);
  });
  if (member.confirmed) return <p>Email confirmed.</p>;
  if (!member.mail) return <p>Email confirmation is unavailable on this server.</p>;
  return <form onSubmit={form.onSubmit}>
    <p>Email unconfirmed. Check your inbox or request a new link. Only the latest link works, for 48 hours.</p>
    <button disabled={form.busy}>Send a new confirmation link</button>
    {queued && <p role="status">Confirmation email queued.</p>}
    {form.formError && <ErrorMessage error={form.formError} />}
  </form>;
}

export function ConfirmEmail({ token }: { token: string }) {
  useTitle("Confirm email");
  const [done, setDone] = useState(false);
  const form = useForm(async () => {
    await api("/confirm-email", { method: "POST", body: { token } });
    setDone(true);
  });
  return <main className="narrow">
    <h1>Confirm email</h1>
    {done ? <p role="status">Email confirmed.</p> : <form onSubmit={form.onSubmit}>
      <p>Only confirm if you requested this email for your own account.</p>
      <button className="primary" disabled={form.busy}>Confirm email</button>
      {form.formError && <ErrorMessage error={form.formError} />}
    </form>}
    <a href="/">Continue to Failsafe</a>
  </main>;
}
