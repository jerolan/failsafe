-- Use a constant default for existing rows without rewriting the table.
alter table projects add column privacy jsonb not null default
    '{"dataScrubber":false,"dataScrubberDefaults":true,"sensitiveFields":[],"safeFields":[],"scrubIPAddresses":false,"scrubEmails":false}';
alter table projects alter column privacy set default
    '{"dataScrubber":true,"dataScrubberDefaults":true,"sensitiveFields":[],"safeFields":[],"scrubIPAddresses":false,"scrubEmails":false}';
create or replace view active_projects as select * from projects where deleting_at is null;
