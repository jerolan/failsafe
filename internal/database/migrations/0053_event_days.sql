-- Populate one closed partition at a time, outside the migration.
create table event_days (
    day date primary key,
    partition_id oid not null,
    bits bytea not null,
    digest bytea not null
);

-- Installed on the closed leaf under its write lock. Even a transaction
-- started before midnight, or a clock moving backwards, can insert later.
create function invalidate_event_day() returns trigger language plpgsql as $$
begin
    delete from event_days where day=new.day;
    return null;
end $$;

-- Keep the four-argument admit_events for running replicas. New writers
-- already checked every ID in the batch under the same locks. Reserve
-- capacity for the fresh positions using the quota rules from 0027.
create function admit_fresh_events(pid bigint, kid bigint, fresh bigint[])
returns table(pos bigint, scope text, resets timestamptz) language plpgsql as $$
declare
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
    if cardinality(fresh)=0 then return; end if;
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

-- Small batches otherwise replan two scans of every partition while
-- holding the organization lock. Runtime partition pruning uses each ID's
-- bounds. Keep this setting local to the lookup.
create function event_duplicates(bigint[],uuid[],date[],date[],date[],bytea[])
returns boolean[] language plpgsql stable set plan_cache_mode=force_generic_plan as $$
begin
    return (
        with bounds as (
        select min(d) lo,max(d) hi from unnest($5::date[]) d
    ), holes as materialized (
        select lo+i as day from bounds cross join lateral generate_series(0,hi-lo) i
        except select d.day from unnest($5::date[],$6::bytea[]) w(day,digest) join event_days d using(day,digest)
        where d.partition_id=to_regclass('events_'||to_char(d.day,'YYYYMMDD'))
    ) select array(
        select exists(select from events e where e.project_id=n.pid and e.event_id=n.eid
            and e.day>=n.since_day and (e.day<(select lo from bounds) or e.day>=n.resume))
        or exists(select from holes h where h.day>=n.since_day and h.day<n.resume and exists (
            select from events e where e.project_id=n.pid and e.event_id=n.eid and e.day=h.day offset 0))
        from unnest($1::bigint[], $2::uuid[], $3::date[], $4::date[]) with ordinality n(pid,eid,since_day,resume,pos)
        order by n.pos
    )
    );
end $$;
