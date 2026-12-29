// Child safety rules 1-3: end_trip refuses with a child on board, handover on the way home,
// parent notifications, offline sync idempotency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDb, IDS, pgError } from './helpers.mjs';

test('end_trip is refused while a child is on board; trip blocked; alert for driver and owner', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');

  await assert.rejects(db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara }), pgError('trip_not_running'));
  assert.equal((await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip })).ok, true);
  const b = await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara });
  assert.equal(b.status, 'boarded');

  const end = await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip });
  assert.equal(end.ok, false);
  assert.equal(end.error, 'child_onboard');
  assert.deepEqual(end.students.map((s) => s.student_id), [IDS.sara]);

  const [t] = await db.admin('select status, blocked_reason from public.trips where id = $1', [trip]);
  assert.deepEqual(t, { status: 'blocked', blocked_reason: 'child_onboard' });

  for (const who of [IDS.driverA, IDS.ownerA]) {
    const alerts = await db.as(who, `select kind from public.alerts where trip_id = $1 and resolved_at is null`, [trip]);
    assert.deepEqual(alerts.map((a) => a.kind), ['child_left_onboard'], `alert visible to ${who}`);
  }
  // other company / other parent cannot see it
  assert.equal((await db.as(IDS.ownerB, 'select count(*)::int n from public.alerts'))[0].n, 0);
  assert.equal((await db.as(IDS.parentA1, 'select count(*)::int n from public.alerts'))[0].n, 0);

  // a second refused attempt does not duplicate the alert
  await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip });
  assert.equal((await db.admin(`select count(*)::int n from public.alerts where trip_id = $1`, [trip]))[0].n, 1);

  // drop at school, then end succeeds; children never boarded become no_show and parents are told
  assert.equal((await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara })).status, 'dropped');
  const ok = await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip });
  assert.deepEqual(ok, { ok: true, status: 'completed' });
  const [omar] = await db.admin('select status from public.trip_students where trip_id = $1 and student_id = $2', [trip, IDS.omar]);
  assert.equal(omar.status, 'no_show');
  await db.releaseHeld();
  const kinds = await db.as(IDS.parentA1, `select kind, student_id from public.notifications where trip_id = $1 order by created_at, kind`, [trip]);
  assert.deepEqual(kinds.map((k) => k.kind).sort(), ['boarded', 'dropped', 'not_boarded']);
  const [alert] = await db.admin('select resolved_at from public.alerts where trip_id = $1', [trip]);
  assert.ok(alert.resolved_at);
  // nothing for the other parent
  assert.equal((await db.as(IDS.parentA2, `select count(*)::int n from public.notifications where trip_id = $1`, [trip]))[0].n, 0);
}));

test('way home: hand over only to a linked guardian or a receiver on the list', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_code: '١٠٠٠٠١' }); // سارة by code, Arabic digits
  await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.omar });

  await assert.rejects(db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara }), pgError('receiver_required'));
  // receiver of another child, guardian of another child: refused
  const [linaReceiver] = await db.admin('select id from public.authorized_receivers where student_id = $1', [IDS.lina]);
  await assert.rejects(db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara, p_receiver_id: linaReceiver.id }),
    pgError('receiver_not_authorized'));
  const [linaMother] = await db.admin(`select guardian_id from public.student_guardians where student_id = $1`, [IDS.lina]);
  await assert.rejects(db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara, p_guardian_id: linaMother.guardian_id }),
    pgError('receiver_not_authorized'));
  // a receiver the parent removed: refused
  await db.rpc(IDS.parentA1, 'remove_authorized_receiver', { p_receiver: IDS.khaledReceiver });
  await assert.rejects(db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara, p_receiver_id: IDS.khaledReceiver }),
    pgError('receiver_not_authorized'));
  // there is no free-text receiver path at all
  await assert.rejects(db.as(IDS.attendantA, `select public.record_drop(p_trip => $1, p_student => $2, p_receiver_name => 'أي أحد')`, [trip, IDS.sara]),
    { code: '42883' });

  // «ولي الأمر بنفسه»
  const [father] = await db.admin(`select g.id, g.full_name from public.guardians g where g.user_id = $1`, [IDS.parentA1]);
  const r = await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara, p_guardian_id: father.id });
  assert.equal(r.receiver_name, father.full_name);
  assert.equal(r.receiver_relation, 'father');
  const [row] = await db.admin(`select handed_to_guardian_id, handed_to_receiver_id, handed_to_name, handed_at, dropped_by
                                  from public.trip_students where trip_id = $1 and student_id = $2`, [trip, IDS.sara]);
  assert.equal(row.handed_to_guardian_id, father.id);
  assert.equal(row.handed_to_receiver_id, null);
  assert.equal(row.handed_to_name, father.full_name);
  assert.ok(row.handed_at instanceof Date);
  assert.equal(row.dropped_by, IDS.attendantA);

  await db.releaseHeld();
  const notes = await db.as(IDS.parentA1, `select data from public.notifications where trip_id = $1 and kind = 'dropped' and student_id = $2`, [trip, IDS.sara]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].data.receiver_name, father.full_name);

  // a receiver from the list (re-added by the parent)
  const rid = await db.rpc(IDS.parentA1, 'add_authorized_receiver', { p_student: IDS.omar, p_full_name: 'جار العائلة', p_relation: 'جار' });
  const r2 = await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.omar, p_receiver_id: rid });
  assert.deepEqual([r2.receiver_name, r2.receiver_relation], ['جار العائلة', 'جار']);
}));

