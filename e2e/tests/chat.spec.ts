import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { newId, post } from "../corpus.ts";
import { createProject, docker, dsnFor, expect, logIn, Server, test, until } from "../harness.ts";

const hostile = 'Checkout "@everyone" @**all** <!channel> <users/all> <at user_id="all"> [x](https://evil.example)';
const refusals = {
  slack: [400, "invalid_payload"],
  discord: [400, '{"code":50035,"message":"Invalid Form Body"}'],
  googlechat: [403, '{"error":{"code":403,"message":"Permission denied"}}'],
  teams: [400, '{"error":{"code":"InvalidRequestContent","message":"Invalid request"}}'],
  ntfy: [403, '{"code":40301,"http":403,"error":"forbidden"}'],
  zulip: [400, '{"result":"error","msg":"Channel does not exist"}'],
  feishu: [200, '{"code":19024,"msg":"Key Words Not Found"}'],
} as const;

test("chat receivers accept tests and alerts and explain refusals", async ({ database, context, page }) => {
  test.slow();
  const server = await Server.start(database, { env: { ALLOW_PRIVATE_WEBHOOKS: "true", ALLOW_PRIVATE_MONITORS: "true" } });
  const errors: unknown[] = [];
  const deliveries = new Map<string, string[]>();
  const notices = new Map<string, string[]>();
  let up = false;
  let mode = "accept";
  let redirects = 0;
  const receiver = createServer(async (req, res) => {
    try {
      if (req.url === "/probe") {
        res.writeHead(up ? 200 : 503).end("private target body");
        return;
      }
      const kind = req.url!.startsWith("/api/v1/messages") ? "zulip" : req.url!.split(/[/?]/)[1] as keyof typeof refusals;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString();
      expect(req.method).toBe("POST");
      const id = req.headers["failsafe-delivery"] as string;
      expect(id).toBeTruthy();
      let text = raw;
      if (kind === "zulip") {
        expect(req.headers.authorization).toBe(`Basic ${Buffer.from("bot@example.org:fixture").toString("base64")}`);
        expect(req.headers["content-type"]).toContain("application/x-www-form-urlencoded");
        const data = new URLSearchParams(raw);
        expect(Object.fromEntries(data)).toMatchObject({ type: "channel", to: "errors", topic: "Failsafe alerts" });
        text = data.get("content")!;
      } else if (kind === "ntfy") {
        expect(req.headers.title).toContain("Failsafe");
        expect(req.headers.markdown).toBeUndefined();
        expect(req.headers["content-type"]).toContain("text/plain");
        expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(4096);
      } else {
        expect(req.headers["content-type"]).toBe("application/json");
        const body = JSON.parse(raw);
        switch (kind) {
          case "slack":
            expect(body.blocks.length).toBeLessThanOrEqual(50);
            expect(body.blocks[0].type).toBe("section");
            expect(body.blocks[0].text.type).toBe("plain_text");
            if (mode === "deliver") {
              expect(body.blocks).toHaveLength(2);
              expect(body.blocks[1].text).toEqual({ type: "mrkdwn", verbatim: true, text: expect.stringMatching(/^<http:\/\/localhost:8000\/organizations\/acme\/issues\/\d+\|View issue>$/) });
            }
            text = body.blocks[0].text.text;
            expect(text.length).toBeLessThanOrEqual(3000);
            break;
          case "discord":
            expect(req.url).toContain("wait=true");
            expect(body.allowed_mentions.parse).toEqual([]);
            text = body.content;
            expect(text.length).toBeLessThanOrEqual(2000);
            break;
          case "googlechat":
            expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(32000);
            expect(body.cardsV2).toHaveLength(1);
            text = body.cardsV2[0].card.sections[0].widgets[0].textParagraph.text;
            break;
          case "teams":
            expect(body.type).toBe("message");
            expect(body.attachments[0]).toMatchObject({ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: { type: "AdaptiveCard" } });
            expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(28000);
            const block = body.attachments[0].content.body[0];
            expect(block.type).toBe("RichTextBlock");
            expect(block.inlines).toEqual([{ type: "TextRun", text: expect.any(String) }]);
            text = block.inlines[0].text;
            break;
          case "feishu":
            expect(body.msg_type).toBe("post");
            expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(20000);
            const paragraphs = body.content.post.zh_cn.content;
            expect(paragraphs).toEqual([[{ tag: "text", text: expect.any(String) }]]);
            text = paragraphs[0][0].text;
        }
      }
      expect(text).toContain("Failsafe");
      if (mode === "uptime") {
        expect(text).toContain("/organizations/acme/uptime/");
        expect(text).not.toContain("/probe");
        expect(text).not.toContain("private target body");
        if (text.includes("Store is down")) expect(text).toContain("Wrong status");
        else expect(text).toContain("Store is back up");
        if (kind === "slack") expect(JSON.parse(raw).blocks[1].text.text).toContain("|View monitor>");
        notices.set(kind, [...(notices.get(kind) ?? []), text]);
      }
      if (mode === "redirect") {
        redirects++;
        res.writeHead(302, { location: "/slack" }).end();
        return;
      }
      if (mode === "echo") {
        res.writeHead(400).end(`<b>error</b> ${req.url} ${"😀".repeat(500)}`);
        return;
      }
      if (mode === "refuse") {
        const [status, message] = refusals[kind];
        res.writeHead(status).end(message);
        return;
      }
      if (mode === "deliver") {
        for (const part of ["Checkout", "production", "acme", "/organizations/acme/issues/"]) expect(text).toContain(part);
        expect(raw).not.toContain("chatNeedle");
        expect(text).toContain("account");
        expect(text).toContain("email");
        expect(text).not.toContain("�");
        if (kind === "discord") {
          expect(text).toContain(String.raw`Checkout "@everyone" @\*\*all\*\* \<!channel\> \<users/all\> \<at user\_id="all"\> \[x\](https://evil.example)`);
        } else if (kind === "googlechat") {
          expect(text).toContain(hostile.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
          expect(text.replaceAll("<br>", "")).not.toContain("<");
        } else if (kind === "zulip") {
          expect(text).toContain(`~~~text\nIssue: ${hostile}\n`);
          expect(text).toMatch(/\n~~~\nhttp:\/\/localhost:8000\/organizations\/acme\/issues\/\d+$/);
        } else {
          expect(text).toContain(hostile);
        }
        const ids = deliveries.get(kind) ?? [];
        ids.push(id);
        deliveries.set(kind, ids);
        if (ids.length === 1) {
          res.writeHead(503).end("private receiver reply");
          return;
        }
      }
      res.writeHead(kind === "teams" ? 202 : 200).end({
        slack: "ok", discord: '{"id":"123","content":"Failsafe"}', googlechat: '{"name":"spaces/a/messages/b"}',
        ntfy: '{"id":"example","event":"message","topic":"ntfy"}', teams: "", zulip: '{"result":"success","id":42}', feishu: '{"code":0}',
      }[kind]);
    } catch (error) {
      errors.push(error);
      res.writeHead(400).end();
    }
  });
  try {
    await new Promise<void>((resolve) => receiver.listen(0, resolve));
    const url = `http://host.docker.internal:${(receiver.address() as AddressInfo).port}`;
    const cookie = await logIn(server, context);
    const project = await createProject(server, { cookie });
    await page.goto(`${server.url}/alerts/new`);
    await page.getByLabel("Name").fill("Checkout errors");
    const recipients = Object.keys(refusals).map((kind) => kind === "zulip" ? { kind, address: url, zulip: { email: "bot@example.org", key: "fixture", channel: "errors" }, tags: ["customer"] } : { kind, address: `${url}/${kind}`, tags: ["customer"] });
    const send = (path: string, body: unknown) => fetch(`${server.url}/internal/${path}`, { method: "POST", headers: { cookie }, body: JSON.stringify(body) });
    for (const recipient of recipients) {
      mode = "accept";
      const ok = await send("alert-tests", { project: project.slug, ...recipient });
      expect(errors).toEqual([]);
      expect(ok.status, `${recipient.kind}: ${await ok.text()}`).toBe(204);
      mode = "refuse";
      const failed = await send("alert-tests", { project: project.slug, ...recipient });
      expect(failed.status).toBe(400);
      expect((await failed.json()).detail).toContain(refusals[recipient.kind as keyof typeof refusals][1]);
    }
    for (const kind of ["webhook", "slack"]) {
      const failed = await send("alert-tests", { project: project.slug, kind, address: "http://127.0.0.1:1/pathSecret?token=querySecret" });
      const problem = (await failed.json()).detail;
      expect(problem).toMatch(/Cannot reach the receiver: .*connection refused/);
      expect(problem).not.toMatch(/pathSecret|querySecret/);
    }
    const bot = recipients.find(r => r.kind === "zulip")!;
    const duplicate = await send("alert-rules", { project: project.slug, name: "Zulip", quantity: 1, minutes: 1, recipients: [bot, { ...bot, zulip: { ...bot.zulip, channel: "other" } }] });
    expect(duplicate.status).toBe(400);
    expect((await duplicate.json()).detail).toContain("one channel per Zulip server");
    mode = "redirect";
    for (const recipient of recipients) {
      const redirect = await send("alert-tests", { project: project.slug, ...recipient });
      expect((await redirect.json()).detail).toContain("does not follow redirects");
    }
    expect(redirects).toBe(7);
    mode = "echo";
    const echo = await send("alert-tests", { project: project.slug, kind: "slack", address: `${url}/slack/pathSecret?token=querySecret` });
    const detail = (await echo.json()).detail;
    expect(detail).toContain("<b>error</b>");
    expect(detail).not.toMatch(/pathSecret|querySecret|�/);
    expect(detail.length).toBeLessThan(550);
    expect(await server.logs()).not.toMatch(/pathSecret|querySecret/);
    mode = "refuse";
    await page.getByLabel("Format").selectOption("feishu");
    await page.getByLabel("URL").fill(`${url}/feishu`);
    await page.getByLabel("Tags").fill("customer");
    const evidence = process.env.CHAT_EVIDENCE;
    if (evidence) await page.screenshot({ path: `${evidence}/t528-form.png`, fullPage: true });
    await page.getByRole("button", { name: "Send test" }).click();
    await expect(page.getByRole("alert")).toContainText("Key Words Not Found");
    if (evidence) await page.screenshot({ path: `${evidence}/t528-refused.png`, fullPage: true });
    mode = "deliver";
    const saved = await send("alert-rules", { project: project.slug, name: "Chat", uptime: true, quantity: 1, minutes: 1, recipients });
    expect(saved.status, await saved.text()).toBe(201);
    const event_id = newId();
    const privacy = await fetch(`${server.url}/internal/projects/shop`, {
      method: "PUT", headers: { cookie }, body: JSON.stringify({ scrubEmails: true }),
    });
    expect(privacy.status).toBe(200);
    const event = { event_id, message: hostile, environment: "production", tags: { customer: "acme account chatNeedle@example.com " + "😀".repeat(50) } };
    await post(dsnFor(project, server), `${JSON.stringify({ event_id })}\n{"type":"event"}\n${JSON.stringify(event)}\n`);
    await until("all chat retries", async () => errors.length > 0 || [...deliveries.values()].flat().length >= 14, 60000);
    expect(errors).toEqual([]);
    expect(deliveries.size).toBe(7);
    const logs = await server.logs();
    expect(logs).toContain("the receiver answered 503");
    expect(logs).not.toContain("private receiver reply");
    for (const ids of deliveries.values()) expect(ids).toEqual([ids[0], ids[0]]);
    mode = "uptime";
    const monitor = await send("monitors", { name: "Store", project: "1", url: url+"/probe", interval: 1, confirmationThreshold: 1 });
    expect(monitor.status).toBe(201);
    await until("outage at all seven receivers", async () => errors.length || notices.size === 7);
    expect(errors).toEqual([]);
    up = true;
    await until("recovery at all seven receivers", async () => errors.length || [...notices.values()].every(messages => messages.length >= 2));
    expect(errors).toEqual([]);
    for (const messages of notices.values()) expect(messages).toEqual([expect.stringContaining("Store is down"), expect.stringContaining("Store is back up")]);
  } finally {
    receiver.closeAllConnections();
    receiver.close();
    await docker("rm", "-f", server.container);
  }
});

test("chat tests reject private networks by default", async ({ server, context }) => {
  const cookie = await logIn(server, context);
  const project = await createProject(server, { cookie });
  for (const kind of Object.keys(refusals)) {
    const response = await fetch(`${server.url}/internal/alert-tests`, {
      method: "POST", headers: { cookie },
      body: JSON.stringify({ kind, project: project.slug, address: "http://localhost:8000/", zulip: { email: "bot@example.org", key: "fixture", channel: "errors" } }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).detail).toContain("internal network");
  }
});

test("changing a webhook format replaces the recipient at the same address", async ({ server, context, page }) => {
  const cookie = await logIn(server, context);
  await createProject(server, { cookie });
  await page.goto(`${server.url}/alerts/new`);
  await page.getByLabel("Name").fill("Team alert");
  await expect(page.getByLabel("Format")).toHaveValue("webhook");
  await page.getByLabel("URL").fill("https://chat.invalid/");
  await page.getByRole("button", { name: "Create rule" }).click();
  await expect(page.getByRole("heading", { name: "Team alert" })).toBeVisible();
  await page.getByLabel("Format").selectOption("zulip");
  await page.getByLabel("Bot email").fill("bot@example.org");
  await page.getByLabel("Bot API key").fill("fixture");
  await page.getByLabel("Channel").fill("errors");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Saved")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Format")).toHaveValue("zulip");
  await expect(page.getByLabel("Channel")).toHaveValue("errors");
});

