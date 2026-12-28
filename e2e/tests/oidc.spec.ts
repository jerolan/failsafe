import { generateKeyPairSync, randomUUID, randomBytes, sign } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, Server, setUp, test, docker, owner, until, type Database } from "../harness.ts";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { queuedWrites } from "../queued-writes.ts";
import { buildMinifiedApp, runCli } from "../sdks.ts";
import { Smtp } from "../smtp.ts";
import { envelope, newId, post } from "../corpus.ts";
import { createProject, dsnFor, listIssues } from "../harness.ts";
import { otp } from "../otp.ts";

const env = {
  FAILSAFE_URL: "http://localhost:8000", OIDC_ISSUER: "http://localhost:5556",
  OIDC_CLIENT_ID: "failsafe", OIDC_CLIENT_SECRET: "test-only",
};

test("enable OpenID after setup without depending on discovery for password login", async ({ database, page }) => {
  // Last published image before OpenID support.
  const old = await Server.start(database, { image: "ghcr.io/jerolan/failsafe:1ee7f9be2d55ca0499fbfd9877ca50118592df14" });
  await setUp(old);
  const server = await Server.start(database, { env });
  await page.goto(server.url);
  await page.getByRole("button", { name: "Log in with OpenID Connect" }).click();
  await expect(page.getByRole("alert")).toContainText("unavailable");
  for (const replica of [old, server]) {
    const login = await fetch(replica.url + "/internal/login", { method: "POST", body: JSON.stringify(owner) });
    expect(login.status).toBe(204);
  }
});


let runningDex: string | undefined;
test.afterEach(async () => {
  if (runningDex) await docker("rm", "-f", runningDex);
  runningDex = undefined;
});

