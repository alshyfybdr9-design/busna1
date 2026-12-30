-- Security round 5 (docs/security.md §7, Round 5): P6-1 .. P6-4.
--
-- P6-1 (Medium) the platform admin must not become a company member, owner invites are visible to the
--      company, and every platform_* function needs a second factor (Supabase TOTP MFA: aal2).
-- P6-2 owner invites belong to the platform: a company owner cannot revoke them nor list them.
-- P6-3 a company with no subscription row is treated like "expired" for GROWTH only.
-- P6-4 parents and crew read only the company columns they need (column grants).

-- =================================================================== P6-1 ===
-- Second factor. Supabase Auth puts `aal` in every access token it issues ('aal1' after SMS OTP,
-- 'aal2' after a TOTP challenge). Platform functions need 'aal2'; anything else, a missing claim
-- included, is refused. The owner turns on TOTP MFA in Supabase Auth (README); the panel enrolls and
-- challenges.
create or replace function app.platform_mfa_ok()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select coalesce(auth.jwt() ->> 'aal', '') = 'aal2'
$$;

create or replace function app.is_platform_admin_verified()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select app.is_platform_admin() and app.platform_mfa_ok()
$$;
revoke all on function app.platform_mfa_ok(), app.is_platform_admin_verified() from public, anon;
grant execute on function app.platform_mfa_ok(), app.is_platform_admin_verified() to authenticated;

-- not a platform admin: not_found (as before); a platform admin without the second factor: mfa_required
create or replace function app.require_platform_admin()
returns uuid
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
begin
  if not app.is_platform_admin() then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not app.platform_mfa_ok() then
    raise exception 'mfa_required' using errcode = 'P0001';
  end if;
  return v_uid;
end;
$$;

-- direct table reads of platform data need the second factor too
drop policy plans_read on public.plans;
create policy plans_read on public.plans for select to authenticated
  using (is_active or app.is_platform_admin_verified());
drop policy companies_read on public.companies;
create policy companies_read on public.companies for select to authenticated
  using (app.is_platform_admin_verified() or app.is_company_member(id) or app.is_company_guardian(id));
drop policy subscriptions_read on public.company_subscriptions;
create policy subscriptions_read on public.company_subscriptions for select to authenticated
  using (app.is_platform_admin_verified() or app.is_company_owner(company_id));
drop policy platform_invoices_read on public.platform_invoices;
create policy platform_invoices_read on public.platform_invoices for select to authenticated
  using (app.is_platform_admin_verified() or app.is_company_owner(company_id));
drop policy audit_log_read on public.audit_log;
create policy audit_log_read on public.audit_log for select to authenticated
  using ((company_id is not null and app.is_company_owner(company_id))
         or (company_id is null and app.is_platform_admin_verified()));

-- (1) a platform admin never accepts a company invite (staff or owner): R-62
create or replace function public.accept_staff_invite(p_invite uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_phone text := app.my_phone();
  i public.staff_invites%rowtype;
  v_id uuid;
begin
  select * into i from public.staff_invites x where x.id = p_invite for update;
  if not found or v_phone is null or i.phone <> v_phone or not app.staff_invite_is_open(i) or app.is_platform_admin() then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  insert into public.memberships(company_id, user_id, role, full_name, phone, is_active)
  values (i.company_id, v_uid, i.role, i.full_name, i.phone, true)
  on conflict (company_id, user_id, role) do update set is_active = true, full_name = excluded.full_name, phone = excluded.phone
  returning id into v_id;
  update public.staff_invites x set accepted_at = pg_catalog.now(), accepted_user = v_uid where x.id = i.id;
  perform app.audit(i.company_id, 'staff.joined', 'staff_invite', i.id, jsonb_build_object('role', i.role, 'how', 'accepted'));
  return jsonb_build_object('ok', true, 'company_id', i.company_id, 'role', i.role, 'member_id', v_id);
end;
$$;

-- (2) an owner invite is written to the company's own audit log, and the company's active owners are told
alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('near', 'boarded', 'dropped', 'not_boarded', 'no_receiver', 'resolved', 'trip_canceled',
                  'announcement', 'payment', 'invoice_issued', 'payment_confirmed', 'payment_failed', 'message',
                  'owner_invited'));

create or replace function app.invite_owner(p_company uuid, p_phone text, p_name text)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_phone text := app.normalize_sa_phone(p_phone);
  v_name text := app.clean_text(p_name, 80);
  v_id uuid;
