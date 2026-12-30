-- A segment can reach us before or after its children. Keep the association
-- for the aggregate lifetime. A retry never increments a shared counter.
create table query_roots (
    project_id bigint not null references projects on delete cascade,
    trace_id uuid not null,
    segment_id bytea not null,
    group_id bigint not null,
    day date not null,
    event_id uuid not null,
    environment text not null,
    status text not null,
    started_at timestamptz not null,
    duration double precision not null,
    primary key(day,project_id,trace_id,segment_id)
);
create index on query_roots(group_id);
create function remember_query_root() returns trigger language plpgsql as $$
begin
    insert into query_roots values(new.project_id,new.trace_id,new.span_id,new.group_id,new.day,new.event_id,new.environment,new.status,new.started_at,new.duration)
        on conflict do nothing;
    return null;
end $$;
create trigger remember_query_root after insert on transactions for each row
    when (new.group_id is not null) execute function remember_query_root();

-- Index existing roots one partition per maintenance transaction.
create table query_backfill(day date primary key);
insert into query_backfill
    select to_date(right(c.relname,8),'YYYYMMDD') from pg_inherits i join pg_class c on c.oid=i.inhrelid
    where i.inhparent='transactions'::regclass and c.relname ~ '^transactions_[0-9]{8}$';
create function index_query_day(d date) returns void language plpgsql as $$
begin
    insert into query_roots
        select t.project_id,t.trace_id,t.span_id,g.id,t.day,t.event_id,t.environment,t.status,t.started_at,t.duration
        from transactions t join transaction_groups g using(project_id,name,op,method)
        where t.day=d on conflict do nothing;
    delete from query_backfill where day=d;
end $$;

-- The completion row covers empty days too. A closed day with a missing
-- root keeps its segment key so readers can resolve it after packing.
create table query_packs(day date primary key);
create table query_days (
    day date not null references query_packs on delete cascade,
    project_id bigint not null references projects on delete cascade,
    group_id bigint,
    environment text,
    status text,
    trace_id uuid,
    segment_id bytea,
    op text not null,
    description text not null,
    group_hash bytea not null,
    example uuid,
    example_day date,
    first_start timestamptz not null,
    last_start timestamptz not null,
    samples bytea not null
);
create index on query_days(project_id,group_id,day);
create index on query_days(day);
create index on query_days(project_id,trace_id,segment_id) where group_id is null;

create function pack_query_day(d date) returns void language plpgsql as $$
begin
    if d >= (now() at time zone 'UTC')::date then return; end if;
    execute format('lock table spans_%s in share mode',to_char(d,'YYYYMMDD'));
    insert into query_packs values(d) on conflict do nothing;
    if not found then return; end if;
    insert into query_days
        select d,s.project_id,r.group_id,r.environment,r.status,
            case when r.group_id is null then s.trace_id end,
            case when r.group_id is null then s.segment_id end,
            s.op,s.description,s.group_hash,(array_agg(r.event_id order by r.day desc))[1],max(r.day),
            min(s.started_at),max(s.started_at),
            string_agg(timestamptz_send(s.started_at)||float8send(s.duration),''::bytea)
        from spans s left join query_roots r using(project_id,trace_id,segment_id)
        where s.day=d and s.category='db' and s.span_id<>s.segment_id
        group by 2,3,4,5,6,7,8,9,10;
end $$;
create function invalidate_query_day() returns trigger language plpgsql as $$
begin
    delete from query_packs where day=new.day;
    return null;
end $$;
create trigger late_query after insert on spans for each row
    when (new.day < (clock_timestamp() at time zone 'UTC')::date)
    execute function invalidate_query_day();
