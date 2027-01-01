-- Development first; registry terms and receipts never move or get deleted.
begin;
create table if not exists public.membership_registry_changes (
  change_id bigint generated always as identity primary key,
  registry_id bigint not null references public.membership_registry(registry_id),
  actor_member_id text not null references public.members(member_id),
  action text not null check(action in ('contact_email','account_transfer')),
  previous_value text,
  new_value text,
  note text not null,
  changed_at timestamptz not null default now()
);
alter table public.membership_registry_changes enable row level security;
revoke all on public.membership_registry_changes from public,anon,authenticated;
grant select,insert on public.membership_registry_changes to service_role;
grant usage,select on sequence public.membership_registry_changes_change_id_seq to service_role;

create or replace function public.admin_registry_contact(p_registry bigint,p_previous text,p_email text,p_note text,p_actor text)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare g public.membership_registry%rowtype; next_email text;
begin
  perform pg_advisory_xact_lock(642601);
  if not exists(select 1 from public.members where member_id=p_actor and account_status='active') then raise exception 'Invalid staff account'; end if;
  if coalesce(length(btrim(p_note)),0)<5 then raise exception 'Verification note required'; end if;
  next_email:=nullif(lower(btrim(p_email)),'');
  if next_email is not null and (length(next_email)>200 or next_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$') then raise exception 'Invalid contact email'; end if;
  select * into g from public.membership_registry where registry_id=p_registry for update;
  if not found then raise exception 'Registry member not found'; end if;
  if coalesce(g.email,'') is distinct from coalesce(p_previous,'') then raise exception 'Registry changed; refresh and retry'; end if;
  if next_email is not distinct from g.email then return jsonb_build_object('state','unchanged'); end if;
  if exists(select 1 from public.membership_registry where registry_id<>p_registry and email_lc=next_email) then raise exception 'Contact email belongs to another registry record'; end if;
  update public.membership_registry set email=next_email where registry_id=p_registry;
  insert into public.membership_registry_changes(registry_id,actor_member_id,action,previous_value,new_value,note)
    values(p_registry,p_actor,'contact_email',g.email,next_email,btrim(p_note));
  return jsonb_build_object('state','updated');
end $$;

create or replace function public.admin_registry_transfer(p_registry bigint,p_from text,p_to text,p_note text,p_actor text)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare g public.membership_registry%rowtype; old_m public.members%rowtype; new_m public.members%rowtype;
  t public.membership_terms%rowtype; expiry timestamptz;
begin
  perform pg_advisory_xact_lock(642601);
  if not exists(select 1 from public.members where member_id=p_actor and account_status='active') then raise exception 'Invalid staff account'; end if;
  if coalesce(length(btrim(p_note)),0)<5 then raise exception 'Verification note required'; end if;
  if p_from is null or p_to is null or p_from=p_to or p_actor in (p_from,p_to) then raise exception 'Invalid account transfer'; end if;
  select * into g from public.membership_registry where registry_id=p_registry for update;
  if not found or g.portal_member_id is distinct from p_from then raise exception 'Registry changed; refresh and retry'; end if;
  select * into old_m from public.members where member_id=p_from for update;
  select * into new_m from public.members where member_id=p_to for update;
  if not found or old_m.member_id is null or old_m.account_status<>'active' or new_m.account_status<>'active'
    or coalesce(old_m.wix_member_id,'')='' or coalesce(new_m.wix_member_id,'')=''
    or btrim(new_m.first_name)='' or btrim(new_m.last_name)='' then raise exception 'Portal account not eligible'; end if;
  if exists(select 1 from public.membership_registry where portal_member_id=p_to) then raise exception 'Portal account already linked'; end if;
  if lower(btrim(g.first_name))<>lower(btrim(new_m.first_name)) or lower(btrim(g.last_name))<>lower(btrim(new_m.last_name))
    or lower(btrim(old_m.first_name))<>lower(btrim(new_m.first_name)) or lower(btrim(old_m.last_name))<>lower(btrim(new_m.last_name))
    then raise exception 'Account names must match for transfer'; end if;
  if exists(select 1 from public.projects where member_id=p_from) or exists(select 1 from public.claim_alerts where member_id=p_from)
    or exists(select 1 from public.alert_areas where member_id=p_from) or exists(select 1 from public.watchlist_items where member_id=p_from)
    or exists(select 1 from public.favorites where member_id=p_from) or exists(select 1 from public.event_registrations where member_id=p_from)
    then raise exception 'Source account has saved activity; transfer requires separate review'; end if;
  if new_m.membership_status='active' and (new_m.membership_expiry is null or new_m.membership_expiry>=now())
    then raise exception 'Destination has independent membership'; end if;
  select * into t from public.membership_terms where registry_id=p_registry order by expiry_date desc limit 1;
  if found then expiry:=((t.expiry_date+1)::timestamp at time zone 'America/Halifax')-interval '1 millisecond'; end if;
  if old_m.membership_status='active' and (old_m.membership_expiry is null or (old_m.membership_expiry>=now() and (expiry is null or old_m.membership_expiry>expiry)))
    then raise exception 'Source has independent membership'; end if;
  if expiry>=now() and t.category='student' and not exists(select 1 from public.student_verifications where member_id=p_to and status='verified')
    then raise exception 'Student verification required'; end if;
  update public.members set membership_status='pending_payment',membership_expiry=null,network_status='out' where member_id=p_from;
  if expiry>=now() then
    update public.members set membership_status='active',membership_expiry=expiry,member_since=coalesce(member_since,old_m.member_since,now()) where member_id=p_to;
  end if;
  update public.membership_registry set portal_member_id=p_to,linked_by=p_actor,linked_at=now() where registry_id=p_registry;
  insert into public.membership_registry_changes(registry_id,actor_member_id,action,previous_value,new_value,note)
    values(p_registry,p_actor,'account_transfer',p_from,p_to,btrim(p_note));
  return jsonb_build_object('state','transferred','emails',jsonb_build_array(old_m.email_lc,new_m.email_lc));
end $$;
revoke all on function public.admin_registry_contact(bigint,text,text,text,text), public.admin_registry_transfer(bigint,text,text,text,text) from public,anon,authenticated;
grant execute on function public.admin_registry_contact(bigint,text,text,text,text), public.admin_registry_transfer(bigint,text,text,text,text) to service_role;
commit;
