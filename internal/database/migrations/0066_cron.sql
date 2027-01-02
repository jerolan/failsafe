-- Each environment has its own history and incident. Outbound workers,
-- including older binaries, never claim a scheduled job.
alter table monitors add column cron_slug text,
    add column cron_config jsonb,
    add column cron_next timestamptz,
    add column cron_due timestamptz,
    add column cron_muted boolean not null default false,
    add column cron_disabled boolean not null default false,
    add constraint cron_passive check (cron_slug is null or
        (project_id is not null and environment_id is not null and due='infinity'
         and config->>'monitorType'='Cron' and cron_config is not null));
create unique index cron_identity on monitors(project_id,cron_slug,environment_id) where cron_slug is not null;
create index cron_deadlines on monitors(cron_due) where cron_due is not null;
create table cron_runs (
    monitor_id bigint not null references monitors on delete cascade,
    run_id uuid not null,
    started timestamptz not null,
    deadline timestamptz,
    result text,
    finished timestamptz,
    primary key(monitor_id,run_id)
);
create index cron_timeouts on cron_runs(deadline) where deadline is not null;
create index cron_expiry on cron_runs(started) where deadline is null;
-- A name edit must not close an active outage.
drop trigger reset_monitor_incident on monitors;
create trigger reset_monitor_incident before update of config on monitors
    for each row when (old.cron_slug is null) execute function reset_monitor_incident();
create trigger delete_monitor_incident before delete on monitors
    for each row execute function reset_monitor_incident();
create index cron_open on cron_runs(monitor_id,started desc) where deadline is not null;
create trigger cron_transition after update of is_up on monitors
    for each row when (new.cron_slug is not null and not new.cron_muted
        and new.last_change is not null and new.is_up is distinct from old.is_up
        and (new.is_up=false or old.is_up=false) and (new.is_up=false or old.incident is not null))
    execute function remember_monitor_transition();

-- A previous writer can observe heartbeats but cannot observe cron check-ins.
create table cron_clock (like heartbeat_clock including all);
insert into cron_clock default values;
