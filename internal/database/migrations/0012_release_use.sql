-- The last day on which an event or a build used the release.
alter table releases add column used_on date not null default (now() at time zone 'utc')::date;
-- The release of the first event. It is not a foreign key, because a release
-- can be deleted while its events arrive.
alter table issues add column first_release_id bigint;
