// Stage 6: the platform owner panel (supabase/migrations/20261231000600_platform.sql).
// Plans, companies (+ owner invite), subscriptions with server-side enforcement that never touches
// safety, platform invoices + their payments (service only), the platform log, and the privacy proof:
// the platform admin reads counts and company billing only, never a child, parent, message or location.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDb, IDS, pgError } from './helpers.mjs';

const NF = pgError('not_found');
const PA = IDS.platformAdmin;
const PLAN = 'f1000000-0000-4000-8000-000000000001';
const PLAN_SMALL = 'f1000000-0000-4000-8000-000000000002';
const A_DUE = 'f3000000-0000-4000-8000-000000000002';
const STAFF = randomUUID();
const addStaff = async (db) => {
  await db.admin(`insert into auth.users(id, phone) values ($1, '966500000777')`, [STAFF]);
  await db.admin(`insert into public.memberships(company_id, user_id, role, full_name, phone)
                  values ($1, $2, 'staff', 'موظفة تجريبية', '+966500000777')`, [IDS.companyA, STAFF]);
};
const today = async (db) => (await db.admin(`select app.today_riyadh()::text d`))[0].d;
const setSub = (db, sql, params = []) => db.admin(`update public.company_subscriptions set ${sql} where company_id = $1`, [IDS.companyA, ...params]);
const newStudent = (db, who = IDS.ownerA, name = 'طالب جديد') => db.rpc(who, 'save_student', {
  p_company: IDS.companyA, p_student: null, p_full_name: name, p_grade: null, p_school: IDS.schoolA, p_home_stop_label: null });

const PLATFORM_CALLS = [
  ['platform_plans', {}],
  ['platform_companies', {}],
  ['platform_company', { p_company: IDS.companyA }],
  ['platform_subscriptions', {}],
  ['platform_invoices', { p_status: null }],
  ['platform_log', { p_limit: 10 }],
  ['platform_save_plan', { p_plan: null, p_name: 'باقة', p_price_month_halalas: 1000, p_price_term_halalas: null,
    p_max_students: null, p_max_buses: null, p_features: {} }],
  ['platform_set_plan_active', { p_plan: PLAN, p_active: false }],
  ['platform_create_company', { p_name: 'شركة', p_phone: null, p_city: null, p_owner_phone: '0551112222', p_owner_name: 'مالك',
    p_plan: PLAN, p_billing_period: 'month', p_trial_days: 14 }],
  ['platform_update_company', { p_company: IDS.companyA, p_name: 'س', p_phone: null, p_city: null }],
  ['platform_invite_owner', { p_company: IDS.companyA, p_phone: '0551112222', p_name: 'مالك' }],
  ['platform_set_company_status', { p_company: IDS.companyA, p_suspended: true, p_reason: 'سبب واضح' }],
  ['platform_set_subscription', { p_company: IDS.companyA, p_plan: PLAN, p_billing_period: 'month', p_trial_ends_on: null,
    p_paid_until: null, p_grace_days: 7, p_reason: 'سبب واضح' }],
  ['platform_cancel_subscription', { p_company: IDS.companyA, p_reason: 'سبب واضح' }],
  ['platform_issue_invoice', { p_company: IDS.companyB }],
  ['platform_cancel_invoice', { p_invoice: A_DUE, p_reason: 'سبب واضح' }],
];

test('platform functions: everyone but the platform admin gets not_found; anon has no access', () => withDb(async (db) => {
  await addStaff(db);
  for (const who of [IDS.ownerA, IDS.ownerB, STAFF, IDS.driverA, IDS.attendantA, IDS.parentA1]) {
    for (const [fn, args] of PLATFORM_CALLS) {
      await assert.rejects(db.rpc(who, fn, args), NF, `${fn} as ${who}`);
    }
  }
  for (const [fn, args] of PLATFORM_CALLS) {
    await assert.rejects(db.rpc(null, fn, args), { code: '42501' }, `${fn} as anon`);
  }
  // service-only payment functions are not callable by any signed-in user
  for (const sql of [`select public.platform_pay_tap_secret()`, `select public.platform_pay_due_rechecks(5)`,
    `select public.platform_pay_charge_context('${A_DUE}', null)`, `select public.platform_pay_claim_charge('${A_DUE}')`,
    `select public.attach_platform_charge('${A_DUE}', 'chg_x1234')`,
    `select public.confirm_platform_charge('${A_DUE}', 'chg_x1234', 'CAPTURED', 50000, 'SAR', '{}'::jsonb, null, false)`]) {
    for (const who of [PA, IDS.ownerA]) await assert.rejects(db.as(who, sql), { code: '42501' }, sql);
  }
  // nothing changed
  assert.equal((await db.admin(`select status from public.companies where id = $1`, [IDS.companyA]))[0].status, 'active');
  assert.equal((await db.admin(`select count(*)::int n from public.audit_log where company_id is null`))[0].n, 0);
}));

