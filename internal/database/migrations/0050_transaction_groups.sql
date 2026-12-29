-- Keep a stable public ID and scan one group's durations at a time. The
-- covering index avoids sorting a month of rows by three text columns.
create table transaction_groups (
    id bigint generated always as identity primary key,
    project_id bigint not null references projects on delete cascade,
    name text not null,
    op text not null,
    method text not null,
    unique(project_id,name,op,method)
);

alter table transactions add column group_id bigint references transaction_groups,
    add column sampled boolean not null default false,
    add column failed boolean generated always as (status not in ('ok','cancelled','unknown')) stored;
-- Transaction storage has not shipped yet. Preserve development observations.
insert into transaction_groups(project_id,name,op,method)
    select distinct project_id,name,op,method from transactions;
update transactions t set group_id=g.id from transaction_groups g
    where (t.project_id,t.name,t.op,t.method)=(g.project_id,g.name,g.op,g.method);
alter table transactions alter column group_id set not null;
create index on transactions(group_id,started_at) include(duration,failed,sampled);

-- One lookup for a new ID instead of a random index read per retained
-- day. Only a possible retry needs to consult the partitions themselves.
create table transaction_receipts (
    project_id bigint not null references projects on delete cascade,
    event_id uuid not null,
    day date not null default (now() at time zone 'UTC')::date,
    primary key(project_id,event_id)
);
create index on transaction_receipts(day);
insert into transaction_receipts select project_id,event_id,day from transactions;

create function store_transaction(pid bigint, kid bigint, eid uuid, trace uuid, span bytea, parent bytea,
    started timestamptz, elapsed double precision, title text, operation text, verb text, outcome text,
    env text, version text, sdk_sampled boolean) returns table(scope text, resets timestamptz) language plpgsql as $$
declare
    gid bigint;
begin
    if exists (select from transaction_receipts where project_id=pid and event_id=eid) then
        if exists (select from transactions where project_id=pid and event_id=eid) then return; end if;
    end if;
    if kid<>0 then
        return query select * from admit_transaction(pid,kid);
        if found then return; end if;
    end if;
    perform from active_projects p where p.id=pid for key share of p;
    if not found then raise exception 'Project is no longer active'; end if;
    -- Do not update a hot group on every write. A conflicting insert on
    -- another replica becomes visible to the next select in this loop.
    loop
        select id into gid from transaction_groups where project_id=pid and name=title
            and op=operation and method=verb for key share;
        exit when found;
        insert into transaction_groups(project_id,name,op,method) values(pid,title,operation,verb)
            on conflict do nothing returning id into gid;
        exit when found;
    end loop;
    insert into transaction_receipts(project_id,event_id) values(pid,eid)
        on conflict(project_id,event_id) do update set day=excluded.day;
    insert into transactions(project_id,event_id,trace_id,span_id,parent_span_id,started_at,duration,name,op,method,status,environment,release,group_id,sampled)
        values(pid,eid,trace,span,parent,started,elapsed,title,operation,verb,outcome,env,version,gid,sdk_sampled);
end $$;

-- Compact closed receipt days for reads. Keep every duration, not daily
-- percentiles: quantiles of quantiles would change the answer.
create table transaction_days (
    group_id bigint not null references transaction_groups on delete cascade,
    day date not null,
    first_seen timestamptz not null,
    last_seen timestamptz not null,
    failures bigint not null,
    sampled boolean not null,
    durations double precision[] not null,
    primary key(day,group_id)
);
create index on transaction_days(group_id);

create function pack_transaction_day(d date) returns void language plpgsql as $$
begin
    if d >= (now() at time zone 'UTC')::date then return; end if;
    -- Serialize with a transaction still committing across midnight.
    execute format('lock table transactions_%s in share mode',to_char(d,'YYYYMMDD'));
    insert into transaction_days
        select group_id,d,min(started_at),max(started_at),count(*) filter(where failed),
            bool_or(sampled),array_agg(duration order by duration)
        from transactions where day=d group by group_id on conflict do nothing;
end $$;

create function invalidate_transaction_day() returns trigger language plpgsql as $$
begin
    delete from transaction_days where group_id=new.group_id and day=new.day;
    return null;
end $$;
create trigger late_transaction after insert on transactions for each row
    when (new.day < (clock_timestamp() at time zone 'UTC')::date)
    execute function invalidate_transaction_day();
