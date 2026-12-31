# Create projects and get a DSN

A developer creates one project for each application, and copies its DSN into a Sentry SDK.

## Sub-features

- Choose a team, a name and a platform. If no team is available, create or join one first.
- Copy the DSN, and read setup steps for browser JavaScript, Node.js, Python, and Go.
- Read general instructions for the platform "Other".
- Move between projects. The select shows the address of projects with equal names too, for example "API (api-2)".

## How to get to it (user POV)

Select "Projects" in the sidebar. "Create project" is at the top. The project page shows the DSN and the setup steps. The list shows if each project received an event.

## Driving it with Playwright

1. `instance.sh setup`, then log in (see [access.md](access.md)).
2. Select the link `Create project`, choose a radio button such as `Python`, fill `Project name`, and select the button `Create project`.
3. The project page shows the DSN in the element with the label `DSN`. The host is `FAILSAFE_URL`.
4. The select with the label `Project` opens another project.

Without a browser, `instance.sh dsn` creates a project and prints its DSN. It logs in with the user of `instance.sh setup`.

Automated proof: `cd e2e && npx playwright test projects`.

## Gotchas

- The DSN uses `FAILSAFE_URL`, not the address in the browser. Set it correctly before you copy a DSN.
- The copy button needs HTTPS or localhost. Elsewhere it asks to copy by hand.
- The setup steps use the oldest active client key. Without an active key, the page says "No active DSN" and links to "Manage client keys".
- "Platform" on the project page changes the steps that you read, not the project.

## Project settings

1. Open **Project settings → General**. Edit **Project name**, **Slug**, and **Platform**. Save and reload. Send an event to the original DSN.
2. Open **Client Keys (DSN)**, fill **New key name**, and select **Add key**. Send to both DSNs. Disable one: only that DSN returns 403. Enable it and check 200, then delete it and check 403 again.
3. Return to **General**. Type the project name to enable **Delete project**. After deletion, verify the project is absent and its DSNs return 403.
4. After a rename, open the old setup and settings URLs. Both switch to the current slug. Use the old slug in `SENTRY_PROJECT` to upload a source map. Reusing the slug transfers the address to the new project.
5. At 360 px in dark mode, tab from **General** to **Client Keys (DSN)** and press Enter. A member without edit permission can copy a DSN and sees the reason settings are read-only.

## Browser security reports

1. Copy **CSP report address**. Redact the key everywhere in screenshots, including DSN and policy text.
2. On an HTTPS site, set `Content-Security-Policy: img-src 'none'; report-uri ADDRESS` and load an external image. Repeat with `report-to errors` instead of `report-uri ADDRESS` and `Reporting-Endpoints: errors="ADDRESS"`. Keep Chromium open for delivery. The TLS fixture in `e2e/tests/csp.spec.ts` exercises both paths.
3. Open Issues. Select the blocked image and check the directive, document and blocked URI under Content Security Policy. Change the image path and check the same issue grows.
4. Send a report with a `moz-extension://` source. After the next flush, check Filtered in Usage grows and Accepted stays unchanged.

## Scrub incoming data

1. As an owner, open **Project settings → General**. In **Data scrubbing**, verify both default checkboxes are on for a new project.
2. Enter `passport` in **Extra sensitive fields** and `tokenCount` in **Safe fields**. Check **Hide IP addresses** and **Hide email addresses**, save privacy settings and reload.
3. Send an event with `extra` containing `passport`, `tokenCount` and `password` and a user with an email and IP address. Open **Event JSON**. Only `tokenCount` should keep its original value.
4. Disable the settings and send another event. Verify the first event stays filtered.

Automated proof: `cd e2e && npx playwright test projects.spec.ts alerts.spec.ts -g 'privacy|scrub'`.

## Hide and show an environment

1. Send events with `environment` set to `preview` and `production`. In Issues select the project and `preview`, and save the address.
2. Open **Projects → Shop → Project settings → Environments**. Select **Hide preview**. Check for **Show preview**.
3. Send another `preview` error through a second replica. Open Issues with only Shop selected. The Environment menu offers `production` and omits `preview`. The saved address still shows both preview errors.
4. Send a `preview` error to another project. Check that All projects offers `preview` again. Select **Show preview** in Shop and check its filter again.

## Source links

1. Send the Python `rich` case. Open **Project settings → Source links** and enter `acme/shop`, `https://git.example.com/acme/shop`, Gitea and `stable/2`. Use the absolute directory of `e2e/sdks/python` as stack root and `billing` as source root. Choose **Add mapping**.
2. Open the issue. Inspect the `app.py:22` link without visiting the external site. Expect `/src/branch/stable/2/billing/app.py#L22`.
3. Report a commit for `acme/shop` in `billing@2.0.1` and reload. Check `/src/commit/<revision>/billing/app.py#L22`. Remove the mapping and reload the event. The line remains as text.
4. Run `cd e2e && npx playwright test source-links.spec.ts sourcemaps.spec.ts -g 'source links|application lines'` to check the SDK, source maps, permissions and unsafe input.

## Health checks

Open **Project settings → General → Data scrubbing**. Check that **Ignore health check transactions** is on. Clear it, choose **Save privacy settings** and reload. The box stays clear. Send a streamed root span named `GET /healthz` before and after the change. Only the second appears in **Performance**.