test('plans: create, edit, validate, feature flags, activate / deactivate, all audited', () => withDb(async (db) => {
  const list = await db.rpc(PA, 'platform_plans');
  assert.deepEqual(list.map((p) => p.name).sort(), ['الباقة الأساسية', 'الباقة المبدئية'].sort());
  assert.equal(list.find((p) => p.id === PLAN).companies, 2);

  const id = await db.rpc(PA, 'platform_save_plan', { p_plan: null, p_name: '  باقة   المدارس ', p_price_month_halalas: 75000,
    p_price_term_halalas: 200000, p_max_students: 500, p_max_buses: 15, p_features: { payments: false, evil: 'x', messages: true } });
  const [row] = await db.admin(`select name, price_month_halalas, price_term_halalas, max_students, max_buses, features, is_active
                                  from public.plans where id = $1`, [id]);
  assert.deepEqual(row, { name: 'باقة المدارس', price_month_halalas: 75000, price_term_halalas: 200000, max_students: 500,
    max_buses: 15, features: { payments: false, messages: true }, is_active: true });

  for (const bad of [{ p_name: 'x' }, { p_price_month_halalas: 50 }, { p_price_month_halalas: null }, { p_price_term_halalas: 10 },
    { p_max_students: 0 }, { p_max_buses: -1 }]) {
    await assert.rejects(db.rpc(PA, 'platform_save_plan', { p_plan: null, p_name: 'باقة أخرى', p_price_month_halalas: 1000,
      p_price_term_halalas: null, p_max_students: null, p_max_buses: null, p_features: {}, ...bad }), pgError('invalid_input'), JSON.stringify(bad));
  }
  await assert.rejects(db.rpc(PA, 'platform_save_plan', { p_plan: null, p_name: 'الباقة الأساسية', p_price_month_halalas: 1000,
    p_price_term_halalas: null, p_max_students: null, p_max_buses: null, p_features: {} }), pgError('name_taken'));
  await assert.rejects(db.rpc(PA, 'platform_save_plan', { p_plan: randomUUID(), p_name: 'باقة أخرى', p_price_month_halalas: 1000,
    p_price_term_halalas: null, p_max_students: null, p_max_buses: null, p_features: {} }), NF);

  await db.rpc(PA, 'platform_save_plan', { p_plan: id, p_name: 'باقة المدارس', p_price_month_halalas: 80000,
    p_price_term_halalas: null, p_max_students: null, p_max_buses: null, p_features: {} });
  assert.equal((await db.admin(`select price_month_halalas from public.plans where id = $1`, [id]))[0].price_month_halalas, 80000);
  await db.rpc(PA, 'platform_set_plan_active', { p_plan: id, p_active: false });
  // inactive plans are not offered to companies (RLS) but stay in the platform list
  assert.equal((await db.as(IDS.ownerA, `select count(*)::int n from public.plans where id = $1`, [id]))[0].n, 0);
  assert.equal((await db.rpc(PA, 'platform_plans')).find((p) => p.id === id).is_active, false);
  await assert.rejects(db.rpc(PA, 'platform_set_plan_active', { p_plan: randomUUID(), p_active: true }), NF);

  const log = await db.admin(`select action, actor_user_id from public.audit_log where company_id is null and entity_id = $1 order by created_at, id`, [id]);
  assert.deepEqual(log.map((l) => l.action), ['plan.create', 'plan.update', 'plan.deactivate']);
  assert.ok(log.every((l) => l.actor_user_id === PA));
  // nobody can write plans directly
  await assert.rejects(db.as(PA, `update public.plans set price_month_halalas = 1 where id = $1`, [id]), { code: '42501' });
}));

