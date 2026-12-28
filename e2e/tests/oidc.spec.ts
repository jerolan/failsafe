import { expect, Server, setUp, test } from "../harness.ts";

const env = {
  FAILSAFE_URL: "http://localhost:8000", OIDC_ISSUER: "http://localhost:5556",
  OIDC_CLIENT_ID: "failsafe", OIDC_CLIENT_SECRET: "test-only",
};

test("enable OpenID after setup without depending on discovery for password login", async ({ database, page }) => {
  const old = await Server.start(database, { image: process.env.FAILSAFE_PUBLISHED_IMAGE! });
  await setUp(old);
  const server = await Server.start(database, { env });
  await page.goto(server.url);
  await expect(page.getByRole("button", { name: "Log in with OpenID Connect" })).toBeVisible();
});

import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { docker, owner, until, type Database } from "../harness.ts";

async function dex(database: Database, page: Page, email = "person@example.org", signup = true) {
  const run = process.env.E2E_RUN!;
  const name = `${run}-${randomUUID()}`;
  const issuer = `http://${name}:5556`;
  const config = {
    issuer, web: { http: "0.0.0.0:5556" }, storage: { type: "memory" },
    oauth2: { skipApprovalScreen: true }, enablePasswordDB: true,
    staticClients: [{ id: env.OIDC_CLIENT_ID, name: "Failsafe", secret: env.OIDC_CLIENT_SECRET,
      redirectURIs: [env.FAILSAFE_URL + "/internal/oidc/callback"] }],
    staticPasswords: [{ email, username: "person", userID: randomUUID(),
      hash: "$2b$12$cFSB0p.Q/p7JD.0OdIoirOCJp.JUYGZK0WY7yflRpUBRq.pd.tB12" }],
  };
  await docker("run", "-d", "--name", name, "--network", run, "--label", `failsafe-e2e=${run}`,
    "-p", "127.0.0.1::5556", "--entrypoint", "/bin/sh", "-e", `CONFIG=${JSON.stringify(config)}`,
    "ghcr.io/dexidp/dex:v2.44.0@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86", "-c", 'echo "$CONFIG" >/tmp/config.json && exec dex serve /tmp/config.json');
  const address = `http://${await docker("port", name, "5556/tcp")}`;
  await until("Dex discovery", async () => (await fetch(address + "/.well-known/openid-configuration")).ok);
  const options = { env: { ...env, OIDC_ISSUER: issuer, ENABLE_SOCIAL_APPS_USER_REGISTRATION: String(signup) } };
  const server = await Server.start(database, options);
  const setup = await setUp(server);
  // Browser runs outside Docker. Keep public origins and forward to the published ports.
  for (const [from, to] of [[issuer, address], [env.FAILSAFE_URL, server.url]] as const) {
    await page.route(from + "/**", async route => {
      const response = await route.fetch({ url: route.request().url().replace(from, to), maxRedirects: 0 });
      await route.fulfill({ response });
    });
  }
  return { server, options, setup };
}

async function authenticate(page: Page, email = "person@example.org") {
  await page.getByRole("button", { name: /with OpenID Connect|Connect OpenID Connect/ }).click();
  await page.locator('input[name=login]').fill(email);
  await page.locator('input[name=password]').fill("fixture-password");
  await page.locator('button[type=submit]').click();
}

test("Dex creates one confirmed user, signs in again and protects the last method", async ({ page, database }) => {
  await dex(database, page);
  await page.goto(env.FAILSAFE_URL);
  await authenticate(page);
  await expect(page.getByText("No organization yet")).toBeVisible();
  await page.goto(env.FAILSAFE_URL + "/profile");
  await page.getByRole("button", { name: "Disconnect OpenID Connect" }).click();
  await expect(page.getByText(/Add a password or passkey/)).toBeVisible();
  await page.context().clearCookies();
  await page.goto(env.FAILSAFE_URL);
  await authenticate(page);
  await expect(page.getByText("No organization yet")).toBeVisible();
  expect(await database.sql("select email_confirmed from users where not is_operator")).toBe("t");
});

test("Dex cannot claim an existing address or bypass closed signup", async ({ page, database }) => {
  await dex(database, page, owner.email, false);
  await page.goto(env.FAILSAFE_URL);
  await authenticate(page, owner.email);
  await expect(page.getByRole("alert")).toContainText("Profile");
  expect(await database.sql("select count(*) from users")).toBe("1");
});

import { createServer } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { queuedWrites } from "../queued-writes.ts";

test("both replicas reject invalid proofs and consume browser state exactly once", async ({ database }) => {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const provider = createServer((req, res) => {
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
      const data = encode({ alg: "RS256" }) + "." + encode(claims);
      const signature = sign("sha256", Buffer.from(data + (fault === "signature" ? "!" : "")), key.privateKey);
      res.end(JSON.stringify({ access_token: "fixture", token_type: "Bearer", id_token: `${data}.${signature.toString("base64url")}` }));
    });
  });
  provider.listen(0, "0.0.0.0");
  await once(provider, "listening");
  const issuer = `http://host.docker.internal:${(provider.address() as { port: number }).port}`;
  try {
    const options = { env: { ...env, OIDC_ISSUER: issuer, ENABLE_USER_REGISTRATION: "true" } };
    const a = await Server.start(database, options);
    await setUp(a);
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
    for (const fault of ["iss", "aud", "nonce", "signature", "exp", "email_verified"]) {
      refused(await (await start(fault))(b));
    }
    const old = await start();
    refused(await old(b, "bad"));
    refused(await old(b, "", ""));
    await database.sql("update oidc_flows set expires_at=now()");
    refused(await old(b));
    expect(await database.sql("select count(*) from users")).toBe("1");
    const [one, two] = await Promise.all([start(), start()]);
    const responses = await queuedWrites(database, () => one(a), () => two(b), "lock table users in share mode");
    for (const response of responses) expect(response.headers.get("location")).toBe("/");
    refused(await one(b));
    expect(await database.sql("select count(*) from users")).toBe("2");
  } finally { provider.close(); }
});
