import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, ApiError, type Member } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";
import { useTitle } from "../title";

import { Invitations, type Pending } from "./Invitations";

export interface Membership {
  pending: boolean;
  id: string;
  email: string;
  isMe: boolean;
  user: { isActive: boolean };
  role: string;
  roleName: string;
}

export function Members({ actor }: { actor: Member }) {
  useTitle("Members");
  const members = useQuery({ queryKey: ["members"], queryFn: ({ signal }) => api<(Membership & Pending)[]>("/members", { signal }) });
  if (members.isPending) return <Loading />;
  if (members.isError) return <ErrorMessage error={members.error} onRetry={() => members.refetch()} />;
  return (
    <>
      <h1>Members</h1>
      <p>People with access to {actor.organization.name}</p>
      {actor.assignable.length > 0 && <Invitations actor={actor} pending={members.data.filter(p => p.pending)} />}
      <ul className="cards members">
        {members.data.filter(p => !p.pending).map(person => <MemberCard key={person.id} person={person} actor={actor} />)}
      </ul>
    </>
  );
}

export function MemberCard({ person, actor, path = "/members" }: {
  person: Membership; actor: Pick<Member, "assignable" | "scopes" | "scoped"> & { organization: { name: string } }; path?: string;
}) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<string>();
  const role = draft ?? person.role;
  const editable = !person.isMe && actor.assignable.includes(person.role);
  const change = useMutation({
    mutationFn: (method: "PUT" | "DELETE") => api(`${path}/${person.id}`, {
      method, body: method === "PUT" ? { orgRole: role } : undefined,
    }),
    onError: error => {
      if (error instanceof ApiError && [403, 404].includes(error.status)) {
        client.invalidateQueries({ queryKey: ["session"] });
        client.invalidateQueries({ queryKey: ["members"] });
      }
    },
    onSuccess: async () => {
      if (person.isMe) return window.location.assign("/");
      await client.invalidateQueries({ queryKey: ["members"] });
      setDraft(undefined);
    },
  });
  const remove = () => {
    const message = person.isMe ? `Leave ${actor.organization.name}? You will lose access to its projects.` : `Remove ${person.email} from ${actor.organization.name}?`;
    if (window.confirm(message)) change.mutate("DELETE");
  };
  return (
    <li>
      <strong>{person.email}</strong>
      <span>{person.roleName}{!person.user.isActive && " · Suspended"}{person.isMe && " (you)"}</span>
      {editable && actor.scopes.includes("member:write") && (
        <>
          <select aria-label={`Role for ${person.email}`} value={role} disabled={change.isPending} onChange={event => {
            change.reset();
            setDraft(event.target.value);
          }}>
            {actor.assignable.map(option => <option key={option} value={option}>{option}</option>)}
          </select>
          <button disabled={role === person.role || change.isPending} onClick={() => change.mutate("PUT")}>Save role</button>
        </>
      )}
      {!actor.scoped && (person.isMe || (editable && actor.scopes.includes("member:admin"))) && (
        <button disabled={change.isPending} onClick={remove}>{person.isMe ? "Leave organization" : "Remove member"}</button>
      )}
      {change.isError && <ErrorMessage error={change.error} />}
      {change.isSuccess && <span role="status">Role saved</span>}
    </li>
  );
}
