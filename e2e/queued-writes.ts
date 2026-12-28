import { type Database, expect } from "./harness.ts";

// Queue the second write only after the first is waiting for the row.
// Both requests have passed the checks before the lock when either commits.
export async function queuedWrites(database: Database, first: () => Promise<Response>, second: () => Promise<Response>, lock = "select id from users for update") {
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_profile' and wait_event='PgSleep'";
  const holder = database.sql(`begin; set application_name='hold_profile'; ${lock}; select pg_sleep(40); rollback`).catch(() => undefined);
  const waiting = () => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock'");
  const pending: Promise<Response>[] = [];
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    for (const start of [first, second]) {
      pending.push(start());
      await expect.poll(waiting).toBe(String(pending.length));
    }
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await holder;
  }
  return Promise.all(pending);
}
