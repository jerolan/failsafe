import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type Status } from "../api";
import { ErrorMessage } from "./feedback";

type Target = { inRelease: string } | { inNextRelease: true };

function ReleaseChoice({ pending, resolve }: { pending: boolean; resolve: (target: Target) => void }) {
  const [choice, setChoice] = useState("");
  const [version, setVersion] = useState("");
  return (
    <form className="actions" onSubmit={(event) => {
      event.preventDefault();
      if (!choice || pending) return;
      resolve(choice === "next" ? { inNextRelease: true } : { inRelease: choice === "current" ? "latest" : version.trim() });
    }}>
      <select aria-label="Resolve in release" value={choice} onChange={(e) => setChoice(e.target.value)} disabled={pending}>
        <option value="">Resolve in…</option>
        <option value="current">Current release</option>
        <option value="next">Next release</option>
        <option value="named">Named release</option>
      </select>
      {choice === "named" && (
        <input required aria-label="Release version" placeholder="Release version" value={version} onChange={(e) => setVersion(e.target.value)} />
      )}
      {choice && <button disabled={pending || (choice === "named" && !version.trim())}>Apply</button>}
    </form>
  );
}

/** Changes the status of the issues. An action that `current` has already does not show. */
export function StatusButtons({ ids, current, sameProject = true, onChanged }: { ids: number[]; sameProject?: boolean; current?: Status; onChanged?: (status: Status, count: number) => void }) {
  const queries = useQueryClient();
  const change = useMutation({
    mutationFn: (change: { status: Status; statusDetails?: Target }) => api("/issues", { method: "PATCH", body: { ids, ...change } }),
    onSuccess: async (_, { status }) => {
      onChanged?.(status, ids.length);
      await Promise.all([queries.invalidateQueries({ queryKey: ["issues"] }), queries.invalidateQueries({ queryKey: ["issue"] })]);
    },
  });
  const disabled = ids.length === 0 || change.isPending;
  return (
    <>
      {current !== "resolved" && <button disabled={disabled} onClick={() => change.mutate({ status: "resolved" })}>Resolve</button>}
      {current !== "resolved" && ids.length > 0 && (sameProject ? (
        <ReleaseChoice key={ids.join(",")} pending={change.isPending} resolve={(statusDetails) => change.mutate({ status: "resolved", statusDetails })} />
      ) : <span>Choose one project to resolve in a release.</span>)}
      {current !== "ignored" && <button disabled={disabled} onClick={() => change.mutate({ status: "ignored" })}>Ignore</button>}
      {current !== "unresolved" && <button disabled={disabled} onClick={() => change.mutate({ status: "unresolved" })}>Reopen</button>}
      {change.isError && <ErrorMessage error={change.error} />}
    </>
  );
}
