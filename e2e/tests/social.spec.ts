import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign, createHash } from "node:crypto";
import { once } from "node:events";
import { Smtp } from "../smtp.ts";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, request } from "node:http";
import { createServer as https } from "node:https";
import type { Page } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { docker, expect, owner, Server, setUp, test, until, type Database } from "../harness.ts";

const names = ["GitHub", "GitLab", "Google", "Microsoft", "Gitea", "Nextcloud", "Okta", "DigitalOcean"];
const tenant = "11111111-2222-4333-8444-555555555555";
const microsoft = "https://login.microsoftonline.com";
const issuers: Record<string, string> = { Google: "https://accounts.google.com", GitLab: "https://git.example.org/lab", Okta: "https://id.example.org/oauth2/default", Microsoft: microsoft + "/organizations/v2.0" };
const cloud = "https://files.example.org/cloud";
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");

// Trust the disposable certificate only inside this app container. CONNECT never forwards traffic.
async function fixture(database: Database, page: Page, real = false, mail = false) {
  const dir = mkdtempSync(tmpdir() + "/social-");
  const hosts = ["oauth2.googleapis.com", "github.com", "api.github.com", "cloud.digitalocean.com", "api.digitalocean.com", "files.example.org", ...Object.values(issuers).map(x => new URL(x).hostname)];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=fixture", "-addext", "subjectAltName=" + hosts.map(h => "DNS:" + h).join(","), "-keyout", dir + "/key", "-out", dir + "/ca"], { stdio: "ignore" });
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const state = { verified: true, discovery: 0, failure: "", tid: tenant, issuer: tenant, key: "{tenantid}", subject: 12 };
  const codes = new Map<string, URLSearchParams>();
  const fake = https({ key: readFileSync(dir + "/key"), cert: readFileSync(dir + "/ca") }, async (req, res) => {
    const url = new URL(req.url!, "https://" + req.headers.host);
    const name = url.host === "oauth2.googleapis.com" ? "Google" : names.find(n => issuers[n] && new URL(issuers[n]!).host === url.host) ?? (url.host.includes("github") ? "GitHub" : url.host.includes("digitalocean") ? "DigitalOcean" : "Nextcloud");
    const base = issuers[name];
    const email = name.toLowerCase() + (state.verified ? "" : "-unconfirmed") + "@example.org";
    const send = (body: unknown) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(body) + (name === "GitLab" && state.failure === "oversize" ? " ".repeat(1048577) : "")); };
    if (name === "GitLab") state.discovery++;
    if (name === "GitLab" && state.failure) {
      if (state.failure === "hang") return;
      if (state.failure === "reset") return req.socket.destroy();
      if (state.failure === "500") res.statusCode = 500;
      if (state.failure === "garbage") return res.end("!");
    }
    const ms = name === "Microsoft";
    const keyURL = ms ? microsoft + "/common/discovery/v2.0/keys" : base + "/keys";
    const auth = ms ? microsoft + "/organizations/oauth2/v2.0" : name === "Okta" ? base + "/v1" : base + "/oauth";
    const authorize = name === "Google" ? base + "/o/oauth2/v2/auth" : auth + "/authorize";
    const exchange = name === "Google" ? "https://oauth2.googleapis.com/token" : auth + "/token";
    if (url.href === base + "/.well-known/openid-configuration") return send({ issuer: ms ? microsoft + "/{tenantid}/v2.0" : base, authorization_endpoint: authorize, token_endpoint: exchange, jwks_uri: keyURL, userinfo_endpoint: base + "/oauth/userinfo" });
    if (url.href === keyURL) return send({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", use: "sig", issuer: microsoft + "/" + state.key + "/v2.0" }] });
    if (req.method === "POST" && [exchange, "https://github.com/login/oauth/access_token", cloud + "/apps/oauth2/api/v1/token", "https://cloud.digitalocean.com/v1/oauth/token"].includes(url.href)) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const code = form.get("code")!;
      const params = codes.get(code);
      const basic = Buffer.from((req.headers.authorization ?? "").slice(6), "base64").toString();
      if (basic !== name + ":fixture-secret" && (form.get("client_id") !== name || form.get("client_secret") !== "fixture-secret")) return res.writeHead(401).end();
      if (!params || params.get("client_id") !== name || form.get("redirect_uri") !== params.get("redirect_uri") || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== params.get("code_challenge")) return res.writeHead(400).end();
      codes.delete(code);
      const now = Math.floor(Date.now() / 1000);
      const payload = encode({ alg: "RS256", kid: "fixture" }) + "." + encode({ iss: ms ? microsoft + "/" + state.issuer + "/v2.0" : base, tid: state.tid, sub: String(state.subject), aud: name, iat: now, exp: now + 600, nonce: params.get("nonce"), email, email_verified: state.verified });
      return send({ access_token: "fixture", token_type: "Bearer", user_id: "person", id_token: base ? payload + "." + sign("sha256", Buffer.from(payload), privateKey).toString("base64url") : undefined });
    }
    if (req.headers.authorization !== "Bearer fixture") return res.writeHead(401).end();
    if (url.href === "https://api.github.com/user") return send({ id: state.subject, login: "person", email: owner.email });
    if (url.href === "https://api.github.com/user/emails") return send([{ email: owner.email, verified: true, primary: false }, { email, verified: state.verified, primary: true }]);
    if (url.href === "https://api.digitalocean.com/v2/account") return send({ account: { uuid: "827b0214-5ae5-4cf6-94dc-50008a77c2" + state.subject, email, email_verified: state.verified } });
    if (url.pathname === "/cloud/ocs/v2.php/cloud/user" && req.headers["ocs-apirequest"] === "true") return send({ ocs: { meta: { status: "ok", statuscode: 200 }, data: { id: "person", email, "display-name": "Person" } } });
    res.writeHead(404).end();
  });
  const proxy = createServer((req, res) => {
    const upstream = request(server.url + req.url, { method: req.method, headers: req.headers }, reply => { res.writeHead(reply.statusCode!, reply.headers); reply.pipe(res); });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  const tunnel = createServer();
  tunnel.on("connect", (req, socket) => {
    if (!hosts.includes(req.url!.split(":")[0]!)) return socket.destroy();
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    fake.emit("connection", socket);
  });
  proxy.listen(0, "127.0.0.1");
  tunnel.listen(0, "0.0.0.0");
  await Promise.all([once(proxy, "listening"), once(tunnel, "listening")]);
  page.on("close", () => { proxy.close(); tunnel.close(); fake.closeAllConnections(); rmSync(dir, { recursive: true }); });
  const origin = `http://localhost:${(proxy.address() as { port: number }).port}`;
  const env: Record<string, string> = { FAILSAFE_URL: origin, ENABLE_SOCIAL_APPS_USER_REGISTRATION: "true", HTTPS_PROXY: `http://host.docker.internal:${(tunnel.address() as { port: number }).port}`, SSL_CERT_FILE: "/fixture.pem", GITLAB_URL: issuers.GitLab!, NEXTCLOUD_URL: cloud, OKTA_URL: issuers.Okta!, MICROSOFT_TENANT: "organizations" };
  for (const name of names.filter(n => n !== "Gitea")) {
    env[name.toUpperCase() + "_CLIENT_ID"] = name;
    env[name.toUpperCase() + "_CLIENT_SECRET"] = "fixture-secret";
  }
  if (real) await gitea(origin, env);
  if (real || mail) {
    const smtp = await Smtp.start();
    page.on("close", () => smtp.stop());
    Object.assign(env, smtp.options(env).env);
    appendFileSync(dir + "/ca", readFileSync(smtp.certificate));
    mailbox = smtp;
  }
  const server = await Server.start(database, { env, files: { "/fixture.pem": dir + "/ca" } });
  await setUp(server);
  await page.route("https://**/*", async route => {
    const url = new URL(route.request().url());
    const params = url.searchParams;
    const name = params.get("client_id")!;
    const expected: Record<string, string> = {
      GitHub: "https://github.com/login/oauth/authorize", Google: issuers.Google + "/o/oauth2/v2/auth",
      GitLab: issuers.GitLab + "/oauth/authorize", Okta: issuers.Okta + "/v1/authorize",
      Microsoft: microsoft + "/organizations/oauth2/v2.0/authorize", Nextcloud: cloud + "/apps/oauth2/authorize",
      DigitalOcean: "https://cloud.digitalocean.com/v1/oauth/authorize",
    };
    expect(url.origin + url.pathname).toBe(expected[name]);
    expect(params.get("redirect_uri")).toBe(origin + "/internal/oidc/callback/" + name.toLowerCase());
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(url.href.includes("fixture-secret")).toBe(false);
    const code = randomUUID();
    codes.set(code, params);
    await route.fulfill({ status: 302, headers: { location: params.get("redirect_uri") + "?code=" + code + "&state=" + params.get("state") } });
  });
  return { origin, state, server };
}
let mailbox: Smtp;
let container = "";
test.afterEach(async () => {
  if (container) await docker("rm", "-f", container);
  container = "";
});

const password = "fixture-only-549!";
async function gitea(origin: string, env: Record<string, string>) {
  const run = process.env.E2E_RUN!;
  container = `${run}-gitea-${randomUUID()}`;
  await docker("run", "-d", "--name", container, "--network", run, "--label", `failsafe-e2e=${run}`,
    "-e", "GITEA__security__INSTALL_LOCK=true", "-e", "GITEA__database__DB_TYPE=sqlite3", "-e", "GITEA__server__START_SSH_SERVER=false",
    "docker.io/gitea/gitea:1.24.6-rootless@sha256:3a54ec4b271f0479eb1f40624cbf90f2245306aab8533dd14bb5f49f4c580ccf");
  const url = `http://${await docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", container)}:3000`;
  await until("Gitea", async () => (await fetch(url + "/api/v1/version")).ok);
  await docker("exec", container, "gitea", "admin", "user", "create", "--username", "person", "--email", "gitea@example.org", "--password", password, "--must-change-password=false");
  const app = await fetch(url + "/api/v1/user/applications/oauth2", { method: "POST", headers: { authorization: "Basic " + Buffer.from("person:" + password).toString("base64"), "content-type": "application/json" }, body: JSON.stringify({ name: "Failsafe", confidential_client: true, redirect_uris: [origin + "/internal/oidc/callback/gitea"] }) });
  expect(app.status).toBe(201);
  const { client_id, client_secret } = await app.json();
  Object.assign(env, { GITEA_URL: url, GITEA_CLIENT_ID: client_id, GITEA_CLIENT_SECRET: client_secret });
}

async function evidence(page: Page, view: string) {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: colorScheme === "light" ? 1200 : 360, height: 800 });
    await page.waitForLoadState("networkidle");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env.SOCIAL_EVIDENCE) await page.screenshot({ path: `../.tmp/evidence/${view}-${colorScheme}.png`, fullPage: true });
    expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map(v => v.id)).toEqual([]);
  }
}

