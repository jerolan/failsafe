import { CreateProjectLink } from "../components/CreateProjectLink";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { type Alert, type AlertRule, api, projectsQuery, type Recipient, type Session } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { Time } from "../components/Time";
import { useTitle } from "../title";

const list = (text: string) => text.split(",").map((one) => one.trim()).filter(Boolean);

export function AlertRulePage() {
  const id = useParams().rule!;
  const isNew = id === "new";
  const rule = useQuery({
    queryKey: ["alert-rules", id],
    queryFn: ({ signal }) => api<AlertRule>(`/alert-rules/${encodeURIComponent(id)}`, { signal }),
    enabled: !isNew,
    // The form keeps what the member types.
    refetchOnWindowFocus: false,
  });
  useTitle(isNew ? "Create alert rule" : (rule.data?.name ?? "Alert rule"));

  if (isNew) {
    return (
      <>
        <div className="page-header">
          <h1>Create alert rule</h1>
        </div>
        <LoadRuleForm />
      </>
    );
  }
  if (rule.isError) return <ErrorMessage error={rule.error} onRetry={() => rule.refetch()} />;
  if (!rule.data) return <Loading />;
  return (
    <>
      <div className="page-header">
        <h1>{rule.data.name}</h1>
        <DeleteRule rule={rule.data} />
      </div>
      <div className="sections">
        <RecentAlerts id={rule.data.id} />
        <section>
          <h2>Rule</h2>
          <LoadRuleForm key={rule.data.id} rule={rule.data} />
        </section>
      </div>
    </>
  );
}

function DeleteRule({ rule }: { rule: AlertRule }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const remove = useMutation({
    mutationFn: () => api(`/alert-rules/${rule.id}`, { method: "DELETE" }),
    onSuccess: async () => {
      navigate("/alerts", { replace: true });
      await client.invalidateQueries({ queryKey: ["alert-rules"], exact: true });
    },
  });
  return (
    <>
      <button className="danger" disabled={remove.isPending} onClick={() => window.confirm(`Delete the rule “${rule.name}” and its history?`) && remove.mutate()}>
        Delete rule
      </button>
      {remove.isError && <ErrorMessage error={remove.error} />}
    </>
  );
}

const formats = {
  webhook: "Generic webhook",
  slack: "Slack",
  discord: "Discord",
  googlechat: "Google Chat",
  teams: "Microsoft Teams (Workflows)",
  ntfy: "ntfy",
  zulip: "Zulip",
  feishu: "Feishu (Lark)",
};

interface Row {
  zulip?: Recipient["zulip"];
  key: number;
  kind: Recipient["kind"];
  address: string;
  tags: string;
}

interface Settings {
  /** The operator configured an SMTP server. */
  email: boolean;
}

function LoadRuleForm({ rule }: { rule?: AlertRule }) {
  const settings = useQuery({ queryKey: ["alert-settings"], queryFn: ({ signal }) => api<Settings>("/alert-settings", { signal }) });
  if (settings.isError) return <ErrorMessage error={settings.error} onRetry={() => settings.refetch()} />;
  if (!settings.data) return <Loading />;
  return <RuleForm rule={rule} canEmail={settings.data.email} />;
}

