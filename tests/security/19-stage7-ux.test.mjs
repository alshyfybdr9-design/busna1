// Stage 7 UX §16 (migration 20261231000800_stage7_ux.sql): a parent asks a company to take a child,
// trip-record corrections, privacy requests (P-05), platform support contact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable } from './helpers.mjs';
import { twoCompanies, newUser } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function as(c, uid, sql, args = []) {
  await asAdmin(c);
  await actAs(c, uid);
  const r = await attempt(c, sql, args);
  await asAdmin(c);
  return r;
}
async function probe(c, uid, sql, args = []) {
  await asAdmin(c);
  await c.query('savepoint probe');
  try { return await as(c, uid, sql, args); } finally { await asAdmin(c); await c.query('rollback to savepoint probe'); await c.query('release savepoint probe'); }
}
/** A signed-in stranger with a profile and the transport consent (what the sign-up flow gives). */
async function stranger(c, name = 'غريب') {
  await asAdmin(c);
  const u = await newUser(c);
  await c.query(`insert into public.profiles(user_id, full_name) values ($1,$2)`, [u, name]);
  await c.query(`insert into public.user_consents(user_id, purpose, policy_version) values ($1,'transport','v1')`, [u]);
  return u;
}

// The child-request tests (P7-1..P7-3, request_child/request_companies/cancel/reject/owner list) were retired in
// stage 8: the owner removed the feature and migration 20261231000900 drops its functions and table.

t('correct_trip_record: today\'s crew of that trip, or the owner; nobody else; audited', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`update public.trip_students set status = 'boarded', boarded_at = now() where trip_id = $1 and student_id = $2`, [A.trip, A.student]);
    const sql = `select public.correct_trip_record($1, $2, 'not_boarded', 'wrong_child')`;
    for (const x of [A.staff, A.parent, B.driver, B.owner]) assert.match((await probe(c, x, sql, [A.trip, A.student])).error || 'ok', /not_found/, x);
    assert.match((await probe(c, A.driver, `select public.correct_trip_record($1, $2, 'dropped', 'x')`, [A.trip, A.student])).error || '', /invalid_input/);
    assert.ok((await as(c, A.driver, sql, [A.trip, A.student])).ok);
    assert.equal((await c.query(`select count(*)::int n from public.audit_log where action = 'trip.correction' and entity_id = $1`, [A.trip])).rows[0].n, 1);
  });
});

t('P-05 privacy requests: own only; the table is not readable; deletion anonymizes the parent and keeps the child\'s safety records', async () => {
  await tx(async (c) => {
    const { A, admin } = await twoCompanies(c);
    assert.match((await probe(c, A.parent, `select public.request_account_deletion()`)).error || '', /unpaid_invoices/);
    assert.match((await probe(c, A.driver, `select public.request_account_deletion()`)).error || '', /not_allowed/);
    await c.query(`update public.fee_invoices set status = 'paid', paid_at = now() where company_id = $1`, [A.id]);
    const r = (await as(c, A.parent, `select public.request_account_deletion() j`)).rows[0].j;
    assert.ok(r.id);
    assert.ok(!JSON.stringify((await as(c, A.parent2, `select public.my_data_requests() j`)).rows).includes(r.id));
    for (const x of [A.parent, A.owner]) assert.equal((await probe(c, x, `select count(*) from public.data_requests`)).ok, false);
    for (const x of [A.parent, A.owner, A.staff]) {
      assert.match((await probe(c, x, `select public.platform_complete_data_request($1, 'تم')`, [r.id])).error || '', /not_found/);
    }
    assert.ok((await as(c, admin, `select public.platform_complete_data_request($1, 'تم الحذف')`, [r.id])).ok);
    const g = (await c.query(`select full_name, phone from public.guardians where id = $1`, [A.guardian])).rows[0];
    assert.equal(g.phone, null);
    assert.ok(!/ولي أمر$/.test(g.full_name) || /محذوف/.test(g.full_name));
    assert.equal((await c.query(`select count(*)::int n from public.trip_students where student_id = $1`, [A.student])).rows[0].n > 0, true);
    assert.equal((await c.query(`select count(*)::int n from public.student_guardians where guardian_id = $1`, [A.guardian])).rows[0].n, 0);
  });
});

t('platform contact: readable by any signed-in user; only the platform admin (with MFA) changes it', async () => {
  await tx(async (c) => {
    const { A, admin } = await twoCompanies(c);
    assert.ok((await probe(c, A.parent, `select public.platform_contact()`)).ok);
    for (const x of [A.owner, A.parent]) {
      assert.match((await probe(c, x, `select public.platform_set_contact('0551234567', 'help@example.invalid', null)`)).error || '', /not_found/);
    }
    assert.ok((await probe(c, admin, `select public.platform_set_contact('0551234567', 'help@example.invalid', 'https://wa.me/966551234567')`)).ok);
    for (const bad of [['javascript:alert(1)', null, null], [null, 'not an email<script>', null], [null, null, 'https://evil.example']]) {
      assert.equal((await probe(c, admin, `select public.platform_set_contact($1, $2, $3)`, bad)).ok, false, JSON.stringify(bad));
    }
  });
});
