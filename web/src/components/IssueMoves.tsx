import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { api } from "../api";
import { ErrorMessage, Loading } from "./feedback";

function query(ids: (number | string)[]) {
  return new URLSearchParams(ids.map((id) => ["id", String(id)]));
}

export function IssueMoves({ ids, sameProject, done }: { ids: number[]; sameProject: boolean; done: (message: string) => void }) {
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: (merge: boolean) => api(`/issues?${query(ids)}`, merge ? { method: "PUT", body: { merge: true } } : { method: "DELETE" }),
    onSuccess: async (_, merge) => {
      done(merge ? "Merged. Event history and tags are moving in the background." : "Deleted. New errors can open new issues.");
      await client.invalidateQueries();
    },
  });
  if (!ids.length) return null;
  return (
    <>
      {ids.length > 1 && (sameProject ? (
        <button disabled={change.isPending} onClick={() => {
          if (window.confirm(`Merge ${ids.length} issues? The oldest issue keeps its status and receives all events.`)) change.mutate(true);
        }}>Merge</button>
      ) : <span>Select one project to merge issues.</span>)}
      <button disabled={change.isPending} onClick={() => {
        if (window.confirm(`Delete ${ids.length === 1 ? "this issue" : `${ids.length} issues`} and all their events? This cannot be undone.`)) change.mutate(false);
      }}>Delete</button>
      {change.isError && <ErrorMessage error={change.error} />}
    </>
  );
}

interface FingerprintPage {
  fingerprints: { id: string; count: number }[];
  next: string;
}

export function Fingerprints({ path }: { path: string }) {
  const [open, setOpen] = useState(false);
  const [pages, setPages] = useState([""]);
  const after = pages.at(-1)!;
  const [selected, setSelected] = useState<string[]>([]);
  const client = useQueryClient();
  const navigate = useNavigate();
  const hashes = useQuery({
    queryKey: ["fingerprints", path, after],
    queryFn: ({ signal }) => api<FingerprintPage>(`${path}/hashes?after=${after}`, { signal }),
    enabled: open,
  });
  const next = hashes.data?.next;
  const total = next ? undefined : (pages.length - 1) * 50 + (hashes.data?.fingerprints.length ?? 0);
  const split = useMutation({
    mutationFn: () => api(`${path}/hashes?${query(selected)}`, { method: "PUT" }),
    onSuccess: () => {
      void client.invalidateQueries();
      navigate("/issues?status=all");
    },
  });
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Fingerprints</summary>
      {hashes.isError ? <ErrorMessage error={hashes.error} onRetry={() => hashes.refetch()} /> : !hashes.data ? <Loading /> : (
        <>
          <p>Choose fingerprints to move their retained events to a new issue. Leave at least one here.</p>
          {hashes.data.fingerprints.map(({ id, count }) => (
            <div key={id}>
              <label><input type="checkbox" checked={selected.includes(id)} onChange={({ target }) => setSelected(target.checked ? [...selected, id] : selected.filter((item) => item !== id))} /> <code style={{ overflowWrap: "anywhere" }}>{id}</code> ({count})</label>
            </div>
          ))}
          {(after || next) && (
            <nav className="pager" aria-label="Fingerprint pages">
              <button disabled={!after} onClick={() => setPages(pages.slice(0, -1))}>Previous</button>
              <span>Page {pages.length}</span>
              <button disabled={!next} onClick={() => next && setPages([...pages, next])}>Next</button>
            </nav>
          )}
          <p aria-live="polite">{selected.length} selected{selected.length > 1000 && ". Choose at most 1,000."}</p>
          <button disabled={!selected.length || selected.length > 1000 || selected.length === total || split.isPending} onClick={() => {
            if (window.confirm("Unmerge into a new issue? Event history, counts and tags will update in the background.")) split.mutate();
          }}>Unmerge</button>
          {split.isError && <ErrorMessage error={split.error} />}
        </>
      )}
    </details>
  );
}
