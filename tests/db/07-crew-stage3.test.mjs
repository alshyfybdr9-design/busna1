// Stage 3a: crew screens backend. Undo window (held parent notifications), server-time start and
// clamped event times (F-4), owner-only resolve of a blocked trip (F-3), alert rate limits (F-9),
// the bus check on end, and what my_trips_today / trip_roster return for the crew screens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDb, IDS, pgError } from './helpers.mjs';

const board = (db, trip, student, who = IDS.attendantA) => {
  const ceid = randomUUID();
  return db.rpc(who, 'sync_trip_events', { p_events: [
    { client_event_id: ceid, trip_id: trip, kind: 'board', client_ts: new Date().toISOString(), payload: { student_id: student } }] })
    .then((r) => ({ ...r[0], ceid }));
};
const childRow = async (db, trip, student) =>
  (await db.admin('select * from public.trip_students where trip_id = $1 and student_id = $2', [trip, student]))[0];
const parentSees = async (db, trip, kind) =>
  (await db.as(IDS.parentA1, 'select count(*)::int n from public.notifications where trip_id = $1 and kind = $2', [trip, kind]))[0].n;

test('undo: parents\' notification is held 10 s; undo restores the child and cancels it', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  const b = await board(db, trip, IDS.sara);
  assert.equal(b.status, 'boarded');

  // held: in the table with deliver_after = now + 10 s, invisible to the parent everywhere
  const [held] = await db.admin(`select deliver_after - created_at as d from public.notifications where trip_id = $1 and kind = 'boarded'`, [trip]);
  assert.equal(held.d.seconds, 10);
  assert.equal(await parentSees(db, trip, 'boarded'), 0);
  const mine = await db.rpc(IDS.parentA1, 'my_notifications', {});
  assert.ok(mine.items.every((n) => n.trip_id !== trip));
  assert.equal(await db.rpc(IDS.parentA1, 'mark_notifications_read', { p_ids: null }), 0);

  // only the person who recorded it can undo
  await assert.rejects(db.rpc(IDS.driverA, 'undo_trip_event', { p_trip: trip, p_client_event_id: b.ceid }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.parentA1, 'undo_trip_event', { p_trip: trip, p_client_event_id: b.ceid }), pgError('not_found'));

  const u = await db.rpc(IDS.attendantA, 'undo_trip_event', { p_trip: trip, p_client_event_id: b.ceid });
  assert.deepEqual([u.ok, u.status, u.cancelled_notifications], [true, 'expected', 1]);
  const row = await childRow(db, trip, IDS.sara);
  assert.deepEqual([row.status, row.boarded_at, row.boarded_by], ['expected', null, null]);
  assert.equal((await db.admin(`select count(*)::int n from public.notifications where trip_id = $1`, [trip]))[0].n, 0);
  const [ev] = await db.admin(`select payload, result from public.trip_events where trip_id = $1 and kind = 'undo'`, [trip]);
  assert.equal(ev.payload.client_event_id, b.ceid);
  const [audit] = await db.admin(`select actor_user_id, data from public.audit_log where action = 'trip.undo' and entity_id = $1`, [trip]);
  assert.deepEqual([audit.actor_user_id, audit.data.kind], [IDS.attendantA, 'board']);
  // a second undo is a no-op
  assert.equal((await db.rpc(IDS.attendantA, 'undo_trip_event', { p_trip: trip, p_client_event_id: b.ceid })).already, true);

  // recording again notifies again (the cancelled row is gone, not just hidden)
  await board(db, trip, IDS.sara);
  await db.releaseHeld();
  assert.equal(await parentSees(db, trip, 'boarded'), 1);
}));

