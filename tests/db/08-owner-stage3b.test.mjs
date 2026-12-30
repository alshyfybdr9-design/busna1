// Stage 3b: company owner dashboard backend. Every function is checked for the owner, for company
// staff (day-to-day yes; crew list, settings, medical/change logs no), for the crew and parents
// (nothing), and against another company's ids (always 'not_found'). Security items: F-6 (crew
// assignment), F-7 (HMAC invite codes), F-8 (parents' reads of announcements and schools), F-10.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDb, IDS, pgError } from './helpers.mjs';

const STAFF = '0d000000-0000-4000-8000-0000000000aa';
const addStaff = async (db) => {
  await db.admin(`insert into auth.users(id, phone) values ($1, '966500000777')`, [STAFF]);
  await db.admin(`insert into public.memberships(company_id, user_id, role, full_name, phone)
                  values ($1, $2, 'staff', 'موظفة تجريبية', '+966500000777')`, [IDS.companyA, STAFF]);
};
const today = async (db) => (await db.admin(`select app.today_riyadh()::text d`))[0].d;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const NF = pgError('not_found');

test('overview: alerts first (blocked trip with the child still on board), running trips, numbers; owner vs staff vs others', () => withDb(async (db) => {
  await addStaff(db);
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara });
  const end = await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip });
  assert.equal(end.error, 'child_onboard');

  const o = await db.rpc(IDS.ownerA, 'owner_overview', { p_company: IDS.companyA });
  assert.equal(o.my_role, 'owner');
  assert.equal(o.company.near_alert_minutes, 2);
  assert.equal(o.company.absence_cutoff_minutes, 30);
  const alert = o.alerts.find((a) => a.kind === 'child_left_onboard');
  assert.ok(alert, 'blocked-trip alert listed');
  assert.deepEqual(alert.students.map((s) => [s.full_name, s.status]), [['سارة', 'boarded']]);
  assert.equal(alert.route_name, 'مسار حي الورود');
  assert.equal(alert.driver_name, 'سالم السائق');
  assert.equal(alert.driver_phone, '+966500000102');
  const run = o.running.find((r) => r.trip_id === trip);
  assert.deepEqual([run.status, run.on_board, run.stops_left], ['blocked', 1, 1]);
  assert.equal(o.kpis.on_board_now, 1);
  assert.equal(o.kpis.running, 1);
  assert.ok(o.kpis.trips_today >= 4);
  assert.equal(o.follow_up.pending_students, 0);
  assert.ok(!JSON.stringify(o).includes('الفول'), 'no medical text');

  assert.equal((await db.rpc(STAFF, 'owner_overview', { p_company: IDS.companyA })).my_role, 'staff');
  for (const who of [IDS.ownerB, IDS.driverA, IDS.attendantA, IDS.parentA1, IDS.platformAdmin]) {
    await assert.rejects(db.rpc(who, 'owner_overview', { p_company: IDS.companyA }), NF);
  }
}));

