import * as Sentry from "@sentry/browser";

const query = new URLSearchParams(location.search);
const name = query.get("case");

// Only the DSN points to Failsafe.
Sentry.init({
  dsn: query.get("dsn"),
  release: "web@3.2.0",
  environment: "production",
  ...(name === "telemetry" && {
    integrations: [Sentry.browserTracingIntegration()],
    tracesSampleRate: 1,
    enableLogs: true,
  }),
});

function readCart(cart) {
  return cart.items.length;
}

const cases = {
  crash() {
    setTimeout(() => readCart({}), 0);
  },
  rich() {
    Sentry.setUser({ id: "42", email: "ana@example.com" });
    Sentry.setTag("payment", "card");
    Sentry.setContext("order", { id: 1234, total: 19.5 });
    console.warn("The cart is old");
    document.querySelector("button").click();
    try {
      readCart(null);
    } catch (cause) {
      Sentry.captureException(new Error("Cannot show the cart", { cause }));
    }
  },
  message() {
    Sentry.captureMessage("Stock is low", "warning");
  },
  telemetry() {
    Sentry.getCurrentScope().addAttachment({ filename: "cart.txt", data: "book\npen\n" });
    Sentry.logger.info("Checkout started");
    Sentry.captureException(new Error("Checkout failed"));
  },
};
cases[name]();
