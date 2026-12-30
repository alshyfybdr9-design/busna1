-- 20261231 0400 payments, security round 3 (docs/security.md §7, P4-1..P4-9).
--   P4-1 a discount never leaves the parent paying the old amount: an open payment for another amount is
--        never reused; create_payment opens one for the current amount (the stale one is settled or
--        expired by the server, never by the client). pay-create checks payment amount = invoice amount.
--   P4-2 a capture that cannot settle its invoice gets the final status 'refund_due' (not 'pending'), so it
--        blocks nothing; the owner records the refund with mark_payment_refunded (audited, separate table).
--   P4-3 pay-create claims the payment (opening_until) before calling Tap; a second call waits for the
--        charge and returns the same page.
--   P4-4 pay_due_rechecks(): pending payments with a charge older than 5 min are re-fetched from Tap by the
--        pay-reconcile edge function (pg_cron every 10 min, app.schedule_jobs in 0300).
--   P4-5 pay_status_check(): pay-status is rate limited per user; Tap is asked at most every 10 s per payment.
--   P4-6 companies.tap_live_mode: a charge whose live_mode differs is refused; a key of the other mode is
--        refused by pay_tap_secret.
--   P4-7 a payment that never reached Tap stops blocking after 10 min and is expired after 30 min.
--   P4-9 invoice numbers count per company.
--   P4-10 (minimum amount after a discount) is NOT done here: tests/security/13 still asserts the old rule.

-- ====================================================================== schema ===
alter table public.companies
  add column tap_live_mode   boolean not null default true,     -- false only for a company testing with sk_test_ keys
  add column last_invoice_no integer not null default 1000;

alter table public.payments drop constraint payments_status_check;
alter table public.payments add constraint payments_status_check
  check (status in ('pending', 'captured', 'failed', 'canceled', 'refund_due'));
alter table public.payments
  add column opening_until   timestamptz,     -- pay-create is opening a Tap charge for it (P4-3)
  add column last_checked_at timestamptz;     -- last server re-fetch from Tap (P4-4)
update public.payments set status = 'refund_due' where status = 'pending' and needs_refund;

-- one open payment per guardian and amount; create_payment (invoice row locked) keeps it to one LIVE
-- payment per invoice, so a co-guardian is told payment_pending while a Tap page may be open
drop index public.payments_one_pending_uq;
create unique index payments_one_pending_uq on public.payments(invoice_id, guardian_id, amount_halalas) where status = 'pending';
create index payments_recheck_idx on public.payments(updated_at) where status = 'pending';

-- The owner refunded a refund_due payment in the Tap dashboard (record only; no money moves here).
alter table public.payments add constraint payments_company_id_uq unique (company_id, id);   -- composite FK target
create table public.payment_refunds (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null,
  payment_id  uuid not null unique,
  note        text not null check (char_length(note) between 3 and 200),
  created_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  foreign key (company_id, payment_id) references public.payments(company_id, id) on delete cascade
);
alter table public.payment_refunds enable row level security;
create policy payment_refunds_read on public.payment_refunds for select to authenticated
  using (app.is_company_manager(company_id));
grant select on public.payment_refunds to authenticated;
grant all on public.payment_refunds to service_role;

-- ------------------------------------------------------- per-company invoice numbers (P4-9)
update public.companies c set last_invoice_no = greatest(1000, coalesce((select max(i.invoice_no) from public.fee_invoices i
                                                                          where i.company_id = c.id), 1000));
alter table public.fee_invoices drop constraint fee_invoices_no_uq;
alter table public.fee_invoices add constraint fee_invoices_no_uq unique (company_id, invoice_no);
alter table public.fee_invoices alter column invoice_no drop default;

create or replace function app.next_invoice_no()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- the row lock on the company serialises numbering within one company
  update public.companies c set last_invoice_no = c.last_invoice_no + 1 where c.id = new.company_id
  returning c.last_invoice_no into new.invoice_no;
  return new;