test('students: list, detail with guardian and receiver phones (no medical text), add, edit, assign, archive', () => withDb(async (db) => {
  await addStaff(db);
  const list = await db.rpc(IDS.ownerA, 'owner_students', { p_company: IDS.companyA });
  const sara = list.find((s) => s.id === IDS.sara);
  assert.deepEqual([sara.route_name, sara.guardians, sara.has_medical_note], ['مسار حي الورود', 1, true]);
  assert.ok(list.every((s) => s.school_name));
  assert.ok(!JSON.stringify(list).includes('الفول'));

  const d = await db.rpc(STAFF, 'owner_student', { p_student: IDS.sara });
  assert.equal(d.guardians[0].phone, '+966500000105');
  assert.equal(d.receivers[0].phone, '+966500000199');
  assert.equal(d.medical_consent, true);
  assert.ok(!JSON.stringify(d).includes('الفول'));
  for (const who of [IDS.ownerB, IDS.driverA, IDS.parentA1]) {
    await assert.rejects(db.rpc(who, 'owner_student', { p_student: IDS.sara }), NF);
  }
  await assert.rejects(db.rpc(IDS.ownerA, 'owner_students', { p_company: IDS.companyB }), NF);

  // add (staff may), then put on a route: today's planned trips follow at once
  const id = await db.rpc(STAFF, 'save_student', { p_company: IDS.companyA, p_student: null, p_full_name: '  ريان   التجريبي ',
    p_grade: 'الرابع', p_school: IDS.schoolA, p_home_stop_label: null });
  const [row] = await db.admin('select full_name, status, board_code from public.students where id = $1', [id]);
  assert.deepEqual([row.full_name, row.status], ['ريان التجريبي', 'active']);
  assert.match(row.board_code, /^\d{6}$/);
  await db.rpc(IDS.ownerA, 'assign_student', { p_student: id, p_route: IDS.routeA1, p_stop: IDS.stopA1, p_direction: 'both' });
  const onTrips = await db.admin(`select t.direction from public.trip_students x join public.trips t on t.id = x.trip_id
                                   where x.student_id = $1 and t.status = 'planned' order by 1`, [id]);
  assert.deepEqual(onTrips.map((x) => x.direction), ['to_home', 'to_school']);
  // only the way to school
  await db.rpc(IDS.ownerA, 'assign_student', { p_student: id, p_route: IDS.routeA1, p_stop: IDS.stopA1, p_direction: 'to_school' });
  assert.equal((await db.admin(`select count(*)::int n from public.trip_students x join public.trips t on t.id = x.trip_id
                                 where x.student_id = $1 and t.direction = 'to_home'`, [id]))[0].n, 0);

  await db.rpc(IDS.ownerA, 'save_student', { p_company: IDS.companyA, p_student: id, p_full_name: 'ريان', p_grade: null,
    p_school: IDS.schoolA, p_home_stop_label: 'عند الباب' });
  assert.equal((await db.admin('select full_name from public.students where id = $1', [id]))[0].full_name, 'ريان');

  // cross-company and bad input
  await assert.rejects(db.rpc(IDS.ownerB, 'save_student', { p_company: IDS.companyA, p_student: null, p_full_name: 'س',
    p_grade: null, p_school: null, p_home_stop_label: null }), NF);
  await assert.rejects(db.rpc(IDS.ownerB, 'save_student', { p_company: IDS.companyB, p_student: null, p_full_name: 'سلمان',
    p_grade: null, p_school: IDS.schoolA, p_home_stop_label: null }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerB, 'save_student', { p_company: IDS.companyB, p_student: IDS.sara, p_full_name: 'سلمان',
    p_grade: null, p_school: null, p_home_stop_label: null }), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'assign_student', { p_student: id, p_route: 'ba000000-0000-4000-8000-000000000001',
    p_stop: 'bb000000-0000-4000-8000-000000000001', p_direction: 'both' }), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'assign_student', { p_student: id, p_route: IDS.routeA2, p_stop: IDS.stopA1,
    p_direction: 'both' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.driverA, 'assign_student', { p_student: id, p_route: null, p_stop: null, p_direction: 'both' }), NF);

  // archive: off planned trips, invite codes closed; restore
  await db.rpc(IDS.ownerA, 'create_invite', { p_student: id, p_phone: '0551112222' });
  await db.rpc(IDS.ownerA, 'set_student_status', { p_student: id, p_status: 'inactive' });
  assert.equal((await db.admin(`select count(*)::int n from public.trip_students where student_id = $1`, [id]))[0].n, 0);
  assert.equal((await db.admin(`select count(*)::int n from public.student_invites where student_id = $1 and revoked_at is null`, [id]))[0].n, 0);
  await db.rpc(IDS.ownerA, 'set_student_status', { p_student: id, p_status: 'active' });
  await assert.rejects(db.rpc(IDS.ownerA, 'set_student_status', { p_student: id, p_status: 'pending' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerB, 'set_student_status', { p_student: id, p_status: 'inactive' }), NF);
  // a parent's pending request shows on the overview and can be approved
  await db.admin(`update public.students set status = 'pending' where id = $1`, [id]);
  assert.equal((await db.rpc(IDS.ownerA, 'owner_overview', { p_company: IDS.companyA })).follow_up.pending_students, 1);
  await db.rpc(STAFF, 'approve_student', { p_student: id });
  assert.equal((await db.admin('select status from public.students where id = $1', [id]))[0].status, 'active');
}));

test('F-7: invite codes are stored as an HMAC with the Vault key, and still claim normally', () => withDb(async (db) => {
  const inv = await db.rpc(IDS.ownerA, 'create_invite', { p_student: IDS.lina, p_phone: '0500000107' });
  const [h] = await db.admin(`select code_hash,
      encode(extensions.hmac($2, (select decrypted_secret from vault.decrypted_secrets where name = 'invite_key'), 'sha256'), 'hex') hmac,
      encode(extensions.digest('busna-invite:' || $2, 'sha256'), 'hex') old
      from public.student_invites where id = $1`, [inv.invite_id, inv.code]);
  assert.equal(h.code_hash, h.hmac);
  assert.notEqual(h.code_hash, h.old);
  const np = 'a4000000-0000-4000-8000-000000000003';
  await db.rpc(np, 'set_my_profile', { p_full_name: 'أم لينا الثانية' });
  await db.rpc(np, 'accept_policy', { p_purposes: ['transport', 'location_sharing', 'notifications'], p_policy_version: 'v1' });
  const r = await db.rpc(np, 'claim_invite', { p_code: inv.code, p_relation: 'mother' });
  assert.equal(r.ok, true);
  // without the key nothing is issued (fails closed)
  await db.admin(`delete from vault.secrets where name = 'invite_key'`);
  await assert.rejects(db.rpc(IDS.ownerA, 'create_invite', { p_student: IDS.lina, p_phone: '0551234000' }), pgError('invite_key_missing'));
}));

