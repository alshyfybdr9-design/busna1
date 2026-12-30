-- 20261231 0200 stage 4: transport fees paid by parents through Tap.
-- docs/ux.md §4.16 (parent) and §9.2 (owner); docs/security.md R-70..R-77 and F-1.
--
-- Money goes straight to each company's OWN Tap account. Its secret key lives in Supabase Vault as
-- 'tap_secret_<company_id>' (the platform owner enters it in the dashboard). Only the edge functions
-- read it, through public.pay_tap_secret(), which only service_role may execute. Amounts are integers
-- in halalas, SAR only, VAT included (invoices are labelled «شامل الضريبة»; no VAT split yet).
--
-- Who may do what:
--   * owner:          fee plans, discount (with a reason, audited), cancel, mark refunded (status only).
--   * owner + staff:  read invoices and payments, issue the invoices of a period.
--   * guardian:       read the invoices of their own children, start a payment (create_payment).
--   * service_role:   Tap charge id, payment status, invoice paid (pay-create / pay-webhook / pay-status
--                     edge functions, after re-fetching the charge from Tap). Nothing else sets "paid".
-- Every function answers 'not_found' for another company's ids (no oracle).

-- ================================================================== schema ===
create table public.fee_plans (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies(id) on delete cascade,
  name           text not null check (char_length(name) between 2 and 60),
  school_id      uuid,                 -- one school, or
  route_id       uuid,                 -- one route, or neither = every student of the company
  period         text not null check (period in ('month', 'term')),
  amount_halalas integer not null check (amount_halalas between 100 and 10000000),
  is_active      boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (company_id, id),
  check (num_nonnulls(school_id, route_id) <= 1),
  foreign key (company_id, school_id) references public.schools(company_id, id),
  foreign key (company_id, route_id)  references public.routes(company_id, id)
);
alter table public.fee_plans enable row level security;
create policy fee_plans_read on public.fee_plans for select to authenticated
  using (app.is_company_manager(company_id));
grant select on public.fee_plans to authenticated;
grant all on public.fee_plans to service_role;

create sequence public.fee_invoice_no_seq start 1001;
grant usage, select on sequence public.fee_invoice_no_seq to service_role;

-- Invoices are per child now (any linked guardian may pay); guardian_id stays for older rows.
alter table public.fee_invoices alter column guardian_id drop not null;
alter table public.fee_invoices drop constraint fee_invoices_status_check;
update public.fee_invoices set status = case status when 'pending' then 'due' when 'void' then 'canceled' else status end;
alter table public.fee_invoices alter column status set default 'due';
alter table public.fee_invoices add constraint fee_invoices_status_check
  check (status in ('due', 'paid', 'canceled', 'refunded'));
alter table public.fee_invoices
  add column invoice_no       bigint not null default nextval('public.fee_invoice_no_seq'),
  add column plan_id          uuid,
  add column period           text check (char_length(period) between 2 and 40),
  add column subtotal_halalas integer check (subtotal_halalas > 0),
  add column discount_halalas integer not null default 0 check (discount_halalas >= 0),
  add column discount_reason  text check (char_length(discount_reason) <= 120),
  add column issued_by        uuid references auth.users(id) on delete set null,
  add column canceled_at      timestamptz,
  add column canceled_reason  text check (char_length(canceled_reason) <= 120),
  add column refunded_at      timestamptz,
  add column refund_note      text check (char_length(refund_note) <= 200),
  add column updated_at       timestamptz not null default now(),
  add constraint fee_invoices_no_uq unique (invoice_no),
  add constraint fee_invoices_plan_fk foreign key (company_id, plan_id) references public.fee_plans(company_id, id),
  add constraint fee_invoices_total_ck check (subtotal_halalas is null or amount_halalas = subtotal_halalas - discount_halalas);
-- one live invoice per child, plan and period (issuing twice skips the children already invoiced)
create unique index fee_invoices_once_uq on public.fee_invoices(student_id, plan_id, period)
  where status <> 'canceled' and plan_id is not null;
create index fee_invoices_student_idx on public.fee_invoices(student_id);
create index fee_invoices_company_period_idx on public.fee_invoices(company_id, period);

alter table public.payments drop constraint payments_status_check;
update public.payments set status = 'pending' where status = 'initiated';
alter table public.payments alter column status set default 'pending';
alter table public.payments add constraint payments_status_check
  check (status in ('pending', 'captured', 'failed', 'canceled'));
alter table public.payments
  add column created_by    uuid references auth.users(id) on delete set null,
  add column tap_status    text check (char_length(tap_status) <= 30),
  add column tap_reference text check (char_length(tap_reference) <= 80),
  add column needs_refund  boolean not null default false,   -- captured by Tap but the invoice was already settled
  add column updated_at    timestamptz not null default now(),
  add constraint payments_charge_id_ck check (tap_charge_id ~ '^chg_[A-Za-z0-9_]{4,96}$');
-- at most one open payment per invoice: create_payment reuses it instead of opening a second charge
create unique index payments_one_pending_uq on public.payments(invoice_id) where status = 'pending';

alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('near', 'boarded', 'dropped', 'not_boarded', 'no_receiver', 'resolved', 'trip_canceled',
                  'announcement', 'payment', 'invoice_issued', 'payment_confirmed', 'payment_failed'));

-- Defence in depth (also for service_role code): a payment is for its invoice's amount and currency,
-- made by a guardian of that child, opened only on a DUE invoice (F-1), and its identity never changes.
-- It becomes 'captured' only for the invoice's current amount while the invoice is still due.
create or replace function app.check_payment()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  inv public.fee_invoices%rowtype;
begin
  select * into inv from public.fee_invoices i where i.id = new.invoice_id and i.company_id = new.company_id;
  if not found or inv.currency <> new.currency then
    raise exception 'payment_mismatch' using errcode = 'P0001';
  end if;
  if tg_op = 'INSERT' then
    if new.amount_halalas <> inv.amount_halalas
       or not (new.guardian_id = inv.guardian_id
               or exists (select 1 from public.student_guardians sg
                           where sg.company_id = inv.company_id and sg.student_id = inv.student_id
                             and sg.guardian_id = new.guardian_id)) then
      raise exception 'payment_mismatch' using errcode = 'P0001';
    end if;
    if inv.status <> 'due' then
      raise exception 'invoice_not_payable' using errcode = 'P0001';
    end if;
  else
    if new.company_id <> old.company_id or new.invoice_id <> old.invoice_id or new.guardian_id <> old.guardian_id
       or new.amount_halalas <> old.amount_halalas or new.currency <> old.currency
       or (old.tap_charge_id is not null and new.tap_charge_id is distinct from old.tap_charge_id) then
      raise exception 'payment_mismatch' using errcode = 'P0001';
    end if;
    if new.status = 'captured' and old.status <> 'captured'
       and (new.amount_halalas <> inv.amount_halalas or inv.status <> 'due') then
      raise exception 'payment_mismatch' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

-- Guardians read the invoices of their own children (any linked guardian), managers their company's.
drop policy fee_invoices_read on public.fee_invoices;
create policy fee_invoices_read on public.fee_invoices for select to authenticated
  using (app.is_company_manager(company_id) or app.is_my_guardian_row(guardian_id)
         or (student_id is not null and app.is_guardian_of(student_id)));

-- ================================================================= helpers ===
-- What the parent and the owner see as the state of an invoice.
--   'pending' = a Tap page was opened for it in the last 30 minutes and we wait for Tap's answer
--   'overdue' = still due after its last day
create or replace function app.invoice_state(i public.fee_invoices)
returns text
language sql stable security definer
set search_path = ''
as $$
  select case
    when i.status <> 'due' then i.status
    when exists (select 1 from public.payments p
                  where p.invoice_id = i.id and p.status = 'pending' and p.tap_charge_id is not null
                    and p.updated_at > pg_catalog.now() - interval '30 minutes') then 'pending'
    when i.due_on is not null and i.due_on < app.today_riyadh() then 'overdue'
    else 'due' end
$$;

create or replace function app.invoice_lines(i public.fee_invoices)
returns jsonb
language sql stable
set search_path = ''
as $$
  select jsonb_build_array(jsonb_build_object('kind', 'fee', 'label', i.title,
                                              'amount_halalas', coalesce(i.subtotal_halalas, i.amount_halalas)))
         || case when i.discount_halalas > 0
                 then jsonb_build_array(jsonb_build_object('kind', 'discount', 'label', i.discount_reason,
                                                           'amount_halalas', -i.discount_halalas))
                 else '[]'::jsonb end
$$;

-- One invoice for the parent screens (no other family's data, no payment internals).
create or replace function app.parent_invoice_json(i public.fee_invoices)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', i.id, 'invoice_no', i.invoice_no, 'title', i.title, 'period', coalesce(i.period, i.title),
    'student_id', i.student_id, 'student_name', s.full_name, 'company_name', c.name, 'company_phone', c.phone,
    'amount_halalas', i.amount_halalas, 'subtotal_halalas', coalesce(i.subtotal_halalas, i.amount_halalas),
    'discount_halalas', i.discount_halalas, 'currency', i.currency, 'vat_included', true,
    'status', app.invoice_state(i), 'due_on', i.due_on, 'paid_at', i.paid_at, 'created_at', i.created_at,
    'lines', app.invoice_lines(i),
    'reference', (select coalesce(p.tap_reference, p.tap_charge_id) from public.payments p
                   where p.invoice_id = i.id and p.status = 'captured' limit 1))
    from public.companies c left join public.students s on s.id = i.student_id and s.company_id = i.company_id
   where c.id = i.company_id
$$;

-- The guardian row of the signed-in user for this child (null if not theirs).
create or replace function app.my_guardian_for(p_company uuid, p_student uuid, p_invoice_guardian uuid)
returns uuid
language sql stable security definer
set search_path = ''
as $$
  select g.id from public.guardians g
   where g.company_id = p_company and g.user_id = auth.uid()
     and (g.id = p_invoice_guardian
          or exists (select 1 from public.student_guardians sg
                      where sg.company_id = p_company and sg.student_id = p_student and sg.guardian_id = g.id))
   limit 1