async function dex(database: Database, page: Page, email = "person@example.org", signup = true, holdCallbacks = false, organization = false, smtp?: Smtp) {
  const run = process.env.E2E_RUN!;
  const name = `${run}-${randomUUID()}`;
  // Dex and the browser both reach the same bridge address on Linux.
  // Reserve its address before starting discovery. The app also needs a
  // stable public URL before Docker assigns its port.
  const network = JSON.parse(await docker("network", "inspect", run))[0];
  const base = network.IPAM.Config[0].Subnet.split(".").slice(0, 3).join(".");
  const ip = `${base}.${200 + test.info().parallelIndex}`;
  const issuer = `http://${ip}:5556`;
  const callbacks: ((server: Server) => Promise<Response>)[] = [];
  const proxy = createServer((req, res) => {
    if (holdCallbacks && req.url?.startsWith("/internal/oidc/callback?")) {
      const cookie = req.headers.cookie!;
      callbacks.push(target => fetch(target.url + req.url, { headers: { cookie }, redirect: "manual" }));
      res.end("Callback received");
      return;
    }
    const upstream = request(server.url + req.url, { method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  page.on("close", () => { proxy.close(); proxy.closeAllConnections(); });
  const origin = `http://localhost:${(proxy.address() as { port: number }).port}`;
  const config = {
    issuer, web: { http: "0.0.0.0:5556" }, storage: { type: "memory" },
    oauth2: { skipApprovalScreen: true }, enablePasswordDB: true,
    staticClients: [{ id: env.OIDC_CLIENT_ID, name: "Failsafe", secret: env.OIDC_CLIENT_SECRET,
      redirectURIs: [origin + "/internal/oidc/callback", ...[1, 2].map(id => origin + "/internal/oidc/callback/" + id)] }],
    staticPasswords: [{ email, username: "person", userID: randomUUID(),
      hash: "$2b$12$cFSB0p.Q/p7JD.0OdIoirOCJp.JUYGZK0WY7yflRpUBRq.pd.tB12" }],
  };
  await docker("run", "-d", "--name", name, "--network", run, "--label", `failsafe-e2e=${run}`,
    "--ip", ip, "--entrypoint", "/bin/sh", "-e", `CONFIG=${JSON.stringify(config)}`,
    "ghcr.io/dexidp/dex:v2.44.0@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86", "-c", 'echo "$CONFIG" >/tmp/config.json && exec dex serve /tmp/config.json');

  runningDex = name;
  await until("Dex discovery", async () => (await fetch(issuer + "/.well-known/openid-configuration")).ok);
  const options = { env: { ...env, SOCIAL_AUTH_BLOCK_PRIVATE_IPS: String(!organization), FAILSAFE_MFA_KEY: randomBytes(32).toString("base64"), FAILSAFE_URL: origin, OIDC_ISSUER: issuer, ENABLE_SOCIAL_APPS_USER_REGISTRATION: String(signup) } };
  const server = await Server.start(database, smtp ? smtp.options(options.env) : options);
  const setup = await setUp(server);
  return { server, options, setup, origin, callbacks };
}

async function authenticate(page: Page, email = "person@example.org") {
  await page.getByRole("button", { name: /with OpenID Connect|Connect OpenID Connect/ }).click();
  await page.locator('input[name=login]').fill(email);
  await page.locator('input[name=password]').fill("fixture-password");
  await page.locator('button[type=submit]').click();
}

test("Dex creates one confirmed user, signs in again and protects the last method", async ({ page, database }) => {
  const { origin } = await dex(database, page);
  await page.goto(origin);
  await expect(page.getByText("Log in with OpenID Connect")).toBeVisible();
  await evidence(page, "login");
  await authenticate(page);
  await expect(page.getByText("No organization yet")).toBeVisible();
  await page.goto(origin + "/profile");
  await expect(page.getByText("Disconnect OpenID Connect")).toBeVisible();
  await evidence(page, "profile");
  await page.getByRole("button", { name: "Disconnect OpenID Connect" }).click();
  await expect(page.getByText(/Add a password or passkey/)).toBeVisible();
  await page.context().clearCookies();
  await page.goto(origin);
  await authenticate(page);
  await expect(page.getByText("No organization yet")).toBeVisible();
  expect(await database.sql("select email_confirmed from users where not is_operator")).toBe("t");
  await page.goto(origin + "/profile");
  await page.getByLabel("New password", { exact: true }).fill("green pepper bridge");
  await page.getByLabel("Confirm new password").fill("green pepper bridge");
  await page.getByRole("button", { name: "Set new password" }).click();
  await expect(page.getByText("Password changed")).toBeVisible();
  await page.getByRole("button", { name: "Disconnect OpenID Connect" }).click();
  await expect(page.getByText("Provider disconnected.")).toBeVisible();
  await authenticate(page);
  await expect(page.getByText("OpenID Connect is ready.")).toBeVisible();
  await database.sql("update sessions set created_at=now()-interval '4 hours'");
  await page.getByRole("button", { name: "Disconnect OpenID Connect" }).click();
  await expect(page.getByRole("alert")).toContainText("within three hours");
});

for (const signup of [true, false]) test(`Dex refuses ${signup ? "an existing address" : "closed signup"}`, async ({ page, database }) => {
  const email = signup ? owner.email : "person@example.org";
  const { origin } = await dex(database, page, email, signup);
  await page.goto(origin);
  await authenticate(page, email);
  await expect(page.getByRole("alert")).toContainText("Profile");
  expect(await database.sql("select count(*) from users")).toBe("1");
});


test("a different replica rejects invalid proofs, wrong browsers and expired callbacks", async ({ database }) => {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  let redirect = "";
  const requests: string[] = [];
  const provider = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === redirect) {
      res.writeHead(307, { Location: issuer + "/unexpected" });
      return res.end();
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/keys") return res.end(JSON.stringify({ keys: [key.publicKey.export({ format: "jwk" })] }));
    if (req.url !== "/token") return res.end(JSON.stringify({ issuer, authorization_endpoint: issuer + "/auth",
      token_endpoint: issuer + "/token", jwks_uri: issuer + "/keys", id_token_signing_alg_values_supported: ["RS256"] }));
    let body = "";
    req.on("data", data => body += data);
    req.on("end", () => {
      const [nonce, fault] = new URLSearchParams(body).get("code")!.split(":");
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: issuer, aud: env.OIDC_CLIENT_ID, sub: "one", nonce, iat: now, exp: now + 60,
        email: "person@example.org", email_verified: true, [fault!]: fault === "exp" ? 1 : "wrong" };
      if (fault === "missing") Reflect.deleteProperty(claims, "email_verified");
      if (fault === "false") claims.email_verified = false;
      if (fault === "oversized") return res.end(" ".repeat(2 << 20));
      const data = encode({ alg: fault === "algorithm" ? "HS256" : "RS256" }) + "." + encode(claims);
      const signature = sign("sha256", Buffer.from(data + (fault === "signature" ? "!" : "")), key.privateKey);
      res.end(JSON.stringify({ access_token: "fixture", token_type: "Bearer", id_token: `${data}.${signature.toString("base64url")}` }));
    });
  });
  provider.listen(0, "0.0.0.0");
  await once(provider, "listening");
  const issuer = `http://host.docker.internal:${(provider.address() as { port: number }).port}`;
  try {
    const options = { env: { ...env, OIDC_ISSUER: issuer, ENABLE_USER_REGISTRATION: "true",
      FAILSAFE_MFA_KEY: randomBytes(32).toString("base64") } };
    const a = await Server.start(database, options);
    const manager = await setUp(a);
    const b = await Server.start(database, options);
    async function start(fault = "none") {
      const response = await fetch(a.url + "/internal/oidc/start", { method: "POST", body: "{}" });
      const params = new URL((await response.json()).url).searchParams;
      expect(params.get("code_challenge_method")).toBe("S256");
      const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      const path = `/internal/oidc/callback?code=${params.get("nonce")}:${fault}&state=${params.get("state")}`;
      return (server: Server, suffix = "", browser = cookie) => fetch(server.url + path + suffix,
        { redirect: "manual", headers: { cookie: browser } });
    }
    const refused = (r: Response) => expect(r.headers.get("location")).toBe("/login?oidc=failed");
    for (const fault of ["iss", "aud", "nonce", "signature", "exp", "email_verified", "false", "missing", "oversized", "algorithm"]) {
      refused(await (await start(fault))(b));
    }
    const old = await start();
    refused(await old(b, "bad"));
    refused(await old(b, "", ""));
    await database.sql("update oidc_flows set expires_at=now()");
    refused(await old(b));
    expect(await database.sql("select count(*) from users")).toBe("1");
    // The same provider without a fault works, so each fault caused its refusal.
    expect((await (await start())(b)).headers.get("location")).toBe("/");
    expect(await database.sql("select count(*) from users")).toBe("2");
    const allowed = await Server.start(database, { env: { ...options.env, SOCIAL_AUTH_BLOCK_PRIVATE_IPS: "false" } });
    const created = await fetch(allowed.url + "/internal/providers", { method: "POST", headers: manager,
      body: JSON.stringify({ name: "Private", issuer, clientID: "failsafe", secret: "only-in-the-fixture" }) });
    expect(created.status).toBe(201);
    const begin = (server: Server) => fetch(server.url + "/internal/oidc/start", { method: "POST", body: JSON.stringify({ provider: 1 }) });
    requests.length = 0;
    expect((await begin(b)).status).toBe(503);
    expect(requests).toEqual([]);
    for (redirect of ["/.well-known/openid-configuration", "/token", "/keys"]) {
      requests.length = 0;
      const response = await begin(allowed);
      if (redirect.startsWith("/.well-known")) expect(response.status).toBe(503);
      else {
        const params = new URL((await response.json()).url).searchParams;
        const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
        const path = `/internal/oidc/callback/1?code=${params.get("nonce")}:none&state=${params.get("state")}`;
        refused(await fetch(allowed.url + path, { headers: { cookie }, redirect: "manual" }));
      }
      expect(requests).toContain(redirect);
      expect(requests).not.toContain("/unexpected");
    }
    expect((await allowed.logs()).includes("only-in-the-fixture")).toBe(false);
  } finally { provider.close(); }
});

async function evidence(page: Page, view: string) {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: colorScheme === "light" ? 1280 : 360, height: 800 });
    await page.waitForLoadState("networkidle");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env.OIDC_EVIDENCE) await page.screenshot({ path: `../.tmp/evidence/${view}-${colorScheme}.png`, fullPage: true });
  }
}


