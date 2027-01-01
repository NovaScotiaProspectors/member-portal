-- Development only. All synthetic records rolled back.
begin;
do $$
declare r jsonb; rid bigint; yr int:=extract(year from (now() at time zone 'America/Halifax'));
begin
  insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id)
  values ('qa-transfer-staff','QA','Staff','qa-transfer-staff@example.invalid','qa-transfer-staff@example.invalid','fixture','qa-transfer-staff'),
  ('qa-transfer-old','QA','Member','qa-transfer-old@example.invalid','qa-transfer-old@example.invalid','fixture','qa-transfer-old'),
  ('qa-transfer-new','QA','Member','qa-transfer-new@example.invalid','qa-transfer-new@example.invalid','fixture','qa-transfer-new'),
  ('qa-transfer-wrong','Other','Member','qa-transfer-wrong@example.invalid','qa-transfer-wrong@example.invalid','fixture','qa-transfer-wrong');
  insert into public.membership_registry(first_name,last_name,email,portal_member_id) values('QA','Member','qa-transfer-old@example.invalid','qa-transfer-old') returning registry_id into rid;
  insert into public.membership_terms(registry_id,membership_year,category,expiry_date,source_reference) values(rid,yr,'regular',make_date(yr,12,31),'fixture');
  update public.members set membership_status='active',membership_expiry=((make_date(yr,12,31)+1)::timestamp at time zone 'America/Halifax')-interval '1 millisecond' where member_id='qa-transfer-old';
  perform public.admin_registry_contact(rid,'qa-transfer-old@example.invalid','qa-transfer-contact@example.invalid','fixture contact','qa-transfer-staff');
  if not exists(select 1 from public.membership_registry where registry_id=rid and email='qa-transfer-contact@example.invalid') or not exists(select 1 from public.members where member_id='qa-transfer-old' and email='qa-transfer-old@example.invalid') then raise exception 'Contact edit failed'; end if;
  begin
    perform public.admin_registry_transfer(rid,'qa-transfer-old','qa-transfer-wrong','fixture wrong','qa-transfer-staff');
    raise exception 'wrong account accepted';
  exception when raise_exception then if sqlerrm<>'Account names must match for transfer' then raise; end if; end;
  r:=public.admin_registry_transfer(rid,'qa-transfer-old','qa-transfer-new','fixture correct','qa-transfer-staff');
  if r->>'state'<>'transferred' or not exists(select 1 from public.membership_registry where registry_id=rid and portal_member_id='qa-transfer-new') or not exists(select 1 from public.members where member_id='qa-transfer-old' and membership_status='pending_payment' and membership_expiry is null) or not exists(select 1 from public.members where member_id='qa-transfer-new' and membership_status='active' and (membership_expiry at time zone 'America/Halifax')::date=make_date(yr,12,31)) then raise exception 'Transfer failed'; end if;
  if (select count(*) from public.membership_terms where registry_id=rid)<>1 or (select count(*) from public.membership_registry_changes where registry_id=rid)<>2 then raise exception 'History or audit failed'; end if;
  if (public.find_membership_registry_member('qa-transfer-old')->>'state')<>'review' then raise exception 'Old login reclaimed registry'; end if;
  begin
    perform public.admin_registry_transfer(rid,'qa-transfer-old','qa-transfer-new','fixture stale','qa-transfer-staff');
    raise exception 'stale transfer accepted';
  exception when raise_exception then if sqlerrm<>'Registry changed; refresh and retry' then raise; end if; end;
  if has_function_privilege('anon','public.admin_registry_transfer(bigint,text,text,text,text)','EXECUTE') or has_function_privilege('authenticated','public.admin_registry_contact(bigint,text,text,text,text)','EXECUTE') or has_table_privilege('anon','public.membership_registry_changes','SELECT') then raise exception 'Public grants unsafe'; end if;
end $$;
rollback;
select 'Contact edit, transfer, old access revoked, history retained, mismatch/stale/reclaim blocked, permissions passed; fixtures rolled back' as result;
