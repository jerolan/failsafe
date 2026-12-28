import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useOutletContext, useParams } from "react-router";
import { api, projectsQuery, type Member } from "../api";
import { ErrorMessage, Loading } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { useTitle } from "../title";

interface Team {
  slug: string;
  isMember: boolean;
  memberCount: number;
  projects: { slug: string; name: string }[];
}
interface Person { pending: boolean; id: string; email: string; teams: string[]; isMe: boolean }

export const teamsQuery = {
  queryKey: ["teams"], queryFn: ({ signal }: { signal: AbortSignal }) => api<Team[]>("/teams", { signal }),
};

function globalAccess(actor: Member) {
  return actor.openMembership || actor.scopes.includes("org:write");
}

function Action({ path, remove, label, confirm }: { path: string; remove: boolean; label: string; confirm?: string }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const change = useMutation({
    mutationFn: () => api(path, { method: remove ? "DELETE" : "POST" }),
    onSuccess: async () => {
      if (path.startsWith("/teams/")) navigate("/teams", { replace: true });
      await client.invalidateQueries();
    },
  });
  return <>
    <button disabled={change.isPending} onClick={() => { if (!confirm || window.confirm(confirm)) change.mutate(); }}>{label}</button>
    {change.error && <ErrorMessage error={change.error} />}
  </>;
}

function TeamForm({ slug }: { slug?: string }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const form = useForm(async body => {
    const team = await api<Team>(slug ? `/teams/${slug}` : "/teams", { method: slug ? "PUT" : "POST", body });
    await client.invalidateQueries();
    navigate(`/teams/${team.slug}`, { replace: !!slug });
  });
  return <form onSubmit={form.onSubmit}>
    <Field label="Team slug" name="slug" required maxLength={50} defaultValue={slug} error={form.errorFor("slug")} />
    {form.formError && <ErrorMessage error={form.formError} />}
    <button className="primary" disabled={form.busy}>{slug ? "Rename team" : "Create team"}</button>
  </form>;
}

export function Teams() {
  const { team: slug } = useParams();
  const actor = useOutletContext<Member>();
  const teams = useQuery(teamsQuery);
  const edit = actor.scopes.includes("team:write");
  useTitle(slug ? `#${slug} · Teams` : "Teams");
  if (teams.isPending) return <Loading />;
  if (teams.isError) return <ErrorMessage error={teams.error} />;
  if (slug) {
    const team = teams.data.find(t => t.slug === slug);
    if (!team) return <p>Team not found. <Link to="/teams">All teams</Link></p>;
    return <TeamPage key={slug} team={team} edit={edit && (globalAccess(actor) || team.isMember)} />;
  }
  return <div className="sections">
    <h1>Teams</h1>
    <p>{actor.openMembership ? "Anyone in this organization can join a team and see all projects." : "Membership is closed. Ask a manager to add you to a team."}</p>
    <ul className="cards">{teams.data.map(t => <li key={t.slug}>
      <h2><Link to={`/teams/${t.slug}`}>#{t.slug}</Link></h2>
      <p>Members: {t.memberCount} · Visible projects: {t.projects.length}</p>
      {(globalAccess(actor) || t.isMember) && <Action path={`/members/me/teams/${t.slug}`} remove={t.isMember} label={`${t.isMember ? "Leave" : "Join"} #${t.slug}`} />}
    </li>)}</ul>
    {edit && <section className="narrow"><h2>New team</h2><TeamForm /></section>}
  </div>;
}

function TeamPage({ team, edit }: { team: Team; edit: boolean }) {
  const actor = useOutletContext<Member>();
  const people = useQuery({ queryKey: ["members"], queryFn: ({ signal }) => api<Person[]>("/members", { signal }) });
  const projects = useQuery(projectsQuery);
  const slug = team.slug;
  if (people.isError || projects.isError) return <ErrorMessage error={people.error ?? projects.error!} />;
  if (!people.data || !projects.data) return <Loading />;
  return <div className="sections">
    <header><Link to="/teams">Teams</Link><h1>#{slug}</h1></header>
    <section><h2>Members</h2><ul className="cards members">{people.data.filter(person => !person.pending).map(person => {
      const joined = person.teams.includes(slug);
      if (!joined && !edit) return null;
      return <li key={person.id}><strong>{person.email}</strong>{edit && (!joined || team.isMember || actor.scopes.includes("org:write")) && <Action path={`/members/${person.id}/teams/${slug}`} remove={joined} label={`${joined ? "Remove" : "Add"} ${person.email}`} />}</li>;
    })}</ul></section>
    <section><h2>Projects</h2>
      {!team.projects.length && <p>No projects visible to you.</p>}
      <ul className="cards members">{projects.data.map(p => {
        const linked = team.projects.some(item => item.slug === p.slug);
        if (!linked && !edit) return null;
        return <li key={p.slug}><Link to={`/projects/${p.slug}`}>{p.name}</Link>{edit && <Action path={`/projects/${p.slug}/teams/${slug}`} remove={linked} label={`${linked ? "Remove" : "Add"} ${p.name}`} />}</li>;
      })}</ul>
    </section>
    {edit && <section className="narrow"><h2>Settings</h2><TeamForm slug={slug} />
      <Action path={`/teams/${slug}`} remove label="Delete team" confirm={`Delete #${slug}? Projects will remain, but members may lose access.`} />
    </section>}
  </div>;
}

export function ProjectTeams({ project }: { project: string }) {
  const teams = useQuery(teamsQuery);
  const actor = useOutletContext<Member>();
  if (teams.isError) return <ErrorMessage error={teams.error} />;
  if (teams.isPending) return <Loading />;
  return <section><h2>Teams</h2><ul className="cards members">{teams.data.map(t => {
    const linked = t.projects.some(p => p.slug === project);
    const edit = actor.scopes.includes("project:write") && (!linked || globalAccess(actor) || t.isMember);
    if (!linked && !edit) return null;
    return <li key={t.slug}><Link to={`/teams/${t.slug}`}>#{t.slug}</Link>
      {edit && <Action path={`/projects/${project}/teams/${t.slug}`} remove={linked} label={`${linked ? "Remove" : "Add"} #${t.slug}`} />}
    </li>;
  })}</ul></section>;
}
