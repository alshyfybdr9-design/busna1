-- Stage 6: the PLATFORM OWNER panel (docs/ux.md §3.6, §10; docs/security.md R-62, T14).
--
--   * plans: monthly / term price, student and bus limits, feature flags (payments, messages)
--   * companies: created by the platform with an OWNER INVITE (staff-invite flow, role 'owner', 7 days),
--     edited, suspended / reactivated with a reason
--   * one subscription per company: plan, billing period, trial end, paid until, grace days, canceled.
--     Its state is COMPUTED (app.subscription_state): trial / active / past_due / expired / suspended /
--     canceled. When it is expired / suspended / canceled the company cannot ADD students, buses, trips
--     or fee invoices (and plan limits apply). Nothing safety-related is ever blocked: running trips,
--     board/drop, end trip, alerts, tracking and the parents' screens keep working.
--   * platform invoices (amount from the plan, server-side) paid by the company owner with the
--     PLATFORM's Tap key (Vault 'tap_secret_platform'); same rules as parent payments: amount from our
--     row, signature + server re-fetch, live-mode check (app_settings 'platform_tap_live_mode').
--     Paid → paid_until moves to the end of the invoice period.
--   * privacy (R-62): the platform admin reads companies, plans, subscriptions, platform invoices and
--     COUNTS only. No child, guardian, medical, message, location or parent-payment data. Every platform
--     action is audited (company_id null = platform-level; the company is in entity_id).
--
-- Money rule (tests/security R-71): no client-callable function writes the status / paid_at / amount of
-- platform_invoices or company_subscriptions, or the status of platform_payments; only service_role does.

-- ================================================================= settings ===
create table if not exists public.app_settings (
  key        text primary key check (key ~ '^[a-z0-9_]{2,60}$'),
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.app_settings enable row level security;          -- no policies: definer functions only
revoke all on public.app_settings from public, anon, authenticated;

-- ==================================================================== plans ===
alter table public.plans drop column if exists code;
alter table public.plans drop column if exists price_per_student_halalas;
alter table public.plans
  add column price_month_halalas integer not null default 0 check (price_month_halalas between 0 and 100000000),
  add column price_term_halalas  integer check (price_term_halalas between 100 and 100000000),
  add column max_buses           integer check (max_buses > 0),
  add column features            jsonb not null default '{"payments": true, "messages": true}'::jsonb
                                 check (jsonb_typeof(features) = 'object'),
  add column updated_at          timestamptz not null default now();
alter table public.plans add constraint plans_name_uq unique (name);

-- ================================================================ companies ===
alter table public.companies
  add column suspended_at     timestamptz,
  add column suspended_reason text check (char_length(suspended_reason) <= 200),
  add column created_by       uuid references auth.users(id) on delete set null,
  add column updated_at       timestamptz not null default now();

-- ============================================================ subscriptions ===
-- One row per company (history is in the audit log). Status is computed, never stored.
delete from public.company_subscriptions a using public.company_subscriptions b
 where a.company_id = b.company_id and a.created_at < b.created_at;
alter table public.company_subscriptions
  add column billing_period  text not null default 'month' check (billing_period in ('month', 'term')),
  add column trial_ends_on   date,
  add column paid_until      date,
  add column grace_days      integer not null default 7 check (grace_days between 0 and 60),
  add column canceled_at     timestamptz,
  add column canceled_reason text check (char_length(canceled_reason) <= 200),
  add column updated_at      timestamptz not null default now();
update public.company_subscriptions s
   set trial_ends_on = case when s.status = 'trial' then coalesce(s.ends_on, s.starts_on + 14) end,
       paid_until    = case when s.status in ('active', 'past_due') then coalesce(s.ends_on, s.starts_on + 30) end,
       canceled_at   = case when s.status = 'canceled' then pg_catalog.now() end;
alter table public.company_subscriptions drop column status, drop column ends_on;
alter table public.company_subscriptions add constraint company_subscriptions_company_uq unique (company_id);

-- ======================================================== platform invoices ===
create sequence public.platform_invoice_no_seq start 1001;
revoke all on sequence public.platform_invoice_no_seq from public, anon, authenticated;
alter table public.platform_invoices drop constraint if exists platform_invoices_status_check;
alter table public.platform_invoices alter column status set default 'due';
update public.platform_invoices set status = 'due' where status <> 'paid';
alter table public.platform_invoices
  add constraint platform_invoices_status_check check (status in ('due', 'paid')),
  add column invoice_no      integer not null default nextval('public.platform_invoice_no_seq') unique,
  add column plan_id         uuid references public.plans(id),
  add column plan_name       text check (char_length(plan_name) <= 60),
  add column billing_period  text not null default 'month' check (billing_period in ('month', 'term')),
  add column due_on          date,
  add column canceled_at     timestamptz,
  add column canceled_reason text check (char_length(canceled_reason) <= 200),
  add column created_by      uuid references auth.users(id) on delete set null,
  add column updated_at      timestamptz not null default now(),
  add constraint platform_invoices_company_id_uq unique (company_id, id);
alter table public.platform_invoices add constraint platform_invoices_amount_min check (amount_halalas >= 100);
create index platform_invoices_company_idx on public.platform_invoices(company_id, created_at desc);
-- one open invoice per company at a time
create unique index platform_invoices_one_open_uq on public.platform_invoices(company_id)
  where status = 'due' and canceled_at is null;

-- ======================================================== platform payments ===
create table public.platform_payments (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies(id) on delete cascade,
  invoice_id      uuid not null,
  payer_user_id   uuid references auth.users(id) on delete set null,
  amount_halalas  integer not null check (amount_halalas >= 100),
  currency        text not null default 'SAR' check (currency = 'SAR'),
  status          text not null default 'pending'
                  check (status in ('pending', 'captured', 'failed', 'canceled', 'refund_due')),
  tap_charge_id   text unique check (tap_charge_id ~ '^chg_[A-Za-z0-9_]{4,96}$'),
  tap_status      text check (char_length(tap_status) <= 40),
  tap_reference   text check (char_length(tap_reference) <= 80),
  needs_refund    boolean not null default false,
  verified_at     timestamptz,
  opening_until   timestamptz,
  last_checked_at timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, invoice_id) references public.platform_invoices(company_id, id) on delete cascade
);
create unique index platform_payments_one_captured_uq on public.platform_payments(invoice_id) where status = 'captured';
create unique index platform_payments_one_pending_uq on public.platform_payments(invoice_id, amount_halalas) where status = 'pending';
create index platform_payments_recheck_idx on public.platform_payments(updated_at) where status = 'pending';
alter table public.platform_payments enable row level security;
create policy platform_payments_read on public.platform_payments for select to authenticated
  using (app.is_company_owner(company_id));
