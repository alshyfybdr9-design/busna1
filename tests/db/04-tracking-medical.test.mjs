// Safety rule 4 (live location) and rule 5 (medical notes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';

test('track_child: own child only, only while the trip runs, never across companies', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');

  // trip not started yet
  assert.deepEqual(await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara }), { active: false });

  await db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.omar, p_day: (await db.admin('select app.today_riyadh()::text d'))[0].d, p_direction: 'both' });
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 24.74, p_lng: 46.70, p_speed_kmh: 25 });

  const live = await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara });
  assert.equal(live.active, true);
  assert.equal(live.trip_id, trip);
  assert.equal(live.bus.lat, 24.74);
  assert.equal(typeof live.eta_minutes, 'number');
  assert.ok(!('trail' in live.bus), 'parents get the latest point only');

  // parent of another child (same company), other company parent and owner, crew: refused
  await assert.rejects(db.rpc(IDS.parentA2, 'track_child', { p_student: IDS.sara }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.parentB1, 'track_child', { p_student: IDS.sara }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.ownerB, 'track_child', { p_student: IDS.sara }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.yousef }), pgError('not_found'));
  // unknown id looks exactly like "not yours"
  await assert.rejects(db.rpc(IDS.parentA1, 'track_child', { p_student: '00000000-0000-4000-8000-000000000000' }), pgError('not_found'));
  // the table itself is not readable by parents
  assert.equal((await db.as(IDS.parentA1, 'select count(*)::int n from public.bus_positions'))[0].n, 0);

  // child absent today (reported before the trip) -> no tracking for that child even while the trip runs
  assert.deepEqual(await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.omar }), { active: false });

  // after the trip ends: nothing
  await db.rpc(IDS.attendantA, 'mark_not_boarded', { p_trip: trip, p_student: IDS.sara });
  await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip });
  assert.deepEqual(await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara }), { active: false });
}));

test('track_child on the way home stops once the child is dropped', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara });
  assert.equal((await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara })).child_status, 'boarded');
  await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara, p_receiver_id: IDS.khaledReceiver });
  assert.deepEqual(await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara }), { active: false });
}));

test('medical notes: refused to parents and to crew of another trip; allowed views logged', () => withDb(async (db) => {
  const refused = [
    [IDS.parentA1, IDS.sara],   // the child's own parent
    [IDS.parentA2, IDS.sara],
    [IDS.driverA2, IDS.sara],   // crew of another trip in the same company
    [IDS.driverB, IDS.sara],    // other company crew
    [IDS.ownerB, IDS.sara],     // other company owner
    [IDS.platformAdmin, IDS.sara],
    [IDS.driverA, IDS.lina],    // driver A is not on لينا's trip
  ];
  for (const [who, child] of refused) {
    const r = await db.rpc(who, 'student_medical', { p_student: child });
    assert.deepEqual(r, { allowed: false }, `${who} must not read ${child}`);
  }
  // unknown id: same answer, nothing logged
  assert.deepEqual(await db.rpc(IDS.ownerA, 'student_medical', { p_student: '00000000-0000-4000-8000-000000000000' }), { allowed: false });

  const d = await db.rpc(IDS.driverA, 'student_medical', { p_student: IDS.sara });
  assert.equal(d.allowed, true);
  assert.match(d.notes, /الفول السوداني/);
  const a = await db.rpc(IDS.attendantA, 'student_medical', { p_student: IDS.sara });
  assert.equal(a.allowed, true);
  const o = await db.rpc(IDS.ownerA, 'student_medical', { p_student: IDS.lina });
  assert.match(o.notes, /ربو/);
  const crew2 = await db.rpc(IDS.driverA2, 'student_medical', { p_student: IDS.lina });
  assert.equal(crew2.allowed, true);

  const log = await db.admin(`select viewer_user_id, viewer_role, allowed, trip_id is not null as with_trip
                                from public.medical_access_log order by id`);
  assert.equal(log.length, refused.length + 4);
  const allowed = log.filter((l) => l.allowed);
  assert.deepEqual(allowed.map((l) => [l.viewer_user_id, l.viewer_role, l.with_trip]), [
    [IDS.driverA, 'driver', true],
    [IDS.attendantA, 'attendant', true],
    [IDS.ownerA, 'owner', false],
    [IDS.driverA2, 'driver', true],
  ]);
  // the log is readable by owner A only (own company rows)
  assert.equal((await db.as(IDS.ownerA, 'select count(*)::int n from public.medical_access_log'))[0].n, log.length);
  assert.equal((await db.as(IDS.driverA, 'select count(*)::int n from public.medical_access_log'))[0].n, 0);
  assert.equal((await db.as(IDS.ownerB, 'select count(*)::int n from public.medical_access_log'))[0].n, 0);

  // stored encrypted at rest
  const [raw] = await db.admin(`select encode(medical_notes_enc, 'escape') like '%الفول%' as plain from public.students where id = $1`, [IDS.sara]);
  assert.equal(raw.plain, false);
  // rosters expose only a boolean
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  const roster = await db.rpc(IDS.attendantA, 'trip_roster', { p_trip: trip });
  const sara = roster.students.find((s) => s.student_id === IDS.sara);
  assert.equal(sara.has_medical_note, true);
  assert.ok(!JSON.stringify(roster).includes('الفول'));
}));

