import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  fullyParallel: true,
  workers: process.env.CI ? 4 : 3,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  globalSetup: "./global-setup.ts",
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  // A test with @alone needs so much memory that it runs after all others.
  projects: [
    { name: "all", grepInvert: /@alone/ },
    { name: "alone", grep: /@alone/, dependencies: ["all"] },
  ],
  use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
});
