-- Some managed databases omit contrib or restrict CREATE EXTENSION.
-- LIKE has the same semantics without the optional operator class.
do $$
begin
    create extension if not exists pg_trgm;
exception when others then
    raise notice 'Log text search will run without pg_trgm: %', sqlstate;
end $$;
