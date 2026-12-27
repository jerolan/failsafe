import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { Logo } from "../components/Logo";
import { useTitle } from "../title";

export function Setup() {
  useTitle("Set up");
  const client = useQueryClient();
  // The code is in the fragment, so the browser does not send it in requests.
  const [code] = useState(() => window.location.hash.slice(1));
  const form = useForm(async (values) => {
    await api("/setup", { method: "POST", body: values });
    await client.invalidateQueries({ queryKey: ["session"] });
  });
  return (
    <main className="narrow">
      <Logo />
      <h1>Set up Failsafe</h1>
      <p>Create the first user and organization. You can do this only once.</p>
      <form onSubmit={form.onSubmit}>
        <Field
          label="Setup code"
          name="code"
          defaultValue={code}
          hint="The server prints it in its log. It proves that you control this server."
          error={form.errorFor("code")}
          autoComplete="off"
          spellCheck={false}
          required
        />
        <Field label="Organization name" name="organization" error={form.errorFor("organization")} maxLength={100} required />
        <Field label="Your name" name="name" autoComplete="name" maxLength={100} />
        <Field label="Email" name="email" type="email" autoComplete="username" error={form.errorFor("email")} required />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={8}
          maxLength={256}
          hint="Use at least 8 characters."
          error={form.errorFor("password")}
          required
        />
        {form.formError && <ErrorMessage error={form.formError} />}
        <button className="primary" disabled={form.busy}>
          Create and log in
        </button>
      </form>
    </main>
  );
}
