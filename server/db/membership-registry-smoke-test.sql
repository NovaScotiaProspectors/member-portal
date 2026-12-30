-- Run ONLY in disposable development Supabase after schema + migration.
-- Uses synthetic identities. All fixture writes roll back.
begin;
do $$
declare r jsonb; test_year integer; paid timestamptz;
begin
  test_year := extract(year from now() at time zone 'America/Halifax')::integer;
  paid := make_date(test_year,1,15)::timestamp at time zone 'America/Halifax';
  insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id)
    values ('registry-smoke-test','Fixture','Member','registry-smoke@example.invalid','registry-smoke@example.invalid','not-a-real-password','fixture-wix-id');

  r := public.capture_membership_payment('registry-smoke-payment','registry-smoke@example.invalid','regular','fixture-customer','fixture','member',
    paid,3500,'cad',1,true,'pending_account');
  if r->>'state' <> 'pending_account' then raise exception 'receipt not captured'; end if;
  r := public.find_membership_registry_member('registry-smoke-test');
  if r->>'state' <> 'linked' then raise exception 'new record not linked'; end if;
  r := public.apply_membership_payment('registry-smoke-payment','registry-smoke-test',test_year,true);
  if r->>'state' <> 'applied' then raise exception 'payment not applied: %',r; end if;
  if not exists(select 1 from public.members where member_id='registry-smoke-test' and membership_status='active' and membership_expiry = (make_date(test_year+1,1,1)::timestamp at time zone 'America/Halifax') - interval '1 millisecond') then
    raise exception 'membership not activated';
  end if;
  update public.members set membership_status='inactive' where member_id='registry-smoke-test';
  perform public.apply_membership_payment('registry-smoke-payment','registry-smoke-test',test_year,true);
  if not exists(select 1 from public.members where member_id='registry-smoke-test' and membership_status='inactive') then
    raise exception 'payment replay reactivated inactive member';
  end if;
  insert into public.membership_registry(legacy_member_number,first_name,last_name,email)
    values ('fixture-legacy','Returning','Member','returning@example.invalid');
  insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id)
    values ('registry-returning-test','Returning','Member','returning@example.invalid','returning@example.invalid','fixture','fixture-wix-returning');
  r := public.find_membership_registry_member('registry-returning-test');
  if r->>'state' <> 'review' then raise exception 'historical identity should need staff review'; end if;
  if not exists(select 1 from public.membership_registry_candidates(0) where member_id='registry-returning-test') then
    raise exception 'historical identity not in candidate queue';
  end if;
  if has_table_privilege('anon','public.membership_payments','SELECT') or
     has_function_privilege('authenticated','public.apply_membership_payment(text,text,integer,boolean)','EXECUTE') then
    raise exception 'registry permissions exposed';
  end if;
end $$;
rollback;
