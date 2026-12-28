create table organization_aliases (
    slug text primary key,
    organization_id bigint not null references organizations on delete cascade
);
