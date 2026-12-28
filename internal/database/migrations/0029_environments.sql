create table project_environments (
    id bigint generated always as identity primary key,
    project_id bigint not null references projects on delete cascade,
    name text not null,
    is_hidden boolean not null default false,
    unique (project_id, name)
);

-- Old replicas also insert tags. Record only new associations, never reset visibility.
create function remember_environments() returns trigger language plpgsql as $$
begin
    insert into project_environments (project_id, name)
    select distinct i.project_id, t.value from added_tags t join issues i on i.id = t.issue_id
    where t.key = 'environment' and t.value <> ''
    order by 1, 2 on conflict do nothing;
    return null;
end $$;

-- Scan existing tags after committing the trigger so ingestion can continue.
create table environment_backfill (pending boolean primary key);
insert into environment_backfill values (true);
create trigger remember_environments after insert on issue_tags
    referencing new table as added_tags for each statement execute function remember_environments();
