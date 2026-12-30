// Stage 5: Web Push subscriptions + due notifications (F-13, R-44) and retention (F-11, R-23, P-04).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';

const DENIED = pgError('42501');
const P256 = 'B' + 'A'.repeat(86);          // 87 chars = 65 bytes base64url (shape only)
const AUTH = 'Q'.repeat(22);                // 16 bytes
const sub = (n) => ({ p_endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, p_key: P256, p_auth: AUTH, p_user_agent: 'test' });
const addNote = (db, uid, kind, over = {}) => db.admin(
  `insert into public.notifications(company_id, user_id, student_id, kind, data, deliver_after, created_at, canceled_at, sent_at)
   values ($1, $2, $3, $4, $5, coalesce($6, now()), coalesce($7, now()), $8, $9) returning id`,
  [over.company || IDS.companyA, uid, over.student === undefined ? IDS.sara : over.student, kind, over.data || {},
   over.deliver_after || null, over.created_at || null, over.canceled_at || null, over.sent_at || null]).then((r) => r[0].id);

test('push subscriptions: own rows only, one per company of the user, validated, moved on re-login', () => withDb(async (db) => {
  assert.deepEqual(await db.rpc(IDS.parentA1, 'save_push_subscription', sub(1)), { ok: true, companies: 1 });
  assert.deepEqual(await db.rpc(IDS.parentA1, 'my_push_status', { p_endpoint: sub(1).p_endpoint }), { registered: true });
  assert.deepEqual(await db.rpc(IDS.parentA2, 'my_push_status', { p_endpoint: sub(1).p_endpoint }), { registered: false });
  // someone else cannot remove it
  assert.equal(await db.rpc(IDS.parentA2, 'remove_push_subscription', { p_endpoint: sub(1).p_endpoint }), 0);
  assert.equal(await db.rpc(IDS.ownerB, 'remove_push_subscription', { p_endpoint: sub(1).p_endpoint }), 0);
  // the same device signs in as another user: the row moves (no pushes for the previous user)
  await db.rpc(IDS.parentB1, 'save_push_subscription', sub(1));
  const rows = await db.admin(`select user_id, company_id from public.push_subscriptions where endpoint = $1`, [sub(1).p_endpoint]);
  assert.deepEqual(rows, [{ user_id: IDS.parentB1, company_id: IDS.companyB }]);
  assert.equal(await db.rpc(IDS.parentB1, 'remove_push_subscription', { p_endpoint: sub(1).p_endpoint }), 1);
  // validation
  for (const bad of [{ p_endpoint: 'http://fcm.googleapis.com/x' }, { p_endpoint: 'https://evil.example/x' }, { p_endpoint: 'https://10.0.0.5/x' }, { p_endpoint: 'https://fcm.googleapis.com:8443/x' }, { p_endpoint: 'javascript:alert(1)' }, { p_key: 'short' },
    { p_auth: 'a b' }, { p_endpoint: 'https://' + 'a'.repeat(1000) }]) {
    await assert.rejects(db.rpc(IDS.parentA1, 'save_push_subscription', { ...sub(2), ...bad }), pgError('invalid_input'), JSON.stringify(bad));
  }
  // nobody reads the table or calls the service functions from the client
  for (const who of [IDS.parentA1, IDS.ownerA, IDS.driverA]) {
    await assert.rejects(db.as(who, `select * from public.push_subscriptions`), DENIED);
    await assert.rejects(db.rpc(who, 'notify_due'), DENIED);
    await assert.rejects(db.rpc(who, 'push_remove_endpoint', { p_endpoint: sub(1).p_endpoint }), DENIED);
  }
  await assert.rejects(db.rpc(null, 'save_push_subscription', sub(3)), DENIED);
}));

