import { useMutation } from "@tanstack/react-query";
import { api, type Member } from "../api";
import { ErrorMessage } from "../components/feedback";

export function OpenID({ member, invitation }: { member?: Member; invitation?: string }) {
  const result = new URLSearchParams(location.search).get("oidc");
  const action = useMutation({ mutationFn: async () => {
    if (member?.connected) {
      await api("/oidc", { method: "DELETE" });
      location.replace("/profile?oidc=disconnected");
      return;
    }
    const { url } = await api<{ url: string }>("/oidc/start", { method: "POST", body: { connect: !!member } });
    if (invitation) sessionStorage.setItem("oidcInvitation", invitation);
    else sessionStorage.removeItem("oidcInvitation");
    location.assign(url);
  }});
  return <section className="openid">
    {member && <>
      <h2>OpenID Connect</h2>
      <p>{member.connected ? "Connected to" : "Sign in through"} {member.openID}</p>
      <p>Changing this connection signs you out on other devices.</p>
    </>}
    {result === "failed" && <p role="alert">OpenID Connect failed. If you already have an account, log in another way and connect it in Profile. New accounts need open registration and a verified email.</p>}
    {member && result === "connected" && <p role="status">OpenID Connect is ready.</p>}
    {member && result === "disconnected" && <p role="status">Provider disconnected.</p>}
    <button disabled={action.isPending} onClick={() => action.mutate()}>{!member ? "Log in with OpenID Connect" : member.connected ? "Disconnect OpenID Connect" : "Connect OpenID Connect"}</button>
    {action.error && <ErrorMessage error={action.error} />}
  </section>;
}