test("published and new workers deliver generic and Slack formats once during upgrade", async ({ database, context }) => {
  test.slow();
  const env = { ALLOW_PRIVATE_WEBHOOKS: "true" };
  const image = process.env.FAILSAFE_PUBLISHED_IMAGE ?? "ghcr.io/jerolan/failsafe:main";
  expect(await docker("image", "inspect", "-f", "{{.Id}}", image)).not.toBe(await docker("image", "inspect", "-f", "{{.Id}}", process.env.FAILSAFE_IMAGE!));
  const old = await Server.start(database, { image, env });
  const cookie = await logIn(old, context);
  const project = await createProject(old, { cookie });
  const server = await Server.start(database, { env });
  const messages: { path: string; body: unknown }[] = [];
  const receiver = createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    messages.push({ path: req.url!, body: JSON.parse(body) });
    res.end("ok");
  });
  try {
    await new Promise<void>((resolve) => receiver.listen(0, resolve));
    const url = `http://host.docker.internal:${(receiver.address() as AddressInfo).port}`;
    const recipients = ["slack", "webhook"].map(kind => ({ kind, address: `${url}/${kind}` }));
    const saved = await fetch(`${server.url}/internal/alert-rules`, { method: "POST", headers: { cookie }, body: JSON.stringify({ project: project.slug, name: "Upgrade", quantity: 1, minutes: 1, recipients }) });
    expect(saved.status, await saved.text()).toBe(201);
    const event_id = newId();
    await post(dsnFor(project, old), `${JSON.stringify({ event_id })}\n{"type":"event"}\n${JSON.stringify({ event_id, message: "Checkout" })}\n`);
    await until("both deliveries committed", async () => await database.sql("select count(*) from alert_deliveries where delivered_at is not null") === "2", 60000);
    expect(await old.state()).toBe("running");
    expect(await server.state()).toBe("running");
    expect(messages).toHaveLength(2);
    const slack = messages.find(m => m.path === "/slack")?.body;
    const generic = messages.find(m => m.path === "/webhook")?.body;
    expect(slack).toMatchObject({ blocks: expect.arrayContaining([expect.objectContaining({ text: { type: "plain_text", text: expect.stringContaining("Checkout") } })]) });
    expect(slack).not.toHaveProperty("attachments");
    expect(generic).toMatchObject({ text: "Failsafe alert", attachments: [{ title: "Checkout" }] });
    expect(generic).not.toHaveProperty("blocks");
  } finally {
    receiver.closeAllConnections();
    receiver.close();
  }
});
