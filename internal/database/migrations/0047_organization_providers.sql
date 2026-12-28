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
    claimed_name text not null default '',
    claimed_email text not null default '',
    provisioned boolean not null default false,
    last_login timestamptz not null default clock_timestamp(),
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

-- Both edges matter: removed identities retain a tombstone to prevent rejoining.
alter table api_tokens add column identity_id bigint references organization_identities on delete cascade,
    add column member_id bigint references members(id) on delete cascade;
create index on api_tokens(identity_id) where identity_id is not null;
create index on api_tokens(member_id) where member_id is not null;
alter table identity_mail add column identity_id bigint references organization_identities on delete cascade;
create index on identity_mail(identity_id) where identity_id is not null;

-- These labels are never a login or a delivery address. Include the local ID
-- so two providers or two people claiming the same name remain distinguishable.
-- An account with its own address has no label: a provider cannot rename it.
create function provider_label(org bigint, person bigint, connection_id bigint default null) returns text language sql stable as $$
    select concat_ws(' · ', p.name || ' (unverified, #' || i.user_id || ')',
        nullif(i.claimed_name,''), nullif(i.claimed_email,''))
    from organization_identities i join organization_providers p on p.id=i.provider_id
    join users u on u.id=i.user_id and u.email='member:'||u.id
    where i.organization_id=org and i.user_id=person and (connection_id is null or i.id=connection_id)
    order by i.last_login desc,i.id desc limit 1
$$;

create function can_onboard(person bigint, identity_key bigint) returns boolean language sql stable as $$
    select exists(select from users u join organization_identities i on i.user_id=u.id
        join members m on m.id=i.member_id and m.user_id=u.id and m.organization_id=i.organization_id
        join organizations o on o.id=m.organization_id
        where u.id=person and i.id=identity_key and i.provisioned and not u.suspended and not u.is_operator
        and o.delete_after is null and u.email='member:'||u.id and not u.email_confirmed and u.password_hash=''
        and not exists(select from members where user_id=u.id and id<>m.id)
        and not exists(select from authenticators where user_id=u.id)
        and not exists(select from login_identities where user_id=u.id)
        and not exists(select from secondary_emails where user_id=u.id and confirmed)
        and not exists(select from organization_identities where user_id=u.id and id<>i.id))
$$;