test("Dex returns to the invitation and requires the local second factor on later login", async ({ page, database }) => {
  const { origin, server, setup } = await dex(database, page);
  const invite = await (await fetch(server.url + "/internal/members", { method: "POST", headers: { cookie: setup.cookie },
    body: JSON.stringify({ email: "person@example.org", orgRole: "member" }) })).json();
  await page.goto(invite.inviteLink);
  await page.getByText("Log in to accept").click();
  await authenticate(page);
  await page.getByRole("button", { name: "Accept invitation" }).click();
  await expect(page).toHaveURL(/organizations\/acme\/issues/);
  const { secret } = await (await page.request.post(origin + "/internal/mfa/setup", { data: {} })).json();
  const enrolled = await page.request.post(origin + "/_allauth/browser/v1/account/authenticators/totp", {
    data: { code: otp(secret, Math.floor(Date.now() / 30000) - 1) },
  });
  const { codes } = await enrolled.json();
  await page.context().clearCookies();
  await page.goto(origin);
  await authenticate(page);
  await page.getByLabel("Authenticator or recovery code").fill(codes[0]);
  expect((await (await page.request.get(origin + "/internal/session")).json()).member).toBeNull();
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page).toHaveURL(/organizations\/acme\/issues/);
});

test("disconnect and passkey removal cannot jointly remove the last login", async ({ database, page }) => {
  const { origin, server, options } = await dex(database, page);
  const replica = await Server.start(database, options);
  await page.goto(origin);
  await authenticate(page);
  await expect(page.getByText("No organization yet")).toBeVisible();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
  const start = await page.request.post(origin + "/internal/keys/start", { data: { passkey: true } });
  const credential = await page.evaluate(async options => {
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey);
    return (await navigator.credentials.create({ publicKey }) as PublicKeyCredential).toJSON();
  }, await start.json());
  const added = await page.request.post(origin + "/internal/keys", { data: { name: "Phone", credential } });
  expect(added.status()).toBe(200);
  const session = (await page.context().cookies(origin)).find(c => c.name === "failsafe_session")!;
  const remove = (url: string) => fetch(url, { method: "DELETE", headers: { cookie: `${session.name}=${session.value}` } });
  const results = await queuedWrites(database, () => remove(server.url + "/internal/oidc"),
    () => remove(replica.url + "/internal/keys/" + credential.id));
  expect(results.map(r => r.status)).toEqual([204, 409]);
});

test("two first Dex logins on different replicas create one account and refuse replay", async ({ database, page, browser }) => {
  const { origin, server, options, callbacks } = await dex(database, page, "person@example.org", true, true);
  const other = await Server.start(database, options);
  const second = await browser.newPage();
  try {
    for (const tab of [page, second]) {
      await tab.goto(origin);
      await authenticate(tab);
      await expect(tab.getByText("Callback received")).toBeVisible();
    }
    const responses = await queuedWrites(database, () => callbacks[0]!(server), () => callbacks[1]!(other), "lock table users in share mode");
    for (const response of responses) expect(response.headers.get("location")).toBe("/");
    expect((await callbacks[0]!(other)).headers.get("location")).toBe("/login?oidc=failed");
    expect(await database.sql("select count(*) from users")).toBe("2");
    expect(await database.sql("select count(distinct user_id) from sessions where user_id in (select user_id from login_identities)")).toBe("1");
  } finally { await second.close(); }
});

