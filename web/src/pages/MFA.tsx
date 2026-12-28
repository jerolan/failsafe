import { useQuery, useQueryClient } from "@tanstack/react-query";
import { QRCodeSVG } from "qrcode.react";
import { useState } from "react";
import { SecurityKeys, type SecurityKey } from "./SecurityKeys";
import { api } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";

const base = "/_allauth/browser/v1/account/authenticators";
type Status = { enabled: boolean; available: boolean; remaining: number; keys: SecurityKey[]; keyOrigin: string };
type Step = { action: "idle" | "disable" | "replace" } | { action: "confirm"; secret: string } | { action: "save"; codes: string[] };

export function MFA({ email }: { email: string }) {
  const client = useQueryClient();
  const status = useQuery({ queryKey: ["mfa", email], queryFn: () => api<Status>(base) });
  const [step, setStep] = useState<Step>({ action: "idle" });
  const cancel = () => setStep({ action: "idle" });
  const changed = async (codes?: string[]) => {
    if (codes) setStep({ action: "save", codes });
    await Promise.all([status.refetch(), client.invalidateQueries({ queryKey: ["sessions"] })]);
  };
  const form = useForm(async (body) => {
    if (step.action === "idle") {
      const { secret } = await api<{ secret: string }>("/mfa/setup", { method: "POST", body });
      return setStep({ action: "confirm", secret });
    }
    if (step.action === "disable") {
      await api(base + "/totp", { method: "DELETE" });
      cancel();
    } else {
      const path = step.action === "replace" ? "/recovery-codes" : "/totp";
      const result = await api<{ codes: string[] } | undefined>(base + path, { method: "POST", body });
      if (result?.codes) setStep({ action: "save", codes: result.codes });
      else cancel();
    }
    await changed();
  });
  const state = status.data;
  const hasKeys = !!state?.keys.length;
  return <section>
    <h2>Multi-factor authentication</h2>
    {status.error && <ErrorMessage error={status.error} />}
    {state && <>
      <p role="status">{state.enabled ? "Authenticator on" : "Authenticator off"}{(state.enabled || hasKeys) && `. ${state.remaining} recovery codes left`}</p>
      {!state.available && <p>{state.enabled && "Use a recovery code to log in. "}Authenticator apps require FAILSAFE_MFA_KEY on every server.</p>}
      {step.action === "save" ? <div>
        <h3 tabIndex={-1} ref={node => { node?.focus(); }}>Save your recovery codes</h3>
        <p>These appear only once. Store them somewhere safe away from your phone. Each works once.</p>
        <ul>{step.codes.map(code => <li key={code}><code>{code}</code></li>)}</ul>
        <p><a download="failsafe-recovery.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(step.codes.join("\n"))}`}>Download recovery codes</a></p>
        <button onClick={cancel}>Done</button>
      </div> : <form onSubmit={form.onSubmit}>
        {step.action === "idle" && <>
          {(state.enabled || hasKeys) &&
          <button type="button" onClick={() => setStep({ action: "replace" })}>New recovery codes</button>}
          {state.enabled ? <button type="button" onClick={() => setStep({ action: "disable" })}>{hasKeys ? "Remove authenticator app" : "Turn off MFA"}</button>
            : state.available && <button disabled={form.busy}>Set up authenticator</button>}
        </>}
        {step.action === "confirm" && <>
          <p>Scan this QR code with your authenticator app or enter the key below.</p>
          <QRCodeSVG role="img" aria-label="Authenticator QR code" size={216} marginSize={4}
            value={`otpauth://totp/Failsafe:${encodeURIComponent(email)}?secret=${step.secret}&issuer=Failsafe`} />
          <code>{step.secret}</code>
          <Field label="Authenticator code" name="code" autoComplete="one-time-code" inputMode="numeric" required autoFocus error={form.errorFor("code")} />
        </>}
        {step.action !== "idle" && <>
          <p>{step.action === "disable" && !hasKeys ? "Your password alone will allow login. " : step.action === "replace" ? "Your old codes will stop working. " : ""}This signs out all other sessions. API tokens keep working.</p>
          <button className="primary" disabled={form.busy}>{step.action === "disable" ? "Confirm removal" : step.action === "replace" ? "Replace codes" : "Turn on MFA"}</button>
          <button type="button" disabled={form.busy} onClick={cancel}>Cancel</button>
        </>}
        {form.formError && <ErrorMessage error={form.formError} />}
      </form>}
      {step.action === "idle" && <SecurityKeys keys={state.keys} origin={state.keyOrigin} hasApp={state.enabled} changed={changed} />}
    </>}
  </section>;
}
