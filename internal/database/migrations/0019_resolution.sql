-- Preserve the boundary even if retention later removes the release.
create table issue_resolutions (
    issue_id bigint primary key references issues on delete cascade,
    project_id bigint not null,
    version text not null,
    created_at timestamptz not null,
    kind text not null check (kind in ('release','next','next_semver'))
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

-- Sentry samples by creation date even when latest uses finalization time.
create function project_uses_semver(project bigint) returns boolean language sql stable as $$
    select case when count(*) <= 2 then bool_or(valid) filter(where pos=1)
        else bool_or(valid) filter(where pos<=3) and (count(*)<10 or count(*) filter(where valid)>=3) end
    from (
        select release_key(r.version) is not null valid,
            row_number() over (order by r.created_at desc,r.id desc) pos
        from release_projects rp join releases r on r.id=rp.release_id
        where rp.project_id=project order by r.created_at desc,r.id desc limit 10
    ) recent
$$;

-- The fix must work in a named release. For next, the stored version
-- is the last release still expected to contain the error.
create function release_regresses(fix issue_resolutions, candidate releases)
returns boolean language plpgsql stable strict as $$
declare
    a text := release_key(candidate.version);
    b text := release_key(fix.version);
begin
    if candidate.version = fix.version then return fix.kind='release'; end if;
    if a is not null and b is not null and project_uses_semver(fix.project_id) then
        if fix.kind='release' then return a collate "C" >= b collate "C"; end if;
        return a collate "C" > b collate "C";
    end if;
    return candidate.created_at > fix.created_at;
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
    return exists(select from releases r join release_projects rp on rp.release_id=r.id
        where rp.project_id=fix.project_id and r.version=any(versions)
          and release_regresses(fix,r));
end $$;
