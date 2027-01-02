# Uptime

Use a disposable instance. Leave private access off. Run `instance.sh setup` once. Sign in as the owner, then open Uptime.

1. Choose **Create monitor** with Enter. Enter `Shop health`, GET, `https://shop.example.invalid/`, interval 2 seconds. Leave Project at Organization only. Save.
2. Wait for three **Network error** checks. Verify **Down**, last change, start times and durations. The reserved `.invalid` name must never reach an external server.
3. Edit the name. Return to Uptime, sort by name and open the renamed monitor. At 360 px, verify that the results fit. Delete the monitor, confirm the history warning and check the empty list.
4. Try to save `http://127.0.0.1:8000/healthz`. Expect a private-address warning.

For successful checks, run `cd e2e && npx playwright test uptime.spec.ts`. The test starts separate disposable servers with `ALLOW_PRIVATE_MONITORS=true` and controlled receivers. It also kills both replicas during a POST. For cadence measurements run `MEASURE_MONITORS=1 npx playwright test monitor-capacity.spec.ts` separately.

For list navigation, use the `monitor cursors` case in `uptime.spec.ts`. It creates 107 monitors on a disposable server, checks every sort in both directions and follows the API links. The browser goes forward twice, returns to the middle page and changes sort. Revoking project access must remove restricted monitors even with a cursor issued before the change.

## History and notifications

1. Open a monitor. Compare the recent results with the last 24 hours. Switch to 7 and 90 days. Unknown attempts have no duration. Select **Changes only** with Space and confirm the percentage and mean stay the same. Use **Next** and **Previous** on a monitor with more than 25 checks.
2. In a disposable project, open **Alerts → Create rule**. Choose **Also notify when linked monitors go down or recover** and a local receiver. Leave Environments empty. Create a linked GET monitor against a controlled target with a one-second interval.
3. Return 200, 503, 503, 200. Check that the monitor stays up and no notification arrives. Return four 503s. Check one open issue and one outage message. Return 200. Verify the resolved issue and the recovery message. Follow the monitor link and compare the two transitions.
4. From `e2e/`, run `npx playwright test --no-deps uptime.spec.ts alerts.spec.ts email.spec.ts -g 'history distinguishes|confirmed downtime|enable uptime|uptime matches'`. The email case drives the UI, checks axe and saves desktop and mobile screenshots in `.tmp/`. Run `MEASURE_HISTORY=1 npx playwright test --no-deps monitor-capacity.spec.ts -g 'history and response'` separately on a machine with room for 12,960,000 checks in PostgreSQL temporary storage.

For rolling upgrades, run `npx playwright test --no-deps alerts.spec.ts -g 'rolling upgrade'` from `e2e/`. The pinned previous image runs first. The tests hold a request across migration and a retry across a worker restart. Verify that the old worker still delivers an ordinary error while the uptime retry waits. Run `npx playwright test --no-deps chat.spec.ts email.spec.ts -g 'chat receivers accept|uptime email reaches'` to check the seven chat formats and both email recipient types using local receivers only.

## Status pages

1. With a disposable monitor, follow **Uptime → Status pages**. At 360 px, use Enter to create a private page named `Shop health`. Toggle a monitor with Space and save the selection.
2. Open **Preview**. Check the title, service name and state. Open the same address in a signed-out context: expect 404.
3. Go back and **Publish**. Reload the signed-out page. Inspect the HTML and network responses for targets, project data and unselected names. Only service names, states, last changes and the title should be present.
4. Clear the selection and save. Reload for **No services**. **Unpublish**, reload again and expect 404. Run `cd e2e && npx playwright test --no-deps --project=all tests/status-pages.spec.ts` for replica, deletion, mobile keyboard and axe checks.

## Heartbeats

1. At 360 px, create a Heartbeat called Backup with a five-second interval and two failures before down. Press Enter on **Generate heartbeat URL** and **Copy URL**. Store it privately. Hide it, reload and verify only rotation remains available.
2. POST from a separate client without cookies. Verify **Up** and the latest receipt. Stop posting. Check two missed deadlines five seconds apart, **Down** and the unchanged receipt. POST again and verify recovery.
3. Rotate and confirm. Expect 404 from the old address and 200 from the new one. Never include the address in screenshots, traces or shell history.
4. From `e2e/`, run `npx playwright test --no-deps --project=all heartbeat.spec.ts alerts.spec.ts -g 'heartbeat'`. Check the mobile and desktop screenshots under `.tmp/`, the axe result, replica interruption, previous writer and both webhook messages.

## Scheduled jobs

1. In a disposable project at 360 px, use **Create monitor → Cron**. Choose the project, `ledger`, `production`, a weekday crontab and `America/New_York`. Save with Enter. Check the next five local dates. Edit to an interval and mute the environment.
2. Send a start and an error from a configured SDK with its DSN set to the disposable project. Verify the history and absence of notifications. Repeat in staging. Check separate state and the shared schedule. Disable the job and verify a new check-in leaves both histories unchanged.
3. From `e2e/`, run `npx playwright test --no-deps --workers=1 cron.spec.ts alerts.spec.ts -g cron` with `FAILSAFE_PUBLISHED_IMAGE` pointing to the previous image. Inspect `.tmp/cron-mobile.png` and `.tmp/cron-editor.png` at the repository root. Check the webhook pair, deadline distinctions, late duration, replica interruption, mixed items and axe results. Keep DSNs out of screenshots, traces and logs.
