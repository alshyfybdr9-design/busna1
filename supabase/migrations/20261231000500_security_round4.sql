-- Security round 4 (docs/security.md §7 Round 4): P4-10, P5-1, P5-2, P5-3, P5-4, P5-5.
-- New migration; the functions below replace the earlier versions (same signatures, same grants).

-- ============================================================ P5-2 push host allowlist ===
-- Only the browsers' push services: https, no IP literal, no port, no userinfo. Used by the table check,
-- save_push_subscription and (again) by sendPush in the edge function.
create or replace function app.push_endpoint_ok(p text)
returns boolean
language sql immutable
set search_path = ''
as $$
  select p is not null and char_length(p) <= 1000
     and p ~ '^https://(fcm\.googleapis\.com|[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+(\.[a-z0-9-]+)*\.notify\.windows\.com)/[^\s]*$'
$$;

delete from public.push_subscriptions ps where not app.push_endpoint_ok(ps.endpoint);
alter table public.push_subscriptions drop constraint if exists push_subscriptions_endpoint_check;
alter table public.push_subscriptions add constraint push_subscriptions_endpoint_check check (app.push_endpoint_ok(endpoint));

create or replace function public.save_push_subscription(p_endpoint text, p_key text, p_auth text, p_user_agent text default null)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  n integer;
begin
  if not app.push_endpoint_ok(p_endpoint)
     or p_key is null or p_key !~ '^[A-Za-z0-9_-]{80,100}={0,2}$'
     or p_auth is null or p_auth !~ '^[A-Za-z0-9_-]{16,32}={0,2}$' then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  perform app.rate_limit('push_sub:' || v_uid, 30, interval '1 hour');
  delete from public.push_subscriptions ps
   where ps.endpoint = p_endpoint and (ps.user_id <> v_uid or ps.company_id not in (select app.my_companies()));
  insert into public.push_subscriptions(company_id, user_id, endpoint, p256dh, auth, user_agent)
  select co, v_uid, p_endpoint, p_key, p_auth, app.clean_text(p_user_agent, 200) from app.my_companies() co
  on conflict (company_id, endpoint) do update
     set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
         user_agent = excluded.user_agent, updated_at = pg_catalog.now();
  get diagnostics n = row_count;
  return jsonb_build_object('ok', true, 'companies', n);
end;
$$;


-- ============================================================ P5-5 message characters ===
create or replace function app.message_text(p text)
returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  v text := coalesce(p, '');
begin
  v := pg_catalog.regexp_replace(v, '<[^>]*>', '', 'g');                                 -- no HTML
  v := pg_catalog.regexp_replace(v, '[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029\uFEFF]', '', 'g');
  v := pg_catalog.regexp_replace(v, '\r\n?', E'\n', 'g');
  v := pg_catalog.regexp_replace(v, E'\n{4,}', E'\n\n\n', 'g');
  v := pg_catalog.btrim(v, E' \n\t');
  if v = '' then
    return null;
  end if;
  if pg_catalog.char_length(v) > 2000 then
    raise exception 'message_too_long' using errcode = 'P0001';
  end if;
  return v;
end;
$$;


-- ============================================================ P4-10 discount floor ===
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
  -- P4-10: what is left must be at least 1.00 SAR (Tap's minimum). A full waiver is cancel_invoice.
  if coalesce(i.subtotal_halalas, i.amount_halalas) - p_discount_halalas < 100 then
    raise exception 'discount_too_big' using errcode = 'P0001';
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


-- ============================================================ P5-3 live mode, fail closed ===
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
     -- P5-3: fail closed. A live company needs live_mode = true from Tap; a test company refuses a live charge
     or (v_live and p_live_mode is distinct from true)
     or (not v_live and p_live_mode is true) then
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


-- ============================================================ P5-1 / P5-4 retention ===
-- P5-1: an archived child's medical note is deleted 30 days after archiving (the 30 days allow an undo).
-- Audit without text.
create or replace function app.purge_medical_notes(p_days integer default 30)
returns integer language plpgsql volatile security definer set search_path = ''
as $$
declare
  r record;
  n integer := 0;
begin
  for r in
    update public.students s set medical_notes_enc = null
     where s.status = 'inactive' and s.medical_notes_enc is not null
       and s.updated_at < pg_catalog.now() - pg_catalog.make_interval(days => p_days)
    returning s.id, s.company_id
  loop
    perform app.audit(r.company_id, 'medical.purged', 'student', r.id, jsonb_build_object('reason', 'archived', 'days', p_days));
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- P5-4: trips older than 400 days go, with their handover records (trip_students: receiver names and
-- times), alerts, events, positions and notifications (all ON DELETE CASCADE from trips).
create or replace function app.purge_trips(p_days integer default 400)
returns integer language plpgsql volatile security definer set search_path = ''
as $$
declare n integer;
begin
  delete from public.trips t
   where t.service_date < app.today_riyadh() - p_days
     and t.status not in ('in_progress', 'blocked');
  get diagnostics n = row_count;
  return n;
end;
$$;

create or replace function app.retention()
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
begin
  return jsonb_build_object(
    'positions', app.purge_positions(),
    'rate_limits', app.purge_rate_limits(),
    'trip_events', app.purge_trip_events(),
    'messages', app.purge_messages(),
    'notifications', app.purge_notifications(),
    'audit', app.purge_audit(),
    'invites', app.purge_invites(),
    'push_subscriptions', app.purge_push_subscriptions(),
    'trips', app.purge_trips(),
    'medical_notes', app.purge_medical_notes());
end;
$$;


-- ================================================================== grants ===
revoke all on function app.push_endpoint_ok(text), app.purge_medical_notes(integer), app.purge_trips(integer), app.retention()
  from public, anon, authenticated;
revoke all on function app.message_text(text) from public, anon, authenticated;
revoke all on function public.save_push_subscription(text, text, text, text) from public, anon;
grant execute on function public.save_push_subscription(text, text, text, text) to authenticated;
revoke all on function public.discount_invoice(uuid, integer, text) from public, anon;
grant execute on function public.discount_invoice(uuid, integer, text) to authenticated;
revoke all on function public.confirm_tap_charge(uuid, text, text, integer, text, jsonb, text, boolean) from public, anon, authenticated;
grant execute on function public.confirm_tap_charge(uuid, text, text, integer, text, jsonb, text, boolean) to service_role;
