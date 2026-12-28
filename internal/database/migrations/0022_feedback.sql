-- Reports can arrive before their event. Resolve its current owner on read.
create table feedback (
    id bigint generated always as identity primary key,
    project_id bigint not null references projects on delete cascade,
    legacy boolean not null,
    report_id uuid not null,
    event_id uuid,
    name text not null,
    email text not null,
    message text not null,
    created_at timestamptz not null default now(),
    unique (project_id, legacy, report_id)
);
create index feedback_event on feedback (project_id, event_id);
create index feedback_expiry on feedback (created_at);