test("suspension blocks a connected identity without revealing its status", async ({ page, database }) => {
  const { origin, server, setup } = await dex(database, page);
  await page.goto(origin);
  await authenticate(page);
  await expect(page.getByText("No organization yet")).toBeVisible();
  const suspend = await fetch(server.url + "/internal/operator/users/2", {
    method: "PUT", headers: { cookie: setup.cookie }, body: JSON.stringify({ action: "suspend" }),
  });
  expect(suspend.status).toBe(204);
  await page.goto(origin);
  await authenticate(page);
  await expect(page.getByRole("alert")).toContainText("Profile");
  expect((await (await page.request.get(origin + "/internal/session")).json()).member).toBeNull();
});

const provider = { name: "Company", clientID: "failsafe", secret: "test-only", preset: "google" };
const providers = "/internal/providers";

test("organization providers enforce ten slots across replicas and protect secrets", async ({ database }) => {
  const options = { env: { FAILSAFE_MFA_KEY: randomBytes(32).toString("base64") } };
  const a = await Server.start(database, options);
  const b = await Server.start(database, options);
  const headers = await setUp(a);
  for (const slug of ["acme", "missing"]) {
    const response = await fetch(a.url + "/internal/oidc/providers/" + slug);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  }
  await database.sql("update members set role='manager'");
  const add = (server: Server) => fetch(server.url + providers, { headers, method: "POST", body: JSON.stringify(provider) });
  for (let i = 0; i < 9; i++) {
    const response = await add(a);
    expect(response.status).toBe(201);
    expect(await response.text()).not.toContain(provider.secret);
  }
  const results = await queuedWrites(database, () => add(a), () => add(b), "select id from organizations for update");
  expect(results.map(r => r.status).sort()).toEqual([201, 409]);
  const list = await (await fetch(a.url + providers, { headers })).json();
  expect(list).toHaveLength(10);
  expect(list[0]).toMatchObject({ issuer: "https://accounts.google.com" });
  expect(JSON.stringify(list)).not.toContain(provider.secret);
  expect(await database.sql("select count(*) from organization_providers where octet_length(secret)>28 and position('test-only'::bytea in secret)=0")).toBe("10");
  await database.sql("update sessions set created_at=now()-interval '4 hours'");
  expect((await add(a)).status).toBe(403);
  expect((await a.logs()).includes(provider.secret)).toBe(false);
});