test('schools and buses: add, edit, delete only when unused, duplicate plate, deactivate only when off every route', () => withDb(async (db) => {
  await addStaff(db);
  const sc = await db.rpc(STAFF, 'save_school', { p_company: IDS.companyA, p_school: null, p_name: 'مدرسة الأفق', p_district: 'الملقا',
    p_lat: 24.8, p_lng: 46.6 });
  await db.rpc(IDS.ownerA, 'save_school', { p_company: IDS.companyA, p_school: sc, p_name: 'مدرسة الأفق الأهلية', p_district: 'الملقا',
    p_lat: null, p_lng: null });
  const setup = await db.rpc(IDS.ownerA, 'owner_setup', { p_company: IDS.companyA });
  assert.deepEqual(setup.schools.find((s) => s.id === sc), { id: sc, name: 'مدرسة الأفق الأهلية', district: 'الملقا', address: null,
    lat: null, lng: null, students: 0, routes: 0 });
  await assert.rejects(db.rpc(IDS.ownerA, 'save_school', { p_company: IDS.companyA, p_school: null, p_name: 'م', p_district: null,
    p_lat: 24.8, p_lng: null }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'delete_school', { p_school: IDS.schoolA }), pgError('in_use'));
  await assert.rejects(db.rpc(IDS.ownerB, 'delete_school', { p_school: sc }), NF);
  await assert.rejects(db.rpc(IDS.ownerB, 'save_school', { p_company: IDS.companyB, p_school: sc, p_name: 'اختراق', p_district: null,
    p_lat: null, p_lng: null }), NF);
  await db.rpc(IDS.ownerA, 'delete_school', { p_school: sc });

  const bus = await db.rpc(STAFF, 'save_bus', { p_company: IDS.companyA, p_bus: null, p_label: 'باص 9', p_plate: 'ر ي ض 9009', p_capacity: 30 });
  await assert.rejects(db.rpc(IDS.ownerA, 'save_bus', { p_company: IDS.companyA, p_bus: null, p_label: null, p_plate: 'ر ي ض 1001',
    p_capacity: 20 }), pgError('plate_taken'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_bus', { p_company: IDS.companyA, p_bus: bus, p_label: null, p_plate: 'ر ي ض 9009',
    p_capacity: 300 }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'set_bus_active', { p_bus: 'a9000000-0000-4000-8000-000000000001', p_active: false }), pgError('in_use'));
  await db.rpc(IDS.ownerA, 'set_bus_active', { p_bus: bus, p_active: false });
  await assert.rejects(db.rpc(IDS.ownerB, 'set_bus_active', { p_bus: bus, p_active: true }), NF);
  await assert.rejects(db.rpc(IDS.ownerB, 'save_bus', { p_company: IDS.companyB, p_bus: bus, p_label: null, p_plate: 'ش م ل 0001',
    p_capacity: null }), NF);
  // an inactive bus cannot go on a route
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route', { p_company: IDS.companyA, p_route: null, p_name: 'مسار جديد', p_school: IDS.schoolA,
    p_bus: bus, p_driver: null, p_attendant: null, p_to_school_time: null, p_to_home_time: null }), pgError('invalid_input'));
}));

test('routes: F-6 crew must be an active member with that role in this company; times; ordered stops', () => withDb(async (db) => {
  const base = { p_company: IDS.companyA, p_route: null, p_name: 'مسار حي النخيل', p_school: IDS.schoolA,
    p_bus: 'a9000000-0000-4000-8000-000000000002', p_driver: IDS.driverA, p_attendant: IDS.attendantA,
    p_to_school_time: '06:30', p_to_home_time: '13:15' };
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route', { ...base, p_driver: IDS.driverB }), pgError('invalid_crew'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route', { ...base, p_driver: IDS.attendantA, p_attendant: null }), pgError('invalid_crew'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route', { ...base, p_attendant: IDS.parentA1 }), pgError('invalid_crew'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route', { ...base, p_bus: 'b9000000-0000-4000-8000-000000000001' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route', { ...base, p_school: 'b7000000-0000-4000-8000-000000000001' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerB, 'save_route', { ...base, p_company: IDS.companyB, p_route: IDS.routeA1 }), NF);
  await db.admin(`update public.memberships set is_active = false where user_id = $1`, [IDS.driverA2]);
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route', { ...base, p_driver: IDS.driverA2 }), pgError('invalid_crew'));
  const route = await db.rpc(IDS.ownerA, 'save_route', base);
  const r = (await db.rpc(IDS.ownerA, 'owner_setup', { p_company: IDS.companyA })).routes.find((x) => x.id === route);
  assert.deepEqual([r.to_school_time, r.to_home_time, r.driver_name, r.attendant_name], ['06:30', '13:15', 'سالم السائق', 'نورة المرافقة']);

  // stops: add three, reorder, rename, remove
  let stops = await db.rpc(IDS.ownerA, 'save_route_stops', { p_route: route, p_stops: [
    { name: 'الأولى', lat: 24.71, lng: 46.61 }, { name: 'الثانية' }, { name: 'الثالثة' }] });
  assert.deepEqual(stops.map((s) => [s.seq, s.name]), [[1, 'الأولى'], [2, 'الثانية'], [3, 'الثالثة']]);
  stops = await db.rpc(IDS.ownerA, 'save_route_stops', { p_route: route, p_stops: [
    { id: stops[2].id, name: 'الثالثة' }, { id: stops[0].id, name: 'الأولى', lat: 24.71, lng: 46.61 }] });
  assert.deepEqual(stops.map((s) => [s.seq, s.name]), [[1, 'الثالثة'], [2, 'الأولى']]);
  assert.equal(stops[1].lat, 24.71);
  // a stop of another route, a half coordinate, a repeated id: refused
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route_stops', { p_route: route, p_stops: [{ id: IDS.stopA1, name: 'x' }] }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route_stops', { p_route: route, p_stops: [{ name: 'x', lat: 24.7 }] }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route_stops', { p_route: route, p_stops: [{ id: stops[0].id, name: 'a' },
    { id: stops[0].id, name: 'b' }] }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerB, 'save_route_stops', { p_route: route, p_stops: [{ name: 'x' }] }), NF);
  // reorder the seeded route: سارة's stop goes second; removing it while she is assigned: in_use
  const seeded = (await db.rpc(IDS.ownerA, 'owner_setup', { p_company: IDS.companyA })).routes.find((x) => x.id === IDS.routeA1).stops;
  assert.deepEqual(seeded[0].students.map((s) => s.full_name), ['سارة']);
  const re = await db.rpc(IDS.ownerA, 'save_route_stops', { p_route: IDS.routeA1, p_stops: [seeded[1], seeded[0]] });
  assert.deepEqual(re.map((s) => s.id), [seeded[1].id, seeded[0].id]);
  await assert.rejects(db.rpc(IDS.ownerA, 'save_route_stops', { p_route: IDS.routeA1, p_stops: [seeded[1]] }), pgError('in_use'));

  await db.rpc(IDS.ownerA, 'set_route_active', { p_route: route, p_active: false });
  await assert.rejects(db.rpc(IDS.ownerB, 'set_route_active', { p_route: route, p_active: true }), NF);
}));

