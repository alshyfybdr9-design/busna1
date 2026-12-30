-- =============================================================================
-- Stage 9: charts for the company owner («نظرة عامة») and the platform owner («نظرة عامة»).
-- Read-only aggregates: counts and sums only, no names, ids or personal data. Riyadh dates.
--   owner_charts(p_company)  owner or staff of that company (app.require_manager)
--   platform_charts()        platform admin with the second factor (aal2, app.require_platform_admin)
-- =============================================================================

-- the last p_n Riyadh months, oldest first, as their first day
create or replace function app.last_months(p_n integer)
returns setof date
language sql stable security definer
set search_path = ''
as $$
  select (date_trunc('month', app.today_riyadh()) - make_interval(months => g))::date
    from pg_catalog.generate_series(p_n - 1, 0, -1) g
$$;

-- the last p_n Riyadh days, oldest first (today included)
create or replace function app.last_days(p_n integer)
returns setof date
language sql stable security definer
set search_path = ''
as $$
  select app.today_riyadh() - g from pg_catalog.generate_series(p_n - 1, 0, -1) g
$$;

create or replace function public.owner_charts(p_company uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_today date := app.today_riyadh();
begin
  perform app.require_manager(p_company);
  return jsonb_build_object(
    -- «الإيرادات آخر 6 شهور»: paid parent invoices by the Riyadh month they were paid in
    'revenue', (select jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'),
                  'halalas', coalesce((select sum(i.amount_halalas) from public.fee_invoices i
                                        where i.company_id = p_company and i.status = 'paid'
                                          and (i.paid_at at time zone 'Asia/Riyadh')::date >= m
                                          and (i.paid_at at time zone 'Asia/Riyadh')::date < (m + interval '1 month')::date), 0))
                  order by m)
                  from app.last_months(6) m),
    -- «الركوب آخر 14 يوم»: children who boarded at least once / were marked absent, per service day;
    -- trips = 0 marks a day without trips (drawn empty)
    'boarding', (select jsonb_agg(jsonb_build_object('day', d,
                   'trips', (select count(*) from public.trips tr where tr.company_id = p_company and tr.service_date = d),
                   'boarded', (select count(distinct ts.student_id) from public.trip_students ts
                                 join public.trips tr on tr.id = ts.trip_id
                                where tr.company_id = p_company and tr.service_date = d and ts.status in ('boarded', 'dropped')),
                   'absent', (select count(distinct ts.student_id) from public.trip_students ts
                                join public.trips tr on tr.id = ts.trip_id
                               where tr.company_id = p_company and tr.service_date = d and ts.status = 'absent'))
                   order by d)
                   from app.last_days(14) d),
    -- «الاشتراكات»: active students by subscription state
    'subscriptions', (select jsonb_build_object(
                        'active', count(*) filter (where s.paid_until >= v_today),
                        'expired', count(*) filter (where s.paid_until < v_today),
                        'never', count(*) filter (where s.paid_until is null))
                        from public.students s where s.company_id = p_company and s.status = 'active')
  );
end;
$$;

create or replace function public.platform_charts()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  return jsonb_build_object(
    -- «إيرادات المنصة آخر 6 شهور»: paid platform invoices by Riyadh month
    'revenue', (select jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'),
                  'halalas', coalesce((select sum(pi.amount_halalas) from public.platform_invoices pi
                                        where pi.status = 'paid'
                                          and (pi.paid_at at time zone 'Asia/Riyadh')::date >= m
                                          and (pi.paid_at at time zone 'Asia/Riyadh')::date < (m + interval '1 month')::date), 0))
                  order by m)
                  from app.last_months(6) m),
    -- «الشركات»: new companies per month, and today's split by subscription state (counts only)
    'companies', (select jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'),
                    'count', (select count(*) from public.companies c
                               where (c.created_at at time zone 'Asia/Riyadh')::date >= m
                                 and (c.created_at at time zone 'Asia/Riyadh')::date < (m + interval '1 month')::date))
                    order by m)
                    from app.last_months(6) m),
    'states', (select jsonb_build_object(
                 'trial', count(*) filter (where x.st = 'trial'),
                 'active', count(*) filter (where x.st = 'active'),
                 'past_due', count(*) filter (where x.st = 'past_due'),
                 'expired', count(*) filter (where x.st = 'expired'),
                 'suspended', count(*) filter (where x.st = 'suspended'),
                 'other', count(*) filter (where x.st not in ('trial', 'active', 'past_due', 'expired', 'suspended')))
                 from (select app.subscription_state(c.id) st from public.companies c) x),
    -- «النشاط»: trips per day across all companies (count only)
    'trips', (select jsonb_agg(jsonb_build_object('day', d,
                'count', (select count(*) from public.trips tr where tr.service_date = d))
                order by d)
                from app.last_days(14) d)
  );
end;
$$;

revoke all on function app.last_months(integer), app.last_days(integer) from public, anon, authenticated;
revoke all on function public.owner_charts(uuid), public.platform_charts() from public, anon;
grant execute on function public.owner_charts(uuid), public.platform_charts() to authenticated;
