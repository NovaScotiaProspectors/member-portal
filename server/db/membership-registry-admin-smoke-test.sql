-- Development only. No real people; rollback even after successful assertions.
begin;
do $$
declare r jsonb; a bigint; b bigint; c bigint; d bigint; p bigint; other bigint;
  actor text:='fixture-admin-registry'; yr int; paid date:=(now() at time zone 'America/Halifax')::date;
begin
  yr:=extract(year from paid)+case when extract(month from paid)=12 or (extract(year from paid)=2026 and extract(month from paid)=11) then 1 else 0 end;
  insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id)
    values(actor,'Fixture','Staff','staff-fixture@example.invalid','staff-fixture@example.invalid','fixture','fixture-staff-wix');
  r:=public.admin_registry_create('First','Fixture','first@example.invalid','qa-fixture-1','',actor); a:=(r->>'registryId')::bigint;
  r:=public.admin_registry_create('Second','Fixture','second@example.invalid','qa-fixture-2','',actor); b:=(r->>'registryId')::bigint;
  r:=public.admin_registry_create('Third','Fixture','third@example.invalid','qa-fixture-3','',actor); c:=(r->>'registryId')::bigint;
  r:=public.admin_registry_create('Student','Fixture','student@example.invalid','qa-fixture-4','',actor); d:=(r->>'registryId')::bigint;
  r:=public.admin_registry_create('First','Fixture','first@example.invalid','different-num','',actor);
  if r->>'state' is distinct from 'review' then raise exception 'Duplicate registry not blocked'; end if;
  r:=public.admin_membership_record('etransfer','fixture-two-members',paid,7000,2,'regular','Fixture Payer','payer@example.invalid',actor);
  p:=(r->>'paymentId')::bigint;
  if r->>'state' is distinct from 'recorded' then raise exception 'Manual receipt failed'; end if;
  r:=public.admin_membership_record('etransfer','fixture-two-members',paid,7000,2,'regular','Fixture Payer','payer@example.invalid',actor);
  if r->>'state' is distinct from 'duplicate' then raise exception 'Duplicate receipt not blocked'; end if;
  begin
    perform public.admin_membership_allocate(p,array[a,a],yr,'Fixture verification',actor);
    raise exception 'Duplicate recipients not blocked';
  exception when raise_exception then if sqlerrm='Duplicate recipients not blocked' then raise; end if; end;
  r:=public.admin_membership_allocate(p,array[a,b],yr,'Fixture verification',actor);
  if r->>'state' is distinct from 'applied' then raise exception 'Family payment not allocated'; end if;
  if (select count(*) from public.membership_terms where payment_id=p and expiry_date=make_date(yr,12,31))<>2 then raise exception 'Incorrect allocated terms'; end if;
  perform public.admin_membership_allocate(p,array[a,b],yr,'Fixture replay',actor);
  if (select count(*) from public.membership_terms where payment_id=p)<>2 then raise exception 'Duplicate allocation'; end if;
  insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id)
    values('fixture-registry-first','First','Fixture','first@example.invalid','first@example.invalid','fixture','fixture-first-wix');
  r:=public.admin_registry_link(a,'fixture-registry-first',actor);
  if r->>'state' is distinct from 'linked' or not exists(select 1 from public.members where member_id='fixture-registry-first' and membership_status='active' and (membership_expiry at time zone 'America/Halifax')::date=make_date(yr,12,31)) then raise exception 'Prepaid member not activated on link'; end if;
  r:=public.admin_membership_record('cash','fixture-cash',paid,7000,2,'regular','Fixture','',actor); other:=(r->>'paymentId')::bigint;
  begin
    perform public.admin_membership_allocate(other,array[c,a],yr,'Fixture verification',actor);
    raise exception 'Double year not blocked';
  exception when raise_exception then if sqlerrm='Double year not blocked' then raise; end if; end;
  if exists(select 1 from public.membership_terms where registry_id=c) then raise exception 'Failed allocation partially applied'; end if;
  r:=public.admin_membership_close(other,'Fixture duplicate review',actor);
  if r->>'state' is distinct from 'closed' then raise exception 'Close failed'; end if;
  begin
    perform public.admin_membership_allocate(other,array[c,b],yr,'Fixture verification',actor);
    raise exception 'Closed receipt not blocked';
  exception when raise_exception then if sqlerrm='Closed receipt not blocked' then raise; end if; end;
  r:=public.admin_membership_record('cheque','fixture-cheque',paid,1500,1,'student','Fixture','',actor); other:=(r->>'paymentId')::bigint;
  insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id)
    values('fixture-registry-student','Student','Fixture','student@example.invalid','student@example.invalid','fixture','fixture-student-wix');
  perform public.admin_registry_link(d,'fixture-registry-student',actor);
  begin
    perform public.admin_membership_allocate(other,array[d],yr,'Fixture verification',actor);
    raise exception 'Unverified student not blocked';
  exception when raise_exception then if sqlerrm='Unverified student not blocked' then raise; end if; end;
  r:=public.admin_membership_record('zeffy','AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB',paid,3500,1,'regular','Fixture','fixture@example.invalid',actor);
  other:=(r->>'paymentId')::bigint;
  if r->>'state' is distinct from 'recorded' or not exists(select 1 from public.membership_payments where payment_id=other and state='review' and recorded_by=actor and review_reason='staff_verified_zeffy') then raise exception 'Zeffy staff receipt failed'; end if;
  r:=public.admin_membership_record('zeffy','aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',paid,3500,1,'regular','Fixture','fixture@example.invalid',actor);
  if r->>'state' is distinct from 'duplicate' then raise exception 'Zeffy duplicate not blocked'; end if;
  r:=public.capture_membership_payment('aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb','fixture@example.invalid','regular','fixture','fixture','fixture',now(),3500,'cad',1,true,'pending_account');
  if r->>'state' is distinct from 'review' then raise exception 'Zeffy provider retry bypassed review'; end if;
  if has_function_privilege('anon','public.admin_membership_allocate(bigint,bigint[],integer,text,text)','EXECUTE')
    or has_function_privilege('authenticated','public.admin_registry_link(bigint,text,text)','EXECUTE')
    or not has_function_privilege('service_role','public.admin_membership_record(text,text,date,bigint,integer,text,text,text,text)','EXECUTE') then raise exception 'Invalid RPC grants'; end if;
end $$;
rollback;
select 'admin registry, four manual methods, family allocation, duplicate checks, closure, prepaid account link, student gate and grants passed; fixtures rolled back' as result;
