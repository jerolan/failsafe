import { useMutation, useQueryClient } from "@tanstack/react-query";
import { NavLink, Outlet } from "react-router";
import { api, type Member } from "../api";
import { Logo } from "./Logo";

export function Shell({ member, organizations }: { member: Member; organizations: Member["organization"][] }) {
  const client = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api("/logout", { method: "POST" }),
    onSuccess: () => {
      client.clear();
      window.location.assign("/login");
    },
  });
  return (
    <div className="shell">
      <a className="skip" href="#content">
        Skip to content
      </a>
      <header className="sidebar">
        <div className="brand">
          <Logo />
          {organizations.length > 1 ? (
            <select aria-label="Switch organization" value={member.organization.slug}
              onChange={(event) => window.location.assign(`/organizations/${event.target.value}/issues`)}>
              {organizations.map(({ slug, name }) => <option key={slug} value={slug}>{name} ({slug})</option>)}
            </select>
          ) : <span>{member.organization.name}</span>}
        </div>
        <nav aria-label="Main">
          <NavLink to="/issues">Issues</NavLink>
          <NavLink to="/performance">Performance</NavLink>
          <NavLink to="/logs">Logs</NavLink>
          <NavLink to="/feedback">Feedback</NavLink>
          <NavLink to="/projects">Projects</NavLink>
          <NavLink to="/uptime">Uptime</NavLink>
          <NavLink to="/alerts">Alerts</NavLink>
          <NavLink to="/releases">Releases</NavLink>
          <NavLink to="/usage">Usage</NavLink>
          <NavLink to="/organization">Organization</NavLink>
          <NavLink to="/teams">Teams</NavLink>
          <NavLink to="/members">Members</NavLink>
          {member.operator && <a href="/operator">Operator</a>}
          <NavLink to="/profile">Profile</NavLink>
          <NavLink to="/tokens">API tokens</NavLink>
        </nav>
        <div className="account">
          {member.scoped && <small>Organization login · {member.provider}</small>}
          <span title={member.email}>{member.account ? member.email : member.name || member.email}</span>
          <button className="link" onClick={() => logout.mutate()} disabled={logout.isPending}>
            Log out
          </button>
          {logout.isError && <small role="alert">{logout.error.message}</small>}
        </div>
      </header>
      <main id="content">
        <Outlet context={member} />
      </main>
    </div>
  );
}
