-- Older receivers omit the trailing column on insert.
alter table ingestion_outcomes add column filtered bigint not null default 0;
