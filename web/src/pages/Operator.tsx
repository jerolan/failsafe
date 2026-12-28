import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, NavLink, Route, Routes, useParams, useSearchParams } from "react-router";
import { api } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";
import { useTitle } from "../title";
import { MemberCard, type Membership } from "./Members";

export function Operator() {
  return <main className="operator">
    <nav aria-label="Operator">
      <a href="/">Back to Failsafe</a>
      <NavLink end to="/operator">System</NavLink>
      <NavLink to="/operator/users">Users</NavLink>
      <NavLink to="/operator/organizations">Organizations</NavLink>
    </nav>
    <Routes>
      <Route path="/operator/users" element={<Directory kind="users" />} />
      <Route path="/operator/organizations" element={<Directory kind="organizations" />} />
      <Route path="/operator/organizations/:id" element={<OperatorMembers />} />
      <Route path="*" element={<System />} />
    </Routes>
  </main>;
}

function System() {
  useTitle("System information");
  const labels = { version: "Version", timezone: "Server time zone", registration: "User registration", openID: "OpenID Connect", socialRegistration: "OpenID registration", organizationCreation: "Organization creation", mail: "Mail configured", archive: "Archive", mfa: "MFA key configured" };
  const system = useQuery({ queryKey: ["system"], queryFn: ({ signal }) => api<Record<string, boolean | string>>("/operator/system", { signal }) });
  if (system.isPending) return <Loading />;
  if (system.isError) return <ErrorMessage error={system.error} onRetry={() => system.refetch()} />;
  return <>
    <h1>System information</h1>
    <dl>{Object.entries(labels).map(([key, label]) => {
      const value = system.data[key] ?? false;
      return <div key={key}><dt>{label}</dt><dd>{typeof value === "boolean" ? value ? "Yes" : "No" : value}</dd></div>;
    })}</dl>
  </>;
}

type Account = { id: string; name: string; email: string; operator: boolean; suspended: boolean };
type Organization = { id: string; name: string; slug: string };

function Directory({ kind }: { kind: "users" | "organizations" }) {
  const title = kind === "users" ? "Users" : "Organizations";
  useTitle(title);
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const pages = params.getAll("after");
  const query = new URLSearchParams({ q, after: pages.at(-1) ?? "0" });
  const list = useQuery({ queryKey: ["operator", kind, query.toString()], queryFn: ({ signal }) =>
    api<{ items: (Account | Organization)[]; next: string | null }>(`/operator/${kind}?${query}`, { signal }) });
  const page = (cursors: string[]) => {
    setParams({ q, after: cursors });
    document.getElementById("directory")?.focus();
  };
  return <>
    <h1 id="directory" tabIndex={-1}>{title}</h1>
    <form key={kind + q} onSubmit={event => {
      event.preventDefault();
      setParams({ q: String(new FormData(event.currentTarget).get("q")) });
    }}>
      <label>Search {kind}<input type="search" name="q" defaultValue={q} /></label>
      <button>Search</button>
    </form>
    {list.isPending ? <Loading /> : list.isError ? <ErrorMessage error={list.error} onRetry={() => list.refetch()} /> : <>
      <p role="status">{list.data.items.length ? `Page ${pages.length + 1} · ${list.data.items.length} ${list.data.items.length === 1 ? kind.slice(0, -1) : kind}` : "No results"}</p>
      <ul className="cards members">{list.data.items.map(item => "email" in item ? <User key={item.id} user={item} /> :
        <li key={item.id}><Link to={`/operator/organizations/${item.id}`}>{item.name} ({item.slug})</Link></li>)}</ul>
      {pages.length > 0 && <button onClick={() => page(pages.slice(0, -1))}>Previous</button>}
      {list.data.next && <button onClick={() => page([...pages, list.data.next!])}>Next</button>}
    </>}
  </>;
}

function User({ user }: { user: Account }) {
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: (action: string) => api(`/operator/users/${user.id}`, { method: "PUT", body: { action } }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["session"] });
      await client.invalidateQueries({ queryKey: ["operator", "users"] });
    },
  });
  return <li>
    <strong>{user.email}</strong> {user.name}
    <span>{user.operator ? "Operator" : "User"} · {user.suspended ? "Suspended" : "Active"}</span>
    <button disabled={change.isPending} onClick={() => {
      if (user.suspended || window.confirm(`Suspend ${user.email}? This ends their sessions and blocks API tokens. Memberships stay in place.`))
        change.mutate(user.suspended ? "restore" : "suspend");
    }}>{user.suspended ? "Restore" : "Suspend"}</button>
    <button disabled={change.isPending} onClick={() => {
      if (window.confirm(`${user.operator ? "Remove operator access from" : "Give operator access to"} ${user.email}?`))
        change.mutate(user.operator ? "demote" : "promote");
    }}>{user.operator ? "Remove operator access" : "Make operator"}</button>
    {change.isError && <ErrorMessage error={change.error} />}
    {change.isSuccess && <span role="status">Account updated</span>}
  </li>;
}

function OperatorMembers() {
  const { id } = useParams();
  const path = `/operator/organizations/${id}/members`;
  useTitle("Organization members");
  const members = useQuery({ queryKey: ["members", path], queryFn: ({ signal }) => api<{ organization: { name: string; slug: string }; members: Membership[]; scopes: string[]; assignable: string[] }>(path, { signal }) });
  if (members.isPending) return <Loading />;
  if (members.isError) return <ErrorMessage error={members.error} onRetry={() => members.refetch()} />;
  const actor = members.data;
  return <>
    <h1>{actor.organization.name} members</h1>
    <p>Organization: {actor.organization.slug}</p>
    {!actor.members.length && <p>No members</p>}
    <ul className="cards members">{actor.members.map(person => <MemberCard key={person.id} person={person} actor={actor} path={path} />)}</ul>
  </>;
}
