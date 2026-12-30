-- Stage 8 (owner review, v2):
--  1. Drop the parent «طلب إضافة طالب» feature (§4.6): functions + table. approve_student back to its stage-2 body.
--  2. Per-child subscription chosen by the parent: students.paid_until, subscribe_child() builds a due invoice
--     from an applicable active package (fee plan) on the server; the existing verified Tap pipeline
--     (create_payment → pay-create → confirm_tap_charge) settles it; a trigger extends paid_until on «paid».
--     An expired subscription never blocks safety (boarding, tracking, handover, alerts): nothing checks it.
--  3. Owner «الإيرادات» (owner_revenue), subscription state per student (owner_subscriptions).
--  4. Company-wide student cap set by the owner (companies.student_cap); effective = min(cap, plan limit).
--  5. Route stop coordinates must be inside Saudi Arabia.

-- ========================================================================= 1. drop §4.6 ===
drop function if exists public.request_child(uuid, text, text, text, text, text);
drop function if exists public.request_companies(text);
drop function if exists public.cancel_child_request(uuid);
drop function if exists public.my_child_requests();
drop function if exists public.owner_student_requests(uuid);
drop function if exists public.reject_student_request(uuid, text);
drop table if exists public.child_requests;

create or replace function public.approve_student(p_student uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  perform app.require_uid();
  select s.company_id into v_company from public.students s where s.id = p_student;
  if v_company is null or not app.is_company_manager(v_company) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  update public.students s set status = 'active', updated_at = pg_catalog.now()
   where s.id = p_student and s.status = 'pending';
  perform app.audit(v_company, 'student.approve', 'student', p_student);
end;
$$;

-- =================================================================== 2. subscriptions ===
alter table public.students add column paid_until date;
-- months a subscription invoice adds (1 = monthly package, 3 = term package); null = not a subscription
alter table public.fee_invoices add column sub_months smallint check (sub_months in (1, 3));

create or replace function app.sub_months(p_period text)
returns smallint language sql immutable set search_path = ''
as $$ select case p_period when 'month' then 1::smallint when 'term' then 3::smallint end $$;

-- does this package apply to this child? (scope: whole company, one school, or one route)
create or replace function app.plan_applies(p_plan public.fee_plans, p_student uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from public.students s
                  where s.id = p_student and s.company_id = p_plan.company_id
                    and (p_plan.school_id is null or s.school_id = p_plan.school_id)
                    and (p_plan.route_id is null or exists (select 1 from public.route_students rs
                                                             where rs.student_id = s.id and rs.route_id = p_plan.route_id
                                                               and rs.company_id = s.company_id)))
$$;

-- my guardian row for a child I am linked to (active child only), or null
create or replace function app.my_guardian_of(p_student uuid)
returns uuid
language sql stable security definer
set search_path = ''
as $$
  select g.id from public.student_guardians sg
    join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
    join public.students s on s.id = sg.student_id and s.company_id = sg.company_id
   where sg.student_id = p_student and g.user_id = auth.uid() and s.status = 'active'
   limit 1
$$;

create or replace function app.sub_json(p_paid_until date)
returns jsonb language sql stable set search_path = ''
as $$ select jsonb_build_object('paid_until', p_paid_until, 'active', coalesce(p_paid_until >= app.today_riyadh(), false)) $$;

-- Parent: subscription state of every linked child (for the red «تجديد الاشتراك» on Home).
create or replace function public.my_subscriptions()
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(app.sub_json(s.paid_until) || jsonb_build_object('student_id', s.id) order by s.full_name), '[]'::jsonb)
    from public.students s
   where s.status = 'active'
     and exists (select 1 from public.student_guardians sg join public.guardians g on g.id = sg.guardian_id
                  where sg.student_id = s.id and g.user_id = auth.uid())
$$;

