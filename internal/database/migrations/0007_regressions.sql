-- The time of the event that opened a resolved issue again. It goes away when a
-- developer changes the status.
alter table issues add column regressed_at timestamptz;