test('undo: refused after the window, after a later change, and for events that changed nothing', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });

  const late = await board(db, trip, IDS.omar);
  await db.admin(`update public.trip_events set server_ts = now() - interval '11 seconds' where client_event_id = $1`, [late.ceid]);
  await assert.rejects(db.rpc(IDS.attendantA, 'undo_trip_event', { p_trip: trip, p_client_event_id: late.ceid }), pgError('undo_expired'));

  // board then drop: undoing the board would leave the drop dangling
  const b = await board(db, trip, IDS.sara);
  await db.admin(`update public.trip_students set updated_at = now() + interval '1 second' where trip_id = $1 and student_id = $2`, [trip, IDS.sara]);
  await assert.rejects(db.rpc(IDS.attendantA, 'undo_trip_event', { p_trip: trip, p_client_event_id: b.ceid }), pgError('invalid_state'));

  // a replayed "already boarded" record changed nothing, so there is nothing to undo
  const again = await board(db, trip, IDS.omar);
  assert.equal(again.already, true);
  await assert.rejects(db.rpc(IDS.attendantA, 'undo_trip_event', { p_trip: trip, p_client_event_id: again.ceid }), pgError('invalid_state'));
  await assert.rejects(db.rpc(IDS.attendantA, 'undo_trip_event', { p_trip: trip, p_client_event_id: randomUUID() }), pgError('not_found'));
}));

test('undo: a handover goes back to "on board"; a not-boarded record also closes its missed_pickup alert', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await board(db, trip, IDS.sara);
  const ceid = randomUUID();
  const d = await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara, p_receiver_id: IDS.khaledReceiver, p_client_event_id: ceid });
  assert.equal(d.receiver_name, 'خالد (تجريبي)');
  await db.rpc(IDS.attendantA, 'undo_trip_event', { p_trip: trip, p_client_event_id: ceid });
  const row = await childRow(db, trip, IDS.sara);
  assert.deepEqual([row.status, row.handed_to_receiver_id, row.handed_to_name, row.dropped_at], ['boarded', null, null, null]);
  assert.ok(row.boarded_at);
  assert.equal((await db.admin(`select count(*)::int n from public.notifications where trip_id = $1 and kind = 'dropped'`, [trip]))[0].n, 0);

  const nb = randomUUID();
  await db.rpc(IDS.attendantA, 'mark_not_boarded', { p_trip: trip, p_student: IDS.omar, p_client_event_id: nb });
  assert.equal((await db.admin(`select count(*)::int n from public.alerts where trip_id = $1 and kind = 'missed_pickup' and resolved_at is null`, [trip]))[0].n, 1);
  await db.rpc(IDS.attendantA, 'undo_trip_event', { p_trip: trip, p_client_event_id: nb });
  assert.equal((await childRow(db, trip, IDS.omar)).status, 'expected');
  assert.equal((await db.admin(`select count(*)::int n from public.alerts where trip_id = $1 and kind = 'missed_pickup' and resolved_at is null`, [trip]))[0].n, 0);
}));

test('deliver_after: safety notices that are not undoable go out at once', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await board(db, trip, IDS.sara);
  await db.rpc(IDS.attendantA, 'report_handover_problem', { p_trip: trip, p_student: IDS.sara, p_problem: 'no_receiver' });
  assert.equal(await parentSees(db, trip, 'no_receiver'), 1);
  assert.equal(await parentSees(db, trip, 'boarded'), 0); // still inside its undo window
  const mine = await db.rpc(IDS.parentA1, 'my_notifications', {});
  assert.deepEqual(mine.items.filter((n) => n.trip_id === trip).map((n) => n.kind), ['no_receiver']);
}));

test('F-4: start uses server time (online and offline) and opens 60 minutes before the scheduled time', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.admin(`update public.trips set scheduled_at = now() + interval '2 hours' where id = $1`, [trip]);
  await assert.rejects(db.rpc(IDS.driverA, 'start_trip', { p_trip: trip }), pgError('too_early'));
  await db.admin(`update public.trips set scheduled_at = now() + interval '50 minutes' where id = $1`, [trip]);

  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const r = await db.rpc(IDS.driverA, 'sync_trip_events', { p_events: [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'start', client_ts: hourAgo }] });
  assert.equal(r[0].ok, true);
  const [t] = await db.admin('select started_at, now() as now from public.trips where id = $1', [trip]);
  assert.equal(t.started_at.getTime(), t.now.getTime());
  const [ev] = await db.admin(`select client_ts from public.trip_events where trip_id = $1 and kind = 'start'`, [trip]);
  assert.equal(ev.client_ts.getTime(), new Date(hourAgo).getTime()); // the device's claim is kept for the record only
}));