test('companies: create with an owner invite (7 days); the owner joins after phone sign-in', () => withDb(async (db) => {
  // an account that already exists (signed up before the invite) must accept in the app
  const existing = randomUUID();
  await db.admin(`insert into auth.users(id, phone, created_at) values ($1, '966551112222', now() - interval '1 day')`, [existing]);
  const r = await db.rpc(PA, 'platform_create_company', { p_name: ' نقل  الأمل ', p_phone: '0551119999', p_city: 'جدة',
    p_owner_phone: '0551112222', p_owner_name: 'عبدالله', p_plan: PLAN, p_billing_period: 'month', p_trial_days: 14 });
  const c = await db.rpc(PA, 'platform_company', { p_company: r.company_id });
  assert.equal(c.name, 'نقل الأمل');
  assert.equal(c.subscription.state, 'trial');
  assert.equal(c.subscription.plan_name, 'الباقة الأساسية');
  assert.deepEqual(c.counts, { students: 0, buses: 0, trips_this_month: 0, active_parents: 0 });
  assert.equal(c.tap_live_mode, true, 'new companies are live by default');
  assert.deepEqual(c.owner_invites.map((i) => [i.phone, i.state]), [['+966551112222', 'open']]);
  assert.deepEqual(c.owners, []);

  for (const bad of [{ p_name: 'x' }, { p_owner_phone: '123' }, { p_phone: '999' }, { p_billing_period: 'year' }, { p_trial_days: 120 }]) {
    await assert.rejects(db.rpc(PA, 'platform_create_company', { p_name: 'شركة ثانية', p_phone: null, p_city: null,
      p_owner_phone: '0551112223', p_owner_name: 'مالك', p_plan: PLAN, p_billing_period: 'month', p_trial_days: 14, ...bad }),
    pgError('invalid_input'), JSON.stringify(bad));
  }
  await assert.rejects(db.rpc(PA, 'platform_create_company', { p_name: 'شركة ثانية', p_phone: null, p_city: null,
    p_owner_phone: '0551112223', p_owner_name: 'مالك', p_plan: PLAN_SMALL, p_billing_period: 'term', p_trial_days: 14 }),
  pgError('invalid_plan'), 'the small plan has no term price');

  // the existing account sees the invite and accepts it; a brand-new account joins once its phone is verified
  const invites = await db.rpc(existing, 'my_staff_invites');
  assert.deepEqual(invites.map((i) => [i.role, i.company_name]), [['owner', 'نقل الأمل']]);
  await assert.rejects(db.rpc(IDS.ownerA, 'accept_staff_invite', { p_invite: r.invite_id }), NF);
  await db.rpc(existing, 'accept_staff_invite', { p_invite: r.invite_id });
  const s = await db.rpc(existing, 'my_session');
  assert.deepEqual(s.memberships.map((m) => [m.role, m.company_id]), [['owner', r.company_id]]);
  assert.equal((await db.rpc(PA, 'platform_company', { p_company: r.company_id })).owners.length, 1);

  const inv2 = await db.rpc(PA, 'platform_invite_owner', { p_company: r.company_id, p_phone: '0551112224', p_name: 'شريك' });
  const fresh = randomUUID();
  await db.admin(`insert into auth.users(id, phone, phone_confirmed_at) values ($1, '966551112224', null)`, [fresh]);
  assert.equal((await db.rpc(fresh, 'my_session')).memberships.length, 0, 'nothing before the phone is verified');
  await db.admin(`update auth.users set phone_confirmed_at = now() where id = $1`, [fresh]);
  assert.deepEqual((await db.rpc(fresh, 'my_session')).memberships.map((m) => m.role), ['owner']);

  // an owner invite older than 7 days never activates
  const inv3 = await db.rpc(PA, 'platform_invite_owner', { p_company: r.company_id, p_phone: '0551112225', p_name: 'متأخر' });
  await db.admin(`update public.staff_invites set created_at = now() - interval '8 days' where id = $1`, [inv3]);
  const late = randomUUID();
  await db.admin(`insert into auth.users(id, phone) values ($1, '966551112225')`, [late]);
  assert.equal((await db.rpc(late, 'my_session')).memberships.length, 0);
  await assert.rejects(db.rpc(late, 'accept_staff_invite', { p_invite: inv3 }), NF);
  assert.ok(inv2);
  // company owners cannot hand out the owner role themselves
  await assert.rejects(db.rpc(IDS.ownerA, 'invite_staff', { p_company: IDS.companyA, p_phone: '0551112226', p_role: 'owner',
    p_full_name: 'مالك ثاني' }), pgError('invalid_input'));

  await db.rpc(PA, 'platform_update_company', { p_company: r.company_id, p_name: 'نقل الأمل المحدودة', p_phone: null, p_city: 'جدة' });
  assert.equal((await db.admin(`select name, phone from public.companies where id = $1`, [r.company_id]))[0].name, 'نقل الأمل المحدودة');
  await assert.rejects(db.rpc(PA, 'platform_update_company', { p_company: randomUUID(), p_name: 'شركة', p_phone: null, p_city: null }), NF);

  const log = await db.admin(`select action from public.audit_log where company_id is null and entity_id = $1 order by created_at, id`, [r.company_id]);
  assert.deepEqual(log.map((l) => l.action), ['company.create', 'company.owner_invite', 'company.owner_invite', 'company.owner_invite', 'company.update']);
  const list = await db.rpc(PA, 'platform_companies');
  assert.equal(list.length, 3);
  const a = list.find((x) => x.id === IDS.companyA);
  assert.deepEqual(Object.keys(a.counts).sort(), ['active_parents', 'buses', 'students', 'trips_this_month']);
  assert.equal(a.counts.students, 3);
  assert.equal(a.subscription.state, 'active');
  assert.equal(a.open_invoice, 'due');
}));