test('F-13 notify_due: only due, unsent, not canceled; at most once; minimal payload without medical data', () => withDb(async (db) => {
  await db.admin(`update public.notifications set sent_at = now() where sent_at is null`);   // seed rows out of the way
  await db.rpc(IDS.parentA1, 'save_push_subscription', sub(10));
  await db.rpc(IDS.parentA1, 'save_push_subscription', sub(11));
  const due = await addNote(db, IDS.parentA1, 'boarded', { data: { direction: 'to_school', at: '2026-12-30T05:00:00Z', receiver_name: 'خالد', note: 'سري' } });
  const held = await addNote(db, IDS.parentA1, 'dropped', { deliver_after: new Date(Date.now() + 10_000).toISOString() });
  await addNote(db, IDS.parentA1, 'near', { canceled_at: new Date().toISOString() });
  await addNote(db, IDS.parentA1, 'near', { sent_at: new Date().toISOString() });
  const stale = await addNote(db, IDS.parentA1, 'near', { created_at: new Date(Date.now() - 7 * 3600_000).toISOString() });
  const nosub = await addNote(db, IDS.parentA2, 'boarded', { student: IDS.lina });
  const out = await db.service('notify_due', { p_limit: 50 });
  assert.deepEqual(out.map((x) => x.id), [due]);
  const n = out[0];
  assert.equal(n.kind, 'boarded');
  assert.equal(n.student_first_name, 'سارة');
  assert.equal(n.company_name, 'نقل الواحة (تجريبي)');
  assert.deepEqual(n.data, { direction: 'to_school', at: '2026-12-30T05:00:00Z' }, 'only whitelisted data keys');
  assert.equal(n.subscriptions.length, 2);
  const s = JSON.stringify(out);
  for (const secret of ['حساسية', 'medical', 'خالد', 'سري', 'phone', '9665']) assert.ok(!s.includes(secret), secret);
  // claimed rows are marked sent (also the stale one and the one without devices); the held one is not
  const st = await db.admin(`select id, sent_at is not null s from public.notifications where id = any($1)`, [[due, held, stale, nosub]]);
  assert.deepEqual(Object.fromEntries(st.map((x) => [x.id, x.s])), { [due]: true, [held]: false, [stale]: true, [nosub]: true });
  assert.deepEqual(await db.service('notify_due'), [], 'never twice');
  // once due, the held one goes out
  await db.admin(`update public.notifications set deliver_after = now() - interval '1 second' where id = $1`, [held]);
  assert.deepEqual((await db.service('notify_due')).map((x) => x.id), [held]);
  // 404/410 cleanup removes the endpoint everywhere
  assert.equal(await db.service('push_remove_endpoint', { p_endpoint: sub(10).p_endpoint }), 1);
  assert.equal((await db.admin(`select count(*)::int n from public.push_subscriptions where user_id = $1`, [IDS.parentA1]))[0].n, 1);
}));

test('message notifications reach company devices, without the message text', () => withDb(async (db) => {
  await db.admin(`update public.notifications set sent_at = now() where sent_at is null`);
  await db.rpc(IDS.ownerA, 'save_push_subscription', sub(20));
  await db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'مرحبا، عند سارة حساسية' });
  const out = await db.service('notify_due');
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'message');
  assert.equal(out[0].student_first_name, null);
  assert.ok(!JSON.stringify(out).includes('حساسية'), 'message text never in a push');
  assert.equal(out[0].data.side, 'parent');
}));

