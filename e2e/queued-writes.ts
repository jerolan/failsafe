import { type Database, expect } from "./harness.ts";

// Queue the second write only after the first is waiting for the row.
// Both requests have passed the checks before the lock when either commits.
export async function queuedWrites(database: Database, first: () => Promise<Response>, second: () => Promise<Response>, lock = "select id from users for update", commit = false) {
  const holding = "from pg_stat_activity where datname=current_database() and application_name='hold_profile' and wait_event='PgSleep'";
  // For a deadline race the blocked requests must observe the new deadline
  // after the lock is released. Cancel only the wait inside the subtransaction.
  const release = commit ? "do $$ begin perform pg_sleep(40); exception when query_canceled then null; end $$; commit" : "select pg_sleep(40); rollback";
  const holder = database.sql(`begin; set application_name='hold_profile'; ${lock}; ${release}`).catch(error => {
    if (commit) throw error;
  });
  const waiting = () => database.sql("select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock'");
  const pending: Promise<Response>[] = [];
  try {
    await expect.poll(() => database.sql(`select count(*) ${holding}`)).toBe("1");
    for (const start of [first, second]) {
      pending.push(start());
      await expect.poll(waiting).toBe(String(pending.length));
    }
  } finally {
    await database.sql(`select ${commit ? "pg_cancel_backend" : "pg_terminate_backend"}(pid) ${holding}`);
    await holder;
  }
  return Promise.all(pending);
}
