// Stage 2-3 surface (migrations 20261230000100..0300): owner dashboard RPCs, staff invites,
// held notifications + undo, server-time trips, resolve_blocked_trip, announcement targeting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable, uuid } from './helpers.mjs';
import { twoCompanies, freshPhone } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function as(c, uid, sql, args = []) {
  await asAdmin(c);
  if (uid === 'anon') await actAs(c, null, 'anon');
  else await actAs(c, uid);
  return attempt(c, sql, args);
}
const today = `(now() at time zone 'Asia/Riyadh')::date`;

/** Like as(), but every effect is rolled back (so each caller sees the same starting state). */
async function probe(c, uid, sql, args = []) {
  await asAdmin(c);
  await c.query('savepoint probe');
  try {
    if (uid === 'anon') await actAs(c, null, 'anon');
    else await actAs(c, uid);
    return await attempt(c, sql, args);
  } finally {
    await c.query('rollback to savepoint probe');
    await c.query('release savepoint probe');
  }
}

// --------------------------------------------------------------------------------------------
// Every new company RPC: who may call it. 'mgr' = owner + staff; 'owner' = owner only.
function calls(A) {
  return [
    ['mgr', `select public.owner_overview($1)`, [A.id]],
    ['mgr', `select public.owner_students($1)`, [A.id]],
    ['mgr', `select public.owner_student($1)`, [A.student]],
    ['mgr', `select public.owner_setup($1)`, [A.id]],
    ['mgr', `select public.owner_trips($1)`, [A.id]],
    ['mgr', `select public.owner_trip($1)`, [A.trip]],
    ['mgr', `select public.owner_announcements($1)`, [A.id]],
    ['mgr', `select public.owner_report($1, 'attendance', ${today} - 7, ${today})`, [A.id]],
    ['mgr', `select public.owner_report($1, 'handovers', ${today} - 7, ${today})`, [A.id]],
    ['owner', `select public.owner_report($1, 'medical_log', ${today} - 7, ${today})`, [A.id]],
    ['owner', `select public.owner_report($1, 'audit', ${today} - 7, ${today})`, [A.id]],
    ['owner', `select public.save_company_settings($1, 'شركة معدلة', null, 2, 30)`, [A.id]],
    ['mgr', `select public.save_school($1, null, 'مدرسة جديدة', 'حي')`, [A.id]],
    ['mgr', `select public.save_bus($1, null, 'باص', 'ZZZ 9', 20)`, [A.id]],
    ['mgr', `select public.set_bus_active($1, true)`, [A.bus]],
    ['mgr', `select public.save_route($1, null, 'مسار جديد', $2, null, null, null, null, null)`, [A.id, A.school]],
    ['mgr', `select public.set_route_active($1, true)`, [A.route]],
    ['mgr', `select public.save_route_stops($1, jsonb_build_array(jsonb_build_object('id', $2::text, 'name', 'محطة')))`, [A.route, A.stop]],
    ['mgr', `select public.save_student($1, null, 'طالب جديد', null, null)`, [A.id]],
    ['mgr', `select public.set_student_status($1, 'active')`, [A.student2]],
    ['mgr', `select public.assign_student($1, $2, $3)`, [A.student2, A.route, A.stop]],
    ['mgr', `select public.assign_trip($1, $2, $3, $4)`, [A.tripPlanned, A.bus, A.driver, A.attendant]],
    ['mgr', `select public.cancel_trip($1, 'عطل')`, [A.tripPlanned]],
    ['mgr', `select public.save_holiday($1, null, ${today} + 40, ${today} + 40, 'إجازة')`, [A.id]],
    ['mgr', `select public.post_announcement($1, 'all', null, 'تنبيه للجميع')`, [A.id]],
    ['mgr', `select public.create_invite($1, '0551231231')`, [A.student]],
    ['owner', `select public.invite_staff($1, '0559998877', 'driver', 'سائق جديد')`, [A.id]],
    ['owner', `select public.set_member_active((select id from public.memberships where user_id = $1 and role = 'driver'), false)`, [A.driver]],
    // stage 4-5 (round 4): payments, messages; A.plan / A.refundDue are made by preparePay4()
    ['mgr', `select public.owner_payments($1)`, [A.id]],
    ['mgr', `select public.owner_invoice($1)`, [A.invoice]],
    ['mgr', `select public.issue_invoices($1, $2, 'مارس 2027', ${today} + 5)`, [A.id, A.plan]],
    ['owner', `select public.save_fee_plan($1, null, 'خطة', null, null, 'month', 30000)`, [A.id]],
    ['owner', `select public.set_fee_plan_active($1, false)`, [A.plan]],
    ['owner', `select public.discount_invoice($1, 5000, 'خصم أخوة')`, [A.invoice]],
    ['owner', `select public.cancel_invoice($1, 'انسحب الطالب')`, [A.invoice]],
    ['owner', `select public.mark_payment_refunded($1, 'رد من لوحة Tap')`, [A.refundDue]],
    ['mgr', `select public.owner_conversations($1)`, [A.id]],
    ['mgr', `select public.owner_conversation($1)`, [A.conversation]],
    ['mgr', `select public.send_company_message($1, 'أهلًا، تم استلام رسالتك')`, [A.conversation]],
    ['owner', `select public.set_conversation_closed($1, true)`, [A.conversation]],
    // stage 6: the company side of platform billing
    ['mgr', `select public.company_subscription($1)`, [A.id]],
    ['owner', `select public.create_platform_payment($1)`, [A.pinvoice]],
    ['owner', `select public.my_platform_payment($1)`, [A.ppayment]],
    ['owner', `select public.platform_pay_status_check($1)`, [A.ppayment]],
  ];
}

