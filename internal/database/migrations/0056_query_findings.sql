-- One random HMAC key per installation. A span export alone must not let a
-- reader test guesses about literal SQL values. Replicas share the key.
create table detector_key (secret uuid not null default gen_random_uuid());
insert into detector_key default values;

-- Only streamed DB spans carry a comparison token. An empty value avoids
-- adding a null bitmap to every classic child.
alter table spans add column detector bytea not null default '';

create table finding_queue (
    project_id bigint not null references projects on delete cascade,
    trace_id uuid not null,
    segment_id bytea not null,
    activity timestamptz not null,
    due timestamptz not null,
    primary key(project_id,trace_id,segment_id)
);
create index on finding_queue(due);

create table query_findings (
    day date not null,
    project_id bigint not null references projects on delete cascade,
    event_id uuid not null,
    kind text not null,
    query_id bytea not null,
    source_id bytea,
    parent_id bytea,
    offenders bytea not null,
    repetitions integer not null,
    elapsed double precision not null,
    op text not null,
    description text not null,
    group_hash bytea not null,
    primary key(project_id,event_id,kind,query_id,day)
) partition by range(day);

-- Findings follow root receipt days. A late child can change an earlier
-- day's count even if no query was received on that day.
create table finding_packs(day date primary key);
create table finding_days (
    day date not null references finding_packs on delete cascade,
    project_id bigint not null references projects on delete cascade,
    kind text not null,
    op text not null,
    description text not null,
    group_hash bytea not null,
    occurrences bigint not null,
    examples uuid[] not null
);
create index on finding_days(project_id,day);
create index on finding_days(day);

create function pack_finding_day(d date) returns void language plpgsql as $$
begin
    if d >= (now() at time zone 'UTC')::date then return; end if;
    execute format('lock table query_findings_%s in share mode',to_char(d,'YYYYMMDD'));
    insert into finding_packs values(d) on conflict do nothing;
    if not found then return; end if;
    insert into finding_days
        select d,project_id,kind,op,description,group_hash,count(*),
            (array_agg(distinct event_id order by event_id))[1:3]
        from query_findings where day=d group by project_id,kind,op,description,group_hash;
end $$;

create function invalidate_findings() returns trigger language plpgsql as $$
begin
    delete from finding_packs where day=case when tg_op='DELETE' then old.day else new.day end;
    return null;
end $$;
create trigger late_finding after insert on query_findings for each row
    when (new.day < (clock_timestamp() at time zone 'UTC')::date) execute function invalidate_findings();
create trigger replaced_finding after delete on query_findings for each row
    when (old.day < (clock_timestamp() at time zone 'UTC')::date) execute function invalidate_findings();

-- Leave the 0050 function in place for classic and older writers. A SQL
-- forwarding wrapper added measurable planning cost on each classic call.
-- Keep admission and retry decisions aligned with 0050.
-- The extra array carries only streamed DB facts, parallel to span IDs.
create function store_transaction_spans(pid bigint, kid bigint, eid uuid,
    traces uuid[], ids bytea[], parents bytea[], segments bytea[], starts timestamptz[], elapsed double precision[],
    ops text[], categories text[], statuses text[], descriptions text[], digests bytea[],
    roots integer[], events uuid[], names text[], methods text[], environments text[], releases text[], original text[], combined boolean, sampled boolean[], detector bytea[])
returns table(category text, scope text, resets timestamptz, quantity bigint) language plpgsql as $$
declare
    i integer;
    j integer;
    added bytea[];
    retried uuid[];