test('F-4: offline record times are clamped to the trip window and never in the future', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  const now = Date.now();
  const iso = (ms) => new Date(now + ms).toISOString();
  // the driver started offline 30 min ago; it reaches the server now (server start = now)
  const res = await db.rpc(IDS.driverA, 'sync_trip_events', { p_events: [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'start', client_ts: iso(-30 * 60_000) }] });
  assert.equal(res[0].ok, true);
  const out = await db.rpc(IDS.attendantA, 'sync_trip_events', { p_events: [
    // boarded 25 min ago on the device: accepted (after the device start), stored at the server start
    { client_event_id: randomUUID(), trip_id: trip, kind: 'board', client_ts: iso(-25 * 60_000), payload: { student_id: IDS.sara } },
    // a minute in the future (clock drift): accepted, stored as now
    { client_event_id: randomUUID(), trip_id: trip, kind: 'board', client_ts: iso(60_000), payload: { student_id: IDS.omar } },
  ] });
  assert.deepEqual(out.map((x) => x.ok), [true, true]);
  const rows = await db.admin(`select x.student_id, x.boarded_at, t.started_at, now() as now from public.trip_students x
                                 join public.trips t on t.id = x.trip_id where x.trip_id = $1 and x.status = 'boarded'`, [trip]);
  for (const row of rows) {
    assert.ok(row.boarded_at >= row.started_at && row.boarded_at <= row.now, 'inside the trip window');
  }
  // far before the device's start, or far in the future: refused
  const bad = await db.rpc(IDS.attendantA, 'sync_trip_events', { p_events: [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'drop', client_ts: iso(-50 * 60_000), payload: { student_id: IDS.sara } },
    { client_event_id: randomUUID(), trip_id: trip, kind: 'drop', client_ts: iso(10 * 60_000), payload: { student_id: IDS.sara } },
  ] });
  assert.deepEqual(bad.map((x) => x.error), ['invalid_time', 'invalid_time']);
  // positions a little ahead are stored as now
  await db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 24.72, p_lng: 46.68, p_recorded_at: iso(60_000) });
  const [p] = await db.admin('select recorded_at <= now() as ok from public.bus_positions where trip_id = $1', [trip]);
  assert.equal(p.ok, true);
}));

test('end: bus check step; end time is server time', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await board(db, trip, IDS.sara);
  // check only, child on board: refused and the owner alerted (same as before)
  const blocked = await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip, p_bus_checked: false });
  assert.deepEqual([blocked.ok, blocked.error, blocked.status], [false, 'child_onboard', 'blocked']);
  await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara });
  // check only, nobody on board: nothing changes until the driver confirms the check
  const pre = await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip, p_bus_checked: false });
  assert.deepEqual([pre.ok, pre.error], [false, 'bus_check_required']);
  assert.equal((await db.admin('select status from public.trips where id = $1', [trip]))[0].status, 'blocked');
  await assert.rejects(db.rpc(IDS.attendantA, 'end_trip', { p_trip: trip, p_bus_checked: true }), pgError('driver_only'));
  const done = await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip, p_bus_checked: true });
  assert.deepEqual(done, { ok: true, status: 'completed' });
  const [t] = await db.admin('select ended_at, now() as now from public.trips where id = $1', [trip]);
  assert.equal(t.ended_at.getTime(), t.now.getTime());
  const [a] = await db.admin(`select data from public.audit_log where action = 'trip.end' and entity_id = $1`, [trip]);
  assert.equal(a.data.bus_checked, true);
}));

