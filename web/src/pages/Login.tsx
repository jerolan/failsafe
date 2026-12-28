import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { Logo } from "../components/Logo";
import { useTitle } from "../title";

export function Login() {
  useTitle("Log in");
  const client = useQueryClient();
  const [pending, setPending] = useState(false);
  const form = useForm(async (values) => {
    const result = await api<{ mfa: boolean } | undefined>(pending ? "/_allauth/browser/v1/auth/2fa/authenticate" : "/login", { method: "POST", body: values });
    if (result?.mfa) return setPending(true);
    await client.invalidateQueries({ queryKey: ["session"] });
  });
  return (
    <main className="narrow">
      <Logo />
      <h1>Log in to Failsafe</h1>
      <form onSubmit={form.onSubmit}>
        {pending ? <Field label="Authenticator or recovery code" name="code" autoComplete="one-time-code" autoFocus required
          hint="Use a new code from your app or one unused recovery code." error={form.errorFor("code")} /> : <>
        <Field label="Email" name="email" type="email" autoComplete="username" required autoFocus />
        <Field label="Password" name="password" type="password" autoComplete="current-password" required />
        </>}
        {form.formError && <ErrorMessage error={form.formError} />}
        <button className="primary" disabled={form.busy}>
          {pending ? "Verify" : "Log in"}
        </button>
        {pending && <a href="/login">Start again</a>}
      </form>
    </main>
  );
}
