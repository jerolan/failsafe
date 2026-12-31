import { randomBytes } from "node:crypto";
import { docker, startPostgres } from "./harness.ts";
import { cleanSdks, prepareSdks } from "./sdks.ts";

// One PostgreSQL server serves the whole run. Each test gets its own database.
export default async function globalSetup() {
  const run = `failsafe-e2e-${randomBytes(4).toString("hex")}`;
  process.env.E2E_RUN = run;
  process.env.FAILSAFE_IMAGE ??= "failsafe:dev";
  await docker("image", "inspect", process.env.FAILSAFE_IMAGE);
  // An explicit subnet also works on a host that has used all default subnets.
  const subnet = `10.231.${randomBytes(1)[0]}.0/24`;
  await docker("network", "create", "--subnet", subnet, "--label", `failsafe-e2e=${run}`, run);
  const teardown = async () => {
    const ids = await docker("ps", "-aq", "--filter", `label=failsafe-e2e=${run}`);
    if (ids) await docker("rm", "-fv", ...ids.split("\n"));
    await docker("network", "rm", run);
    await docker("image", "rm", `${run}:collector`).catch(() => undefined);
    await cleanSdks();
  };
  try {
    await docker("buildx", "build", "--load", "-q", "-t", `${run}:collector`, "sdks/collector");
    await Promise.all([startPostgres("postgres"), prepareSdks()]);
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}
