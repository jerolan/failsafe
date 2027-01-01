create table status_pages (
    id bigint generated always as identity primary key,
    organization_id bigint not null references organizations on delete cascade,
    created timestamptz not null default now(),
    name text not null,
    slug text not null,
    is_public boolean not null default false,
    unique (organization_id, slug)
);

create table status_services (
    page_id bigint not null references status_pages on delete cascade,
    monitor_id bigint not null references monitors on delete cascade,
    primary key (page_id, monitor_id)
);
create index status_services_monitor on status_services(monitor_id);