test('way home: unknown receiver / nobody there keeps the child on board and alerts the company', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara });
  await assert.rejects(db.rpc(IDS.attendantA, 'report_handover_problem', { p_trip: trip, p_student: IDS.sara, p_problem: 'whatever' }),
    pgError('invalid_input'));
  await db.rpc(IDS.attendantA, 'report_handover_problem', { p_trip: trip, p_student: IDS.sara, p_problem: 'unknown_receiver' });
  await db.rpc(IDS.attendantA, 'report_handover_problem', { p_trip: trip, p_student: IDS.sara, p_problem: 'no_receiver' });
  const alerts = await db.as(IDS.ownerA, `select kind from public.alerts where trip_id = $1 order by created_at, kind`, [trip]);
  assert.deepEqual(alerts.map((a) => a.kind).sort(), ['no_receiver', 'unknown_receiver']);
  await db.releaseHeld();
  const n = await db.as(IDS.parentA1, `select kind from public.notifications where trip_id = $1 and student_id = $2 order by kind`, [trip, IDS.sara]);
  assert.deepEqual(n.map((x) => x.kind), ['boarded', 'no_receiver']);
  const [ts] = await db.admin('select status from public.trip_students where trip_id = $1 and student_id = $2', [trip, IDS.sara]);
  assert.equal(ts.status, 'boarded');
  assert.equal((await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip })).error, 'child_onboard');
}));

test('not boarded: parent notified; on the way home the company gets a missed_pickup alert', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  const r = await db.rpc(IDS.attendantA, 'mark_not_boarded', { p_trip: trip, p_student: IDS.omar });
  assert.equal(r.status, 'no_show');
  await db.releaseHeld();
  const n = await db.as(IDS.parentA1, `select kind from public.notifications where trip_id = $1 and student_id = $2`, [trip, IDS.omar]);
  assert.deepEqual(n.map((x) => x.kind), ['not_boarded']);
  const a = await db.as(IDS.ownerA, `select kind from public.alerts where trip_id = $1`, [trip]);
  assert.deepEqual(a.map((x) => x.kind), ['missed_pickup']);
}));

test('board/drop only by crew of that trip and only for children on it', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await assert.rejects(db.rpc(IDS.driverA2, 'record_board', { p_trip: trip, p_student: IDS.sara }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.parentA1, 'record_board', { p_trip: trip, p_student: IDS.sara }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.lina }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.yousef }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_code: '200001' }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara }), pgError('not_on_board'));
}));

