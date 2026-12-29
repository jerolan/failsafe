-- The primary key doubles as the trace lookup index. The writer locks
-- projects in order before checking span identities across receipt days.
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

alter table ingestion_outcomes add column discarded_spans bigint not null default 0,
    add column refused_spans bigint not null default 0,
    add column filtered_spans bigint not null default 0;

create table span_windows (
    key_id bigint primary key references project_keys on delete cascade,
    starts timestamptz not null,
    used bigint not null,
    refused bigint not null
);
create function reset_span_window() returns trigger language plpgsql as $$
begin
    delete from span_windows where key_id=new.id;
    return new;
end $$;
create trigger reset_span_window after update of rate_limit on project_keys
    for each row when ((old.rate_limit->'window') is distinct from (new.rate_limit->'window'))
    execute function reset_span_window();

create table span_quota (
    organization_id bigint not null references organizations on delete cascade,
    project_id bigint unique references projects on delete set null,
    period timestamptz not null,
    used bigint not null,
    refused bigint not null default 0
);
create index span_quota_org on span_quota(organization_id,period);

-- The caller serializes admission per organization and checks retries first.
create function admit_span(pid bigint, kid bigint, quantity bigint)
returns table(scope text, resets timestamptz) language plpgsql as $$
declare
    org bigint;
    quota bigint;
    spent bigint;
    reserved bigint;
    cfg jsonb;
    seconds integer;
    started timestamptz;
    m timestamptz := date_trunc('month', now(), 'UTC');
begin
    select p.organization_id,o.monthly_events into strict org,quota from active_projects p
        join organizations o on o.id=p.organization_id where p.id=pid;
    select rate_limit into strict cfg from project_keys where id=kid and project_id=pid for key share;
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
    end if;
    if cfg is not null and scope is null then
        seconds := (cfg->>'window')::integer;
        started := dsn_start(org,seconds);
        if quantity <= (cfg->>'count')::bigint then
        insert into span_windows as w values(kid,started,quantity,0)
            on conflict(key_id) do update set starts=started,
                used=case when w.starts<>started then quantity else w.used+quantity end, refused=case when w.starts<>started then 0 else w.refused end
            where w.starts<started or (w.starts=started and w.used+quantity<=(cfg->>'count')::bigint);
        end if;
        if quantity > (cfg->>'count')::bigint or not found then
            scope := 'key';
            resets := started + seconds * interval '1 second';
            update span_windows set refused=refused+quantity where key_id=kid;
        end if;
    end if;
    if quota is not null then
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
    roots integer[], events uuid[], names text[], methods text[], environments text[], releases text[], original text[])
returns table(category text, scope text, resets timestamptz, quantity bigint) language plpgsql as $$
declare
    i integer;
    j integer;
    added bytea[];
begin
    perform from active_projects where id=pid for key share;
    if not found then raise exception 'Project is no longer active'; end if;
    if eid is not null and exists(select from transactions where project_id=pid and event_id=eid) then return; end if;
    begin
        with fresh as (
            insert into spans(project_id,trace_id,span_id,parent_span_id,segment_id,started_at,duration,op,category,status,description,group_hash)
                select pid,trace,id,parent,segment,started,duration_ms,operation,cat,outcome,label,digest
                from unnest(traces,ids,parents,segments,starts,elapsed,ops,categories,statuses,descriptions,digests)
                    as item(trace,id,parent,segment,started,duration_ms,operation,cat,outcome,label,digest)
                where not exists(select from spans s where s.project_id=pid and s.trace_id=item.trace and s.span_id=item.id)
                on conflict do nothing returning trace_id,span_id,segment_id
        ) select count(*),array_agg(uuid_send(trace_id)||span_id) filter(where span_id=segment_id)
            into quantity,added from fresh;
        if quantity=0 then return; end if;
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
        -- Roll back the entire item, including any other category's admission.
        return next;
    end;
end $$;
