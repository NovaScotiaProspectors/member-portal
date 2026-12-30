-- Apply after membership-registry-migration.sql. Development first.
begin;
alter table public.membership_payments add column if not exists reviewed_by text references public.members(member_id);
alter table public.membership_payments add column if not exists reviewed_at timestamptz;
alter table public.membership_payments add column if not exists review_note text;
alter table public.membership_payments drop constraint if exists membership_payments_state_check;
alter table public.membership_payments add constraint membership_payments_state_check check (state in ('pending_account','review','applied','closed'));
alter table public.membership_registry add column if not exists linked_by text references public.members(member_id);
alter table public.membership_registry add column if not exists linked_at timestamptz;

create or replace function public.admin_registry_create(p_first text,p_last text,p_email text,p_number text,p_phone text,p_actor text)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare rid bigint;
begin
  perform pg_advisory_xact_lock(642601);
  if not exists(select 1 from public.members where member_id=p_actor and account_status='active') then raise exception 'Invalid staff account'; end if;
  if coalesce(btrim(p_first),'')='' or coalesce(btrim(p_last),'')='' then raise exception 'Name required'; end if;
  if exists(select 1 from public.membership_registry where
    (coalesce(btrim(p_email),'')<>'' and email_lc=lower(btrim(p_email))) or
    (lower(btrim(first_name))=lower(btrim(p_first)) and lower(btrim(last_name))=lower(btrim(p_last))) or
    (coalesce(btrim(p_number),'')<>'' and legacy_member_number=btrim(p_number))) then
    return jsonb_build_object('state','review','reason','possible_duplicate_registry');
  end if;
  insert into public.membership_registry(first_name,last_name,email,legacy_member_number,phone,source_reference)
    values(btrim(p_first),btrim(p_last),nullif(lower(btrim(p_email)),''),nullif(btrim(p_number),''),nullif(btrim(p_phone),''),'staff:'||p_actor)
    returning registry_id into rid;
  return jsonb_build_object('state','created','registryId',rid);
end $$;

-- Explicit staff confirmation; no guessed match or reactivation of disabled accounts.
create or replace function public.admin_registry_link(p_registry bigint,p_member text,p_actor text)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare g public.membership_registry%rowtype; m public.members%rowtype; t public.membership_terms%rowtype; expiry timestamptz;
begin
  perform pg_advisory_xact_lock(642601);
  if not exists(select 1 from public.members where member_id=p_actor and account_status='active') then raise exception 'Invalid staff account'; end if;
  select * into g from public.membership_registry where registry_id=p_registry for update;
  if not found or g.portal_member_id is not null then raise exception 'Registry record missing or already linked'; end if;
  select * into m from public.members where member_id=p_member for update;
  if not found or m.account_status<>'active' or coalesce(m.wix_member_id,'')='' or btrim(m.first_name)='' or btrim(m.last_name)='' then raise exception 'Portal account not eligible'; end if;
  if exists(select 1 from public.membership_registry where portal_member_id=p_member) then raise exception 'Portal account already linked'; end if;
  if not (coalesce(g.email_lc,'')=m.email_lc or (lower(btrim(g.first_name))=lower(btrim(m.first_name)) and lower(btrim(g.last_name))=lower(btrim(m.last_name)))) then raise exception 'No matching name or email'; end if;
  select * into t from public.membership_terms where registry_id=p_registry and expiry_date>= (now() at time zone 'America/Halifax')::date order by membership_year desc limit 1;
  if found then
    if t.category='student' and not exists(select 1 from public.student_verifications where member_id=p_member and status='verified') then raise exception 'Student verification required'; end if;
    expiry := ((t.expiry_date+1)::timestamp at time zone 'America/Halifax')-interval '1 millisecond';
    update public.members set membership_status='active',membership_expiry=greatest(membership_expiry,expiry),member_since=coalesce(member_since,now()) where member_id=p_member;
  end if;
  update public.membership_registry set portal_member_id=p_member,linked_by=p_actor,linked_at=now() where registry_id=p_registry;
  return jsonb_build_object('state','linked','emails',jsonb_build_array(m.email_lc));
end $$;

