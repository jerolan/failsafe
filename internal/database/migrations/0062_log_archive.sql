alter table logs add column archive_block bigint, add column archive_size integer;

-- No cascading FK: the key must outlive project deletion and partition drops.
-- The per-row verification data is discarded when the block becomes live.
create table log_blocks (
    block bigint generated always as identity primary key,
    day date not null,
    project_id bigint not null,
    object_id uuid unique not null default gen_random_uuid(),
    digest bytea not null,
    pending_ids bigint[],
    pending_hashes bytea[],
    first_ns bigint not null,
    last_ns bigint not null
);
create index on log_blocks(day,project_id);
create table log_archive_copy ();
