// Stage 7 UX review (supabase/migrations/20261231000800_stage7_ux.sql): crew correction after the undo
// window, P-05 data requests, platform support contact, §4.6 parent child request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDb, IDS, pgError } from './helpers.mjs';

const NF = pgError('not_found');
const uid = () => randomUUID();

async function runningHomeTrip(db) {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.admin(`update public.trips set scheduled_at = now() where id = $1`, [trip]);
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip, p_client_event_id: uid() });
  return trip;
}

test('correction: a wrong «نزل» goes back to «في الباص», end_trip blocks again, parents told, audited', async () => {
  await withDb(async (db) => {
    const trip = await runningHomeTrip(db);
    await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara, p_code: null, p_client_event_id: uid() });
    await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara, p_receiver_id: null,
      p_guardian_id: 'a6000000-0000-4000-8000-000000000001', p_client_event_id: uid() });
    await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.omar, p_code: null, p_client_event_id: uid() });
    await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.omar, p_receiver_id: null,
      p_guardian_id: 'a6000000-0000-4000-8000-000000000001', p_client_event_id: uid() });
    // reason is required and checked
    await assert.rejects(db.rpc(IDS.attendantA, 'correct_trip_record', { p_trip: trip, p_student: IDS.sara, p_to: 'boarded', p_reason: 'x' }),
      pgError('invalid_input'));
    const r = await db.rpc(IDS.attendantA, 'correct_trip_record', { p_trip: trip, p_student: IDS.sara, p_to: 'boarded', p_reason: 'mistake' });
    assert.equal(r.status, 'boarded');
    const ts = await db.admin(`select status, dropped_at, handed_to_guardian_id from public.trip_students where trip_id = $1 and student_id = $2`, [trip, IDS.sara]);
    assert.deepEqual([ts[0].status, ts[0].dropped_at, ts[0].handed_to_guardian_id], ['boarded', null, null]);
    // SAFETY: the trip cannot end with سارة on board again
    const end = await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip, p_client_event_id: uid(), p_bus_checked: true });
    assert.equal(end.ok, false);
    assert.equal(end.error, 'child_onboard');
    // append-only record, audit, parent notice
    assert.equal((await db.admin(`select count(*)::int n from public.trip_events where trip_id = $1 and kind = 'correction'`, [trip]))[0].n, 1);
    assert.equal((await db.admin(`select count(*)::int n from public.audit_log where entity_id = $1 and action = 'trip.correction'`, [trip]))[0].n, 1);
    const n = await db.admin(`select user_id, data->>'status' s from public.notifications where kind = 'corrected' and student_id = $1`, [IDS.sara]);
    assert.deepEqual(n.map((x) => [x.user_id, x.s]), [[IDS.parentA1, 'boarded']]);
    // the same correction twice is an invalid state
    await assert.rejects(db.rpc(IDS.driverA, 'correct_trip_record', { p_trip: trip, p_student: IDS.sara, p_to: 'boarded', p_reason: 'mistake' }),
      pgError('invalid_state'));
  });
});

