-- tables: all tables that exist after this migration. Startup uses it to find
-- tables that belong to another application.
create table failsafe_migrations (
    version integer primary key,
    name text not null,
    tables text[] not null,
    applied_at timestamptz not null default now()
);