async function use(page: Page, name: string, connect = false) {
  await page.getByRole("button", { name: (connect ? "Connect " : "Log in with ") + name, exact: true }).click();
  if (name === "Gitea") {
    await page.locator("#user_name").fill("person");
    await page.locator("#password").fill(password);
    await page.locator("#password").press("Enter");
    await page.waitForURL(url => url.pathname === "/login/oauth/authorize" || url.hostname === "localhost");
    if (new URL(page.url()).hostname !== "localhost") await page.locator("#authorize-app").click();
  }
  await page.waitForURL(url => url.hostname === "localhost" && (url.searchParams.has("oidc") || url.pathname !== "/login" && url.pathname !== "/profile"));
}

const member = async (page: Page, origin: string) => (await (await page.request.get(origin + "/internal/session")).json()).member;
test("configure all eight providers: connect, disconnect, first and repeated login including real Gitea", async ({ page, database }) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(12000);
  const { origin } = await fixture(database, page, true);
  await page.goto(origin);
  await expect(page.getByText("Log in with Gitea")).toBeVisible();
  await evidence(page, "login");
  await page.request.post(origin + "/internal/login", { data: owner });
  const cookies = await page.context().cookies(origin);
  expect((await page.request.post(origin + "/internal/resend-confirmation")).status()).toBe(204);
  await expect.poll(() => mailbox.recipients()).toEqual([owner.email]);
  const token = new URL(mailbox.mails[0]!.mail.text!.match(/https?:\/\/\S+/)![0]).hash.slice(1);
  expect((await page.request.post(origin + "/internal/confirm-email", { data: { token } })).status()).toBe(204);
  await page.goto(origin + "/profile");
  await expect(page.getByText("Connect Gitea", { exact: true })).toBeVisible();
  await evidence(page, "profile");
  for (const name of names) await test.step(name, async () => {
    await page.context().clearCookies();
    await page.context().addCookies(cookies);
    await page.goto(origin + "/profile");
    await use(page, name, true);
    await page.getByRole("button", { name: "Disconnect " + name }).click();
    await expect(page.getByText("Provider disconnected.")).toBeVisible();
    for (let i = 0; i < 2; i++) {
      await page.context().clearCookies();
      await page.goto(origin);
      await use(page, name);
      await expect(page.getByText("No organization yet")).toBeVisible();
      expect(await member(page, origin)).toMatchObject({ email: name.toLowerCase() + "@example.org", confirmed: !["Microsoft", "Gitea", "Nextcloud"].includes(name) });
    }
  });
});

