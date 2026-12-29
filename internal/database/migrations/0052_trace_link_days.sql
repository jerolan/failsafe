-- Trace IDs are random. Putting the receipt day first keeps new writes
-- on today's leaves. The scheduler builds the replacement concurrently
-- outside the migration transaction. Both key orders cover this lookup.
-- PostgreSQL 16 and 17 cannot skip the leading key on their own.
create function trace_entries(target uuid) returns setof trace_links
language sql stable as $$
    with recursive days(day) as (
        select min(day) from trace_links
        union all
        select (select min(day) from trace_links where day>d.day)
        from days d where d.day is not null
    )
    select l.* from days d cross join lateral (
        select * from trace_links where day=d.day and trace_id=target offset 0
    ) l
$$;