test('crew: owner invites by phone (always pending, N-1), new phone joins once verified (N-2), existing account accepts; staff cannot', () => withDb(async (db) => {
  await addStaff(db);
  for (const who of [STAFF, IDS.driverA, IDS.ownerB]) {
    await assert.rejects(db.rpc(who, 'invite_staff', { p_company: IDS.companyA, p_phone: '0551230001', p_role: 'driver',
      p_full_name: 'سائق جديد' }), NF);
  }
  await assert.rejects(db.rpc(IDS.ownerA, 'invite_staff', { p_company: IDS.companyA, p_phone: '0551230001', p_role: 'owner',
    p_full_name: 'مالك ثاني' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'invite_staff', { p_company: IDS.companyA, p_phone: '12345', p_role: 'driver',
    p_full_name: 'سائق' }), pgError('invalid_phone'));

  // a phone that never signed in: pending until it is VERIFIED
  const inv = await db.rpc(IDS.ownerA, 'invite_staff', { p_company: IDS.companyA, p_phone: '٠٥٥١٢٣٠٠٠١', p_role: 'driver',
    p_full_name: 'فيصل السائق' });
  assert.deepEqual(Object.keys(inv).sort(), ['expires_at', 'invite_id', 'status']);
  assert.equal(inv.status, 'pending');
  const setup = await db.rpc(IDS.ownerA, 'owner_setup', { p_company: IDS.companyA });
  assert.deepEqual(setup.staff_invites.map((i) => [i.full_name, i.phone, i.role, i.state]), [['فيصل السائق', '+966551230001', 'driver', 'open']]);
  assert.ok(setup.staff_invites[0].expires_at);
  assert.deepEqual((await db.rpc(STAFF, 'owner_setup', { p_company: IDS.companyA })).staff_invites, [], 'staff do not see crew invites');
  const newUser = randomUUID();
  // Supabase creates the row when the OTP is requested: nothing happens until the phone is verified
  await db.admin(`insert into auth.users(id, phone, phone_confirmed_at) values ($1, '966551230001', null)`, [newUser]);
  assert.equal((await db.rpc(newUser, 'my_session')).memberships.length, 0);
  await db.admin(`update auth.users set phone_confirmed_at = now() where id = $1`, [newUser]);
  const s = await db.rpc(newUser, 'my_session');
  assert.equal(s.home, 'crew');
  assert.deepEqual(s.memberships.map((m) => [m.role, m.full_name]), [['driver', 'فيصل السائق']]);
  assert.ok((await db.admin(`select accepted_at from public.staff_invites where id = $1`, [inv.invite_id]))[0].accepted_at);

  // revoked or expired invites never activate
  const inv2 = await db.rpc(IDS.ownerA, 'invite_staff', { p_company: IDS.companyA, p_phone: '0551230002', p_role: 'attendant',
    p_full_name: 'منيرة' });
  await assert.rejects(db.rpc(IDS.ownerB, 'revoke_staff_invite', { p_invite: inv2.invite_id }), NF);
  await db.rpc(IDS.ownerA, 'revoke_staff_invite', { p_invite: inv2.invite_id });
  const u2 = randomUUID();
  await db.admin(`insert into auth.users(id, phone) values ($1, '966551230002')`, [u2]);
  assert.equal((await db.rpc(u2, 'my_session')).memberships.length, 0);
  const inv3 = await db.rpc(IDS.ownerA, 'invite_staff', { p_company: IDS.companyA, p_phone: '0551230003', p_role: 'driver', p_full_name: 'قديم' });
  await db.admin(`update public.staff_invites set created_at = now() - interval '8 days' where id = $1`, [inv3.invite_id]);
  const u3 = randomUUID();
  await db.admin(`insert into auth.users(id, phone) values ($1, '966551230003')`, [u3]);
  assert.equal((await db.rpc(u3, 'my_session')).memberships.length, 0);
  assert.deepEqual(await db.rpc(u3, 'my_staff_invites'), []);
  await assert.rejects(db.rpc(u3, 'accept_staff_invite', { p_invite: inv3.invite_id }), NF);

  // an existing account (a parent of company A): same answer, nothing changes until that person accepts
  const act = await db.rpc(IDS.ownerA, 'invite_staff', { p_company: IDS.companyA, p_phone: '0500000106', p_role: 'driver',
    p_full_name: 'أم لينا' });
  assert.equal(act.status, 'pending');
  assert.equal((await db.rpc(IDS.parentA2, 'my_session')).memberships.length, 0);
  const mine = await db.rpc(IDS.parentA2, 'my_staff_invites');
  assert.deepEqual(mine.map((i) => [i.company_name, i.role]), [['نقل الواحة (تجريبي)', 'driver']]);
  for (const who of [IDS.parentA1, IDS.ownerA, IDS.driverA]) {
    await assert.rejects(db.rpc(who, 'accept_staff_invite', { p_invite: act.invite_id }), NF);
    assert.deepEqual(await db.rpc(who, 'my_staff_invites'), []);
  }
  await db.rpc(IDS.parentA2, 'accept_staff_invite', { p_invite: act.invite_id });
  assert.deepEqual((await db.rpc(IDS.parentA2, 'my_session')).memberships.map((m) => m.role), ['driver']);
  await assert.rejects(db.rpc(IDS.parentA2, 'accept_staff_invite', { p_invite: act.invite_id }), NF, 'single use');
  // decline
  const dec = await db.rpc(IDS.ownerA, 'invite_staff', { p_company: IDS.companyA, p_phone: '0500000105', p_role: 'attendant', p_full_name: 'أبو سارة' });
  await db.rpc(IDS.parentA1, 'decline_staff_invite', { p_invite: dec.invite_id });
  assert.deepEqual(await db.rpc(IDS.parentA1, 'my_staff_invites'), []);
  assert.equal((await db.rpc(IDS.parentA1, 'my_session')).memberships.length, 0);
  const st = (await db.rpc(IDS.ownerA, 'owner_setup', { p_company: IDS.companyA })).staff_invites.find((i) => i.id === dec.invite_id);
  assert.equal(st.state, 'declined');

  // deactivate: not yourself, not an owner; another company's member: not_found
  const [me] = await db.admin(`select id from public.memberships where user_id = $1`, [IDS.ownerA]);
  await assert.rejects(db.rpc(IDS.ownerA, 'set_member_active', { p_member: me.id, p_active: false }), pgError('invalid_input'));
  const [d2] = await db.admin(`select id from public.memberships where user_id = $1`, [IDS.driverA2]);
  await assert.rejects(db.rpc(STAFF, 'set_member_active', { p_member: d2.id, p_active: false }), NF);
  await assert.rejects(db.rpc(IDS.ownerB, 'set_member_active', { p_member: d2.id, p_active: false }), NF);
  await db.rpc(IDS.ownerA, 'set_member_active', { p_member: d2.id, p_active: false });
  assert.deepEqual(await db.rpc(IDS.driverA2, 'my_trips_today'), []);
  const audit = await db.admin(`select action from public.audit_log where company_id = $1 and action like 'staff.%' order by id`, [IDS.companyA]);
  assert.deepEqual(audit.map((a) => a.action), ['staff.invite', 'staff.joined', 'staff.invite', 'staff.invite_revoke', 'staff.invite',
    'staff.invite', 'staff.joined', 'staff.invite', 'staff.declined', 'staff.deactivate']);
}));

test('trips: list, change crew (F-6) on planned trips only, cancel tells parents and hides the trip from the crew', () => withDb(async (db) => {
  await addStaff(db);
  const d = await today(db);
  const trips = await db.rpc(STAFF, 'owner_trips', { p_company: IDS.companyA, p_from: d, p_to: d });
  assert.equal(trips.length, 4);
  assert.ok(trips.every((t) => t.route_name && t.counts));
  await assert.rejects(db.rpc(IDS.ownerA, 'owner_trips', { p_company: IDS.companyA, p_from: d, p_to: addDays(d, 40) }), pgError('invalid_date'));
  await assert.rejects(db.rpc(IDS.ownerB, 'owner_trips', { p_company: IDS.companyA, p_from: d, p_to: d }), NF);

  const trip = await db.tripId(IDS.routeA2, 'to_school');
  await assert.rejects(db.rpc(IDS.ownerA, 'assign_trip', { p_trip: trip, p_bus: null, p_driver: IDS.driverB, p_attendant: null }), pgError('invalid_crew'));
  await assert.rejects(db.rpc(IDS.ownerA, 'assign_trip', { p_trip: trip, p_bus: null, p_driver: IDS.driverA, p_attendant: IDS.driverA2 }), pgError('invalid_crew'));
  await assert.rejects(db.rpc(IDS.ownerB, 'assign_trip', { p_trip: trip, p_bus: null, p_driver: IDS.driverB, p_attendant: null }), NF);
  const a = await db.rpc(STAFF, 'assign_trip', { p_trip: trip, p_bus: 'a9000000-0000-4000-8000-000000000001',
    p_driver: IDS.driverA, p_attendant: IDS.attendantA });
  assert.deepEqual([a.driver_name, a.attendant_name, a.bus_label], ['سالم السائق', 'نورة المرافقة', 'باص 1']);

  const running = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: running });
  await assert.rejects(db.rpc(IDS.ownerA, 'assign_trip', { p_trip: running, p_bus: null, p_driver: IDS.driverA2, p_attendant: null }), pgError('trip_not_planned'));
  await assert.rejects(db.rpc(IDS.ownerA, 'cancel_trip', { p_trip: running, p_reason: null }), pgError('trip_not_planned'));

  const live = await db.rpc(IDS.ownerA, 'owner_trip', { p_trip: running });
  assert.equal(live.status, 'in_progress');
  assert.deepEqual(live.students.map((s) => s.full_name), ['سارة', 'عمر']);
  await assert.rejects(db.rpc(IDS.ownerB, 'owner_trip', { p_trip: running }), NF);
  await assert.rejects(db.rpc(IDS.driverA, 'owner_trip', { p_trip: running }), NF);

  // cancel the way home of route A1: parents told, crew no longer sees it, it cannot start
  const home = await db.tripId(IDS.routeA1, 'to_home');
  await assert.rejects(db.rpc(IDS.driverA, 'cancel_trip', { p_trip: home, p_reason: null }), NF);
  const c = await db.rpc(IDS.ownerA, 'cancel_trip', { p_trip: home, p_reason: 'عطل في الباص' });
  assert.deepEqual([c.ok, c.status, c.notified], [true, 'canceled', 2]);
  const n = await db.as(IDS.parentA1, `select data from public.notifications where trip_id = $1 and kind = 'trip_canceled'`, [home]);
  assert.equal(n.length, 2);
  assert.equal(n[0].data.reason, 'عطل في الباص');
  assert.ok((await db.rpc(IDS.driverA, 'my_trips_today')).every((t) => t.trip_id !== home));
  await assert.rejects(db.rpc(IDS.driverA, 'start_trip', { p_trip: home }), pgError('trip_canceled'));
  await assert.rejects(db.rpc(IDS.driverB, 'start_trip', { p_trip: home }), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'cancel_trip', { p_trip: home, p_reason: null }), pgError('trip_not_planned'));
}));

