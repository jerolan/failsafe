-- Alert rules can count only the events of some environments.
alter table events add column environment text;

create table alert_rules (
    id bigint primary key generated always as identity,
    project_id bigint not null references projects on delete cascade,
    name text not null,
    -- An issue meets the rule with this number of events in this time.
    quantity integer not null,
    minutes integer not null,
    -- Empty means all environments.
    environments text[] not null,
    created_at timestamptz not null default now()
);
create index alert_rules_project on alert_rules (project_id);

create table alert_recipients (
    id bigint primary key generated always as identity,
    rule_id bigint not null references alert_rules on delete cascade,
    kind text not null check (kind in ('webhook')),
    address text not null,
    -- The alert shows the values of these tags too.
    tags text[] not null,
    unique (rule_id, kind, address)
);

-- One time when one or more issues met a rule.
create table alerts (
    id bigint primary key generated always as identity,
    rule_id bigint not null references alert_rules on delete cascade,
    created_at timestamptz not null default now()
);
create index alerts_rule on alerts (rule_id);

-- The primary key stops a second alert for the same issue and rule.
create table alert_issues (
    rule_id bigint not null references alert_rules on delete cascade,
    issue_id bigint not null references issues on delete cascade,
    alert_id bigint not null references alerts on delete cascade,
    primary key (issue_id, rule_id)
);
create index alert_issues_alert on alert_issues (alert_id);
create index alert_issues_rule on alert_issues (rule_id);

create table alert_deliveries (
    id uuid primary key default gen_random_uuid(),
    alert_id bigint not null references alerts on delete cascade,
    recipient_id bigint not null references alert_recipients on delete cascade,
    attempts integer not null default 0,
    -- Empty after the last attempt.
    next_attempt_at timestamptz default now(),
    delivered_at timestamptz,
    problem text not null default ''
);
create index alert_deliveries_open on alert_deliveries (next_attempt_at) where next_attempt_at is not null;
create index alert_deliveries_alert on alert_deliveries (alert_id);
create index alert_deliveries_recipient on alert_deliveries (recipient_id);

-- Events before this time are evaluated. A replica locks the row to evaluate.
create table alert_progress (evaluated_at timestamptz not null);
insert into alert_progress values (now());
