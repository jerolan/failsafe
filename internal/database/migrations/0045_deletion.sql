-- Keep aliases and memberships until the last batch. Project workers on old
-- replicas must not see deleting_at until the grace period has ended.
alter table organizations add column delete_after timestamptz;
create index due_organizations on organizations(delete_after) where delete_after is not null;
create or replace view active_projects as select p.* from projects p
    where p.deleting_at is null and not exists (
        select from organizations o where o.id=p.organization_id and o.delete_after is not null
    );

-- Keep attribution without retaining login credentials or an account that
-- an operator could reactivate. The user foreign keys already set null.
alter table issue_comments add column former_author text;
alter table assignment_activity add column former_actor text;