$$;

-- Owner-side invoice changes that are NOT payment results: a discount, a cancel, a refund note.
-- Not client-callable; the public wrappers below check the owner. It can never set 'paid': only
-- public.confirm_tap_charge (service_role, after Tap verification) does that.
create or replace function app.owner_change_invoice(p_invoice uuid, p_action text, p_amount integer, p_text text)
returns public.fee_invoices
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  i public.fee_invoices%rowtype;
begin
  if p_action = 'discount' then
    update public.fee_invoices x
       set discount_halalas = p_amount, amount_halalas = coalesce(x.subtotal_halalas, x.amount_halalas) - p_amount,
           subtotal_halalas = coalesce(x.subtotal_halalas, x.amount_halalas),
           discount_reason = case when p_amount > 0 then p_text end, updated_at = pg_catalog.now()
     where x.id = p_invoice and x.status = 'due'
    returning * into i;
  elsif p_action = 'cancel' then
    update public.fee_invoices x set status = 'canceled', canceled_at = pg_catalog.now(), canceled_reason = p_text,
                                     updated_at = pg_catalog.now()
     where x.id = p_invoice and x.status = 'due'
    returning * into i;
  elsif p_action = 'refund' then
    update public.fee_invoices x set status = 'refunded', refunded_at = pg_catalog.now(), refund_note = p_text,
                                     updated_at = pg_catalog.now()
     where x.id = p_invoice and x.status = 'paid'
    returning * into i;
  end if;
  if i.id is null then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  return i;
end;
$$;

-- A payment notification for the guardian who paid (ux.md §11: payer only).
create or replace function app.notify_payer(p public.payments, p_kind text, p_data jsonb)
returns void
language sql volatile security definer
set search_path = ''
as $$
  insert into public.notifications(company_id, user_id, student_id, kind, data)
  select p.company_id, g.user_id, i.student_id, p_kind, p_data
    from public.guardians g join public.fee_invoices i on i.id = p.invoice_id
   where g.id = p.guardian_id and g.company_id = p.company_id
$$;

-- ============================================================= parent reads ===
create or replace function public.my_invoices()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
begin
  return (
    with mine as (
      select i.* from public.fee_invoices i
       where exists (select 1 from public.guardians g
                      where g.company_id = i.company_id and g.user_id = v_uid
                        and (g.id = i.guardian_id
                             or exists (select 1 from public.student_guardians sg
                                         where sg.company_id = i.company_id and sg.student_id = i.student_id
                                           and sg.guardian_id = g.id)))
    )
    select jsonb_build_object(
      'total_due_halalas', coalesce((select sum(m.amount_halalas) from mine m where m.status = 'due'), 0),
      'invoices', coalesce((
        select jsonb_agg(app.parent_invoice_json(m)
                         order by (m.status = 'due') desc, m.due_on nulls last, m.created_at desc)
          from (select * from mine m where m.status in ('due', 'canceled') order by m.created_at desc limit 100) m), '[]'::jsonb),
      'receipts', coalesce((
        select jsonb_agg(app.parent_invoice_json(m) order by m.paid_at desc)
          from (select * from mine m where m.status in ('paid', 'refunded') order by m.paid_at desc limit 100) m), '[]'::jsonb)));
end;
$$;

create or replace function public.my_invoice(p_invoice uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  i public.fee_invoices%rowtype;
  v_me uuid;
begin
  select * into i from public.fee_invoices x where x.id = p_invoice;
  v_me := app.my_guardian_for(i.company_id, i.student_id, i.guardian_id);
  if v_me is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return app.parent_invoice_json(i) || jsonb_build_object(
    -- an open payment of this guardian (the pay button continues it instead of opening another)
    'my_pending_payment', (select p.id from public.payments p
                            where p.invoice_id = i.id and p.status = 'pending' and p.guardian_id = v_me limit 1));
end;
$$;

-- The guardian starts paying. Amount and currency come from the invoice (R-70); refuses an invoice that
-- is not due (F-1); reuses this guardian's open payment instead of opening a second one; rate limited.
-- Returns the payment id only. The pay-create edge function then opens the Tap charge for it.
create or replace function public.create_payment(p_invoice uuid)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  i public.fee_invoices%rowtype;
  p public.payments%rowtype;
  v_me uuid;
  v_id uuid;
begin
  select * into i from public.fee_invoices x where x.id = p_invoice for update;
  v_me := app.my_guardian_for(i.company_id, i.student_id, i.guardian_id);
  if v_me is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform app.rate_limit('pay:' || v_uid, 10, interval '1 hour');
  if i.status <> 'due' then
    raise exception 'invoice_not_payable' using errcode = 'P0001';
  end if;
  select * into p from public.payments x where x.invoice_id = i.id and x.status = 'pending';
  if found then
    if p.guardian_id = v_me then
      return p.id;
    end if;
    raise exception 'payment_pending' using errcode = 'P0001';   -- another guardian is paying it now
  end if;
  insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, currency, created_by)
  values (i.company_id, i.id, v_me, i.amount_halalas, i.currency, v_uid)
  returning id into v_id;
  perform app.audit(i.company_id, 'payment.create', 'payment', v_id,
                    jsonb_build_object('invoice_id', i.id, 'amount_halalas', i.amount_halalas));
  return v_id;
