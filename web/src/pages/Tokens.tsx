import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, type Member, type NewToken, type Token } from "../api";
import { Copy } from "../components/Copy";
import { ErrorMessage, Loading } from "../components/feedback";
import { Field, useForm } from "../components/forms";
import { Time } from "../components/Time";
import { useTitle } from "../title";

const scopes = {
  "event:read": "Read issues and events",
  "org:admin": "Delete organizations you own",
  "org:write": "Create repositories and manage organizations",
  "team:read": "Read teams",
  "team:write": "Edit teams and membership",
  "team:admin": "Manage and delete teams",
  "member:read": "List members and their roles",
  "member:write": "Read members and change roles",
  "member:admin": "Manage and remove members, or leave",
  "org:read": "Read the organization",
  "event:write": "Change and merge issues",
  "event:admin": "Change and delete issues",
  "project:read": "Read projects",
  "project:write": "Edit projects and manage client keys",
  "project:admin": "Manage and delete projects and client keys",
  "project:releases": "Read, create, and delete releases",
};

export function Tokens({ member }: { member: Member }) {
  useTitle("API tokens");
  const client = useQueryClient();
  const tokens = useQuery({ queryKey: ["tokens"], queryFn: ({ signal }) => api<Token[]>("/tokens", { signal }) });
  // Only this state has the complete token, so it is gone when the page closes.
  const [created, setCreated] = useState<NewToken>();
  const [selected, setSelected] = useState(["org:read", "project:read", "project:releases"]);
  const form = useForm(async ({ name }) => {
    setCreated(await api<NewToken>("/tokens", { method: "POST", body: { name, scopes: selected } }));
    await client.invalidateQueries({ queryKey: ["tokens"] });
  });
  const revoke = useMutation({
    mutationFn: ({ id }: Token) => api(`/tokens/${id}`, { method: "DELETE" }),
    onSuccess: (_, { id }) => created?.id === id && setCreated(undefined),
    onSettled: () => client.invalidateQueries({ queryKey: ["tokens"] }),
  });
  return (
    <>
      <div className="page-header">
        <h1>API tokens</h1>
      </div>
      {member.scoped && <p>Tokens from {member.provider} work only in {member.organization.name}. Removing the provider or membership revokes them.</p>}
      <div className="sections">
        {created && (
          <section>
            <h2>Copy the token “{created.name}” now</h2>
            <p>This page shows the complete token only once.</p>
            <Copy label="New token" text={created.token} />
            <p>
              Set these variables in your build, and <code>sentry-cli</code> uses this server:
            </p>
            <Copy label="Environment for sentry-cli" text={`export SENTRY_URL=${window.location.origin}\nexport SENTRY_AUTH_TOKEN=${created.token}`} />
          </section>
        )}
        <section>
          <h2>Create a token</h2>
          <p>
            A token lets <code>sentry-cli</code> and other programs use Failsafe with your access.
          </p>
          <form key={created?.id} onSubmit={form.onSubmit}>
            <Field label="Name" name="name" error={form.errorFor("name")} maxLength={100} required placeholder="Release build" autoComplete="off" />
            <fieldset className="choices">
              <legend>Scopes</legend>
              {Object.entries(scopes).filter(([scope]) => !member.scoped || member.scopes.includes(scope)).map(([scope, text]) => (
                <label key={scope}>
                  <input
                    type="checkbox"
                    checked={selected.includes(scope)}
                    onChange={({ target }) => setSelected(target.checked ? [...selected, scope] : selected.filter((other) => other !== scope))}
                  />
                  <span>
                    {text}
                    <small>{scope}</small>
                  </span>
                </label>
              ))}
            </fieldset>
            {form.errorFor("scopes") && (
              <small className="field-error" role="alert">
                {form.errorFor("scopes")}
              </small>
            )}
            {form.formError && <ErrorMessage error={form.formError} />}
            <div>
              <button className="primary" disabled={form.busy}>
                Create token
              </button>
            </div>
          </form>
        </section>
        <section>
          <h2>Your tokens</h2>
          {revoke.isError && <ErrorMessage error={revoke.error} />}
          {tokens.isError ? (
            <ErrorMessage error={tokens.error} onRetry={() => tokens.refetch()} />
          ) : !tokens.data ? (
            <Loading />
          ) : tokens.data.length === 0 ? (
            <p>No API tokens</p>
          ) : (
            <table className="list">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Created</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {tokens.data.map((token) => (
                  <tr key={token.id}>
                    <td>
                      <strong>{token.name}</strong>
                      <small>{token.scopes.join(" · ")}</small>
                    </td>
                    <td data-label="Created">
                      <Time at={token.created_at} />
                    </td>
                    <td>
                      <button
                        className="danger"
                        disabled={revoke.isPending}
                        onClick={() => window.confirm(`Revoke the token “${token.name}”? Programs that use it stop working immediately.`) && revoke.mutate(token)}
                      >
                        Revoke
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </>
  );
}
