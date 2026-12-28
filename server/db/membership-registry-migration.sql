-- Development-only migration. Apply to an isolated test database first.
-- Existing members and project foreign keys are not replaced or renumbered.
begin;
create table if not exists public.membership_registry (
  registry_id bigint generated always as identity primary key,
  legacy_member_number text unique,
  portal_member_id text unique references public.members(member_id) on delete restrict,
  first_name text not null,
  last_name text not null,
  email text,
  email_lc text generated always as (lower(btrim(email))) stored,
  phone text,
  mailing_address text,
  joined_on date,
  notes text,
  source_reference text,
  created_at timestamptz not null default now()
);
create index if not exists membership_registry_email_idx on public.membership_registry(email_lc);

create table if not exists public.membership_payments (
  payment_id bigint generated always as identity primary key,
  payment_method text not null check (payment_method in ('zeffy','etransfer','cash','cheque','other')),
  external_reference text not null check (btrim(external_reference) <> ''),
  paid_at timestamptz,
  currency text,
  amount_cents bigint check (amount_cents >= 0),
  quantity integer check (quantity > 0),
  category text not null check (category in ('regular','student')),
  payer_email text,
  payer_first_name text,
  payer_last_name text,
  customer_id text,
  state text not null default 'review' check (state in ('pending_account','review','applied')),
  review_reason text,
  recorded_by text references public.members(member_id) on delete restrict,
  recorded_at timestamptz not null default now(),
  unique (payment_method, external_reference)
);
create index if not exists membership_payments_payer_idx on public.membership_payments(payer_email,state);

create table if not exists public.membership_terms (
  registry_id bigint not null references public.membership_registry(registry_id) on delete restrict,
  membership_year integer not null check (membership_year between 1900 and 9999),
  category text not null check (category in ('regular','student')),
  expiry_date date not null,
  payment_id bigint references public.membership_payments(payment_id) on delete restrict,
  source_reference text not null,
  reviewed_by text references public.members(member_id) on delete restrict,
  reviewed_at timestamptz not null default now(),
  primary key (registry_id, membership_year),
  check (expiry_date = make_date(membership_year,12,31))
);
create index if not exists membership_terms_payment_idx on public.membership_terms(payment_id);

-- Serialize account classification to avoid two concurrent new records or a
-- guess based on a shared email. A historical match is reviewed by staff.
create or replace function public.find_membership_registry_member(p_member text)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare m public.members%rowtype; rid bigint;
begin
  perform pg_advisory_xact_lock(642601);
  select * into m from public.members where member_id=p_member for update;
  if not found or m.account_status <> 'active' or coalesce(m.wix_member_id,'')='' or
     btrim(m.first_name)='' or btrim(m.last_name)='' then
    return jsonb_build_object('state','review');
  end if;
  select registry_id into rid from public.membership_registry where portal_member_id=p_member;
  if found then return jsonb_build_object('state','linked','registryId',rid); end if;
  if exists (select 1 from public.membership_registry where
     email_lc=m.email_lc or (lower(btrim(first_name))=lower(btrim(m.first_name))
       and lower(btrim(last_name))=lower(btrim(m.last_name)))) then
    return jsonb_build_object('state','review','reason','possible_existing_member');
  end if;
  insert into public.membership_registry(portal_member_id,first_name,last_name,email,phone,source_reference)
    values(m.member_id,m.first_name,m.last_name,m.email,m.phone,'portal')
    returning registry_id into rid;
  return jsonb_build_object('state','linked','registryId',rid);
end $$;

-- The verified provider payment is stored even if no member exists. A retry
-- must never overwrite an applied or manually reviewed transaction.
create or replace function public.capture_membership_payment(
  p_reference text,p_email text,p_plan text,p_customer text,p_first text,p_last text,
  p_paid_on timestamptz,p_amount bigint,p_currency text,p_quantity integer,p_candidate boolean,p_reason text)
returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare p public.membership_payments%rowtype;
begin
  insert into public.membership_payments(payment_method,external_reference,paid_at,currency,amount_cents,
    quantity,category,payer_email,payer_first_name,payer_last_name,customer_id,state,review_reason)
  values('zeffy',p_reference,p_paid_on,p_currency,p_amount,p_quantity,p_plan,p_email,p_first,p_last,p_customer,
    case when p_candidate then 'pending_account' else 'review' end,p_reason)
  on conflict(payment_method,external_reference) do nothing;
  select * into p from public.membership_payments where payment_method='zeffy' and external_reference=p_reference for update;
  if p.state='pending_account' and (not p_candidate or p.payer_email is distinct from p_email
     or p.category is distinct from p_plan or p.paid_at is distinct from p_paid_on
     or p.amount_cents is distinct from p_amount or p.currency is distinct from p_currency
     or p.quantity is distinct from p_quantity or p.payer_first_name is distinct from p_first
     or p.payer_last_name is distinct from p_last or p.customer_id is distinct from p_customer) then
    update public.membership_payments set state='review',review_reason='provider_changed' where payment_id=p.payment_id;
    return jsonb_build_object('state','review','reason','provider_changed');
  end if;
  return jsonb_build_object('state',p.state,'reason',p.review_reason);
end $$;

create or replace function public.review_membership_payment(p_reference text,p_reason text)
returns void language sql set search_path=public,pg_temp as $$
  update public.membership_payments set state='review',review_reason=p_reason
  where payment_method='zeffy' and external_reference=p_reference and state='pending_account';
$$;

-- Allocation, membership-term insertion, and active member update are one
-- transaction. A replay cannot reactivate a cancelled or expired membership.
create or replace function public.apply_membership_payment(p_reference text,p_member text,p_year integer,p_student_ok boolean)
returns jsonb language plpgsql set search_path=public,pg_temp as $$
declare p public.membership_payments%rowtype; m public.members%rowtype; rid bigint; reason text; target timestamptz;
begin
  -- Take the same global classification lock before any row locks.
  perform pg_advisory_xact_lock(642601);
  select * into p from public.membership_payments where payment_method='zeffy' and external_reference=p_reference for update;
  if not found then return jsonb_build_object('state','review','reason','missing_payment'); end if;
  if p.state<>'pending_account' then return jsonb_build_object('state',p.state,'reason',p.review_reason); end if;
  select * into m from public.members where member_id=p_member for update;
  if not found or m.account_status<>'active' or coalesce(m.wix_member_id,'')='' then
    reason:='account_requires_review';
  elsif p.payer_email is distinct from m.email_lc or p.payer_first_name is distinct from lower(btrim(m.first_name))
        or p.payer_last_name is distinct from lower(btrim(m.last_name)) then
    reason:='identity_mismatch';
  elsif p.category='student' and (not p_student_ok or not exists
      (select 1 from public.student_verifications where member_id=p_member and status='verified')) then
    return jsonb_build_object('state','pending_account','reason','student_verification_required');
  elsif p.quantity is distinct from 1 or p.currency is distinct from 'cad' or p.paid_at is null or
        p.amount_cents is distinct from (case when p.category='student' then 1500 else 3500 end)::bigint then
    reason:='payment_details_require_review';
  elsif p_year not between 1900 and 9999 then reason:='invalid_year';
  else
    -- The server derives the year from payment time; validate here too.
    if p_year <> (extract(year from p.paid_at at time zone 'America/Halifax')::integer +
      case when (extract(year from p.paid_at at time zone 'America/Halifax')=2026
        and extract(month from p.paid_at at time zone 'America/Halifax')>=11)
        or extract(month from p.paid_at at time zone 'America/Halifax')=12
        or (m.member_since is null and extract(month from p.paid_at at time zone 'America/Halifax')>=7)
      then 1 else 0 end) then reason:='invalid_year';
    else
      target := (make_date(p_year,12,31)::timestamp + interval '23 hours 59 minutes 59 seconds') at time zone 'UTC';
      if target <= now() then reason:='historical_expiry';
      elsif exists(select 1 from public.portal_settings where key='zeffy_payment:'||p_reference)
        or m.subscription_id=p_reference then reason:='legacy_payment_already_processed';
      elsif m.membership_status='active' and m.membership_expiry>=target then reason:='already_paid_year';
      else
        select registry_id into rid from public.membership_registry where portal_member_id=p_member;
        if not found then
          perform public.find_membership_registry_member(p_member);
          select registry_id into rid from public.membership_registry where portal_member_id=p_member;
        end if;
        if rid is null then reason:='possible_existing_member';
        elsif exists(select 1 from public.membership_terms where registry_id=rid and membership_year=p_year) then
          reason:='already_paid_year';
        end if;
      end if;
    end if;
  end if;
  if reason is not null then
    update public.membership_payments set state='review',review_reason=reason where payment_id=p.payment_id;
    return jsonb_build_object('state','review','reason',reason);
  end if;
  insert into public.membership_terms(registry_id,membership_year,category,expiry_date,payment_id,source_reference)
    values(rid,p_year,p.category,make_date(p_year,12,31),p.payment_id,'verified Zeffy payment');
  update public.members set membership_status='active',membership_expiry=greatest(membership_expiry,target),
    member_since=coalesce(member_since,p.paid_at),payment_customer_id=coalesce(nullif(p.customer_id,''),payment_customer_id),
    subscription_id=p_reference where member_id=p_member;
  update public.membership_payments set state='applied',review_reason=null where payment_id=p.payment_id;
  return jsonb_build_object('state','applied','membershipYear',p_year);