function RuleForm({ rule, canEmail }: { rule?: AlertRule; canEmail: boolean }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const wanted = useSearchParams()[0].get("project");
  const projects = useQuery(projectsQuery);
  const ownEmail = client.getQueryData<Session>(["session"])?.member?.email ?? "";
  const [rows, setRows] = useState<Row[]>(() => {
    const first: Recipient = canEmail ? { kind: "email", address: ownEmail, tags: [] } : { kind: "webhook", address: "", tags: [] };
    return (rule?.recipients ?? [first]).map(({ kind, address, tags, zulip }, key) => ({ key, kind, address, zulip, tags: tags.join(", ") }));
  });
  const add = (kind: Row["kind"]) => setRows([...rows, { key: Math.max(...rows.map(({ key }) => key)) + 1, kind, address: "", tags: "" }]);
  const [chosen, setChosen] = useState<string>();
  const [saved, setSaved] = useState(false);
  const slug = rule?.project.slug ?? chosen ?? projects.data?.find((project) => project.slug === wanted)?.slug ?? projects.data?.[0]?.slug;
  const recipient = ({ kind, address, tags, zulip }: Row): Recipient => ({ kind, address, zulip, tags: list(tags) });
  const change = (key: number, part: Partial<Row>) => setRows(rows.map((row) => (row.key === key ? { ...row, ...part } : row)));

  const form = useForm(async ({ name, quantity, minutes, environments, uptime }) => {
    setSaved(false);
    const body = {
      project: slug,
      name,
      uptime: uptime === "on",
      quantity: Number(quantity),
      minutes: Number(minutes),
      environments: list(environments!),
      recipients: rows.map(recipient),
    };
    if (rule) {
      await api(`/alert-rules/${rule.id}`, { method: "PUT", body });
      await client.invalidateQueries({ queryKey: ["alert-rules"] });
      setSaved(true);
    } else {
      const { id } = await api<{ id: number }>("/alert-rules", { method: "POST", body });
      await client.invalidateQueries({ queryKey: ["alert-rules"] });
      navigate(`/alerts/${id}`, { replace: true });
    }
  });

  if (projects.isError) return <ErrorMessage error={projects.error} onRetry={() => projects.refetch()} />;
  if (!projects.data) return <Loading />;
  if (projects.data.length === 0) {
    return (
      <Empty title="Create a project first">
        <p>An alert rule belongs to a project.</p>
        <CreateProjectLink />
      </Empty>
    );
  }
  return (
    <form className="page-form" onSubmit={form.onSubmit}>
      {!rule && (
        <div className="field">
          <label htmlFor="rule-project">Project</label>
          <select id="rule-project" value={slug} onChange={({ target }) => setChosen(target.value)}>
            {projects.data.map((project) => (
              <option key={project.slug} value={project.slug}>
                {projects.data.filter(({ name }) => name === project.name).length > 1 ? `${project.name} (${project.slug})` : project.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <Field label="Name" name="name" defaultValue={rule?.name} error={form.errorFor("name")} maxLength={255} required placeholder="New issues" autoComplete="off" />
      <fieldset className="condition">
        <legend>Send an alert when an issue has</legend>
        <Field label="Events, at least" name="quantity" type="number" min={1} max={32767} defaultValue={rule?.quantity ?? 1} error={form.errorFor("quantity")} required />
        <Field label="In this number of minutes" name="minutes" type="number" min={1} max={32767} defaultValue={rule?.minutes ?? 1} error={form.errorFor("minutes")} required />
        <small>Each issue sends one alert for this rule. 1 event in 1 minute sends an alert for each new issue.</small>
      </fieldset>
      <label><input type="checkbox" name="uptime" defaultChecked={rule?.uptime} /> Also notify when linked monitors go down or recover</label>
      <Field
        label="Environments"
        name="environments"
        defaultValue={rule?.environments.join(", ")}
        error={form.errorFor("environments")}
        placeholder="production, staging"
        hint="Count only events of these environments. Leave it empty for all of them."
        autoComplete="off"
      />
      {rows.map((row, index) => (
        <RecipientFields
          key={row.key}
          number={rows.filter(({ kind }) => kind === row.kind).length > 1 ? ` ${rows.slice(0, index + 1).filter(({ kind }) => kind === row.kind).length}` : ""}
          row={row}
          onChange={(part) => change(row.key, part)}
          onRemove={rows.length > 1 ? () => setRows(rows.filter(({ key }) => key !== row.key)) : undefined}
          test={() => api("/alert-tests", { method: "POST", body: { project: slug, ...recipient(row) } })}
        />
      ))}
      <div className="field">
        <div className="actions">
          <button type="button" disabled={!canEmail} aria-describedby={canEmail ? undefined : "no-email"} onClick={() => add("email")}>
            Add email
          </button>
          <button type="button" disabled={rows.some(row => row.kind === "members")} onClick={() => add("members")}>Add team members</button>
          <button type="button" onClick={() => add("webhook")}>
            Add webhook
          </button>
        </div>
        {!canEmail && (
          <small id="no-email">
            Email is not configured on this server. To send alerts by email, the operator must set <code>SMTP_HOST</code> and <code>SMTP_FROM</code>.
          </small>
        )}
      </div>
      {form.errorFor("recipients") && <ErrorMessage error={new Error(form.errorFor("recipients"))} />}
      {form.errorFor("project") && <ErrorMessage error={new Error(form.errorFor("project"))} />}
      {form.formError && <ErrorMessage error={form.formError} />}
      <div className="actions">
        <button className="primary" disabled={form.busy}>
          {rule ? "Save changes" : "Create rule"}
        </button>
        <span role="status">{saved && !form.busy && "Saved"}</span>
      </div>
    </form>
  );
}

function RecipientFields({ number, row, onChange, onRemove, test }: { number: string; row: Row; onChange: (part: Partial<Row>) => void; onRemove?: () => void; test: () => Promise<void> }) {
  const send = useMutation({ mutationFn: test });
  const members = row.kind === "members";
  const email = row.kind === "email";
  const bot = row.zulip ?? { email: "", key: "", channel: "" };
  const editBot = (part: Partial<typeof bot>) => {
    onChange({ zulip: { ...bot, ...part } });
    send.reset();
  };
  return (
    <fieldset className="recipient">
      <legend>
        {members ? "Project team members" : email ? "Email" : "Webhook"}
        {number}
      </legend>
      {!members && !email && (
        <div className="field">
          <label htmlFor={`format-${row.key}`}>Format</label>
          <select id={`format-${row.key}`} value={row.kind} onChange={({ target }) => {
            onChange({ kind: target.value as Row["kind"], zulip: undefined });
            send.reset();
          }}>
            {Object.entries(formats).map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}
          </select>
        </div>
      )}
      {members ? <p>Each subscribed member of a project team gets a separate email. A fixed address takes priority.</p> : <Field
        label={email ? "Email address" : row.kind === "zulip" ? "Zulip server URL" : row.kind === "ntfy" ? "Topic URL" : "URL"}
        type={email ? "email" : "url"}
        value={row.address}
        onChange={({ target }) => {
          onChange({ address: target.value });
          send.reset();
        }}
        maxLength={2000}
        required
        placeholder={email ? "name@example.com" : "https://example.com/webhook"}
        hint={email ? "Failsafe sends one email to this address for each alert." : row.kind === "webhook" ? "Failsafe sends a POST request with text and attachments." : "Members who can edit this rule can see the address and credentials."}
        autoComplete="off"
      />}
      {row.kind === "zulip" && <>
        <Field label="Bot email" type="email" value={bot.email} onChange={({ target }) => editBot({ email: target.value })} required autoComplete="off" />
        <Field label="Bot API key" type="password" value={bot.key} onChange={({ target }) => editBot({ key: target.value })} required autoComplete="off" />
        <Field label="Channel" value={bot.channel} onChange={({ target }) => editBot({ channel: target.value })} required hint="Messages go to the Failsafe alerts topic." />
      </>}
      <Field label="Tags" value={row.tags} onChange={({ target }) => onChange({ tags: target.value })} placeholder="customer, region" hint="The alert shows these tags of the issue too." autoComplete="off" />
      <div className="actions">
        {!members && <button type="button" disabled={!row.address || send.isPending} onClick={() => send.mutate()}>
          Send test
        </button>}
        {onRemove && (
          <button type="button" className="danger" onClick={onRemove}>
            Remove
          </button>
        )}
        {send.isSuccess && <span role="status">{email ? "The email server accepted the test" : "The receiver accepted the test"}</span>}
      </div>
      {send.isError && <ErrorMessage error={send.error} />}
    </fieldset>
  );
}

function RecentAlerts({ id }: { id: number }) {
  const alerts = useQuery({ queryKey: ["alert-rules", String(id), "alerts"], queryFn: ({ signal }) => api<Alert[]>(`/alert-rules/${id}/alerts`, { signal }), refetchInterval: 5000 });
  return (
    <section>
      <h2>Recent alerts</h2>
      {!alerts.data ? (
        alerts.isError ? (
          <ErrorMessage error={alerts.error} onRetry={() => alerts.refetch()} />
        ) : (
          <Loading />
        )
      ) : alerts.data.length === 0 ? (
        <p>No issue has met this rule yet.</p>
      ) : (
        <table className="list" aria-label="Recent alerts">
          <thead>
            <tr>
              <th scope="col">Issues</th>
              <th scope="col">Delivery</th>
              <th scope="col">Time</th>
            </tr>
          </thead>
          <tbody>
            {alerts.data.map((alert) => (
              <tr key={alert.id}>
                <td>
                  {alert.issues.map((issue) => (
                    <div key={issue.id}>
                      <Link className="alert-issue" to={issue.monitor ? `/uptime/${issue.monitor}` : `/issues/${issue.id}`}>{issue.title}</Link>
                    </div>
                  ))}
                  {alert.issue_count > alert.issues.length && <small>and {alert.issue_count - alert.issues.length} more</small>}
                </td>
                <td className="wrap deliveries">
                  {alert.deliveries.length === 0 && "No recipients"}
                  {alert.deliveries.map((delivery) => (
                    <div key={delivery.id}>
                      <Result {...delivery} />
                      <small>{delivery.address}</small>
                    </div>
                  ))}
                </td>
                <td>
                  <Time at={alert.created_at} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Result({ delivered_at, next_attempt_at, attempts, problem }: Alert["deliveries"][number]) {
  const tries = `${attempts} ${attempts === 1 ? "attempt" : "attempts"}`;
  if (delivered_at) return <span>{attempts > 1 ? `Delivered after ${tries}` : "Delivered"}</span>;
  if (!next_attempt_at) {
    return (
      <span className="field-error">
        Not delivered after {tries}. {problem}
      </span>
    );
  }
  if (!problem) return <span>Sending</span>;
  return (
    <span>
      Trying again after {tries}. {problem}
    </span>
  );
}
