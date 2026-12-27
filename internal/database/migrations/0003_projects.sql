create table projects (
    id bigint primary key generated always as identity,
    organization_id bigint not null references organizations on delete cascade,
    name text not null,
    slug text not null,
    platform text not null default '',
    created_at timestamptz not null default now(),
    first_event_at timestamptz,
    unique (organization_id, slug)
);

create table project_keys (
    id bigint primary key generated always as identity,
    project_id bigint not null references projects on delete cascade,
    public_key uuid not null unique default gen_random_uuid(),
    created_at timestamptz not null default now()
);
create index project_keys_project on project_keys (project_id);