begin
  if v_phone is null or v_name is null or char_length(v_name) < 2 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  -- never the phone of a platform admin (R-62; accept_staff_invite refuses as well)
  if exists (select 1 from public.platform_admins pa join auth.users u on u.id = pa.user_id
              where app.normalize_sa_phone(u.phone) = v_phone) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  update public.staff_invites i set revoked_at = pg_catalog.now()
   where i.company_id = p_company and i.role = 'owner' and i.phone = v_phone
     and i.accepted_at is null and i.revoked_at is null;
  insert into public.staff_invites(company_id, phone, role, full_name, created_by)
  values (p_company, v_phone, 'owner', v_name, auth.uid())
  returning id into v_id;
  perform app.audit(p_company, 'owner.invited_by_platform', 'staff_invite', v_id,
                    jsonb_build_object('invite_id', v_id, 'full_name', v_name, 'phone', v_phone));
  insert into public.notifications(company_id, user_id, kind, data)
  select m.company_id, m.user_id, 'owner_invited', jsonb_build_object('invite_id', v_id)
    from public.memberships m
   where m.company_id = p_company and m.role = 'owner' and m.is_active;
  return v_id;
end;
$$;

-- =================================================================== P6-2 ===
create or replace function public.revoke_staff_invite(p_invite uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  select i.company_id into v_company from public.staff_invites i where i.id = p_invite and i.role <> 'owner';
  perform app.require_owner(v_company);
  update public.staff_invites i set revoked_at = coalesce(i.revoked_at, pg_catalog.now()) where i.id = p_invite;
  perform app.audit(v_company, 'staff.invite_revoke', 'staff_invite', p_invite);
end;
$$;

-- owner_setup without the platform's owner invites: same function as 20261231000100, one filter added
do $$
declare
  v_src text := pg_catalog.pg_get_functiondef('public.owner_setup(uuid)'::regprocedure);
  v_new text;
begin
  v_new := pg_catalog.replace(v_src,
    'where i.company_id = p_company and i.accepted_at is null and i.revoked_at is null',
    'where i.company_id = p_company and i.role <> ''owner'' and i.accepted_at is null and i.revoked_at is null');
  if v_new = v_src then
    raise exception 'owner_setup: invite filter not found';
  end if;
  execute v_new;
end;
$$;

-- =================================================================== P6-3 ===
-- no subscription row = like expired, for growth only (new students, buses, trips, invoices).
-- Running trips, tracking, boarding, alerts and the parents' screens never call this.
create or replace function app.require_can_grow(p_company uuid)
returns void
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if app.subscription_state(p_company) in ('none', 'expired', 'suspended', 'canceled') then
    raise exception 'subscription_inactive' using errcode = 'P0001';
  end if;
end;
$$;

-- Every company has a subscription row, so "none" does not happen in practice: a company inserted
-- outside platform_create_company (by hand, a future path) gets a default 14-day trial on the cheapest
-- active plan with every feature on (limits apply, and it expires). An explicit subscription insert
-- (platform_create_company, seeds) replaces that default row.
alter table public.company_subscriptions add column is_default boolean not null default false;

create or replace function app.company_default_subscription()
returns trigger
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_plan uuid;
begin
  select p.id into v_plan from public.plans p
   where p.is_active and coalesce((p.features ->> 'payments')::boolean, true) and coalesce((p.features ->> 'messages')::boolean, true)
   order by p.price_month_halalas, p.id limit 1;
  if v_plan is not null then
    insert into public.company_subscriptions(company_id, plan_id, starts_on, trial_ends_on, is_default)
    values (new.id, v_plan, app.today_riyadh(), app.today_riyadh() + 14, true)
    on conflict (company_id) do nothing;
  end if;
  return null;
end;
$$;
create trigger companies_default_subscription after insert on public.companies
  for each row execute function app.company_default_subscription();

create or replace function app.subscription_replaces_default()
returns trigger
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  if not new.is_default then
    delete from public.company_subscriptions s where s.company_id = new.company_id and s.is_default;
  end if;
  return new;
end;
$$;
create trigger company_subscriptions_replace_default before insert on public.company_subscriptions
  for each row execute function app.subscription_replaces_default();

-- any change by the platform makes the row a real one
create or replace function app.subscription_not_default()
returns trigger
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  new.is_default := false;
  return new;
end;
$$;
create trigger company_subscriptions_not_default before update on public.company_subscriptions
  for each row execute function app.subscription_not_default();
revoke all on function app.company_default_subscription(), app.subscription_replaces_default(), app.subscription_not_default()
  from public, anon, authenticated;

-- =================================================================== P6-4 ===
-- Everyone who can see a company row (members, guardians, the verified platform admin) gets these
-- columns only. Managers read billing and settings through owner_setup / company_subscription
-- (SECURITY DEFINER), never from the table.
revoke select on public.companies from anon, authenticated;
grant select (id, name, phone, city, status, near_alert_minutes, absence_cutoff_minutes) on public.companies to authenticated;
