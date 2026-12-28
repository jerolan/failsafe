create table secondary_emails (
    user_id bigint not null references users on delete cascade,
    email text not null,
    confirmed boolean not null default false,
    primary key(user_id,email)
);
create unique index secondary_owner on secondary_emails(lower(email)) where confirmed;

-- Serialize registration (including older replicas and invitation signup)
-- with confirmation. Pending secondary addresses reserve nothing.
create function reserve_login_email() returns trigger language plpgsql as $$
begin
    perform pg_advisory_xact_lock(hashtextextended(lower(new.email),541));
    if exists(select from secondary_emails where confirmed and lower(email)=lower(new.email)) then
        return null;
    end if;
    return new;
end $$;
create trigger reserve_login_email before insert on users
    for each row execute function reserve_login_email();

alter table identity_mail add column previous_primary text;