test('calendar: a holiday calls off planned trips in it and create_day_trips skips it', () => withDb(async (db) => {
  await addStaff(db);
  const d = await today(db);
  const nextWeek = addDays(d, 7);
  await assert.rejects(db.rpc(IDS.ownerA, 'save_holiday', { p_company: IDS.companyA, p_holiday: null, p_starts_on: addDays(d, -3),
    p_ends_on: addDays(d, -1), p_title: 'ماضي' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerB, 'save_holiday', { p_company: IDS.companyA, p_holiday: null, p_starts_on: d,
    p_ends_on: d, p_title: 'x' }), NF);
  const made = await db.rpc(IDS.ownerA, 'create_day_trips', { p_company: IDS.companyA, p_day: nextWeek });
  assert.equal(made, 4);
  const h = await db.rpc(STAFF, 'save_holiday', { p_company: IDS.companyA, p_holiday: null, p_starts_on: nextWeek,
    p_ends_on: addDays(nextWeek, 1), p_title: 'يوم التأسيس' });
  assert.equal(h.canceled_trips, 4);
  assert.equal((await db.admin(`select count(*)::int n from public.trips where company_id = $1 and service_date = $2 and status = 'canceled'`,
    [IDS.companyA, nextWeek]))[0].n, 4);
  assert.equal(await db.rpc(IDS.ownerA, 'create_day_trips', { p_company: IDS.companyA, p_day: addDays(nextWeek, 1) }), 0);
  const setup = await db.rpc(IDS.ownerA, 'owner_setup', { p_company: IDS.companyA });
  assert.ok(setup.holidays.some((x) => x.id === h.id && x.title === 'يوم التأسيس'));
  await assert.rejects(db.rpc(IDS.ownerB, 'delete_holiday', { p_holiday: h.id }), NF);
  await db.rpc(IDS.ownerA, 'delete_holiday', { p_holiday: h.id });
  assert.equal(await db.rpc(IDS.ownerA, 'create_day_trips', { p_company: IDS.companyA, p_day: addDays(nextWeek, 1) }), 4);
}));

test('announcements and F-8: parents get and read only what is meant for their children\'s school or route', () => withDb(async (db) => {
  await addStaff(db);
  // route A2 = لينا (parentA2) only
  const r = await db.rpc(STAFF, 'post_announcement', { p_company: IDS.companyA, p_audience: 'route', p_target: IDS.routeA2,
    p_body: 'الباص يتأخر 10 دقائق بكرة.', p_title: null });
  assert.equal(r.recipients, 1);
  const seen = async (who) => (await db.as(who, `select id from public.announcements where id = $1`, [r.id])).length;
  assert.equal(await seen(IDS.parentA2), 1);
  assert.equal(await seen(IDS.parentA1), 0, 'F-8: other route');
  assert.equal(await seen(IDS.parentB1), 0);
  assert.equal(await seen(IDS.driverA), 1, 'company members see all');
  const n1 = await db.rpc(IDS.parentA2, 'my_notifications', {});
  assert.equal(n1.items.find((x) => x.kind === 'announcement').data.text, 'الباص يتأخر 10 دقائق بكرة.');
  assert.ok((await db.rpc(IDS.parentA1, 'my_notifications', {})).items.every((x) => x.kind !== 'announcement'));

  const all = await db.rpc(IDS.ownerA, 'post_announcement', { p_company: IDS.companyA, p_audience: 'all', p_target: null,
    p_body: 'إجازة يوم الخميس.', p_title: 'إجازة' });
  assert.equal(all.recipients, 2, 'one per parent, not per child');
  const school = await db.rpc(IDS.ownerA, 'post_announcement', { p_company: IDS.companyA, p_audience: 'school', p_target: IDS.schoolA,
    p_body: 'اختبارات الأسبوع الجاي.', p_title: null });
  assert.equal(school.recipients, 2);
  const list = await db.rpc(IDS.ownerA, 'owner_announcements', { p_company: IDS.companyA });
  assert.deepEqual(list.slice(0, 3).map((a) => [a.audience, a.recipients]).sort(), [['all', 2], ['route', 1], ['school', 2]]);
  assert.equal(list.find((a) => a.audience === 'route').target_name, 'مسار حي الياسمين');

  await assert.rejects(db.rpc(IDS.ownerB, 'post_announcement', { p_company: IDS.companyB, p_audience: 'route', p_target: IDS.routeA2,
    p_body: 'x', p_title: null }), NF);
  await assert.rejects(db.rpc(IDS.ownerB, 'post_announcement', { p_company: IDS.companyA, p_audience: 'all', p_target: null,
    p_body: 'x', p_title: null }), NF);
  await assert.rejects(db.rpc(IDS.parentA1, 'post_announcement', { p_company: IDS.companyA, p_audience: 'all', p_target: null,
    p_body: 'x', p_title: null }), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'post_announcement', { p_company: IDS.companyA, p_audience: 'all', p_target: IDS.routeA2,
    p_body: 'x', p_title: null }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerB, 'owner_announcements', { p_company: IDS.companyA }), NF);

  // F-8 schools: a parent reads only their own children's schools
  const sc = await db.rpc(IDS.ownerA, 'save_school', { p_company: IDS.companyA, p_school: null, p_name: 'مدرسة أخرى', p_district: null,
    p_lat: null, p_lng: null });
  assert.deepEqual((await db.as(IDS.parentA1, `select id from public.schools`)).map((x) => x.id), [IDS.schoolA]);
  assert.equal((await db.as(IDS.driverA, `select id from public.schools where id = $1`, [sc])).length, 1);
}));

