-- A project can point at its own mirror without changing organization metadata.
create table source_links (
    id bigint generated always as identity primary key,
    project_id bigint not null references projects on delete cascade,
    repository_id bigint not null references repositories on delete cascade,
    url text not null,
    provider text not null,
    branch text not null,
    stack_root text not null,
    source_root text not null,
    unique (project_id, stack_root)
);
