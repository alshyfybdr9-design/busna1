// Stage 9 (supabase/migrations/20261231001000_charts.sql): owner_charts and platform_charts.
// Aggregates only (counts / sums), Riyadh months and days, the right people only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';

const NF = pgError('not_found');
const STAFF = '0d000000-0000-4000-8000-0000000000c9';
const monthStart = async (db, back) => (await db.admin(
  `select (date_trunc('month', app.today_riyadh()) - make_interval(months => $1))::date::text d`, [back]))[0].d;

test('owner_charts: 6 Riyadh months of paid revenue, 14 days of boarding / absence, subscription split', () => withDb(async (db) => {
  const before = await db.rpc(IDS.ownerA, 'owner_charts', { p_company: IDS.companyA });
  assert.equal(before.revenue.length, 6);
  assert.equal(before.revenue[5].month, (await monthStart(db, 0)).slice(0, 7));
  assert.equal(before.revenue[0].month, (await monthStart(db, 5)).slice(0, 7));
  assert.equal(before.boarding.length, 14);
  assert.equal(before.boarding[13].day, (await db.admin(`select app.today_riyadh()::text d`))[0].d);
  assert.deepEqual(before.subscriptions, { active: 2, expired: 0, never: 1 }); // سارة, لينا · عمر never subscribed

  // a fee paid two months ago (Riyadh), one paid in company B (never counted for A), an unpaid one (never counted)
  const m2 = await monthStart(db, 2);
  await db.admin(`insert into public.fee_invoices(company_id, student_id, title, amount_halalas, subtotal_halalas, period, due_on, status, paid_at)
                  values ($1, $2, 'رسوم', 12300, 12300, 'test-1', $3::date + 2, 'paid', ($3::date + 2 + time '12:00') at time zone 'Asia/Riyadh'),
                         ($1, $2, 'رسوم', 99900, 99900, 'test-2', $3::date + 2, 'due', null)`, [IDS.companyA, IDS.sara, m2]);
  await db.admin(`insert into public.fee_invoices(company_id, student_id, title, amount_halalas, subtotal_halalas, period, due_on, status, paid_at)
                  values ($1, $2, 'رسوم', 77700, 77700, 'test-3', $3::date + 2, 'paid', ($3::date + 2 + time '12:00') at time zone 'Asia/Riyadh')`,
  [IDS.companyB, IDS.yousef, m2]);
  // yesterday: a completed trip with سارة dropped at school and عمر absent; يوسف (B) the same day never counts for A
  await db.admin(`insert into public.trips(id, company_id, route_id, service_date, direction, status, started_at, ended_at)
                  values ('0e000000-0000-4000-8000-000000000001', $1, $2, app.today_riyadh() - 1, 'to_school', 'completed', now() - interval '1 day', now() - interval '23 hours')`,
  [IDS.companyA, IDS.routeA1]);
  await db.admin(`insert into public.trip_students(company_id, trip_id, student_id, status, boarded_at, dropped_at, board_method, drop_method) values
                  ($1, '0e000000-0000-4000-8000-000000000001', $2, 'dropped', now() - interval '1 day', now() - interval '23 hours', 'code', 'manual'),
                  ($1, '0e000000-0000-4000-8000-000000000001', $3, 'absent', null, null, null, null)`, [IDS.companyA, IDS.sara, IDS.omar]);
  await db.admin(`update public.students set paid_until = app.today_riyadh() - 3 where id = $1`, [IDS.lina]);

  const after = await db.rpc(IDS.ownerA, 'owner_charts', { p_company: IDS.companyA });
  assert.equal(after.revenue[3].halalas, before.revenue[3].halalas + 12300);
  assert.deepEqual(after.revenue.map((x, i) => i === 3 ? 0 : x.halalas - before.revenue[i].halalas), [0, 0, 0, 0, 0, 0]);
  const y = after.boarding[12];
  assert.deepEqual([y.trips - before.boarding[12].trips, y.boarded - before.boarding[12].boarded, y.absent - before.boarding[12].absent], [1, 1, 1]);
  assert.deepEqual(after.subscriptions, { active: 1, expired: 1, never: 1 });
  // counts only: no names or ids anywhere
  assert.doesNotMatch(JSON.stringify(after), /سارة|عمر|لينا|a5000000|full_name/);
}));