test('reports: owner and staff get operations reports; medical-access and change logs are owner only', () => withDb(async (db) => {
  await addStaff(db);
  const d = await today(db);
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara });
  await db.rpc(IDS.attendantA, 'record_drop', { p_trip: trip, p_student: IDS.sara, p_receiver_id: IDS.khaledReceiver });
  await db.rpc(IDS.parentA2, 'report_absence', { p_student: IDS.lina, p_day: addDays(d, 1), p_direction: 'both', p_reason: 'موعد' });
  await db.rpc(IDS.ownerA, 'student_medical', { p_student: IDS.lina });

  const args = (kind) => ({ p_company: IDS.companyA, p_kind: kind, p_from: d, p_to: addDays(d, 1) });
  const att = await db.rpc(STAFF, 'owner_report', args('attendance'));
  assert.equal(att.rows[0].day, d);
  assert.ok(att.rows[0].trips >= 4);
  assert.equal((await db.rpc(STAFF, 'owner_report', args('on_time'))).rows.length, 4);
  assert.deepEqual((await db.rpc(STAFF, 'owner_report', args('absences'))).rows.map((x) => [x.student, x.reason]), [['لينا', 'موعد']]);
  const ho = (await db.rpc(STAFF, 'owner_report', args('handovers'))).rows;
  assert.deepEqual(ho.map((x) => [x.student, x.receiver, x.method, x.by]), [['سارة', 'خالد (تجريبي)', 'receiver', 'نورة المرافقة']]);
  for (const kind of ['medical_log', 'audit']) {
    await assert.rejects(db.rpc(STAFF, 'owner_report', args(kind)), NF);
  }
  const med = await db.rpc(IDS.ownerA, 'owner_report', args('medical_log'));
  assert.deepEqual(med.rows.map((x) => [x.student, x.viewer, x.role, x.allowed]), [['لينا', 'فهد التجريبي', 'owner', true]]);
  assert.ok(!JSON.stringify(med).includes('ربو'), 'the log never holds the note');
  assert.ok((await db.rpc(IDS.ownerA, 'owner_report', args('audit'))).rows.some((x) => x.action === 'trip.start'));
  await assert.rejects(db.rpc(IDS.ownerA, 'owner_report', { ...args('attendance'), p_to: addDays(d, 200) }), pgError('invalid_date'));
  await assert.rejects(db.rpc(IDS.ownerA, 'owner_report', args('payments_secret')), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerB, 'owner_report', args('attendance')), NF);
  await assert.rejects(db.rpc(IDS.ownerB, 'owner_report', args('medical_log')), NF);
}));

