alter table organizations add column open_membership boolean not null default true;

create table teams (
    id bigint generated always as identity primary key,
    organization_id bigint not null references organizations on delete cascade,
    slug text not null,
    created_at timestamptz not null default now(),
    unique (organization_id, slug)
);
create table team_members (
    team_id bigint references teams on delete cascade,
    member_id bigint references members(id) on delete cascade,
    primary key (team_id, member_id)
);
create index member_teams on team_members(member_id, team_id);
create table team_projects (
    team_id bigint references teams on delete cascade,
    project_id bigint references projects on delete cascade,
    primary key (team_id, project_id)
);
create index project_teams on team_projects(project_id, team_id);

-- Old replicas still insert organizations, members and projects during rollout.
-- Once closed, only an explicit grant can add a member or project.
create function initial_team() returns trigger language plpgsql as $$
begin
    insert into teams(organization_id, slug) values (new.id, new.slug);
    return new;
end $$;
create trigger initial_team after insert on organizations for each row execute function initial_team();
create function join_initial_team() returns trigger language plpgsql as $$
declare first_team bigint;
begin
    select t.id into first_team from teams t join organizations o on o.id=t.organization_id
        where o.id=new.organization_id and o.open_membership order by t.id limit 1;
    if first_team is not null then
        if tg_table_name='members' then
            insert into team_members values (first_team,new.id);
        else
            insert into team_projects values (first_team,new.id);
        end if;
    end if;
    return new;
end $$;
create trigger initial_member after insert on members for each row execute function join_initial_team();
create trigger initial_project after insert on projects for each row execute function join_initial_team();

insert into teams(organization_id,slug) select id,slug from organizations;
insert into team_members select t.id,m.id from teams t join members m using(organization_id);
insert into team_projects select t.id,p.id from teams t join projects p using(organization_id);

-- Leave source_names and its conflict targets intact for older replicas.
-- A transaction publishes one bundle, including both scripts and maps.
create table project_sources (
    like source_names including generated including defaults including constraints,
    project_id bigint not null references projects on delete cascade,
    bundle bigint not null default txid_current(),
    foreign key (file_id) references source_files,
    foreign key (release_id) references releases on delete cascade
);
create unique index project_sources_debug on project_sources (project_id, debug_id, is_map);
create unique index project_sources_release on project_sources (project_id, release_id, dist, name);
create index project_sources_base on project_sources (release_id, base);
create index project_sources_file on project_sources (file_id);

-- Freeze the original audience before another project attaches the version.
-- Debug IDs have no release, so only open organizations can use old ones.
insert into project_sources (project_id, file_id, organization_id, is_map, release_id, dist, name, map_name, uploaded_at, bundle)
select rp.project_id, n.file_id, n.organization_id, n.is_map, n.release_id, n.dist, n.name, n.map_name, n.uploaded_at, 0
from source_names n join release_projects rp using (release_id);

-- A legacy writer cannot identify the target of a shared release. Import
-- unambiguous uploads, but never overwrite a project-specific upload.
create function import_old_source() returns trigger language plpgsql as $$
begin
    insert into project_sources (project_id, file_id, organization_id, is_map, release_id, dist, name, map_name, uploaded_at, bundle)
    select min(project_id), new.file_id, new.organization_id, new.is_map, new.release_id, new.dist, new.name, new.map_name, new.uploaded_at, 0
    from release_projects where release_id=new.release_id having count(*)=1
    on conflict (project_id, release_id, dist, name) do update set file_id=excluded.file_id,
        is_map=excluded.is_map, map_name=excluded.map_name, uploaded_at=excluded.uploaded_at
    where project_sources.bundle=0;
    return new;
end $$;
create trigger import_old_source after insert or update on source_names
    for each row when (new.release_id is not null) execute function import_old_source();

-- Published cleanup jobs know only about source_names.
create function keep_project_source() returns trigger language plpgsql as $$
begin
    if exists(select from project_sources where file_id=old.id) then return null; end if;
    return old;
end $$;
create trigger keep_project_source before delete on source_files for each row execute function keep_project_source();
