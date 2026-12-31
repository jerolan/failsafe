create table logs (
    day date not null default (now() at time zone 'UTC')::date,
    id bigint generated always as identity,
    project_id bigint not null references projects on delete cascade,
    event_ns bigint not null,
    trace uuid,
    span text,
    severity smallint not null,
    environment text not null,
    service text not null,
    host text not null,
    body text not null,
    attributes jsonb not null,
    bytes integer not null
) partition by range(day);
create index on logs(project_id,event_ns desc,id desc);
create index on logs(project_id,trace,event_ns) where trace is not null;
create index on logs(project_id,severity,environment,service,event_ns desc,id desc);

alter table projects add column logs_per_minute bigint, add column log_bytes_per_minute bigint;
alter table organizations add column monthly_logs bigint, add column monthly_log_bytes bigint;
create table log_usage (
    organization_id bigint not null references organizations on delete cascade,
    project_id bigint references projects on delete set null,
    month date not null,
    accepted bigint not null default 0,
    bytes bigint not null default 0,
    invalid bigint not null default 0,
    filtered bigint not null default 0,
    refused bigint not null default 0,
    refused_bytes bigint not null default 0,
    discarded bigint not null default 0,
    discarded_bytes bigint not null default 0,
    minute timestamptz,
    minute_items bigint not null default 0,
    minute_bytes bigint not null default 0,
    unique(project_id,month)
);
create index on log_usage(organization_id,month);
