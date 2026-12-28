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

-- An upload may target a subset of the projects using a version. The old
-- uploader recorded only the release or debug ID, so its targets are unknown.
alter table source_names add column upload_projects bigint[];
