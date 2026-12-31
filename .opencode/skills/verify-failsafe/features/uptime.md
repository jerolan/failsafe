# Uptime

Use a disposable instance. Leave private access off. Run `instance.sh setup` once. Sign in as the owner, then open Uptime.

1. Choose **Create monitor** with Enter. Enter `Shop health`, GET, `https://shop.example.invalid/`, interval 2 seconds. Leave Project at Organization only. Save.
2. Wait for three **Network error** checks. Verify **Down**, last change, start times and durations. The reserved `.invalid` name must never reach an external server.
3. Edit the name. Return to Uptime, sort by name and open the renamed monitor. At 360 px, verify that the results fit. Delete the monitor, confirm the history warning and check the empty list.
4. Try to save `http://127.0.0.1:8000/healthz`. Expect a private-address warning.

For successful checks, run `cd e2e && npx playwright test uptime.spec.ts`. The test starts separate disposable servers with `ALLOW_PRIVATE_MONITORS=true` and controlled receivers. It also kills both replicas during a POST. For cadence measurements run `MEASURE_MONITORS=1 npx playwright test monitor-capacity.spec.ts` separately.

For list navigation, use the `monitor cursors` case in `uptime.spec.ts`. It creates 107 monitors on a disposable server, checks every sort in both directions and follows the API links. The browser goes forward twice, returns to the middle page and changes sort. Revoking project access must remove restricted monitors even with a cursor issued before the change.
