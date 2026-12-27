-- Only the hash is stored, so a copy of the database does not contain tokens.
create table api_tokens (
    id bigint primary key generated always as identity,
    user_id bigint not null references users on delete cascade,
    name text not null,
    token_hash bytea not null unique,
    scopes text[] not null,
    created_at timestamptz not null default now()
);
create index api_tokens_user on api_tokens (user_id);

create table releases (
    id bigint primary key generated always as identity,
    organization_id bigint not null references organizations on delete cascade,
    version text not null,
    ref text,
    created_at timestamptz not null default now(),
    -- Empty until the build finalizes the release.
    released_at timestamptz,
    unique (organization_id, version)
);
create index releases_newest on releases (organization_id, id);

create table release_projects (
    release_id bigint not null references releases on delete cascade,
    project_id bigint not null references projects on delete cascade,
    primary key (project_id, release_id)
);
create index release_projects_release on release_projects (release_id);
