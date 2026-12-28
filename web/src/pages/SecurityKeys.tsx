import { useState } from "react";
import { api } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { keyProblem, useKeyPrompt } from "../keys";

export type SecurityKey = { name: string; id: string; passkey: boolean };
type Props = { keys: SecurityKey[]; origin: string; hasApp: boolean; changed: (codes?: string[]) => Promise<void> };

export function SecurityKeys({ keys, origin, hasApp, changed }: Props) {
  const problem = keyProblem(origin);
  const [edit, setEdit] = useState<{ key: SecurityKey; remove: boolean }>();
  const device = useKeyPrompt();
  const form = useForm(async ({ name, kind }) => {
    if (edit) {
      await api(`/keys/${edit.key.id}`, edit.remove ? { method: "DELETE" } : { method: "PUT", body: { name } });
      setEdit(undefined);
      await changed();
    } else {
      const credential = await device.prompt("register", kind === "passkey");
      const result = await api<{ codes?: string[] }>("/keys", { method: "POST", body: { name, credential } });
      await changed(result.codes);
    }
  });
  return <section className="security-keys">
    <h3>Security keys and passkeys</h3>
    <p>Use a security key after your password. A passkey can also sign you in by itself with a PIN or biometric check.</p>
    {keys.map(key => <div key={key.id}>
      <p><strong>{key.name}</strong> · {key.passkey ? "Passkey" : "Security key"}</p>
      <div className="key-actions">
        <button disabled={form.busy || !!edit} aria-label={`Rename ${key.name}`} onClick={() => setEdit({ key, remove: false })}>Rename</button>
        <button disabled={form.busy || !!edit} aria-label={`Remove ${key.name}`} onClick={() => setEdit({ key, remove: true })}>Remove</button>
      </div>
    </div>)}
    <p>Changes sign out your other sessions.</p>
    <form key={edit?.key.id ?? keys.length} onSubmit={form.onSubmit}>
      {edit ? <>
        {edit.remove ? <p>Remove {edit.key.name}? {!hasApp && keys.length === 1 && "This turns off MFA and deletes your recovery codes."}</p> :
          <Field name="name" label="New key name" defaultValue={edit.key.name} maxLength={60} required autoFocus error={form.errorFor("name")} />}
        <button disabled={form.busy} autoFocus={edit.remove}>{edit.remove ? "Confirm removal" : "Save name"}</button>
        <button type="button" disabled={form.busy} onClick={() => setEdit(undefined)}>Cancel</button>
      </> : problem ? <p>{problem}</p> : <>
        <Field name="name" label="Key name" placeholder="For example, work laptop" maxLength={60} required error={form.errorFor("name")} />
        <div className="key-actions">
          <button name="kind" value="security" disabled={form.busy}>Add security key</button>
          <button name="kind" value="passkey" disabled={form.busy}>Add passkey</button>
        </div>
      </>}
      {device.active && <button type="button" onClick={device.cancel}>Cancel</button>}
      {form.formError && <ErrorMessage error={form.formError} />}
    </form>
  </section>;
}
