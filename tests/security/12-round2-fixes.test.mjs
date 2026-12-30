// Round-2 fixes (migration 20261231000100_security_round2.sql): N-1 consent to join, N-2 expiry and
// verified phone, N-4 plausible device time, N-5 resolve only blocked trips, with a listed collector.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable, uuid } from './helpers.mjs';
import { twoCompanies, freshPhone } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function as(c, uid, sql, args = []) {
  await asAdmin(c);
  await actAs(c, uid);
  return attempt(c, sql, args);
}
const q = async (c, sql, args = []) => { await asAdmin(c); return (await c.query(sql, args)).rows; };
const members = async (c, uid) => (await q(c, `select company_id, role, is_active from public.memberships where user_id=$1`, [uid]));
const invite = async (c, A, phone, role = 'driver') =>
  (await as(c, A.owner, `select public.invite_staff($1, $2, $3, 'موظف جديد') j`, [A.id, phone, role])).rows[0].j.invite_id;

// ------------------------------------------------------------------------------------------ N-2
t('N-2 an OTP request alone (phone_confirmed_at null) never joins; verifying the phone does (positive control)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const p = freshPhone();
    await invite(c, A, p.local);
    const u = uuid();
    await q(c, `insert into auth.users(id, phone, phone_confirmed_at) values ($1, $2, null)`, [u, p.auth]);
    assert.deepEqual(await members(c, u), [], 'joined the company before the phone was verified');
    // other unrelated updates while unverified do nothing either
    await q(c, `update auth.users set phone = phone where id = $1`, [u]);
    assert.deepEqual(await members(c, u), []);
    await q(c, `update auth.users set phone_confirmed_at = now() where id = $1`, [u]);
    assert.deepEqual(await members(c, u), [{ company_id: A.id, role: 'driver', is_active: true }]);
    assert.equal((await q(c, `select count(*)::int n from public.audit_log where action='staff.joined' and actor_user_id=$1`, [u]))[0].n, 1);
  });
});

t('N-2 invites expire after 7 days: no auto-join and no accept on day 8', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const p = freshPhone();
    const id = await invite(c, A, p.local);
    await q(c, `update public.staff_invites set created_at = now() - interval '8 days' where id=$1`, [id]);
    const u = uuid();
    await q(c, `insert into auth.users(id, phone, created_at) values ($1, $2, now())`, [u, p.auth]);
    assert.deepEqual(await members(c, u), [], 'an 8-day-old invite activated');
    assert.match((await as(c, u, `select public.accept_staff_invite($1)`, [id])).error || '', /not_found/);
    assert.equal((await as(c, u, `select jsonb_array_length(public.my_staff_invites()) n`)).rows[0].n, 0);
  });
});

t('N-2 an account that existed before the invite, or that switches to the invited phone, must accept (no silent join)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const p = freshPhone();
    const old = uuid();
    await q(c, `insert into auth.users(id, phone, phone_confirmed_at, created_at) values ($1, $2, null, now() - interval '1 day')`, [old, p.auth]);
    await invite(c, A, p.local);
    await q(c, `update auth.users set phone_confirmed_at = now() where id=$1`, [old]);
    assert.deepEqual(await members(c, old), [], 'existing account joined without accepting');
    // a verified account changes its number to an invited one
    const p2 = freshPhone();
    await invite(c, A, p2.local, 'attendant');
    await q(c, `update auth.users set created_at = now() - interval '30 days' where id = $1`, [A.parent]);   // a real, older account
    await q(c, `update auth.users set phone = $2 where id = $1`, [A.parent, p2.auth]);
    assert.equal((await members(c, A.parent)).length, 0, 'phone change made a parent into crew');
  });
});

// ------------------------------------------------------------------------------------------ N-1
t('N-1 an existing user sees the invite and only their own acceptance creates the membership', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const phone = (await q(c, `select phone from auth.users where id=$1`, [B.driver]))[0].phone;
    const id = await invite(c, A, phone);
    assert.equal((await q(c, `select count(*)::int n from public.memberships where user_id=$1 and company_id=$2`, [B.driver, A.id]))[0].n, 0);
    // listed for the invited phone only
    const mine = (await as(c, B.driver, `select public.my_staff_invites() j`)).rows[0].j;
    assert.deepEqual(mine.map((x) => [x.id, x.company_id, x.role]), [[id, A.id, 'driver']]);
    for (const other of [A.driver, A.parent, B.owner, A.staff]) {
      assert.equal((await as(c, other, `select jsonb_array_length(public.my_staff_invites()) n`)).rows[0].n, 0);
      assert.match((await as(c, other, `select public.accept_staff_invite($1)`, [id])).error || '', /not_found/, 'someone else accepted');
      assert.match((await as(c, other, `select public.decline_staff_invite($1)`, [id])).error || '', /not_found/, 'someone else declined');
    }
    assert.match((await as(c, B.driver, `select public.accept_staff_invite($1)`, [uuid()])).error || '', /not_found/);
    const ok = (await as(c, B.driver, `select public.accept_staff_invite($1) j`, [id])).rows[0].j;
    assert.equal(ok.company_id, A.id);
    assert.deepEqual((await members(c, B.driver)).filter((m) => m.company_id === A.id), [{ company_id: A.id, role: 'driver', is_active: true }]);
    assert.match((await as(c, B.driver, `select public.accept_staff_invite($1)`, [id])).error || '', /not_found/, 'accepted twice');
  });
});

