create table authenticators (
    user_id bigint references users on delete cascade,
    kind text,
    credential bytea not null,
    used_steps bigint[] not null default '{}',
    primary key (user_id, kind)
);

create table recovery_codes (
    user_id bigint references users on delete cascade,
    salt bytea not null,
    digest bytea not null,
    primary key (user_id, digest)
);

-- Neither old replicas nor session-based APIs can mistake a challenge for a session.
create table pending_logins (
    token_hash bytea primary key,
    user_id bigint not null references users on delete cascade,
    password_digest bytea not null,
    expires_at timestamptz not null
);
create index on pending_logins(user_id);

alter table sessions add column mfa_setup bytea;
