import { generateKeyPairSync, randomUUID, randomBytes, sign } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, Server, setUp, test, docker, owner, until, type Database } from "../harness.ts";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { queuedWrites } from "../queued-writes.ts";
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

async function dex(database: Database, page: Page, email = "person@example.org", signup = true, holdCallbacks = false, organization = false) {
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
  const server = await Server.start(database, options);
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
  await expect(page.getByRole("alert").filter({ hasText: /Security changes require a login within three hours/ })).toBeVisible();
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
  await evidence(page, "organization-providers");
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
    expect((await page.request.get(origin + "/internal/tokens")).ok()).toBe(false);
    if (slug === "beta") {
      expect((await fetch(server.url + providers + "/2", { method: "DELETE", headers: beta })).status).toBe(204);
      expect((await (await page.request.get(origin + "/internal/session")).json()).member).toBeNull();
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
  // The same issuer and subject now have a confirmed instance identity too.
  await page.context().clearCookies();
  await page.goto(origin + "/login/acme");
  await page.getByText("Log in with Company").click();
  await dexPassword(page);
  await expect(page).toHaveURL(origin + "/organizations/acme/issues");
  const active = await (await page.request.get(origin + "/internal/session")).json();
  expect(active.member.email).toMatch(/@accounts\.invalid$/);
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
  expect(await session()).toMatchObject({ operator: false, scoped: true, role: "member", email: owner.email });
  for (const path of ["/internal/tokens", "/internal/operator/system", "/internal/sessions", "/internal/providers", "/api/0/users/me/"]) {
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
  const alias = (await session()).email;
  expect(alias).toMatch(/@accounts\.invalid$/);
  expect((await manage("organization", "DELETE", { name: "Acme" })).status).toBe(204);
  expect(await session()).toBeNull();
  expect(await (await page.request.get(origin + "/internal/oidc/providers/acme")).json()).toEqual([]);
  expect((await manage("organization", "DELETE", { name: "Acme", cancelDeletion: true })).status).toBe(204);
  expect((await session()).email).toBe(alias);
  expect((await manage("operator/users/2", "PUT", { action: "suspend" })).status).toBe(204);
  expect(await session()).toBeNull();
  await enter();
  await expect(page).toHaveURL(/oidc=failed/);
  expect((await manage("operator/users/2", "PUT", { action: "restore" })).status).toBe(204);
  await enter();
  await expect(page).toHaveURL(/organizations\/acme\/issues/);
  expect((await manage("members/2", "DELETE")).status).toBe(204);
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