revoke all on public.platform_payments from public, anon, authenticated;
grant select on public.platform_payments to authenticated;

-- ======================================================= owner invites (7 d) ===
alter table public.staff_invites drop constraint if exists staff_invites_role_check;
alter table public.staff_invites add constraint staff_invites_role_check check (role in ('owner', 'staff', 'driver', 'attendant'));

-- ================================================================= helpers ===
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
  return v_uid;
end;
$$;

-- Platform-level audit row: company_id null (readable by platform admins only), the company in entity_id.
create or replace function app.platform_audit(p_action text, p_entity text, p_entity_id uuid, p_data jsonb default '{}'::jsonb)
returns void
language sql volatile security definer
set search_path = ''
as $$
  insert into public.audit_log(company_id, actor_user_id, action, entity, entity_id, data)
  values (null, auth.uid(), p_action, p_entity, p_entity_id, coalesce(p_data, '{}'::jsonb))
$$;

create or replace function app.setting_bool(p_key text, p_default boolean)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select coalesce((select (s.value #>> '{}')::boolean from public.app_settings s where s.key = p_key), p_default)
$$;

-- trial / active / past_due / expired / suspended / canceled; 'none' = no subscription row (legacy,
-- not enforced). Riyadh dates.
create or replace function app.subscription_state(p_company uuid)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  s public.company_subscriptions%rowtype;
  v_status text;
  v_today date := app.today_riyadh();
begin
  select c.status into v_status from public.companies c where c.id = p_company;
  if v_status = 'suspended' then
    return 'suspended';
  end if;
  select * into s from public.company_subscriptions x where x.company_id = p_company;
  if not found then
    return 'none';
  end if;
  if s.canceled_at is not null then
    return 'canceled';
  end if;
  if s.paid_until is not null and s.paid_until >= v_today then
    return 'active';
  end if;
  if s.trial_ends_on is not null and s.trial_ends_on >= v_today and (s.paid_until is null or s.paid_until < v_today) then
    return 'trial';
  end if;
  -- paid before: a few grace days (banner, still allowed); a trial that ended has no grace
  if s.paid_until is not null and s.paid_until + s.grace_days >= v_today then
    return 'past_due';
  end if;
  return 'expired';
end;
$$;

create or replace function app.plan_of(p_company uuid)
returns public.plans
language sql stable security definer
set search_path = ''
as $$
  select p.* from public.company_subscriptions s join public.plans p on p.id = s.plan_id where s.company_id = p_company
$$;

-- Growth checks, run by triggers on rows a CLIENT adds (auth.uid() set). Seeds, service_role jobs and
-- migrations are not affected. Never used on board/drop/end/alerts/positions.
create or replace function app.require_can_grow(p_company uuid)
returns void
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if app.subscription_state(p_company) in ('expired', 'suspended', 'canceled') then
    raise exception 'subscription_inactive' using errcode = 'P0001';
  end if;
end;
$$;

create or replace function app.enforce_growth()
returns trigger
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  pl public.plans;
  n integer;
begin
  if auth.uid() is null then
    return new;
  end if;
  pl := app.plan_of(new.company_id);
  if tg_table_name = 'students' then
    if tg_op = 'INSERT' or (new.status = 'active' and old.status <> 'active') then
      perform app.require_can_grow(new.company_id);
    end if;
    if new.status = 'active' and (tg_op = 'INSERT' or old.status <> 'active') and pl.max_students is not null then
      select count(*) into n from public.students s where s.company_id = new.company_id and s.status = 'active' and s.id <> new.id;
      if n >= pl.max_students then
        raise exception 'plan_limit' using errcode = 'P0001';
      end if;
    end if;
  elsif tg_table_name = 'buses' then
    if tg_op = 'INSERT' or (new.is_active and not old.is_active) then
      perform app.require_can_grow(new.company_id);
      if new.is_active and pl.max_buses is not null then
        select count(*) into n from public.buses b where b.company_id = new.company_id and b.is_active and b.id <> new.id;
        if n >= pl.max_buses then
          raise exception 'plan_limit' using errcode = 'P0001';
        end if;
      end if;
    end if;
  elsif tg_table_name = 'trips' then
    perform app.require_can_grow(new.company_id);
  elsif tg_table_name = 'fee_invoices' then
    perform app.require_can_grow(new.company_id);
    if pl.id is not null and coalesce((pl.features ->> 'payments')::boolean, true) = false then
      raise exception 'feature_off' using errcode = 'P0001';
    end if;
  elsif tg_table_name = 'messages' then
    if pl.id is not null and coalesce((pl.features ->> 'messages')::boolean, true) = false then
      raise exception 'feature_off' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create trigger students_growth before insert or update of status on public.students
  for each row execute function app.enforce_growth();
create trigger buses_growth before insert or update of is_active on public.buses
  for each row execute function app.enforce_growth();
create trigger trips_growth before insert on public.trips
  for each row execute function app.enforce_growth();
create trigger fee_invoices_growth before insert on public.fee_invoices
  for each row execute function app.enforce_growth();
create trigger messages_feature before insert on public.messages
  for each row execute function app.enforce_growth();

create or replace function app.platform_invoice_state(i public.platform_invoices)
returns text
language sql stable
set search_path = ''
as $$
  select case when i.status = 'paid' then 'paid'
              when i.canceled_at is not null then 'canceled'
              when i.due_on < app.today_riyadh() then 'overdue'
              else 'due' end
$$;

create or replace function app.platform_invoice_json(i public.platform_invoices)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', i.id, 'invoice_no', i.invoice_no, 'company_id', i.company_id, 'company_name', c.name,
    'plan_name', i.plan_name, 'billing_period', i.billing_period, 'amount_halalas', i.amount_halalas,
    'period_start', i.period_start, 'period_end', i.period_end, 'due_on', i.due_on,
    'status', app.platform_invoice_state(i), 'paid_at', i.paid_at, 'created_at', i.created_at,
    'canceled_reason', i.canceled_reason,
    'needs_refund', exists (select 1 from public.platform_payments p where p.invoice_id = i.id and p.needs_refund))
    from public.companies c where c.id = i.company_id
$$;

create or replace function app.subscription_json(p_company uuid)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'state', app.subscription_state(p_company),
    'plan_id', p.id, 'plan_name', p.name, 'billing_period', s.billing_period,
    'price_month_halalas', p.price_month_halalas, 'price_term_halalas', p.price_term_halalas,
    'max_students', p.max_students, 'max_buses', p.max_buses, 'features', p.features,
    'trial_ends_on', s.trial_ends_on, 'paid_until', s.paid_until, 'grace_days', s.grace_days,
    'grace_until', case when s.paid_until is not null then s.paid_until + s.grace_days end,
    'canceled_at', s.canceled_at, 'canceled_reason', s.canceled_reason,
    'suspended_reason', c.suspended_reason)
    from public.companies c
    left join public.company_subscriptions s on s.company_id = c.id
    left join public.plans p on p.id = s.plan_id
   where c.id = p_company
$$;

-- Counts only (R-62): never names, phones, places or anything about a child or a parent.
create or replace function app.company_counts(p_company uuid)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'students', (select count(*) from public.students s where s.company_id = p_company and s.status = 'active'),
    'buses', (select count(*) from public.buses b where b.company_id = p_company and b.is_active),
    'trips_this_month', (select count(*) from public.trips t where t.company_id = p_company
                          and t.service_date >= pg_catalog.date_trunc('month', app.today_riyadh())::date),
    'active_parents', (select count(distinct sg.guardian_id) from public.student_guardians sg
                         join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
                        where sg.company_id = p_company and s.status = 'active'))
