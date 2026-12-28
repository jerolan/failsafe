import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Assignee, type IssueCommit } from "../api";
import { ErrorMessage } from "./feedback";

function label(actor: Assignee) {
  return actor.type === "team" ? `#${actor.slug}` : actor.email;
}

export function assignment(actor: Assignee | null) {
  return actor ? `Assigned to ${label(actor)}` : "Unassigned";
}

export function Assignment({ ids, commits, done }: { ids: number[]; commits?: IssueCommit[]; done?: () => void }) {
  const queries = useQueryClient();
  const choices = useQuery({
    queryKey: ["assignees", ids],
    queryFn: ({ signal }) => api<Assignee[]>(`/assignees?id=${ids.join("&id=")}`, { signal }),
  });
  const change = useMutation({
    mutationFn: (value: string) => api(`/issues?id=${ids.join("&id=")}`, { method: "PUT", body: { assignedTo: value === "none" ? null : value } }),
    onSuccess: async () => {
      await Promise.all([queries.invalidateQueries({ queryKey: ["issues"] }), queries.invalidateQueries({ queryKey: ["issue"] })]);
      done?.();
    },
    onError: () => choices.refetch(),
  });
  const authors = new Set(commits?.filter(c => c.match && c.authorEmail).map(c => c.authorEmail!.toLowerCase()));
  const suggested = (actor: Assignee) => actor.type === "user" && authors.has(actor.email.toLowerCase());
  if (choices.error) return <ErrorMessage error={choices.error} onRetry={() => choices.refetch()} />;
  return (
    <>
      <select aria-label="Assign to" value="" disabled={!choices.data || change.isPending} onChange={e => change.mutate(e.target.value)}>
        <option value="" disabled>Assign to…</option>
        <option value="none">Unassign</option>
        {choices.data?.toSorted((a, b) => Number(suggested(b)) - Number(suggested(a))).map(actor => {
          const key = actor.type === "team" ? `team:${actor.slug}` : `user:${actor.id}`;
          return <option key={key} value={key}>{label(actor)}{suggested(actor) && " (suspect commit)"}</option>;
        })}
      </select>
      {change.error && <ErrorMessage error={change.error} />}
    </>
  );
}
