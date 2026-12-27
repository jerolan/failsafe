-- A null destination means delete. A split keeps its source and walks both
-- moved and retained events to rebuild the searchable tags of each half.
create table issue_moves (
    source bigint primary key references issues on delete cascade,
    destination bigint references issues on delete cascade,
    split boolean not null default false,
    legacy_hash uuid,
    -- Bound the split scan even if new events arrive faster than it runs.
    through_time timestamptz not null default clock_timestamp(),
    after_time timestamptz,
    after_event uuid
);
create index issue_moves_destination on issue_moves (destination);

-- During a rolling upgrade older writers join issues by fingerprint, then
-- count and tag the issue returned by INSERT. Redirect their inserts too.
create function route_legacy_event() returns trigger language plpgsql as $$
declare
    original uuid;
begin
    select fingerprint into original from issues where id = new.issue_id;
    if original is not null then
        insert into issue_hashes(project_id, hash, issue_id)
        values (new.project_id, original, new.issue_id) on conflict do nothing;
        select issue_id into new.issue_id from issue_hashes
        where project_id = new.project_id and hash = original;
        new.grouping_hash := original;
    end if;
    return new;
end $$;
create trigger legacy_event before insert on events for each row
    when (new.grouping_hash is null) execute function route_legacy_event();
