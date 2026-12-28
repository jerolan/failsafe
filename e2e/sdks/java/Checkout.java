import io.sentry.Sentry;
import io.sentry.SpanStatus;

class Checkout {
    public static void main(String[] args) {
        Sentry.init(options -> {
            options.setDsn(System.getenv("SENTRY_DSN"));
            options.setEnvironment("production");
            options.setTracesSampleRate(1.0);
        });
        var transaction = Sentry.startTransaction("Reserve inventory", "queue.process");
        transaction.startChild("db.query", "Find items").finish();
        transaction.finish(SpanStatus.OK);
        Sentry.close();
    }
}
