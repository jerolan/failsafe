import type { SocialMethod } from "../api";
import { OpenID } from "./OpenID";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { keyProblem, useKeyPrompt } from "../keys";
import { api } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { Logo } from "../components/Logo";
import { useTitle } from "../title";

export function Login({ keyOrigin, registration, mail, openID, social, invitation }: { social?: SocialMethod[]; openID?: boolean; invitation?: string; mail?: boolean; keyOrigin: string; registration?: boolean }) {
  useTitle("Log in");
  const [recover, setRecover] = useState(false);
  const [sent, setSent] = useState(false);
  const recovery = useForm(async body => {
    await api("/recover", { method: "POST", body });
    setSent(true);
  });
  const client = useQueryClient();
  const params = new URLSearchParams(location.search);
  const [pending, setPending] = useState<{ keys: boolean } | undefined>(params.get("oidc") === "mfa" ? { keys: params.has("keys") } : undefined);
  const device = useKeyPrompt();
  const problem = keyProblem(keyOrigin);
  const keyLogin = useForm(async () => {
    const credential = await device.prompt(pending ? "second" : "login");
    await api(pending ? "/_allauth/browser/v1/auth/2fa/authenticate" : "/passkey", { method: "POST", body: { credential } });
    await client.invalidateQueries({ queryKey: ["session"] });
  });
  const form = useForm(async (values) => {
    const result = await api<{ mfa: boolean; keys: boolean } | undefined>(pending ? "/_allauth/browser/v1/auth/2fa/authenticate" : "/login", { method: "POST", body: values });
    if (result?.mfa) return setPending(result);
    await client.invalidateQueries({ queryKey: ["session"] });
  });
  if (recover) return <main className="narrow">
    <Logo />
    <h1>Forgot password?</h1>
    {sent ? <p role="status">If the address belongs to an active account, check your inbox. Use the latest link within an hour. Wait ten minutes before requesting another.</p> :
      <form onSubmit={recovery.onSubmit}>
        <Field label="Email" name="email" type="email" autoComplete="email" required autoFocus />
        {recovery.formError && <ErrorMessage error={recovery.formError} />}
        <button className="primary" disabled={recovery.busy}>Send reset link</button>
      </form>}
    <a href="/login">Back to login</a>
  </main>;
  return (
    <main className="narrow">
      <Logo />
      <h1>Log in to Failsafe</h1>
      <form onSubmit={form.onSubmit}>
        {pending ? <Field label="Authenticator or recovery code" name="code" autoComplete="one-time-code" autoFocus required
          hint="Use a new code from your app or one unused recovery code." error={form.errorFor("code")} /> : <>
        <Field label="Email" name="email" type="text" inputMode="email" autoComplete="username" required autoFocus />
        <Field label="Password" name="password" type="password" autoComplete="current-password" required />
        </>}
        {form.formError && <ErrorMessage error={form.formError} />}
        <button className="primary" disabled={form.busy || keyLogin.busy}>
          {pending ? "Verify" : "Log in"}
        </button>
        {pending && <a href="/login">Start again</a>}
      </form>
      {(!pending || pending.keys) && (problem ? <p>{problem}</p> : <form onSubmit={keyLogin.onSubmit}>
        <button disabled={keyLogin.busy || form.busy}>{pending ? "Use a security key" : "Log in with a passkey"}</button>
        {device.active && <button type="button" onClick={device.cancel}>Cancel</button>}
        {keyLogin.formError && <ErrorMessage error={keyLogin.formError} />}
      </form>)}
      {!openID && !social && params.get("oidc") === "failed" && <p role="alert">Organization login failed. Try your usual login or contact your manager.</p>}
      {(openID || social) && !pending && <OpenID social={social} generic={openID} invitation={invitation} />}
      {!pending && (mail ? <button onClick={() => setRecover(true)}>Forgot password?</button> :
        <p>Forgot your password? Ask the server operator to verify your identity and run the <code>password-link</code> command in the Failsafe container.</p>)}
      {registration && !pending && <a href="/register">Register</a>}
    </main>
  );
}