test("only confirmed addresses count, and Microsoft binds issuer, tenant and signing key", async ({ page, database }) => {
  const { origin, state } = await fixture(database, page);
  for (const verified of [false, true]) {
    state.verified = verified;
    state.subject++;
    for (const name of ["GitHub", "GitLab", "Google", "Okta", "DigitalOcean"]) {
      await page.context().clearCookies();
      await page.goto(origin);
      await use(page, name);
      expect((await member(page, origin)).confirmed).toBe(verified);
    }
  }
  await page.context().clearCookies();
  await page.goto(origin);
  await use(page, "Microsoft");
  expect((await member(page, origin)).confirmed).toBe(false);
  const other = randomUUID();
  // Even a valid token with the same subject and email in another directory cannot open this account.
  for (const change of [{ tid: other }, { key: other }, { tid: other, issuer: other }]) {
    Object.assign(state, { tid: tenant, key: "{tenantid}" }, change);
    await page.context().clearCookies();
    await page.goto(origin);
    await use(page, "Microsoft");
    await expect(page).toHaveURL(/oidc=failed/);
  }
});

test("refused, hanging, 500, garbage and oversized discovery leave password and Google available", async ({ database, page }) => {
  const { origin, state } = await fixture(database, page);
  await page.goto(origin);
  await expect(page.getByText("Log in with GitLab")).toBeVisible();
  expect(state.discovery).toBe(0);
  for (const failure of ["reset", "hang", "500", "garbage", "oversize"]) {
    state.failure = failure;
    await page.goto(origin);
    await page.getByText("Log in with GitLab").click();
    await expect(page.getByRole("alert")).toContainText("unavailable");
  }
  await evidence(page, "failure");
  // A closed TCP port inside the app container, without a proxy or a listener.
  const replica = await Server.start(database, { env: { FAILSAFE_URL: origin, GITLAB_URL: "http://127.0.0.1:1", GITLAB_CLIENT_ID: "GitLab", GITLAB_CLIENT_SECRET: "fixture-secret" } });
  const start = await fetch(replica.url + "/internal/oidc/start", { method: "POST", body: JSON.stringify({ social: "gitlab" }) });
  expect(start.status).toBe(503);
  expect((await fetch(replica.url + "/internal/login", { method: "POST", body: JSON.stringify(owner) })).status).toBe(204);
  await use(page, "Google");
  expect((await member(page, origin)).confirmed).toBe(true);
  await page.context().clearCookies();
  expect((await page.request.post(origin + "/internal/login", { data: owner })).status()).toBe(204);
});

