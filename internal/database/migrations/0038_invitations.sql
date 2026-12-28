-- Neither the setup form nor a hand-delivered link proves mailbox ownership.
alter table users add column email_confirmed boolean not null default false;

-- Reserve a membership ID without running any of the membership triggers.
create table invitations (
    id bigint primary key default nextval('members_id_seq'),
    organization_id bigint not null references organizations on delete cascade,
    inviter_id bigint references members(id) on delete set null,
    email text not null,
    role text not null check (role in ('owner','manager','admin','member')),
    token_hash bytea not null unique,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null default now() + interval '30 days'
);
create unique index invited_address on invitations(organization_id,lower(email));
create index inviter on invitations(inviter_id);
create table invitation_teams (
    invitation_id bigint references invitations on delete cascade,
    team_id bigint references teams on delete cascade,
    primary key(invitation_id,team_id)
);
create index team_invitations on invitation_teams(team_id);
