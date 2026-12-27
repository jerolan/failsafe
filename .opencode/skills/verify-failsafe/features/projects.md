# Create projects and get a DSN

A developer creates one project for each application, and copies its DSN into a Sentry SDK.

## Sub-features

- Create a project with a name and a platform.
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
- "Platform" on the project page changes the steps that you read, not the project.
