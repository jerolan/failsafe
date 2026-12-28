-- One current proof per mailbox or invitation. The invitation's copy hash
-- identifies its generation even when an older replica replaces the link.
create table identity_mail (
    id bigint generated always as identity primary key,
    user_id bigint references users on delete cascade,
    invitation_id bigint unique references invitations on delete cascade,
    email text not null,
    copy_hash bytea,
    token_hash bytea unique,
    expires_at timestamptz not null,
    next_attempt_at timestamptz default now(),
    attempts integer not null default 0,
    unique(user_id,email),
    check ((user_id is null) <> (invitation_id is null))
);
create index identity_mail_due on identity_mail(next_attempt_at) where next_attempt_at is not null;
