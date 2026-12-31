---
name: verify-failsafe
description: Start the real Failsafe image with PostgreSQL, drive it as an operator, a developer in the browser, or an SDK, and capture evidence. Use before you call a Failsafe change done, when a feature must be proven, or when a local instance looks wrong.
---

# Verify Failsafe

Failsafe is one image with a web UI and an HTTP API for Sentry SDKs. Drive those public interfaces only. Do not write to its tables to create a result.

Run all commands from the repository root. The helper is `.opencode/skills/verify-failsafe/scripts/instance.sh`, written below as `instance.sh`.

## Launch

```sh
scripts/build.sh
instance.sh up
```

To use a published image, skip the build and export `FAILSAFE_IMAGE=ghcr.io/jerolan/failsafe:<commit SHA>` before you run the helper.

`up` starts `compose.yaml`, with an empty database unless the instance already exists, waits for the Docker health check, and prints the URL. The default URL is `http://localhost:18200`.

To run a second instance at the same time, set another name and port in each command: `VERIFY_NAME=other VERIFY_PORT=18201 instance.sh up`.

## Doctor

```sh
instance.sh doctor
```

It is read-only. It shows the container state, the health response, the image that runs, and whether it matches `FAILSAFE_IMAGE` (default `failsafe:dev`). Run it first when something looks wrong. `instance.sh logs` prints the server log.

## Drive

Use Playwright from `e2e/`. Install it once: `cd e2e && npm ci && npx playwright install chromium`. Put a throwaway script in `e2e/.tmp/`, and run it with `node`:

```ts
import { chromium } from "@playwright/test";
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto("http://localhost:18200");
await page.screenshot({ path: "../.tmp/evidence/home.png" });
await browser.close();
```

Select elements by role and visible name. Each file in [features](features/README.md) gives the steps for one feature.

`cd e2e && npm test` runs the automated proof with separate instances. It does not need `up`. If only `net::ERR_NETWORK_CHANGED` fails a test, the cause is this host: Chromium cancels requests when a new container gets an IPv6 address. CI turns off IPv6 for this. Run the test again, and do not add a retry to it.

## Evidence

Put evidence in `.tmp/evidence/`. Git ignores it, and `down` keeps it. A proof shows the action and the resulting state: a screenshot of the changed page, the HTTP response, or the message that a receiver got. Also check the side effect, for example that data is still there after `docker restart`. A real SDK or browser must do the action. A request that you write by hand proves only error cases.

## Cleanup

```sh
instance.sh down
```

It removes only the containers, network, and volume of this instance. The host also runs containers of other work, so never remove containers by image or by a broad filter.
