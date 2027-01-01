-- No rewrite of existing checks. Read the upgrade hour and older history
-- directly for existing monitors, including claims by the previous image.
alter table monitors add column hourly_from timestamptz not null default date_trunc('hour',now(),'UTC') + interval '1 hour';
alter table monitors alter column hourly_from set default '-infinity';
create table monitor_hours (
    monitor_id bigint not null references monitors on delete cascade,
    bucket timestamptz not null,
    total bigint not null,
    known bigint not null,
    successes bigint not null,
    measured bigint not null,
    ms bigint not null,
    primary key (monitor_id,bucket)
);

-- Statement triggers also cover the previous version during rollout. A claim
-- adds an unknown check. Completion replaces it in the same transaction.
create function add_check_hours() returns trigger language plpgsql as $$
declare sign integer := tg_argv[0]::integer;
begin
    insert into monitor_hours as h
    select monitor_id,date_trunc('hour',started_at,'UTC'),sign*count(*),sign*count(is_up),
        sign*(count(*) filter(where is_up)),sign*count(duration_ms),sign*coalesce(sum(duration_ms),0)
    from checks group by 1,2 order by 1,2
    on conflict(monitor_id,bucket) do update set total=h.total+excluded.total,known=h.known+excluded.known,
        successes=h.successes+excluded.successes,measured=h.measured+excluded.measured,ms=h.ms+excluded.ms;
    return null;
end $$;
create trigger count_claims after insert on monitor_checks referencing new table as checks
    for each statement execute function add_check_hours(1);
create trigger count_results after update on monitor_checks referencing new table as checks
    for each statement execute function add_check_hours(1);
create trigger subtract_claims after update on monitor_checks referencing old table as checks
    for each statement execute function add_check_hours('-1');

alter table alert_rules add column uptime boolean not null default false;
alter table issues add column downtime boolean not null default false;
alter table monitors add column incident bigint references issues on delete set null;
create index monitors_incident on monitors(incident) where incident is not null;

-- Recovery belongs to the same issue as the outage. Keep both immutable
-- messages separate from alert_issues, which admits one alert per rule.
alter table alerts add column transition jsonb;

-- Both schedulers commit the claim, check and confirmed state the same way.
-- Save only real edges (not the first healthy baseline). Current writers drain
-- these in the same transaction; a current replica picks up older writers' work.
create table monitor_transitions (
    monitor_id bigint not null references monitors on delete cascade,
    started_at timestamptz not null,
    recovered boolean not null,
    primary key (monitor_id,started_at)
);
create function remember_monitor_transition() returns trigger language plpgsql as $$
begin
    insert into monitor_transitions values(new.id,new.last_change,new.is_up);
    return null;
end $$;
create trigger remember_monitor_transition after update of is_up on monitors
    for each row when (new.project_id is not null and new.last_change=old.claim
        and new.is_up is distinct from old.is_up and (new.is_up=false or old.is_up=false))
    execute function remember_monitor_transition();

-- A monitor edit resets state, including on older replicas. Never carry a
-- pending outage into a different project or resolve the wrong project's issue.
create function reset_monitor_incident() returns trigger language plpgsql as $$
begin
    if old.incident is not null then
        update issues set status='resolved' where id=old.incident and downtime;
    end if;
    if tg_op='DELETE' then return old; end if;
    delete from monitor_transitions where monitor_id=old.id;
    new.incident := null;
    return new;
end $$;
create trigger reset_monitor_incident before update of config or delete on monitors
    for each row execute function reset_monitor_incident();

-- Previous evaluators can still group downtime with ordinary issues. Remove
-- just their downtime links after the entire evaluation statement, including
-- delivery creation, and discard empty alerts before anyone can claim them.
create function exclude_downtime_alerts() returns trigger language plpgsql as $$
declare affected bigint[];
begin
    with removed as (
        delete from alert_issues a using linked l,issues i
        where i.id=l.issue_id and i.downtime and a.issue_id=l.issue_id and a.rule_id=l.rule_id
        returning a.alert_id
    ) select array_agg(distinct alert_id) into affected from removed;
    if affected is not null then
        delete from alerts a where a.id=any(affected) and a.transition is null
            and not exists(select from alert_issues i where i.alert_id=a.id);
    end if;
    return null;
end $$;
create trigger exclude_downtime_alerts after insert on alert_issues
    referencing new table as linked for each statement execute function exclude_downtime_alerts();

-- Keep the lease outside both legacy queues for the lifetime of a delivery.
create table uptime_alert_queue (
    delivery_id uuid primary key references alert_deliveries on delete cascade,
    due timestamptz not null default now()
);
create index uptime_alert_due on uptime_alert_queue(due);
create or replace view alert_delivery_history as
select d.*,coalesce(q.due,u.due) as member_due from alert_deliveries d
left join member_alert_queue q on q.delivery_id=d.id
left join uptime_alert_queue u on u.delivery_id=d.id;
