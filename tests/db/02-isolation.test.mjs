// Company isolation, "a parent sees only their own children", and no direct client writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';

test('parent sees only their own children (table and RPC)', () => withDb(async (db) => {
  const rows = await db.as(IDS.parentA1, 'select id from public.students order by full_name');
  assert.deepEqual(rows.map((r) => r.id).sort(), [IDS.sara, IDS.omar].sort());

  const kids = await db.rpc(IDS.parentA1, 'my_children');
  assert.deepEqual(kids.map((k) => k.id).sort(), [IDS.sara, IDS.omar].sort());
  assert.ok(kids.every((k) => !('medical_notes_enc' in k) && !('notes' in k)));

  const other = await db.rpc(IDS.parentA2, 'my_children');
  assert.deepEqual(other.map((k) => k.id), [IDS.lina]);

  // no positions, events, logs, other parents' receivers
  for (const t of ['bus_positions', 'trip_events', 'medical_access_log', 'audit_log', 'route_students', 'memberships']) {
    const r = await db.as(IDS.parentA1, `select count(*)::int as n from public.${t}`);
    assert.equal(r[0].n, 0, `parent should read no rows from ${t}`);
  }
  const rec = await db.as(IDS.parentA1, 'select student_id from public.authorized_receivers');
  assert.ok(rec.every((r) => [IDS.sara, IDS.omar].includes(r.student_id)));
}));

test('company owner sees only their company', () => withDb(async (db) => {
  const a = await db.as(IDS.ownerA, 'select distinct company_id from public.students');
  assert.deepEqual(a.map((r) => r.company_id), [IDS.companyA]);
  const b = await db.as(IDS.ownerB, 'select id from public.students');
  assert.deepEqual(b.map((r) => r.id), [IDS.yousef]);
  for (const t of ['trips', 'trip_students', 'guardians', 'schools', 'routes', 'buses', 'companies', 'authorized_receivers']) {
    const r = await db.as(IDS.ownerB, `select count(*)::int as n from public.${t} where company_id = $1`.replace(
      'where company_id', t === 'companies' ? 'where id' : 'where company_id'), [IDS.companyA]);
    assert.equal(r[0].n, 0, `owner B must not see company A rows in ${t}`);
  }
  await assert.rejects(db.rpc(IDS.ownerB, 'trip_roster', { p_trip: await db.tripId(IDS.routeA1, 'to_school') }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.ownerB, 'approve_student', { p_student: IDS.sara }), pgError('not_found'));
}));

test('platform owner sees companies but no children', () => withDb(async (db) => {
  const c = await db.as(IDS.platformAdmin, 'select count(*)::int as n from public.companies');
  assert.equal(c[0].n, 2);
  for (const t of ['students', 'trips', 'bus_positions', 'authorized_receivers']) {
    const r = await db.as(IDS.platformAdmin, `select count(*)::int as n from public.${t}`);
    assert.equal(r[0].n, 0);
  }
  const med = await db.rpc(IDS.platformAdmin, 'student_medical', { p_student: IDS.sara });
  assert.equal(med.allowed, false);
}));

test('crew sees only their own trips of today', () => withDb(async (db) => {
  const mine = await db.rpc(IDS.driverA, 'my_trips_today');
  assert.equal(mine.length, 2);
  assert.ok(mine.every((t) => t.route_name === 'مسار حي الورود'));
  const other = await db.rpc(IDS.driverA2, 'my_trips_today');
  assert.ok(other.every((t) => t.route_name === 'مسار حي الياسمين'));
  const viaTable = await db.as(IDS.driverA, 'select distinct route_id from public.trips');
  assert.deepEqual(viaTable.map((r) => r.route_id), [IDS.routeA1]);
  await assert.rejects(db.rpc(IDS.driverA2, 'trip_roster', { p_trip: await db.tripId(IDS.routeA1, 'to_school') }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.driverB, 'start_trip', { p_trip: await db.tripId(IDS.routeA1, 'to_school') }), pgError('not_found'));
}));

test('a client cannot INSERT / UPDATE / DELETE tables directly', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  const attempts = [
    [IDS.parentA1, `insert into public.students(company_id, full_name, board_code) values ('${IDS.companyA}', 'x', '999999')`],
    [IDS.parentA1, `update public.students set full_name = 'x' where id = '${IDS.sara}'`],
    [IDS.parentA1, `insert into public.authorized_receivers(company_id, student_id, full_name, relation) values ('${IDS.companyA}', '${IDS.sara}', 'x', 'y')`],
    [IDS.parentA1, `insert into public.notifications(company_id, user_id, kind) values ('${IDS.companyA}', '${IDS.parentA1}', 'payment')`],
    [IDS.parentA1, `update public.fee_invoices set status = 'paid'`],
    [IDS.parentA1, `update public.payments set status = 'captured'`],
    [IDS.driverA, `update public.trip_students set status = 'dropped' where trip_id = '${trip}'`],
    [IDS.driverA, `update public.trips set status = 'completed' where id = '${trip}'`],
    [IDS.driverA, `insert into public.bus_positions(trip_id, company_id, lat, lng, recorded_at) values ('${trip}', '${IDS.companyA}', 1, 1, now())`],
    [IDS.ownerA, `delete from public.trip_events`],
    [IDS.ownerA, `insert into public.memberships(company_id, user_id, role, full_name) values ('${IDS.companyA}', '${IDS.parentA1}', 'owner', 'xx')`],
    [IDS.ownerA, `delete from public.medical_access_log`],
    [IDS.ownerA, `update public.audit_log set action = 'x'`],
    [null, `insert into public.companies(name) values ('xx')`],
  ];
  for (const [uid, sql] of attempts) {
    await assert.rejects(db.as(uid, sql), { code: '42501' }, sql);
  }
}));
