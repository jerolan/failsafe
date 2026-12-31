create table monitors (
    id bigint generated always as identity primary key,
    organization_id bigint not null references organizations on delete cascade,
    project_id bigint references projects on delete cascade,
    environment_id bigint references project_environments on delete cascade,
    created timestamptz not null default now(),
    config jsonb not null,
    due timestamptz not null default now(),
    claim timestamptz,
    is_up boolean,
    last_change timestamptz,
    streak integer not null default 0
);
create index monitors_due on monitors(due);
create index monitors_owner on monitors(organization_id,project_id);
create index monitors_project on monitors(project_id);
create index monitors_environment on monitors(environment_id);

create table monitor_checks (
    monitor_id bigint not null references monitors on delete cascade,
    started_at timestamptz not null,
    duration_ms integer,
    is_up boolean,
    reason text,
    is_change boolean not null default false,
    primary key (monitor_id, started_at)
) partition by range(started_at);
create index monitor_changes on monitor_checks(monitor_id,started_at) where is_change;
