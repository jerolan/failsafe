create table project_aliases (
    organization_id bigint not null references organizations on delete cascade,
    slug text not null,
    project_id bigint not null references projects on delete cascade,
    primary key (organization_id, slug)
);
create index project_aliases_project on project_aliases (project_id);

-- Also handle project creation by an older replica during a rolling upgrade.
create function remember_project_slug() returns trigger language plpgsql as $$
begin
    if new.deleting_at is not null then
        delete from project_aliases where project_id = new.id;
    elsif tg_op = 'INSERT' or old.slug <> new.slug then
        delete from project_aliases where organization_id = new.organization_id and slug = new.slug;
        if tg_op = 'UPDATE' then
            insert into project_aliases values (old.organization_id, old.slug, old.id)
            on conflict (organization_id, slug) do update set project_id = excluded.project_id;
        end if;
    end if;
    return null;
end $$;
create trigger project_slug_changed after insert or update of slug, deleting_at on projects
    for each row execute function remember_project_slug();
