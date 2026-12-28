import { envelope, newId, post } from "../corpus.ts";
import { createProject, createToken, dsnFor, expect, owner, Server, setUp, test, until } from "../harness.ts";
import { Smtp } from "../smtp.ts";

test("a team change during SMTP negotiation stops the message before DATA", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const server = await Server.start(database, smtp.options());
    const session = await setUp(server);
    const project = await createProject(server, session);
    const token = await createToken(server, session, ["team:admin", "project:admin"]);
    const response = await fetch(server.url + "/internal/alert-rules", {
      method: "POST", headers: session,
      body: JSON.stringify({ project: project.slug, name: "Team", quantity: 1, minutes: 1, recipients: [{ kind: "members" }, { kind: "email", address: "fixed@example.com" }] }),
    });
    expect(response.status).toBe(201);
    const { id } = await response.json();
    let removed = 0;
    smtp.refuse = async to => {
      if (to === owner.email) {
        const result = await fetch(server.url + "/api/0/projects/acme/shop/teams/acme/", { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
        removed = result.status;
      }
      return undefined;
    };
    await post(dsnFor(project, server), envelope(newId()));
    await until("project leaves the team", async () => removed !== 0);
    expect(removed).toBe(200);
    await expect.poll(async () => {
      const result = await fetch(`${server.url}/internal/alert-rules/${id}/alerts`, { headers: session });
      return (await result.json())[0].deliveries;
    }).toEqual([expect.objectContaining({ address: "fixed@example.com", delivered_at: expect.any(String) })]);
    expect(smtp.recipients()).toEqual(["fixed@example.com"]);
  } finally { await smtp.stop(); }
});


test("only the account can override visible projects and reset to its default", async ({ server }) => {
  const { cookie } = await setUp(server);
  const project = await createProject(server, { cookie });
  const id = new URL(project.dsn).pathname.split("/").at(-1)!;
  const request = (body?: unknown, account = "me") => fetch(`${server.url}/api/0/users/${account}/notifications/alerts/`, {
    method: body ? "PUT" : "GET", headers: { cookie }, body: JSON.stringify(body),
  });
  expect((await request(undefined, "999")).status).toBe(404);
  expect((await request({ [id]: 2 })).status).toBe(400);
  expect((await request({ [id]: 0, 999: 1 })).status).toBe(400);
  expect((await request({ 999: 1 })).status).toBe(404);
  expect((await request({ [id]: 0 })).status).toBe(204);
  expect(await (await request()).json()).toEqual({ [id]: 0 });
  expect((await request({ [id]: -1 })).status).toBe(204);
  expect(await (await request()).json()).toEqual({});
});

test("a fixed address takes priority over a matching team subscription", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const server = await Server.start(database, smtp.options());
    const { cookie } = await setUp(server);
    const project = await createProject(server, { cookie });
    const response = await fetch(server.url + "/internal/alert-rules", {
      method: "POST", headers: { cookie },
      body: JSON.stringify({ project: project.slug, name: "Both", quantity: 1, minutes: 1, recipients: [{ kind: "members" }, { kind: "email", address: owner.email }] }),
    });
    expect(response.status).toBe(201);
    const { id } = await response.json();
    await post(dsnFor(project, server), envelope(newId()));
    await until("one fixed notification", async () => smtp.mails.length > 0);
    await expect.poll(async () => {
      const result = await fetch(`${server.url}/internal/alert-rules/${id}/alerts`, { headers: { cookie } });
      return (await result.json())[0].deliveries;
    }).toEqual([expect.objectContaining({ address: owner.email, delivered_at: expect.any(String) })]);
    expect(smtp.recipients()).toEqual([owner.email]);
  } finally { await smtp.stop(); }
});