$$;

-- ============================================================ platform: plans ===
create or replace function public.platform_plans()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', p.id, 'name', p.name, 'price_month_halalas', p.price_month_halalas,
             'price_term_halalas', p.price_term_halalas, 'max_students', p.max_students, 'max_buses', p.max_buses,
             'features', p.features, 'is_active', p.is_active,
             'companies', (select count(*) from public.company_subscriptions s where s.plan_id = p.id))
           order by p.is_active desc, p.price_month_halalas, p.name)
      from public.plans p), '[]'::jsonb);
end;
$$;

create or replace function public.platform_save_plan(p_plan uuid, p_name text, p_price_month_halalas integer,
                                                     p_price_term_halalas integer, p_max_students integer,
                                                     p_max_buses integer, p_features jsonb)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_name text := app.clean_text(p_name, 60);
  v_features jsonb;
  v_id uuid;
begin
  perform app.require_platform_admin();
  if v_name is null or char_length(v_name) < 2
     or p_price_month_halalas is null or p_price_month_halalas < 100 or p_price_month_halalas > 100000000
     or (p_price_term_halalas is not null and (p_price_term_halalas < 100 or p_price_term_halalas > 100000000))
     or (p_max_students is not null and (p_max_students < 1 or p_max_students > 100000))
     or (p_max_buses is not null and (p_max_buses < 1 or p_max_buses > 10000)) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  -- only known flags, booleans only
  v_features := jsonb_build_object(
    'payments', coalesce((p_features ->> 'payments')::boolean, true),
    'messages', coalesce((p_features ->> 'messages')::boolean, true));
  if p_plan is null then
    insert into public.plans(name, price_month_halalas, price_term_halalas, max_students, max_buses, features)
    values (v_name, p_price_month_halalas, p_price_term_halalas, p_max_students, p_max_buses, v_features)
    returning id into v_id;
  else
    update public.plans p set name = v_name, price_month_halalas = p_price_month_halalas,
                              price_term_halalas = p_price_term_halalas, max_students = p_max_students,
                              max_buses = p_max_buses, features = v_features, updated_at = pg_catalog.now()
     where p.id = p_plan returning p.id into v_id;
    if v_id is null then
      raise exception 'not_found' using errcode = 'P0001';
    end if;
  end if;
  perform app.platform_audit(case when p_plan is null then 'plan.create' else 'plan.update' end, 'plan', v_id,
    jsonb_build_object('name', v_name, 'price_month_halalas', p_price_month_halalas, 'price_term_halalas', p_price_term_halalas,
                       'max_students', p_max_students, 'max_buses', p_max_buses, 'features', v_features));
  return v_id;
exception when unique_violation then
  raise exception 'name_taken' using errcode = 'P0001';
end;
$$;

create or replace function public.platform_set_plan_active(p_plan uuid, p_active boolean)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  update public.plans p set is_active = coalesce(p_active, false), updated_at = pg_catalog.now() where p.id = p_plan;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform app.platform_audit(case when p_active then 'plan.activate' else 'plan.deactivate' end, 'plan', p_plan);
end;
$$;

-- ======================================================== platform: companies ===
create or replace function public.platform_companies()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', c.id, 'name', c.name, 'city', c.city, 'status', c.status, 'created_at', c.created_at,
             'subscription', app.subscription_json(c.id), 'counts', app.company_counts(c.id),
             'has_owner', exists (select 1 from public.memberships m where m.company_id = c.id and m.role = 'owner' and m.is_active),
             'owner_invite_open', exists (select 1 from public.staff_invites i where i.company_id = c.id and i.role = 'owner'
                                                                          and app.staff_invite_is_open(i)),
             'open_invoice', (select app.platform_invoice_state(i) from public.platform_invoices i
                               where i.company_id = c.id and i.status = 'due' and i.canceled_at is null limit 1))
           order by c.created_at desc)
      from public.companies c), '[]'::jsonb);
end;
$$;

create or replace function public.platform_company(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  c public.companies%rowtype;
begin
  perform app.require_platform_admin();
  select * into c from public.companies x where x.id = p_company;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return jsonb_build_object(
    'id', c.id, 'name', c.name, 'phone', c.phone, 'city', c.city, 'status', c.status,
    'suspended_at', c.suspended_at, 'suspended_reason', c.suspended_reason, 'created_at', c.created_at,
    'tap_live_mode', c.tap_live_mode,
    'counts', app.company_counts(c.id),
    'subscription', app.subscription_json(c.id),
    -- the company's owners: business contact only
    'owners', coalesce((select jsonb_agg(jsonb_build_object('name', m.full_name, 'phone', m.phone) order by m.created_at)
                          from public.memberships m where m.company_id = c.id and m.role = 'owner' and m.is_active), '[]'::jsonb),
    'owner_invites', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'name', i.full_name, 'phone', i.phone,
                                                                  'expires_at', app.staff_invite_expires(i.created_at),
                                                                  'state', case when i.accepted_at is not null then 'accepted'
                                                                                when i.revoked_at is not null then 'revoked'
                                                                                when i.declined_at is not null then 'declined'
                                                                                when app.staff_invite_is_open(i) then 'open'
                                                                                else 'expired' end)
                                                order by i.created_at desc)
                                 from public.staff_invites i where i.company_id = c.id and i.role = 'owner'), '[]'::jsonb),
    'invoices', coalesce((select jsonb_agg(app.platform_invoice_json(i) order by i.created_at desc)
                            from public.platform_invoices i where i.company_id = c.id), '[]'::jsonb));
