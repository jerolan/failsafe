create table organizations (
    id bigint primary key generated always as identity,
    name text not null,
    slug text not null unique,
    created_at timestamptz not null default now()
);

create table users (
    id bigint primary key generated always as identity,
    email text not null,
    name text not null default '',
    password_hash text not null,
    created_at timestamptz not null default now()
);
create unique index users_email on users (lower(email));

create table members (
    organization_id bigint not null references organizations on delete cascade,
    user_id bigint not null references users on delete cascade,
    role text not null check (role in ('owner', 'admin', 'member')),
    created_at timestamptz not null default now(),
    primary key (organization_id, user_id)
);
create index members_user on members (user_id);

-- Only the hash is stored, so a copy of the database does not contain sessions.
create table sessions (
    token_hash bytea primary key,
    user_id bigint not null references users on delete cascade,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null
);
create index sessions_user on sessions (user_id);

-- The row exists until the first user is created. The server logs the code, so
-- only a person who can read the log can finish the setup.
create table setup (
    only_row boolean primary key default true check (only_row),
    code text not null
);
insert into setup (code) values (replace(gen_random_uuid()::text, '-', ''));

create table rate_limits (
    key text primary key,
    count integer not null,
    resets_at timestamptz not null
);
create index rate_limits_expired on rate_limits (resets_at);
