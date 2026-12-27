import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { Logo } from "../components/Logo";
import { useTitle } from "../title";

export function Login() {
  useTitle("Log in");
  const client = useQueryClient();
  const form = useForm(async (values) => {
    await api("/login", { method: "POST", body: values });
    await client.invalidateQueries({ queryKey: ["session"] });
  });
  return (
    <main className="narrow">
      <Logo />
      <h1>Log in to Failsafe</h1>
      <form onSubmit={form.onSubmit}>
        <Field label="Email" name="email" type="email" autoComplete="username" required autoFocus />
        <Field label="Password" name="password" type="password" autoComplete="current-password" required />
        {form.formError && <ErrorMessage error={form.formError} />}
        <button className="primary" disabled={form.busy}>
          Log in
        </button>
      </form>
    </main>
  );
}