-- Parent: the packages that apply to my child, its state, receipts and an unpaid renewal (if any).
create or replace function public.child_packages(p_student uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  s public.students;
begin
  perform app.require_uid();
  if app.my_guardian_of(p_student) is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  select * into s from public.students x where x.id = p_student;
  return app.sub_json(s.paid_until) || jsonb_build_object(
    'student_id', s.id,
    'plans', coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name, 'period', f.period,
                                                           'amount_halalas', f.amount_halalas) order by f.amount_halalas, f.name)
                         from public.fee_plans f
                        where f.company_id = s.company_id and f.is_active and app.plan_applies(f, s.id)), '[]'::jsonb),
    'receipts', coalesce((select jsonb_agg(jsonb_build_object('invoice_id', i.id, 'invoice_no', i.invoice_no, 'title', i.title,
                                                              'amount_halalas', i.amount_halalas, 'status', i.status, 'paid_at', i.paid_at,
                                                              'months', i.sub_months) order by i.paid_at desc)
                            from public.fee_invoices i
                           where i.student_id = s.id and i.company_id = s.company_id and i.status in ('paid', 'refunded')), '[]'::jsonb),
    'open', (select jsonb_build_object('invoice_id', i.id, 'plan_id', i.plan_id, 'amount_halalas', i.amount_halalas, 'title', i.title)
               from public.fee_invoices i
              where i.student_id = s.id and i.company_id = s.company_id and i.status = 'due' and i.sub_months is not null
              order by i.created_at desc limit 1));
end;
$$;