end;
$$;

-- Owner invite (role 'owner', 7 days, accepted after phone sign-in like staff invites).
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
  update public.staff_invites i set revoked_at = pg_catalog.now()
   where i.company_id = p_company and i.role = 'owner' and i.phone = v_phone
     and i.accepted_at is null and i.revoked_at is null;
  insert into public.staff_invites(company_id, phone, role, full_name, created_by)
  values (p_company, v_phone, 'owner', v_name, auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.platform_create_company(p_name text, p_phone text, p_city text,
                                                          p_owner_phone text, p_owner_name text,
                                                          p_plan uuid, p_billing_period text default 'month',
                                                          p_trial_days integer default 14)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_name text := app.clean_text(p_name, 120);
  v_city text := app.clean_text(p_city, 60);
  v_phone text := case when coalesce(pg_catalog.btrim(p_phone), '') = '' then null else app.normalize_sa_phone(p_phone) end;
  v_company uuid;
  v_invite uuid;
begin
  perform app.require_platform_admin();
  perform app.rate_limit('platform_create:' || auth.uid(), 30, interval '1 hour');
  if v_name is null or char_length(v_name) < 2 or (p_phone is not null and pg_catalog.btrim(p_phone) <> '' and v_phone is null)
     or p_billing_period not in ('month', 'term') or p_trial_days is null or p_trial_days < 0 or p_trial_days > 90 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.plans p where p.id = p_plan and p.is_active
                 and (p_billing_period = 'month' or p.price_term_halalas is not null)) then
    raise exception 'invalid_plan' using errcode = 'P0001';
  end if;
  insert into public.companies(name, phone, city, status, tap_live_mode, created_by)
  values (v_name, v_phone, v_city, 'active', true, auth.uid())
  returning id into v_company;
  insert into public.company_subscriptions(company_id, plan_id, starts_on, billing_period, trial_ends_on)
  values (v_company, p_plan, app.today_riyadh(), p_billing_period, app.today_riyadh() + p_trial_days);
  v_invite := app.invite_owner(v_company, p_owner_phone, p_owner_name);
  perform app.platform_audit('company.create', 'company', v_company,
    jsonb_build_object('name', v_name, 'plan_id', p_plan, 'billing_period', p_billing_period, 'trial_days', p_trial_days));
  perform app.platform_audit('company.owner_invite', 'company', v_company, jsonb_build_object('invite_id', v_invite));
  return jsonb_build_object('company_id', v_company, 'invite_id', v_invite);
end;
$$;

