-- =============================================================================
-- DEV ONLY, optional: made-up HISTORY on top of scripts/seed-demo.sql so the stage-9 charts have
-- something to draw (past trips with boarding / absences, paid parent invoices in past months, paid
-- platform invoices, companies created in past months). All names and amounts are MADE UP.
-- Not loaded by `npm run db:reset`; tests load it themselves:
--   psql -h 127.0.0.1 -U postgres -d busna_schools --single-transaction -f scripts/seed-history.sql
-- Idempotent enough for a fresh seed (fixed ids, on conflict do nothing).
-- =============================================================================

-- past school days (Sunday–Thursday) of the last 13 days: completed morning trips for company A's routes
insert into public.trips(company_id, route_id, bus_id, driver_user_id, attendant_user_id, service_date, direction, status,
                         started_at, ended_at)
select r.company_id, r.id, r.bus_id, r.default_driver_id, r.default_attendant_id, d, 'to_school', 'completed',
       (d + time '06:15') at time zone 'Asia/Riyadh', (d + time '07:05') at time zone 'Asia/Riyadh'
  from public.routes r
 cross join lateral (select app.today_riyadh() - g d from generate_series(1, 13) g) days
 where r.company_id = 'a0000000-0000-4000-8000-000000000001' and r.is_active
   and extract(isodow from d) not in (5, 6)
on conflict (route_id, service_date, direction) do nothing;

-- every child on those routes: mostly boarded and dropped at school, now and then absent
insert into public.trip_students(company_id, trip_id, student_id, stop_id, status, boarded_at, board_method, dropped_at, drop_method)
select tr.company_id, tr.id, rs.student_id, rs.stop_id,
       case when abs(hashtext(rs.student_id::text || tr.service_date::text)) % 3 = 0 then 'absent' else 'dropped' end,
       case when abs(hashtext(rs.student_id::text || tr.service_date::text)) % 3 = 0 then null else tr.started_at + interval '10 minutes' end,
       case when abs(hashtext(rs.student_id::text || tr.service_date::text)) % 3 = 0 then null else 'code' end,
       case when abs(hashtext(rs.student_id::text || tr.service_date::text)) % 3 = 0 then null else tr.ended_at end,
       case when abs(hashtext(rs.student_id::text || tr.service_date::text)) % 3 = 0 then null else 'manual' end
  from public.trips tr
  join public.route_students rs on rs.route_id = tr.route_id and rs.company_id = tr.company_id
 where tr.company_id = 'a0000000-0000-4000-8000-000000000001' and tr.service_date < app.today_riyadh()
   and tr.status = 'completed'
on conflict (trip_id, student_id) do nothing;

-- paid parent invoices in the 5 months before this one (legacy monthly fees; no subscription months)
insert into public.fee_invoices(company_id, student_id, title, amount_halalas, subtotal_halalas, plan_id, period, due_on,
                                status, paid_at, created_at)
select 'a0000000-0000-4000-8000-000000000001', s.id, 'رسوم النقل الشهرية', 35000, 35000, 'ac000000-0000-4000-8000-000000000001',
       'سجل تجريبي ' || to_char(date_trunc('month', app.today_riyadh()) - make_interval(months => m), 'YYYY-MM'), (date_trunc('month', app.today_riyadh()) - make_interval(months => m))::date + 5, 'paid',
       ((date_trunc('month', app.today_riyadh()) - make_interval(months => m))::date + 3 + (k % 5)::int) + time '10:00',
       ((date_trunc('month', app.today_riyadh()) - make_interval(months => m))::date + 1)::timestamptz
  from generate_series(1, 5) m
  cross join lateral (select s.id, row_number() over (order by s.id) k from public.students s
                       where s.company_id = 'a0000000-0000-4000-8000-000000000001' and s.status = 'active') s
 where s.k <= case m when 1 then 3 when 2 then 3 when 3 then 2 when 4 then 2 else 1 end;

-- the platform: older companies (no people, no children) and paid platform invoices in past months
insert into public.companies(id, name, phone, city, created_at) values
  ('c9000000-0000-4000-8000-000000000001', 'شركة سجل تجريبية ١', '+966500000901', 'جدة', now() - interval '150 days'),
  ('c9000000-0000-4000-8000-000000000002', 'شركة سجل تجريبية ٢', '+966500000902', 'الدمام', now() - interval '95 days'),
  ('c9000000-0000-4000-8000-000000000003', 'شركة سجل تجريبية ٣', '+966500000903', 'الرياض', now() - interval '64 days')
on conflict (id) do nothing;
update public.companies set status = 'suspended' where id = 'c9000000-0000-4000-8000-000000000003';

insert into public.platform_invoices(company_id, subscription_id, amount_halalas, status, period_start, period_end,
                                     plan_id, plan_name, billing_period, due_on, paid_at)
select 'a0000000-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000001', 50000, 'paid',
       (date_trunc('month', app.today_riyadh()) - make_interval(months => m))::date,
       (date_trunc('month', app.today_riyadh()) - make_interval(months => m - 1))::date - 1,
       'f1000000-0000-4000-8000-000000000001', 'الباقة الأساسية', 'month',
       (date_trunc('month', app.today_riyadh()) - make_interval(months => m))::date + 5,
       ((date_trunc('month', app.today_riyadh()) - make_interval(months => m))::date + 4) + time '11:00'
  from generate_series(1, 4) m;

-- their subscriptions: one past due (in grace), one expired; the suspended one has none
insert into public.company_subscriptions(company_id, plan_id, starts_on, billing_period, trial_ends_on, paid_until) values
  ('c9000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001', app.today_riyadh() - 150, 'month', null, app.today_riyadh() - 2),
  ('c9000000-0000-4000-8000-000000000002', 'f1000000-0000-4000-8000-000000000001', app.today_riyadh() - 95, 'month', null, app.today_riyadh() - 40)
on conflict (company_id) do nothing;
