// Stage 8 (supabase/migrations/20261231000900_subscriptions_v2.sql): per-child subscriptions chosen by the
// parent, owner revenue, the company student cap, stop coordinates inside Saudi Arabia, §4.6 dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';

const NF = pgError('not_found');
const PLAN_TERM = 'ac000000-0000-4000-8000-000000000003';   // «باقة الفصل الدراسي», everyone in A, 950 ر.س
const PLAN_B = 'bc000000-0000-4000-8000-000000000001';
const today = async (db) => (await db.admin(`select app.today_riyadh()::text d`))[0].d;
const paidUntil = async (db, id) => (await db.admin(`select paid_until::text d from public.students where id = $1`, [id]))[0].d;
const addMonths = async (db, from, m) => (await db.admin(`select ($1::date + make_interval(months => $2))::date::text d`, [from, m]))[0].d;
const capture = async (db, pid, inv, amount) => db.service('confirm_tap_charge', {
  p_payment: pid, p_charge_id: `chg_SUB${pid.slice(0, 6)}`, p_status: 'CAPTURED', p_amount_halalas: amount, p_currency: 'SAR',
  p_metadata: { payment_id: pid, invoice_id: inv, company_id: IDS.companyA }, p_reference: 'REFSUB' });

test('my_subscriptions / child_packages: own children only, applicable active packages, receipts', () => withDb(async (db) => {
  const subs = await db.rpc(IDS.parentA1, 'my_subscriptions');
  assert.deepEqual(subs.map((s) => [s.student_id, s.active]).sort(), [[IDS.omar, false], [IDS.sara, true]].sort());
  const p = await db.rpc(IDS.parentA1, 'child_packages', { p_student: IDS.omar });
  assert.equal(p.active, false);
  // the route-A2 term fee does not apply to عمر (route A1); the company-wide ones do
  assert.deepEqual(p.plans.map((x) => x.name).sort(), ['باقة الفصل الدراسي', 'رسوم النقل الشهرية'].sort());
  assert.deepEqual((await db.rpc(IDS.parentA1, 'child_packages', { p_student: IDS.sara })).receipts.map((r) => r.status), ['paid']);
  // another family's child, another company's child: not found
  await assert.rejects(db.rpc(IDS.parentA2, 'child_packages', { p_student: IDS.omar }), NF);
  await assert.rejects(db.rpc(IDS.parentB1, 'child_packages', { p_student: IDS.sara }), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'child_packages', { p_student: IDS.sara }), NF);
  assert.deepEqual(await db.rpc(IDS.driverA, 'my_subscriptions'), []);
}));

test('subscribe_child: guardian only, amount from the server, refuses inactive / other-scope / other-company plans, reuses the open invoice', () => withDb(async (db) => {
  await assert.rejects(db.rpc(IDS.parentA2, 'subscribe_child', { p_student: IDS.omar, p_plan: IDS.planA }), NF);
  await assert.rejects(db.rpc(IDS.parentB1, 'subscribe_child', { p_student: IDS.omar, p_plan: IDS.planA }), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'subscribe_child', { p_student: IDS.omar, p_plan: IDS.planA }), NF);
  await assert.rejects(db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.omar, p_plan: PLAN_B }), pgError('plan_not_available'));
  await assert.rejects(db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.omar, p_plan: IDS.planA2 }), pgError('plan_not_available'));
  await db.admin(`update public.fee_plans set is_active = false where id = $1`, [PLAN_TERM]);
  await assert.rejects(db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.omar, p_plan: PLAN_TERM }), pgError('plan_not_available'));
  await db.admin(`update public.fee_plans set is_active = true where id = $1`, [PLAN_TERM]);

  const a = await db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.omar, p_plan: PLAN_TERM });
  const inv = (await db.admin(`select amount_halalas, sub_months, status, title from public.fee_invoices where id = $1`, [a.invoice_id]))[0];
  assert.deepEqual(inv, { amount_halalas: 95000, sub_months: 3, status: 'due', title: 'باقة الفصل الدراسي' });
  const again = await db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.omar, p_plan: PLAN_TERM });
  assert.deepEqual(again, { invoice_id: a.invoice_id, reused: true });
  // another package replaces the unpaid one
  const m = await db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.omar, p_plan: IDS.planA });
  assert.equal((await db.admin(`select status from public.fee_invoices where id = $1`, [a.invoice_id]))[0].status, 'canceled');
  assert.equal((await db.rpc(IDS.parentA1, 'child_packages', { p_student: IDS.omar })).open.invoice_id, m.invoice_id);
  // create_payment for it: amount from the invoice, the open payment is reused
  const p1 = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: m.invoice_id });
  assert.equal(await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: m.invoice_id }), p1);
  assert.equal((await db.admin(`select amount_halalas from public.payments where id = $1`, [p1]))[0].amount_halalas, 35000);
}));