create or replace function public.platform_update_company(p_company uuid, p_name text, p_phone text, p_city text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_name text := app.clean_text(p_name, 120);
  v_city text := app.clean_text(p_city, 60);
  v_phone text := case when coalesce(pg_catalog.btrim(p_phone), '') = '' then null else app.normalize_sa_phone(p_phone) end;
begin
  perform app.require_platform_admin();
  if v_name is null or char_length(v_name) < 2 or (p_phone is not null and pg_catalog.btrim(p_phone) <> '' and v_phone is null) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  update public.companies c set name = v_name, phone = v_phone, city = v_city, updated_at = pg_catalog.now() where c.id = p_company;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform app.platform_audit('company.update', 'company', p_company, jsonb_build_object('name', v_name, 'city', v_city));
end;
$$;

create or replace function public.platform_invite_owner(p_company uuid, p_phone text, p_name text)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  perform app.require_platform_admin();
  if not exists (select 1 from public.companies c where c.id = p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  v_id := app.invite_owner(p_company, p_phone, p_name);
  perform app.platform_audit('company.owner_invite', 'company', p_company, jsonb_build_object('invite_id', v_id));
  return v_id;
end;
$$;

-- Suspend / reactivate. Suspended = no NEW students, buses, trips or invoices; running trips, tracking,
-- alerts and the parents' screens keep working (never blocks safety mid-day).
create or replace function public.platform_set_company_status(p_company uuid, p_suspended boolean, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_reason text := app.clean_text(p_reason, 200);
begin
  perform app.require_platform_admin();
  if p_suspended is null or v_reason is null or char_length(v_reason) < 3 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  update public.companies c
     set status = case when p_suspended then 'suspended' else 'active' end,
         suspended_at = case when p_suspended then pg_catalog.now() end,
         suspended_reason = case when p_suspended then v_reason end,
         updated_at = pg_catalog.now()
   where c.id = p_company;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform app.platform_audit(case when p_suspended then 'company.suspend' else 'company.reactivate' end, 'company', p_company,
                             jsonb_build_object('reason', v_reason));
  return jsonb_build_object('id', p_company, 'status', case when p_suspended then 'suspended' else 'active' end);
end;
$$;

-- ==================================================== platform: subscriptions ===
create or replace function public.platform_subscriptions()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  return coalesce((
    select jsonb_agg(app.subscription_json(c.id) || jsonb_build_object('company_id', c.id, 'company_name', c.name)
           order by c.name)
      from public.companies c), '[]'::jsonb);
end;
$$;

-- Plan, billing period, trial end and (manual, e.g. a bank transfer) paid-until, with a reason. Clears a
-- cancellation. Never touches invoices or payments.
create or replace function public.platform_set_subscription(p_company uuid, p_plan uuid, p_billing_period text,
                                                            p_trial_ends_on date, p_paid_until date,
                                                            p_grace_days integer, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_reason text := app.clean_text(p_reason, 200);
  s public.company_subscriptions%rowtype;
begin
  perform app.require_platform_admin();
  if v_reason is null or char_length(v_reason) < 3 or p_billing_period not in ('month', 'term')
     or p_grace_days is null or p_grace_days < 0 or p_grace_days > 60
     or (p_trial_ends_on is not null and p_trial_ends_on > app.today_riyadh() + 365)
     or (p_paid_until is not null and p_paid_until > app.today_riyadh() + 800) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.companies c where c.id = p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.plans p where p.id = p_plan
                 and (p_billing_period = 'month' or p.price_term_halalas is not null)) then
    raise exception 'invalid_plan' using errcode = 'P0001';
  end if;
  select * into s from public.company_subscriptions x where x.company_id = p_company for update;
  insert into public.company_subscriptions(company_id, plan_id, starts_on, billing_period, trial_ends_on, paid_until, grace_days)
  values (p_company, p_plan, app.today_riyadh(), p_billing_period, p_trial_ends_on, p_paid_until, p_grace_days)
  on conflict (company_id) do update
     set plan_id = excluded.plan_id, billing_period = excluded.billing_period, trial_ends_on = excluded.trial_ends_on,
         paid_until = excluded.paid_until, grace_days = excluded.grace_days, canceled_at = null, canceled_reason = null,
         updated_at = pg_catalog.now();
  perform app.platform_audit('subscription.set', 'company', p_company, jsonb_build_object(
    'reason', v_reason, 'plan_id', p_plan, 'billing_period', p_billing_period, 'trial_ends_on', p_trial_ends_on,
    'paid_until', p_paid_until, 'grace_days', p_grace_days,
    'before', jsonb_build_object('plan_id', s.plan_id, 'trial_ends_on', s.trial_ends_on, 'paid_until', s.paid_until)));
  return app.subscription_json(p_company);
end;
$$;

create or replace function public.platform_cancel_subscription(p_company uuid, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_reason text := app.clean_text(p_reason, 200);
begin
  perform app.require_platform_admin();
  if v_reason is null or char_length(v_reason) < 3 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  update public.company_subscriptions s set canceled_at = pg_catalog.now(), canceled_reason = v_reason, updated_at = pg_catalog.now()
   where s.company_id = p_company and s.canceled_at is null;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform app.platform_audit('subscription.cancel', 'company', p_company, jsonb_build_object('reason', v_reason));
  return app.subscription_json(p_company);
end;
$$;

-- ======================================================= platform: invoices ===
-- Next period from the plan price: from the day after paid_until (or today), one month or one term
-- (3 months). Due in 7 days. One open invoice per company.
create or replace function public.platform_issue_invoice(p_company uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  s public.company_subscriptions%rowtype;
  pl public.plans%rowtype;
  v_today date := app.today_riyadh();
  v_start date;
  v_end date;
  v_amount integer;
  i public.platform_invoices%rowtype;
begin
  perform app.require_platform_admin();
  select * into s from public.company_subscriptions x where x.company_id = p_company for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  select * into pl from public.plans p where p.id = s.plan_id;
  v_amount := case when s.billing_period = 'term' then pl.price_term_halalas else pl.price_month_halalas end;
  if v_amount is null or v_amount < 100 then
    raise exception 'invalid_plan' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.platform_invoices x where x.company_id = p_company and x.status = 'due' and x.canceled_at is null) then
    raise exception 'invoice_open' using errcode = 'P0001';
  end if;
  v_start := case when s.paid_until is not null and s.paid_until >= v_today then s.paid_until + 1 else v_today end;
  v_end := (v_start + case when s.billing_period = 'term' then interval '3 months' else interval '1 month' end)::date - 1;
  insert into public.platform_invoices(company_id, subscription_id, amount_halalas, period_start, period_end, plan_id,
                                       plan_name, billing_period, due_on, created_by)
  values (p_company, s.id, v_amount, v_start, v_end, pl.id, pl.name, s.billing_period, v_today + 7, auth.uid())
  returning * into i;
  perform app.platform_audit('platform_invoice.issue', 'company', p_company,
    jsonb_build_object('invoice_id', i.id, 'invoice_no', i.invoice_no, 'amount_halalas', v_amount,
                       'period_start', v_start, 'period_end', v_end));
  return app.platform_invoice_json(i);
end;
$$;

create or replace function public.platform_cancel_invoice(p_invoice uuid, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_reason text := app.clean_text(p_reason, 200);
  i public.platform_invoices%rowtype;
begin
  perform app.require_platform_admin();
  if v_reason is null or char_length(v_reason) < 3 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  select * into i from public.platform_invoices x where x.id = p_invoice for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if i.status <> 'due' or i.canceled_at is not null then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.platform_payments p where p.invoice_id = i.id and p.status = 'pending'
              and ((p.tap_charge_id is not null and p.updated_at > pg_catalog.now() - interval '30 minutes')
                   or p.opening_until > pg_catalog.now())) then
    raise exception 'payment_pending' using errcode = 'P0001';
  end if;
  update public.platform_invoices x set canceled_at = pg_catalog.now(), canceled_reason = v_reason, updated_at = pg_catalog.now()
   where x.id = i.id returning * into i;
  perform app.platform_audit('platform_invoice.cancel', 'company', i.company_id,
                             jsonb_build_object('invoice_id', i.id, 'reason', v_reason));
  return app.platform_invoice_json(i);
end;
$$;

create or replace function public.platform_invoices(p_status text default null)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  return coalesce((
    select jsonb_agg(j order by (j ->> 'created_at') desc)
      from (select app.platform_invoice_json(i) j from public.platform_invoices i) x
     where p_status is null or p_status = '' or j ->> 'status' = p_status
        or (p_status = 'open' and j ->> 'status' in ('due', 'overdue'))), '[]'::jsonb);
end;
$$;

-- Platform-level log («السجل»): only platform actions (company_id null), never a company's own log.
create or replace function public.platform_log(p_limit integer default 100)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', a.id, 'at', a.created_at, 'action', a.action, 'entity', a.entity,
                                        'entity_id', a.entity_id, 'company_name', c.name, 'plan_name', p.name,
                                        'actor', (select m.phone from public.memberships m where m.user_id = a.actor_user_id limit 1),
                                        'data', a.data - 'before')
           order by a.created_at desc, a.id desc)
      from (select * from public.audit_log x where x.company_id is null
             order by x.created_at desc, x.id desc limit greatest(1, least(coalesce(p_limit, 100), 500))) a
      left join public.companies c on a.entity = 'company' and c.id = a.entity_id
      left join public.plans p on a.entity = 'plan' and p.id = a.entity_id), '[]'::jsonb);
end;
$$;

