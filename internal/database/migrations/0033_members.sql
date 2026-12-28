-- Membership IDs stay distinct when the same person joins two organizations.
alter table members add column id bigint generated always as identity unique,
    drop constraint members_role_check,
    add constraint members_role_check check (role in ('owner', 'manager', 'admin', 'member'));
