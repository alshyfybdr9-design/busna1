// Stage 2 parent screens: location sharing consent, absence cutoff, receivers limit,
// notifications list and the monthly history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';

const today = async (db) => (await db.admin('select app.today_riyadh()::text d'))[0].d;

test('set_location_sharing: only the child\'s guardian; withdrawing stops tracking at once; re-granting restores it', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 24.74, p_lng: 46.70 });
  const sara = async () => (await db.rpc(IDS.parentA1, 'my_children')).find((c) => c.id === IDS.sara);
  assert.equal((await sara()).location_sharing, true);
  assert.equal((await sara()).trackable, true);

  assert.equal(await db.rpc(IDS.parentA1, 'set_location_sharing', { p_student: IDS.sara, p_enabled: false }), false);
  assert.deepEqual(await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara }), { active: false });
  assert.equal((await sara()).location_sharing, false);
  assert.equal((await sara()).trackable, false);
  // withdrawing twice is harmless
  await db.rpc(IDS.parentA1, 'set_location_sharing', { p_student: IDS.sara, p_enabled: false });

  assert.equal(await db.rpc(IDS.parentA1, 'set_location_sharing', { p_student: IDS.sara, p_enabled: true }), true);
  await db.rpc(IDS.parentA1, 'set_location_sharing', { p_student: IDS.sara, p_enabled: true });
  assert.equal((await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara })).active, true);
  const rows = await db.admin(`select count(*) filter (where withdrawn_at is null)::int active, count(*)::int total
                                 from public.consents where student_id = $1 and purpose = 'location_sharing'
                                  and guardian_id = (select id from public.guardians where user_id = $2)`, [IDS.sara, IDS.parentA1]);
  assert.deepEqual(rows[0], { active: 1, total: 2 });
  assert.equal((await db.admin(`select count(*)::int n from public.audit_log where action like 'consent.location_%' and entity_id = $1`, [IDS.sara]))[0].n, 4);

  // another family, another company, crew, owner: refused the same way
  for (const uid of [IDS.parentA2, IDS.parentB1, IDS.driverA, IDS.ownerA]) {
    await assert.rejects(db.rpc(uid, 'set_location_sharing', { p_student: IDS.sara, p_enabled: false }), pgError('not_found'));
  }
  await assert.rejects(db.rpc(null, 'set_location_sharing', { p_student: IDS.sara, p_enabled: false }), { code: '42501' });
}));

test('absence: duplicate refused; no report or cancel once the trip started or within 30 min of it', () => withDb(async (db) => {
  const d = await today(db);
  const id = await db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.omar, p_day: d, p_direction: 'to_home' });
  await assert.rejects(db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.omar, p_day: d, p_direction: 'to_home' }), pgError('duplicate'));
  await assert.rejects(db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.omar, p_day: d, p_direction: 'both' }), pgError('duplicate'));
  const omar = (await db.rpc(IDS.parentA1, 'my_children')).find((c) => c.id === IDS.omar);
  assert.deepEqual(omar.absences.map((a) => [a.id, a.direction, a.cancellable]), [[id, 'to_home', true]]);

  // the morning trip started: too late for it, the return trip is still fine
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: await db.tripId(IDS.routeA1, 'to_school') });
  await assert.rejects(db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.sara, p_day: d, p_direction: 'to_school' }), pgError('cutoff_passed'));
  await assert.rejects(db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.sara, p_day: d, p_direction: 'both' }), pgError('cutoff_passed'));

  // return trip scheduled in 20 minutes -> inside the 30 min cutoff
  await db.admin(`update public.trips set scheduled_at = now() + interval '20 minutes' where id = $1`, [await db.tripId(IDS.routeA1, 'to_home')]);
  await assert.rejects(db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.sara, p_day: d, p_direction: 'to_home' }), pgError('cutoff_passed'));
  await assert.rejects(db.rpc(IDS.parentA1, 'cancel_absence', { p_absence: id }), pgError('cancel_too_late'));
  // scheduled in 2 hours -> allowed
  await db.admin(`update public.trips set scheduled_at = now() + interval '2 hours' where id = $1`, [await db.tripId(IDS.routeA1, 'to_home')]);
  await db.rpc(IDS.parentA1, 'cancel_absence', { p_absence: id });
  await db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.sara, p_day: d, p_direction: 'to_home' });
  await assert.rejects(db.rpc(IDS.parentA2, 'cancel_absence', { p_absence: id }), pgError('not_found'));
}));

