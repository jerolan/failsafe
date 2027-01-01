import { type Database, expect } from "./harness.ts";

export async function withBlockedLogReads(database: Database, read: () => Promise<void>) {
  const holding="from pg_stat_activity where datname=current_database() and application_name='hold_search' and wait_event='PgSleep'";
  const hold=database.sql(`begin; set application_name='hold_search'; lock only logs in access exclusive mode;select pg_sleep(30);rollback`).catch(()=>undefined);
  try {
    await expect.poll(()=>database.sql(`select count(*) ${holding}`)).toBe("1");
    await read();
  } finally {
    await database.sql(`select pg_terminate_backend(pid) ${holding}`);
    await hold;
  }
}
