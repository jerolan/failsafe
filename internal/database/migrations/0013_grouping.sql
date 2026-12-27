create table issue_hashes (
    project_id bigint not null,
    hash uuid not null,
    issue_id bigint not null references issues on delete cascade,
    primary key (project_id, hash)
);
create index issue_hashes_issue on issue_hashes (issue_id);

-- Copy before taking the exclusive DDL locks. The resolver also checks the
-- old unique index for issues created during the copy or a rolling upgrade.
insert into issue_hashes (project_id, hash, issue_id)
select project_id, fingerprint, id from issues;

-- Only called for missing hashes, under the project lock. Each query of a
-- volatile function sees the preceding calls in the same batch.
create function resolve_issue(project bigint, event uuid, primary_hash uuid, other_hash uuid,
    summary text, place text, severity text, searchable text, release_version text, custom boolean)
returns void language plpgsql volatile as $$
declare
    target bigint;
begin
    if exists (select from events where project_id = project and event_id = event) then
        return;
    end if;
    select issue_id into target from issue_hashes
    where project_id = project and hash in (primary_hash, other_hash)
    order by hash = primary_hash desc limit 1;
    if target is null then
        -- A literal SDK fingerprint can also be sent to an old replica.
        insert into issues (project_id, fingerprint, title, culprit, level, search, first_seen, last_seen, first_release_id)
        values (project, case when custom then primary_hash end, summary, place, severity, searchable, now(), now(),
            (select r.id from releases r join projects p on p.organization_id = r.organization_id
             where p.id = project and r.version = release_version))
        on conflict (project_id, fingerprint) do nothing returning id into target;
        if target is null then
            select id into strict target from issues where project_id = project and fingerprint = primary_hash;
        end if;
    end if;
    insert into issue_hashes (project_id, hash, issue_id)
    values (project, primary_hash, target), (project, other_hash, target)
    on conflict do nothing;
end $$;

-- Metadata only. Old events retain the fingerprint on their issue.
alter table issues alter column fingerprint drop not null;
alter table events add column grouping_hash uuid;
