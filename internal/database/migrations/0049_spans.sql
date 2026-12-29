-- The primary key doubles as the trace lookup index. The writer locks
-- traces in order before checking span identities across receipt days.
create table spans (
    project_id bigint not null references projects on delete cascade,
    trace_id uuid not null,
    started_at timestamptz not null,
    received_at timestamptz not null default now(),
    duration double precision not null,
    day date not null default (now() at time zone 'UTC')::date,
    span_id bytea not null,
    parent_span_id bytea,
    segment_id bytea,
    group_hash bytea not null,
    op text not null,
    category text not null,
    status text not null,
    description text not null,
    primary key(project_id,trace_id,span_id,day)
) partition by range(day);

-- One row per trace and receipt day. The writer adds it in the same
-- statement as the spans. A late child may need several days, but a new
-- trace never has to read a random index page in every partition.
create table span_days (
    project_id bigint not null references projects on delete cascade,
    trace_id uuid not null,
    day date not null,
    primary key(project_id,trace_id,day)
);
create index span_days_expiry on span_days(day);

alter table ingestion_outcomes add column discarded_spans bigint not null default 0,
    add column refused_spans bigint not null default 0,
    add column filtered_spans bigint not null default 0;

create table span_quota (
    organization_id bigint not null references organizations on delete cascade,
    project_id bigint unique references projects on delete set null,
    period timestamptz not null,
    used bigint not null,
    refused bigint not null default 0
);
create index span_quota_org on span_quota(organization_id,period);

-- The previous writer still calls store_transaction and passes a key ID
-- for a DSN window. Keep that API and table, but admit only by monthly quota.
-- The caller serializes admission per organization and checks retries first.
create or replace function admit_transaction(pid bigint, kid bigint)
returns table(scope text, resets timestamptz) language plpgsql as $$
declare
    org bigint;
    quota bigint;
    spent bigint;
    reserved bigint;
    m timestamptz := date_trunc('month', now(), 'UTC');
begin
    select p.organization_id,o.monthly_events into strict org,quota from active_projects p
        join organizations o on o.id=p.organization_id where p.id=pid;
    perform from project_keys where id=kid and project_id=pid for key share;
    if not found then raise exception 'Key is no longer active'; end if;
    if quota is not null then
        delete from transaction_quota where organization_id=org and project_id is null and period<m;
        insert into transaction_quota(organization_id,project_id,period,used) values(org,pid,m,0)
            on conflict(project_id) do update set period=m,used=0,refused=0 where transaction_quota.period<m;
        select coalesce(sum(used),0) into spent from transaction_quota where organization_id=org and period=m;
        select coalesce(sum(greatest(0,quota*p.quota_share/100-coalesce(u.used,0))),0) into reserved
            from active_projects p left join transaction_quota u on u.project_id=p.id and u.period=m
            where p.organization_id=org and p.id<>pid;
        if spent+reserved>=quota then
            scope := case when reserved>0 then 'project' else 'organization' end;
            resets := ((m at time zone 'UTC') + interval '1 month') at time zone 'UTC';
        end if;
        update transaction_quota set used=used+(scope is null)::int,
            refused=refused+case when scope in ('project','organization') then 1 else 0 end where project_id=pid;
    end if;
    if scope is not null then return next; end if;
end $$;

-- The caller serializes admission per organization and checks retries first.
create function admit_span(pid bigint, kid bigint, quantity bigint)
returns table(scope text, resets timestamptz) language plpgsql as $$
declare
    org bigint;
    quota bigint;
    spent bigint;
    reserved bigint;
    m timestamptz := date_trunc('month', now(), 'UTC');
begin
    select p.organization_id,o.monthly_events into strict org,quota from active_projects p
        join organizations o on o.id=p.organization_id where p.id=pid;
    perform from project_keys where id=kid and project_id=pid for key share;
    if not found then raise exception 'Key is no longer active'; end if;
    if quota is not null then
        delete from span_quota where organization_id=org and project_id is null and period<m;
        insert into span_quota(organization_id,project_id,period,used) values(org,pid,m,0)
            on conflict(project_id) do update set period=m,used=0,refused=0 where span_quota.period<m;
        select coalesce(sum(used),0) into spent from span_quota where organization_id=org and period=m;
        select coalesce(sum(greatest(0,quota*p.quota_share/100-coalesce(u.used,0))),0) into reserved
            from active_projects p left join span_quota u on u.project_id=p.id and u.period=m
            where p.organization_id=org and p.id<>pid;
        if spent+reserved+quantity>quota then
            scope := case when reserved>0 then 'project' else 'organization' end;
            resets := ((m at time zone 'UTC') + interval '1 month') at time zone 'UTC';
        end if;
        update span_quota set used=used+quantity*(scope is null)::int,
            refused=refused+case when scope in ('project','organization') then quantity else 0 end where project_id=pid;
    end if;
    if scope is not null then return next; end if;
