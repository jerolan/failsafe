import * as Sentry from "@sentry/browser";
import { type Cart, countItems } from "./cart";

const query = new URLSearchParams(location.search);
Sentry.init({
  dsn: query.get("dsn")!,
  release: query.get("release") ?? undefined,
  dist: query.get("dist") ?? undefined,
});

class Checkout {
  open(cart: Cart) {
    return countItems(cart);
  }
}

setTimeout(() => new Checkout().open({} as Cart), 0);