test('suspend blocks growth only: running trips, board/drop, end, alerts, tracking and parents keep working', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  assert.equal((await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip })).ok, true);

  await assert.rejects(db.rpc(PA, 'platform_set_company_status', { p_company: IDS.companyA, p_suspended: true, p_reason: ' ' }),
    pgError('invalid_input'));
  await db.rpc(PA, 'platform_set_company_status', { p_company: IDS.companyA, p_suspended: true, p_reason: 'لم تسدد الفاتورة' });
  const sub = await db.rpc(IDS.ownerA, 'company_subscription', { p_company: IDS.companyA });
  assert.equal(sub.state, 'suspended');
  assert.equal(sub.suspended_reason, 'لم تسدد الفاتورة');

  // growth is refused
  await assert.rejects(newStudent(db), pgError('subscription_inactive'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_bus', { p_company: IDS.companyA, p_bus: null, p_label: 'باص 9', p_plate: 'ر ي ض 9009',
    p_capacity: 30 }), pgError('subscription_inactive'));
  const next = (await db.admin(`select (app.today_riyadh() + 7)::text d`))[0].d;
  await assert.rejects(db.rpc(IDS.ownerA, 'create_day_trips', { p_company: IDS.companyA, p_day: next }), pgError('subscription_inactive'));
  await assert.rejects(db.rpc(IDS.ownerA, 'issue_invoices', { p_company: IDS.companyA, p_plan: IDS.planA, p_period: 'مارس 2027',
    p_due_on: await today(db) }), pgError('subscription_inactive'));

  // safety never is
  assert.equal((await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara })).status, 'boarded');
  await db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 24.74, p_lng: 46.70, p_speed_kmh: 25 });
  assert.equal((await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara })).active, true);
  assert.equal((await db.rpc(IDS.driverA, 'raise_emergency', { p_trip: trip, p_note: 'اختبار' })).ok, true);
  assert.ok((await db.rpc(IDS.parentA1, 'my_children')).length >= 2);
  assert.equal((await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara })).status, 'dropped');
  assert.deepEqual(await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip }), { ok: true, status: 'completed' });
  // today's other trips (made before the suspension) still run
  const home = await db.tripId(IDS.routeA1, 'to_home');
  assert.equal((await db.rpc(IDS.driverA, 'start_trip', { p_trip: home })).ok, true);

  await db.rpc(PA, 'platform_set_company_status', { p_company: IDS.companyA, p_suspended: false, p_reason: 'تم السداد' });
  assert.ok(await newStudent(db));
  const log = await db.admin(`select action, data->>'reason' reason from public.audit_log where company_id is null and entity_id = $1
                                order by created_at, id`, [IDS.companyA]);
  assert.deepEqual(log.map((l) => [l.action, l.reason]), [['company.suspend', 'لم تسدد الفاتورة'], ['company.reactivate', 'تم السداد']]);
  await assert.rejects(db.rpc(PA, 'platform_set_company_status', { p_company: randomUUID(), p_suspended: true, p_reason: 'سبب واضح' }), NF);
}));

test('subscription states: trial, active, past_due (grace), expired, canceled; who sees the banner data', () => withDb(async (db) => {
  await addStaff(db);
  const state = async () => (await db.rpc(IDS.ownerA, 'company_subscription', { p_company: IDS.companyA })).state;
  assert.equal(await state(), 'active');
  const s = await db.rpc(IDS.ownerA, 'company_subscription', { p_company: IDS.companyA });
  assert.equal(s.my_role, 'owner');
  assert.equal(s.plan_name, 'الباقة الأساسية');
  assert.deepEqual(s.usage, { students: 3, buses: 2 });
  assert.equal(s.invoices.length, 2);
  // staff see the state (banner) but not the invoices; crew, parents and other companies see nothing
  const st = await db.rpc(STAFF, 'company_subscription', { p_company: IDS.companyA });
  assert.deepEqual([st.state, st.my_role, st.invoices], ['active', 'staff', []]);
  for (const who of [IDS.driverA, IDS.attendantA, IDS.parentA1, IDS.ownerB, PA]) {
    await assert.rejects(db.rpc(who, 'company_subscription', { p_company: IDS.companyA }), NF, who);
  }

  await setSub(db, `paid_until = app.today_riyadh() - 3`);
  assert.equal(await state(), 'past_due');
  assert.ok(await newStudent(db), 'grace days: still allowed');
  await setSub(db, `paid_until = app.today_riyadh() - 8`);
  assert.equal(await state(), 'expired');
  await assert.rejects(newStudent(db), pgError('subscription_inactive'));
  await setSub(db, `paid_until = null, trial_ends_on = app.today_riyadh()`);
  assert.equal(await state(), 'trial');
  await setSub(db, `trial_ends_on = app.today_riyadh() - 1`);
  assert.equal(await state(), 'expired', 'a trial that ended has no grace');
  // reactivating an archived student is growth too
  await db.admin(`update public.students set status = 'inactive' where id = $1`, [IDS.lina]);
  await assert.rejects(db.rpc(IDS.ownerA, 'set_student_status', { p_student: IDS.lina, p_status: 'active' }), pgError('subscription_inactive'));

  const set = await db.rpc(PA, 'platform_set_subscription', { p_company: IDS.companyA, p_plan: PLAN, p_billing_period: 'term',
    p_trial_ends_on: null, p_paid_until: (await db.admin(`select (app.today_riyadh() + 90)::text d`))[0].d, p_grace_days: 5,
    p_reason: 'تحويل بنكي' });
  assert.deepEqual([set.state, set.billing_period, set.grace_days], ['active', 'term', 5]);
  await db.rpc(IDS.ownerA, 'set_student_status', { p_student: IDS.lina, p_status: 'active' });
  for (const bad of [{ p_reason: '' }, { p_billing_period: 'week' }, { p_grace_days: 99 }]) {
    await assert.rejects(db.rpc(PA, 'platform_set_subscription', { p_company: IDS.companyA, p_plan: PLAN, p_billing_period: 'month',
      p_trial_ends_on: null, p_paid_until: null, p_grace_days: 7, p_reason: 'سبب واضح', ...bad }), pgError('invalid_input'));
  }
  await assert.rejects(db.rpc(PA, 'platform_set_subscription', { p_company: IDS.companyA, p_plan: PLAN_SMALL, p_billing_period: 'term',
    p_trial_ends_on: null, p_paid_until: null, p_grace_days: 7, p_reason: 'سبب واضح' }), pgError('invalid_plan'));

  const c = await db.rpc(PA, 'platform_cancel_subscription', { p_company: IDS.companyA, p_reason: 'طلب الشركة' });
  assert.equal(c.state, 'canceled');
  await assert.rejects(newStudent(db), pgError('subscription_inactive'));
  await assert.rejects(db.rpc(PA, 'platform_cancel_subscription', { p_company: IDS.companyA, p_reason: 'مرة ثانية' }), NF);
  const subs = await db.rpc(PA, 'platform_subscriptions');
  assert.deepEqual(subs.map((x) => [x.company_name, x.state]).sort(), [['مسارات الشمال (تجريبي)', 'trial'], ['نقل الواحة (تجريبي)', 'canceled']].sort());
  const log = await db.admin(`select action, data->>'reason' reason from public.audit_log where company_id is null order by created_at, id`);
  assert.deepEqual(log.map((l) => [l.action, l.reason]), [['subscription.set', 'تحويل بنكي'], ['subscription.cancel', 'طلب الشركة']]);
}));