/** A fee plan and a refund_due payment (Tap captured it after the invoice was canceled). */
async function preparePay4(c, A) {
  await asAdmin(c);
  A.plan = (await c.query(`insert into public.fee_plans(company_id, name, period, amount_halalas) values ($1,'شهري','month',35000) returning id`, [A.id])).rows[0].id;
  const inv = (await c.query(`insert into public.fee_invoices(company_id, student_id, title, amount_halalas, subtotal_halalas, period)
                              values ($1,$2,'رسوم',35000,35000,'فبراير 2027') returning id`, [A.id, A.student])).rows[0].id;
  A.refundDue = (await c.query(`insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas) values ($1,$2,$3,35000) returning id`,
    [A.id, inv, A.guardian])).rows[0].id;
  await c.query(`update public.payments set status='refund_due', needs_refund=true, tap_charge_id='chg_MATRIX0001' where id=$1`, [A.refundDue]);
  const plan = (await c.query(`select id from public.plans where is_active limit 1`)).rows[0].id;
  const sub = (await c.query(`insert into public.company_subscriptions(company_id, plan_id, starts_on, trial_ends_on) values ($1,$2,current_date,current_date + 14)
                              on conflict (company_id) do update set plan_id = excluded.plan_id returning id`, [A.id, plan])).rows[0].id;
  A.pinvoice = (await c.query(`insert into public.platform_invoices(company_id, subscription_id, amount_halalas, period_start, period_end, due_on)
                               values ($1,$2,20000,current_date,current_date + 30,current_date + 7) returning id`, [A.id, sub])).rows[0].id;
  A.ppayment = (await c.query(`insert into public.platform_payments(company_id, invoice_id, payer_user_id, amount_halalas) values ($1,$2,$3,20000) returning id`,
    [A.id, A.pinvoice, A.owner])).rows[0].id;
}