t('N-1 decline and revoke close the invite; a declined invite cannot be accepted later', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const phone = (await q(c, `select phone from auth.users where id=$1`, [B.attendant]))[0].phone;
    const id = await invite(c, A, phone, 'attendant');
    assert.ok((await as(c, B.attendant, `select public.decline_staff_invite($1)`, [id])).ok);
    assert.match((await as(c, B.attendant, `select public.accept_staff_invite($1)`, [id])).error || '', /not_found/);
    const id2 = await invite(c, A, phone, 'attendant');
    await as(c, A.owner, `select public.revoke_staff_invite($1)`, [id2]);
    assert.match((await as(c, B.attendant, `select public.accept_staff_invite($1)`, [id2])).error || '', /not_found/);
    assert.equal((await q(c, `select count(*)::int n from public.memberships where user_id=$1 and company_id=$2`, [B.attendant, A.id]))[0].n, 0);
  });
});

// ------------------------------------------------------------------------------------------ N-4
t('N-4 start/end keep the device time only when plausible; implausible values are not stored or audited', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const fut = new Date(Date.now() + 24 * 3600e3).toISOString();
    const r = await as(c, A.driver, `select public.sync_trip_events($1::jsonb) j`,
      [JSON.stringify([{ client_event_id: uuid(), trip_id: A.tripPlanned, kind: 'start', client_ts: fut, payload: {} }])]);
    assert.ok(r.ok && r.rows[0].j[0].ok, JSON.stringify(r.rows?.[0]?.j || r.error));
    const e = await q(c, `select client_ts from public.trip_events where trip_id=$1 and kind='start'`, [A.tripPlanned]);
    assert.equal(e[0].client_ts, null, 'a device time one day ahead was stored');
    const audit = await q(c, `select data from public.audit_log where entity_id=$1 and action like 'trip.start%'`, [A.tripPlanned]);
    assert.ok(audit.every((a) => !JSON.stringify(a.data).includes(fut.slice(0, 13))), 'implausible device time in the audit log');
    // a plausible one (2 min ago) is kept
    const near = new Date(Date.now() - 120e3).toISOString();
    await as(c, A.attendant, `select public.record_board($1, $2)`, [A.tripPlanned, A.student]);
    const end = await as(c, A.driver, `select public.sync_trip_events($1::jsonb) j`,
      [JSON.stringify([{ client_event_id: uuid(), trip_id: A.tripPlanned, kind: 'end', client_ts: near, payload: {} }])]);
    assert.ok(end.ok, end.error);
  });
});

// ------------------------------------------------------------------------------------------ N-5
async function boardHome(c, A) {
  await as(c, A.driver, `select public.start_trip($1)`, [A.tripPlanned]);
  await as(c, A.attendant, `select public.record_board($1, $2)`, [A.tripPlanned, A.student]);
}

t('N-5 resolve_blocked_trip refuses a running (not blocked) trip', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await boardHome(c, A);
    const r = await as(c, A.owner, `select public.resolve_blocked_trip($1, $2, 'returned_to_office')`, [A.tripPlanned, A.student]);
    assert.match(r.error || '', /trip_not_blocked/);
    assert.equal((await q(c, `select status from public.trip_students where trip_id=$1 and student_id=$2`, [A.tripPlanned, A.student]))[0].status, 'boarded');
  });
});

t('N-5 "handed at the office" only to a linked guardian or listed receiver of THAT child', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    await boardHome(c, A);
    await as(c, A.attendant, `select public.report_handover_problem($1, $2, 'no_receiver')`, [A.tripPlanned, A.student]);
    await as(c, A.driver, `select public.end_trip($1)`, [A.tripPlanned]);
    const rec2 = (await q(c, `select id from public.authorized_receivers where student_id=$1`, [A.student2]))[0].id;
    const recB = (await q(c, `select id from public.authorized_receivers where student_id=$1`, [B.student]))[0].id;
    const sql = `select public.resolve_blocked_trip($1, $2, 'handed_to_guardian_at_office', 'ملاحظة', $3, $4)`;
    for (const [g, r, label] of [[A.guardian2, null, 'guardian of another child'], [B.guardian, null, 'guardian in another company'],
      [null, rec2, 'receiver of another child'], [null, recB, 'receiver in another company'], [uuid(), null, 'random guardian id']]) {
      const x = await as(c, A.owner, sql, [A.tripPlanned, A.student, g, r]);
      assert.match(x.error || '', /receiver_not_authorized/, label);
    }
    const ok = await as(c, A.owner, sql, [A.tripPlanned, A.student, A.guardian, null]);
    assert.ok(ok.ok, ok.error);
    const row = (await q(c, `select handed_to_guardian_id, handed_to_name, drop_method from public.trip_students where trip_id=$1 and student_id=$2`, [A.tripPlanned, A.student]))[0];
    assert.deepEqual([row.handed_to_guardian_id, row.drop_method], [A.guardian, 'owner']);
  });
});