test('plan limits and feature flags are enforced on the server', () => withDb(async (db) => {
  await db.admin(`update public.plans set max_students = 3, max_buses = 2 where id = $1`, [PLAN]);
  await assert.rejects(newStudent(db), pgError('plan_limit'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_bus', { p_company: IDS.companyA, p_bus: null, p_label: 'باص 9', p_plate: 'ر ي ض 9009',
    p_capacity: 30 }), pgError('plan_limit'));
  // archive one, add one: fits again; reactivating the archived one does not
  await db.rpc(IDS.ownerA, 'set_student_status', { p_student: IDS.lina, p_status: 'inactive' });
  const id = await newStudent(db);
  assert.ok(id);
  await assert.rejects(db.rpc(IDS.ownerA, 'set_student_status', { p_student: IDS.lina, p_status: 'active' }), pgError('plan_limit'));
  // editing an existing student is not growth
  await db.rpc(IDS.ownerA, 'save_student', { p_company: IDS.companyA, p_student: IDS.sara, p_full_name: 'سارة', p_grade: null,
    p_school: IDS.schoolA, p_home_stop_label: null });

  await db.admin(`update public.plans set features = '{"payments": false, "messages": false}' where id = $1`, [PLAN]);
  await assert.rejects(db.rpc(IDS.ownerA, 'issue_invoices', { p_company: IDS.companyA, p_plan: IDS.planA, p_period: 'مارس 2027',
    p_due_on: await today(db) }), pgError('feature_off'));
  await assert.rejects(db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'مرحبا', p_student: null }), pgError('feature_off'));
  // company B (no limits hit, features on) is unaffected
  await db.admin(`update public.company_subscriptions set plan_id = $1 where company_id = $2`, [PLAN_SMALL, IDS.companyB]);
  assert.ok(await db.rpc(IDS.ownerB, 'save_student', { p_company: IDS.companyB, p_student: null, p_full_name: 'سلمان', p_grade: null,
    p_school: null, p_home_stop_label: null }));
}));

