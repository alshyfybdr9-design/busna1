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
const ask = (c, u, company, child = 'طفل جديد') =>
  as(c, u, `select public.request_child($1, $2, 'مدرسة النور', 'حي الياسمين', null, 'father') j`, [company, child]);

t('request_child: profile + consent required; creates a PENDING child only; requester sees nothing else of the company', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const bare = await newUser(c);
    assert.match((await ask(c, bare, A.id)).error || '', /profile_required|consent_required/);
    const u = await stranger(c);
    const r = await ask(c, u, A.id);
    assert.ok(r.ok, r.error);
    const sid = r.rows[0].j.student_id;
    assert.equal((await c.query(`select status from public.students where id = $1`, [sid])).rows[0].status, 'pending');
    const kids = JSON.stringify((await as(c, u, `select public.my_children() j`)).rows);
    assert.ok(!kids.includes(A.student) && !kids.includes('طفل أ'), 'requester sees the company\'s real children');
    for (const sql of [`select public.track_child($1)`, `select public.child_history($1, 7)`]) {
      assert.equal((await probe(c, u, sql, [A.student])).ok, false, sql);
    }
    for (const tb of ['students', 'trips', 'bus_positions', 'trip_students', 'route_stops', 'schools', 'child_requests', 'data_requests']) {
      const x = await probe(c, u, `select count(*)::int n from public.${tb} where ${tb === 'students' ? `id <> '${sid}' and ` : ''}true`);
      assert.ok(!x.ok || x.rows[0].n === 0, `requester reads ${tb}`);
    }
  });
});

t('P7-1 a pending request does not open the company\'s parent channels (announcements to all parents)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await c.query(`insert into public.announcements(company_id, title, body) values ($1,'تغيير موعد','الباص رقم ٣ يمر الساعة ٦:٤٥ من شارع الأمير')`, [A.id]);
    const u = await stranger(c);
    await ask(c, u, A.id);
    const n = (await as(c, u, `select count(*)::int n from public.announcements where company_id = $1`, [A.id])).rows[0].n;
    assert.equal(n, 0, 'anyone who files a request reads the company\'s announcements to parents (times, places)');
  });
});

t('P7-1 after a rejected or canceled request the requester can no longer message the company', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const u = await stranger(c);
    const sid = (await ask(c, u, A.id)).rows[0].j.student_id;
    assert.ok((await as(c, A.staff, `select public.reject_student_request($1, 'لا يوجد مقعد')`, [sid])).ok);
    const m = await probe(c, u, `select public.send_message($1, 'رسالة بعد الرفض')`, [A.id]);
    assert.equal(m.ok, false, 'a rejected requester keeps a permanent message channel into the company');
  });
});

t('request_child limits: 5 a day per parent; cross-company: one company cannot be flooded (P7-3)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const u = await stranger(c);
    const res = [];
    for (let i = 0; i < 6; i++) res.push((await ask(c, u, A.id, `طفل ${i}`)).ok);
    assert.deepEqual(res, [true, true, true, true, true, false]);
    // many accounts against one company: a per-company ceiling per hour (decision: 100)
    let last;
    for (let i = 0; i < 101; i++) {
      const v = await stranger(c, `ولي ${i}`);
      last = await ask(c, v, A.id, `طفل رقم ${i}`);
    }
    assert.match(last.error || 'accepted', /rate_limited/, 'no per-company limit on child requests');
  });
});

t('P7-2 request_companies: name + city of active companies only, 2+ characters, at most 20, rate limited', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const u = await stranger(c);
    assert.deepEqual((await as(c, u, `select public.request_companies('ش') j`)).rows[0].j, []);
    const r = (await as(c, u, `select public.request_companies('شركة') j`)).rows[0].j;
    assert.ok(r.length >= 1 && r.length <= 20);
    assert.deepEqual([...new Set(r.flatMap(Object.keys))].sort(), ['city', 'id', 'name']);
    await c.query(`update public.companies set status = 'suspended' where id = $1`, [A.id]);
    assert.ok(!JSON.stringify((await as(c, u, `select public.request_companies('شركة') j`)).rows).includes(A.id));
    let last;
    for (let i = 0; i < 121; i++) last = await as(c, u, `select public.request_companies($1) j`, [`ش${i}`]);
    assert.match(last.error || 'unlimited', /rate_limited/, 'the company directory can be scraped without limit');
  });
});

t('cancel_child_request / reject_student_request / owner_student_requests: own request, own company only', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const u = await stranger(c);
    const sid = (await ask(c, u, A.id)).rows[0].j.student_id;
    for (const x of [A.parent, B.owner]) assert.match((await probe(c, x, `select public.cancel_child_request($1)`, [sid])).error || '', /not_found/);
    for (const x of [B.owner, B.staff, A.driver, A.parent, u]) {
      assert.match((await probe(c, x, `select public.reject_student_request($1, 'سبب')`, [sid])).error || '', /not_found/, x);
      assert.match((await probe(c, x, `select public.owner_student_requests($1)`, [A.id])).error || '', /not_found/);
    }
    // a real (active) child is never deleted through these
    for (const [x, sql] of [[A.parent, `select public.cancel_child_request($1)`], [A.owner, `select public.reject_student_request($1, 'سبب')`]]) {
      await probe(c, x, sql, [A.student]);
      assert.equal((await c.query(`select count(*)::int n from public.students where id = $1`, [A.student])).rows[0].n, 1);
    }
    const list = JSON.stringify((await as(c, A.staff, `select public.owner_student_requests($1) j`, [A.id])).rows);
    assert.ok(list.includes(sid));
    assert.ok((await as(c, u, `select public.cancel_child_request($1)`, [sid])).ok);
  });
});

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