test('F-10: a medical view refused by the rate limit is still written to the access log', () => withDb(async (db) => {
  for (let i = 0; i < 60; i++) assert.equal((await db.rpc(IDS.ownerA, 'student_medical', { p_student: IDS.lina })).allowed, true);
  assert.deepEqual(await db.rpc(IDS.ownerA, 'student_medical', { p_student: IDS.lina }), { allowed: false, error: 'rate_limited' });
  const [log] = await db.admin(`select count(*)::int n, count(*) filter (where not allowed)::int refused
                                  from public.medical_access_log where viewer_user_id = $1`, [IDS.ownerA]);
  assert.deepEqual(log, { n: 61, refused: 1 });
}));

test('settings (owner only): company name, phone, near-alert minutes, absence cutoff drives the parents\' cutoff', () => withDb(async (db) => {
  await addStaff(db);
  const base = { p_company: IDS.companyA, p_name: 'شركة الربيع للنقل', p_phone: '0500000101', p_near_alert_minutes: 5,
    p_absence_cutoff_minutes: 60 };
  await assert.rejects(db.rpc(STAFF, 'save_company_settings', base), NF);
  await assert.rejects(db.rpc(IDS.ownerB, 'save_company_settings', base), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'save_company_settings', { ...base, p_phone: '123' }), pgError('invalid_phone'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_company_settings', { ...base, p_near_alert_minutes: 0 }), pgError('invalid_input'));
  const c = await db.rpc(IDS.ownerA, 'save_company_settings', base);
  assert.deepEqual([c.name, c.phone, c.near_alert_minutes, c.absence_cutoff_minutes], ['شركة الربيع للنقل', '+966500000101', 5, 60]);

  // cutoff: trip in 45 minutes → closed with 60, open with 30
  const trip = await db.tripId(IDS.routeA2, 'to_home');
  await db.admin(`update public.trips set scheduled_at = now() + interval '45 minutes' where id = $1`, [trip]);
  const cut = async () => (await db.admin(`select app.absence_cutoff_passed($1, app.today_riyadh(), 'to_home') x`, [IDS.lina]))[0].x;
  assert.equal(await cut(), true);
  await db.rpc(IDS.ownerA, 'save_company_settings', { ...base, p_absence_cutoff_minutes: 30 });
  assert.equal(await cut(), false);

  // near alert: 5 minutes ≈ 1.5 km, so عمر's stop (≈ 830 m away) is told too
  await db.rpc(IDS.ownerA, 'save_company_settings', base);
  const t2 = await db.tripId(IDS.routeA1, 'to_school');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: t2 });
  const p = await db.rpc(IDS.driverA, 'push_position', { p_trip: t2, p_lat: 24.7309, p_lng: 46.6900, p_speed_kmh: 30 });
  assert.equal(p.near_notified, 2);
}));

