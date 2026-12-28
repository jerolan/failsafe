-- Reports can arrive before their event. Resolve its current owner on read.
create table feedback (
    id bigint generated always as identity primary key,
    project_id bigint not null references projects on delete cascade,
    legacy boolean not null,
    report_id uuid not null,
    event_id uuid,
    event_day date,
    name text not null,
    email text not null,
    message text not null,
    created_at timestamptz not null default now(),
    unique (project_id, legacy, report_id)
);
create index feedback_event on feedback (project_id, event_id);
create index feedback_expiry on feedback (created_at);

-- The partition stays fixed through merges and splits. Remember it on the
-- infrequent report write so a read can skip all the other days. A report
-- that arrives first keeps a null day and searches all retained partitions.
create function locate_feedback_event() returns trigger language plpgsql as $$
begin
    select day into new.event_day from events
    where project_id = new.project_id and event_id = new.event_id
    order by day desc limit 1;
    return new;
end $$;
create trigger locate_feedback before insert on feedback for each row
    when (new.event_id is not null) execute function locate_feedback_event();