test('F-3: resolve_blocked_trip is owner-only, audited, tells the guardians and completes the trip', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await board(db, trip, IDS.sara);
  await db.rpc(IDS.attendantA, 'mark_not_boarded', { p_trip: trip, p_student: IDS.omar });
  await db.rpc(IDS.attendantA, 'report_handover_problem', { p_trip: trip, p_student: IDS.sara, p_problem: 'no_receiver' });
  assert.equal((await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip })).error, 'child_onboard');

  const args = { p_trip: trip, p_student: IDS.sara, p_resolution: 'returned_to_school', p_note: 'رجعت للمدرسة' };
  for (const who of [IDS.driverA, IDS.attendantA, IDS.parentA1, IDS.ownerB]) {
    await assert.rejects(db.rpc(who, 'resolve_blocked_trip', args), pgError('not_found'));
  }
  await assert.rejects(db.rpc(IDS.ownerA, 'resolve_blocked_trip', { ...args, p_resolution: 'left_at_door' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'resolve_blocked_trip', { ...args, p_resolution: 'handed_to_guardian_at_office', p_note: null }),
    pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'resolve_blocked_trip', { ...args, p_student: IDS.omar }), pgError('not_on_board'));

  const r = await db.rpc(IDS.ownerA, 'resolve_blocked_trip', args);
  assert.deepEqual(r, { ok: true, student_id: IDS.sara, status: 'dropped', trip_status: 'completed' });
  const row = await childRow(db, trip, IDS.sara);
  assert.deepEqual([row.status, row.drop_method, row.resolution, row.dropped_by], ['dropped', 'owner', 'returned_to_school', IDS.ownerA]);
  const [t] = await db.admin('select status, blocked_reason, ended_at from public.trips where id = $1', [trip]);
  assert.deepEqual([t.status, t.blocked_reason], ['completed', null]);
  assert.ok(t.ended_at);
  assert.equal((await db.admin(`select count(*)::int n from public.alerts where trip_id = $1 and resolved_at is null
                                  and kind in ('child_left_onboard', 'no_receiver')`, [trip]))[0].n, 0);
  const [audit] = await db.admin(`select actor_user_id, data from public.audit_log where action = 'trip.resolve' and entity_id = $1`, [trip]);
  assert.deepEqual([audit.actor_user_id, audit.data.resolution, audit.data.student_id], [IDS.ownerA, 'returned_to_school', IDS.sara]);
  assert.equal((await db.admin(`select count(*)::int n from public.trip_events where trip_id = $1 and kind = 'resolve'`, [trip]))[0].n, 1);
  assert.equal(await parentSees(db, trip, 'resolved'), 1);
  const kids = await db.rpc(IDS.parentA1, 'my_children', {});
  const pm = kids.find((k) => k.id === IDS.sara).today.find((x) => x.trip_id === trip);
  assert.deepEqual([pm.child_status, pm.resolution], ['dropped', 'returned_to_school']);
  // the trip is closed now
  await assert.rejects(db.rpc(IDS.ownerA, 'resolve_blocked_trip', args), pgError('trip_not_running'));
}));

test('F-3: with another child still on board the trip stays blocked', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await board(db, trip, IDS.sara);
  await board(db, trip, IDS.omar);
  // N-5: only a blocked trip is resolved here
  await assert.rejects(db.rpc(IDS.ownerA, 'resolve_blocked_trip', { p_trip: trip, p_student: IDS.sara, p_resolution: 'returned_to_office' }),
    pgError('trip_not_blocked'));
  await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip });
  // N-5: collected at the office = a linked guardian or listed receiver of THIS child, never free text
  const [g1] = await db.admin(`select id from public.guardians where user_id = $1`, [IDS.parentA1]);
  const [g2] = await db.admin(`select id from public.guardians where user_id = $1`, [IDS.parentA2]);
  const office = { p_trip: trip, p_student: IDS.sara, p_resolution: 'handed_to_guardian_at_office' };
  await assert.rejects(db.rpc(IDS.ownerA, 'resolve_blocked_trip', { ...office, p_note: 'أبو سارة استلمها' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'resolve_blocked_trip', { ...office, p_guardian: g2.id }), pgError('receiver_not_authorized'));
  await assert.rejects(db.rpc(IDS.ownerA, 'resolve_blocked_trip', { ...office, p_receiver: IDS.khaledReceiver, p_student: IDS.omar }),
    pgError('receiver_not_authorized'));
  const r = await db.rpc(IDS.ownerA, 'resolve_blocked_trip', { ...office, p_guardian: g1.id, p_note: 'من المكتب' });
  assert.equal(r.trip_status, 'blocked');
  const row = await childRow(db, trip, IDS.sara);
  assert.deepEqual([row.resolution, row.handed_to_guardian_id, row.handed_to_name], ['handed_to_guardian_at_office', g1.id, 'أبو سارة']);
  const [a] = await db.admin(`select data from public.alerts where trip_id = $1 and kind = 'child_left_onboard' and resolved_at is null`, [trip]);
  assert.deepEqual(a.data.students.map((s) => s.student_id), [IDS.omar]);
}));

