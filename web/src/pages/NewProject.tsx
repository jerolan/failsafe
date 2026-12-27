import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { api, type Project } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { platforms } from "../platforms";
import { useTitle } from "../title";

export function NewProject() {
  useTitle("Create project");
  const client = useQueryClient();
  const navigate = useNavigate();
  const form = useForm(async (values) => {
    const project = await api<Project>("/projects", { method: "POST", body: values });
    await client.invalidateQueries({ queryKey: ["projects"] });
    navigate(`/projects/${project.slug}`);
  });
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