test('platform invoices: amount from the plan, one open at a time, cancel with reason; no client can mark paid', () => withDb(async (db) => {
  await assert.rejects(db.rpc(PA, 'platform_issue_invoice', { p_company: IDS.companyA }), pgError('invoice_open'));
  const b = await db.rpc(PA, 'platform_issue_invoice', { p_company: IDS.companyB });
  assert.equal(b.amount_halalas, 50000);
  assert.equal(b.status, 'due');
  assert.equal(b.period_start, await today(db), 'trial company: from today');
  await assert.rejects(db.rpc(PA, 'platform_issue_invoice', { p_company: randomUUID() }), NF);

  // owner of B sees it; owner of A does not
  assert.equal((await db.rpc(IDS.ownerB, 'company_subscription', { p_company: IDS.companyB })).invoices[0].id, b.id);
  assert.equal((await db.as(IDS.ownerA, `select count(*)::int n from public.platform_invoices where id = $1`, [b.id]))[0].n, 0);

  await assert.rejects(db.rpc(PA, 'platform_cancel_invoice', { p_invoice: b.id, p_reason: '' }), pgError('invalid_input'));
  const c = await db.rpc(PA, 'platform_cancel_invoice', { p_invoice: b.id, p_reason: 'خطأ في الباقة' });
  assert.equal(c.status, 'canceled');
  await assert.rejects(db.rpc(PA, 'platform_cancel_invoice', { p_invoice: b.id, p_reason: 'مرة ثانية' }), pgError('invalid_state'));

  // term: 3 months from the plan's term price, starting after paid_until
  await db.admin(`update public.company_subscriptions set billing_period = 'term', paid_until = app.today_riyadh() + 10 where company_id = $1`, [IDS.companyB]);
  const t = await db.rpc(PA, 'platform_issue_invoice', { p_company: IDS.companyB });
  assert.equal(t.amount_halalas, 135000);
  const [p] = await db.admin(`select (app.today_riyadh() + 11)::text s, ((app.today_riyadh() + 11 + interval '3 months')::date - 1)::text e`);
  assert.deepEqual([t.period_start, t.period_end], [p.s, p.e]);
  assert.deepEqual((await db.rpc(PA, 'platform_invoices', { p_status: 'open' })).map((x) => x.id).sort(), [A_DUE, t.id].sort());
  assert.deepEqual((await db.rpc(PA, 'platform_invoices', { p_status: 'canceled' })).map((x) => x.id), [b.id]);

  for (const who of [IDS.ownerA, IDS.ownerB, IDS.parentA1, IDS.driverA, PA]) {
    await assert.rejects(db.as(who, `update public.platform_invoices set status = 'paid'`), { code: '42501' });
    await assert.rejects(db.as(who, `update public.company_subscriptions set paid_until = '2099-01-01'`), { code: '42501' });
    await assert.rejects(db.as(who, `insert into public.platform_payments(company_id, invoice_id, amount_halalas, status)
                                     values ('${IDS.companyA}', '${A_DUE}', 50000, 'captured')`), { code: '42501' });
  }
  const log = await db.admin(`select action from public.audit_log where company_id is null order by created_at, id`);
  assert.deepEqual(log.map((l) => l.action), ['platform_invoice.issue', 'platform_invoice.cancel', 'platform_invoice.issue']);
}));