test('retention: positions, rate limits, trip events, messages, notifications, audit, invites, devices', () => withDb(async (db) => {
  const old = (days) => new Date(Date.now() - days * 86400_000).toISOString();
  await db.admin(`insert into app.rate_limits(key, window_start, hits) values ('t:old', $1, 1), ('t:new', now(), 1)`, [old(2)]);
  await db.admin(`update public.messages set created_at = $1 where body like 'السلام%'`, [old(400)]);
  await db.admin(`insert into public.audit_log(company_id, action, created_at) values ($1, 'test.old', $2), ($1, 'test.new', now())`, [IDS.companyA, old(800)]);
  await db.admin(`insert into public.medical_access_log(company_id, student_id, allowed, viewed_at) values ($1, $2, true, $3)`, [IDS.companyA, IDS.sara, old(800)]);
  const oldNote = await addNote(db, IDS.parentA1, 'near', { created_at: old(200) });
  const keepNote = await addNote(db, IDS.parentA1, 'near', { created_at: old(10) });
  await db.admin(`insert into public.student_invites(company_id, student_id, phone, code_hash, expires_at) values
    ($1, $2, '+966500000999', 'h-old', $3), ($1, $2, '+966500000998', 'h-new', now() + interval '1 day')`, [IDS.companyA, IDS.sara, old(40)]);
  await db.admin(`insert into public.staff_invites(company_id, phone, role, full_name, created_at) values
    ($1, '+966500000997', 'driver', 'سائق قديم', $2), ($1, '+966500000996', 'driver', 'سائق جديد', now())`, [IDS.companyA, old(60)]);
  await db.rpc(IDS.parentA1, 'save_push_subscription', sub(30));
  await db.rpc(IDS.parentA1, 'save_push_subscription', sub(31));
  await db.admin(`update public.push_subscriptions set updated_at = $1 where endpoint = $2`, [old(200), sub(30).p_endpoint]);
  const trip = (await db.admin(`select id from public.trips where company_id = $1 limit 1`, [IDS.companyA]))[0].id;
  await db.admin(`insert into public.trip_events(company_id, trip_id, kind, server_ts, result) values ($1, $2, 'start', $3, '{}'), ($1, $2, 'start', now(), '{}')`,
    [IDS.companyA, trip, old(420)]);
  const before = (await db.admin(`select count(*)::int n from public.trip_events`))[0].n;

  assert.equal((await db.admin(`select app.purge_rate_limits() n`))[0].n >= 1, true);
  assert.deepEqual((await db.admin(`select key from app.rate_limits where key like 't:%'`)).map((x) => x.key), ['t:new']);
  assert.equal((await db.admin(`select app.purge_messages() n`))[0].n, 1);
  assert.equal((await db.admin(`select count(*)::int n from public.messages where conversation_id = $1`, [IDS.convA1]))[0].n, 1);
  assert.equal((await db.admin(`select app.purge_audit() n`))[0].n, 2);
  assert.deepEqual((await db.admin(`select action from public.audit_log where action like 'test.%'`)).map((x) => x.action), ['test.new']);
  assert.equal((await db.admin(`select app.purge_notifications() n`))[0].n, 1);
  assert.deepEqual((await db.admin(`select id from public.notifications where id = any($1)`, [[oldNote, keepNote]])).map((x) => x.id), [keepNote]);
  assert.equal((await db.admin(`select app.purge_invites() n`))[0].n, 2);
  assert.deepEqual((await db.admin(`select full_name from public.staff_invites where full_name like 'سائق %'`)).map((x) => x.full_name), ['سائق جديد']);
  assert.equal((await db.admin(`select app.purge_push_subscriptions() n`))[0].n, 1);
  assert.equal((await db.admin(`select app.purge_trip_events() n`))[0].n, 1);
  assert.equal((await db.admin(`select count(*)::int n from public.trip_events`))[0].n, before - 1);
  // the daily wrapper runs them all; nothing left to purge now
  const r = (await db.admin(`select app.retention() r`))[0].r;
  assert.deepEqual(Object.keys(r).sort(), ['audit', 'invites', 'medical_notes', 'messages', 'notifications', 'positions', 'push_subscriptions',
    'rate_limits', 'trip_events', 'trips']);
  for (const k of ['audit', 'invites', 'messages', 'notifications', 'push_subscriptions', 'trip_events']) assert.equal(r[k], 0, k);
  // clients cannot run them; locally there is no pg_cron, so nothing is scheduled
  for (const who of [IDS.ownerA, IDS.parentA1]) {
    await assert.rejects(db.as(who, `select app.retention()`), DENIED);
    await assert.rejects(db.as(who, `select app.schedule_jobs()`), DENIED);
    await assert.rejects(db.as(who, `select app.call_edge('push-send')`), DENIED);
  }
  assert.equal((await db.admin(`select app.schedule_jobs() s`))[0].s, 'pg_cron not installed: nothing scheduled');
  assert.equal((await db.admin(`select app.call_edge('push-send') s`))[0].s, null);
}));

