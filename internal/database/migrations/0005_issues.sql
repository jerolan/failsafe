create table issues (
    id bigint primary key generated always as identity,
    project_id bigint not null references projects on delete cascade,
    fingerprint uuid not null,
    title text not null,
    culprit text not null,
    level text not null,
    event_count bigint not null default 0,
    first_seen timestamptz not null,
    last_seen timestamptz not null,
    unique (project_id, fingerprint)
);

alter table events add column issue_id bigint not null references issues on delete cascade;
-- Reads the events of one issue in order.
create index events_issue on events (issue_id, received_at, event_id);
