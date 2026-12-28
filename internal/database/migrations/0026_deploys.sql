alter table releases add column status text not null default 'open' check (status in ('open', 'archived'));

create table repositories (
    id bigint generated always as identity primary key,
    organization_id bigint not null references organizations on delete cascade,
    name text not null,
    url text,
    provider jsonb not null default '{"id":"unknown","name":"Unknown Provider"}',
    external_slug text,
    created_at timestamptz not null default now(),
    unique (organization_id, name)
);

-- A head identifies a revision even when no provider can supply its history.
create table release_heads (
    release_id bigint not null references releases on delete cascade,
    repository_id bigint not null references repositories on delete cascade,
    revision text not null,
    primary key (release_id, repository_id)
);

create table release_commits (
    release_id bigint not null references releases on delete cascade,
    position int not null,
    repository_id bigint not null references repositories on delete cascade,
    revision text not null,
    message text not null,
    author_name text not null,
    author_email text not null,
    committed_at timestamptz not null,
    patch_set jsonb not null,
    primary key (release_id, position)
);

create table deploys (
    id bigint generated always as identity primary key,
    release_id bigint not null references releases on delete cascade,
    environment text not null,
    name text,
    url text,
    started_at timestamptz,
    finished_at timestamptz not null default now()
);
create index deploys_recent on deploys (release_id, finished_at desc, id desc);

-- Older uploaders don't know the legacy file checksum.
alter table source_files add column sha1 bytea;
alter table source_names add column uploaded_at timestamptz not null default now();

create index deploys_by_release on deploys (release_id, id);
create table deploy_projects (
    deploy_id bigint not null references deploys on delete cascade,
    project_id bigint not null references projects on delete cascade,
    primary key (deploy_id, project_id)
);
create index deploy_projects_project on deploy_projects (project_id);