test('sync_trip_events is idempotent and re-checks every event', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  const tripB = await db.tripId(IDS.routeB1, 'to_school');
  const now = Date.now();
  // the driver's device queues start + positions, the attendant's device queues boarding
  const driverEvents = [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'start', client_ts: new Date(now - 60_000).toISOString() },
    { client_event_id: randomUUID(), trip_id: trip, kind: 'position', client_ts: new Date(now - 45_000).toISOString(), payload: { lat: 24.72, lng: 46.68 } },
  ];
  const events = [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'board', client_ts: new Date(now - 50_000).toISOString(), payload: { code: '100001' } },
    { client_event_id: randomUUID(), trip_id: tripB, kind: 'board', client_ts: new Date(now - 40_000).toISOString(), payload: { student_id: IDS.yousef } },
    { client_event_id: randomUUID(), trip_id: trip, kind: 'board', client_ts: new Date(now + 3_600_000).toISOString(), payload: { student_id: IDS.omar } },
  ];
  const d = await db.rpc(IDS.driverA, 'sync_trip_events', { p_events: driverEvents });
  assert.deepEqual(d.map((x) => x.ok), [true, true]);
  const first = await db.rpc(IDS.attendantA, 'sync_trip_events', { p_events: events });
  assert.equal(first[0].status, 'boarded');
  assert.deepEqual([first[1].ok, first[1].error], [false, 'not_found']);       // other company's trip
  assert.deepEqual([first[2].ok, first[2].error], [false, 'invalid_time']);    // future timestamp

  const again = await db.rpc(IDS.attendantA, 'sync_trip_events', { p_events: events.slice(0, 1) });
  assert.equal(again[0].duplicate, true);
  assert.equal((await db.rpc(IDS.driverA, 'sync_trip_events', { p_events: driverEvents.slice(0, 1) }))[0].duplicate, true);
  const [cnt] = await db.admin('select count(*)::int n from public.trip_events where trip_id = $1', [trip]);
  assert.equal(cnt.n, 2);
  // F-4: the start is server time, so an offline record from before it is clamped to the start
  const [ts] = await db.admin(`select x.boarded_at, t.started_at from public.trip_students x join public.trips t on t.id = x.trip_id
                                where x.trip_id = $1 and x.student_id = $2`, [trip, IDS.sara]);
  assert.equal(ts.boarded_at.getTime(), ts.started_at.getTime());
  // one "boarded" notification even after replay
  assert.equal((await db.admin(`select count(*)::int n from public.notifications where trip_id = $1 and kind = 'boarded'`, [trip]))[0].n, 1);
  // a different event reusing an id of another kind is rejected
  const bad = await db.rpc(IDS.attendantA, 'sync_trip_events', { p_events: [{ ...events[0], kind: 'drop' }] });
  assert.equal(bad[0].ok, false);
  // batch limit
  await assert.rejects(db.rpc(IDS.attendantA, 'sync_trip_events', { p_events: Array.from({ length: 201 }, () => events[0]) }), pgError('batch_too_large'));
}));

test('start, end and positions are the driver\'s; the attendant records board/drop/not-boarded', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await assert.rejects(db.rpc(IDS.attendantA, 'start_trip', { p_trip: trip }), pgError('driver_only'));
  const viaSync = await db.rpc(IDS.attendantA, 'sync_trip_events', { p_events: [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'start', client_ts: new Date().toISOString() }] });
  assert.deepEqual([viaSync[0].ok, viaSync[0].error], [false, 'driver_only']);
  assert.equal((await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip })).ok, true);

  await assert.rejects(db.rpc(IDS.attendantA, 'push_position', { p_trip: trip, p_lat: 24.7, p_lng: 46.6 }), pgError('driver_only'));
  const pos = await db.rpc(IDS.attendantA, 'sync_trip_events', { p_events: [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'position', client_ts: new Date().toISOString(), payload: { lat: 24.7, lng: 46.6 } }] });
  assert.deepEqual([pos[0].ok, pos[0].error], [false, 'driver_only']);
  assert.equal((await db.admin('select count(*)::int n from public.bus_positions where trip_id = $1', [trip]))[0].n, 0);

  // the attendant still records the children and can read the medical note of the trip's children
  assert.equal((await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara })).status, 'boarded');
  assert.equal((await db.rpc(IDS.attendantA, 'mark_not_boarded', { p_trip: trip, p_student: IDS.omar })).ok, true);
  assert.equal((await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara })).ok, true);
  assert.equal(typeof (await db.rpc(IDS.attendantA, 'student_medical', { p_student: IDS.sara })).allowed, 'boolean');

  await assert.rejects(db.rpc(IDS.attendantA, 'end_trip', { p_trip: trip }), pgError('driver_only'));
  assert.equal((await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip })).ok, true);
}));

test('position pushes: crew only, running trip only; "near" notification once', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await assert.rejects(db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 24.7, p_lng: 46.6 }), pgError('trip_not_running'));
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await assert.rejects(db.rpc(IDS.parentA1, 'push_position', { p_trip: trip, p_lat: 24.7, p_lng: 46.6 }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.driverB, 'push_position', { p_trip: trip, p_lat: 24.7, p_lng: 46.6 }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 124.7, p_lng: 46.6 }), pgError('invalid_input'));
  // ~100 m from سارة's stop
  const r = await db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 24.7309, p_lng: 46.6900, p_speed_kmh: 30 });
  assert.equal(r.ok, true);
  assert.equal(r.near_notified, 1);
  const n = await db.as(IDS.parentA1, `select student_id from public.notifications where trip_id = $1 and kind = 'near'`, [trip]);
  assert.deepEqual(n.map((x) => x.student_id), [IDS.sara]);
  // throttled second push within 2 s
  const r2 = await db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 24.7308, p_lng: 46.6900 });
  assert.equal(r2.throttled, true);
}));
