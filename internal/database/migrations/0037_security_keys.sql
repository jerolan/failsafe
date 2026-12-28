-- Existing and rolling TOTP writers use the empty credential ID. Only
-- WebAuthn credentials have an ID, globally unique across accounts.
alter table authenticators
    add column credential_id bytea not null default '',
    add column device_name text,
    add column passkey boolean not null default false,
    drop constraint authenticators_pkey,
    add primary key (user_id, kind, credential_id),
    add check ((kind = 'webauthn') = (length(credential_id) > 0));
create unique index authenticator_key on authenticators(credential_id) where kind = 'webauthn';

-- A stable random handle avoids exposing the account ID on a device.
alter table users add column webauthn_handle bytea;
alter table sessions add column key_setup jsonb, add column key_setup_until timestamptz;
alter table pending_logins add column key_request jsonb, add column key_until timestamptz;

-- Discoverable login starts without a user. A separate browser cookie
-- identifies this request and never grants access to a session.
create table passkey_logins (
    token_hash bytea primary key,
    request jsonb not null,
    expires_at timestamptz not null
);
create index on passkey_logins(expires_at);
