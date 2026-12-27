-- One partition for each UTC day. The server creates the partitions, and it
-- removes expired events by complete partitions.
create table events (
    day date not null,
    project_id bigint not null references projects on delete cascade,
    event_id uuid not null,
    received_at timestamptz not null,
    -- The JSON from the SDK, compressed with Zstandard.
    data bytea not null,
    primary key (project_id, event_id, day)
) partition by range (day);
-- PostgreSQL must not try to compress the data again.
alter table events alter column data set storage external;
