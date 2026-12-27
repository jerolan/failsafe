alter table projects add column deleting_at timestamptz;
-- PostgreSQL freezes the column list. Use CREATE OR REPLACE VIEW active_projects
-- after adding project columns that must be available through this view.
create view active_projects as select * from projects where deleting_at is null;

-- The previous image also checks public_key on every request. Move a disabled
-- key out of that column until the owner enables it again.
alter table project_keys
    add column label text not null default 'Default',
    add column disabled_key uuid,
    alter column public_key drop not null,
    add constraint one_key check ((public_key is null) <> (disabled_key is null));