-- ====================================================== company side: billing ===
-- Owner and staff see the state (for the banner); the owner also sees invoices and can pay.
create or replace function public.company_subscription(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_owner boolean;
begin
  perform app.require_uid();
  if not app.is_company_manager(p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  v_owner := app.is_company_owner(p_company);
  return app.subscription_json(p_company) || jsonb_build_object(
    'my_role', case when v_owner then 'owner' else 'staff' end,
    'usage', jsonb_build_object(
      'students', (select count(*) from public.students s where s.company_id = p_company and s.status = 'active'),
      'buses', (select count(*) from public.buses b where b.company_id = p_company and b.is_active)),
    'invoices', case when v_owner then coalesce((
      select jsonb_agg(app.platform_invoice_json(i) || jsonb_build_object(
               'my_pending_payment', (select p.id from public.platform_payments p
                                       where p.invoice_id = i.id and p.status = 'pending' and p.amount_halalas = i.amount_halalas
                                       order by p.created_at desc limit 1))
             order by i.created_at desc)
        from (select * from public.platform_invoices x where x.company_id = p_company
               order by x.created_at desc limit 24) i), '[]'::jsonb) else '[]'::jsonb end);
end;
$$;

create or replace function app.platform_payment_is_live(p public.platform_payments, p_invoice_amount integer)
returns boolean
language sql stable
set search_path = ''
as $$
  select p.status = 'pending' and (
    (p.tap_charge_id is not null and p.updated_at > pg_catalog.now() - interval '30 minutes')
    or (p.tap_charge_id is null and p.amount_halalas = p_invoice_amount
        and (p.opening_until > pg_catalog.now() or p.created_at > pg_catalog.now() - interval '10 minutes')))
$$;

-- The company owner starts paying a platform invoice. Amount from the invoice; reuses an open payment for
-- the same amount; refuses while another owner's payment is live. Returns the payment id.
create or replace function public.create_platform_payment(p_invoice uuid)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  i public.platform_invoices%rowtype;
  p public.platform_payments%rowtype;
  v_id uuid;
begin
  select * into i from public.platform_invoices x where x.id = p_invoice for update;
  if i.id is null or not app.is_company_owner(i.company_id) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform app.rate_limit('ppay:' || v_uid, 10, interval '1 hour');
  if i.status <> 'due' or i.canceled_at is not null then
    raise exception 'invoice_not_payable' using errcode = 'P0001';
  end if;
  select * into p from public.platform_payments x
   where x.invoice_id = i.id and x.status = 'pending' and x.payer_user_id = v_uid and x.amount_halalas = i.amount_halalas;
  if found then
    return p.id;
  end if;
  if exists (select 1 from public.platform_payments x where x.invoice_id = i.id and app.platform_payment_is_live(x, i.amount_halalas)) then
    raise exception 'payment_pending' using errcode = 'P0001';
  end if;
  insert into public.platform_payments(company_id, invoice_id, payer_user_id, amount_halalas, currency)
  values (i.company_id, i.id, v_uid, i.amount_halalas, i.currency)
  returning id into v_id;
  perform app.audit(i.company_id, 'platform_payment.create', 'platform_payment', v_id,
                    jsonb_build_object('invoice_id', i.id, 'amount_halalas', i.amount_halalas));
  return v_id;
end;
$$;

create or replace function public.my_platform_payment(p_payment uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  p public.platform_payments%rowtype;
  i public.platform_invoices%rowtype;
begin
  perform app.require_uid();
  select * into p from public.platform_payments x where x.id = p_payment;
  if p.id is null or not app.is_company_owner(p.company_id) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  select * into i from public.platform_invoices x where x.id = p.invoice_id;
  return jsonb_build_object(
    'payment_id', p.id, 'invoice_id', i.id, 'invoice_no', i.invoice_no, 'kind', 'platform',
    'period', pg_catalog.to_char(i.period_start, 'YYYY-MM-DD') || ' → ' || pg_catalog.to_char(i.period_end, 'YYYY-MM-DD'),
    'status', p.status, 'invoice_status', app.platform_invoice_state(i), 'amount_halalas', p.amount_halalas,
    'paid_at', case when p.status = 'captured' then coalesce(i.paid_at, p.verified_at) end,
    'reference', case when p.status = 'captured' then coalesce(p.tap_reference, p.tap_charge_id) end,
    'paid_until', (select s.paid_until from public.company_subscriptions s where s.company_id = p.company_id),
    'created_at', p.created_at);
end;
$$;

create or replace function public.platform_pay_status_check(p_payment uuid)
returns boolean
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  p public.platform_payments%rowtype;
begin
  select * into p from public.platform_payments x where x.id = p_payment;
  if p.id is null or not app.is_company_owner(p.company_id) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform app.rate_limit('pay_status:' || v_uid, 60, interval '10 minutes');
  if p.status <> 'pending' or p.tap_charge_id is null then
    return false;
  end if;
  begin
    perform app.rate_limit('pay_refetch:' || p.id, 1, interval '10 seconds');
    return true;
  exception when sqlstate 'P0001' then
    return false;
  end;
end;
$$;

-- ============================================== service_role: platform payments ===
create or replace function public.platform_pay_charge_context(p_payment uuid default null, p_charge_id text default null)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  p public.platform_payments%rowtype;
begin
  if p_payment is not null then
    select * into p from public.platform_payments x where x.id = p_payment;
  elsif p_charge_id is not null then
    select * into p from public.platform_payments x where x.tap_charge_id = p_charge_id;
  end if;
  if p.id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return (
    select jsonb_build_object(
      'kind', 'platform',
      'payment_id', p.id, 'invoice_id', p.invoice_id, 'company_id', p.company_id, 'company_name', c.name,
      'amount_halalas', p.amount_halalas, 'currency', p.currency, 'status', p.status,
      'tap_charge_id', p.tap_charge_id, 'invoice_no', i.invoice_no, 'invoice_status', app.platform_invoice_state(i),
      'invoice_amount_halalas', i.amount_halalas, 'live_mode', app.setting_bool('platform_tap_live_mode', true),
      'payer_user_id', p.payer_user_id,
      'payer_name', (select m.full_name from public.memberships m where m.company_id = p.company_id and m.user_id = p.payer_user_id
                       and m.role = 'owner' limit 1),
      'payer_phone', (select m.phone from public.memberships m where m.company_id = p.company_id and m.user_id = p.payer_user_id
                        and m.role = 'owner' limit 1))
      from public.platform_invoices i join public.companies c on c.id = p.company_id
     where i.id = p.invoice_id);
end;
$$;

-- The platform's own Tap key (Vault 'tap_secret_platform'), with the same mode check as companies.
create or replace function public.platform_pay_tap_secret()
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  k text;
  v_live boolean := app.setting_bool('platform_tap_live_mode', true);
begin
  select ds.decrypted_secret into k from vault.decrypted_secrets ds where ds.name = 'tap_secret_platform' limit 1;
  if k is null or k = '' then
    raise exception 'tap_key_missing' using errcode = 'P0001';
  end if;
  if (v_live and k like 'sk\_test\_%') or (not v_live and k like 'sk\_live\_%') then
    raise exception 'tap_key_mode' using errcode = 'P0001';
  end if;
  return k;
end;
$$;

create or replace function public.platform_pay_claim_charge(p_payment uuid)
returns boolean
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  n integer;
begin
  update public.platform_payments x set opening_until = pg_catalog.now() + interval '20 seconds'
   where x.id = p_payment and x.status = 'pending' and x.tap_charge_id is null
     and (x.opening_until is null or x.opening_until < pg_catalog.now());
  get diagnostics n = row_count;
  return n = 1;
end;
$$;

create or replace function public.attach_platform_charge(p_payment uuid, p_charge_id text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  p public.platform_payments%rowtype;
  i public.platform_invoices%rowtype;
begin
  select * into p from public.platform_payments x where x.id = p_payment for update;
  if p.id is null or p_charge_id is null or p_charge_id !~ '^chg_[A-Za-z0-9_]{4,96}$' then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if p.tap_charge_id = p_charge_id then
    return;
  end if;
  select * into i from public.platform_invoices x where x.id = p.invoice_id;
  if p.tap_charge_id is not null or p.status <> 'pending' or i.status <> 'due' or i.canceled_at is not null
     or i.amount_halalas <> p.amount_halalas then
    raise exception 'charge_mismatch' using errcode = 'P0001';
  end if;
  update public.platform_payments x set tap_charge_id = p_charge_id, tap_status = 'INITIATED', opening_until = null,
                                        updated_at = pg_catalog.now()
   where x.id = p.id;
end;
$$;

-- The ONLY way a platform payment is captured, a platform invoice paid and paid_until moved (re-fetched
-- charge only). Same checks as confirm_tap_charge, including metadata kind = 'platform' and the
-- platform's live mode (fail closed).
create or replace function public.confirm_platform_charge(p_payment uuid, p_charge_id text, p_status text,
                                                          p_amount_halalas integer, p_currency text, p_metadata jsonb,
                                                          p_reference text default null, p_live_mode boolean default null)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.now();
  p public.platform_payments%rowtype;
  i public.platform_invoices%rowtype;
  v_tap text := pg_catalog.upper(coalesce(p_status, ''));
  v_new text;
  v_ref text := app.clean_text(p_reference, 80);
  v_live boolean := app.setting_bool('platform_tap_live_mode', true);
begin
  select * into p from public.platform_payments x where x.id = p_payment for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if p_charge_id is null or p_charge_id !~ '^chg_[A-Za-z0-9_]{4,96}$'
     or (p.tap_charge_id is not null and p.tap_charge_id <> p_charge_id)
     or coalesce(p_metadata->>'kind', '') <> 'platform'
     or coalesce(p_metadata->>'payment_id', '') <> p.id::text
     or coalesce(p_metadata->>'invoice_id', '') <> p.invoice_id::text
     or coalesce(p_metadata->>'company_id', '') <> p.company_id::text
     or p_amount_halalas is distinct from p.amount_halalas
     or pg_catalog.upper(coalesce(p_currency, '')) <> p.currency
     or (v_live and p_live_mode is distinct from true)
     or (not v_live and p_live_mode is true) then
    perform app.audit(p.company_id, 'platform_payment.mismatch', 'platform_payment', p.id,
                      jsonb_build_object('charge_id', p_charge_id, 'amount_halalas', p_amount_halalas,
                                         'currency', p_currency, 'tap_status', v_tap, 'live_mode', p_live_mode));
    return jsonb_build_object('ok', false, 'error', 'charge_mismatch', 'payment_id', p.id);
  end if;

  v_new := case
    when v_tap = 'CAPTURED' then 'captured'
    when v_tap in ('FAILED', 'DECLINED', 'RESTRICTED', 'TIMEDOUT', 'VOID') then 'failed'
    when v_tap in ('CANCELLED', 'ABANDONED') then 'canceled'
    else 'pending' end;

  select * into i from public.platform_invoices x where x.id = p.invoice_id for update;

  if p.status in ('captured', 'refund_due') or v_new = p.status then
    update public.platform_payments x set tap_charge_id = coalesce(x.tap_charge_id, p_charge_id),
                                          tap_status = case when p.status in ('captured', 'refund_due') then x.tap_status else v_tap end,
                                          updated_at = case when v_new = 'pending' then x.updated_at else v_now end
     where x.id = p.id;
    return jsonb_build_object('ok', true, 'changed', false, 'payment_id', p.id, 'status', p.status,
                              'invoice_status', app.platform_invoice_state(i));
  end if;
  if v_new = 'pending' then
    return jsonb_build_object('ok', true, 'changed', false, 'payment_id', p.id, 'status', p.status,
                              'invoice_status', app.platform_invoice_state(i));
  end if;

  if v_new = 'captured' then
    if i.status <> 'due' or i.canceled_at is not null or i.amount_halalas <> p.amount_halalas then
      update public.platform_payments x set status = 'refund_due', tap_charge_id = coalesce(x.tap_charge_id, p_charge_id),
                                            tap_status = v_tap, tap_reference = coalesce(v_ref, x.tap_reference),
                                            needs_refund = true, verified_at = v_now, updated_at = v_now
       where x.id = p.id;
      perform app.platform_audit('platform_payment.needs_refund', 'company', p.company_id,
                                 jsonb_build_object('payment_id', p.id, 'invoice_id', i.id, 'charge_id', p_charge_id));
      return jsonb_build_object('ok', true, 'changed', true, 'payment_id', p.id, 'status', 'refund_due',
                                'invoice_status', app.platform_invoice_state(i), 'needs_refund', true);
    end if;
    update public.platform_payments x set status = 'captured', tap_charge_id = coalesce(x.tap_charge_id, p_charge_id),
                                          tap_status = v_tap, tap_reference = v_ref, verified_at = v_now, updated_at = v_now
     where x.id = p.id;
    update public.platform_invoices x set status = 'paid', paid_at = v_now, updated_at = v_now where x.id = i.id;
    update public.company_subscriptions s set paid_until = greatest(coalesce(s.paid_until, i.period_end), i.period_end),
                                              updated_at = v_now
     where s.company_id = p.company_id;
    perform app.audit(p.company_id, 'platform_payment.captured', 'platform_payment', p.id,
                      jsonb_build_object('invoice_id', i.id, 'amount_halalas', p.amount_halalas, 'paid_until', i.period_end));
    perform app.platform_audit('platform_invoice.paid', 'company', p.company_id,
                               jsonb_build_object('invoice_id', i.id, 'invoice_no', i.invoice_no, 'amount_halalas', p.amount_halalas));
    return jsonb_build_object('ok', true, 'changed', true, 'payment_id', p.id, 'status', 'captured', 'invoice_status', 'paid');
  end if;

  update public.platform_payments x set status = v_new, tap_charge_id = coalesce(x.tap_charge_id, p_charge_id),
                                        tap_status = v_tap, updated_at = v_now
   where x.id = p.id;
  perform app.audit(p.company_id, 'platform_payment.' || v_new, 'platform_payment', p.id,
                    jsonb_build_object('invoice_id', i.id, 'tap_status', v_tap));
  return jsonb_build_object('ok', true, 'changed', true, 'payment_id', p.id, 'status', v_new,
                            'invoice_status', app.platform_invoice_state(i));
end;
$$;

create or replace function public.platform_pay_due_rechecks(p_limit integer default 50)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.now();
  r record;
  v_expired integer := 0;
  v_out jsonb;
begin
  for r in
    update public.platform_payments x set status = 'canceled', updated_at = v_now
     where x.status = 'pending' and x.tap_charge_id is null and x.created_at < v_now - interval '30 minutes'
       and (x.opening_until is null or x.opening_until < v_now)
    returning x.id, x.company_id, x.invoice_id
  loop
    v_expired := v_expired + 1;
    perform app.audit(r.company_id, 'platform_payment.expired', 'platform_payment', r.id, jsonb_build_object('invoice_id', r.invoice_id));
  end loop;
  with due as (
    select x.id from public.platform_payments x
     where x.status = 'pending' and x.tap_charge_id is not null and x.updated_at < v_now - interval '5 minutes'
       and (x.last_checked_at is null or x.last_checked_at < v_now - interval '10 minutes')
     order by x.last_checked_at nulls first, x.updated_at
     limit greatest(1, least(coalesce(p_limit, 50), 200))
     for update skip locked
  ), marked as (
    update public.platform_payments x set last_checked_at = v_now from due where x.id = due.id
    returning x.id, x.company_id, x.tap_charge_id, x.created_at
  )
  select coalesce(jsonb_agg(jsonb_build_object('payment_id', m.id, 'company_id', m.company_id, 'kind', 'platform',
                                               'tap_charge_id', m.tap_charge_id,
                                               'stuck', m.created_at < v_now - interval '1 hour')), '[]'::jsonb)
    into v_out from marked m;
  return jsonb_build_object('expired', v_expired, 'payments', v_out);
end;
$$;

-- pay-reconcile cron: also when only platform payments are pending
create or replace function app.call_edge(p_function text)
returns bigint
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
  v_id bigint;
begin
  if p_function not in ('push-send', 'pay-reconcile') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if not exists (select 1 from pg_catalog.pg_extension where extname = 'pg_net') then
    return null;
  end if;
  if p_function = 'push-send' and not exists (
       select 1 from public.notifications n where n.sent_at is null and n.canceled_at is null and n.deliver_after <= pg_catalog.now()) then
    return null;
  end if;
  if p_function = 'pay-reconcile' and not exists (select 1 from public.payments p where p.status = 'pending')
     and not exists (select 1 from public.platform_payments p where p.status = 'pending') then
    return null;
  end if;
  select ds.decrypted_secret into v_url from vault.decrypted_secrets ds where ds.name = 'project_url';
  select ds.decrypted_secret into v_secret from vault.decrypted_secrets ds where ds.name = 'cron_secret';
  if v_url is null or v_secret is null then
    raise notice '% not called: Vault project_url / cron_secret missing', p_function;
    return null;
  end if;
  execute 'select net.http_post(url := $1, headers := $2, body := $3, timeout_milliseconds := 20000)'
     into v_id
    using pg_catalog.rtrim(v_url, '/') || '/functions/v1/' || p_function,
          jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_secret),
          '{}'::jsonb;
  return v_id;
end;
$$;

-- ================================================================== grants ===
revoke all on function
  app.require_platform_admin(), app.platform_audit(text, text, uuid, jsonb), app.setting_bool(text, boolean),
  app.subscription_state(uuid), app.plan_of(uuid), app.require_can_grow(uuid), app.enforce_growth(),
  app.platform_invoice_state(public.platform_invoices), app.platform_invoice_json(public.platform_invoices),
  app.subscription_json(uuid), app.company_counts(uuid), app.invite_owner(uuid, text, text),
  app.platform_payment_is_live(public.platform_payments, integer), app.call_edge(text)
from public, anon, authenticated;

revoke all on function
  public.platform_plans(), public.platform_save_plan(uuid, text, integer, integer, integer, integer, jsonb),
  public.platform_set_plan_active(uuid, boolean), public.platform_companies(), public.platform_company(uuid),
  public.platform_create_company(text, text, text, text, text, uuid, text, integer),
  public.platform_update_company(uuid, text, text, text), public.platform_invite_owner(uuid, text, text),
  public.platform_set_company_status(uuid, boolean, text), public.platform_subscriptions(),
  public.platform_set_subscription(uuid, uuid, text, date, date, integer, text),
  public.platform_cancel_subscription(uuid, text), public.platform_issue_invoice(uuid),
  public.platform_cancel_invoice(uuid, text), public.platform_invoices(text), public.platform_log(integer),
  public.company_subscription(uuid), public.create_platform_payment(uuid), public.my_platform_payment(uuid),
  public.platform_pay_status_check(uuid)
from public, anon;
grant execute on function
  public.platform_plans(), public.platform_save_plan(uuid, text, integer, integer, integer, integer, jsonb),
  public.platform_set_plan_active(uuid, boolean), public.platform_companies(), public.platform_company(uuid),
  public.platform_create_company(text, text, text, text, text, uuid, text, integer),
  public.platform_update_company(uuid, text, text, text), public.platform_invite_owner(uuid, text, text),
  public.platform_set_company_status(uuid, boolean, text), public.platform_subscriptions(),
  public.platform_set_subscription(uuid, uuid, text, date, date, integer, text),
  public.platform_cancel_subscription(uuid, text), public.platform_issue_invoice(uuid),
  public.platform_cancel_invoice(uuid, text), public.platform_invoices(text), public.platform_log(integer),
  public.company_subscription(uuid), public.create_platform_payment(uuid), public.my_platform_payment(uuid),
  public.platform_pay_status_check(uuid)
to authenticated;

revoke all on function
  public.platform_pay_charge_context(uuid, text), public.platform_pay_tap_secret(),
  public.platform_pay_claim_charge(uuid), public.attach_platform_charge(uuid, text),
  public.confirm_platform_charge(uuid, text, text, integer, text, jsonb, text, boolean),
  public.platform_pay_due_rechecks(integer)
from public, anon, authenticated;
grant execute on function
  public.platform_pay_charge_context(uuid, text), public.platform_pay_tap_secret(),
  public.platform_pay_claim_charge(uuid), public.attach_platform_charge(uuid, text),
  public.confirm_platform_charge(uuid, text, text, integer, text, jsonb, text, boolean),
  public.platform_pay_due_rechecks(integer)
to service_role;
