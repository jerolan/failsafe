import { OrganizationProviders } from "./OrganizationLogin";
import { EmailStatus } from "./Registration";
import { api, type Session } from "../api";
import { ErrorMessage } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { useTitle } from "../title";

export function OrganizationSettings({ session }: { session: Session }) {
  useTitle("Organization");
  const member = session.member!;
  const org = member.organization;
  const pending = session.owned.filter(o => o.pending).map(o => <Deletion key={o.slug} organization={o} />);
  if (!org.slug) return (
    <main className="narrow">
      <h1>No organization yet</h1>
      {member.operator && <a href="/operator">Operator</a>}
      <a href="/profile">Profile</a>
      <p>Ask an organization owner to invite {member.email}. Open the invitation link while logged in to join.</p>
      <EmailStatus member={member} />
      {pending}
      {session.canCreate && <OrganizationForm />}
      <button className="link" onClick={async () => {
        await api("/logout", { method: "POST" });
        window.location.assign("/login");
      }}>Log out</button>
    </main>
  );
  return (
    <div className="narrow">
      <h1>Organization</h1>
      {pending}
      <p>{org.name} · {member.role}</p>
      {member.scopes.includes("org:write") && <OrganizationForm legacy={member.legacyDebugIDs} open={member.openMembership} organization={org} />}
      <OrganizationProviders member={member} />
      {session.canCreate && <OrganizationForm />}
    {member.role === "owner" && <Deletion organization={org} />}
    </div>
  );
}

function OrganizationForm({ organization, open, legacy }: { legacy?: boolean; open?: boolean; organization?: { name: string; slug: string } }) {
  const form = useForm(async (body) => {
    if (!organization && !body.slug) delete body.slug;
    const result = await api<{ slug: string }>(organization ? "/organization" : "/organizations", {
      method: organization ? "PUT" : "POST", body: organization ? { ...body, openMembership: body.openMembership === "on" } : body,
    });
    window.location.assign(`/organizations/${result.slug}/${organization ? "organization" : "issues"}`);
  });
  return (
    <form onSubmit={form.onSubmit}>
      <h2>{organization ? "Settings" : "New organization"}</h2>
      <Field label={organization ? "Organization name" : "New organization name"} name="name" required maxLength={100}
        defaultValue={organization?.name} error={form.errorFor("name")} />
      <Field label={organization ? "Slug" : "New slug (optional)"} name="slug" required={!!organization} maxLength={48}
        defaultValue={organization?.slug} error={form.errorFor("slug")} />
      {organization && <label><input type="checkbox" name="openMembership" defaultChecked={open} /> Open membership: everyone can join teams and see all projects</label>}
      {legacy && <p>Re-upload older debug ID source maps for each project. They stop working when membership is closed.</p>}
      {form.formError && <ErrorMessage error={form.formError} />}
      <button className="primary" disabled={form.busy}>{organization ? "Save changes" : "Create organization"}</button>
    </form>
  );
}

function Deletion({ organization }: { organization: { name: string; slug: string; pending?: string | null } }) {
  const { name, slug, pending } = organization;
  const form = useForm(async values => {
    await api("/organization", { organization: slug, method: "DELETE", body: { name: pending ? name : values.name, cancelDeletion: !!pending } });
    window.location.assign(pending ? `/organizations/${slug}/organization` : "/organization");
  });
  return <form className="deletion" onSubmit={form.onSubmit}>
    <h2>{pending ? `${name} is scheduled for deletion` : "Delete organization"}</h2>
    {pending ? <p>Access and alerts are paused. Cancel before {new Date(pending).toLocaleString()} to keep this organization. Events sent while paused are lost.</p> : <>
      <p>Everyone loses access immediately. Events and alerts stop. Owners have 24 hours to cancel before Failsafe removes all projects and data.</p>
      <Field name="name" label={`Type ${name} to confirm`} required autoComplete="off" error={form.errorFor("name")} />
    </>}
    {form.formError && <ErrorMessage error={form.formError} />}
    <button className={pending ? "primary" : "danger"} disabled={form.busy}>{pending ? "Cancel deletion" : "Delete organization"}</button>
  </form>;
}
