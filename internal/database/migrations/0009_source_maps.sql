-- sentry-cli sends a large upload in parts. The parts stay here for some hours.
create table upload_chunks (
    organization_id bigint not null references organizations on delete cascade,
    checksum bytea not null, -- SHA-1 of the data
    data bytea not null,
    created_at timestamptz not null default now(),
    primary key (organization_id, checksum)
);
create index upload_chunks_oldest on upload_chunks (created_at);
-- The data is already compressed.
alter table upload_chunks alter column data set storage external;

-- The content of a script or of a source map. Equal files are stored once.
create table source_files (
    id bigint primary key generated always as identity,
    organization_id bigint not null references organizations on delete cascade,
    checksum bytea not null, -- SHA-256 of the content
    size bigint not null,    -- of the content
    data bytea not null,     -- compressed with zstd
    used_on date not null default current_date, -- the last upload or event
    unique (organization_id, checksum)
);
alter table source_files alter column data set storage external;

-- How an event finds a file: with a debug ID, or with a release and a name. A
-- file that has both has two rows, so a new upload replaces each one alone.
create table source_names (
    file_id bigint not null references source_files on delete cascade,
    organization_id bigint not null references organizations on delete cascade,
    is_map boolean not null,
    debug_id uuid,
    release_id bigint references releases on delete cascade,
    dist text not null default '',
    name text not null,
    base text not null generated always as (substring(name from '[^/]*$')) stored,
    map_name text, -- the source map of a script, in the same release
    check ((debug_id is null) <> (release_id is null))
);
create unique index source_names_debug_id on source_names (organization_id, debug_id, is_map) where debug_id is not null;
create unique index source_names_release on source_names (release_id, dist, name) where release_id is not null;
create index source_names_base on source_names (release_id, base) where release_id is not null;
create index source_names_file on source_names (file_id);

-- The original places of the frames in the data, if a source map has them.
alter table events add column originals bytea;
