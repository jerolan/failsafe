alter table users add column is_operator boolean not null default false,
    add column suspended boolean not null default false;

-- Historical identities, deliberately independent of live users and organizations.
-- A null actor means a container command or automatic bootstrap.
create table operator_audit (
    id bigint primary key generated always as identity,
    occurred_at timestamptz not null default clock_timestamp(),
    actor_id bigint,
    action text not null,
    target_id bigint not null,
    organization_id bigint
);

-- Since 0002 setup created the first user and organization in one transaction.
-- now() is transaction-stable. Neither email nor current ownership is evidence.
with founder as (
    update users set is_operator=true where id=(select min(id) from users)
        and not exists (select from setup)
        and created_at=(select created_at from organizations order by id limit 1)
        and not exists (select from users other where other.created_at=users.created_at and other.id<>users.id)
    returning id
)
insert into operator_audit(action,target_id) select 'upgrade',id from founder;

-- An old replica can still win setup after this migration. Setup deletes its
-- one-time code before inserting the user, so resolve the user at commit.
create function first_operator() returns trigger language plpgsql as $$
begin
    with founder as (
        update users set is_operator=true where created_at=now() and id=(select min(id) from users)
        returning id
    )
    insert into operator_audit(action,target_id) select 'setup',id from founder;
    return null;
end $$;
create constraint trigger setup_operator after delete on setup
    deferrable initially deferred for each row execute function first_operator();