test('platform payment: only the company owner pays; confirm (service) checks kind, amount and mode; paid extends paid_until', () => withDb(async (db) => {
  await addStaff(db);
  for (const who of [IDS.ownerB, STAFF, IDS.driverA, IDS.parentA1, PA]) {
    await assert.rejects(db.rpc(who, 'create_platform_payment', { p_invoice: A_DUE }), NF, who);
  }
  const pid = await db.rpc(IDS.ownerA, 'create_platform_payment', { p_invoice: A_DUE });
  assert.equal(await db.rpc(IDS.ownerA, 'create_platform_payment', { p_invoice: A_DUE }), pid, 'same open payment reused');
  for (const who of [IDS.ownerB, IDS.parentA1, PA]) {
    await assert.rejects(db.rpc(who, 'my_platform_payment', { p_payment: pid }), NF);
    await assert.rejects(db.rpc(who, 'platform_pay_status_check', { p_payment: pid }), NF);
  }
  const ctx = await db.service('platform_pay_charge_context', { p_payment: pid });
  assert.deepEqual([ctx.kind, ctx.amount_halalas, ctx.live_mode, ctx.company_id], ['platform', 50000, false, IDS.companyA]);
  assert.equal(await db.service('platform_pay_tap_secret'), 'local-fake-tap-key-platform');
  assert.equal(await db.service('platform_pay_claim_charge', { p_payment: pid }), true);
  assert.equal(await db.service('platform_pay_claim_charge', { p_payment: pid }), false);
  await db.service('attach_platform_charge', { p_payment: pid, p_charge_id: 'chg_PLAT0001' });

  const meta = { kind: 'platform', payment_id: pid, invoice_id: A_DUE, company_id: IDS.companyA };
  const confirm = (over = {}) => db.service('confirm_platform_charge', { p_payment: pid, p_charge_id: 'chg_PLAT0001', p_status: 'CAPTURED',
    p_amount_halalas: 50000, p_currency: 'SAR', p_metadata: meta, p_reference: 'ref1', p_live_mode: false, ...over });
  for (const bad of [{ p_metadata: { ...meta, kind: undefined } }, { p_metadata: { ...meta, invoice_id: IDS.invSaraJan } },
    { p_amount_halalas: 100 }, { p_currency: 'USD' }, { p_live_mode: true }, { p_charge_id: 'chg_OTHER001' }]) {
    assert.equal((await confirm(bad)).error, 'charge_mismatch', JSON.stringify(bad));
  }
  // a fee confirm never settles a platform payment id (and the other way round)
  await assert.rejects(db.service('confirm_tap_charge', { p_payment: pid, p_charge_id: 'chg_PLAT0001', p_status: 'CAPTURED',
    p_amount_halalas: 50000, p_currency: 'SAR', p_metadata: meta }), NF);
  // live platform account: a reply without live_mode is a mismatch (fail closed)
  await db.admin(`update public.app_settings set value = 'true' where key = 'platform_tap_live_mode'`);
  assert.equal((await confirm({ p_live_mode: null })).error, 'charge_mismatch');
  await db.admin(`update vault.secrets set secret = 'sk_test_fake' where name = 'tap_secret_platform'`);
  await assert.rejects(db.service('platform_pay_tap_secret'), pgError('tap_key_mode'), 'test key on a live platform account');
  await db.admin(`update vault.secrets set secret = 'local-fake-tap-key-platform' where name = 'tap_secret_platform'`);
  await db.admin(`update public.app_settings set value = 'false' where key = 'platform_tap_live_mode'`);

  const before = (await db.admin(`select paid_until::text p from public.company_subscriptions where company_id = $1`, [IDS.companyA]))[0].p;
  const ok = await confirm();
  assert.deepEqual([ok.ok, ok.status, ok.invoice_status], [true, 'captured', 'paid']);
  const [inv] = await db.admin(`select status, paid_at, period_end::text pe from public.platform_invoices where id = $1`, [A_DUE]);
  assert.equal(inv.status, 'paid');
  const after = (await db.admin(`select paid_until::text p from public.company_subscriptions where company_id = $1`, [IDS.companyA]))[0].p;
  assert.ok(after > before);
  assert.equal(after, inv.pe);
  assert.equal((await confirm()).changed, false, 'idempotent');
  const mine = await db.rpc(IDS.ownerA, 'my_platform_payment', { p_payment: pid });
  assert.deepEqual([mine.status, mine.invoice_status, mine.paid_until, mine.kind], ['captured', 'paid', after, 'platform']);
  await assert.rejects(db.rpc(IDS.ownerA, 'create_platform_payment', { p_invoice: A_DUE }), pgError('invoice_not_payable'));
  const log = await db.admin(`select action from public.audit_log where company_id is null order by created_at, id`);
  assert.deepEqual(log.map((l) => l.action), ['platform_invoice.paid']);
  assert.ok((await db.admin(`select count(*)::int n from public.audit_log where company_id = $1 and action like 'platform_payment.%'`,
    [IDS.companyA]))[0].n >= 3);
}));

test('platform payment captured after the invoice was canceled → refund_due, nothing extended', () => withDb(async (db) => {
  const pid = await db.rpc(IDS.ownerA, 'create_platform_payment', { p_invoice: A_DUE });
  await db.service('attach_platform_charge', { p_payment: pid, p_charge_id: 'chg_PLAT0002' });
  await assert.rejects(db.rpc(PA, 'platform_cancel_invoice', { p_invoice: A_DUE, p_reason: 'خطأ' }), pgError('payment_pending'));
  await db.admin(`update public.platform_payments set updated_at = now() - interval '1 hour' where id = $1`, [pid]);
  await db.rpc(PA, 'platform_cancel_invoice', { p_invoice: A_DUE, p_reason: 'خطأ' });
  const before = (await db.admin(`select paid_until from public.company_subscriptions where company_id = $1`, [IDS.companyA]))[0];
  const r = await db.service('confirm_platform_charge', { p_payment: pid, p_charge_id: 'chg_PLAT0002', p_status: 'CAPTURED',
    p_amount_halalas: 50000, p_currency: 'SAR', p_metadata: { kind: 'platform', payment_id: pid, invoice_id: A_DUE, company_id: IDS.companyA },
    p_reference: null, p_live_mode: false });
  assert.deepEqual([r.status, r.needs_refund], ['refund_due', true]);
  assert.deepEqual((await db.admin(`select paid_until from public.company_subscriptions where company_id = $1`, [IDS.companyA]))[0], before);
  assert.equal((await db.rpc(PA, 'platform_invoices', { p_status: null })).find((x) => x.id === A_DUE).needs_refund, true);
  // stale payments expire; rechecks list only charged pending ones
  const due = await db.service('platform_pay_due_rechecks', { p_limit: 10 });
  assert.equal(due.expired, 0);
}));

