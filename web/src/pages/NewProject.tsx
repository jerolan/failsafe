import { teamsQuery } from "./Teams";
import { Link, useOutletContext } from "react-router";
import type { Member } from "../api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { api, type Project } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { platforms } from "../platforms";
import { useTitle } from "../title";

export function NewProject() {
  useTitle("Create project");
  const actor = useOutletContext<Member>();
  const teams = useQuery(teamsQuery);
  const client = useQueryClient();
  const navigate = useNavigate();
  const form = useForm(async (values) => {
    const project = await api<Project>("/projects", { method: "POST", body: values });
    await client.invalidateQueries({ queryKey: ["projects"] });
    navigate(`/projects/${project.slug}`);
  });
  const available = teams.data?.filter(t => actor.openMembership || actor.scopes.includes("org:write") || t.isMember);
  if (available?.length === 0) return <><h1>Create project</h1><p><Link to="/teams">Create or join a team</Link> before creating a project.</p></>;
  return (
    <>
      <div className="page-header">
        <h1>Create project</h1>
      </div>
      <form className="page-form" onSubmit={form.onSubmit}>
        <fieldset className="choices">
          <legend>Platform</legend>
          {platforms.map(({ id, name }, i) => (
            <label key={id}>
              <input type="radio" name="platform" value={id} defaultChecked={i === 0} />
              {name}
            </label>
          ))}
        </fieldset>
        <Field label="Project name" name="name" error={form.errorFor("name")} maxLength={100} required placeholder="web-shop" autoComplete="off" />
        <label>Team <select name="team" required>{available?.map(t => <option key={t.slug} value={t.slug}>#{t.slug}</option>)}</select></label>
        {teams.isError && <ErrorMessage error={teams.error} />}
        {form.errorFor("team") && <p role="alert">{form.errorFor("team")}</p>}
        {form.formError && <ErrorMessage error={form.formError} />}
        <div>
          <button className="primary" disabled={form.busy}>
            Create project
          </button>
        </div>
      </form>
    </>
  );
}
