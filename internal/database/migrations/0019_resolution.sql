-- Old associations predate every pending resolution. Setting the default
-- separately avoids rewriting the existing table.
alter table release_projects add column linked_at timestamptz;
alter table release_projects alter column linked_at set default clock_timestamp();

-- Preserve the boundary even if retention later removes the release.
create table issue_resolutions (
    issue_id bigint primary key references issues on delete cascade,
    project_id bigint not null,
    version text not null,
    created_at timestamptz not null,
    pending_since timestamptz
);

-- A package qualifies the version but does not participate in ordering.
-- Use C collation on the result. Fixed widths avoid integer overflow and
-- preserve numeric order. Keep numeric and textual builds in separate ranges
-- so comparisons stay transitive even with mixed build codes.
create function release_key(v text) returns text language plpgsql immutable strict as $$
declare
    parts text[];
    component text;
    result text := '';
    build text;
begin
    if length(v)>255 or v ~ '[/\\[:cntrl:]]' then return null; end if;
    parts := regexp_match(v collate "C", '^@?[^@]+@([0-9]+)(?:\.([0-9]+))?(?:\.([0-9]+))?(?:\.([0-9]+))?([-a-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*)?(?:\+([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$');
    if parts is null or (parts[2] is null and parts[5] ~ '^[a-z]') or
       (length(substring(v from '@([^@]+)$')) in (12,16,20,32,40,64) and v ~ '@[a-fA-F0-9]+$') then
        return null;
    end if;
    -- A purely numeric prerelease identifier cannot have leading zeroes.
    if substring(parts[5] from 2) ~ '(^|\.)0[0-9]+(\.|$)' then return null; end if;
    foreach component in array parts[1:4] loop
        if component::numeric > 9223372036854775807 then return null; end if;
        result := result || lpad(ltrim(coalesce(component,''),'0'),19,'0');
    end loop;
    result := result || coalesce(nullif(regexp_replace(parts[5],'^-',''),''),'~') || '!';
    build := parts[6];
    if build is null then return result; end if;
    if build ~ '^[0-9]+$' then
        if build::numeric <= 18446744073709551615 then
            return result || '0' || lpad(ltrim(build,'0'),20,'0');
        end if;
    end if;
    return result || '1' || build;
end $$;

-- Sentry samples by creation date, even when the API chooses latest by
-- finalization date. Never switch order midway through a comparison.
create function release_after(project bigint, candidate text, candidate_date timestamptz,
    boundary text, boundary_date timestamptz, as_of timestamptz default null) returns boolean language plpgsql stable as $$
declare
    a text := release_key(candidate);
    b text := release_key(boundary);
    semantic boolean;
begin
    if candidate is null or candidate = '' or candidate = boundary then return false; end if;
    if a is not null and b is not null then
        select case when count(*) <= 2 then bool_or(valid) filter(where pos=1)
            else bool_or(valid) filter(where pos<=3) and (count(*)<10 or count(*) filter(where valid)>=3) end
        into semantic from (
            select release_key(r.version) is not null valid,
                row_number() over (order by r.created_at desc,r.id desc) pos
            from release_projects rp join releases r on r.id=rp.release_id
            where rp.project_id=project and (as_of is null or rp.linked_at is null or rp.linked_at<=as_of)
            order by r.created_at desc,r.id desc limit 10
        ) recent;
        if semantic then return a collate "C" > b collate "C"; end if;
    end if;
    return candidate_date > boundary_date;
end $$;

-- Discover the first qualifying association lazily. Publishing a release
-- (including an event on an open issue) does no resolution work. Evaluate
-- the project's versioning scheme as it was at each candidate's arrival.
create function resolution_target(fix issue_resolutions) returns issue_resolutions language plpgsql stable strict as $$
declare
    successor record;
begin
    if fix.pending_since is not null then
        for successor in
            select r.version,r.created_at,rp.linked_at
            from release_projects rp join releases r on r.id=rp.release_id
            where rp.project_id=fix.project_id and rp.linked_at>=fix.pending_since
            order by rp.linked_at,r.id
        loop
            if release_after(fix.project_id,successor.version,successor.created_at,
                             fix.version,fix.created_at,successor.linked_at) then
                fix.version := successor.version;
                fix.created_at := successor.created_at;
                fix.pending_since := null;
                exit;
            end if;
        end loop;
    end if;
    return fix;
end $$;

-- Also runs when an old writer reopens an issue during a rolling upgrade.
create function forget_resolution() returns trigger language plpgsql as $$
begin
    delete from issue_resolutions where issue_id=new.id;
    return new;
end $$;
create trigger clear_resolution after update of status on issues for each row
    when (old.status='resolved' and new.status<>'resolved') execute function forget_resolution();

-- Called after the issue lock, with only events actually inserted. VOLATILE
-- gives the lookup a fresh snapshot after waiting for a concurrent resolver.
create function issue_regresses(target bigint, versions text[]) returns boolean language plpgsql as $$
declare
    fix issue_resolutions;
begin
    select * into fix from issue_resolutions where issue_id=target;
    if not found then return true; end if;
    if fix.pending_since is not null then
        fix := resolution_target(fix);
        if fix.pending_since is not null then return false; end if;
        -- Pin under the issue lock before another replica can compare.
        update issue_resolutions set version=fix.version,created_at=fix.created_at,pending_since=null
        where issue_id=target;
    end if;
    return exists(select from releases r join release_projects rp on rp.release_id=r.id
        where rp.project_id=fix.project_id and r.version=any(versions)
          and release_after(fix.project_id,r.version,r.created_at,fix.version,fix.created_at));
end $$;