test('correction: a wrong «ركب» goes to «ما ركب»; owner can correct; staff, parents, other companies cannot', async () => {
  await withDb(async (db) => {
    const trip = await runningHomeTrip(db);
    await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.omar, p_code: null, p_client_event_id: uid() });
    for (const who of [IDS.parentA1, IDS.ownerB, IDS.driverB, IDS.driverA2]) {
      await assert.rejects(db.rpc(who, 'correct_trip_record', { p_trip: trip, p_student: IDS.omar, p_to: 'not_boarded', p_reason: 'wrong_child' }), NF);
    }
    const staff = uid();
    await db.admin(`insert into auth.users(id, phone) values ($1, '966500000778')`, [staff]);
    await db.admin(`insert into public.memberships(company_id, user_id, role, full_name, phone) values ($1, $2, 'staff', 'موظف', '+966500000778')`, [IDS.companyA, staff]);
    await assert.rejects(db.rpc(staff, 'correct_trip_record', { p_trip: trip, p_student: IDS.omar, p_to: 'not_boarded', p_reason: 'wrong_child' }), NF);
    const r = await db.rpc(IDS.ownerA, 'correct_trip_record', { p_trip: trip, p_student: IDS.omar, p_to: 'not_boarded', p_reason: 'wrong_child' });
    assert.equal(r.status, 'no_show');
    // not while the trip is not running
    await db.admin(`update public.trips set status = 'completed' where id = $1`, [trip]);
    await assert.rejects(db.rpc(IDS.ownerA, 'correct_trip_record', { p_trip: trip, p_student: IDS.omar, p_to: 'boarded', p_reason: 'mistake' }),
      pgError('trip_not_running'));
  });
});

test('P-05 export and deletion requests: one open each, audited, cancelable; unpaid invoices block deletion', async () => {
  await withDb(async (db) => {
    const e1 = await db.rpc(IDS.parentA2, 'request_data_export');
    const e2 = await db.rpc(IDS.parentA2, 'request_data_export');
    assert.equal(e1.id, e2.id);
    assert.equal(e1.status, 'open');
    // A2 has an unpaid invoice (لينا, January)
    await assert.rejects(db.rpc(IDS.parentA2, 'request_account_deletion'), pgError('unpaid_invoices'));
    // company accounts are closed by the company
    await assert.rejects(db.rpc(IDS.driverA, 'request_account_deletion'), pgError('not_allowed'));
    assert.equal((await db.admin(`select count(*)::int n from public.audit_log where action = 'privacy.export_requested' and company_id = $1`, [IDS.companyA]))[0].n, 1);
    const mine = await db.rpc(IDS.parentA2, 'my_data_requests');
    assert.deepEqual(mine.map((x) => x.kind), ['export']);
    assert.deepEqual(await db.rpc(IDS.parentA1, 'my_data_requests'), []);
    await db.rpc(IDS.parentA2, 'cancel_data_request', { p_kind: 'export' });
    await assert.rejects(db.rpc(IDS.parentA2, 'cancel_data_request', { p_kind: 'export' }), NF);
  });
});

test('P-05 deletion done by the platform: personal data gone, payments kept without the name', async () => {
  await withDb(async (db) => {
    await db.admin(`update public.fee_invoices set status = 'canceled' where id = $1`, [IDS.invLinaJan]);
    const r = await db.rpc(IDS.parentA2, 'request_account_deletion');
    await assert.rejects(db.rpc(IDS.ownerA, 'platform_complete_data_request', { p_request: r.id, p_note: null }), NF);
    const list = await db.rpc(IDS.platformAdmin, 'platform_data_requests');
    assert.ok(list.some((x) => x.id === r.id && x.kind === 'delete' && x.status === 'open'));
    assert.ok(!JSON.stringify(list).includes('لينا'));
    const done = await db.rpc(IDS.platformAdmin, 'platform_complete_data_request', { p_request: r.id, p_note: 'تم' });
    assert.equal(done.status, 'done');
    const g = await db.admin(`select full_name, phone from public.guardians where user_id = $1`, [IDS.parentA2]);
    assert.deepEqual([g[0].full_name, g[0].phone], ['ولي أمر (محذوف)', null]);
    assert.deepEqual(await db.rpc(IDS.parentA2, 'my_children'), []);
    assert.equal((await db.admin(`select count(*)::int n from public.profiles where user_id = $1`, [IDS.parentA2]))[0].n, 0);
    assert.equal((await db.admin(`select count(*)::int n from public.fee_invoices where student_id = $1`, [IDS.lina]))[0].n >= 1, true);
  });
});

