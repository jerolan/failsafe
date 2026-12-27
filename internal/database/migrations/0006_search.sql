-- What a developer can search for: each tag value that an issue has had. The
-- table does not count events, so a frequent error does not write here again
-- on the same day.
create table issue_tags (
    issue_id bigint not null references issues on delete cascade,
    key text not null,
    value text not null,
    -- The last UTC day with this value. Expired values go with their events.
    day date not null,
    primary key (issue_id, key, value)
);
create index issue_tags_search on issue_tags (key, value, issue_id);

alter table issues
    add column status text not null default 'unresolved' check (status in ('unresolved', 'resolved', 'ignored')),
    -- Lowercase text of the first event.
    add column search text not null default '';
update issues set search = lower(title || E'\n' || culprit);