test('trips carry the scheduled time from the route (Riyadh local time)', () => withDb(async (db) => {
  await db.admin(`update public.routes set to_school_time = '06:30', to_home_time = '13:15' where id = $1`, [IDS.routeA1]);
  await db.admin(`delete from public.trips where route_id = $1 and service_date = app.today_riyadh() + 1`, [IDS.routeA1]);
  await db.admin(`select app.generate_trips($1, app.today_riyadh() + 1, true)`, [IDS.companyA]);
  const rows = await db.admin(`select direction, to_char(scheduled_at at time zone 'Asia/Riyadh', 'HH24:MI') t from public.trips
                                where route_id = $1 and service_date = app.today_riyadh() + 1 order by direction`, [IDS.routeA1]);
  assert.deepEqual(rows, [{ direction: 'to_home', t: '13:15' }, { direction: 'to_school', t: '06:30' }]);
}));

test('receivers: at most 8 active per child', () => withDb(async (db) => {
  const have = (await db.rpc(IDS.parentA1, 'my_children')).find((c) => c.id === IDS.sara).receivers.length;
  for (let i = have; i < 8; i++) {
    await db.rpc(IDS.parentA1, 'add_authorized_receiver', { p_student: IDS.sara, p_full_name: `مستلم ${i}`, p_relation: 'العم' });
  }
  await assert.rejects(db.rpc(IDS.parentA1, 'add_authorized_receiver', { p_student: IDS.sara, p_full_name: 'مستلم زائد', p_relation: 'العم' }), pgError('limit_reached'));
}));

test('my_notifications: own rows only, newest first, with child and company names; read marks', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara });
  await db.releaseHeld();
  const mine = await db.rpc(IDS.parentA1, 'my_notifications', {});
  assert.ok(mine.unread >= 1);
  const boarded = mine.items.find((n) => n.kind === 'boarded');
  assert.equal(boarded.student_name, 'سارة');
  assert.equal(boarded.direction, 'to_school');
  assert.ok(boarded.company_name);
  const other = await db.rpc(IDS.parentA2, 'my_notifications', {});
  assert.ok(other.items.every((n) => n.student_id !== IDS.sara));
  await db.rpc(IDS.parentA1, 'mark_notifications_read', { p_ids: null });
  assert.equal((await db.rpc(IDS.parentA1, 'my_notifications', {})).unread, 0);
  await assert.rejects(db.rpc(null, 'my_notifications', {}), { code: '42501' });
}));

test('child_month_history: own child, this month up to today; tracking extras for the sheet', () => withDb(async (db) => {
  const d = await today(db);
  const rows = await db.rpc(IDS.parentA1, 'child_month_history', { p_student: IDS.sara, p_month: d });
  assert.ok(rows.length >= 2);
  assert.ok(rows.every((r) => r.service_date <= d));
  assert.deepEqual(await db.rpc(IDS.parentA1, 'child_month_history', { p_student: IDS.sara, p_month: '2000-01-01' }), []);
  await assert.rejects(db.rpc(IDS.parentA2, 'child_month_history', { p_student: IDS.sara, p_month: d }), pgError('not_found'));

  const trip = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.driverA, 'push_position', { p_trip: trip, p_lat: 24.74, p_lng: 46.70 });
  const live = await db.rpc(IDS.parentA1, 'track_child', { p_student: IDS.sara });
  assert.equal(live.target.kind, 'stop');
  assert.ok(live.stop && live.school, 'own stop and school only');
  assert.ok(!('stops' in live), 'never other families\' stops');
}));
