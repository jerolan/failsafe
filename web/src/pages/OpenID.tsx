import { useMutation } from "@tanstack/react-query";
import { api, type SocialMethod, type Member } from "../api";
import { ErrorMessage } from "../components/feedback";

export function OpenID({ member, invitation, generic, social }: { social?: SocialMethod[]; generic?: boolean; member?: Member; invitation?: string }) {
  const result = new URLSearchParams(location.search).get("oidc");
  const action = useMutation({ mutationFn: async ({ name, connected }: SocialMethod) => {
    const provider = name === "OpenID Connect" ? "" : name.toLowerCase();
    if (connected) {
      await api("/oidc" + (provider ? "?social=" + provider : ""), { method: "DELETE" });
      location.replace("/profile?oidc=disconnected");
      return;
    }
    const { url } = await api<{ url: string }>("/oidc/start", { method: "POST", body: { connect: !!member, social: provider || undefined } });
    if (invitation) sessionStorage.setItem("oidcInvitation", invitation);
    else sessionStorage.removeItem("oidcInvitation");
    location.assign(url);
  }});
  const methods = [...(social ?? [])];
  if (generic) methods.push({ name: "OpenID Connect", connected: !!member?.connected });
  return <section className="openid">
    {member && <>
      <h2>{social ? "Login providers" : "OpenID Connect"}</h2>
      {generic && <p>{member.connected ? "Connected to" : "Sign in through"} {member.openID}</p>}
      <p>Changing this connection signs you out on other devices.</p>
    </>}
    {result === "failed" && <p role="alert">{social ? "Provider login" : "OpenID Connect"} failed. If you already have an account, log in another way and connect it in Profile. New accounts need open registration and {social ? "an email address" : "a verified email"}.</p>}
    {member && result === "connected" && <p role="status">{social ? "Provider connected." : "OpenID Connect is ready."}</p>}
    {member && result === "disconnected" && <p role="status">Provider disconnected.</p>}
    <div className="login-methods">
      {methods.map(method => <button key={method.name} disabled={action.isPending} onClick={() => action.mutate(method)}>
        {!member ? "Log in with" : method.connected ? "Disconnect" : "Connect"} {method.name}
      </button>)}
    </div>
    {action.error && <ErrorMessage error={action.error} />}
  </section>;
}
