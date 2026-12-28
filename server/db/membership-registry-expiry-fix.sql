-- Apply only after membership-registry-migration.sql. Preserves existing function privileges.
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
      target := (make_date(p_year+1,1,1)::timestamp at time zone 'America/Halifax') - interval '1 millisecond';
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