test('alerts: ack and close (emergency); child-on-bus alerts close only through the child; other companies cannot', () => withDb(async (db) => {
  await addStaff(db);
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
  await db.rpc(IDS.driverA, 'raise_emergency', { p_trip: trip, p_note: 'عطل', p_lat: 24.72, p_lng: 46.68 });
  await db.rpc(IDS.attendantA, 'record_board', { p_trip: trip, p_student: IDS.sara });
  await db.rpc(IDS.driverA, 'end_trip', { p_trip: trip });
  const o = await db.rpc(STAFF, 'owner_overview', { p_company: IDS.companyA });
  const em = o.alerts.find((a) => a.kind === 'emergency');
  assert.deepEqual([em.note, em.lat, em.lng], ['عطل', 24.72, 46.68]);
  const left = o.alerts.find((a) => a.kind === 'child_left_onboard');
  await assert.rejects(db.rpc(IDS.ownerB, 'resolve_alert', { p_alert: em.id }), NF);
  await assert.rejects(db.rpc(IDS.parentA1, 'resolve_alert', { p_alert: em.id }), NF);
  await assert.rejects(db.rpc(STAFF, 'resolve_alert', { p_alert: left.id }), pgError('invalid_state'));
  await db.rpc(STAFF, 'ack_alert', { p_alert: left.id });
  await db.rpc(STAFF, 'resolve_alert', { p_alert: em.id });
  // staff cannot resolve the blocked trip (owner only, F-3); the owner can
  await assert.rejects(db.rpc(STAFF, 'resolve_blocked_trip', { p_trip: trip, p_student: IDS.sara, p_resolution: 'returned_to_office',
    p_note: null }), NF);
  await db.rpc(IDS.ownerA, 'resolve_blocked_trip', { p_trip: trip, p_student: IDS.sara, p_resolution: 'returned_to_office', p_note: null });
  const after = await db.rpc(IDS.ownerA, 'owner_overview', { p_company: IDS.companyA });
  assert.deepEqual(after.alerts.filter((a) => a.trip_id === trip), []);
  assert.equal(after.running.length, 0);
}));

test('no owner function answers the crew, parents or another company', () => withDb(async (db) => {
  const d = await today(db);
  const calls = [
    ['owner_overview', { p_company: IDS.companyA }], ['owner_students', { p_company: IDS.companyA }],
    ['owner_setup', { p_company: IDS.companyA }], ['owner_announcements', { p_company: IDS.companyA }],
    ['owner_trips', { p_company: IDS.companyA, p_from: d, p_to: d }], ['owner_student', { p_student: IDS.sara }],
    ['owner_report', { p_company: IDS.companyA, p_kind: 'attendance', p_from: d, p_to: d }],
    ['save_bus', { p_company: IDS.companyA, p_bus: null, p_label: null, p_plate: 'ز ز ز 1', p_capacity: null }],
    ['delete_holiday', { p_holiday: randomUUID() }], ['resolve_alert', { p_alert: randomUUID() }],
  ];
  for (const who of [IDS.driverA, IDS.attendantA, IDS.parentA1, IDS.ownerB, IDS.platformAdmin]) {
    for (const [fn, args] of calls) await assert.rejects(db.rpc(who, fn, args), NF, `${fn} answered ${who}`);
  }
  await assert.rejects(db.as(null, `select public.owner_overview($1)`, [IDS.companyA]), { code: '42501' });
}));
