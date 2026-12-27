import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type Status } from "../api";
import { ErrorMessage } from "./feedback";

const actions = [
  ["Resolve", "resolved"],
  ["Ignore", "ignored"],
  ["Reopen", "unresolved"],
] as const;

/** Changes the status of the issues. An action that `current` has already does not show. */
export function StatusButtons({ ids, current, onChanged }: { ids: number[]; current?: Status; onChanged?: (status: Status, count: number) => void }) {
  const queries = useQueryClient();
  const change = useMutation({
    mutationFn: (status: Status) => api("/issues", { method: "PATCH", body: { ids, status } }),
    onSuccess: async (_, status) => {
      onChanged?.(status, ids.length);
      await Promise.all([queries.invalidateQueries({ queryKey: ["issues"] }), queries.invalidateQueries({ queryKey: ["issue"] })]);
    },
  });
  return (
    <>
      {actions.map(
        ([name, status]) =>
          status !== current && (
            <button key={status} disabled={ids.length === 0 || change.isPending} onClick={() => change.mutate(status)}>
              {name}
            </button>
          ),
      )}
      {change.isError && <ErrorMessage error={change.error} />}
    </>
  );
}