end;
$$;
create trigger fee_invoices_number before insert on public.fee_invoices
  for each row execute function app.next_invoice_no();

-- ===================================================================== helpers ===
-- Can this pending payment still turn into a Tap page someone is paying? (P4-7)
create or replace function app.payment_is_live(p public.payments, p_invoice_amount integer)
returns boolean
language sql stable
set search_path = ''
as $$
  select p.status = 'pending' and (
    (p.tap_charge_id is not null and p.updated_at > pg_catalog.now() - interval '30 minutes')
    -- without a charge it can still get one only for the invoice's current amount (attach_tap_charge)
    or (p.tap_charge_id is null and p.amount_halalas = p_invoice_amount
        and (p.opening_until > pg_catalog.now() or p.created_at > pg_catalog.now() - interval '10 minutes')))
$$;

-- Discount / cancel wait while a Tap page may be open (charge attached and recent, or being opened).
create or replace function app.invoice_has_open_payment(p_invoice uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from public.payments p
                  where p.invoice_id = p_invoice and p.status = 'pending'
                    and ((p.tap_charge_id is not null and p.updated_at > pg_catalog.now() - interval '30 minutes')
                         or p.opening_until > pg_catalog.now()))
$$;

-- =================================================================== parent ===
-- The guardian starts paying. Amount and currency come from the invoice (R-70); refuses an invoice that
-- is not due (F-1); reuses this guardian's open payment FOR THE CURRENT AMOUNT (P4-1); refuses while a
-- co-guardian's payment is live; ignores dead ones (P4-7). Returns the payment id only.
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
  -- my own open payment for this amount: continue it (pay-create re-checks it with Tap)
  select * into p from public.payments x
   where x.invoice_id = i.id and x.status = 'pending' and x.guardian_id = v_me and x.amount_halalas = i.amount_halalas;
  if found then
    return p.id;
  end if;
  -- anyone's payment that may still be paid at Tap: wait (a stale amount ends as refund_due if captured)
  if exists (select 1 from public.payments x where x.invoice_id = i.id and app.payment_is_live(x, i.amount_halalas)) then
    raise exception 'payment_pending' using errcode = 'P0001';
  end if;
  insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, currency, created_by)
  values (i.company_id, i.id, v_me, i.amount_halalas, i.currency, v_uid)
  returning id into v_id;
  perform app.audit(i.company_id, 'payment.create', 'payment', v_id,
                    jsonb_build_object('invoice_id', i.id, 'amount_halalas', i.amount_halalas));
  return v_id;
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
    'my_pending_payment', (select p.id from public.payments p
                            where p.invoice_id = i.id and p.status = 'pending' and p.guardian_id = v_me
                              and p.amount_halalas = i.amount_halalas limit 1));
end;
$$;

-- pay-status asks this (as the parent) before re-fetching from Tap (P4-5): 60 checks per 10 min per user,
-- and Tap at most once per 10 s per payment. True = ask Tap now.
create or replace function public.pay_status_check(p_payment uuid)
returns boolean
language plpgsql volatile security definer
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

-- ==================================================================== owner ===
create or replace function app.payment_refund_open(p public.payments)
returns boolean
language sql stable security definer
set search_path = ''
as $$ select p.needs_refund and not exists (select 1 from public.payment_refunds r where r.payment_id = p.id) $$;

