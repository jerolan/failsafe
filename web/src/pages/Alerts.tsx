import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { type AlertRule, api } from "../api";
import { Empty, ErrorMessage, Loading } from "../components/feedback";
import { Time } from "../components/Time";
import { useTitle } from "../title";

const count = (number: number, word: string) => `${number} ${word}${number === 1 ? "" : "s"}`;

export function Alerts() {
  useTitle("Alerts");
  const rules = useQuery({ queryKey: ["alert-rules"], queryFn: ({ signal }) => api<AlertRule[]>("/alert-rules", { signal }), refetchInterval: 15_000 });
  const create = (
    <Link className="button primary" to="/alerts/new">
      Create rule
    </Link>
  );
  return (
    <>
      <div className="page-header">
        <h1>Alerts</h1>
        {rules.data && rules.data.length > 0 && create}
      </div>
      {!rules.data ? (
        rules.isError ? (
          <ErrorMessage error={rules.error} onRetry={() => rules.refetch()} />
        ) : (
          <Loading />
        )
      ) : rules.data.length === 0 ? (
        <Empty title="No alert rules">
          <p>An alert rule sends an email or calls a webhook when an issue has enough events.</p>
          {create}
        </Empty>
      ) : (
        <table className="list">
          <thead>
            <tr>
              <th scope="col">Rule</th>
              <th scope="col">Project</th>
              <th scope="col">Last alert</th>
            </tr>
          </thead>
          <tbody>
            {rules.data.map((rule) => (
              <tr key={rule.id}>
                <td>
                  <Link className="title" to={`/alerts/${rule.id}`}>
                    {rule.name}
                  </Link>
                  <small>
                    {count(rule.quantity, "event")} in {count(rule.minutes, "minute")}
                    {rule.uptime && " · Uptime"}
                    {rule.environments.length > 0 && ` in ${rule.environments.join(", ")}`}
                  </small>
                </td>
                <td>{rule.project.name}</td>
                <td data-label="Last alert">
                  {rule.last_alert_at ? <Time at={rule.last_alert_at} /> : "Never"}
                  {rule.failed && <small className="field-error">Not delivered</small>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
