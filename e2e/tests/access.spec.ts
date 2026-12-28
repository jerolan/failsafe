import { Database, expect, Server, setUp, test } from "../harness.ts";

test("the operator sets up the server, logs out, and logs in", async ({ server, page, context }) => {
  await page.goto(server.url);
  await expect(page.getByRole("heading", { name: "Set up Failsafe" })).toBeVisible();

  // A stranger who finds the server does not have the code.
  await page.getByLabel("Setup code").fill("0123456789abcdef0123456789abcdef");
  await page.getByLabel("Organization name").fill("Acme Tools");
  await page.getByLabel("Email").fill("ana@example.com");
  await page.getByLabel("Password").fill("correct horse");
  await page.getByRole("button", { name: "Create and log in" }).click();
  await expect(page.getByText("The setup code is not correct")).toBeVisible();

  // The operator opens the address from the server log.
  const code = await server.setupCode();
  await page.goto("about:blank");
  await page.goto(`${server.url}/setup#${code}`);
  await expect(page.getByLabel("Setup code")).toHaveValue(code);
  await page.getByLabel("Organization name").fill("Acme Tools");
  await page.getByLabel("Email").fill("ana@example.com");
  await page.getByLabel("Password").fill("correct horse");
  await page.getByRole("button", { name: "Create and log in" }).click();
  await expect(page.getByRole("banner").getByText("Acme Tools")).toBeVisible();

  const cookies = await context.cookies();
  expect(cookies).toHaveLength(1);
  expect(cookies[0]).toMatchObject({ httpOnly: true, sameSite: "Lax" });
  const stolen = `failsafe_session=${cookies[0]!.value}`;
  expect((await session(server, stolen)).member.email).toBe("ana@example.com");

  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page.getByRole("heading", { name: "Log in to Failsafe" })).toBeVisible();
  expect((await session(server, stolen)).member, "logout ends the session on the server").toBeNull();

  // A page that needs a session sends the visitor to the login, and back.
  await page.goto(`${server.url}/some/page?x=1`);
  await page.getByLabel("Email").fill("ANA@example.com");
  await page.getByLabel("Password").fill("wrong password");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByRole("alert")).toHaveText("The email or password is not correct");
  await page.getByLabel("Password").fill("correct horse");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe("/organizations/acme-tools/some/page?x=1");
});

test("setup works once, also when requests race", async ({ database }) => {
  const [first, second] = await Promise.all([Server.start(database), Server.start(database)]);
  const code = await first!.setupCode();
  const attempts = await Promise.all(
    [first, second, first, second].map((server, i) =>
      post(server!, "/internal/setup", { code, organization: `Org ${i}`, email: `u${i}@example.com`, password: "correct horse" }),
    ),
  );
  expect(attempts.map((r) => r.status).sort()).toEqual([204, 409, 409, 409]);
  const late = await post(first!, "/internal/setup", { code, organization: "Late", email: "late@example.com", password: "correct horse" });
  expect(late.status).toBe(409);

  // After setup, a start does not print a code again.
  await first!.kill();
  const restarted = await Server.start(database);
  expect(await restarted.logs()).not.toContain("/setup#");
});

test("setup explains invalid input", async ({ server }) => {
  const valid = { code: await server.setupCode(), organization: "Acme", email: "ana@example.com", password: "correct horse" };
  for (const [field, value] of [["organization", " "], ["email", "Ana <ana@example.com>"], ["password", "short"], ["password", "ñandúes"]] as const) {
    const response = await post(server, "/internal/setup", { ...valid, [field]: value });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ field });
  }
  // The limits count characters, not bytes.
  const accents = await post(server, "/internal/setup", { ...valid, organization: "ñ".repeat(100), password: "ñ".repeat(256) });
  expect(accents.status).toBe(204);
  expect((await post(server, "/internal/login", { email: valid.email, password: "ñ".repeat(256) })).status).toBe(204);
});

test("the private API needs a session and rejects other sites", async ({ server }) => {
  const { cookie } = await setUp(server);
  expect((await fetch(`${server.url}/internal/projects`)).status).toBe(401);
  expect((await fetch(`${server.url}/internal/anything`, { headers: { cookie: "failsafe_session=invented" } })).status).toBe(401);
  const crossSite = await fetch(`${server.url}/internal/logout`, {
    method: "POST",
    headers: { cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  });
  expect(crossSite.status).toBe(403);
  expect((await session(server, cookie)).member).not.toBeNull();
});

test("logins are limited across replicas", async ({ database }) => {
  const [first, second] = await Promise.all([Server.start(database), Server.start(database)]);
  await setUp(first!);
  const attempts = await Promise.all(
    Array.from({ length: 12 }, (_, i) => post(i % 2 ? first! : second!, "/internal/login", { email: "owner@example.com", password: `guess ${i}` })),
  );
  const codes = attempts.map((r) => r.status);
  expect(codes.filter((code) => code === 400)).toHaveLength(10);
  expect(codes.filter((code) => code === 429)).toHaveLength(2);
  // The correct password does not pass the limit either, but other users do.
  expect((await post(first!, "/internal/login", { email: "Owner@example.com", password: "correct horse" })).status).toBe(429);
  expect((await post(second!, "/internal/login", { email: "other@example.com", password: "x" })).status).toBe(400);

  expect(await database.sql("select max(resets_at) <= now() + interval '1 minute' from rate_limits")).toBe("t");
  await database.sql("update rate_limits set resets_at = now()"); // One minute later.
  // Correct logins count too, as in Sentry.
  const logins = [];
  for (let i = 0; i < 11; i++) logins.push((await post(second!, "/internal/login", { email: "owner@example.com", password: "correct horse" })).status);
  expect(logins).toEqual([...Array(10).fill(204), 429]);
});

test("cookies need HTTPS when the public address uses it", async () => {
  const server = await Server.start(await Database.create(), { env: { FAILSAFE_URL: "https://errors.example.com" } });
  expect((await setUp(server)).header).toContain("; Secure");
});

test("a session ends after its lifetime, and its data is deleted", async ({ server, database }) => {
  const { cookie } = await setUp(server);
  await database.sql("update sessions set expires_at = now()"); // Thirty days later.
  expect((await session(server, cookie)).member).toBeNull();
  await server.kill();
  await server.restart();
  await expect.poll(() => database.sql("select count(*) from sessions")).toBe("0");
});

const post = (server: Server, path: string, body: unknown) => fetch(server.url + path, { method: "POST", body: JSON.stringify(body) });
const session = async (server: Server, cookie: string) => (await fetch(`${server.url}/internal/session`, { headers: { cookie } })).json();
