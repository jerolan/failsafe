import * as Sentry from "@sentry/node";

function loadOrder(id) {
  try {
    JSON.parse("{broken");
  } catch (cause) {
    throw new Error(`Cannot load order ${id}`, { cause });
  }
}

const cases = {
  cron() {
    const monitorSlug = "stock";
    const checkInId = Sentry.captureCheckIn({ monitorSlug, status: "in_progress" }, {
      schedule: { type: "interval", value: 3, unit: "hour" },
    });
    Sentry.captureCheckIn({ monitorSlug, checkInId, status: "ok", duration: 1.5 });
  },
  async limits() {
    for (const message of ["First failure", "Second failure"]) {
      Sentry.captureMessage(message);
      await Sentry.flush(10000);
    }
    if (typeof document !== "undefined") document.body.textContent = "Finished";
  },
  crash() {
    throw new TypeError("Cannot read the cart");
  },
  rich() {
    Sentry.setUser({ id: "42", email: "ana@example.com", username: "ana" });
    Sentry.setTag("payment", "card");
    Sentry.setContext("order", { id: 1234, items: ["book", "pen"], total: 19.5 });
    Sentry.setExtra("retries", 3);
    Sentry.addBreadcrumb({ category: "cart", message: "Added book", level: "info", data: { sku: "B-1" } });
    try {
      loadOrder(1234);
    } catch (error) {
      Sentry.captureException(error);
    }
  },
  message() {
    Sentry.captureMessage("Stock is low", "warning");
  },
  fingerprint() {
    Sentry.captureException(new Error(process.env.TEXT ?? "Timeout A"), { fingerprint: ["gateway-timeout"] });
    Sentry.captureException(new Error("Another text"), { fingerprint: ["gateway-timeout"] });
    Sentry.captureException(new Error("Default and more"), { fingerprint: ["{{ default }}", "tenant-7"] });
  },
  grouping() {
    Sentry.getCurrentScope().setTransactionName(process.env.ROUTE);
    function charge() {
      return new Error(process.env.TEXT);
    }
    function refund() {
      return new Error(process.env.TEXT);
    }
    Sentry.captureException(process.env.REFUND ? refund() : charge());
  },
  logs() { Sentry.logger.info("Checkout started"); },
  telemetry() {
    Sentry.getCurrentScope().addAttachment({ filename: "cart.txt", data: "book\npen\n" });
    Sentry.startSpan({ op: "task", name: "checkout" }, () => {
      Sentry.logger.info("Checkout started", { cart: 7 });
      Sentry.captureException(new Error("Checkout failed"));
    });
  },
};

await cases[process.env.CASE ?? "crash"]();
if (!(await Sentry.flush(10_000))) {
  console.error("The SDK could not send its data");
  process.exitCode = 3;
}
