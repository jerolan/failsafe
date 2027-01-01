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