end;
$$;

-- The return page polls this. The page itself never marks anything paid (R-75).
create or replace function public.my_payment(p_payment uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  p public.payments%rowtype;
  i public.fee_invoices%rowtype;
begin
  select * into p from public.payments x where x.id = p_payment;
  select * into i from public.fee_invoices x where x.id = p.invoice_id;
  if p.id is null or app.my_guardian_for(i.company_id, i.student_id, i.guardian_id) is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return jsonb_build_object(
    'payment_id', p.id, 'invoice_id', i.id, 'invoice_no', i.invoice_no, 'period', coalesce(i.period, i.title),
    'status', p.status, 'invoice_status', app.invoice_state(i), 'amount_halalas', p.amount_halalas,
    'paid_at', case when p.status = 'captured' then coalesce(i.paid_at, p.verified_at) end,
    'reference', case when p.status = 'captured' then coalesce(p.tap_reference, p.tap_charge_id) end,
    'created_at', p.created_at);
end;
$$;

-- ============================================================== owner reads ===
create or replace function app.owner_invoice_json(i public.fee_invoices)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', i.id, 'invoice_no', i.invoice_no, 'title', i.title, 'period', coalesce(i.period, i.title),
    'plan_id', i.plan_id, 'student_id', i.student_id, 'student_name', s.full_name,
    'school_name', sc.name, 'route_name', r.name,
    'subtotal_halalas', coalesce(i.subtotal_halalas, i.amount_halalas), 'discount_halalas', i.discount_halalas,
    'discount_reason', i.discount_reason, 'amount_halalas', i.amount_halalas,
    'status', app.invoice_state(i), 'due_on', i.due_on, 'paid_at', i.paid_at, 'created_at', i.created_at,
    'canceled_reason', i.canceled_reason, 'refund_note', i.refund_note,
    'guardians', (select count(*) from public.student_guardians sg where sg.student_id = i.student_id and sg.company_id = i.company_id),
    'needs_refund', exists (select 1 from public.payments p where p.invoice_id = i.id and p.needs_refund))
    from (select 1) one
    left join public.students s on s.id = i.student_id and s.company_id = i.company_id
    left join public.schools sc on sc.id = s.school_id and sc.company_id = i.company_id
    left join public.route_students rs on rs.student_id = i.student_id and rs.company_id = i.company_id
    left join public.routes r on r.id = rs.route_id and r.company_id = i.company_id
$$;

create or replace function public.owner_payments(p_company uuid, p_period text default null)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_period text := app.clean_text(p_period, 40);
begin
  perform app.require_manager(p_company);
  if v_period is null then
    select i.period into v_period from public.fee_invoices i
     where i.company_id = p_company and i.period is not null
     group by i.period order by max(i.created_at) desc limit 1;
  end if;
  return (
    with inv as (
      select i.*, app.invoice_state(i) as state from public.fee_invoices i
       where i.company_id = p_company and (v_period is null or coalesce(i.period, i.title) = v_period)
    )
    select jsonb_build_object(
      'company', app.company_json(p_company),
      'my_role', case when app.is_company_owner(p_company) then 'owner' else 'staff' end,
      'plans', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'id', f.id, 'name', f.name, 'school_id', f.school_id, 'school_name', sc.name,
                 'route_id', f.route_id, 'route_name', r.name, 'period', f.period,
                 'amount_halalas', f.amount_halalas, 'is_active', f.is_active,
                 'students', (select count(*) from public.students s
                               where s.company_id = p_company and s.status = 'active'
                                 and (f.school_id is null or s.school_id = f.school_id)
                                 and (f.route_id is null or exists (select 1 from public.route_students rs
                                                                     where rs.student_id = s.id and rs.route_id = f.route_id))))
               order by (not f.is_active), f.name)
          from public.fee_plans f
          left join public.schools sc on sc.id = f.school_id and sc.company_id = f.company_id
          left join public.routes r on r.id = f.route_id and r.company_id = f.company_id
         where f.company_id = p_company), '[]'::jsonb),
      'periods', coalesce((
        select jsonb_agg(jsonb_build_object('period', x.period, 'invoices', x.n) order by x.last desc)
          from (select coalesce(i.period, i.title) as period, count(*) as n, max(i.created_at) as last
                  from public.fee_invoices i where i.company_id = p_company
                 group by 1 order by 3 desc limit 24) x), '[]'::jsonb),
      'period', v_period,
      'totals', (select jsonb_build_object(
                   'count', count(*),
                   'due_count', count(*) filter (where state in ('due', 'pending')),
                   'due_halalas', coalesce(sum(amount_halalas) filter (where state in ('due', 'pending')), 0),
                   'overdue_count', count(*) filter (where state = 'overdue'),
                   'overdue_halalas', coalesce(sum(amount_halalas) filter (where state = 'overdue'), 0),
                   'paid_count', count(*) filter (where state = 'paid'),
                   'paid_halalas', coalesce(sum(amount_halalas) filter (where state = 'paid'), 0),
                   'refunded_count', count(*) filter (where state = 'refunded'),
                   'canceled_count', count(*) filter (where state = 'canceled'),
                   'needs_refund_count', (select count(*) from public.payments p
                                           where p.company_id = p_company and p.needs_refund
                                             and p.invoice_id in (select inv.id from inv)))
                   from inv),
      'invoices', coalesce((
        select jsonb_agg(app.owner_invoice_json(f) order by (x.state = 'overdue') desc, x.status = 'canceled', x.invoice_no desc)
          from (select inv.id, inv.state, inv.status, inv.invoice_no from inv order by inv.invoice_no desc limit 2000) x
          join public.fee_invoices f on f.id = x.id), '[]'::jsonb)));