-- Record actual money received, not a charge. A receipt number is idempotent per method.
create or replace function public.admin_membership_record(p_method text,p_reference text,p_paid date,p_amount bigint,p_quantity integer,p_category text,p_payer text,p_email text,p_actor text)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare pid bigint; existing public.membership_payments%rowtype;
begin
  if not exists(select 1 from public.members where member_id=p_actor and account_status='active') then raise exception 'Invalid staff account'; end if;
  if p_method is null or p_method not in ('etransfer','cash','cheque','zeffy') or coalesce(btrim(p_reference),'')='' or p_paid is null or p_paid>(now() at time zone 'America/Halifax')::date
    or (p_method='zeffy' and (p_reference !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' or coalesce(btrim(p_email),'')=''))
    or p_quantity is null or p_quantity not between 1 and 20 or p_category is null or p_category not in ('regular','student')
    or p_amount is distinct from p_quantity::bigint*(case when p_category='regular' then 3500 else 1500 end) then raise exception 'Invalid payment details'; end if;
  if p_method='zeffy' then p_reference:=lower(p_reference); end if;
  insert into public.membership_payments(payment_method,external_reference,paid_at,currency,amount_cents,quantity,category,payer_first_name,payer_email,state,review_reason,recorded_by)
    values(p_method,btrim(p_reference),p_paid::timestamp at time zone 'America/Halifax','cad',p_amount,p_quantity,p_category,nullif(btrim(p_payer),''),nullif(lower(btrim(p_email)),''),'review',case when p_method='zeffy' then 'staff_verified_zeffy' else 'manual_payment' end,p_actor)
    on conflict(payment_method,external_reference) do nothing returning payment_id into pid;
  if pid is null then
    select * into existing from public.membership_payments where payment_method=p_method and external_reference=btrim(p_reference);
    return jsonb_build_object('state','duplicate','paymentId',existing.payment_id);
  end if;
  return jsonb_build_object('state','recorded','paymentId',pid);
end $$;

-- Allocate all recipients in one transaction. Idempotent via receipt row and annual unique key.
-- Staff must independently verify receipt, full amount, beneficiary and refund/dispute status.
create or replace function public.admin_membership_allocate(p_payment bigint,p_recipients bigint[],p_year integer,p_note text,p_actor text)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare p public.membership_payments%rowtype; g public.membership_registry%rowtype; m public.members%rowtype;
  rid bigint; expiry timestamptz; paid_year integer; paid_month integer; emails jsonb:='[]'::jsonb;
begin
  perform pg_advisory_xact_lock(642601);
  if not exists(select 1 from public.members where member_id=p_actor and account_status='active') then raise exception 'Invalid staff account'; end if;
  if coalesce(length(btrim(p_note)),0)<5 then raise exception 'Verification note required'; end if;
  select * into p from public.membership_payments where payment_id=p_payment for update;
  if not found then raise exception 'Payment not found'; end if;
  if p.state='applied' then return jsonb_build_object('state','applied','emails',emails); end if;
  if p.state not in ('review','pending_account') then raise exception 'Payment closed'; end if;
  if p.currency is distinct from 'cad' or p.quantity is null or p.quantity not between 1 and 20 or p.paid_at is null or p.paid_at>now()
    or p.amount_cents is distinct from p.quantity::bigint*(case when p.category='regular' then 3500 else 1500 end)
    or coalesce(cardinality(p_recipients),0)<>p.quantity or (select count(distinct x) from unnest(p_recipients) x)<>p.quantity then
    raise exception 'Receipt amount, quantity or recipients require review';
  end if;
  paid_year:=extract(year from p.paid_at at time zone 'America/Halifax');
  paid_month:=extract(month from p.paid_at at time zone 'America/Halifax');
  if p_year is null or p_year not between paid_year and paid_year+1 or
    ((paid_month=12 or (paid_year=2026 and paid_month=11)) and p_year<>paid_year+1)
    or (paid_month<7 and p_year<>paid_year) then raise exception 'Invalid membership year for payment date'; end if;
  expiry:= (make_date(p_year+1,1,1)::timestamp at time zone 'America/Halifax')-interval '1 millisecond';
  if expiry<=now() then raise exception 'Expired membership term requires historical import'; end if;
  if p.payment_method='zeffy' and (exists(select 1 from public.portal_settings where key='zeffy_payment:'||p.external_reference)
     or exists(select 1 from public.members where subscription_id=p.external_reference)) then raise exception 'Already processed by legacy portal'; end if;
  foreach rid in array p_recipients loop
    select * into g from public.membership_registry where registry_id=rid for update;
    if not found then raise exception 'Registry member not found'; end if;
    if exists(select 1 from public.membership_terms where registry_id=rid and membership_year=p_year) then raise exception 'Recipient already paid for year'; end if;
    if g.portal_member_id is not null then
      select * into m from public.members where member_id=g.portal_member_id for update;
      if not found or m.account_status<>'active' then raise exception 'Recipient account disabled'; end if;
      if m.membership_status='active' and m.membership_expiry >= (make_date(p_year,12,31)::timestamp at time zone 'UTC') then raise exception 'Recipient portal account already paid for year'; end if;
      if p.category='student' and not exists(select 1 from public.student_verifications where member_id=m.member_id and status='verified') then raise exception 'Student verification required'; end if;
    end if;
    insert into public.membership_terms(registry_id,membership_year,category,expiry_date,payment_id,source_reference,reviewed_by)
      values(rid,p_year,p.category,make_date(p_year,12,31),p.payment_id,'staff verified payment',p_actor);
    if g.portal_member_id is not null then
      update public.members set membership_status='active',membership_expiry=greatest(membership_expiry,expiry),member_since=coalesce(member_since,p.paid_at) where member_id=g.portal_member_id;
      emails:=emails||jsonb_build_array(m.email_lc);
    end if;
  end loop;
  update public.membership_payments set state='applied',review_reason=null,review_note=btrim(p_note),reviewed_by=p_actor,reviewed_at=now() where payment_id=p_payment;
  return jsonb_build_object('state','applied','emails',emails);
end $$;

create or replace function public.admin_membership_close(p_payment bigint,p_note text,p_actor text)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
begin
  if not exists(select 1 from public.members where member_id=p_actor and account_status='active') then raise exception 'Invalid staff account'; end if;
  if coalesce(length(btrim(p_note)),0)<5 then raise exception 'Review note required'; end if;
  update public.membership_payments set state='closed',review_note=btrim(p_note),reviewed_by=p_actor,reviewed_at=now()
    where payment_id=p_payment and state in ('review','pending_account');
  if not found then raise exception 'Payment not open'; end if;
  return jsonb_build_object('state','closed');
end $$;

revoke all on function public.admin_registry_create(text,text,text,text,text,text),
  public.admin_registry_link(bigint,text,text),public.admin_membership_record(text,text,date,bigint,integer,text,text,text,text),
  public.admin_membership_allocate(bigint,bigint[],integer,text,text),public.admin_membership_close(bigint,text,text) from public,anon,authenticated;
grant execute on function public.admin_registry_create(text,text,text,text,text,text),
  public.admin_registry_link(bigint,text,text),public.admin_membership_record(text,text,date,bigint,integer,text,text,text,text),
  public.admin_membership_allocate(bigint,bigint[],integer,text,text),public.admin_membership_close(bigint,text,text) to service_role;
commit;