test('round 4: archived children\'s medical notes (P5-1), trips older than 400 days (P5-4), push host allowlist (P5-2)', () => withDb(async (db) => {
  // P5-1: 30 days after archiving, the note goes; audited without text; active children keep theirs
  await db.rpc(IDS.ownerA, 'set_student_status', { p_student: IDS.sara, p_status: 'inactive' });
  assert.equal((await db.admin(`select app.purge_medical_notes() n`))[0].n, 0, 'purged before 30 days');
  await db.admin(`update public.students set updated_at = now() - interval '31 days' where id = $1`, [IDS.sara]);
  assert.equal((await db.admin(`select app.purge_medical_notes() n`))[0].n, 1);
  assert.equal((await db.admin(`select medical_notes_enc is null gone from public.students where id = $1`, [IDS.sara]))[0].gone, true);
  const [au] = await db.admin(`select data from public.audit_log where action = 'medical.purged' and entity_id = $1`, [IDS.sara]);
  assert.doesNotMatch(JSON.stringify(au.data), /حساسية|الفول/);
  // P5-4: an old trip goes with its handover records and alerts; a running trip never does
  const [t] = await db.admin(`select id, route_id, bus_id from public.trips where company_id = $1 limit 1`, [IDS.companyA]);
  const [old] = await db.admin(`insert into public.trips(company_id, route_id, bus_id, service_date, direction, status)
    values ($1, $2, $3, app.today_riyadh() - 401, 'to_school', 'completed') returning id`, [IDS.companyA, t.route_id, t.bus_id]);
  await db.admin(`insert into public.trip_students(company_id, trip_id, student_id, status, handed_to_name)
    values ($1, $2, $3, 'expected', 'خالد الجار')`, [IDS.companyA, old.id, IDS.omar]);
  await db.admin(`insert into public.alerts(company_id, trip_id, kind) values ($1, $2, 'emergency')`, [IDS.companyA, old.id]);
  const [run] = await db.admin(`insert into public.trips(company_id, route_id, bus_id, service_date, direction, status)
    values ($1, $2, $3, app.today_riyadh() - 402, 'to_home', 'in_progress') returning id`, [IDS.companyA, t.route_id, t.bus_id]);
  assert.equal((await db.admin(`select app.purge_trips() n`))[0].n, 1);
  assert.equal((await db.admin(`select count(*)::int n from public.trip_students where trip_id = $1`, [old.id]))[0].n, 0);
  assert.equal((await db.admin(`select count(*)::int n from public.alerts where trip_id = $1`, [old.id]))[0].n, 0);
  assert.equal((await db.admin(`select count(*)::int n from public.trips where id = $1`, [run.id]))[0].n, 1);
  for (const who of [IDS.ownerA, IDS.parentA1]) {
    await assert.rejects(db.as(who, `select app.purge_medical_notes()`), DENIED);
    await assert.rejects(db.as(who, `select app.purge_trips()`), DENIED);
  }
  // P5-2: browsers' push services only
  for (const ep of ['https://fcm.googleapis.com/fcm/send/a', 'https://updates.push.services.mozilla.com/wpush/v2/a',
    'https://web.push.apple.com/QA', 'https://wns2-par02p.notify.windows.com/w/?token=a']) {
    assert.equal((await db.rpc(IDS.parentA1, 'save_push_subscription', { ...sub(40), p_endpoint: ep })).ok, true, ep);
  }
  for (const ep of ['https://127.0.0.1/x', 'https://169.254.169.254/latest/', 'https://fcm.googleapis.com.evil.example/x',
    'https://user@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://[::1]/x', 'https://push.services.mozilla.com.evil/x']) {
    await assert.rejects(db.rpc(IDS.parentA1, 'save_push_subscription', { ...sub(41), p_endpoint: ep }), pgError('invalid_input'), ep);
  }
  await assert.rejects(db.admin(`insert into public.push_subscriptions(company_id, user_id, endpoint, p256dh, auth)
    values ($1, $2, 'https://evil.example/x', 'k', 'a')`, [IDS.companyA, IDS.parentA1]), /check constraint/);
}));