begin
    perform from active_projects where id=pid for key share;
    if not found then raise exception 'Project is no longer active'; end if;
    if combined then
        if exists(select from transaction_backfill) then
            select array_agg(traces[roots[n]]) into retried from generate_subscripts(events,1) n
                where exists(select from transactions where project_id=pid and event_id=events[n]);
        else
            select array_agg(traces[roots[n]]) into retried from generate_subscripts(events,1) n
                join transaction_receipts r on r.project_id=pid and r.event_id=events[n]
                where exists(select from transactions t where t.project_id=pid and t.event_id=r.event_id and t.day=r.day);
        end if;
    elsif eid is not null and (exists(select from transaction_backfill) or
        exists(select from transaction_receipts where project_id=pid and event_id=eid)) then
        if exists(select from transactions where project_id=pid and event_id=eid) then return; end if;
    end if;
    begin
        -- Keep the day lookup on the outside of the nested loop. The
        -- lateral scan prunes partitions at execution time, once per day.
        with known as materialized (
            select d.trace_id,s.span_id from (select distinct unnest(traces) as trace) t
            join span_days d on d.project_id=pid and d.trace_id=t.trace
            cross join lateral (select span_id from spans
                where project_id=pid and trace_id=d.trace_id and day=d.day offset 0) s
        ), fresh as (
            insert into spans(project_id,trace_id,span_id,parent_span_id,segment_id,started_at,duration,op,category,status,description,group_hash,detector)
                select pid,trace,id,parent,segment,started,duration_ms,operation,cat,outcome,label,digest,coalesce(facts,''::bytea)
                from unnest(traces,ids,parents,segments,starts,elapsed,ops,categories,statuses,descriptions,digests,detector)
                    as item(trace,id,parent,segment,started,duration_ms,operation,cat,outcome,label,digest,facts)
                where (retried is null or item.trace<>all(retried))
                  and not exists(select from known s where s.trace_id=item.trace and s.span_id=item.id)
                on conflict do nothing returning trace_id,span_id,segment_id,day
        ), remember as (
            insert into span_days(project_id,trace_id,day)
                select distinct pid,trace_id,day from fresh on conflict do nothing
        ), streamed as (
            -- An array of null items
            -- still signals activity, including the arrival of a root.
            select trace_id,segment_id,bool_or(span_id=segment_id) as has_root
            from fresh where detector is not null and segment_id is not null
            group by trace_id,segment_id
        ), scheduled as (
            insert into finding_queue(project_id,trace_id,segment_id,activity,due)
                select pid,f.trace_id,f.segment_id,statement_timestamp(),statement_timestamp()+
                    case when f.has_root or exists (
                        select from span_days d join spans s using(project_id,trace_id,day)
                        where d.project_id=pid and d.trace_id=f.trace_id and s.span_id=f.segment_id and s.segment_id=s.span_id
                    ) then interval '10 seconds' else interval '60 seconds' end
                from streamed f order by f.trace_id,f.segment_id
                on conflict(project_id,trace_id,segment_id) do update set activity=excluded.activity,due=excluded.due
        ) select count(*),array_agg(uuid_send(trace_id)||span_id) filter(where span_id=segment_id)
            into quantity,added from fresh;
        if quantity=0 then return; end if;
        if combined then
            -- IDs are locked and checked above. Only newly inserted roots
            -- project into Performance, just as in the single-item path.
            perform store_transaction_roots(pid,array(
                select row(events[n],traces[r],ids[r],parents[r],starts[r],elapsed[r],names[n],ops[r],
                    methods[n],original[n],environments[n],releases[n],coalesce(sampled[n],false))::transaction_root
                from unnest(roots) with ordinality as root(r,n)
                where (uuid_send(traces[r])||ids[r]) = any(added)));
            return;
        end if;
        for j in 1..coalesce(cardinality(roots),0) loop
            i := roots[j];
            if added is null or not (uuid_send(traces[i])||ids[i] = any(added)) then continue; end if;
            select l.scope,l.resets into scope,resets from store_transaction(pid,case when eid is null then 0 else kid end,
                events[j],traces[i],ids[i],parents[i],starts[i],elapsed[i],names[j],ops[i],methods[j],original[j],environments[j],releases[j],coalesce(sampled[j],false)) l;
            if found then
                category := 'transaction';
                raise sqlstate 'P0551';
            end if;
        end loop;
        if kid<>0 then
            select l.scope,l.resets into scope,resets from admit_span(pid,kid,quantity) l;
            if found then
                category := 'span';
                raise sqlstate 'P0551';
            end if;
        end if;
    exception when sqlstate 'P0551' then
        -- Relay admits the transaction before enforcing extracted-span
        -- quotas. Restore its summary after rolling back the span batch.
        if category='span' and eid is not null and uuid_send(traces[1])||ids[1] = any(added) then
            perform from store_transaction(pid,kid,eid,traces[1],ids[1],parents[1],starts[1],elapsed[1],
                names[1],ops[1],methods[1],original[1],environments[1],releases[1],coalesce(sampled[1],false));
            category := 'extracted';
        end if;
        return next;
    end;
end $$;

-- A late span belongs to its root's receipt day, even across an upgrade.
-- Mirror the retained partitions without scanning transaction history.
do $$
declare d date;
begin
    for d in select to_date(right(c.relname,8),'YYYYMMDD')
        from pg_inherits i join pg_class c on c.oid=i.inhrelid
        where i.inhparent='transactions'::regclass and c.relname ~ '^transactions_[0-9]{8}$'
    loop
        execute format('create table query_findings_%s partition of query_findings for values from (%L) to (%L)',
            to_char(d,'YYYYMMDD'),d,d+1);
    end loop;
end $$;