end;
$$;

create or replace function public.owner_invoice(p_invoice uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  i public.fee_invoices%rowtype;
begin
  select * into i from public.fee_invoices x where x.id = p_invoice;
  perform app.require_manager(i.company_id);
  return app.owner_invoice_json(i) || jsonb_build_object(
    'lines', app.invoice_lines(i),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'status', p.status, 'amount_halalas', p.amount_halalas, 'created_at', p.created_at,
               'verified_at', p.verified_at, 'tap_charge_id', p.tap_charge_id, 'tap_reference', p.tap_reference,
               'tap_status', p.tap_status, 'needs_refund', p.needs_refund, 'payer_name', g.full_name)
             order by p.created_at desc)
        from public.payments p left join public.guardians g on g.id = p.guardian_id and g.company_id = p.company_id
       where p.invoice_id = i.id), '[]'::jsonb));
end;
$$;

-- ============================================================= owner writes ===
create or replace function public.save_fee_plan(p_company uuid, p_plan uuid, p_name text, p_school uuid, p_route uuid,
                                                p_period text, p_amount_halalas integer)
returns uuid
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_name text := app.clean_text(p_name, 60);
  v_id uuid;
begin
  perform app.require_owner(p_company);
  if p_plan is not null and not exists (select 1 from public.fee_plans f where f.id = p_plan and f.company_id = p_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_name is null or char_length(v_name) < 2 or p_period is null or p_period not in ('month', 'term')
     or p_amount_halalas is null or p_amount_halalas not between 100 and 10000000
     or (p_school is not null and p_route is not null)
     or (p_school is not null and not exists (select 1 from public.schools s where s.id = p_school and s.company_id = p_company))
     or (p_route is not null and not exists (select 1 from public.routes r where r.id = p_route and r.company_id = p_company)) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_plan is null then
    insert into public.fee_plans(company_id, name, school_id, route_id, period, amount_halalas)
    values (p_company, v_name, p_school, p_route, p_period, p_amount_halalas) returning id into v_id;
  else
    update public.fee_plans f set name = v_name, school_id = p_school, route_id = p_route, period = p_period,
                                  amount_halalas = p_amount_halalas, updated_at = pg_catalog.now()
     where f.id = p_plan returning id into v_id;
  end if;
  perform app.audit(p_company, 'fee_plan.save', 'fee_plan', v_id,
                    jsonb_build_object('amount_halalas', p_amount_halalas, 'period', p_period));
  return v_id;
end;
$$;

create or replace function public.set_fee_plan_active(p_plan uuid, p_active boolean)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  select f.company_id into v_company from public.fee_plans f where f.id = p_plan;
  perform app.require_owner(v_company);
  if p_active is null then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  update public.fee_plans f set is_active = p_active, updated_at = pg_catalog.now() where f.id = p_plan;
  perform app.audit(v_company, case when p_active then 'fee_plan.activate' else 'fee_plan.deactivate' end, 'fee_plan', p_plan);
end;
$$;

-- Issue the invoices of one period for every active child the plan covers. The amount is the plan's.
-- Children who already have a live invoice for that plan and period are skipped. Guardians are told.
create or replace function public.issue_invoices(p_company uuid, p_plan uuid, p_period text, p_due_on date)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_period text := app.clean_text(p_period, 40);
  f public.fee_plans%rowtype;
  r record;
  v_id uuid;
  v_created integer := 0;
  v_skipped integer := 0;
  v_notified integer := 0;
begin
  perform app.require_manager(p_company);
  select * into f from public.fee_plans x where x.id = p_plan and x.company_id = p_company;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not f.is_active or v_period is null or char_length(v_period) < 2 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_due_on is null or p_due_on < app.today_riyadh() or p_due_on > app.today_riyadh() + 180 then
    raise exception 'invalid_date' using errcode = 'P0001';
  end if;
  perform app.rate_limit('issue_invoices:' || v_uid, 30, interval '1 hour');

  for r in
    select s.id from public.students s
     where s.company_id = p_company and s.status = 'active'
       and (f.school_id is null or s.school_id = f.school_id)
       and (f.route_id is null or exists (select 1 from public.route_students rs
                                           where rs.student_id = s.id and rs.route_id = f.route_id and rs.company_id = p_company))
     order by s.full_name
  loop
    if exists (select 1 from public.fee_invoices i
                where i.student_id = r.id and i.plan_id = f.id and i.period = v_period and i.status <> 'canceled') then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    insert into public.fee_invoices(company_id, student_id, title, amount_halalas, subtotal_halalas, plan_id, period,
                                    due_on, issued_by)
    values (p_company, r.id, f.name, f.amount_halalas, f.amount_halalas, f.id, v_period, p_due_on, v_uid)
    returning id into v_id;
    v_created := v_created + 1;
    v_notified := v_notified + app.notify_guardians(p_company, r.id, null, 'invoice_issued',
                    jsonb_build_object('invoice_id', v_id, 'period', v_period, 'amount_halalas', f.amount_halalas,
                                       'due_on', p_due_on));
  end loop;
  perform app.audit(p_company, 'invoice.issue', 'fee_plan', f.id,
                    jsonb_build_object('period', v_period, 'created', v_created, 'skipped', v_skipped));
  return jsonb_build_object('created', v_created, 'skipped', v_skipped, 'notified', v_notified);
end;
$$;

-- An open Tap page (pending payment in the last 30 minutes) blocks changes to the amount or a cancel.
create or replace function app.invoice_has_open_payment(p_invoice uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from public.payments p
                  where p.invoice_id = p_invoice and p.status = 'pending'
                    and p.updated_at > pg_catalog.now() - interval '30 minutes')
$$;

create or replace function public.discount_invoice(p_invoice uuid, p_discount_halalas integer, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  i public.fee_invoices%rowtype;
  v_reason text := app.clean_text(p_reason, 120);
  v_before integer;
begin
  select * into i from public.fee_invoices x where x.id = p_invoice for update;
  perform app.require_owner(i.company_id);
  if i.status <> 'due' then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  if p_discount_halalas is null or p_discount_halalas < 0
     or (p_discount_halalas > 0 and (v_reason is null or char_length(v_reason) < 3)) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_discount_halalas >= coalesce(i.subtotal_halalas, i.amount_halalas) then
    raise exception 'discount_too_big' using errcode = 'P0001';     -- cancel the invoice instead
  end if;
  if app.invoice_has_open_payment(i.id) then
    raise exception 'payment_pending' using errcode = 'P0001';
  end if;
  v_before := i.amount_halalas;
  i := app.owner_change_invoice(i.id, 'discount', p_discount_halalas, v_reason);
  perform app.audit(i.company_id, 'invoice.discount', 'fee_invoice', i.id,
                    jsonb_build_object('before_halalas', v_before, 'discount_halalas', p_discount_halalas,
                                       'amount_halalas', i.amount_halalas, 'reason', v_reason));
  return app.owner_invoice_json(i);
end;
$$;

create or replace function public.cancel_invoice(p_invoice uuid, p_reason text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  i public.fee_invoices%rowtype;
  v_reason text := app.clean_text(p_reason, 120);
begin
  select * into i from public.fee_invoices x where x.id = p_invoice for update;
  perform app.require_owner(i.company_id);
  if i.status <> 'due' then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  if v_reason is null or char_length(v_reason) < 3 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if app.invoice_has_open_payment(i.id) then
    raise exception 'payment_pending' using errcode = 'P0001';
  end if;
  i := app.owner_change_invoice(i.id, 'cancel', null, v_reason);
  perform app.audit(i.company_id, 'invoice.cancel', 'fee_invoice', i.id, jsonb_build_object('reason', v_reason));
  return app.owner_invoice_json(i);
end;
$$;

-- The company refunded the parent in its Tap dashboard; this records it (status only, no money moves).
create or replace function public.mark_invoice_refunded(p_invoice uuid, p_note text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  i public.fee_invoices%rowtype;
  v_note text := app.clean_text(p_note, 200);
begin
  select * into i from public.fee_invoices x where x.id = p_invoice for update;
  perform app.require_owner(i.company_id);
  if i.status <> 'paid' then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  if v_note is null or char_length(v_note) < 3 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  i := app.owner_change_invoice(i.id, 'refund', null, v_note);
  perform app.audit(i.company_id, 'invoice.refund', 'fee_invoice', i.id, jsonb_build_object('note', v_note));
  return app.owner_invoice_json(i);
end;
$$;

-- ================================================== service_role (edge functions) ===
-- What pay-create needs to open a Tap charge, and what the webhook needs to find the company.
-- No child name goes to Tap (data minimisation): the description is the invoice number.
create or replace function public.pay_charge_context(p_payment uuid default null, p_charge_id text default null)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  p public.payments%rowtype;
begin
  if p_payment is not null then
    select * into p from public.payments x where x.id = p_payment;
  elsif p_charge_id is not null then
    select * into p from public.payments x where x.tap_charge_id = p_charge_id;
  end if;
  if p.id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  return (
    select jsonb_build_object(
      'payment_id', p.id, 'invoice_id', p.invoice_id, 'company_id', p.company_id, 'company_name', c.name,
      'amount_halalas', p.amount_halalas, 'currency', p.currency, 'status', p.status,
      'tap_charge_id', p.tap_charge_id, 'invoice_no', i.invoice_no, 'invoice_status', i.status,
      'payer_user_id', g.user_id, 'payer_name', g.full_name,
      'payer_phone', coalesce(g.phone, app.normalize_sa_phone(u.phone)))
      from public.fee_invoices i
      join public.companies c on c.id = p.company_id
      join public.guardians g on g.id = p.guardian_id and g.company_id = p.company_id
      left join auth.users u on u.id = g.user_id
     where i.id = p.invoice_id);
end;
$$;

-- The company's own Tap secret key (Vault 'tap_secret_<company_id>'). service_role only.
create or replace function public.pay_tap_secret(p_company uuid)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  k text;
begin
  select ds.decrypted_secret into k from vault.decrypted_secrets ds
   where ds.name = 'tap_secret_' || p_company::text limit 1;
  if k is null or k = '' then
    raise exception 'tap_key_missing' using errcode = 'P0001';
  end if;
  return k;
end;
$$;

-- Remember which Tap charge belongs to a payment (once; never changed afterwards).
create or replace function public.attach_tap_charge(p_payment uuid, p_charge_id text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  p public.payments%rowtype;
begin
  select * into p from public.payments x where x.id = p_payment for update;
  if p.id is null or p_charge_id is null or p_charge_id !~ '^chg_[A-Za-z0-9_]{4,96}$' then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if p.tap_charge_id = p_charge_id then
    return;
  end if;
  if p.tap_charge_id is not null or p.status <> 'pending' then
    raise exception 'charge_mismatch' using errcode = 'P0001';
  end if;
  update public.payments x set tap_charge_id = p_charge_id, tap_status = 'INITIATED', updated_at = pg_catalog.now()
   where x.id = p.id;
end;
$$;

-- The ONLY way a payment becomes captured and an invoice paid. Called by the edge functions with the
-- charge as RE-FETCHED from Tap (GET /v2/charges/{id}), never with a webhook body or a redirect.
-- Checks: charge id, amount, currency, metadata.payment_id / invoice_id / company_id all match our row.
-- Idempotent: the same answer again changes nothing. A capture for an invoice that is no longer due
-- (paid by another payment, canceled, discounted meanwhile) is kept as needs_refund for the owner.
create or replace function public.confirm_tap_charge(p_payment uuid, p_charge_id text, p_status text,
                                                     p_amount_halalas integer, p_currency text, p_metadata jsonb,
                                                     p_reference text default null)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.now();
  p public.payments%rowtype;
  i public.fee_invoices%rowtype;
  v_tap text := pg_catalog.upper(coalesce(p_status, ''));
  v_new text;
  v_ref text := app.clean_text(p_reference, 80);
begin
  select * into p from public.payments x where x.id = p_payment for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if p_charge_id is null or p_charge_id !~ '^chg_[A-Za-z0-9_]{4,96}$'
     or (p.tap_charge_id is not null and p.tap_charge_id <> p_charge_id)
     or coalesce(p_metadata->>'payment_id', '') <> p.id::text
     or coalesce(p_metadata->>'invoice_id', '') <> p.invoice_id::text
     or coalesce(p_metadata->>'company_id', '') <> p.company_id::text
     or p_amount_halalas is distinct from p.amount_halalas
     or pg_catalog.upper(coalesce(p_currency, '')) <> p.currency then
    perform app.audit(p.company_id, 'payment.mismatch', 'payment', p.id,
                      jsonb_build_object('charge_id', p_charge_id, 'amount_halalas', p_amount_halalas,
                                         'currency', p_currency, 'tap_status', v_tap));
    return jsonb_build_object('ok', false, 'error', 'charge_mismatch', 'payment_id', p.id);
  end if;

  v_new := case
    when v_tap = 'CAPTURED' then 'captured'
    when v_tap in ('FAILED', 'DECLINED', 'RESTRICTED', 'TIMEDOUT', 'VOID') then 'failed'
    when v_tap in ('CANCELLED', 'ABANDONED') then 'canceled'
    else 'pending' end;                          -- INITIATED, IN_PROGRESS, UNKNOWN, AUTHORIZED ...

  select * into i from public.fee_invoices x where x.id = p.invoice_id for update;

  if p.status = 'captured' or (v_new = 'pending' and p.status = 'pending') or (v_new = p.status) then
    -- nothing new (replays, or Tap still working on it); remember the charge id and Tap status
    update public.payments x set tap_charge_id = coalesce(x.tap_charge_id, p_charge_id),
                                 tap_status = case when p.status = 'captured' then x.tap_status else v_tap end,
                                 updated_at = case when v_new = 'pending' then x.updated_at else v_now end
     where x.id = p.id;
    return jsonb_build_object('ok', true, 'changed', false, 'payment_id', p.id, 'status', p.status,
                              'invoice_status', i.status);
  end if;

  if v_new = 'pending' then
    -- e.g. a late INITIATED after we saw a failure: keep our final answer
    return jsonb_build_object('ok', true, 'changed', false, 'payment_id', p.id, 'status', p.status,
                              'invoice_status', i.status);
  end if;

  if v_new = 'captured' then
    if i.status <> 'due' or i.amount_halalas <> p.amount_halalas then
      update public.payments x set tap_charge_id = coalesce(x.tap_charge_id, p_charge_id), tap_status = v_tap,
                                   tap_reference = coalesce(v_ref, x.tap_reference), needs_refund = true,
                                   updated_at = v_now
       where x.id = p.id;
      perform app.audit(p.company_id, 'payment.needs_refund', 'payment', p.id,
                        jsonb_build_object('invoice_id', i.id, 'invoice_status', i.status, 'charge_id', p_charge_id));
      return jsonb_build_object('ok', true, 'changed', true, 'payment_id', p.id, 'status', p.status,
                                'invoice_status', i.status, 'needs_refund', true);
    end if;
    update public.payments x set status = 'captured', tap_charge_id = coalesce(x.tap_charge_id, p_charge_id),
                                 tap_status = v_tap, tap_reference = v_ref, verified_at = v_now, updated_at = v_now
     where x.id = p.id;
    update public.fee_invoices x set status = 'paid', paid_at = v_now, updated_at = v_now where x.id = i.id;
    select * into p from public.payments x where x.id = p_payment;
    perform app.notify_payer(p, 'payment_confirmed',
                             jsonb_build_object('invoice_id', i.id, 'period', coalesce(i.period, i.title),
                                                'amount_halalas', p.amount_halalas));
    perform app.audit(p.company_id, 'payment.captured', 'payment', p.id,
                      jsonb_build_object('invoice_id', i.id, 'amount_halalas', p.amount_halalas, 'charge_id', p_charge_id));
    return jsonb_build_object('ok', true, 'changed', true, 'payment_id', p.id, 'status', 'captured',
                              'invoice_status', 'paid');
  end if;

  -- failed / canceled
  update public.payments x set status = v_new, tap_charge_id = coalesce(x.tap_charge_id, p_charge_id),
                               tap_status = v_tap, updated_at = v_now
   where x.id = p.id;
  if v_new = 'failed' and p.status = 'pending' then
    select * into p from public.payments x where x.id = p_payment;
    perform app.notify_payer(p, 'payment_failed',
                             jsonb_build_object('invoice_id', i.id, 'period', coalesce(i.period, i.title)));
  end if;
  perform app.audit(p.company_id, 'payment.' || v_new, 'payment', p.id,
                    jsonb_build_object('invoice_id', i.id, 'tap_status', v_tap, 'charge_id', p_charge_id));
  return jsonb_build_object('ok', true, 'changed', true, 'payment_id', p.id, 'status', v_new, 'invoice_status', i.status);
end;
$$;

-- ================================================================== grants ===
revoke all on function
  app.check_payment(), app.invoice_state(public.fee_invoices), app.invoice_lines(public.fee_invoices),
  app.parent_invoice_json(public.fee_invoices), app.my_guardian_for(uuid, uuid, uuid),
  app.owner_change_invoice(uuid, text, integer, text), app.notify_payer(public.payments, text, jsonb),
  app.owner_invoice_json(public.fee_invoices), app.invoice_has_open_payment(uuid)
from public, anon, authenticated;

revoke all on function
  public.my_invoices(), public.my_invoice(uuid), public.create_payment(uuid), public.my_payment(uuid),
  public.owner_payments(uuid, text), public.owner_invoice(uuid),
  public.save_fee_plan(uuid, uuid, text, uuid, uuid, text, integer), public.set_fee_plan_active(uuid, boolean),
  public.issue_invoices(uuid, uuid, text, date), public.discount_invoice(uuid, integer, text),
  public.cancel_invoice(uuid, text), public.mark_invoice_refunded(uuid, text)
from public, anon;
grant execute on function
  public.my_invoices(), public.my_invoice(uuid), public.create_payment(uuid), public.my_payment(uuid),
  public.owner_payments(uuid, text), public.owner_invoice(uuid),
  public.save_fee_plan(uuid, uuid, text, uuid, uuid, text, integer), public.set_fee_plan_active(uuid, boolean),
  public.issue_invoices(uuid, uuid, text, date), public.discount_invoice(uuid, integer, text),
  public.cancel_invoice(uuid, text), public.mark_invoice_refunded(uuid, text)
to authenticated;

-- edge functions only (service_role key, server side)
revoke all on function
  public.pay_charge_context(uuid, text), public.pay_tap_secret(uuid), public.attach_tap_charge(uuid, text),
  public.confirm_tap_charge(uuid, text, text, integer, text, jsonb, text)
from public, anon, authenticated;
grant execute on function
  public.pay_charge_context(uuid, text), public.pay_tap_secret(uuid), public.attach_tap_charge(uuid, text),
  public.confirm_tap_charge(uuid, text, text, integer, text, jsonb, text)
to service_role;
