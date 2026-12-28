-- Run only on the isolated development Supabase database first.
-- Take a backup before running against production, and obtain approval.
begin;
alter table public.projects add column if not exists primary_commodity text;
-- Only backfill unambiguous single-commodity projects. The first item in
-- historical multi-commodity records may have been sorted alphabetically.
update public.projects
set primary_commodity = btrim(commodities_text)
where primary_commodity is null
  and btrim(commodities_text) <> ''
  and position(',' in commodities_text) = 0;
comment on column public.projects.primary_commodity is
  'Explicit primary commodity code used for map colours. NULL means unconfirmed legacy data; commodities_text retains all codes.';
commit;
-- Review records requiring confirmation:
select id, title, commodities_text, primary_commodity
from public.projects where primary_commodity is null order by id;