end $$;

-- A container can cover several segments. Only a newly inserted root
-- projects into Performance. A streamed root uses span quota alone.
create function store_transaction_spans(pid bigint, kid bigint, eid uuid,
    traces uuid[], ids bytea[], parents bytea[], segments bytea[], starts timestamptz[], elapsed double precision[],
    ops text[], categories text[], statuses text[], descriptions text[], digests bytea[],
    roots integer[], events uuid[], names text[], methods text[], environments text[], releases text[], original text[], combined boolean default false)
returns table(category text, scope text, resets timestamptz, quantity bigint) language plpgsql as $$
declare
    i integer;
    j integer;
    added bytea[];
    retried uuid[];
begin
    perform from active_projects where id=pid for key share;
    if not found then raise exception 'Project is no longer active'; end if;
    if combined then
        select array_agg(traces[roots[n]]) into retried from generate_subscripts(events,1) n
            where exists(select from transactions where project_id=pid and event_id=events[n]);
    elsif eid is not null and exists(select from transactions where project_id=pid and event_id=eid) then return; end if;
    begin
        -- Keep the day lookup on the outside of the nested loop. The
        -- lateral scan prunes partitions at execution time, once per day.
        with known as materialized (
            select d.trace_id,s.span_id from (select distinct unnest(traces) as trace) t
            join span_days d on d.project_id=pid and d.trace_id=t.trace
            cross join lateral (select span_id from spans
                where project_id=pid and trace_id=d.trace_id and day=d.day offset 0) s
        ), fresh as (
            insert into spans(project_id,trace_id,span_id,parent_span_id,segment_id,started_at,duration,op,category,status,description,group_hash)
                select pid,trace,id,parent,segment,started,duration_ms,operation,cat,outcome,label,digest
                from unnest(traces,ids,parents,segments,starts,elapsed,ops,categories,statuses,descriptions,digests)
                    as item(trace,id,parent,segment,started,duration_ms,operation,cat,outcome,label,digest)
                where (retried is null or item.trace<>all(retried))
                  and not exists(select from known s where s.trace_id=item.trace and s.span_id=item.id)
                on conflict do nothing returning trace_id,span_id,segment_id,day
        ), remember as (
            insert into span_days(project_id,trace_id,day)
                select distinct pid,trace_id,day from fresh on conflict do nothing
        ) select count(*),array_agg(uuid_send(trace_id)||span_id) filter(where span_id=segment_id)
            into quantity,added from fresh;
        if quantity=0 then return; end if;
        if combined then
            -- IDs are locked and checked above. Only newly inserted roots
            -- project into Performance, just as in the single-item path.
            insert into transactions(project_id,event_id,trace_id,span_id,parent_span_id,started_at,duration,name,op,method,status,environment,release)
                select pid,events[n],traces[r],ids[r],parents[r],starts[r],elapsed[r],names[n],ops[r],methods[n],original[n],environments[n],releases[n]
                from unnest(roots) with ordinality as root(r,n)
                where (uuid_send(traces[r])||ids[r]) = any(added);
            return;
        end if;
        for j in 1..coalesce(cardinality(roots),0) loop
            i := roots[j];
            if added is null or not (uuid_send(traces[i])||ids[i] = any(added)) then continue; end if;
            select l.scope,l.resets into scope,resets from store_transaction(pid,case when eid is null then 0 else kid end,
                events[j],traces[i],ids[i],parents[i],starts[i],elapsed[i],names[j],ops[i],methods[j],original[j],environments[j],releases[j]) l;
            if found then
                category := 'transaction';
                raise sqlstate 'P0551';
            end if;
        end loop;
        if kid<>0 then
            select l.scope,l.resets into scope,resets from admit_span(pid,kid,quantity) l;
            if found then
                category := 'span';
                raise sqlstate 'P0551';
            end if;
        end if;
    exception when sqlstate 'P0551' then
        -- Relay admits the transaction before enforcing extracted-span
        -- quotas. Restore its summary after rolling back the span batch.
        if category='span' and eid is not null and uuid_send(traces[1])||ids[1] = any(added) then
            perform from store_transaction(pid,kid,eid,traces[1],ids[1],parents[1],starts[1],elapsed[1],
                names[1],ops[1],methods[1],original[1],environments[1],releases[1]);
            category := 'extracted';
        end if;
        return next;
    end;
end $$;
