alter table users add column subscribe_by_default boolean not null default true;
create table project_subscriptions (
    project_id bigint references projects on delete cascade,
    user_id bigint references users on delete cascade,
    enabled boolean not null,
    primary key(project_id,user_id)
);
create index on project_subscriptions(user_id);

alter table alert_recipients drop constraint alert_recipients_kind_check,
    add constraint alert_recipients_kind_check check (kind in (
        'webhook','email','slack','discord','googlechat','teams','ntfy','zulip','feishu','members'
    )) not valid;

-- Keep team work out of the queue read by old webhook workers.
-- Index only the new queue. Building another index on all historical deliveries
-- would hold the migration lock while PostgreSQL scanned that table.
alter table alert_deliveries add column member_id bigint;
create table member_alert_queue (
    delivery_id uuid primary key references alert_deliveries on delete cascade,
    due timestamptz not null default now()
);
create index on member_alert_queue(due);

create view alert_delivery_history as
select d.*,q.due as member_due from alert_deliveries d
left join member_alert_queue q on q.delivery_id=d.id;

create view subscribed_members as
select m.id as member_id,p.id as project_id,u.email
from active_projects p join members m on m.organization_id=p.organization_id
join users u on u.id=m.user_id
left join project_subscriptions s on s.project_id=p.id and s.user_id=u.id
where not u.suspended and coalesce(s.enabled,u.subscribe_by_default)
    and exists (select from team_members tm join team_projects tp using(team_id)
        where tm.member_id=m.id and tp.project_id=p.id);

-- Older evaluators also insert one row per recipient. Expand that row in the
-- same transaction. A deleted membership ID cannot be reused by a new join.
create function expand_team_alert() returns trigger language plpgsql as $$
declare rule bigint;
begin
    select rule_id into rule from alert_recipients where id=new.recipient_id and kind='members';
    if not found then return new; end if;
    with expanded as (
        insert into alert_deliveries(alert_id,recipient_id,member_id,next_attempt_at)
        select new.alert_id,new.recipient_id,m.member_id,null
        from subscribed_members m join alert_rules r using(project_id)
        where r.id=rule and not exists (select from alert_recipients f
            where f.rule_id=rule and f.kind='email' and lower(f.address)=lower(m.email))
        returning id
    ) insert into member_alert_queue(delivery_id) select id from expanded;
    return null;
end $$;
create trigger expand_team_alert before insert on alert_deliveries
    for each row when (new.member_id is null) execute function expand_team_alert();
