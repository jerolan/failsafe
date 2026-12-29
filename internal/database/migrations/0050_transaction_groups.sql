create table transaction_groups (
    id bigint generated always as identity primary key,
    project_id bigint not null references projects on delete cascade,
    name text not null,
    op text not null,
    method text not null,
    unique(project_id,name,op,method)
);

-- The published receiver already has retained observations. Neither column
-- rewrites partitions. Resolve old rows by their original four keys.
alter table transactions add column group_id bigint, add column sampled boolean not null default false;
insert into transaction_groups(project_id,name,op,method)
    select distinct project_id,name,op,method from transactions;

-- Keep the old retry lookup until maintenance indexes each existing day.
create table transaction_backfill(day date primary key);
insert into transaction_backfill
    select to_date(right(c.relname,8),'YYYYMMDD') from pg_inherits i join pg_class c on c.oid=i.inhrelid
    where i.inhparent='transactions'::regclass and c.relname ~ '^transactions_[0-9]{8}$';

-- One lookup for a new ID instead of a random index read per retained
-- day. Only a possible retry needs to consult the partitions themselves.
create table transaction_receipts (
    project_id bigint not null references projects on delete cascade,
    event_id uuid not null,
    group_id bigint not null,
    day date not null default (now() at time zone 'UTC')::date,
    primary key(project_id,event_id)
);
create index on transaction_receipts(day);
create index on transaction_receipts(group_id);

create function index_transaction_day(d date) returns void language plpgsql as $$
begin
    insert into transaction_receipts(project_id,event_id,group_id,day)
        select t.project_id,t.event_id,g.id,t.day from transactions t
        join transaction_groups g using(project_id,name,op,method)
        where t.day=d and t.group_id is null on conflict do nothing;
    delete from transaction_backfill where day=d;
end $$;

-- Both a single envelope and a batch of roots can arrive under the same
-- project lock. Only the caller handles retries and admission.
create type transaction_root as (
    event_id uuid, trace_id uuid, span_id bytea, parent_span_id bytea,
    started_at timestamptz, duration double precision, name text, op text,
    method text, status text, environment text, release text, sampled boolean
);
create function store_transaction_roots(pid bigint, roots transaction_root[]) returns void language plpgsql as $$
declare
    stored integer;
begin
    perform from active_projects p where p.id=pid for key share of p;
    if not found then raise exception 'Project is no longer active'; end if;
    -- Insert missing keys in stable order. A second statement sees groups
    -- that a competing replica committed while the insert waited.
    insert into transaction_groups(project_id,name,op,method)
        select distinct pid,r.name,r.op,r.method from unnest(roots) r
        where not exists (select from transaction_groups g where g.project_id=pid
            and (g.name,g.op,g.method)=(r.name,r.op,r.method))
        order by r.name,r.op,r.method on conflict do nothing;
    with added as (
        insert into transactions(project_id,event_id,trace_id,span_id,parent_span_id,started_at,duration,
            name,op,method,status,environment,release,sampled,group_id)
        select pid,r.*,g.id from unnest(roots) r join transaction_groups g using(name,op,method)
        where g.project_id=pid for key share of g
        returning project_id,event_id,group_id,day
    )
    insert into transaction_receipts(project_id,event_id,group_id,day) select * from added
        on conflict(project_id,event_id) do update set day=excluded.day,group_id=excluded.group_id;
    get diagnostics stored = row_count;
    if stored<>cardinality(roots) then raise exception 'Transaction group removed during insert'; end if;
end $$;

create function store_transaction(pid bigint, kid bigint, eid uuid, trace uuid, span bytea, parent bytea,
    started timestamptz, elapsed double precision, title text, operation text, verb text, outcome text,
    env text, version text, sdk_sampled boolean) returns table(scope text, resets timestamptz) language plpgsql as $$
begin
    if exists (select from transaction_backfill) or exists (select from transaction_receipts where project_id=pid and event_id=eid) then
        if exists (select from transactions where project_id=pid and event_id=eid) then return; end if;
    end if;
    if kid<>0 then
        return query select * from admit_transaction(pid,kid);
        if found then return; end if;
    end if;
    perform store_transaction_roots(pid,array[row(eid,trace,span,parent,started,elapsed,title,operation,
        verb,outcome,env,version,sdk_sampled)::transaction_root]);