t('every new company RPC: owner allowed; staff only for manager work; parent, crew, other company, platform admin refused', async () => {
  await tx(async (c) => {
    const { A, B, admin } = await twoCompanies(c);
    await preparePay4(c, A);
    const problems = [];
    for (const [level, sql, args] of calls(A)) {
      const own = await probe(c, A.owner, sql, args);
      if (!own.ok) problems.push(`owner refused: ${sql} -> ${own.error}`);
      const st = await probe(c, A.staff, sql, args);
      if (level === 'mgr' && !st.ok) problems.push(`staff refused manager work: ${sql} -> ${st.error}`);
      if (level === 'owner' && st.ok) problems.push(`staff allowed owner-only: ${sql}`);
      for (const [who, uid] of [['parent', A.parent], ['driver', A.driver], ['attendant', A.attendant],
                               ['ownerB', B.owner], ['staffB', B.staff], ['platform', admin]]) {
        const r = await probe(c, uid, sql, args);
        if (r.ok) problems.push(`${who} allowed: ${sql}`);
        else if (!/not_found|invalid_input|permission denied/.test(r.error)) problems.push(`${who}: ${sql} -> unexpected ${r.error}`);
      }
      const an = await probe(c, 'anon', sql, args);
      if (an.ok || !/permission denied/.test(an.error)) problems.push(`anon: ${sql} -> ${an.ok ? 'allowed' : an.error}`);
    }
    await asAdmin(c);
    assert.deepEqual(problems, [], problems.join('\n'));
  });
});

t('cross-company references are refused inside owner writes (F-6 and composite tenancy)', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const tries = [
      [`select public.save_route($1, null, 'x y', $2, null, $3, null, null, null)`, [A.id, A.school, B.driver], /invalid_crew/],
      [`select public.save_route($1, null, 'x y', $2, null, $3, null, null, null)`, [A.id, A.school, A.parent], /invalid_crew/],
      [`select public.save_route($1, null, 'x y', $2, null, $3, null, null, null)`, [A.id, A.school, A.attendant], /invalid_crew/],
      [`select public.save_route($1, null, 'x y', $2, null, null, null, null, null)`, [A.id, B.school], /invalid_input/],
      [`select public.save_route($1, null, 'x y', $2, $3, null, null, null, null)`, [A.id, A.school, B.bus], /invalid_input/],
      [`select public.assign_trip($1, $2, $3, null)`, [A.tripPlanned, A.bus, B.driver], /invalid_crew/],
      [`select public.assign_trip($1, $2, $3, null)`, [A.tripPlanned, B.bus, A.driver], /invalid_input/],
      [`select public.assign_student($1, $2, $3)`, [A.student2, B.route, B.stop], /not_found/],
      [`select public.assign_student($1, $2, $3)`, [A.student2, A.route, B.stop], /invalid_input/],
      [`select public.save_route_stops($1, jsonb_build_array(jsonb_build_object('id', $2::text, 'name', 'x')))`, [A.route, B.stop], /invalid_input/],
      [`select public.save_student($1, $2, 'اسم', null, null)`, [A.id, B.student], /not_found/],
      [`select public.save_student($1, null, 'اسم', null, $2)`, [A.id, B.school], /invalid_input/],
      [`select public.post_announcement($1, 'route', $2, 'نص')`, [A.id, B.route], /not_found/],
      [`select public.post_announcement($1, 'school', $2, 'نص')`, [A.id, B.school], /not_found/],
      [`select public.save_school($1, $2, 'اسم', null)`, [A.id, B.school], /not_found/],
      [`select public.save_bus($1, $2, 'x', 'QQ 1', 10)`, [A.id, B.bus], /not_found/],
    ];
    const bad = [];
    for (const [sql, args, re] of tries) {
      const r = await as(c, A.owner, sql, args);
      if (r.ok || !re.test(r.error)) bad.push(`${sql} [${args.join(',')}] -> ${r.ok ? 'ALLOWED' : r.error}`);
    }
    await asAdmin(c);
    assert.deepEqual(bad, [], bad.join('\n'));
  });
});

// --------------------------------------------------------------------- held notifications + undo
t('held notifications (undo window) are invisible to parents through every path until due', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const b = await as(c, A.attendant, `select public.record_board($1, $2, null, $3) j`, [A.trip, A.student, uuid()]);
    assert.ok(b.ok, b.error);
    const tbl = await as(c, A.parent, `select count(*)::int n from public.notifications where kind = 'boarded'`);
    assert.equal(tbl.rows[0].n, 0, 'held notification visible in table');
    const rpc = await as(c, A.parent, `select public.my_notifications() j`);
    assert.equal(rpc.rows[0].j.items.filter((x) => x.kind === 'boarded').length, 0, 'held notification in my_notifications');
    assert.equal(rpc.rows[0].j.unread, 0);
    const mr = await as(c, A.parent, `select public.mark_notifications_read() n`);
    assert.equal(mr.rows[0].n, 0, 'held notification could be marked read');
    await asAdmin(c);
    await c.query(`update public.notifications set deliver_after = now() - interval '1 second' where kind='boarded'`);
    const due = await as(c, A.parent, `select public.my_notifications() j`);
    assert.equal(due.rows[0].j.items.filter((x) => x.kind === 'boarded').length, 1);
  });
});

