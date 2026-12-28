import { Link, useOutletContext } from "react-router";
import type { Member } from "../api";

export function CreateProjectLink() {
  const member = useOutletContext<Member>();
  if (!member.scopes.includes("project:write")) return <p>Ask a project administrator to create a project.</p>;
  return <Link className="button primary" to="/projects/new">Create project</Link>;
}