test('capture extends paid_until from max(today, paid_until); a refund takes it back; the payer is told', () => withDb(async (db) => {
  const d = await today(db);
  // عمر: never subscribed → today + 1 month
  const m = await db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.omar, p_plan: IDS.planA });
  const pid = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: m.invoice_id });
  await capture(db, pid, m.invoice_id, 35000);
  assert.equal(await paidUntil(db, IDS.omar), await addMonths(db, d, 1));
  assert.equal((await db.rpc(IDS.parentA1, 'child_packages', { p_student: IDS.omar })).active, true);
  const n = await db.admin(`select data->>'period' p from public.notifications where kind = 'payment_confirmed' and student_id is not distinct from student_id
     and user_id = $1 order by created_at desc limit 1`, [IDS.parentA1]);
  assert.equal(n[0].p, 'رسوم النقل الشهرية');
  // سارة: still active (today + 20) → extended from her paid_until, by 3 months
  const before = await paidUntil(db, IDS.sara);
  const t = await db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.sara, p_plan: PLAN_TERM });
  const pid2 = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: t.invoice_id });
  await capture(db, pid2, t.invoice_id, 95000);
  assert.equal(await paidUntil(db, IDS.sara), await addMonths(db, before, 3));
  // the owner records a refund of that invoice → the 3 months go back
  await db.rpc(IDS.ownerA, 'mark_invoice_refunded', { p_invoice: t.invoice_id, p_note: 'استرجاع تجريبي' });
  assert.equal(await paidUntil(db, IDS.sara), before);
  // a wrong amount never extends anything
  const w = await db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.sara, p_plan: IDS.planA });
  const pid3 = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: w.invoice_id });
  const bad = await capture(db, pid3, w.invoice_id, 100).catch((e) => ({ error: e.message }));
  assert.notEqual(bad?.invoice_status, 'paid');
  assert.equal(await paidUntil(db, IDS.sara), before);
}));

test('an expired subscription never blocks safety: boarding and tracking still work', () => withDb(async (db) => {
  await db.admin(`update public.students set paid_until = app.today_riyadh() - 30 where id = $1`, [IDS.sara]);
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.admin(`update public.trips set scheduled_at = now() where id = $1`, [trip]);
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip, p_client_event_id: crypto.randomUUID() });
  await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara, p_code: null, p_client_event_id: crypto.randomUUID() });
  assert.equal((await db.admin(`select status from public.trip_students where trip_id = $1 and student_id = $2`, [trip, IDS.sara]))[0].status, 'boarded');
  assert.equal((await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara })).active, true);
}));

test('owner_revenue / owner_subscriptions: managers of the company only', () => withDb(async (db) => {
  const r = await db.rpc(IDS.ownerA, 'owner_revenue', { p_company: IDS.companyA });
  assert.equal(r.active_subscriptions, 2);   // سارة, لينا
  assert.equal(r.expired_subscriptions, 1);  // عمر
  assert.ok(r.month_halalas >= 0 && r.last30_halalas >= r.month_halalas - 0);
  assert.ok(r.recent.every((x) => x.student_name !== 'يوسف'));
  await assert.rejects(db.rpc(IDS.ownerB, 'owner_revenue', { p_company: IDS.companyA }), NF);
  await assert.rejects(db.rpc(IDS.parentA1, 'owner_revenue', { p_company: IDS.companyA }), NF);
  await assert.rejects(db.rpc(IDS.driverA, 'owner_subscriptions', { p_company: IDS.companyA }), NF);
  const s = await db.rpc(IDS.ownerA, 'owner_subscriptions', { p_company: IDS.companyA });
  assert.deepEqual(s.filter((x) => !x.active).map((x) => x.student_id), [IDS.omar]);
  // a captured payment shows in revenue and in the recent list
  const m = await db.rpc(IDS.parentA1, 'subscribe_child', { p_student: IDS.omar, p_plan: IDS.planA });
  const pid = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: m.invoice_id });
  await capture(db, pid, m.invoice_id, 35000);
  const r2 = await db.rpc(IDS.ownerA, 'owner_revenue', { p_company: IDS.companyA });
  assert.equal(r2.month_halalas, r.month_halalas + 35000);
  assert.deepEqual([r2.recent[0].student_name, r2.recent[0].package, r2.recent[0].amount_halalas], ['عمر', 'رسوم النقل الشهرية', 35000]);
  assert.equal(r2.expired_subscriptions, 0);
}));