-- The owner refunded a refund_due payment from the Tap dashboard; this records it. Audited.
create or replace function public.mark_payment_refunded(p_payment uuid, p_note text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  p public.payments%rowtype;
  v_note text := app.clean_text(p_note, 200);
begin
  select * into p from public.payments x where x.id = p_payment for update;
  perform app.require_owner(p.company_id);
  if not p.needs_refund or exists (select 1 from public.payment_refunds r where r.payment_id = p.id) then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  if v_note is null or char_length(v_note) < 3 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  insert into public.payment_refunds(company_id, payment_id, note, created_by) values (p.company_id, p.id, v_note, auth.uid());
  perform app.audit(p.company_id, 'payment.refund', 'payment', p.id,
                    jsonb_build_object('invoice_id', p.invoice_id, 'amount_halalas', p.amount_halalas, 'note', v_note));
  return jsonb_build_object('payment_id', p.id, 'refunded', true);
end;
$$;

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
    'needs_refund', exists (select 1 from public.payments p where p.invoice_id = i.id and app.payment_refund_open(p)))
    from (select 1) one
    left join public.students s on s.id = i.student_id and s.company_id = i.company_id
    left join public.schools sc on sc.id = s.school_id and sc.company_id = i.company_id
    left join public.route_students rs on rs.student_id = i.student_id and rs.company_id = i.company_id
    left join public.routes r on r.id = rs.route_id and r.company_id = i.company_id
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
               'tap_status', p.tap_status, 'needs_refund', app.payment_refund_open(p), 'payer_name', g.full_name,
               'refunded_at', rf.created_at, 'refund_note', rf.note)
             order by p.created_at desc)
        from public.payments p
        left join public.guardians g on g.id = p.guardian_id and g.company_id = p.company_id
        left join public.payment_refunds rf on rf.payment_id = p.id
       where p.invoice_id = i.id), '[]'::jsonb));
end;
$$;

-- owner_payments: needs_refund_count counts only refunds not yet recorded (otherwise as in 0200)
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
                                           where p.company_id = p_company and app.payment_refund_open(p)
                                             and p.invoice_id in (select inv.id from inv)))
                   from inv),
      'invoices', coalesce((
        select jsonb_agg(app.owner_invoice_json(f) order by (x.state = 'overdue') desc, x.status = 'canceled', x.invoice_no desc)
          from (select inv.id, inv.state, inv.status, inv.invoice_no from inv order by inv.invoice_no desc limit 2000) x
          join public.fee_invoices f on f.id = x.id), '[]'::jsonb)));
end;
$$;

-- ============================================================= service_role ===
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
      'invoice_amount_halalas', i.amount_halalas, 'live_mode', c.tap_live_mode,
      'payer_user_id', g.user_id, 'payer_name', g.full_name,
      'payer_phone', coalesce(g.phone, app.normalize_sa_phone(u.phone)))
      from public.fee_invoices i
      join public.companies c on c.id = p.company_id
      join public.guardians g on g.id = p.guardian_id and g.company_id = p.company_id
      left join auth.users u on u.id = g.user_id
     where i.id = p.invoice_id);
end;
$$;

-- The company's own Tap secret key. A key of the other mode (sk_test_ for a live company, sk_live_ for
-- a test company) is refused (P4-6).
create or replace function public.pay_tap_secret(p_company uuid)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  k text;
  v_live boolean;
begin
  select ds.decrypted_secret into k from vault.decrypted_secrets ds
   where ds.name = 'tap_secret_' || p_company::text limit 1;
  if k is null or k = '' then
    raise exception 'tap_key_missing' using errcode = 'P0001';
  end if;
  select c.tap_live_mode into v_live from public.companies c where c.id = p_company;
  if (v_live and k like 'sk\_test\_%') or (not v_live and k like 'sk\_live\_%') then
    raise exception 'tap_key_mode' using errcode = 'P0001';
  end if;
  return k;
end;
$$;

-- pay-create claims a payment before calling Tap (P4-3). True = this caller opens the charge.
create or replace function public.pay_claim_charge(p_payment uuid)
returns boolean
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  n integer;
begin
  update public.payments x set opening_until = pg_catalog.now() + interval '20 seconds'
   where x.id = p_payment and x.status = 'pending' and x.tap_charge_id is null
     and (x.opening_until is null or x.opening_until < pg_catalog.now());
  get diagnostics n = row_count;
  return n = 1;
end;
$$;

