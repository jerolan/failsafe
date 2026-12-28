alter table organizations add column monthly_events bigint;
alter table projects add column quota_share integer;
create or replace view active_projects as select * from projects where deleting_at is null;
alter table project_keys add column rate_limit jsonb,
    add column window_start timestamptz,
    add column window_used bigint not null default 0,
    add column window_refused bigint not null default 0;

-- One bounded row per project. Seed from Usage when the organization
-- first switches on quotas; later expiry must not restore capacity.
create table quota_usage (
    organization_id bigint not null references organizations on delete cascade,
    project_id bigint unique references projects on delete set null,
    period timestamptz not null,
    used bigint not null,
    refused bigint not null default 0,
    org_refused bigint not null default 0
);

create index quota_usage_org on quota_usage (organization_id,period);

create function dsn_start(org bigint, seconds integer) returns timestamptz
language sql stable as $$
    select date_bin(seconds * interval '1 second', now(), to_timestamp(org % seconds))
$$;

-- The caller holds the organization lock. Reservations
-- and refusals commit with the event batch or roll back together.
create function admit_events(pid bigint, kid bigint, ids uuid[], days date[])
returns table(pos bigint, scope text, resets timestamptz) language plpgsql as $$
declare
    fresh bigint[];
    wanted integer;
    admitted integer;
    denied integer;
    org bigint;
    quota bigint;
    total bigint;
    protected bigint;
    k project_keys%rowtype;
    seconds integer;
    started timestamptz;
    m timestamptz := date_trunc('month', now(), 'UTC');
    next_month timestamptz := ((m at time zone 'UTC') + interval '1 month') at time zone 'UTC';
begin
    select array_agg(n.i order by n.i) into fresh
    from unnest(ids,days) with ordinality n(eid,since_day,i)
    where not exists (select from events where project_id=pid and event_id=n.eid and day>=n.since_day);
    return query select i,'duplicate'::text,null::timestamptz from generate_series(1::bigint,cardinality(ids)) i
        where not (i=any(coalesce(fresh,'{}')));
    if fresh is null then return; end if;
    wanted := cardinality(fresh);
    admitted := wanted;
    select p.organization_id, o.monthly_events into strict org, quota
        from active_projects p join organizations o on o.id=p.organization_id where p.id=pid;
    select * into strict k from project_keys where id=kid and project_id=pid for no key update;
    if quota is not null then
        if exists (select from quota_usage where project_id=pid and period>m) then
            raise serialization_failure using message='Month changed while waiting';
        end if;
        -- A deleted project's spending belongs to the organization until rollover.
        delete from quota_usage where organization_id=org and project_id is null and period<m;
        insert into quota_usage(organization_id,project_id,period,used)
        select org,p.id,m,0
        from active_projects p where p.organization_id=org and not exists
            (select from quota_usage u where u.project_id=p.id and u.period=m)
        order by p.id on conflict(project_id) do update set period=m,used=excluded.used,refused=0,org_refused=0;
        -- A project may exhaust the shared pool, never another project's reservation.
        select sum(u.used), sum(case when p.id=pid then 0 else greatest(0,quota*p.quota_share/100-u.used) end)
            into total,protected from quota_usage u left join active_projects p on p.id=u.project_id
            where u.organization_id=org and u.period=m;
        admitted := least(wanted,greatest(0,quota-total-protected));
        if admitted < wanted then
            scope := case when protected > 0 then 'project' else 'organization' end;
            resets := next_month;
        end if;
    end if;
    if k.rate_limit is not null then
        seconds := (k.rate_limit->>'window')::integer;
        started := dsn_start(org,seconds);
        if k.window_start > started then
            raise serialization_failure using message='DSN window changed while waiting';
        end if;
        if k.window_start is distinct from started then
            k.window_used := 0;
            k.window_refused := 0;
        end if;
        if (k.rate_limit->>'count')::bigint-k.window_used < admitted and admitted > 0 then
            admitted := greatest(0,(k.rate_limit->>'count')::bigint-k.window_used);
            scope := 'key';
            resets := started + seconds * interval '1 second';
        end if;
        update project_keys set window_start=started,window_used=k.window_used+admitted,
            window_refused=k.window_refused+case when scope='key' then wanted-admitted else 0 end where id=kid;
    end if;
    denied := wanted-admitted;
    if quota is not null then
        update quota_usage set used=used+admitted,
            refused=refused+case when scope='project' then denied else 0 end,
            org_refused=org_refused+case when scope='organization' then denied else 0 end
        where project_id=pid;
    end if;
    foreach pos in array fresh[admitted+1:wanted] loop
        return next;
    end loop;
end $$;