t('undo: only the recorder, only within 10 s, only while running; cancels held notifications; audited', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const ev = uuid();
    await as(c, A.attendant, `select public.record_board($1, $2, null, $3)`, [A.trip, A.student, ev]);
    for (const u of [A.driver, A.owner, A.parent, B.attendant]) {
      const r = await as(c, u, `select public.undo_trip_event($1, $2) j`, [A.trip, ev]);
      assert.equal(r.ok, false, `undo allowed for ${u}`);
      assert.match(r.error, /not_found/);
    }
    const ok = await as(c, A.attendant, `select public.undo_trip_event($1, $2) j`, [A.trip, ev]);
    assert.ok(ok.ok, ok.error);
    assert.equal(ok.rows[0].j.cancelled_notifications, 1);
    await asAdmin(c);
    const st = (await c.query(`select status from public.trip_students where trip_id=$1 and student_id=$2`, [A.trip, A.student])).rows[0].status;
    assert.equal(st, 'expected');
    assert.equal((await c.query(`select count(*)::int n from public.notifications where trip_id=$1 and kind='boarded'`, [A.trip])).rows[0].n, 0);
    assert.equal((await c.query(`select count(*)::int n from public.audit_log where action='trip.undo' and entity_id=$1`, [A.trip])).rows[0].n, 1);
    // expired window
    const ev2 = uuid();
    await as(c, A.attendant, `select public.record_board($1, $2, null, $3)`, [A.trip, A.student, ev2]);
    await asAdmin(c);
    await c.query(`update public.trip_events set server_ts = now() - interval '11 seconds' where client_event_id=$1`, [ev2]);
    const late = await as(c, A.attendant, `select public.undo_trip_event($1, $2) j`, [A.trip, ev2]);
    assert.equal(late.ok, false);
    assert.match(late.error, /undo_expired/);
  });
});

t('undo cannot revert an end/start event or a child changed since', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const evB = uuid();
    await as(c, A.attendant, `select public.record_board($1, $2, null, $3)`, [A.trip, A.student, evB]);
    await as(c, A.attendant, `select public.record_drop($1, $2)`, [A.trip, A.student]);
    const r = await as(c, A.attendant, `select public.undo_trip_event($1, $2) j`, [A.trip, evB]);
    assert.equal(r.ok, false, 'board undone after the child was dropped');
    const evE = uuid();
    await as(c, A.driver, `select public.end_trip($1, $2)`, [A.trip, evE]);
    const r2 = await as(c, A.driver, `select public.undo_trip_event($1, $2) j`, [A.trip, evE]);
    assert.equal(r2.ok, false, 'end_trip undone');
  });
});

