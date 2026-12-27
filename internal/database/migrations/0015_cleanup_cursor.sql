-- Internal progress only. These columns do not belong in active_projects.
alter table projects add column cleanup_day date, add column cleanup_after uuid;