test('platform support contact: everyone signed in reads it, only the platform admin (aal2) sets it', async () => {
  await withDb(async (db) => {
    const c = await db.rpc(IDS.ownerA, 'platform_contact');
    assert.equal(c.phone, '+966500000009');
    await assert.rejects(db.rpc(IDS.ownerA, 'platform_set_contact', { p_phone: '0500000010', p_email: null, p_whatsapp: null }), NF);
    await assert.rejects(db.rpc(IDS.platformAdmin, 'platform_set_contact', { p_phone: '0500000010', p_email: 'bad', p_whatsapp: null }), pgError('invalid_input'));
    await assert.rejects(db.rpc(IDS.platformAdmin, 'platform_set_contact', { p_phone: null, p_email: null, p_whatsapp: 'https://evil.example/x' }), pgError('invalid_input'));
    const s = await db.rpc(IDS.platformAdmin, 'platform_set_contact', { p_phone: '0500000010', p_email: 'Help@Busna.example', p_whatsapp: 'https://wa.me/966500000010' });
    assert.deepEqual(s, { phone: '+966500000010', email: 'help@busna.example', whatsapp: 'https://wa.me/966500000010' });
  });
});

test('§4.6 child request: pending child for the parent, owner sees the request, approve tells the parent', async () => {
  await withDb(async (db) => {
    const cos = await db.rpc(IDS.parentA1, 'request_companies', { p_q: 'الشمال' });
    assert.deepEqual(cos.map((c) => c.id), [IDS.companyB]);
    assert.deepEqual(Object.keys(cos[0]).sort(), ['city', 'id', 'name']);
    await assert.rejects(db.rpc(IDS.parentA1, 'request_child', { p_company: IDS.companyA, p_full_name: 'س', p_school_name: 'مدرسة',
      p_district: null, p_note: null, p_relation: 'father' }), pgError('invalid_input'));
    const r = await db.rpc(IDS.parentA1, 'request_child', { p_company: IDS.companyA, p_full_name: 'خالد التجريبي', p_school_name: 'مدرسة الربيع',
      p_district: 'الورود', p_note: 'يحتاج الباص الصباحي', p_relation: 'father' });
    // P7-1: a request is not a link: no child card, no tracking, only the pending request
    assert.ok(!(await db.rpc(IDS.parentA1, 'my_children')).some((k) => k.id === r.student_id));
    assert.deepEqual((await db.rpc(IDS.parentA1, 'my_child_requests')).map((x) => [x.full_name, x.company_name]), [['خالد التجريبي', 'نقل الواحة (تجريبي)']]);
    await assert.rejects(db.rpc(IDS.parentA1, 'track_child', { p_student: r.student_id }), NF);
    const reqs = await db.rpc(IDS.ownerA, 'owner_student_requests', { p_company: IDS.companyA });
    assert.deepEqual(reqs.map((x) => [x.full_name, x.school_name, x.guardian_name]), [['خالد التجريبي', 'مدرسة الربيع', 'أبو سارة']]);
    await assert.rejects(db.rpc(IDS.ownerB, 'owner_student_requests', { p_company: IDS.companyA }), NF);
    await assert.rejects(db.rpc(IDS.ownerB, 'reject_student_request', { p_student: r.student_id, p_reason: null }), NF);
    await db.rpc(IDS.ownerA, 'approve_student', { p_student: r.student_id });
    assert.equal((await db.admin(`select status from public.students where id = $1`, [r.student_id]))[0].status, 'active');
    assert.equal((await db.admin(`select count(*)::int n from public.notifications where kind = 'child_added' and user_id = $1`, [IDS.parentA1]))[0].n, 1);
    assert.equal((await db.rpc(IDS.parentA1, 'my_children')).find((k) => k.id === r.student_id).relation, 'father');
    assert.deepEqual(await db.rpc(IDS.parentA1, 'my_child_requests'), []);
  });
});

