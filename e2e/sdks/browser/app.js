import * as Sentry from "@sentry/browser";

const query = new URLSearchParams(location.search);
const name = query.get("case");

// Only the DSN points to Failsafe.
Sentry.init({
  dsn: query.get("dsn"),
  enableLogs: name === "logs",
  ...(name === "feedback" && { integrations: [Sentry.feedbackIntegration({ enableScreenshot: false })] }),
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
  logs() { Sentry.logger.info("Checkout started"); return Sentry.flush(10000); },
  resume() {
    const button = document.querySelector("button");
    let attempts = 0;
    button.onclick = async () => {
      Sentry.captureMessage(`Attempt ${++attempts}`);
      await Sentry.flush(10000);
      button.textContent = `Finished ${attempts}`;
    };
  },
  async limits() {
    for (const message of ["First failure", "Second failure"]) {
      Sentry.captureMessage(message);
      await Sentry.flush(10000);
    }
    if (typeof document !== "undefined") document.body.textContent = "Finished";
  },
  feedback() {
    const eventId = Sentry.captureException(new Error("Payment confirmation failed"));
    document.querySelector("button").onclick = () => Sentry.showReportDialog({
      eventId, title: query.get("title") || "We could not confirm your payment",
      user: { name: "Ana Reyes", email: "ana@example.com" },
    });
    Sentry.captureFeedback({ message: "The order summary is hard to read on my phone.", name: "Sam Lee" });
  },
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