// --------------------------------------------------------------------- F-4 server time / driver only
t('F-4: start/end use server time; offline client times are clamped to [start, now]', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const old = new Date(Date.now() - 5 * 3600e3).toISOString();
    const s = await as(c, A.driver, `select public.sync_trip_events($1::jsonb) j`,
      [JSON.stringify([{ client_event_id: uuid(), trip_id: A.tripPlanned, kind: 'start', client_ts: old, payload: {} }])]);
    assert.ok(s.ok && s.rows[0].j[0].ok, JSON.stringify(s.rows?.[0]?.j || s.error));
    await asAdmin(c);
    const st = (await c.query(`select extract(epoch from now() - started_at)::int d from public.trips where id=$1`, [A.tripPlanned])).rows[0].d;
    assert.ok(st < 60, `started_at taken from the client (${st}s ago)`);
    // board record claiming 90 min before the server start -> stored at or after started_at
    const early = new Date(Date.now() - 90 * 60e3).toISOString();
    const fut = new Date(Date.now() + 90e3).toISOString();
    const b = await as(c, A.attendant, `select public.sync_trip_events($1::jsonb) j`,
      [JSON.stringify([{ client_event_id: uuid(), trip_id: A.tripPlanned, kind: 'board', client_ts: early, payload: { student_id: A.student } }])]);
    assert.ok(b.ok, b.error);
    await asAdmin(c);
    const row = (await c.query(`select boarded_at >= t.started_at a, boarded_at <= now() b from public.trip_students x
                                  join public.trips t on t.id = x.trip_id where x.trip_id=$1 and x.student_id=$2`, [A.tripPlanned, A.student])).rows[0];
    assert.deepEqual(row, { a: true, b: true });
    const d = await as(c, A.attendant, `select public.sync_trip_events($1::jsonb) j`,
      [JSON.stringify([{ client_event_id: uuid(), trip_id: A.tripPlanned, kind: 'drop', client_ts: fut, payload: { student_id: A.student, guardian_id: A.guardian } }])]);
    assert.ok(d.ok && d.rows[0].j[0].ok, JSON.stringify(d.rows?.[0]?.j || d.error));
    await asAdmin(c);
    const fu = (await c.query(`select dropped_at <= now() f from public.trip_students where trip_id=$1 and student_id=$2`, [A.tripPlanned, A.student])).rows[0].f;
    assert.equal(fu, true, 'future device time stored');
  });
});

t('only the driver starts/ends a trip and pushes positions; start not earlier than 60 min before schedule', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const a = await as(c, A.attendant, `select public.start_trip($1)`, [A.tripPlanned]);
    assert.match(a.error || '', /driver_only/);
    const e = await as(c, A.attendant, `select public.end_trip($1)`, [A.trip]);
    assert.match(e.error || '', /driver_only/);
    await asAdmin(c);
    await c.query(`update public.bus_positions set updated_at = now() - interval '1 minute', recorded_at = now() - interval '1 minute' where trip_id=$1`, [A.trip]);
    const p = await as(c, A.attendant, `select public.push_position($1, 24.8, 46.8)`, [A.trip]);
    assert.match(p.error || '', /driver_only/);
    await asAdmin(c);
    await c.query(`update public.trips set scheduled_at = now() + interval '3 hours' where id=$1`, [A.tripPlanned]);
    const early = await as(c, A.driver, `select public.start_trip($1)`, [A.tripPlanned]);
    assert.match(early.error || '', /too_early/);
  });
});

t('a canceled trip cannot be started, recorded on or tracked', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await as(c, A.owner, `select public.cancel_trip($1)`, [A.tripPlanned]);
    const s = await as(c, A.driver, `select public.start_trip($1)`, [A.tripPlanned]);
    assert.equal(s.ok, false);
    const b = await as(c, A.attendant, `select public.record_board($1, $2)`, [A.tripPlanned, A.student]);
    assert.equal(b.ok, false);
    // running trips cannot be canceled
    const r = await as(c, A.owner, `select public.cancel_trip($1)`, [A.trip]);
    assert.match(r.error || '', /trip_not_planned/);
  });
});

// --------------------------------------------------------------------- F-3 resolve_blocked_trip
async function blockHome(c, A) {
  await as(c, A.driver, `select public.start_trip($1)`, [A.tripPlanned]);
  await as(c, A.attendant, `select public.record_board($1, $2)`, [A.tripPlanned, A.student]);
  await as(c, A.attendant, `select public.report_handover_problem($1, $2, 'no_receiver')`, [A.tripPlanned, A.student]);
  const e = await as(c, A.driver, `select public.end_trip($1) j`, [A.tripPlanned]);
  assert.equal(e.rows[0].j.error, 'child_onboard');
}