test("organization Dex isolates provider rows, the instance and claimed mail", async ({ page, database }) => {
  const { origin, server, setup, options } = await dex(database, page, "person@example.org", true, false, true);
  const data = { ...provider, preset: "", issuer: options.env.OIDC_ISSUER };
  const blocked = await Server.start(database, { env: { ...options.env, SOCIAL_AUTH_BLOCK_PRIVATE_IPS: "true" } });
  await page.request.post(origin + "/internal/login", { data: owner });
  await page.goto(origin + "/organizations/acme/organization");
  await page.getByLabel("Provider name").fill(data.name);
  await page.getByLabel("Issuer URL").fill(data.issuer);
  await page.getByLabel("Client ID").fill(data.clientID);
  await page.getByLabel("Client secret").fill(data.secret);
  await page.getByRole("button", { name: "Add provider" }).click();
  await expect(page.getByText(/callback\/1/)).toBeVisible();
  await page.getByText("Replace secret for Company").click();
  await evidence(page, "organization-providers");
  await page.getByLabel("New secret for Company").fill(data.secret);
  await page.getByRole("button", { name: "Replace secret", exact: true }).click();
  await expect(page.getByText("Secret replaced.")).toBeVisible();
  await expect(page.getByLabel("New secret for Company")).toHaveValue("");
  await page.context().clearCookies();
  const start = (target: Server) => fetch(target.url + "/internal/oidc/start", { method: "POST", body: JSON.stringify({ provider: 1 }) });
  expect((await start(blocked)).status).toBe(503);
  await database.sql("insert into organizations(name,slug) values('Beta','beta'); insert into members(organization_id,user_id,role) values(2,1,'owner')");
  const beta = { cookie: setup.cookie, "X-Organization": "beta" };
  expect((await fetch(server.url + providers + "/1", { method: "DELETE", headers: beta })).status).toBe(404);
  expect((await fetch(server.url + providers, { method: "POST", headers: beta, body: JSON.stringify(data) })).status).toBe(201);
  for (const slug of ["acme", "beta"]) {
    await page.goto(origin + "/login/" + slug);
    await expect(page.getByText("Log in with Company")).toBeVisible();
    if (slug === "acme") await evidence(page, "organization-login");
    await page.getByText("Log in with Company").click();
    await dexPassword(page);
    await expect(page).toHaveURL(origin + `/organizations/${slug}/issues`);
    const session = await (await page.request.get(origin + "/internal/session")).json();
    expect(session.member).toMatchObject({ role: "member", operator: false, confirmed: false });
    expect(session.organizations).toEqual([{ name: slug === "acme" ? "Acme" : "Beta", slug }]);
    expect((await page.request.get(origin + "/internal/projects", { headers: { "X-Organization": slug === "acme" ? "beta" : "acme" } })).status()).toBe(404);
    expect(await (await page.request.get(origin + "/internal/tokens")).json()).toEqual([]);
    expect(session.member.provider).toBe("Company");
    expect(JSON.stringify(session)).not.toContain("@accounts.invalid");
    const minted = await page.request.post(origin + "/internal/tokens", { data: { name: "cli", scopes: ["org:read", "project:releases", "project:read"] } });
    expect(minted.status()).toBe(201);
    const token = (await minted.json()).token;
    const cli = (path: string) => fetch(server.url + "/api/0/" + path, { headers: { authorization: "Bearer " + token } });
    expect(await (await cli("organizations/")).json()).toMatchObject([{ slug }]);
    expect((await cli(`organizations/${slug}/projects/`)).status).toBe(200);
    expect((await cli(`organizations/${slug === "acme" ? "beta" : "acme"}/projects/`)).status).toBe(404);
    expect((await page.request.post(origin + "/internal/tokens", { data: { name: "owner", scopes: ["org:admin"] } })).status()).toBe(403);
    if (slug === "beta") {
      expect((await fetch(server.url + providers + "/2", { method: "DELETE", headers: beta })).status).toBe(204);
      expect((await (await page.request.get(origin + "/internal/session")).json()).member).toBeNull();
      expect((await cli("organizations/beta/projects/")).status).toBe(401);
      expect((await fetch(server.url + providers, { method: "POST", headers: beta,
        body: JSON.stringify({ ...data, clientID: "replacement", issuer: "https://new.example.org" }) })).status).toBe(201);
      expect((await (await page.request.get(origin + "/internal/session")).json()).member).toBeNull();
      expect(await database.sql("select count(*) from organization_identities where organization_id=2")).toBe("0");
    }
    await page.context().clearCookies();
  }
  expect(await database.sql("select count(*) from users where email='person@example.org'")).toBe("0");
  await page.goto(origin);
  await authenticate(page);
  await expect(page.getByText("No organization yet")).toBeVisible();
  expect(await database.sql("select count(*) from users")).toBe("4");
  await database.sql("update organization_identities set claimed_name='Stale', claimed_email='stale@example.org' where provider_id=1");
  // The same issuer and subject now have a confirmed instance identity too.
  await page.context().clearCookies();
  await page.goto(origin + "/login/acme");
  await page.getByText("Log in with Company").click();
  await dexPassword(page);
  await expect(page).toHaveURL(origin + "/organizations/acme/issues");
  const active = await (await page.request.get(origin + "/internal/session")).json();
  expect(active.member.email).toContain("person@example.org");
  expect(active.member.email).not.toContain("Stale");
  expect(active.member).toMatchObject({ provider: "Company", scoped: true, onboarding: true });
  expect(await database.sql("select count(*) from users")).toBe("4");
});

async function dexPassword(page: Page, email = "person@example.org") {
  await page.locator('input[name=login]').fill(email);
  await page.locator('input[name=password]').fill("fixture-password");
  await page.locator('button[type=submit]').click();
}