test('owner_charts: staff of the company yes; another company, crew, parents and the platform admin no', () => withDb(async (db) => {
  await db.admin(`insert into auth.users(id, phone) values ($1, '966500000799') on conflict do nothing`, [STAFF]);
  await db.admin(`insert into public.memberships(company_id, user_id, role, full_name) values ($1, $2, 'staff', 'موظفة')`, [IDS.companyA, STAFF]);
  assert.equal((await db.rpc(STAFF, 'owner_charts', { p_company: IDS.companyA })).revenue.length, 6);
  for (const who of [IDS.ownerB, IDS.driverA, IDS.attendantA, IDS.parentA1, IDS.platformAdmin]) {
    await assert.rejects(db.rpc(who, 'owner_charts', { p_company: IDS.companyA }), NF, who);
  }
  await assert.rejects(db.rpc(STAFF, 'owner_charts', { p_company: IDS.companyB }), NF);
  const anon = await db.admin(`select has_function_privilege('anon', 'public.owner_charts(uuid)', 'execute') a,
                                      has_function_privilege('anon', 'public.platform_charts()', 'execute') b`);
  assert.deepEqual(anon[0], { a: false, b: false });
}));

test('platform_charts: aggregates for the platform admin with aal2 only', () => withDb(async (db) => {
  const before = await db.rpc(IDS.platformAdmin, 'platform_charts');
  assert.equal(before.revenue.length, 6);
  assert.equal(before.companies.length, 6);
  assert.equal(before.trips.length, 14);
  // seed: A active (paid), B in trial
  assert.equal(before.states.active, 1);
  assert.equal(before.states.trial, 1);
  const total = Object.values(before.states).reduce((a, n) => a + n, 0);
  assert.equal(total, Number((await db.admin(`select count(*) n from public.companies`))[0].n));

  const m1 = await monthStart(db, 1);
  await db.admin(`insert into public.platform_invoices(company_id, subscription_id, amount_halalas, status, period_start, period_end, plan_id, plan_name,
                    billing_period, due_on, paid_at)
                  values ($1, 'f2000000-0000-4000-8000-000000000001', 45600, 'paid', $2::date, $2::date + 27, 'f1000000-0000-4000-8000-000000000001',
                    'باقة', 'month', $2::date + 3, ($2::date + 3 + time '09:00') at time zone 'Asia/Riyadh')`, [IDS.companyA, m1]);
  await db.admin(`insert into public.companies(id, name, phone, city, created_at, status)
                  values ('c8000000-0000-4000-8000-000000000001', 'شركة اختبار', '+966500000999', 'جدة', ($1::date + 5 + time '12:00') at time zone 'Asia/Riyadh', 'suspended')`, [m1]);
  await db.admin(`insert into public.trips(company_id, route_id, service_date, direction) values ($1, $2, app.today_riyadh() - 2, 'to_home')`,
    [IDS.companyB, IDS.routeB1]);
  const after = await db.rpc(IDS.platformAdmin, 'platform_charts');
  assert.equal(after.revenue[4].halalas - before.revenue[4].halalas, 45600);
  assert.equal(after.companies[4].count - before.companies[4].count, 1);
  assert.equal(after.states.suspended - before.states.suspended, 1);
  assert.equal(after.trips[11].count - before.trips[11].count, 1);
  assert.doesNotMatch(JSON.stringify(after), /نقل الواحة|شركة اختبار|a0000000|b0000000|name/);

  db.extraClaims = { aal: 'aal1' };
  await assert.rejects(db.rpc(IDS.platformAdmin, 'platform_charts'), pgError('mfa_required'));
  db.extraClaims = {};
  for (const who of [IDS.ownerA, IDS.driverA, IDS.parentA1]) await assert.rejects(db.rpc(who, 'platform_charts'), NF, who);
}));
