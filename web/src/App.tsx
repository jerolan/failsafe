import { StatusPages } from "./pages/StatusPages";
import { Uptime } from "./pages/Uptime";
import { Logs } from "./pages/Logs";
import { ConfirmEmail, Register } from "./pages/Registration";
import { PreferencesProvider } from "./preferences";
import { Profile, ResetPassword } from "./pages/Profile";
import { Usage } from "./pages/Usage";
import { FeedbackPage } from "./pages/Feedback";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router";
import { OrganizationSettings } from "./pages/OrganizationSettings";
import { api, organizationSlug, type Session } from "./api";
import { ErrorMessage, Loading } from "./components/feedback";
import { Shell } from "./components/Shell";
import { AlertRulePage } from "./pages/AlertRulePage";
import { Alerts } from "./pages/Alerts";
import { IssuePage } from "./pages/IssuePage";
import { History } from "./pages/History";
import { Issues } from "./pages/Issues";
import { Trace, TransactionDetail } from "./pages/TransactionDetail";
import { Performance } from "./pages/Performance";
import { OrganizationLogin } from "./pages/OrganizationLogin";
import { Login } from "./pages/Login";
import { Teams } from "./pages/Teams";
import { Accept } from "./pages/Invitations";
import { Members } from "./pages/Members";
import { NewProject } from "./pages/NewProject";
import { NotFound } from "./pages/NotFound";
import { ProjectPage } from "./pages/ProjectPage";
import { ProjectSettings } from "./pages/ProjectSettings";
import { Operator } from "./pages/Operator";
import { Projects } from "./pages/Projects";
import { Releases } from "./pages/Releases";
import { Setup } from "./pages/Setup";
import { Tokens } from "./pages/Tokens";

// Capture the fragment once, before mounting the router or sending a request.
const accepting = window.location.pathname === "/accept";
const invitation = accepting ? window.location.hash.slice(1) : "";
if (accepting) window.history.replaceState(null, "", "/accept");
const confirming = window.location.pathname === "/confirm-email";
const proof = confirming ? window.location.hash.slice(1) : "";
if (confirming) window.history.replaceState(null, "", "/confirm-email");
const reset = window.location.pathname === "/reset-password";
const resetToken = reset ? window.location.hash.slice(1) : "";
if (reset) window.history.replaceState(null, "", "/reset-password");

export function App() {
  if (confirming) return <ConfirmEmail token={proof} />;
  if (reset) return <ResetPassword token={resetToken} />;
  return <Account />;
}