-- Parent picks a package for their child → a due invoice priced on the server (never from the client).
-- The same child + package reuses its open invoice (and create_payment reuses the open payment).
create or replace function public.subscribe_child(p_student uuid, p_plan uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid uuid := app.require_uid();
  v_me uuid := app.my_guardian_of(p_student);
  s public.students;
  f public.fee_plans;
  v_id uuid;
begin
  if v_me is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  select * into s from public.students x where x.id = p_student;
  select * into f from public.fee_plans x where x.id = p_plan and x.company_id = s.company_id;
  if not found or not f.is_active or not app.plan_applies(f, s.id) then
    raise exception 'plan_not_available' using errcode = 'P0001';
  end if;
  perform app.rate_limit('subscribe:' || v_uid, 20, interval '1 hour');

  select i.id into v_id from public.fee_invoices i
   where i.student_id = s.id and i.company_id = s.company_id and i.plan_id = f.id and i.status = 'due'
     and i.sub_months is not null and i.amount_halalas = f.amount_halalas
   order by i.created_at desc limit 1;
  if v_id is not null then
    return jsonb_build_object('invoice_id', v_id, 'reused', true);
  end if;

  -- an older unpaid renewal of this child (other package / old price) is withdrawn, unless Tap may still pay it
  update public.fee_invoices i set status = 'canceled', canceled_at = pg_catalog.now(), canceled_reason = 'replaced',
         updated_at = pg_catalog.now()
   where i.student_id = s.id and i.company_id = s.company_id and i.status = 'due' and i.sub_months is not null
     and not exists (select 1 from public.payments p where p.invoice_id = i.id and app.payment_is_live(p, i.amount_halalas));

  insert into public.fee_invoices(company_id, guardian_id, student_id, title, amount_halalas, subtotal_halalas, plan_id,
                                  period, due_on, issued_by, sub_months)
  values (s.company_id, v_me, s.id, f.name, f.amount_halalas, f.amount_halalas, f.id,
          null, app.today_riyadh(), v_uid, app.sub_months(f.period))
  returning id into v_id;
  perform app.audit(s.company_id, 'subscription.invoice', 'invoice', v_id,
                    jsonb_build_object('student_id', s.id, 'plan_id', f.id, 'amount_halalas', f.amount_halalas));
  return jsonb_build_object('invoice_id', v_id, 'reused', false);
end;
$$;

-- «paid» (only confirm_tap_charge sets it, after Tap verification) extends the child's subscription from
-- max(today Riyadh, current paid_until); a refund takes the same months back.
create or replace function app.subscription_paid()
returns trigger
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_today date := app.today_riyadh();
begin
  if new.status = 'paid' and old.status is distinct from 'paid' then
    update public.students s
       set paid_until = (greatest(v_today, coalesce(s.paid_until, v_today)) + pg_catalog.make_interval(months => new.sub_months))::date,
           updated_at = pg_catalog.now()
     where s.id = new.student_id and s.company_id = new.company_id;
    perform app.audit(new.company_id, 'subscription.extended', 'student', new.student_id,
                      jsonb_build_object('invoice_id', new.id, 'months', new.sub_months));
  elsif new.status = 'refunded' and old.status = 'paid' then
    update public.students s
       set paid_until = (s.paid_until - pg_catalog.make_interval(months => new.sub_months))::date, updated_at = pg_catalog.now()
     where s.id = new.student_id and s.company_id = new.company_id and s.paid_until is not null;
  end if;
  return new;
end;
$$;
create trigger fee_invoices_subscription
  after update of status on public.fee_invoices
  for each row when (new.sub_months is not null and new.student_id is not null)
  execute function app.subscription_paid();

-- ======================================================================= 3. owner revenue ===
create or replace function public.owner_revenue(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_today date := app.today_riyadh();
  v_month_start timestamptz := (date_trunc('month', v_today)::date)::timestamp at time zone 'Asia/Riyadh';
begin
  perform app.require_manager(p_company);
  return jsonb_build_object(
    'my_role', case when app.is_company_owner(p_company) then 'owner' else 'staff' end,
    'month_halalas', coalesce((select sum(i.amount_halalas) from public.fee_invoices i
                                where i.company_id = p_company and i.status = 'paid' and i.paid_at >= v_month_start), 0),
    'last30_halalas', coalesce((select sum(i.amount_halalas) from public.fee_invoices i
                                 where i.company_id = p_company and i.status = 'paid' and i.paid_at >= pg_catalog.now() - interval '30 days'), 0),
    'active_subscriptions', (select count(*) from public.students s
                              where s.company_id = p_company and s.status = 'active' and s.paid_until >= v_today),
    'expired_subscriptions', (select count(*) from public.students s
                               where s.company_id = p_company and s.status = 'active' and (s.paid_until is null or s.paid_until < v_today)),
    'paid_this_month', (select count(*) from public.fee_invoices i
                         where i.company_id = p_company and i.status = 'paid' and i.paid_at >= v_month_start),
    'recent', coalesce((select jsonb_agg(x.j order by x.at desc) from (
        select i.paid_at at, jsonb_build_object('invoice_id', i.id, 'student_id', i.student_id, 'student_name', s.full_name,
                                                'package', i.title, 'amount_halalas', i.amount_halalas, 'paid_at', i.paid_at) j
          from public.fee_invoices i left join public.students s on s.id = i.student_id and s.company_id = i.company_id
         where i.company_id = p_company and i.status = 'paid'
         order by i.paid_at desc limit 10) x), '[]'::jsonb),
    'needs_refund', coalesce((select jsonb_agg(jsonb_build_object('payment_id', p.id, 'invoice_id', p.invoice_id,
                                     'student_name', s.full_name, 'amount_halalas', p.amount_halalas, 'at', p.verified_at,
                                     'status', p.status) order by p.verified_at desc)
                                from public.payments p
                                join public.fee_invoices i on i.id = p.invoice_id and i.company_id = p.company_id
                                left join public.students s on s.id = i.student_id and s.company_id = i.company_id
                               where p.company_id = p_company and p.needs_refund), '[]'::jsonb));
end;
$$;

-- subscription state of every student (the «اشتراك منتهي» filter of the students list)
create or replace function public.owner_subscriptions(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_manager(p_company);
  return coalesce((select jsonb_agg(app.sub_json(s.paid_until) || jsonb_build_object('student_id', s.id))
                     from public.students s where s.company_id = p_company), '[]'::jsonb);
end;
$$;

-- ======================================================================= 4. student cap ===
alter table public.companies add column student_cap integer check (student_cap between 1 and 100000);

create or replace function public.company_student_cap(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_cap integer;
  v_plan integer;
begin
  perform app.require_manager(p_company);
  select c.student_cap into v_cap from public.companies c where c.id = p_company;
  v_plan := (app.plan_of(p_company)).max_students;
  return jsonb_build_object('cap', v_cap, 'plan_max', v_plan,
    'effective', case when v_cap is null then v_plan when v_plan is null then v_cap else least(v_cap, v_plan) end,
    'used', (select count(*) from public.students s where s.company_id = p_company and s.status = 'active'));
end;
$$;

create or replace function public.set_student_cap(p_company uuid, p_cap integer)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_used integer;
begin
  perform app.require_owner(p_company);
  if p_cap is not null and (p_cap < 1 or p_cap > 100000) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  select count(*) into v_used from public.students s where s.company_id = p_company and s.status = 'active';
  if p_cap is not null and p_cap < v_used then
    raise exception 'cap_below_usage' using errcode = 'P0001';
  end if;
  update public.companies c set student_cap = p_cap where c.id = p_company;
  perform app.audit(p_company, 'company.student_cap', 'company', p_company, jsonb_build_object('cap', p_cap));
  return public.company_student_cap(p_company);
end;
$$;

-- enforce it next to the plan limit (same trigger: adding or reactivating a student)
do $$
declare
  v_def text := pg_get_functiondef('app.enforce_growth()'::regprocedure);
  v_old text := $x$      if n >= pl.max_students then
        raise exception 'plan_limit' using errcode = 'P0001';
      end if;
    end if;$x$;
  v_new text := $x$      if n >= pl.max_students then
        raise exception 'plan_limit' using errcode = 'P0001';
      end if;
    end if;
    -- the company's own cap (owner setting, stage 8)
    if new.status = 'active' and (tg_op = 'INSERT' or old.status <> 'active')
       and exists (select 1 from public.companies c where c.id = new.company_id and c.student_cap is not null) then
      select count(*) into n from public.students s where s.company_id = new.company_id and s.status = 'active' and s.id <> new.id;
      if n >= (select c.student_cap from public.companies c where c.id = new.company_id) then
        raise exception 'student_cap' using errcode = 'P0001';
      end if;
    end if;$x$;
begin
  if position(v_old in v_def) = 0 then
    raise exception 'enforce_growth changed: cannot add the student cap';
  end if;
  execute replace(v_def, v_old, v_new);
end;
$$;

-- ================================================================= 5. stops in Saudi Arabia ===
create or replace function app.in_saudi(p_lat double precision, p_lng double precision)
returns boolean language sql immutable set search_path = ''
as $$ select p_lat between 16.0 and 32.5 and p_lng between 34.4 and 55.7 $$;

do $$
declare
  v_def text := pg_get_functiondef('public.save_route_stops(uuid, jsonb)'::regprocedure);
  v_old text := 'if v_name is null or (v_lat is null) <> (v_lng is null)';
  v_new text := 'if v_name is null or (v_lat is null) <> (v_lng is null) or (v_lat is not null and not app.in_saudi(v_lat, v_lng))';
begin
  if position(v_old in v_def) = 0 then
    raise exception 'save_route_stops changed: cannot add the bounds check';
  end if;
  execute replace(v_def, v_old, v_new);
end;
$$;

-- the pay-return page goes back to the child: my_payment also names the invoice's child
do $$
declare
  v_def text := pg_get_functiondef('public.my_payment(uuid)'::regprocedure);
  v_old text := $x$'invoice_id', i.id, 'invoice_no', i.invoice_no,$x$;
begin
  if position(v_old in v_def) = 0 then
    raise exception 'my_payment changed: cannot add student_id';
  end if;
  execute replace(v_def, v_old, $x$'invoice_id', i.id, 'student_id', i.student_id, 'invoice_no', i.invoice_no,$x$);
end;
$$;

-- an unpaid renewal the parent started and left (sub_months set) is not a debt: it never blocks account deletion
do $$
declare
  v_def text := pg_get_functiondef('public.request_account_deletion()'::regprocedure);
  v_old text := $x$where g.user_id = v_uid and i.status in ('due', 'overdue', 'pending')) then$x$;
begin
  if position(v_old in v_def) = 0 then
    raise exception 'request_account_deletion changed: cannot skip renewal invoices';
  end if;
  execute replace(v_def, v_old, $x$where g.user_id = v_uid and i.status in ('due', 'overdue', 'pending') and i.sub_months is null) then$x$);
end;
$$;

-- ================================================================================= grants ===
revoke all on function app.sub_months(text), app.plan_applies(public.fee_plans, uuid), app.my_guardian_of(uuid),
  app.sub_json(date), app.subscription_paid(), app.in_saudi(double precision, double precision) from public, anon, authenticated;
revoke all on function public.my_subscriptions(), public.child_packages(uuid), public.subscribe_child(uuid, uuid),
  public.owner_revenue(uuid), public.owner_subscriptions(uuid), public.company_student_cap(uuid), public.set_student_cap(uuid, integer)
  from public, anon;
grant execute on function public.my_subscriptions(), public.child_packages(uuid), public.subscribe_child(uuid, uuid),
  public.owner_revenue(uuid), public.owner_subscriptions(uuid), public.company_student_cap(uuid), public.set_student_cap(uuid, integer)
  to authenticated;
