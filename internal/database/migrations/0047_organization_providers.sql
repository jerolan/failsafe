-- Issuer and client are immutable. Replacement always gets a new callback.
create table organization_providers (
    id bigint generated always as identity primary key,
    organization_id bigint not null references organizations on delete cascade,
    name text not null,
    issuer text not null,
    client_id text not null,
    secret bytea not null,
    unique (organization_id,id)
);

-- Retain the binding after removal: the same subject cannot auto-join again.
create table organization_identities (
    id bigint generated always as identity primary key,
    organization_id bigint not null,
    provider_id bigint not null,
    subject text not null,
    user_id bigint not null references users on delete cascade,
    member_id bigint references members(id) on delete set null,
    foreign key (organization_id,provider_id) references organization_providers(organization_id,id) on delete cascade,
    unique (provider_id,subject),
    unique (user_id,provider_id)
);
create index on organization_identities(member_id);
alter table sessions add column identity_id bigint references organization_identities on delete cascade;
alter table pending_logins add column identity_id bigint references organization_identities on delete cascade;
create index on sessions(identity_id) where identity_id is not null;
create index on pending_logins(identity_id) where identity_id is not null;