test('privacy (R-62): the platform admin reads no child, parent, medical, message, location or parent-payment data', () => withDb(async (db) => {
  // fixtures so that every table has rows
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 24.74, p_lng: 46.70 });
  await db.rpc(IDS.ownerA, 'set_student_medical_note', { p_student: IDS.sara, p_notes: 'حساسية' }).catch(() => {});
  const pay = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan });

  const refused = [
    ['owner_overview', { p_company: IDS.companyA }], ['owner_students', { p_company: IDS.companyA }],
    ['owner_student', { p_student: IDS.sara }], ['owner_trips', { p_company: IDS.companyA, p_from: null, p_to: null }],
    ['owner_trip', { p_trip: trip }], ['owner_setup', { p_company: IDS.companyA }],
    ['owner_payments', { p_company: IDS.companyA, p_period: null }], ['owner_invoice', { p_invoice: IDS.invSaraJan }],
    ['owner_report', { p_company: IDS.companyA, p_kind: 'attendance', p_from: null, p_to: null }],
    ['owner_announcements', { p_company: IDS.companyA }], ['owner_conversations', { p_company: IDS.companyA, p_filter: null }],
    ['owner_conversation', { p_conversation: IDS.convA1 }], ['student_medical', { p_student: IDS.sara }],
    ['track_child', { p_student: IDS.sara }], ['trip_roster', { p_trip: trip }],
    ['child_history', { p_student: IDS.sara, p_days: 30 }], ['child_month_history', { p_student: IDS.sara, p_month: null }],
    ['my_invoice', { p_invoice: IDS.invSaraJan }], ['my_payment', { p_payment: pay }],
    ['my_conversation', { p_company: IDS.companyA }], ['company_subscription', { p_company: IDS.companyA }],
  ];
  for (const [fn, args] of refused) {
    let out;
    try { out = await db.rpc(PA, fn, args); } catch (e) { out = e; }
    const empty = out instanceof Error || out === null || (Array.isArray(out) && out.length === 0)
      || (out && out.allowed === false && Object.keys(out).length === 1)
      || (out && typeof out === 'object' && Object.keys(out).length === 0);
    assert.ok(empty, `${fn} leaked ${JSON.stringify(out).slice(0, 120)}`);
  }
  assert.deepEqual(await db.rpc(PA, 'my_invoices'), { invoices: [], receipts: [], total_due_halalas: 0 });
  for (const fn of ['my_children', 'my_trips_today', 'my_conversations', 'my_staff_invites']) {
    const out = await db.rpc(PA, fn, {}).catch(() => []);
    assert.deepEqual(out, [], fn);
  }
  assert.deepEqual(await db.rpc(PA, 'my_notifications', { p_limit: 50 }), { items: [], unread: 0 });

  for (const table of ['students', 'guardians', 'student_guardians', 'authorized_receivers', 'messages', 'conversations',
    'bus_positions', 'trips', 'trip_students', 'trip_events', 'alerts', 'notifications', 'payments', 'fee_invoices', 'fee_plans',
    'absences', 'push_subscriptions', 'routes', 'stops', 'memberships', 'staff_invites', 'platform_payments']) {
    const n = (await db.as(PA, `select count(*)::int n from public.${table}`).catch(() => [{ n: 0 }]))[0].n;
    assert.equal(n, 0, `platform admin reads ${table}`);
  }
  // the company's own audit log is not the platform's
  assert.equal((await db.as(PA, `select count(*)::int n from public.audit_log where company_id is not null`))[0].n, 0);

  // and the platform's answers carry no child, parent or place
  const all = JSON.stringify([await db.rpc(PA, 'platform_companies'), await db.rpc(PA, 'platform_company', { p_company: IDS.companyA }),
    await db.rpc(PA, 'platform_subscriptions'), await db.rpc(PA, 'platform_invoices', { p_status: null }),
    await db.rpc(PA, 'platform_log', { p_limit: 100 })]);
  for (const secret of ['سارة', 'عمر', 'لينا', 'حساسية', '24.74', IDS.sara, IDS.parentA1, '966500000105']) {
    assert.ok(!all.includes(secret), `platform output contains ${secret}`);
  }
}));

test('platform log: platform actions only, newest first, readable by the platform admin only', () => withDb(async (db) => {
  await db.rpc(PA, 'platform_set_company_status', { p_company: IDS.companyB, p_suspended: true, p_reason: 'سبب أول' });
  await db.rpc(PA, 'platform_set_company_status', { p_company: IDS.companyB, p_suspended: false, p_reason: 'سبب ثاني' });
  await db.rpc(IDS.ownerA, 'save_company_settings', { p_company: IDS.companyA, p_name: 'نقل الواحة (تجريبي)', p_phone: null,
    p_near_alert_minutes: 5, p_absence_cutoff_minutes: 60 }).catch(() => {});
  const log = await db.rpc(PA, 'platform_log', { p_limit: 10 });
  assert.deepEqual(log.map((l) => [l.action, l.company_name, l.data.reason]),
    [['company.reactivate', 'مسارات الشمال (تجريبي)', 'سبب ثاني'], ['company.suspend', 'مسارات الشمال (تجريبي)', 'سبب أول']]);
  // a company owner never reads platform-level rows
  assert.equal((await db.as(IDS.ownerB, `select count(*)::int n from public.audit_log where company_id is null`))[0].n, 0);
}));
