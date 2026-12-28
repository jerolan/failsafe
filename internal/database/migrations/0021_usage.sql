-- Only outcomes without a stored event need separate accounting.
create table ingestion_outcomes (
    project_id bigint references projects on delete cascade,
    bucket timestamptz,
    discarded bigint not null,
    refused bigint not null,
    primary key (project_id, bucket)
);
