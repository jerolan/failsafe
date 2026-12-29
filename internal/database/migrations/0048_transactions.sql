-- Partition by receipt, so late SDK sends need no DDL on the write path.
create table transactions (
    day date not null default (now() at time zone 'UTC')::date,
    project_id bigint not null references projects on delete cascade,
    event_id uuid not null,
    trace_id uuid not null,
    span_id bytea not null,
    parent_span_id bytea,
    received_at timestamptz not null default now(),
    started_at timestamptz not null,
    duration double precision not null,
    name text not null,
    op text not null,
    method text not null,
    status text not null,
    environment text not null,
    release text not null,
    primary key(project_id,event_id,day)
) partition by range(day);
create index on transactions(started_at);

-- Health checks are noise in every project, including those that exist.
update projects set privacy=privacy||'{"filterHealthChecks":true}';
alter table projects alter column privacy set default
    '{"filterHealthChecks":true,"dataScrubber":true,"dataScrubberDefaults":true,"sensitiveFields":[],"safeFields":[],"scrubIPAddresses":false,"scrubEmails":false}';

-- The same configured ceilings apply independently to each category.
-- Keep transaction writers off the row that admits errors. A trigger also
-- observes changes to the DSN window made on an older server.
create table transaction_windows (
    key_id bigint primary key references project_keys on delete cascade,
    starts timestamptz not null,
    used bigint not null,
    refused bigint not null
);
create function reset_transaction_window() returns trigger language plpgsql as $$
begin
    delete from transaction_windows where key_id=new.id;
    return new;
end $$;
create trigger reset_transaction_window after update of rate_limit on project_keys
    for each row when ((old.rate_limit->'window') is distinct from (new.rate_limit->'window'))
    execute function reset_transaction_window();

create table transaction_quota (
    organization_id bigint not null references organizations on delete cascade,
    project_id bigint unique references projects on delete set null,
    period timestamptz not null,
    used bigint not null,
    refused bigint not null default 0
);
create index transaction_quota_org on transaction_quota(organization_id,period);

-- The caller serializes admission per organization and checks retries first.
create function admit_transaction(pid bigint, kid bigint)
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
    end if;
    if cfg is not null and scope is null then
        seconds := (cfg->>'window')::integer;
        started := dsn_start(org,seconds);
        insert into transaction_windows as w values(kid,started,1,0)
            on conflict(key_id) do update set starts=started,
                used=case when w.starts<>started then 1 else w.used+1 end, refused=case when w.starts<>started then 0 else w.refused end
            where w.starts<started or (w.starts=started and w.used<(cfg->>'count')::bigint);
        if not found then
            scope := 'key';
            resets := started + seconds * interval '1 second';
            update transaction_windows set refused=refused+1 where key_id=kid;
        end if;
    end if;
    if quota is not null then
        update transaction_quota set used=used+(scope is null)::int,
            refused=refused+case when scope in ('project','organization') then 1 else 0 end where project_id=pid;
    end if;
    if scope is not null then return next; end if;
end $$;

alter table ingestion_outcomes add column discarded_transactions bigint not null default 0,
    add column refused_transactions bigint not null default 0,
    add column filtered_transactions bigint not null default 0;

-- The writer holds the ID lock and, for limited DSNs, the organization lock.
-- Check every retained day before charging. An empty result means success.
create function store_transaction(pid bigint, kid bigint, eid uuid, trace uuid, span bytea, parent bytea,
    started timestamptz, elapsed double precision, title text, operation text, verb text, outcome text,
    env text, version text) returns table(scope text, resets timestamptz) language plpgsql as $$
begin
    if exists (select from transactions where project_id=pid and event_id=eid) then return; end if;
    if kid<>0 then
        return query select * from admit_transaction(pid,kid);
        if found then return; end if;
    end if;
    insert into transactions(project_id,event_id,trace_id,span_id,parent_span_id,started_at,duration,name,op,method,status,environment,release)
        select p.id,eid,trace,span,parent,started,elapsed,title,operation,verb,outcome,env,version
        from active_projects p where p.id=pid for key share of p;
    if not found then raise exception 'Project is no longer active'; end if;
end $$;