test("organization connection requires recent login and stays scoped through local MFA", async ({ page, database }) => {
  const { origin, options } = await dex(database, page, owner.email, true, false, true);
  await database.sql(`update users set email_confirmed=true;
    insert into organizations(name,slug) values('Beta','beta');
    insert into members(organization_id,user_id,role) values(2,1,'owner')`);
  const login = () => page.request.post(origin + "/internal/login", { data: owner });
  expect((await login()).status()).toBe(204);
  const data = { ...provider, preset: "", issuer: options.env.OIDC_ISSUER };
  expect((await page.request.post(origin + providers, { data })).status()).toBe(201);
  await database.sql("update sessions set created_at=now()-interval '4 hours'");
  const connect = () => page.request.post(origin + "/internal/oidc/start", { data: { provider: 1, connect: true } });
  expect((await connect()).status()).toBe(403);
  expect((await page.request.put(origin + providers + "/1", { data: { secret: "expired" } })).status()).toBe(403);
  expect((await login()).status()).toBe(204);
  await page.goto(origin + "/organizations/acme/organization");
  await page.getByRole("button", { name: "Connect Company" }).click();
  await dexPassword(page, owner.email);
  await expect(page.getByText("Organization login connected.")).toBeVisible();
  const { secret } = await (await page.request.post(origin + "/internal/mfa/setup", { data: {} })).json();
  const { codes } = await (await page.request.post(origin + "/_allauth/browser/v1/account/authenticators/totp", {
    data: { code: otp(secret, Math.floor(Date.now() / 30000) - 1) },
  })).json();
  await page.context().clearCookies();
  await page.goto(origin + "/login/acme");
  await page.getByText("Log in with Company").click();
  await dexPassword(page, owner.email);
  await page.getByLabel("Authenticator or recovery code").fill(codes[0]);
  const session = async () => (await (await page.request.get(origin + "/internal/session")).json()).member;
  expect(await session()).toBeNull();
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page).toHaveURL(/organizations\/acme\/issues/);
  expect(await session()).toMatchObject({ operator: false, scoped: true, role: "manager", provider: "Company" });
  // A provider cannot rename a person who has a confirmed address.
  const people = await (await page.request.get(origin + "/internal/members")).json();
  expect(people).toMatchObject([{ email: owner.email, user: { email: owner.email } }]);
  expect(JSON.stringify(people)).not.toContain("unverified");
  expect((await session()).email).toBe(owner.email);
  expect((await page.request.post(origin + "/internal/projects", { data: { name: "Scoped" } })).status()).toBe(201);
  expect((await page.request.post(origin + "/internal/teams", { data: { slug: "testing" } })).status()).toBe(201);
  const minted = await page.request.post(origin + "/internal/tokens", { data: { name: "cli", scopes: ["project:write", "org:read"] } });
  const auth = { authorization: `Bearer ${(await minted.json()).token}` };
  const read = (org: string) => fetch(origin + `/api/0/organizations/${org}/`, { headers: auth });
  expect((await read("beta")).status).toBe(404);
  expect((await (await read("acme")).json()).access).not.toContain("org:admin");
  for (const [method, path] of [["POST", "/internal/members"], ["PUT", "/internal/members/1"], ["DELETE", "/internal/organization"], ["PUT", "/internal/providers/1"], ["POST", "/internal/oidc/start"]] as const) {
    expect((await page.request.fetch(origin + path, { method, data: { connect: true } })).status(), path).toBe(404);
  }
  await database.sql("update members set role='member' where organization_id=1");
  expect((await session()).role).toBe("member");
  expect((await page.request.post(origin + "/internal/projects", { data: { name: "Denied" } })).status()).toBe(403);
  expect((await fetch(origin + "/api/0/projects/acme/scoped/", { method: "PUT", headers: auth, body: "{}" })).status).toBe(403);
  for (const path of ["/internal/operator/system", "/internal/sessions", "/internal/providers", "/api/0/users/me/"]) {
    expect((await page.request.get(origin + path)).status(), path).toBe(404);
  }
  expect((await page.request.get(origin + "/internal/projects", { headers: { "X-Organization": "beta" } })).status()).toBe(404);
  expect((await page.request.post(origin + "/internal/organizations", { data: { name: "New" } })).status()).toBe(404);
  await page.request.post(origin + "/internal/logout");
  expect(await session()).toBeNull();
  const admin = await login();
  expect(admin.status()).toBe(202);
  expect((await page.request.post(origin + "/_allauth/browser/v1/auth/2fa/authenticate", { data: { code: codes[1] } })).status()).toBe(204);
  expect((await session()).operator).toBe(true);
  await page.request.post(origin + "/internal/logout");
  expect(await session()).toBeNull();
});

test("organization login pauses during deletion, rejects removed members and permits operator recovery", async ({ page, database }) => {
  const { server, setup, origin, options } = await dex(database, page, owner.email, true, false, true);
  const data = { ...provider, preset: "", issuer: options.env.OIDC_ISSUER };
  const manage = (path: string, method: string, body?: object) => fetch(server.url + "/internal/" + path, {
    method, headers: { cookie: setup.cookie, "X-Organization": "acme" }, body: JSON.stringify(body),
  });
  expect((await manage("providers", "POST", data)).status).toBe(201);
  const enter = async () => {
    await page.goto(origin + "/login/acme");
    await page.getByText("Log in with Company").click();
    await dexPassword(page, owner.email);
  };
  await enter();
  await expect(page).toHaveURL(/organizations\/acme\/issues/);
  const session = async () => (await (await page.request.get(origin + "/internal/session")).json()).member;
  const alias = (await session()).account;
  expect(alias).toBe("member:2");
  const directory = await (await manage("operator/users", "GET")).json();
  expect(directory.items.find((u: { id: string }) => u.id === "2").name).toContain("Company (unverified");
  await page.goto(origin + "/organizations/acme/profile");
  await expect(page.getByText(/Ask the operator/)).toContainText("password-link member:2");
  const token = (await (await page.request.post(origin + "/internal/tokens", { data: { name: "cli", scopes: ["org:read"] } })).json()).token;
  const api = () => fetch(origin + "/api/0/", { headers: { authorization: "Bearer " + token } });
  expect((await api()).status).toBe(200);
  const rotate = await manage("providers/1", "PUT", { secret: "replacement", issuer: "https://other.test", clientID: "other" });
  expect(rotate.status).toBe(204);
  expect((await api()).status).toBe(200);
  expect((await session()).account).toBe(alias);
  const list = await (await manage("providers", "GET")).json();
  expect(list).toMatchObject([{ id: 1, issuer: data.issuer, clientID: data.clientID }]);
  expect(JSON.stringify(list)).not.toContain("replacement");
  expect((await manage("providers/1", "PUT", { secret: data.secret })).status).toBe(204);
  expect((await manage("organization", "DELETE", { name: "Acme" })).status).toBe(204);
  expect(await session()).toBeNull();
  expect(await (await page.request.get(origin + "/internal/oidc/providers/acme")).json()).toEqual([]);
  expect((await manage("organization", "DELETE", { name: "Acme", cancelDeletion: true })).status).toBe(204);
  expect((await session()).account).toBe(alias);
  expect((await manage("operator/users/2", "PUT", { action: "suspend" })).status).toBe(204);
  expect(await session()).toBeNull();
  await enter();
  await expect(page).toHaveURL(/oidc=failed/);
  expect((await manage("operator/users/2", "PUT", { action: "restore" })).status).toBe(204);
  await enter();
  await expect(page).toHaveURL(/organizations\/acme\/issues/);
  const nextToken = (await (await page.request.post(origin + "/internal/tokens", { data: { name: "cli", scopes: ["org:read"] } })).json()).token;
  expect((await manage("members/2", "DELETE")).status).toBe(204);
  expect((await fetch(origin + "/api/0/", { headers: { authorization: "Bearer " + nextToken } })).status).toBe(401);
  expect(await session()).toBeNull();
  await enter();
  await expect(page).toHaveURL(/oidc=failed/);
  expect(await database.sql("select count(*) from users")).toBe("2");
  expect((await manage("providers/1", "DELETE")).status).toBe(204);
  const link = new URL(await docker("exec", server.container, "/failsafe", "password-link", alias));
  const password = "swan berry forest";
  expect((await page.request.put(origin + "/internal/reset-password", { data: {
    token: link.hash.slice(1), passwordNew: password, passwordVerify: password,
  } })).status()).toBe(204);
  expect((await page.request.post(origin + "/internal/login", { data: { email: alias, password } })).status()).toBe(204);
  expect((await session()).organization.slug).toBe("");
});