test('student cap: owner sets it (not below usage), staff cannot, adding / reactivating past it is refused; min with the plan', () => withDb(async (db) => {
  const c = await db.rpc(IDS.ownerA, 'company_student_cap', { p_company: IDS.companyA });
  assert.equal(c.cap, 50);
  assert.equal(c.used, 3);
  await assert.rejects(db.rpc(IDS.ownerA, 'set_student_cap', { p_company: IDS.companyA, p_cap: 2 }), pgError('cap_below_usage'));
  await assert.rejects(db.rpc(IDS.ownerB, 'set_student_cap', { p_company: IDS.companyA, p_cap: 10 }), NF);
  await assert.rejects(db.rpc(IDS.parentA1, 'set_student_cap', { p_company: IDS.companyA, p_cap: 10 }), NF);
  const r = await db.rpc(IDS.ownerA, 'set_student_cap', { p_company: IDS.companyA, p_cap: 3 });
  assert.deepEqual([r.cap, r.used], [3, 3]);
  const add = () => db.rpc(IDS.ownerA, 'save_student', { p_company: IDS.companyA, p_student: null, p_full_name: 'طالب زائد',
    p_grade: null, p_school: IDS.schoolA, p_home_stop_label: null });
  await assert.rejects(add(), pgError('student_cap'));
  // archive one, then reactivating a second over the cap is refused too
  await db.rpc(IDS.ownerA, 'set_student_status', { p_student: IDS.lina, p_status: 'inactive' });
  const id = await add();
  assert.ok(id);
  await assert.rejects(db.rpc(IDS.ownerA, 'set_student_status', { p_student: IDS.lina, p_status: 'active' }), pgError('student_cap'));
  // no cap: the plan limit still applies (effective = min)
  await db.rpc(IDS.ownerA, 'set_student_cap', { p_company: IDS.companyA, p_cap: null });
  await db.admin(`update public.plans set max_students = 2 where id = (select plan_id from public.company_subscriptions where company_id = $1 limit 1)`, [IDS.companyA]);
  const e = await db.rpc(IDS.ownerA, 'company_student_cap', { p_company: IDS.companyA });
  assert.equal(e.effective, 2);
}));

test('route stops: coordinates must be inside Saudi Arabia; another company cannot edit', () => withDb(async (db) => {
  const stops = await db.admin(`select id, name, lat, lng from public.route_stops where route_id = $1 order by seq`, [IDS.routeA1]);
  const body = (moved) => stops.map((s, i) => ({ id: s.id, name: s.name, lat: i === 0 ? moved.lat : s.lat, lng: i === 0 ? moved.lng : s.lng }));
  const ok = await db.rpc(IDS.ownerA, 'save_route_stops', { p_route: IDS.routeA1, p_stops: body({ lat: 24.75, lng: 46.7 }) });
  assert.deepEqual([ok[0].lat, ok[0].lng], [24.75, 46.7]);
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route_stops', { p_route: IDS.routeA1, p_stops: body({ lat: 51.5, lng: -0.12 }) }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route_stops', { p_route: IDS.routeA1, p_stops: body({ lat: 24.7, lng: null }) }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerB, 'save_route_stops', { p_route: IDS.routeA1, p_stops: body({ lat: 24.75, lng: 46.7 }) }));
}));

test('§4.6 child requests are gone (functions and table dropped)', () => withDb(async (db) => {
  const left = await db.admin(`select proname from pg_proc where pronamespace = 'public'::regnamespace and proname = any($1)`,
    [['request_child', 'request_companies', 'cancel_child_request', 'my_child_requests', 'owner_student_requests', 'reject_student_request']]);
  assert.deepEqual(left, []);
  assert.equal((await db.admin(`select to_regclass('public.child_requests') t`))[0].t, null);
}));

test('an abandoned renewal (unpaid subscription invoice) never blocks account deletion; old fee invoices still do', () => withDb(async (db) => {
  await db.rpc(IDS.parentA2, 'subscribe_child', { p_student: IDS.lina, p_plan: IDS.planA });
  await db.admin(`update public.fee_invoices set status = 'canceled' where id = $1`, [IDS.invLinaJan]);
  const r = await db.rpc(IDS.parentA2, 'request_account_deletion');
  assert.equal(r.kind, 'delete');
  await assert.rejects(db.rpc(IDS.parentA1, 'request_account_deletion'), pgError('unpaid_invoices'));
}));