test('P7-1 a stranger with a pending request reads no announcements and cannot message the company', async () => {
  await withDb(async (db) => {
    const u = uid();
    await db.admin(`insert into auth.users(id, phone, phone_confirmed_at) values ($1, '966500000779', now())`, [u]);
    await db.admin(`insert into public.profiles(user_id, full_name) values ($1, 'غريب')`, [u]);
    await db.admin(`insert into public.user_consents(user_id, purpose, policy_version) values ($1, 'transport', 'v1')`, [u]);
    await db.rpc(u, 'request_child', { p_company: IDS.companyA, p_full_name: 'طفل غريب', p_school_name: 'مدرسة', p_district: null, p_note: null, p_relation: 'father' });
    assert.equal((await db.as(u, `select count(*)::int n from public.announcements`))[0].n, 0);
    assert.equal((await db.as(u, `select count(*)::int n from public.companies`))[0].n, 0);
    await assert.rejects(db.rpc(u, 'send_message', { p_company: IDS.companyA, p_body: 'مرحبا' }), NF);
    assert.equal((await db.admin(`select count(*)::int n from public.guardians where user_id = $1`, [u]))[0].n, 0);
  });
});

test('P7-4 deletion also retires the receivers that parent added; P7-5 an empty contact field clears it', async () => {
  await withDb(async (db) => {
    await db.rpc(IDS.parentA2, 'add_authorized_receiver', { p_student: IDS.lina, p_full_name: 'عمة لينا', p_relation: 'عمة', p_phone: '0500000666' });
    await db.admin(`update public.fee_invoices set status = 'canceled' where id = $1`, [IDS.invLinaJan]);
    const r = await db.rpc(IDS.parentA2, 'request_account_deletion');
    await db.rpc(IDS.platformAdmin, 'platform_complete_data_request', { p_request: r.id, p_note: null });
    const left = await db.admin(`select full_name, phone, is_active from public.authorized_receivers where student_id = $1 and added_by = $2`, [IDS.lina, IDS.parentA2]);
    assert.deepEqual(left.map((x) => [x.full_name, x.phone, x.is_active]), [['مستلم (محذوف)', null, false]]);
    // another family's receivers are untouched
    assert.equal((await db.admin(`select is_active from public.authorized_receivers where id = $1`, [IDS.khaledReceiver]))[0].is_active, true);
    const c = await db.rpc(IDS.platformAdmin, 'platform_set_contact', { p_phone: '', p_email: '', p_whatsapp: '' });
    assert.deepEqual(c, { phone: null, email: null, whatsapp: null });
  });
});

test('§4.6 reject removes the pending child and tells the parent; the parent can cancel a pending request', async () => {
  await withDb(async (db) => {
    const a = await db.rpc(IDS.parentA2, 'request_child', { p_company: IDS.companyA, p_full_name: 'ريان', p_school_name: 'مدرسة',
      p_district: null, p_note: null, p_relation: 'mother' });
    await db.rpc(IDS.ownerA, 'reject_student_request', { p_student: a.student_id, p_reason: 'خارج المسارات' });
    assert.equal((await db.admin(`select count(*)::int n from public.students where id = $1`, [a.student_id]))[0].n, 0);
    const n = await db.admin(`select data->>'name' nm from public.notifications where kind = 'request_rejected' and user_id = $1`, [IDS.parentA2]);
    assert.deepEqual(n.map((x) => x.nm), ['ريان']);
    const b = await db.rpc(IDS.parentA2, 'request_child', { p_company: IDS.companyA, p_full_name: 'ريان', p_school_name: 'مدرسة',
      p_district: null, p_note: null, p_relation: 'mother' });
    await assert.rejects(db.rpc(IDS.parentA1, 'cancel_child_request', { p_student: b.student_id }), NF);
    await db.rpc(IDS.parentA2, 'cancel_child_request', { p_student: b.student_id });
    assert.equal((await db.admin(`select count(*)::int n from public.students where id = $1`, [b.student_id]))[0].n, 0);
  });
});
