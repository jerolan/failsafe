import { createHash, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { once } from "node:events";
import { chromium } from "@playwright/test";
import { createProject, dsnFor, expect, listIssues, logIn, Server, test } from "../harness.ts";

function address(dsn: string) {
  const url = new URL(dsn);
  return `${url.origin}/api${url.pathname}/security/?sentry_key=${url.username}`;
}

test("Chromium delivers both CSP formats over HTTPS", async ({ server, context, page }) => {
  const session = { cookie: await logIn(server, context) };
  const project = await createProject(server, session);
  await page.goto(`${server.url}/projects/${project.slug}`);
  await expect(page.getByLabel("CSP report address", { exact: true })).toHaveText(address(project.dsn));
  const endpoint = address(dsnFor(project, server));
  // Reporting endpoints require a secure origin. Terminate TLS in front of the real receiver.
  const pem = execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", "/CN=localhost", "-keyout", "-", "-out", "-"]);
  const received: string[] = [];
  const site = createServer({ key: pem, cert: pem }, async (req, res) => {
    if (req.method === "POST" && req.url === endpoint.slice(new URL(endpoint).origin.length)) {
      const type = req.headers["content-type"]!;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const result = await fetch(endpoint, { method: "POST", body: Buffer.concat(chunks), headers: { "Content-Type": type } });
      if (result.ok) received.push(type);
      res.writeHead(result.status).end();
      return;
    }
    const target = endpoint.replace(new URL(endpoint).origin, `https://${req.headers.host}`);
    const modern = req.url === "/modern";
    res.setHeader("Content-Type", "text/html");
    res.setHeader("Report-To", JSON.stringify({ group: "errors", max_age: 300, endpoints: [{ url: target }] }));
    res.setHeader("Reporting-Endpoints", `errors="${target}"`);
    res.setHeader("Content-Security-Policy", `img-src 'none'; ${modern ? "report-to errors" : `report-uri ${target}`}`);
    res.end(`<img src="https://${modern ? "two" : "one"}.example/logo">`);
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const spki = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(spki).digest("base64");
  const browser = await chromium.launchPersistentContext("", {
    // The headless shell queues Reporting API reports but cannot deliver them.
    channel: "chromium",
    args: [`--ignore-certificate-errors-spki-list=${pin}`, "--short-reporting-delay"],
  });
  try {
    const client = await browser.newPage();
    const origin = `https://127.0.0.1:${(site.address() as { port: number }).port}`;
    for (const path of ["legacy", "modern"]) await client.goto(`${origin}/${path}`);
    await expect.poll(() => received, { timeout: 25000 }).toEqual(expect.arrayContaining(["application/csp-report", "application/reports+json"]));
    expect((await listIssues(server, session)).map(i => i.title).sort()).toEqual(["Blocked 'image' from 'one.example'", "Blocked 'image' from 'two.example'"]);
  } finally {
    await browser.close();
    site.close();
  }
});

test("CSP isolates reports, groups by directive and host, and filters extension noise", async ({ server, context, page }) => {
  const session = { cookie: await logIn(server, context) };
  const project = await createProject(server, session);
  const url = address(dsnFor(project, server));
  const send = (data: unknown, target = url) => fetch(target, { method: "POST", headers: { "Content-Type": "application/reports+json" }, body: JSON.stringify(data) });
  const sample = '<img src=x onerror="alert(1)">';
  const report = (blockedURL: string, effectiveDirective = "script-src", sourceFile = "javascript:alert(1)") => ({ type: "csp-violation", body: { documentURL: "https://shop.example/cart", blockedURL, effectiveDirective, sourceFile, sample } });
  const good = report("https://cdn.example/a");
  expect((await send([good], url.split("?")[0]!)).status).toBe(403);
  expect((await send([good, {}, report("x".repeat(1 << 20)), report("chrome-extension://abc/index"), report("inline", "script-src", "moz-extension://a/b"), { type: "deprecation", body: good.body }, report("http://cdn.example/b"), report("https://cdn.example", "img-src")])).ok).toBeTruthy();
  expect(await listIssues(server, session)).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: "Blocked 'script' from 'cdn.example'", event_count: 2 }),
    expect.objectContaining({ title: "Blocked 'image' from 'cdn.example'", event_count: 1 }),
  ]));
  await page.goto(`${server.url}/issues`);
  await page.getByRole("link", { name: /Blocked 'script'/ }).first().click();
  await expect(page.getByRole("heading", { name: "Content Security Policy" })).toBeVisible();
  await expect(page.getByText(sample)).toBeVisible();
  await expect(page.locator(".event").locator("img, script, iframe, object, svg")).toHaveCount(0);
  expect(await page.getByRole("main").locator("a").evaluateAll(links => links.every(link => ["http:", "https:"].includes((link as HTMLAnchorElement).protocol)))).toBe(true);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 360, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await expect.poll(async () => (await page.request.get(`${server.url}/internal/usage`)).json()).toEqual([expect.objectContaining({ accepted: 3, filtered: 2, refused: 2 })]);
});

test("CSP bounds batches and preserves the violated policy across replicas", async ({ server, database, context }) => {
  const session = { cookie: await logIn(server, context) };
  const project = await createProject(server, session);
  const replica = await Server.start(database);
  const url = address(dsnFor(project, replica));
  const send = (body: string, type = "application/json") => fetch(url, { method: "POST", headers: { "Content-Type": type }, body });
  const legacy = JSON.stringify({ "csp-report": { "document-uri": "https://store.example/", "violated-directive": "img-src https://store.example", "blocked-uri": "https://cdn.example:8443/icons" } });
  expect((await send(legacy, "text/plain")).status).toBe(415);
  expect((await send(`[${Array(101).fill(legacy).join(",")}]`)).status).toBe(400);
  expect((await send(`[${legacy},{bad},${legacy}]`)).status).toBe(200);
  await replica.kill();
  expect(await listIssues(server, session)).toEqual([expect.objectContaining({ title: "Blocked 'image' from 'cdn.example:8443'", culprit: "img-src 'self'", event_count: 2 })]);
});
