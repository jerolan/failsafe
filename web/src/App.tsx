import { Usage } from "./pages/Usage";
import { FeedbackPage } from "./pages/Feedback";
import { useQuery } from "@tanstack/react-query";
import { Navigate, Route, Routes, useLocation } from "react-router";
import { api, type Session } from "./api";
import { ErrorMessage, Loading } from "./components/feedback";
import { Shell } from "./components/Shell";
import { AlertRulePage } from "./pages/AlertRulePage";
import { Alerts } from "./pages/Alerts";
import { IssuePage } from "./pages/IssuePage";
import { History } from "./pages/History";
import { Issues } from "./pages/Issues";
import { Login } from "./pages/Login";
import { NewProject } from "./pages/NewProject";
import { NotFound } from "./pages/NotFound";
import { ProjectPage } from "./pages/ProjectPage";
import { ProjectSettings } from "./pages/ProjectSettings";
import { Projects } from "./pages/Projects";
import { Releases } from "./pages/Releases";
import { Setup } from "./pages/Setup";
import { Tokens } from "./pages/Tokens";

export function App() {
  const session = useQuery({ queryKey: ["session"], queryFn: ({ signal }) => api<Session>("/session", { signal }), staleTime: 60_000 });
  const location = useLocation();

  if (session.isPending) return <Loading />;
  if (session.isError) {
    return (
      <main className="narrow">
        <ErrorMessage error={session.error} onRetry={() => session.refetch()} />
      </main>
    );
  }
  if (session.data.setup_required) {
    return (
      <Routes>
        <Route path="/setup" element={<Setup />} />
        <Route path="*" element={<Navigate to="/setup" replace />} />
      </Routes>
    );
  }
  if (!session.data.member) {
    const from = location.pathname + location.search;
    return (
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="*" element={<Navigate to="/login" replace state={{ from }} />} />
      </Routes>
    );
  }
  const canEditProjects = ["admin", "owner"].includes(session.data.member.role);
  return (
    <Routes>
      <Route path="/login" element={<Navigate to={(location.state as { from?: string } | null)?.from ?? "/"} replace />} />
      <Route path="/setup" element={<Navigate to="/" replace />} />
      <Route element={<Shell member={session.data.member} />}>
        <Route index element={<Navigate to="/issues" replace />} />
        <Route path="/issues" element={<Issues />} />
        <Route path="/issues/:issue" element={<IssuePage />} />
        <Route path="/issues/:issue/events" element={<History tags={false} />} />
        <Route path="/issues/:issue/tags" element={<History tags />} />
        <Route path="/issues/:issue/events/:event" element={<IssuePage />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/new" element={<NewProject />} />
        <Route path="/projects/:slug" element={<ProjectPage />} />
        <Route path="/projects/:slug/settings" element={<ProjectSettings canEdit={canEditProjects} />} />
        <Route path="/projects/:slug/settings/source-links" element={<ProjectSettings canEdit={canEditProjects} links />} />
        <Route path="/projects/:slug/settings/keys" element={<ProjectSettings canEdit={canEditProjects} keys />} />
        <Route path="/projects/:slug/settings/environments" element={<ProjectSettings canEdit={canEditProjects} environments />} />
        <Route path="/alerts" element={<Alerts />} />
        <Route path="/alerts/:rule" element={<AlertRulePage />} />
        <Route path="/releases" element={<Releases />} />
        <Route path="/usage" element={<Usage canEdit={canEditProjects} />} />
        <Route path="/feedback" element={<FeedbackPage />} />
        <Route path="/tokens" element={<Tokens />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
