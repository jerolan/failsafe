alter table users
    add column timezone text not null default '',
    add column clock_24 boolean,
    add column theme text not null default 'system' check (theme in ('light','dark','system')),
    add column stack_order integer not null default -1 check (stack_order in (-1,1,2));

create table password_links (
    user_id bigint primary key references users on delete cascade,
    token_hash bytea not null unique,
    expires_at timestamptz not null
);
