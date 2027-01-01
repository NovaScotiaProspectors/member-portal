-- Run only in development. Synthetic records are rolled back.
begin;
do $$
declare mid text:='identity-test-'||gen_random_uuid(); em text; rid bigint; extra bigint; y int:=extract(year from now() at time zone 'America/Halifax'); h text:=repeat('a',64); result jsonb; n int;
begin
  em:=mid||'@example.invalid';
  insert into public.members(member_id,email,email_lc,first_name,last_name,password_hash,wix_member_id)
    values(mid,em,em,'Kenneth','Synthetic','unused',mid);
  insert into public.membership_registry(first_name,last_name,email,legacy_member_number)
    values('Ken','Synthetic',em,mid) returning registry_id into rid;
  insert into public.membership_terms(registry_id,membership_year,category,expiry_date,source_reference)
    values(rid,y,'regular',make_date(y,12,31),'synthetic-test');
  -- Shared email must be held, not linked.
  insert into public.membership_registry(first_name,last_name,email,legacy_member_number)
    values('Other','Synthetic',em,mid||'-other') returning registry_id into extra;
  if (public.issue_membership_identity_code(mid,h)->>'state')<>'review' then raise exception 'shared email accepted'; end if;
  update public.membership_registry set email='other-'||em where registry_id=extra;
  update public.membership_registry set last_name='Mismatch' where registry_id=rid;
  if (public.issue_membership_identity_code(mid,h)->>'state')<>'review' then raise exception 'name mismatch accepted'; end if;
  update public.membership_registry set last_name='Synthetic' where registry_id=rid;
  update public.members set membership_status='active',membership_expiry=now()+interval '1 day' where member_id=mid;
  if (public.issue_membership_identity_code(mid,h)->>'state')<>'review' then raise exception 'already active account accepted'; end if;
  update public.members set membership_expiry=now()-interval '1 day' where member_id=mid;
  if (public.issue_membership_identity_code(mid,h)->>'state')<>'issued' then raise exception 'expired active member rejected'; end if;
  if (public.issue_membership_identity_code(mid,h)->>'state')<>'waiting' then raise exception 'rate limit failed'; end if;
  for n in 1..5 loop
    if (public.confirm_membership_identity_code(mid,repeat('b',64))->>'state')<>'invalid' then raise exception 'wrong code accepted'; end if;
  end loop;
  if (public.confirm_membership_identity_code(mid,h)->>'state')<>'invalid' then raise exception 'attempt limit failed'; end if;
  update public.membership_identity_challenges set expires_at=now()-interval '1 second' where member_id=mid;
  if (public.confirm_membership_identity_code(mid,h)->>'state')<>'invalid' then raise exception 'expired code accepted'; end if;
  if (public.issue_membership_identity_code(mid,h)->>'state')<>'issued' then raise exception 'resend failed'; end if;
  if (public.confirm_membership_identity_code(mid,h)->>'state')<>'linked' then raise exception 'valid code not linked'; end if;
  if not exists(select 1 from public.members m join public.membership_registry r on r.portal_member_id=m.member_id
    where m.member_id=mid and r.registry_id=rid and m.membership_status='active' and (m.membership_expiry at time zone 'America/Halifax')::date=make_date(y,12,31)) then raise exception 'membership or expiry wrong'; end if;
  if (public.confirm_membership_identity_code(mid,h)->>'state')<>'invalid' then raise exception 'replay accepted'; end if;
  if has_function_privilege('anon','public.confirm_membership_identity_code(text,text)','execute') or has_function_privilege('authenticated','public.issue_membership_identity_code(text,text)','execute') or has_table_privilege('anon','public.membership_identity_challenges','select') then raise exception 'public grant'; end if;
end $$;
select 'PASS: shared email, name mismatch, rate limit, wrong/expired/replayed codes, successful activation, Atlantic expiry and permissions' as result;
rollback;