t('F-3 resolve_blocked_trip: owner only (not staff, crew, parent, other company, platform), audited, parents told', async () => {
  await tx(async (c) => {
    const { A, B, admin } = await twoCompanies(c);
    await blockHome(c, A);
    for (const u of [A.staff, A.driver, A.attendant, A.parent, B.owner, admin]) {
      const r = await as(c, u, `select public.resolve_blocked_trip($1, $2, 'returned_to_school')`, [A.tripPlanned, A.student]);
      assert.equal(r.ok, false, `resolve allowed for ${u}`);
      assert.match(r.error, /not_found/);
    }
    const noName = await as(c, A.owner, `select public.resolve_blocked_trip($1, $2, 'handed_to_guardian_at_office')`, [A.tripPlanned, A.student]);
    assert.match(noName.error || '', /invalid_input/, 'handover at office without the collector\'s name');
    const ok = await as(c, A.owner, `select public.resolve_blocked_trip($1, $2, 'returned_to_office') j`, [A.tripPlanned, A.student]);
    assert.ok(ok.ok, ok.error);
    assert.equal(ok.rows[0].j.trip_status, 'completed');
    await asAdmin(c);
    assert.equal((await c.query(`select count(*)::int n from public.audit_log where action='trip.resolve' and entity_id=$1`, [A.tripPlanned])).rows[0].n, 1);
    assert.equal((await c.query(`select count(*)::int n from public.notifications where trip_id=$1 and kind='resolved'`, [A.tripPlanned])).rows[0].n, 1);
    assert.equal((await c.query(`select count(*)::int n from public.alerts where trip_id=$1 and resolved_at is null`, [A.tripPlanned])).rows[0].n, 0);
  });
});

t('F-3 resolve_blocked_trip refuses a child of another trip/company and a child not on board', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    await blockHome(c, A);
    const r1 = await as(c, A.owner, `select public.resolve_blocked_trip($1, $2, 'returned_to_school')`, [A.tripPlanned, B.student]);
    assert.match(r1.error || '', /not_found/);
    const r2 = await as(c, A.owner, `select public.resolve_blocked_trip($1, $2, 'returned_to_school')`, [A.trip, A.student]);
    assert.match(r2.error || '', /not_on_board/);
  });
});

// --------------------------------------------------------------------- staff invites (R-53)
t('staff invite: owner only; never role owner; activates only for that phone, only in that company', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const p = freshPhone();
    for (const u of [A.staff, A.driver, A.parent, B.owner]) {
      const r = await as(c, u, `select public.invite_staff($1, $2, 'driver', 'سائق')`, [A.id, p.local]);
      assert.equal(r.ok, false, `invite_staff allowed for ${u}`);
    }
    const own = await as(c, A.owner, `select public.invite_staff($1, $2, 'owner', 'مالك')`, [A.id, p.local]);
    assert.match(own.error || '', /invalid_input/, 'an owner role can be invited');
    const inv = await as(c, A.owner, `select public.invite_staff($1, $2, 'driver', 'سائق جديد') j`, [A.id, p.local]);
    assert.equal(inv.rows[0].j.status, 'pending');
    // someone else signs up: nothing happens
    await asAdmin(c);
    const other = crypto.randomUUID();
    await c.query(`insert into auth.users(id, phone) values ($1, $2)`, [other, freshPhone().auth]);
    assert.equal((await c.query(`select count(*)::int n from public.memberships where user_id=$1`, [other])).rows[0].n, 0);
    // the invited phone signs up: driver of A only
    const u = crypto.randomUUID();
    await c.query(`insert into auth.users(id, phone) values ($1, $2)`, [u, p.auth]);
    const m = (await c.query(`select company_id, role, is_active from public.memberships where user_id=$1`, [u])).rows;
    assert.deepEqual(m, [{ company_id: A.id, role: 'driver', is_active: true }]);
  });
});

