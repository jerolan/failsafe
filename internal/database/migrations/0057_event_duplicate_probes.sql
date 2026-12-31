-- Even an empty subplan initializes all the partition indexes. Only open
-- the second set of probes when a cached summary fails validation. STABLE
-- keeps validation and both lookups in the caller's snapshot.
create or replace function event_duplicates(bigint[],uuid[],date[],date[],date[],bytea[])
returns boolean[] language plpgsql stable set plan_cache_mode=force_generic_plan as $$
declare
    oldest date;
    newest date;
    holes date[];
    found_ids boolean[];
begin
    select min(d),max(d) into oldest,newest from unnest($5) d;
    select array_agg(day) into holes from (
        select oldest+i as day from generate_series(0,newest-oldest) i
        except select d.day from unnest($5,$6) w(day,digest) join event_days d using(day,digest)
        where d.partition_id=to_regclass('events_'||to_char(d.day,'YYYYMMDD'))
    ) missing;

    found_ids := array(
        select exists(select from events e where e.project_id=n.pid and e.event_id=n.eid
            and e.day>=n.since_day and (e.day<oldest or e.day>=n.resume))
        from unnest($1,$2,$3,$4) with ordinality n(pid,eid,since_day,resume,pos)
        order by n.pos
    );
    if holes is null then return found_ids; end if;

    return array(
        select found_ids[n.pos] or exists(
            select from unnest(holes) h(day) where h.day>=n.since_day and h.day<n.resume and exists (
                select from events e where e.project_id=n.pid and e.event_id=n.eid and e.day=h.day offset 0))
        from unnest($1,$2,$3,$4) with ordinality n(pid,eid,since_day,resume,pos)
        order by n.pos
    );
end $$;