function Account() {
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from;
  const path = location.pathname === "/login" || location.pathname === "/setup" ? from ?? "/" : location.pathname + location.search + location.hash;
  const session = useQuery({
    queryKey: ["session"],
    queryFn: ({ signal }) => api<Session>(`/session?from=${encodeURIComponent(path.split(/[?#]/)[0]!)}`, { signal }),
    staleTime: 60_000,
  });

  if (session.isPending) return <Loading />;
  if (session.isError) {
    return (
      <main className="narrow">
        <ErrorMessage error={session.error} onRetry={() => session.refetch()} />
        {organizationSlug && <a href="/">Open my organizations</a>}
      </main>
    );
  }
  if ((session.data.openID || session.data.social) && session.data.member && location.pathname === "/" && sessionStorage.getItem("oidcInvitation")) {
    const token = sessionStorage.getItem("oidcInvitation");
    sessionStorage.removeItem("oidcInvitation");
    window.location.replace(`/accept#${encodeURIComponent(token!)}`);
    return <Loading />;
  }
  if (accepting) return <Accept token={invitation} session={session.data} />;
  if (session.data.setup_required) {
    return (
      <Routes>
        <Route path="/setup" element={<Setup />} />
        <Route path="*" element={<Navigate to="/setup" replace />} />
      </Routes>
    );
  }
  if (!session.data.member) {
    const from = path;
    return (
      <Routes>
        <Route path="/login/:slug" element={<OrganizationLogin />} />
        <Route path="/login" element={<Login social={session.data.social} openID={session.data.openID} mail={session.data.mail} keyOrigin={session.data.keyOrigin} registration={session.data.registration} />} />
        {session.data.registration && <Route path="/register" element={<Register mail={session.data.mail} />} />}
        <Route path="*" element={<Navigate to="/login" replace state={{ from }} />} />
      </Routes>
    );
  }
  const member = session.data.member;
  if (!organizationSlug && /^\/operator(\/|[?#]|$)/.test(path)) {
    if (!member.operator) return <Navigate to="/" replace />;
    if (location.pathname === "/login") return <Navigate to={path} replace />;
    return <PreferencesProvider value={member.options}><Operator /></PreferencesProvider>;
  }
  if (!member.organization.slug) return <PreferencesProvider value={member.options}>
    {location.pathname === "/profile" ? <main className="alone"><a href="/">Back to organizations</a><Profile member={member} owned={session.data.owned} /></main> : <OrganizationSettings session={session.data} />}
  </PreferencesProvider>;
  if (organizationSlug !== member.organization.slug) {
    const slug = session.data.destination || member.organization.slug;
    return <Redirect address={`/organizations/${slug}${path === "/" ? "/issues" : path}`} />;
  }
  const canEditProjects = member.scopes.includes("project:write");
  return (
    <PreferencesProvider value={member.options}>
    <Routes>
      <Route path="/login" element={<Navigate to={(location.state as { from?: string } | null)?.from ?? "/"} replace />} />
        {session.data.registration && <Route path="/register" element={<Register mail={session.data.mail} />} />}
      <Route path="/setup" element={<Navigate to="/" replace />} />
      <Route element={<Shell member={member} organizations={session.data.organizations} />}>
        <Route index element={<Navigate to="/issues" replace />} />
        <Route path="/issues" element={<Issues />} />
        <Route path="/traces/:trace" element={<Trace />} />
        <Route path="/performance/:slug/:transaction" element={<TransactionDetail />} />
        <Route path="/logs" element={<Logs />} />
        <Route path="/performance" element={<Performance />} />
        <Route path="/issues/:issue" element={<IssuePage />} />
        <Route path="/issues/:issue/events" element={<History tags={false} />} />
        <Route path="/issues/:issue/tags" element={<History tags />} />
        <Route path="/issues/:issue/events/:event" element={<IssuePage />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/new" element={canEditProjects ? <NewProject /> : <Navigate replace to="/projects" />} />
        <Route path="/projects/:slug" element={<ProjectPage />} />
        <Route path="/projects/:slug/settings" element={<ProjectSettings canEdit={canEditProjects} />} />
        <Route path="/projects/:slug/settings/source-links" element={<ProjectSettings canEdit={canEditProjects} links />} />
        <Route path="/projects/:slug/settings/keys" element={<ProjectSettings canEdit={canEditProjects} keys />} />
        <Route path="/projects/:slug/settings/environments" element={<ProjectSettings canEdit={canEditProjects} environments />} />
        <Route path="/uptime" element={<Uptime canEdit={canEditProjects} />} />
        <Route path="/uptime/status-pages" element={<StatusPages canEdit={canEditProjects} />} />
        <Route path="/uptime/:monitor" element={<Uptime canEdit={canEditProjects} />} />
        <Route path="/alerts" element={<Alerts />} />
        <Route path="/alerts/:rule" element={<AlertRulePage />} />
        <Route path="/releases" element={<Releases />} />
        <Route path="/usage" element={<Usage canEdit={canEditProjects && (member.openMembership || member.scopes.includes("org:write"))} />} />
        <Route path="/feedback" element={<FeedbackPage />} />
        <Route path="/teams" element={<Teams />} />
        <Route path="/teams/:team" element={<Teams />} />
        <Route path="/members" element={<Members actor={member} />} />
        <Route path="/organization" element={<OrganizationSettings session={session.data} />} />
        <Route path="/profile" element={<Profile member={member} owned={session.data.owned} />} />
        <Route path="/tokens" element={<Tokens member={member} />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
    </PreferencesProvider>
  );
}

function Redirect({ address }: { address: string }) {
  useEffect(() => window.location.replace(address), [address]);
  return <Loading />;
}
