-- Apply to the isolated development database first. No existing identities or receipts are changed.
create table if not exists public.membership_identity_challenges (
  member_id text primary key references public.members(member_id) on delete cascade,
  registry_id bigint not null references public.membership_registry(registry_id) on delete cascade,
  email_lc text not null,
  code_hash text,
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts between 0 and 5),
  confirmed_at timestamptz
);
alter table public.membership_identity_challenges enable row level security;
revoke all on public.membership_identity_challenges from public, anon, authenticated;
grant select, insert, update, delete on public.membership_identity_challenges to service_role;

-- Only a unique, unlinked historical record with a current regular term qualifies.
-- No fuzzy matching, name-only linking, or shared-email linking.
create or replace function public.membership_identity_candidate(p_member text)
returns table (registry_id bigint, email_lc text, expiry_date date)
language sql stable security invoker set search_path=public,pg_temp as $$
  select g.registry_id,g.email_lc,t.expiry_date
  from public.members m
  join public.membership_registry g on g.email_lc=m.email_lc
  join lateral (select mt.category,mt.expiry_date from public.membership_terms mt
    where mt.registry_id=g.registry_id order by mt.membership_year desc limit 1) t on true
  where m.member_id=p_member and m.account_status='active'
    and m.membership_status='pending_payment' and coalesce(m.wix_member_id,'')<>''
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

create or replace function public.issue_membership_identity_code(p_member text,p_hash text)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare c record; prior public.membership_identity_challenges%rowtype;
begin
  perform pg_advisory_xact_lock(642601);
  if p_hash is null or p_hash !~ '^[0-9a-f]{64}$' then return jsonb_build_object('state','review'); end if;
  select * into c from public.membership_identity_candidate(p_member);
  if not found then return jsonb_build_object('state','review'); end if;
  select * into prior from public.membership_identity_challenges where member_id=p_member for update;
  -- Bound guesses and sends even when refreshes or parallel requests occur.
  if found and prior.expires_at>now() then return jsonb_build_object('state','waiting'); end if;
  insert into public.membership_identity_challenges(member_id,registry_id,email_lc,code_hash,expires_at)
    values(p_member,c.registry_id,c.email_lc,p_hash,now()+interval '15 minutes')
    on conflict(member_id) do update set registry_id=excluded.registry_id,email_lc=excluded.email_lc,
      code_hash=excluded.code_hash,issued_at=now(),expires_at=excluded.expires_at,attempts=0,confirmed_at=null;
  return jsonb_build_object('state','issued','email',c.email_lc);
end $$;

create or replace function public.confirm_membership_identity_code(p_member text,p_hash text)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare c record; challenge public.membership_identity_challenges%rowtype; expiry timestamptz;
begin
  perform pg_advisory_xact_lock(642601);
  select * into challenge from public.membership_identity_challenges where member_id=p_member for update;
  if not found or challenge.expires_at<=now() or challenge.confirmed_at is not null or challenge.attempts>=5 then
    return jsonb_build_object('state','invalid');
  end if;
  if p_hash is distinct from challenge.code_hash then
    update public.membership_identity_challenges set attempts=attempts+1 where member_id=p_member;
    return jsonb_build_object('state','invalid');
  end if;
  -- Revalidate under locks: no stale challenge may take over a changed account.
  perform 1 from public.members where member_id=p_member for update;
  perform 1 from public.membership_registry where registry_id=challenge.registry_id for update;
  select * into c from public.membership_identity_candidate(p_member);
  if not found or c.registry_id<>challenge.registry_id or c.email_lc<>challenge.email_lc then
    return jsonb_build_object('state','review');
  end if;
  expiry:=((c.expiry_date+1)::timestamp at time zone 'America/Halifax')-interval '1 millisecond';
  update public.members set membership_status='active',membership_expiry=greatest(membership_expiry,expiry),
    member_since=coalesce(member_since,now()) where member_id=p_member;
  update public.membership_registry set portal_member_id=p_member,linked_at=now(),linked_by=null
    where registry_id=c.registry_id;
  update public.membership_identity_challenges set code_hash=null,confirmed_at=now() where member_id=p_member;
  return jsonb_build_object('state','linked','email',c.email_lc);
end $$;

revoke all on function public.membership_identity_candidate(text),public.issue_membership_identity_code(text,text),public.confirm_membership_identity_code(text,text) from public,anon,authenticated;
grant execute on function public.membership_identity_candidate(text),public.issue_membership_identity_code(text,text),public.confirm_membership_identity_code(text,text) to service_role;
