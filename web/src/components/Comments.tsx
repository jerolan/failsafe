import { lazy, Suspense, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ErrorMessage, Loading } from "./feedback";
import { Time } from "./Time";

const CommentBody = lazy(() => import("./CommentBody"));

interface Note {
  id: string;
  user: { name: string; email: string } | null;
  mine: boolean;
  data: { text: string };
  dateCreated: string;
}

export function Comments({ issue }: { issue: number }) {
  const path = `/issues/${issue}/comments`;
  const comments = useInfiniteQuery({
    queryKey: ["comments", path],
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => api<Note[]>(path + pageParam, { signal }),
    getNextPageParam: page => page.length === 50 ? `?before=${page.at(-1)!.id}` : undefined,
  });
  return (
    <section className="comments" aria-labelledby="comments-title">
      <h2 id="comments-title">Comments</h2>
      <Editor path={path} />
      {comments.isPending && <Loading />}
      {comments.error && <ErrorMessage error={comments.error} onRetry={() => comments.refetch()} />}
      {comments.data?.pages[0]?.length === 0 && <p>No comments yet</p>}
      {comments.data?.pages.flat().map(note => (
        <article key={note.id}>
          <div className="facts">
            <strong>{note.user ? note.user.name || note.user.email : "Deleted user"}</strong>
            <Time at={note.dateCreated} />
          </div>
          <Editor path={path} note={note} />
        </article>
      ))}
      {comments.hasNextPage && <button disabled={comments.isFetching} onClick={() => comments.fetchNextPage()}>Older comments</button>}
    </section>
  );
}

function Editor({ path, note }: { path: string; note?: Note }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(!note);
  const [text, setText] = useState("");
  const change = useMutation({
    mutationFn: (method: "POST" | "PUT" | "DELETE") => api(note ? `${path}/${note.id}` : path, {
      method, body: method === "DELETE" ? undefined : { text },
    }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["comments", path] });
      void client.invalidateQueries({ queryKey: ["issues"] });
      setText("");
      setEditing(!note);
    },
  });
  const error = change.error && <ErrorMessage error={change.error} />;
  if (note && !editing) {
    return (
      <>
        <Suspense fallback={<Loading />}><CommentBody text={note.data.text} /></Suspense>
        {note.mine && (
          <div className="actions">
            <button disabled={change.isPending} onClick={() => { change.reset(); setText(note.data.text); setEditing(true); }}>Edit</button>
            <button disabled={change.isPending} onClick={() => { if (confirm("Delete this comment?")) change.mutate("DELETE"); }}>Delete</button>
          </div>
        )}
        {error}
      </>
    );
  }
  return (
    <form onSubmit={event => { event.preventDefault(); change.mutate(note ? "PUT" : "POST"); }}>
      <label>
        {note ? "Edit comment" : "New comment"} (Markdown)
        <textarea rows={3} autoFocus={!!note} disabled={change.isPending} value={text} onChange={event => setText(event.target.value)} />
      </label>
      <div className="actions">
        <button className="primary" disabled={!text.trim() || change.isPending}>{note ? "Save" : "Add comment"}</button>
        {note && <button type="button" disabled={change.isPending} onClick={() => { change.reset(); setEditing(false); }}>Cancel</button>}
      </div>
      {error}
    </form>
  );
}
