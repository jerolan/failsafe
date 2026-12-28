import { type FormEvent, type InputHTMLAttributes, type ReactNode, useId, useState } from "react";
import { ApiError } from "../api";

/** Submits named fields, and shows each server error next to its field. */
export function useForm(submit: (values: Record<string, string>) => Promise<unknown>) {
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget, (event.nativeEvent as SubmitEvent).submitter)) as Record<string, string>;
    setBusy(true);
    setError(null);
    try {
      await submit(values);
    } catch (problem) {
      setError(problem as Error);
    } finally {
      setBusy(false);
    }
  };
  const field = error instanceof ApiError ? error.field : undefined;
  return {
    onSubmit,
    busy,
    errorFor: (name: string) => (field === name ? error?.message : undefined),
    formError: error && !field ? error : null,
  };
}

export function Field({ label, hint, error, ...input }: { label: string; hint?: ReactNode; error?: string } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} aria-invalid={error ? true : undefined} aria-describedby={error || hint ? `${id}-help` : undefined} {...input} />
      {(error || hint) && (
        <small id={`${id}-help`} className={error ? "field-error" : undefined} role={error ? "alert" : undefined}>
          {error ?? hint}
        </small>
      )}
    </div>
  );
}
