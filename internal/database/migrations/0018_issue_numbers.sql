-- Build the mapping before taking a write lock on issues. A foreign key to
-- issues would hold that lock throughout the backfill, so use a delete trigger.
create table issue_numbers (
    issue_id bigint primary key,
    project_id bigint not null,
    number bigint not null,
    redirected_to bigint,
    unique (project_id, number)
);
insert into issue_numbers (issue_id, project_id, number)
select id, project_id, row_number() over (partition by project_id order by first_seen, id) from issues;
create index issue_number_redirects on issue_numbers (redirected_to) where redirected_to is not null;
create table issue_counters (
    project_id bigint primary key references projects on delete cascade,
    last_number bigint not null
);
insert into issue_counters select project_id, max(number) from issue_numbers group by project_id;

create function number_issue() returns trigger language plpgsql as $$
declare n bigint;
begin
    insert into issue_counters values (new.project_id, 1)
    on conflict (project_id) do update set last_number = issue_counters.last_number + 1
    returning last_number into n;
    insert into issue_numbers (issue_id, project_id, number) values (new.id, new.project_id, n);
    return null;
end $$;
create function forget_issue_number() returns trigger language plpgsql as $$
begin
    delete from issue_numbers where (issue_id = old.id and redirected_to is null) or redirected_to = old.id;
    return null;
end $$;
create trigger new_issue_number after insert on issues for each row execute function number_issue();
create trigger remove_issue_number after delete on issues for each row execute function forget_issue_number();
-- Catch up with the old replicas that wrote during the initial scan.
delete from issue_numbers n where not exists (select from issues where id = n.issue_id);
with missing as (
    select i.id, i.project_id, coalesce(c.last_number, 0) + row_number() over (partition by i.project_id order by i.first_seen, i.id) as number
    from issues i left join issue_counters c using (project_id)
    where not exists (select from issue_numbers where issue_id = i.id)
), added as (
    insert into issue_numbers (issue_id, project_id, number) select * from missing returning *
)
insert into issue_counters select project_id, max(number) from added group by project_id
on conflict (project_id) do update set last_number = excluded.last_number;

-- Old writers leave this null. Read their tags from the compressed payload.
alter table events add column search_tags jsonb;

-- Call before deleting the absorbed issue, in the merge transaction. Flatten
-- earlier redirects so lookup never needs to traverse a chain.
create function redirect_issue_number(absorbed bigint, survivor bigint) returns void language sql as $$
    update issue_numbers n set redirected_to = survivor
    from issue_numbers target
    where target.issue_id = survivor and target.project_id = n.project_id
      and (n.issue_id = absorbed or n.redirected_to = absorbed)
$$;