test('no tracking once the parent withdraws location_sharing consent', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  assert.equal((await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara })).active, true);
  await db.admin(`update public.consents set withdrawn_at = now() where student_id = $1 and purpose = 'location_sharing'`, [IDS.sara]);
  assert.deepEqual(await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara }), { active: false });
}));

test('company staff (not owner, not crew) cannot read medical notes', () => withDb(async (db) => {
  const staff = '0d000000-0000-4000-8000-000000000001';
  await db.admin(`insert into auth.users(id, phone) values ($1, '966500000555')`, [staff]);
  await db.admin(`insert into public.memberships(company_id, user_id, role, full_name) values ($1, $2, 'staff', 'موظف تجريبي')`, [IDS.companyA, staff]);
  assert.deepEqual(await db.rpc(staff, 'student_medical', { p_student: IDS.sara }), { allowed: false });
  const [log] = await db.admin(`select allowed from public.medical_access_log where viewer_user_id = $1`, [staff]);
  assert.equal(log.allowed, false);
}));

test('server-side payment guard: amount and guardian must match the invoice', () => withDb(async (db) => {
  const [g] = await db.admin(`select id from public.guardians where user_id = $1`, [IDS.parentA1]);
  const [g2] = await db.admin(`select id from public.guardians where user_id = $1`, [IDS.parentA2]);
  const [inv] = await db.admin(`insert into public.fee_invoices(company_id, guardian_id, student_id, title, amount_halalas)
                                values ($1, $2, $3, 'رسوم تجريبية', 50000) returning id`, [IDS.companyA, g.id, IDS.sara]);
  const ins = (guardian, amount) => db.admin(`insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas)
                                              values ($1, $2, $3, $4)`, [IDS.companyA, inv.id, guardian, amount]);
  await db.admin('savepoint p1');
  await assert.rejects(ins(g.id, 100), pgError('payment_mismatch'));
  await db.admin('rollback to savepoint p1');
  await assert.rejects(ins(g2.id, 50000), pgError('payment_mismatch'));
  await db.admin('rollback to savepoint p1');
  await ins(g.id, 50000);
  // parents see only their own children's invoices and their own payments
  assert.equal((await db.as(IDS.parentA2, 'select count(*)::int n from public.fee_invoices where id = $1', [inv.id]))[0].n, 0);
  assert.equal((await db.as(IDS.parentA1, 'select count(*)::int n from public.payments where invoice_id = $1', [inv.id]))[0].n, 1);
  assert.equal((await db.as(IDS.parentA2, 'select count(*)::int n from public.fee_invoices where student_id <> $1', [IDS.lina]))[0].n, 0);
}));