test("organization members work under attributed claims and confirm a separate mailbox once", async ({ page, database }) => {
  const smtp = await Smtp.start();
  try {
    const { origin, options, server, setup } = await dex(database, page, owner.email, true, false, true, smtp);
    const data = { ...provider, preset: "", issuer: options.env.OIDC_ISSUER };
    expect((await fetch(server.url + providers, { method: "POST", headers: setup, body: JSON.stringify(data) })).status).toBe(201);
    const project = await createProject(server, setup);
    await post(dsnFor(project, server), envelope(newId()));
    const [issue] = await listIssues(server, setup);
    const enter = async () => {
      await page.context().clearCookies();
      await page.goto(origin + "/login/acme");
      await page.getByText("Log in with Company").click();
      await dexPassword(page, owner.email);
      await expect(page).toHaveURL(/organizations\/acme\/issues/);
    };
    await enter();
    expect((await page.request.get(origin + "/internal/feedback")).status()).toBe(200);
    const rule = await page.request.post(origin + "/internal/alert-rules", { data: { name: "Failures", project: project.slug, quantity: 1, minutes: 5, recipients: [{ kind: "webhook", address: "https://example.com/hook" }] } });
    expect(rule.status()).toBe(201);
    const issued = await page.request.post(origin + "/internal/tokens", { data: { name: "Release", scopes: ["project:read", "project:releases", "org:read"] } });
    const token = (await issued.json()).token;
    const upload = await runCli("2", { url: server.url, token, org: "acme", project: project.slug }, "sourcemaps", "upload", "--release", "shop@1", await buildMinifiedApp());
    expect(upload.code).toBe(0);
    expect((await page.request.get(origin + "/internal/releases/shop@1/files")).status()).toBe(200);
    const path = origin + "/internal/issues/" + issue!.id;
    expect((await page.request.put(origin + "/internal/issues?id=" + issue!.id, { data: { status: "resolved", assignedTo: "user:2" } })).ok()).toBe(true);
    expect((await page.request.post(path + "/comments", { data: { text: "Fixed" } })).status()).toBe(201);
    for (const url of [origin + "/internal/members", origin + "/internal/assignees?id=" + issue!.id, path + "/comments", path]) {
      const people = await (await page.request.get(url)).text();
      expect(people, url).toContain("Company");
      expect(people).toContain("unverified");
      expect(people).toContain(owner.email);
      expect(people).not.toContain("@accounts.invalid");
    }
    await page.goto(origin + "/organizations/acme/members");
    await expect(page.getByText(/unverified/).first()).toBeVisible();
    await evidence(page, "organization-members");
    await page.goto(origin + "/organizations/acme/profile");
    await page.getByLabel("Display name").fill("Casey");
    await page.getByRole("button", { name: "Save profile" }).click();
    await expect(page.getByText("Profile saved")).toBeVisible();
    await evidence(page, "organization-profile");
    const email = "real@example.net";
    await page.getByLabel("Account email").fill(email);
    await page.getByRole("button", { name: "Send confirmation" }).click();
    await expect.poll(() => smtp.recipients()).toEqual([email]);
    expect(await database.sql("select count(*) from users where email='real@example.net'")).toBe("0");
    const proof = (n: number) => new URL(smtp.mails[n]!.mail.text!.match(/https?:\/\/\S+/)![0]).hash.slice(1);
    const confirm = () => page.request.post(origin + "/internal/confirm-email", { data: { token: proof(0) } });
    await database.sql("insert into organizations(name,slug) values('Beta','beta'); insert into members(organization_id,user_id,role) values(2,2,'member')");
    expect((await confirm()).status()).toBe(400);
    expect((await page.request.put(origin + "/api/0/users/me/", { data: { name: "Blocked" } })).status()).toBe(404);
    await database.sql("delete from members where organization_id=2 and user_id=2");
    expect((await confirm()).status()).toBe(204);
    const known = await (await fetch(server.url + "/internal/members", { headers: setup })).json();
    expect(known.find((m: { user: { id: string } }) => m.user.id === "2")).toMatchObject({ email, user: { name: "Casey" } });
    const discussion = await (await fetch(server.url + "/internal/issues/" + issue!.id + "/comments", { headers: setup })).json();
    expect(discussion[0].user).toMatchObject({ email, name: "Casey" });
    expect((await page.request.post(origin + "/internal/recover", { data: { email } })).status()).toBe(204);
    await expect.poll(() => smtp.recipients()).toEqual([email, email]);
    const password = "salmon lake green";
    expect((await page.request.put(origin + "/internal/reset-password", { data: { token: proof(1), passwordNew: password, passwordVerify: password } })).status()).toBe(204);
    await database.sql("update members set role='manager' where user_id=2");
    await enter();
    expect((await (await page.request.get(origin + "/internal/session")).json()).member.role).toBe("manager");
    for (const [method, endpoint] of [["POST", "/api/0/users/me/emails/"], ["PUT", "/api/0/users/me/emails/"], ["PUT", "/api/0/users/me/"], ["PUT", "/api/0/users/me/password/"], ["POST", "/internal/mfa/setup"], ["POST", "/internal/keys/start"]] as const) {
      expect((await page.request.fetch(origin + endpoint, { method, data: { email: "attacker@example.org", name: "Imposter", passwordNew: "replacement" } })).status(), endpoint).toBe(404);
    }
    expect((await page.request.post(origin + "/internal/login", { data: { email, password } })).status()).toBe(204);
    expect((await (await page.request.get(origin + "/internal/session")).json()).member).toMatchObject({ confirmed: true, email, name: "Casey" });
  } finally { await smtp.stop(); }
});

