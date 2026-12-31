-- Append one chunk per statement and filter combination. Writers never
-- have to update the same summary, even on different replicas.
create table transaction_chunks (
    day date not null,
    project_id bigint not null references projects on delete cascade,
    environment text not null,
    status text not null,
    samples bytea not null
);
create index on transaction_chunks(project_id,day);

-- Read detail for a day whose chunks do not cover its whole history.
-- Packing replaces both representations in one transaction.
create table transaction_chunk_gaps (day date primary key);

create function append_transaction_chunks() returns trigger language plpgsql as $$
begin
    insert into transaction_chunks
        select day,project_id,environment,status,
            string_agg(transaction_sample(group_id,started_at,duration,sampled),''::bytea)
        from inserted where group_id is not null group by day,project_id,environment,status;
    insert into transaction_chunk_gaps select distinct day from inserted where group_id is null
        on conflict do nothing;
    return null;
end $$;
create trigger append_transaction_chunks after insert on transactions
    referencing new table as inserted for each statement execute function append_transaction_chunks();

-- Trigger creation excludes concurrent inserts. Check only the first row
-- of each existing partition instead of backfilling under that lock.
do $$ declare leaf regclass; begin
    for leaf in select inhrelid from pg_inherits where inhparent='transactions'::regclass loop
        execute format('insert into transaction_chunk_gaps select day from %s limit 1',leaf);
    end loop;
end $$;

-- A late insert invalidates the packed day. Its earlier chunks are gone.
create or replace function invalidate_transaction_day() returns trigger language plpgsql as $$
begin
    delete from transaction_days where day=new.day;
    if found then
        insert into transaction_chunk_gaps values(new.day) on conflict do nothing;
    end if;
    return null;
end $$;

-- Moving a receipt between partitions changes both days without firing
-- the parent's INSERT statement trigger.
create function invalidate_transaction_chunks() returns trigger language plpgsql as $$
begin
    insert into transaction_chunk_gaps select day from previous union select day from changed
        on conflict do nothing;
    delete from transaction_days where day in (select day from previous union select day from changed);
    return null;
end $$;
create trigger invalidate_transaction_chunks after update on transactions
    referencing old table as previous new table as changed for each statement execute function invalidate_transaction_chunks();

create or replace function pack_transaction_day(d date) returns void language plpgsql as $$
begin
    if d >= (now() at time zone 'UTC')::date then return; end if;
    execute format('lock table transactions_%s in share mode',to_char(d,'YYYYMMDD'));
    insert into transaction_days
        select d,t.project_id,t.environment,t.status,
            string_agg(transaction_sample(g.id,t.started_at,t.duration,t.sampled),''::bytea)
        from transactions t join transaction_groups g using(project_id,name,op,method)
        where t.day=d group by t.project_id,t.environment,t.status on conflict do nothing;
    delete from transaction_chunks where day=d;
    delete from transaction_chunk_gaps where day=d;
end $$;
