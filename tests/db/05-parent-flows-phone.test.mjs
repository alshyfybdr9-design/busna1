// Parent flows (add child with consent, receivers, absence) and Saudi phone / digit normalization
// on the server and in the client helper (web/js/util.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';
import { normalizeDigits, normalizeSaudiPhone, formatPhoneLocal, riyadhToday } from '../../web/js/util.js';

const PHONE_CASES = [
  ['0501234567', '+966501234567'],
  ['501234567', '+966501234567'],
  ['+966501234567', '+966501234567'],
  ['00966501234567', '+966501234567'],
  ['966501234567', '+966501234567'],
  ['٠٥٠١٢٣٤٥٦٧', '+966501234567'],            // Arabic-Indic
  ['۰۵۰۱۲۳۴۵۶۷', '+966501234567'],            // Persian
  ['+٩٦٦ ٥٠ ١٢٣ ٤٥٦٧', '+966501234567'],
  ['05-0123-4567', '+966501234567'],
  ['\u200f0501234567\u200f', '+966501234567'],
  ['0401234567', null],                        // not a mobile
  ['05012345', null],
  ['abc', null],
  ['', null],
];

test('server phone normalizer accepts every digit script and format', () => withDb(async (db) => {
  for (const [input, expected] of PHONE_CASES) {
    const [r] = await db.admin('select app.normalize_sa_phone($1) as p', [input]);
    assert.equal(r.p, expected, JSON.stringify(input));
  }
  const [d] = await db.admin(`select app.normalize_digits('٠١٢٣٤٥٦٧٨٩ ۰۱۲۳۴۵۶۷۸۹') as d`);
  assert.equal(d.d, '0123456789 0123456789');
}));

test('client phone normalizer gives the same answers', () => {
  for (const [input, expected] of PHONE_CASES) {
    assert.equal(normalizeSaudiPhone(input), expected, JSON.stringify(input));
  }
  assert.equal(normalizeDigits('٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹'), '01234567890123456789');
  assert.equal(formatPhoneLocal(normalizeSaudiPhone('٠٥٠١٢٣٤٥٦٧')), '050 123 4567');
  // 21:30 UTC is already the next day in Riyadh (UTC+3)
  assert.equal(riyadhToday(new Date('2026-12-29T21:30:00Z')), '2026-12-30');
});

test('authorized receiver phone typed in Arabic digits is stored normalized', () => withDb(async (db) => {
  const id = await db.rpc(IDS.parentA1, 'add_authorized_receiver',
    { p_student: IDS.sara, p_full_name: 'منيرة (تجريبي)', p_relation: 'جدة', p_phone: '٠٥٥ ١٢٣ ٤٥٦٧' });
  const [r] = await db.admin('select phone, company_id from public.authorized_receivers where id = $1', [id]);
  assert.equal(r.phone, '+966551234567');
  assert.equal(r.company_id, IDS.companyA);
  await assert.rejects(db.rpc(IDS.parentA1, 'add_authorized_receiver',
    { p_student: IDS.sara, p_full_name: 'اسم', p_relation: 'عم', p_phone: '٠٤٠١٢٣' }), pgError('invalid_phone'));
  // not your child
  await assert.rejects(db.rpc(IDS.parentA2, 'add_authorized_receiver',
    { p_student: IDS.sara, p_full_name: 'اسم', p_relation: 'عم' }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.parentB1, 'add_authorized_receiver',
    { p_student: IDS.sara, p_full_name: 'اسم', p_relation: 'عم' }), pgError('not_found'));
}));

test('linking with an invite code: name + policy first, code bound to phone, one generic error', () => withDb(async (db) => {
  const newParent = 'a4000000-0000-4000-8000-000000000003'; // phone 0500000107, seed invite 12345678 for عمر
  const claim = (uid, code) => db.rpc(uid, 'claim_invite', { p_code: code, p_relation: 'mother' });

  await assert.rejects(claim(newParent, '12345678'), pgError('profile_required'));
  await db.rpc(newParent, 'set_my_profile', { p_full_name: '  أم عمر  ' });
  await assert.rejects(claim(newParent, '12345678'), pgError('consent_required'));
  await assert.rejects(db.rpc(newParent, 'accept_policy', { p_purposes: ['notifications'], p_policy_version: 'v1' }), pgError('consent_required'));
  await db.rpc(newParent, 'accept_policy', { p_purposes: ['transport', 'location_sharing', 'notifications'], p_policy_version: 'v1' });
  const s1 = await db.rpc(newParent, 'my_session');
  assert.deepEqual([s1.full_name, s1.policy_version, s1.home], ['أم عمر', 'v1', 'onboarding']);

  assert.deepEqual(await db.rpc(newParent, 'preview_invite', { p_code: '87654321' }), { ok: false, error: 'code_invalid' });
  // right code, wrong phone: same answer
  assert.deepEqual(await db.rpc(IDS.parentA2, 'preview_invite', { p_code: '12345678' }), { ok: false, error: 'code_invalid' });
  const p = await db.rpc(newParent, 'preview_invite', { p_code: '١٢٣٤ ٥٦٧٨' });
  assert.deepEqual([p.ok, p.student_name, p.already_linked], [true, 'عمر', false]);
  assert.ok(p.company_name && p.school_name);

  const r = await claim(newParent, '۱۲۳۴۵۶۷۸');
  assert.deepEqual(r, { ok: true, student_id: IDS.omar });
  assert.deepEqual(await claim(newParent, '12345678'), { ok: false, error: 'code_invalid' }); // single use
  const kids = await db.rpc(newParent, 'my_children');
  assert.deepEqual(kids.map((k) => k.id), [IDS.omar]);
  assert.equal(kids[0].guardians.length, 2);
  assert.equal((await db.rpc(newParent, 'my_session')).home, 'parent');
  const consents = await db.as(newParent, 'select purpose from public.consents where student_id = $1 order by purpose', [IDS.omar]);
  assert.ok(consents.length >= 3);
  // still nothing about other children
  assert.deepEqual((await db.as(newParent, 'select id from public.students')).map((x) => x.id), [IDS.omar]);
}));

