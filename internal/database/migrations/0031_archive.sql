-- Register before PUT. Keep the key until DELETE succeeds, including when
-- retention drops a partition (which does not run row triggers).
create table archive_objects (
    day date not null,
    project_id bigint not null,
    event_id uuid not null,
    object_id uuid not null unique default gen_random_uuid(),
    digest bytea not null,
    live boolean not null default false,
    primary key(day, project_id, event_id)
);

create index archive_pending on archive_objects (day) where not live;

-- Only installed on a day after publication. Issue and project deletion
-- enqueue cleanup in the deleting transaction, including cascading deletes.
create function retire_archive_object() returns trigger language plpgsql as $$
begin
    update archive_objects set live=false where day=old.day and project_id=old.project_id and event_id=old.event_id;
    return old;
end $$;

-- Reserve the staging name in the migration inventory. Startup must accept
-- the empty staging table if a process dies between preparation and copy.
create table archive_copy ();
