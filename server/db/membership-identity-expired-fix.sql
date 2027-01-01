-- Development first. Preserve all identity checks; accept expired active accounts as well.
create or replace function public.membership_identity_candidate(p_member text)
returns table (registry_id bigint, email_lc text, expiry_date date)
language sql stable security invoker set search_path=public,pg_temp as $$
  select g.registry_id,g.email_lc,t.expiry_date
  from public.members m
  join public.membership_registry g on g.email_lc=m.email_lc
  join lateral (select mt.category,mt.expiry_date from public.membership_terms mt
    where mt.registry_id=g.registry_id order by mt.membership_year desc limit 1) t on true
  where m.member_id=p_member and m.account_status='active'
    and (m.membership_status='pending_payment'
      or (m.membership_status='active' and m.membership_expiry is not null and m.membership_expiry < now()))
    and coalesce(m.wix_member_id,'')<>''
    and coalesce(g.email_lc,'')<>'' and g.portal_member_id is null
    and g.legacy_member_number is not null
    and (select count(*) from public.membership_registry r where r.email_lc=m.email_lc)=1
    and not exists(select 1 from public.membership_registry r where r.portal_member_id=m.member_id)
    and lower(btrim(g.last_name))=lower(btrim(m.last_name)) and btrim(m.last_name)<>''
    and (lower(btrim(g.first_name))=lower(btrim(m.first_name))
      or (lower(btrim(g.first_name)) in ('ken','kenneth') and lower(btrim(m.first_name)) in ('ken','kenneth'))
      or (lower(btrim(g.first_name)) in ('ron','ronald') and lower(btrim(m.first_name)) in ('ron','ronald')))
    and btrim(m.first_name)<>'' and t.category='regular'
    and t.expiry_date >= (now() at time zone 'America/Halifax')::date;
$$;

