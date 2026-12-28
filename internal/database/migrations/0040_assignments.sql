-- Keep assignments sparse. A member leaving and coming back gets a new membership.
create table issue_assignments (
    issue_id bigint primary key references issues on delete cascade,
    member_id bigint references members(id) on delete cascade,
    team_id bigint references teams on delete cascade,
    check (num_nonnulls(member_id, team_id) = 1)
);
create index member_assignments on issue_assignments(member_id, issue_id) where member_id is not null;
create index team_assignments on issue_assignments(team_id, issue_id) where team_id is not null;

create table assignment_activity (
    id bigint generated always as identity primary key,
    issue_id bigint not null references issues on delete cascade,
    actor_id bigint references users on delete set null,
    assignee text not null,
    created_at timestamptz not null default clock_timestamp()
);
create index assignment_history on assignment_activity(issue_id, id);
create index assignment_actors on assignment_activity(actor_id);