-- Remember which Tap charge belongs to a payment (once). Only for a payment of the invoice's current
-- amount on a due invoice (P4-1).
create or replace function public.attach_tap_charge(p_payment uuid, p_charge_id text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  p public.payments%rowtype;
  i public.fee_invoices%rowtype;
begin
  select * into p from public.payments x where x.id = p_payment for update;
  if p.id is null or p_charge_id is null or p_charge_id !~ '^chg_[A-Za-z0-9_]{4,96}$' then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if p.tap_charge_id = p_charge_id then
    return;
  end if;
  select * into i from public.fee_invoices x where x.id = p.invoice_id;
  if p.tap_charge_id is not null or p.status <> 'pending' or i.status <> 'due' or i.amount_halalas <> p.amount_halalas then
    raise exception 'charge_mismatch' using errcode = 'P0001';
  end if;
  update public.payments x set tap_charge_id = p_charge_id, tap_status = 'INITIATED', opening_until = null,
                               updated_at = pg_catalog.now()
   where x.id = p.id;
end;
$$;

-- Server-side reconciliation (P4-4, P4-7), called by the pay-reconcile edge function. Expires payments
-- that never reached Tap (30 min) and returns pending payments with a charge older than 5 minutes,
-- each at most every 10 minutes, for a re-fetch from Tap (then confirm_tap_charge).
create or replace function public.pay_due_rechecks(p_limit integer default 50)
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
    update public.payments x set status = 'canceled', updated_at = v_now
     where x.status = 'pending' and x.tap_charge_id is null and x.created_at < v_now - interval '30 minutes'
       and (x.opening_until is null or x.opening_until < v_now)
    returning x.id, x.company_id, x.invoice_id
  loop
    v_expired := v_expired + 1;
    perform app.audit(r.company_id, 'payment.expired', 'payment', r.id, jsonb_build_object('invoice_id', r.invoice_id));
  end loop;

  with due as (
    select x.id from public.payments x
     where x.status = 'pending' and x.tap_charge_id is not null and x.updated_at < v_now - interval '5 minutes'
       and (x.last_checked_at is null or x.last_checked_at < v_now - interval '10 minutes')
     order by x.last_checked_at nulls first, x.updated_at
     limit greatest(1, least(coalesce(p_limit, 50), 200))
     for update skip locked
  ), marked as (
    update public.payments x set last_checked_at = v_now from due where x.id = due.id
    returning x.id, x.company_id, x.tap_charge_id, x.created_at
  )
  select coalesce(jsonb_agg(jsonb_build_object('payment_id', m.id, 'company_id', m.company_id,
                                               'tap_charge_id', m.tap_charge_id,
                                               'stuck', m.created_at < v_now - interval '1 hour')), '[]'::jsonb)
    into v_out from marked m;
  return jsonb_build_object('expired', v_expired, 'payments', v_out);
end;
$$;

-- The ONLY way a payment becomes captured and an invoice paid (re-fetched charge only). Round 3:
--   * a capture that cannot settle its invoice ends as 'refund_due' (final; blocks nothing) (P4-2)
--   * a charge whose live_mode differs from the company's mode is refused (P4-6)
drop function public.confirm_tap_charge(uuid, text, text, integer, text, jsonb, text);
create or replace function public.confirm_tap_charge(p_payment uuid, p_charge_id text, p_status text,
                                                     p_amount_halalas integer, p_currency text, p_metadata jsonb,
                                                     p_reference text default null, p_live_mode boolean default null)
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
  v_live boolean;
begin
  select * into p from public.payments x where x.id = p_payment for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  select c.tap_live_mode into v_live from public.companies c where c.id = p.company_id;
  if p_charge_id is null or p_charge_id !~ '^chg_[A-Za-z0-9_]{4,96}$'
     or (p.tap_charge_id is not null and p.tap_charge_id <> p_charge_id)
     or coalesce(p_metadata->>'payment_id', '') <> p.id::text
     or coalesce(p_metadata->>'invoice_id', '') <> p.invoice_id::text
     or coalesce(p_metadata->>'company_id', '') <> p.company_id::text
     or p_amount_halalas is distinct from p.amount_halalas
     or pg_catalog.upper(coalesce(p_currency, '')) <> p.currency
     or (p_live_mode is not null and p_live_mode <> v_live) then
    perform app.audit(p.company_id, 'payment.mismatch', 'payment', p.id,
                      jsonb_build_object('charge_id', p_charge_id, 'amount_halalas', p_amount_halalas,
                                         'currency', p_currency, 'tap_status', v_tap, 'live_mode', p_live_mode));
    return jsonb_build_object('ok', false, 'error', 'charge_mismatch', 'payment_id', p.id);
  end if;

  v_new := case
    when v_tap = 'CAPTURED' then 'captured'
    when v_tap in ('FAILED', 'DECLINED', 'RESTRICTED', 'TIMEDOUT', 'VOID') then 'failed'
    when v_tap in ('CANCELLED', 'ABANDONED') then 'canceled'
    else 'pending' end;                          -- INITIATED, IN_PROGRESS, UNKNOWN, AUTHORIZED ...

  select * into i from public.fee_invoices x where x.id = p.invoice_id for update;

  if p.status in ('captured', 'refund_due') or (v_new = 'pending' and p.status = 'pending') or (v_new = p.status) then
    -- nothing new (replays, or Tap still working on it); remember the charge id and Tap status
    update public.payments x set tap_charge_id = coalesce(x.tap_charge_id, p_charge_id),
                                 tap_status = case when p.status in ('captured', 'refund_due') then x.tap_status else v_tap end,
                                 updated_at = case when v_new = 'pending' then x.updated_at else v_now end
     where x.id = p.id;
    return jsonb_build_object('ok', true, 'changed', false, 'payment_id', p.id, 'status', p.status,
                              'invoice_status', i.status);
  end if;

  if v_new = 'pending' then
    return jsonb_build_object('ok', true, 'changed', false, 'payment_id', p.id, 'status', p.status,
                              'invoice_status', i.status);
  end if;

  if v_new = 'captured' then
    if i.status <> 'due' or i.amount_halalas <> p.amount_halalas then
      -- Tap took the money but this invoice cannot take it (paid by another payment, canceled, amount
      -- changed): final 'refund_due' for the owner; the invoice stays as it is and nobody is blocked
      update public.payments x set status = 'refund_due', tap_charge_id = coalesce(x.tap_charge_id, p_charge_id),
                                   tap_status = v_tap, tap_reference = coalesce(v_ref, x.tap_reference),
                                   needs_refund = true, verified_at = v_now, updated_at = v_now
       where x.id = p.id;
      perform app.audit(p.company_id, 'payment.needs_refund', 'payment', p.id,
                        jsonb_build_object('invoice_id', i.id, 'invoice_status', i.status, 'charge_id', p_charge_id,
                                           'amount_halalas', p.amount_halalas, 'invoice_amount_halalas', i.amount_halalas));
      return jsonb_build_object('ok', true, 'changed', true, 'payment_id', p.id, 'status', 'refund_due',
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

-- ==================================================================== grants ===
revoke all on function app.next_invoice_no(), app.payment_is_live(public.payments, integer), app.payment_refund_open(public.payments)
  from public, anon, authenticated;

revoke all on function public.pay_status_check(uuid), public.mark_payment_refunded(uuid, text) from public, anon;
grant execute on function public.pay_status_check(uuid), public.mark_payment_refunded(uuid, text) to authenticated;

revoke all on function
  public.confirm_tap_charge(uuid, text, text, integer, text, jsonb, text, boolean),
  public.pay_claim_charge(uuid), public.pay_due_rechecks(integer)
from public, anon, authenticated;
grant execute on function
  public.confirm_tap_charge(uuid, text, text, integer, text, jsonb, text, boolean),
  public.pay_claim_charge(uuid), public.pay_due_rechecks(integer)
to service_role;
