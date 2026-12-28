create table login_identities (
    issuer text not null,
    subject text not null,
    user_id bigint not null references users on delete cascade,
    primary key (issuer, subject),
    unique (user_id, issuer)
);

-- Consume before contacting the token endpoint, even if exchange fails.
create table oidc_flows (
    state_hash bytea primary key,
    browser_hash bytea not null,
    session_hash bytea,
    provider_hash bytea not null,
    nonce text not null,
    verifier text not null,
    expires_at timestamptz not null default clock_timestamp() + interval '5 minutes'
);
create index oidc_expiry on oidc_flows(expires_at);
