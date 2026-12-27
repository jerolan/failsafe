# Publish and deploy

A push to `main` publishes the tested image and updates the live service. The operator keeps the data.

## Sub-features

- CI publishes `ghcr.io/jerolan/failsafe:main` and `:<commit SHA>`, with the image that passed the tests.
- Railway builds the same commit after CI passes, and waits for `/healthz` before it sends traffic.
- A new deployment migrates the database and keeps the data.

## How to get to it (user POV)

The README explains Docker, Docker Compose, Railway, and the upgrade.

## Driving it

1. `docker run --rm ghcr.io/jerolan/failsafe:main version` prints the commit.
2. `curl <live address>/healthz` prints the same commit after Railway deploys it.
3. `cd e2e && node live.ts <file with the live login>`. It also makes one release with each version of `sentry-cli`, and sends one alert to a webhook that is the live service itself. A real SDK sends two equal errors, and the issue counts them. Compare "stored before" with the end of the previous run: a deployment must not change it. It counts the 100 latest issues.

4. The acceptance checks 1 to 8 of the spec have the tags `@check-1` to `@check-8`. Run them with the published image: `cd e2e && FAILSAFE_IMAGE=ghcr.io/jerolan/failsafe:<SHA> npx playwright test -g @check`.
5. Load at the target volume: `cd e2e && FAILSAFE_IMAGE=<image> node load.ts`. It prints `PASSED` or the limits that it missed. ADR 0002 has the last result.

Automated proof: the job `publish` in `.github/workflows/ci.yml`. "a newer image migrates once" in `startup.spec.ts` covers the upgrade.

## Gotchas

- Each live run adds issues to the project `smoke-test`. Do not test with other live projects.
- Railway builds the `Dockerfile` again. It is the same commit, but not the same image file as in the registry.
- The repository does not contain the settings of the Railway service. The README lists them.
- The live setup address is in the Railway log. Never print it.
