import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildMinifiedApp, built, runCli } from "../sdks.ts";
import { createProject, createToken, dsnFor, expect, logIn, test } from "../harness.ts";
import { newId, post } from "../corpus.ts";

for (const version of ["1", "2", "4"] as const) {
  test(`sentry-cli ${version} reports a checkout and deploys it`, async ({ server, context, page }) => {
    const cookie = await logIn(server, context);
    const shop = await createProject(server, { cookie });
    const token = await createToken(server, { cookie }, ["org:read", "project:read", "project:releases"]);
    const problem = { event_id: newId(), message: "Cart expired", release: "shop@1.2" };
    expect((await post(dsnFor(shop, server), `{}\n{"type":"event"}\n${JSON.stringify(problem)}\n`)).status).toBe(200);
    const cwd = await mkdtemp(join(built, "checkout-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "-q");
    git("remote", "add", "origin", "https://github.com/example/shop.git");
    for (const message of ["Add checkout. Fixes SHOP-1", "Validate delivery address", "Show order total"]) {
      await writeFile(join(cwd, "cart.js"), message);
      git("add", ".");
      git("-c", "user.name=Sam", "-c", "user.email=sam@example.org", "commit", "-qm", message);
    }
    const run = async (...args: string[]) => {
      const result = await runCli(version, { cwd, url: server.url, token, org: "acme", project: "shop" }, ...args);
      expect(result.code, `${args.join(" ")}: ${result.output}`).toBe(0);
      return result.output;
    };
    const release = "shop@1.3";
    const path = `${server.url}/api/0/organizations/acme/releases/${release}/`;
    const get = async (suffix = "") => (await fetch(path + suffix, { headers: { Authorization: `Bearer ${token}` } })).json();
    await run("releases", "new", release);
    for (const option of ["--auto", "--local"]) {
      await run("releases", "set-commits", release, option);
      expect(await get()).toMatchObject({ commitCount: 3 });
      expect(JSON.stringify(await get("commits/"))).toContain("Validate delivery address");
    }
    await page.goto(`${server.url}/issues?status=resolved`);
    await page.getByRole("link", { name: "Cart expired" }).click();
    await expect(page.getByText("Resolved in shop@1.3", { exact: true })).toBeVisible();
    await expect(page.getByText("Add checkout. Fixes SHOP-1")).toBeVisible();
    const repo = (await get("commits/") as { repository: { name: string } }[])[0]!.repository.name;
    expect(await run(version === "4" ? "repo" : "repos", "list")).toContain(repo);
    await run("releases", "set-commits", release, "--commit", `${repo}@${git("rev-parse", "HEAD")}`);
    if (version === "4") {
      await run("release", "deploy", release, "production", "Checkout", "--time", "32");
      expect(await run("release", "deploys", release)).toContain("production");
    } else {
      await run("releases", "deploys", release, "new", "-e", "production", "-n", "Checkout", "-t", "32");
      expect(await run("releases", "deploys", release, "list")).toContain("production");
    }
    expect(await get()).toMatchObject({ deployCount: 1, lastDeploy: { name: "Checkout" } });
    await run("releases", "archive", release);
    expect((await post(dsnFor(shop, server), `{}\n{"type":"event"}\n${JSON.stringify({ event_id: newId(), message: "Payment failed", release })}\n`)).status).toBe(200);
    await run("releases", "new", release);
    expect(await get()).toMatchObject({ status: "archived" });
    await run("releases", "restore", release);
    const folder = await buildMinifiedApp();
    const upload = async (name: string) => runCli("2", { url: server.url, token, org: "acme", project: "shop" }, "sourcemaps", "upload", "--release", name, folder);
    expect((await upload(release)).code).toBe(0);
    expect((await upload("shop@1.2")).code).toBe(0);
    await page.goto(`${server.url}/releases`);
    await page.getByRole("link", { name: release }).click();
    await expect(page.getByText("Payment failed")).toBeVisible();
    await expect(page.getByText("Checkout", { exact: true })).toBeVisible();
    await expect(page.getByText("Validate delivery address")).toBeVisible();
    const files = await get("files/") as { name: string }[];
    expect(files.length).toBeGreaterThan(1);
    await expect(page.getByRole("button", { name: /Delete file/ })).toHaveCount(files.length);
    await page.getByRole("button", { name: "Archive" }).press("Enter");
    await expect(page.getByRole("button", { name: "Restore" })).toBeVisible();
    await page.goto(`${server.url}/releases`);
    await expect(page.getByRole("link", { name: "shop@1.2" })).toBeVisible();
    await expect(page.getByRole("link", { name: release })).toBeHidden();
    await page.getByRole("link", { name: "Archived" }).click();
    await page.getByRole("link", { name: release }).click();
    await page.getByRole("button", { name: "Restore" }).click();
    await expect(page.getByRole("button", { name: "Archive" })).toBeVisible();
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 375, height: 812 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: /Delete file/ }).first().click();
    await expect(page.getByRole("button", { name: /Delete file/ })).toHaveCount(files.length - 1);
    if (version !== "4") {
      expect(await run("releases", "files", release, "list")).toContain(files[1]!.name);
      await run("releases", "files", release, "delete", ...files.slice(1).map((file) => file.name));
      expect(await get("files/")).toEqual([]);
    }
    expect(await get("../shop@1.2/files/")).toHaveLength(files.length);
  });
}