t('staff invite: a revoked invite does not activate; clients cannot write staff_invites; staff cannot read them', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const p = freshPhone();
    const inv = await as(c, A.owner, `select public.invite_staff($1, $2, 'attendant', 'مرافقة') j`, [A.id, p.local]);
    await as(c, A.owner, `select public.revoke_staff_invite($1)`, [inv.rows[0].j.invite_id]);
    await asAdmin(c);
    const u = crypto.randomUUID();
    await c.query(`insert into auth.users(id, phone) values ($1, $2)`, [u, p.auth]);
    assert.equal((await c.query(`select count(*)::int n from public.memberships where user_id=$1`, [u])).rows[0].n, 0);
    const w = await as(c, A.owner, `insert into public.staff_invites(company_id, phone, role, full_name) values ($1, $2, 'staff', 'x y')`, [A.id, freshPhone().e164]);
    assert.match(w.error || '', /permission denied/);
    const rs = await as(c, A.staff, `select count(*)::int n from public.staff_invites`);
    assert.equal(rs.rows[0].n, 0);
    const rp = await as(c, A.parent, `select count(*)::int n from public.staff_invites`);
    assert.equal(rp.rows[0].n, 0);
  });
});

t('staff invite: inviting a phone that already has an account does not reveal that, nor make them staff without their acceptance', async () => {
  // invite_staff returns status 'active' (account exists) vs 'pending' (no account): a phone-enumeration
  // oracle for any company owner, and it silently turns e.g. a parent, or another company's driver, into
  // this company's crew (their app home switches to the company/crew screen).
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const p = freshPhone();
    const none = await as(c, A.owner, `select public.invite_staff($1, $2, 'driver', 'سائق') j`, [A.id, p.local]);
    await asAdmin(c);
    const bDriverPhone = (await c.query(`select phone from auth.users where id=$1`, [B.driver])).rows[0].phone;
    const exists = await as(c, A.owner, `select public.invite_staff($1, $2, 'driver', 'سائق') j`, [A.id, bDriverPhone]);
    assert.ok(exists.ok, exists.error);
    assert.equal(exists.rows[0].j.status, none.rows[0].j.status, 'response reveals whether the phone has an account');
    await asAdmin(c);
    const m = (await c.query(`select count(*)::int n from public.memberships where user_id=$1 and company_id=$2 and is_active`, [B.driver, A.id])).rows[0].n;
    assert.equal(m, 0, 'existing user became an active member of another company without accepting');
  });
});

t('staff invite: an old open invite (e.g. a recycled SIM months later) does not activate', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const p = freshPhone();
    const inv = await as(c, A.owner, `select public.invite_staff($1, $2, 'driver', 'سائق') j`, [A.id, p.local]);
    await asAdmin(c);
    await c.query(`update public.staff_invites set created_at = now() - interval '120 days' where id=$1`, [inv.rows[0].j.invite_id]);
    const u = crypto.randomUUID();
    await c.query(`insert into auth.users(id, phone) values ($1, $2)`, [u, p.auth]);
    const n = (await c.query(`select count(*)::int n from public.memberships where user_id=$1`, [u])).rows[0].n;
    assert.equal(n, 0, 'staff invites never expire: a 120-day-old invite made a new phone holder a driver');
  });
});

t('owner cannot deactivate another owner or themself; deactivated driver loses trip access at once', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    const ownerMember = (await c.query(`select id from public.memberships where user_id=$1 and role='owner'`, [A.owner])).rows[0].id;
    const r = await as(c, A.owner, `select public.set_member_active($1, false)`, [ownerMember]);
    assert.match(r.error || '', /invalid_input/);
    await asAdmin(c);
    const drv = (await c.query(`select id from public.memberships where user_id=$1 and role='driver'`, [A.driver])).rows[0].id;
    await as(c, A.owner, `select public.set_member_active($1, false)`, [drv]);
    const p = await as(c, A.driver, `select public.trip_roster($1)`, [A.trip]);
    assert.equal(p.ok, false);
  });
});

