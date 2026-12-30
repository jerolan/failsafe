import type { Database } from "./harness.ts";

// Populate 33 receipt days with 9,100 traces of eleven spans each per day.
export async function seedSpans(database: Database) {
  await database.sql(`do $$ declare d date; begin
    for d in select current_date - n from generate_series(0,32) n loop
      execute format('create table if not exists spans_%s partition of spans for values from (%L) to (%L)',to_char(d,'YYYYMMDD'),d,d+1);
    end loop; end $$`);
  for (let day = 0; day < 33; day++) {
    await database.sql(`with traces as materialized (select trace_id trace,span_id root from transactions
        where span_id > int8send(${day * 9100 + 100}) and span_id <= int8send(${(day + 1) * 9100 + 100})),
      days as (insert into span_days(project_id,trace_id,day) select 1,trace,current_date-${day} from traces)
      insert into spans(project_id,day,received_at,trace_id,span_id,parent_span_id,segment_id,started_at,duration,op,category,status,description,group_hash)
      select 1,current_date-${day},current_date-${day},trace,case when n=0 then substring(root,1,8) else int8send(n) end,
        case when n>0 then substring(root,1,8) end,substring(root,1,8),current_date-${day},10,'db.sql','db','ok',
        'SELECT price FROM products WHERE id = ?',int8send(1) from traces cross join generate_series(0,10) n`);
  }
}
