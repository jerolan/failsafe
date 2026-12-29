-- Event bodies are compressed before insertion. Keep only the identifiers
-- needed to find the current issue, even after a merge or split.
create table trace_links (
    trace_id uuid not null,
    is_error boolean not null,
    project_id bigint not null references projects on delete cascade,
    event_id uuid not null,
    day date not null,
    received_at timestamptz not null,
    event_time timestamptz not null,
    primary key(trace_id,is_error,project_id,day,event_id)
);
create index on trace_links(day);
create index on trace_links(project_id);

-- Old receivers also write transactions during a rolling upgrade.
create function link_transaction() returns trigger language plpgsql as $$
begin
    insert into trace_links values(new.trace_id,false,new.project_id,new.event_id,new.day,new.received_at,new.started_at)
        on conflict do nothing;
    return null;
end $$;
create trigger link_transaction after insert on transactions
    for each row execute function link_transaction();

-- Leave the transaction retry path alone during the backfill.
create table trace_backfill(day date primary key);
insert into trace_backfill
    select to_date(right(c.relname,8),'YYYYMMDD') from pg_inherits i join pg_class c on c.oid=i.inhrelid
    where i.inhparent='transactions'::regclass and c.relname ~ '^transactions_[0-9]{8}$';