// --------------------------------------------------------------------- announcements (F-8)
t('F-8 announcements: route/school targeting reaches only those parents (table and notifications)', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    await asAdmin(c);
    // child 2 moves to another school and route
    const school2 = (await c.query(`insert into public.schools(company_id, name) values ($1,'مدرسة ٢') returning id`, [A.id])).rows[0].id;
    const route2 = (await c.query(`insert into public.routes(company_id, name, school_id) values ($1,'مسار ٢',$2) returning id`, [A.id, school2])).rows[0].id;
    const stop2 = (await c.query(`insert into public.route_stops(company_id, route_id, seq, name) values ($1,$2,1,'م') returning id`, [A.id, route2])).rows[0].id;
    await c.query(`update public.students set school_id=$1 where id=$2`, [school2, A.student2]);
    await c.query(`delete from public.route_students where student_id=$1`, [A.student2]);
    await c.query(`insert into public.route_students(company_id, route_id, student_id, stop_id) values ($1,$2,$3,$4)`, [A.id, route2, A.student2, stop2]);
    const r = await as(c, A.owner, `select public.post_announcement($1, 'route', $2, 'الباص متأخر') j`, [A.id, A.route]);
    assert.ok(r.ok, r.error);
    const s = await as(c, A.owner, `select public.post_announcement($1, 'school', $2, 'إجازة المدرسة ٢') j`, [A.id, school2]);
    assert.ok(s.ok, s.error);
    const see = async (u) => (await as(c, u, `select coalesce(array_agg(body order by body), '{}') b from public.announcements`)).rows[0].b;
    assert.deepEqual(await see(A.parent), ['الباص متأخر']);
    assert.deepEqual(await see(A.parent2), ['إجازة المدرسة ٢']);
    assert.deepEqual(await see(B.parent), []);
    const notes = async (u) => (await as(c, u, `select count(*)::int n from public.notifications where kind='announcement'`)).rows[0].n;
    assert.equal(await notes(A.parent), 1);
    assert.equal(await notes(A.parent2), 1);
    assert.equal(await notes(B.parent), 0);
    // schools: parent sees only own child's school
    const sch = await as(c, A.parent, `select count(*)::int n from public.schools where id=$1`, [school2]);
    assert.equal(sch.rows[0].n, 0);
  });
});

// --------------------------------------------------------------------- reports
t('owner_report: medical_log and audit are owner-only and contain no medical text', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await as(c, A.attendant, `select public.student_medical($1)`, [A.student]);
    const own = await as(c, A.owner, `select public.owner_report($1, 'medical_log', ${today} - 1, ${today})::text j`, [A.id]);
    assert.ok(own.ok, own.error);
    assert.ok(own.rows[0].j.includes('attendant'));
    assert.equal(own.rows[0].j.includes('ربو'), false);
    for (const k of ['medical_log', 'audit']) {
      const st = await as(c, A.staff, `select public.owner_report($1, $2, ${today} - 1, ${today})`, [A.id, k]);
      assert.match(st.error || '', /not_found/);
    }
    const big = await as(c, A.owner, `select public.owner_report($1, 'audit', ${today} - 400, ${today})`, [A.id]);
    assert.match(big.error || '', /invalid_date/, 'unbounded report range');
  });
});

t('F-10 rate-limited medical views are refused AND logged', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await c.query(`insert into app.rate_limits(key, window_start, hits) values ('medical:' || $1::text, now(), 1000)`, [A.attendant]);
    const r = await as(c, A.attendant, `select public.student_medical($1) j`, [A.student]);
    assert.equal(r.rows[0].j.allowed, false);
    assert.equal(r.rows[0].j.notes, undefined);
    await asAdmin(c);
    const n = (await c.query(`select count(*)::int n from public.medical_access_log where student_id=$1 and allowed=false and viewer_user_id=$2`, [A.student, A.attendant])).rows[0].n;
    assert.equal(n, 1);
  });
});

t('F-7 invite codes are HMAC-ed with a Vault key (not a fixed salt)', async () => {
  await tx(async (c) => {
    const r = await c.query(`select app.hash_invite_code('12345678') = encode(extensions.digest('busna-invite:12345678','sha256'),'hex') same,
                                    pg_get_functiondef('app.hash_invite_code(text)'::regprocedure) ~ 'invite_key' uses_key`);
    assert.deepEqual(r.rows[0], { same: false, uses_key: true });
    for (const role of ['anon', 'authenticated']) {
      const x = await c.query(`select has_function_privilege($1, 'app.invite_key()', 'EXECUTE') x`, [role]);
      assert.equal(x.rows[0].x, false);
    }
  });
});