test('F-9: emergency and handover-problem alerts are rate limited per person (online and offline sync)', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  for (let i = 0; i < 20; i++) {
    assert.equal((await db.rpc(IDS.driverA, 'raise_emergency', { p_trip: trip, p_note: `#${i}` })).ok, true);
  }
  await assert.rejects(db.rpc(IDS.driverA, 'raise_emergency', { p_trip: trip }), pgError('rate_limited'));
  const viaSync = await db.rpc(IDS.driverA, 'sync_trip_events', { p_events: [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'emergency', client_ts: new Date().toISOString(), payload: {} }] });
  assert.deepEqual([viaSync[0].ok, viaSync[0].error], [false, 'rate_limited']);
  assert.equal((await db.admin(`select count(*)::int n from public.alerts where trip_id = $1 and kind = 'emergency'`, [trip]))[0].n, 20);

  // the same limit covers handover problems; another crew member has their own budget
  await board(db, trip, IDS.sara);
  for (let i = 0; i < 20; i++) {
    await db.rpc(IDS.attendantA, 'report_handover_problem', { p_trip: trip, p_student: IDS.sara, p_problem: 'unknown_receiver' });
  }
  await assert.rejects(db.rpc(IDS.attendantA, 'report_handover_problem', { p_trip: trip, p_student: IDS.sara, p_problem: 'no_receiver' }),
    pgError('rate_limited'));
}));

test('crew screens: my_trips_today and trip_roster carry schedule, school, phones; way-home extras only on the way home', () => withDb(async (db) => {
  const home = await db.tripId(IDS.routeA1, 'to_home');
  const school = await db.tripId(IDS.routeA1, 'to_school');
  const trips = await db.rpc(IDS.driverA, 'my_trips_today', {});
  const one = trips.find((x) => x.trip_id === home);
  for (const k of ['scheduled_at', 'start_opens_at', 'has_attendant', 'my_role', 'counts', 'bus_label', 'route_name']) assert.ok(k in one, k);
  assert.equal(one.has_attendant, true);
  assert.equal(trips.find((x) => x.trip_id === home).my_role, 'driver');

  const r = await db.rpc(IDS.attendantA, 'trip_roster', { p_trip: home });
  assert.equal(r.my_role, 'attendant');
  assert.equal(r.company_phone, '+966500000101');
  assert.equal(r.school.name, 'مدرسة الربيع (تجريبية)');
  const sara = r.students.find((s) => s.student_id === IDS.sara);
  assert.equal(sara.board_code, '100001');
  assert.equal(sara.guardians[0].phone, '+966500000105');
  assert.equal(sara.receivers[0].full_name, 'خالد (تجريبي)');
  assert.ok(!('medical_notes' in sara) && sara.has_medical_note === true);
  const m = await db.rpc(IDS.driverA, 'trip_roster', { p_trip: school });
  assert.equal(m.students[0].guardians, null); // no phones or receivers on the way to school
  await assert.rejects(db.rpc(IDS.driverB, 'trip_roster', { p_trip: home }), pgError('not_found'));
}));