end $$;

-- During a rolling upgrade both versions must use the same retry and
-- admission checks. Older envelopes did not report sampling to the writer.
create or replace function store_transaction(pid bigint, kid bigint, eid uuid, trace uuid, span bytea, parent bytea,
    started timestamptz, elapsed double precision, title text, operation text, verb text, outcome text,
    env text, version text) returns table(scope text, resets timestamptz) language sql as $$
    select * from store_transaction(pid,kid,eid,trace,span,parent,started,elapsed,title,operation,verb,outcome,env,version,false)
$$;

-- One fixed-width observation (25 bytes) per stored transaction. Keep
-- start times for partial intervals and every duration for interpolation.
create function transaction_sample(gid bigint, started timestamptz, elapsed double precision, sampled boolean)
returns bytea immutable parallel safe language sql as $$
    select int8send(gid) || timestamptz_send(started) || float8send(elapsed) || boolsend(sampled)
$$;
create table transaction_days (
    day date not null,
    project_id bigint not null references projects on delete cascade,
    environment text not null,
    status text not null,
    samples bytea not null,
    primary key(day,project_id,environment,status)
);
create index on transaction_days(project_id);

create function pack_transaction_day(d date) returns void language plpgsql as $$
begin
    if d >= (now() at time zone 'UTC')::date then return; end if;
    -- Serialize with a transaction still committing across midnight.
    execute format('lock table transactions_%s in share mode',to_char(d,'YYYYMMDD'));
    insert into transaction_days
        select d,t.project_id,t.environment,t.status,
            string_agg(transaction_sample(g.id,t.started_at,t.duration,t.sampled),''::bytea)
        from transactions t join transaction_groups g using(project_id,name,op,method)
        where t.day=d group by t.project_id,t.environment,t.status on conflict do nothing;
end $$;

create function invalidate_transaction_day() returns trigger language plpgsql as $$
begin
    delete from transaction_days where day=new.day;
    return null;
end $$;
create trigger late_transaction after insert on transactions for each row
    when (new.day < (clock_timestamp() at time zone 'UTC')::date)
    execute function invalidate_transaction_day();

-- Keep 0049's span and quota semantics. Only the root projection and
-- retry lookup change; each root carries its own envelope sampling flag.
create function store_transaction_spans(pid bigint, kid bigint, eid uuid,
    traces uuid[], ids bytea[], parents bytea[], segments bytea[], starts timestamptz[], elapsed double precision[],
    ops text[], categories text[], statuses text[], descriptions text[], digests bytea[],
    roots integer[], events uuid[], names text[], methods text[], environments text[], releases text[], original text[], combined boolean, sampled boolean[])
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
            insert into spans(project_id,trace_id,span_id,parent_span_id,segment_id,started_at,duration,op,category,status,description,group_hash)
                select pid,trace,id,parent,segment,started,duration_ms,operation,cat,outcome,label,digest
                from unnest(traces,ids,parents,segments,starts,elapsed,ops,categories,statuses,descriptions,digests)
                    as item(trace,id,parent,segment,started,duration_ms,operation,cat,outcome,label,digest)
                where (retried is null or item.trace<>all(retried))
                  and not exists(select from known s where s.trace_id=item.trace and s.span_id=item.id)
                on conflict do nothing returning trace_id,span_id,segment_id,day
        ), remember as (
            insert into span_days(project_id,trace_id,day)
                select distinct pid,trace_id,day from fresh on conflict do nothing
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

-- Replicas running 0049 send no sampling flags.
create or replace function store_transaction_spans(pid bigint, kid bigint, eid uuid,
    traces uuid[], ids bytea[], parents bytea[], segments bytea[], starts timestamptz[], elapsed double precision[],
    ops text[], categories text[], statuses text[], descriptions text[], digests bytea[],
    roots integer[], events uuid[], names text[], methods text[], environments text[], releases text[], original text[], combined boolean default false)
returns table(category text, scope text, resets timestamptz, quantity bigint) language sql as $$
    select * from store_transaction_spans(pid,kid,eid,traces,ids,parents,segments,starts,elapsed,ops,
        categories,statuses,descriptions,digests,roots,events,names,methods,environments,releases,original,combined,null::boolean[])
$$;
