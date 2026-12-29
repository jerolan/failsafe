import * as Sentry from "@sentry/node";

Sentry.init({dsn: process.env.SENTRY_DSN, tracesSampleRate: 1});
if (process.argv[2]) {
  const headers = JSON.parse(process.argv[2]);
  Sentry.continueTrace({sentryTrace: headers["sentry-trace"], baggage: headers.baggage}, () => {
    Sentry.startSpan({name: "POST /payments", op: "http.server"}, () => {
      Sentry.startSpan({name: "SELECT balance FROM accounts", op: "db.sql"}, () => {});
      Sentry.captureException(new Error("Payment declined"));
    });
  });
} else {
  Sentry.startSpan({name: "POST /checkout", op: "http.server"}, () => {
    Sentry.startSpan({name: "POST payments.example.com", op: "http.client"}, () => {
      console.log(JSON.stringify(Sentry.getTraceData()));
    });
  });
}
if (!await Sentry.close(10000)) process.exitCode = 1;