test("organization discovery rechecks Docker DNS and blocks private token hosts", async ({ database }) => {
  // This internal bridge has no host address or gateway to the internet. Use a
  // globally classified AS112 prefix so discovery exercises the public dialer.
  const run = process.env.E2E_RUN!;
  const network = `${run}-issuer`;
  const alias = `${run}-login`;
  const issuer = `http://${alias}:8080`;
  let contacts = 0;
  const receiver = createServer((_req, res) => { contacts++; res.end("unexpected"); });
  receiver.listen(0, "0.0.0.0");
  await once(receiver, "listening");
  const port = (receiver.address() as { port: number }).port;
  const metadata = JSON.stringify({ issuer, authorization_endpoint: issuer + "/auth",
    token_endpoint: `http://host.docker.internal:${port}/token`, jwks_uri: issuer + "/keys" });
  const key = randomBytes(32).toString("base64");
  const env = { FAILSAFE_MFA_KEY: key, FAILSAFE_URL: "http://localhost:8000" };
  const configure = await Server.start(database, { env: { ...env, SOCIAL_AUTH_BLOCK_PRIVATE_IPS: "false" } });
  const session = await setUp(configure);
  const server = await Server.start(database, { env });
  const start = () => fetch(server.url + "/internal/oidc/start", { method: "POST", body: JSON.stringify({ provider: 1 }) });
  const fixture = `${run}-discovery`;
  try {
    await docker("network", "create", "--internal", "--subnet", "192.31.196.240/28", "--opt", "com.docker.network.bridge.inhibit_ipv4=true", network);
    await docker("network", "connect", network, server.container);
    await docker("run", "-d", "--name", fixture, "--network", network, "--network-alias", alias, "--label", `failsafe-e2e=${run}`,
      "-e", `DISCOVERY=${metadata}`, "--entrypoint", "/bin/sh", "busybox:1.37.0", "-ec",
      'mkdir -p /tmp/www/.well-known; echo "$DISCOVERY" >/tmp/www/.well-known/openid-configuration; exec busybox httpd -f -p 8080 -h /tmp/www');
    await until("discovery server", async () => (await docker("exec", fixture, "wget", "-qO-", "http://127.0.0.1:8080/.well-known/openid-configuration")) === metadata);
    const created = await fetch(configure.url + providers, { method: "POST", headers: session,
      body: JSON.stringify({ ...provider, issuer, preset: "" }) });
    expect(created.status).toBe(201);
    const response = await start();
    expect(response.status).toBe(200);
    const params = new URL((await response.json()).url).searchParams;
    expect(params.get("scope")?.split(" ")).toContain("profile");
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const callback = await fetch(server.url + `/internal/oidc/callback/1?state=${params.get("state")}&code=fixture`,
      { headers: { cookie }, redirect: "manual" });
    expect(callback.headers.get("location")).toBe("/login?oidc=failed");
    expect(contacts).toBe(0);
    await docker("network", "disconnect", network, fixture);
    await docker("network", "connect", "--alias", alias, run, fixture);
    await until("private alias", async () => (await docker("exec", fixture, "wget", "-qO-", issuer + "/.well-known/openid-configuration")) === metadata);
    expect((await start()).status).toBe(503);
  } finally {
    receiver.close();
    await docker("rm", "-f", fixture).catch(() => {});
    await docker("network", "disconnect", network, server.container).catch(() => {});
    await docker("network", "rm", network).catch(() => {});
  }
});