end $$;

-- Read-only staff candidate list: a shared email or same full name is an
-- indication to review, not an automatic account merge. No password fields.
create or replace function public.membership_registry_candidates(p_offset integer)
returns table(member_id text, member_name text, member_email text, registry_id bigint,
  legacy_member_number text, registry_name text, registry_email text)
language sql set search_path=public,pg_temp as $$
  select m.member_id,concat_ws(' ',m.first_name,m.last_name),m.email,r.registry_id,
    r.legacy_member_number,concat_ws(' ',r.first_name,r.last_name),r.email
  from public.members m join public.membership_registry r on
    (r.email_lc=m.email_lc or (lower(btrim(r.first_name))=lower(btrim(m.first_name))
      and lower(btrim(r.last_name))=lower(btrim(m.last_name))))
  where m.account_status='active' and coalesce(m.wix_member_id,'')<>''
    and btrim(m.first_name)<>'' and btrim(m.last_name)<>''
    and not exists(select 1 from public.membership_registry linked where linked.portal_member_id=m.member_id)
  order by m.member_id,r.registry_id offset greatest(p_offset,0) limit 100;
$$;

alter table public.membership_registry enable row level security;
alter table public.membership_payments enable row level security;
alter table public.membership_terms enable row level security;
revoke all on public.membership_registry,public.membership_payments,public.membership_terms from public,anon,authenticated;
grant select,insert,update on public.membership_registry,public.membership_payments,public.membership_terms to service_role;
grant usage,select on sequence public.membership_registry_registry_id_seq,public.membership_payments_payment_id_seq to service_role;
revoke all on function public.find_membership_registry_member(text),
  public.capture_membership_payment(text,text,text,text,text,text,timestamptz,bigint,text,integer,boolean,text),
  public.review_membership_payment(text,text),
  public.apply_membership_payment(text,text,integer,boolean),
  public.membership_registry_candidates(integer) from public,anon,authenticated;
grant execute on function public.find_membership_registry_member(text),
  public.capture_membership_payment(text,text,text,text,text,text,timestamptz,bigint,text,integer,boolean,text),
  public.review_membership_payment(text,text),
  public.apply_membership_payment(text,text,integer,boolean),
  public.membership_registry_candidates(integer) to service_role;
commit;