test('invites: only the company creates them; codes hashed; rate limited guesses', () => withDb(async (db) => {
  await assert.rejects(db.rpc(IDS.ownerB, 'create_invite', { p_student: IDS.lina, p_phone: '0500000177' }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.parentA2, 'create_invite', { p_student: IDS.lina, p_phone: '0500000177' }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.ownerA, 'create_invite', { p_student: IDS.lina, p_phone: '0401' }), pgError('invalid_phone'));
  const inv = await db.rpc(IDS.ownerA, 'create_invite', { p_student: IDS.lina, p_phone: '٠٥٠٠٠٠٠١٧٧' });
  assert.match(inv.code, /^[0-9]{8}$/);
  assert.equal(inv.phone, '+966500000177');
  const stored = await db.admin('select code_hash from public.student_invites where id = $1', [inv.invite_id]);
  assert.notEqual(stored[0].code_hash, inv.code);
  await assert.rejects(db.as(IDS.ownerA, 'select code_hash from public.student_invites'), { code: '42501' });
  assert.equal((await db.as(IDS.ownerB, 'select count(*)::int n from public.student_invites'))[0].n, 0);

  // a revoked code stops working
  const guesser = 'a4000000-0000-4000-8000-000000000003';
  await db.rpc(IDS.ownerA, 'revoke_invite', { p_invite: inv.invite_id });
  for (let i = 0; i < 10; i++) {
    assert.equal((await db.rpc(guesser, 'preview_invite', { p_code: String(10000000 + i) })).ok, false);
  }
  await assert.rejects(db.rpc(guesser, 'preview_invite', { p_code: '12345678' }), pgError('rate_limited'));
}));

test('medical note: parent consents, company writes, parent withdrawal deletes it', () => withDb(async (db) => {
  await assert.rejects(db.rpc(IDS.ownerA, 'set_student_medical_note', { p_student: IDS.omar, p_notes: 'x' }), pgError('consent_required'));
  await assert.rejects(db.rpc(IDS.parentA1, 'set_student_medical_note', { p_student: IDS.omar, p_notes: 'x' }), pgError('not_found'));
  await db.rpc(IDS.parentA1, 'set_medical_consent', { p_student: IDS.omar, p_granted: true });
  await db.rpc(IDS.ownerA, 'set_student_medical_note', { p_student: IDS.omar, p_notes: 'نظارة طبية (تجريبي)' });
  assert.equal((await db.rpc(IDS.ownerA, 'student_medical', { p_student: IDS.omar })).notes, 'نظارة طبية (تجريبي)');
  assert.deepEqual(await db.rpc(IDS.parentA1, 'student_medical', { p_student: IDS.omar }), { allowed: false });
  await db.rpc(IDS.parentA1, 'set_medical_consent', { p_student: IDS.sara, p_granted: false });
  const [s] = await db.admin('select medical_notes_enc is null as gone from public.students where id = $1', [IDS.sara]);
  assert.equal(s.gone, true);
  await assert.rejects(db.rpc(IDS.parentA2, 'set_medical_consent', { p_student: IDS.sara, p_granted: true }), pgError('not_found'));
}));

test('report_absence marks today\'s planned trips; only for own child; date limits', () => withDb(async (db) => {
  const [{ d: today }] = await db.admin(`select app.today_riyadh()::text d`);
  await db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.omar, p_day: today, p_direction: 'to_home', p_reason: 'موعد' });
  const rows = await db.admin(`select t.direction, ts.status from public.trip_students ts join public.trips t on t.id = ts.trip_id
                                where ts.student_id = $1 and t.service_date = app.today_riyadh() order by t.direction`, [IDS.omar]);
  assert.deepEqual(rows, [{ direction: 'to_home', status: 'absent' }, { direction: 'to_school', status: 'expected' }]);
  await assert.rejects(db.rpc(IDS.parentA2, 'report_absence', { p_student: IDS.omar, p_day: today }), pgError('not_found'));
  await assert.rejects(db.rpc(IDS.parentA1, 'report_absence', { p_student: IDS.omar, p_day: '2000-01-01' }), pgError('invalid_date'));
  const hist = await db.rpc(IDS.parentA1, 'child_history', { p_student: IDS.omar });
  assert.ok(hist.length >= 2);
  await assert.rejects(db.rpc(IDS.parentB1, 'child_history', { p_student: IDS.omar }), pgError('not_found'));
}));

test('my_session routes each role to the right home', () => withDb(async (db) => {
  const homes = {};
  for (const [k, uid] of Object.entries({ owner: IDS.ownerA, driver: IDS.driverA, attendant: IDS.attendantA, parent: IDS.parentA1, admin: IDS.platformAdmin })) {
    homes[k] = (await db.rpc(uid, 'my_session')).home;
  }
  assert.deepEqual(homes, { owner: 'company', driver: 'crew', attendant: 'crew', parent: 'parent', admin: 'platform' });
  await assert.rejects(db.as(IDS.parentA1, `select public.my_session()`).then(() => db.rpc(null, 'my_session')), { code: '42501' });
}));
