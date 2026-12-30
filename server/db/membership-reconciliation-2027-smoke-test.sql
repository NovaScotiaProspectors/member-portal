-- Isolated development only; fixed 2027 renewal scenario, run before 2028.
-- All rows are fictional and transaction is rolled back.
begin;
do $$
declare r jsonb; rid bigint; pid bigint; h bigint; actor text:='qa-auto-202712-staff'; paid timestamptz:='2026-12-20 10:00:00-04'; target timestamptz:='2028-01-01 00:00:00-04'::timestamptz - interval '1 millisecond';
begin
-- Capture a fictional payment before a portal account exists.
r:=public.capture_membership_payment('qa-auto-202712-1','qa-auto-202712@example.invalid','regular','qa-customer','autotest','member',paid,3500,'cad',1,true,'pending_account');
if r->>'state' is distinct from 'pending_account' then raise exception 'pre-registration capture failed'; end if;
if exists(select 1 from public.members where email_lc='qa-auto-202712@example.invalid') then raise exception 'unexpected account exists'; end if;
insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id,phone)
values('qa-auto-202712-1','Autotest','Member','qa-auto-202712@example.invalid','qa-auto-202712@example.invalid','fixture','qa-wix-auto-202712','9025550100');
r:=public.find_membership_registry_member('qa-auto-202712-1');
if r->>'state' is distinct from 'linked' then raise exception 'registry association failed'; end if;
rid:=(r->>'registryId')::bigint;
r:=public.apply_membership_payment('qa-auto-202712-1','qa-auto-202712-1',2027,true);
if r->>'state' is distinct from 'applied' then raise exception 'automatic application failed: %',r; end if;
if not exists(select 1 from public.members where member_id='qa-auto-202712-1' and membership_status='active' and membership_expiry=target) then raise exception 'incorrect activation or Atlantic expiry'; end if;
if (select count(*) from public.membership_terms where registry_id=rid and membership_year=2027)<>1 then raise exception 'term not unique'; end if;
-- A retry is exactly once; a second distinct payment for the year goes to review.
r:=public.capture_membership_payment('qa-auto-202712-1','qa-auto-202712@example.invalid','regular','qa-customer','autotest','member',paid,3500,'cad',1,true,'pending_account');
if r->>'state' is distinct from 'applied' then raise exception 'retry not idempotent'; end if;
perform public.capture_membership_payment('qa-auto-202712-2','qa-auto-202712@example.invalid','regular','qa-customer','autotest','member',paid,3500,'cad',1,true,'pending_account');
r:=public.apply_membership_payment('qa-auto-202712-2','qa-auto-202712-1',2027,true);
if r->>'reason' is distinct from 'already_paid_year' then raise exception 'second payment not held for review'; end if;
-- Changed provider data cannot activate.
perform public.capture_membership_payment('qa-auto-202712-change','qa-auto-202712-change@example.invalid','regular','qa-customer','changed','member',paid,3500,'cad',1,true,'pending_account');
r:=public.capture_membership_payment('qa-auto-202712-change','qa-auto-202712-change@example.invalid','regular','qa-customer','changed','member',paid,3500,'cad',1,false,'details_require_review');
if r->>'state' is distinct from 'review' or r->>'reason' is distinct from 'provider_changed' then raise exception 'changed provider data not held'; end if;
-- Unverified student stays pending.
insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id)
values('qa-auto-202712-student','Studentfixture','Member','qa-auto-202712-student@example.invalid','qa-auto-202712-student@example.invalid','fixture','qa-wix-student-202712');
perform public.capture_membership_payment('qa-auto-202712-student','qa-auto-202712-student@example.invalid','student','qa-customer','studentfixture','member',paid,1500,'cad',1,true,'pending_account');
r:=public.apply_membership_payment('qa-auto-202712-student','qa-auto-202712-student',2027,false);
if r->>'reason' is distinct from 'student_verification_required' then raise exception 'student eligibility bypass'; end if;
-- Historical paid member: staff links the existing record after identity review.
insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id)
values(actor,'Stafffixture','Test','qa-auto-202712-staff@example.invalid','qa-auto-202712-staff@example.invalid','fixture','qa-wix-staff-202712');
r:=public.admin_registry_create('Historicalfixture','Member','qa-auto-202712-history@example.invalid','qa-auto-202712-legacy','',actor); h:=(r->>'registryId')::bigint;
r:=public.admin_membership_record('etransfer','qa-auto-202712-history',paid::date,3500,1,'regular','Historicalfixture Member','qa-auto-202712-history@example.invalid',actor); pid:=(r->>'paymentId')::bigint;
r:=public.admin_membership_allocate(pid,array[h],2027,'Fictional QA payment',actor);
if r->>'state' is distinct from 'applied' then raise exception 'historical prepayment not allocated'; end if;
insert into public.members(member_id,first_name,last_name,email,email_lc,password_hash,wix_member_id)
values('qa-auto-202712-history','Historicalfixture','Member','qa-auto-202712-history@example.invalid','qa-auto-202712-history@example.invalid','fixture','qa-wix-history-202712');
r:=public.find_membership_registry_member('qa-auto-202712-history');
if r->>'state' is distinct from 'review' then raise exception 'historical identity bypass'; end if;
r:=public.admin_registry_link(h,'qa-auto-202712-history',actor);
if r->>'state' is distinct from 'linked' or not exists(select 1 from public.members where member_id='qa-auto-202712-history' and membership_status='active' and membership_expiry=target) then raise exception 'prepaid link did not activate'; end if;
if has_function_privilege('anon','public.apply_membership_payment(text,text,integer,boolean)','execute') or has_function_privilege('authenticated','public.admin_registry_link(bigint,text,text)','execute') then raise exception 'privileged RPC exposed'; end if;
end $$;
rollback;
select 'PASS: pre-signup receipt, automatic activation, Atlantic expiry, replay, second payment review, changed provider review, student eligibility, historical link, RPC permissions; all fixtures rolled back' as result;