test("incomplete provider settings and invalid authorities stop startup without exposing credentials", async ({ database }) => {
  const server = await Server.launch(database, { env: {
    FAILSAFE_URL: "https://errors.example.org", GITHUB_CLIENT_SECRET: "fixture-secret",
    GITLAB_URL: "https://user:fixture-secret@git.example.org", NEXTCLOUD_URL: "https://files.example.org?token=fixture-secret",
    OKTA_URL: "invalid", GITEA_URL: "http://example.org", MICROSOFT_TENANT: "../common",
    GOOGLE_CLIENT_ID: "incomplete", DIGITALOCEAN_CLIENT_ID: "incomplete",
  } });
  const { code, message } = await server.failure();
  expect(code).not.toBe(0);
  expect(message.includes("fixture-secret")).toBe(false);
  for (const name of ["GITHUB_CLIENT_ID", "GITLAB_URL", "NEXTCLOUD_URL", "OKTA_URL", "GITEA_URL", "MICROSOFT_TENANT", "GOOGLE_CLIENT_SECRET", "DIGITALOCEAN_CLIENT_SECRET"]) expect(message).toContain(name);
});


test("mailbox recovery removes an unconfirmed Microsoft connection and blocks email matching", async ({ database, page }) => {
  const { origin } = await fixture(database, page, false, true);
  await page.goto(origin);
  await use(page, "Microsoft");
  expect(await member(page, origin)).toMatchObject({ email: "microsoft@example.org", confirmed: false });
  await page.context().clearCookies();
  expect((await page.request.post(origin + "/internal/recover", { data: { email: "microsoft@example.org" } })).status()).toBe(204);
  const reset = await until("password reset", async () => mailbox.mails.find(m => m.mail.text?.includes("/reset-password#")));
  const token = new URL(reset.mail.text!.match(/https?:\/\/\S+/)![0]).hash.slice(1);
  expect((await page.request.put(origin + "/internal/reset-password", { data: { token, passwordNew: password, passwordVerify: password } })).status()).toBe(204);
  await page.goto(origin);
  await use(page, "Microsoft");
  await expect(page).toHaveURL(/oidc=failed/);
  expect(await member(page, origin)).toBeNull();
});
