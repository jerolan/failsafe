-- Keep legacy workers away from passive monitors, including during a rolling edit.
alter table monitors add column heartbeat_digest bytea,
    add column heartbeat_due timestamptz,
    add column last_receipt timestamptz,
    add column receipt_window timestamptz,
    add column receipts integer not null default 0;
create unique index heartbeat_lookup on monitors(heartbeat_digest) where heartbeat_digest is not null;
create index heartbeat_schedule on monitors(heartbeat_due) where heartbeat_due is not null;

create function schedule_heartbeat() returns trigger language plpgsql as $$
begin
    if new.config->>'monitorType'='Heartbeat' then
        new.due := 'infinity';
        new.heartbeat_due := clock_timestamp()+make_interval(secs=>(new.config->>'interval')::int);
    elsif tg_op='UPDATE' and old.heartbeat_due is not null then
        new.heartbeat_digest := null;
        new.heartbeat_due := null;
        new.last_receipt := null;
        new.receipt_window := null;
        new.receipts := 0;
    end if;
    return new;
end $$;
create trigger schedule_heartbeat before insert or update of config on monitors
    for each row execute function schedule_heartbeat();

create trigger heartbeat_transition after update of is_up on monitors
    for each row when (new.project_id is not null and new.heartbeat_due is not null
        and new.last_change is not null and new.is_up is distinct from old.is_up
        and (new.is_up=false or old.is_up=false)) execute function remember_monitor_transition();

-- The continuous observation period survives individual replica restarts.
create table heartbeat_clock (
    singleton boolean primary key default true check(singleton),
    observed_since timestamptz not null default now(),
    observed_until timestamptz not null default now()
);
insert into heartbeat_clock default values;
