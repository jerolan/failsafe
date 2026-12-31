import * as Sentry from "@sentry/node";

// Only the DSN points to Failsafe. The other options are what an application
// usually has.
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  enableLogs: process.env.CASE === "logs",
  release: "shop@1.4.0",
  environment: "production",
  ...(process.env.CASE === "telemetry" && { tracesSampleRate: 1, enableLogs: true }),
});
