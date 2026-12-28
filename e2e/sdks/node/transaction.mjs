// Static tracing sends the complete transaction in one envelope item.
import * as Sentry from "@sentry/node";

Sentry.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 1, traceLifecycle: "static", environment: "production" });
await Sentry.startSpan({ name: "POST /orders", op: "http.server" }, async () => {
  await Sentry.startSpan({ name: "Calculate totals", op: "function" }, async () => {});
});
await Sentry.close(5000);
