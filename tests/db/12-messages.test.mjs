// Stage 5: messages parent ↔ company (R-56, R-57, R-95) and the write-only medical note (F-2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';

const NF = pgError('not_found');
const STAFF = '0d000000-0000-4000-8000-0000000000ab';
async function addStaff(db) {
  await db.admin(`insert into auth.users(id, phone) values ($1, '966500000778') on conflict do nothing`, [STAFF]);
  await db.admin(`insert into public.memberships(company_id, user_id, role, full_name) values ($1, $2, 'staff', 'موظفة الرسائل')`,
    [IDS.companyA, STAFF]);
}
const notes = (db, uid) => db.admin(`select kind, data from public.notifications where user_id = $1 and kind = 'message' order by created_at`, [uid]);

test('parent sees one conversation per company, with unread count; only their own', () => withDb(async (db) => {
  const a1 = await db.rpc(IDS.parentA1, 'my_conversations');
  assert.equal(a1.length, 1);
  assert.equal(a1[0].company_id, IDS.companyA);
  assert.equal(a1[0].conversation_id, IDS.convA1);
  assert.equal(a1[0].unread, 1);
  assert.equal(a1[0].closed, false);
  assert.equal(a1[0].last_message.side, 'company');
  // لينا's parent: the company is listed (to start a conversation), no conversation yet
  const a2 = await db.rpc(IDS.parentA2, 'my_conversations');
  assert.deepEqual(a2.map((x) => [x.company_id, x.conversation_id, x.unread]), [[IDS.companyA, null, 0]]);
  const t = await db.rpc(IDS.parentA1, 'my_conversation', { p_company: IDS.companyA });
  assert.equal(t.messages.length, 2);
  assert.deepEqual(t.messages.map((m) => [m.side, m.mine]), [['parent', true], ['company', false]]);
  assert.equal(t.messages[0].student_name, 'عمر');
  assert.equal(t.messages[1].sender_name, null, 'parents do not see which staff member wrote');
  assert.deepEqual(t.children.map((c) => c.name).sort(), ['سارة', 'عمر'].sort());
  // another family, another company, crew, owner of B: refused
  for (const who of [IDS.parentB1, IDS.driverA, IDS.attendantA, IDS.ownerB]) {
    await assert.rejects(db.rpc(who, 'my_conversation', { p_company: IDS.companyA }), NF, who);
  }
  // tables: only own rows (RLS)
  assert.equal((await db.as(IDS.parentA2, `select count(*)::int n from public.messages`))[0].n, 0);
  assert.equal((await db.as(IDS.parentA1, `select count(*)::int n from public.messages`))[0].n, 2);
}));

test('crew never reads messages; owner/staff of the company see all; other company sees nothing', () => withDb(async (db) => {
  await addStaff(db);
  for (const who of [IDS.driverA, IDS.attendantA, IDS.driverB]) {
    assert.equal((await db.as(who, `select count(*)::int n from public.messages`))[0].n, 0, who);
    assert.equal((await db.as(who, `select count(*)::int n from public.conversations`))[0].n, 0, who);
    await assert.rejects(db.rpc(who, 'owner_conversations', { p_company: IDS.companyA }), NF);
    await assert.rejects(db.rpc(who, 'owner_conversation', { p_conversation: IDS.convA1 }), NF);
    await assert.rejects(db.rpc(who, 'send_company_message', { p_conversation: IDS.convA1, p_body: 'x' }), NF);
    await assert.rejects(db.rpc(who, 'mark_conversation_read', { p_conversation: IDS.convA1 }), NF);
  }
  for (const who of [IDS.ownerB, IDS.parentB1, IDS.parentA2, IDS.platformAdmin]) {
    await assert.rejects(db.rpc(who, 'owner_conversation', { p_conversation: IDS.convA1 }), NF, who);
    await assert.rejects(db.rpc(who, 'mark_conversation_read', { p_conversation: IDS.convA1 }), NF, who);
  }
  await assert.rejects(db.rpc(IDS.ownerB, 'owner_conversations', { p_company: IDS.companyA }), NF);
  for (const who of [IDS.ownerA, STAFF]) {
    const l = await db.rpc(who, 'owner_conversations', { p_company: IDS.companyA });
    assert.deepEqual(l.conversations.map((c) => [c.id, c.guardian_name, c.unread]), [[IDS.convA1, 'أبو سارة', 0]]);
    const th = await db.rpc(who, 'owner_conversation', { p_conversation: IDS.convA1 });
    assert.equal(th.messages.length, 2);
    assert.equal(th.messages[1].sender_name, 'فهد التجريبي');
    assert.equal(th.messages[1].mine, true);
  }
  assert.equal((await db.rpc(IDS.ownerB, 'owner_conversations', { p_company: IDS.companyB })).conversations.length, 0);
}));

test('send_message: plain text, 2000 limit, tags stripped, notifications, read markers', () => withDb(async (db) => {
  await addStaff(db);
  const m = await db.rpc(IDS.parentA1, 'send_message',
    { p_company: IDS.companyA, p_body: '  <b>مرحبا</b> <script>alert(1)</script>زوروا https://example.com\u202E  ', p_student: IDS.sara });
  assert.equal(m.body, 'مرحبا alert(1)زوروا https://example.com');
  assert.equal(m.mine, true);
  assert.equal(m.student_name, 'سارة');
  await assert.rejects(db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'x'.repeat(2001) }), pgError('message_too_long'));
  await assert.rejects(db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: '  <i></i> ' }), pgError('invalid_input'));
  assert.equal((await db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'y'.repeat(2000) })).body.length, 2000);
  // child of another family / company: refused
  await assert.rejects(db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'x', p_student: IDS.lina }), NF);
  await assert.rejects(db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyB, p_body: 'x' }), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'send_message', { p_company: IDS.companyA, p_body: 'x' }), NF);
  await assert.rejects(db.rpc(IDS.driverA, 'send_message', { p_company: IDS.companyA, p_body: 'x' }), NF);
  // owner and staff were told once (first unread message), not per message
  assert.equal((await notes(db, IDS.ownerA)).length, 1);
  assert.equal((await notes(db, STAFF)).length, 1);
  assert.equal((await notes(db, IDS.driverA)).length, 0);
  assert.equal((await db.rpc(IDS.ownerA, 'owner_conversations', { p_company: IDS.companyA })).unread_total, 2);
  assert.equal((await db.rpc(IDS.ownerA, 'owner_conversations', { p_company: IDS.companyA, p_filter: 'unread' })).conversations.length, 1);
  // staff answers: parent messages count as read, parent is notified (no message text in the notification)
  const r = await db.rpc(STAFF, 'send_company_message', { p_conversation: IDS.convA1, p_body: 'وصلت رسالتك' });
  assert.equal(r.side, 'company');
  assert.equal((await db.rpc(IDS.ownerA, 'owner_conversations', { p_company: IDS.companyA, p_filter: 'unread' })).conversations.length, 0);
  const pn = await notes(db, IDS.parentA1);
  assert.equal(pn.length, 1);
  assert.deepEqual(pn[0].data, { side: 'company', conversation_id: IDS.convA1 });
  // parent opens the thread: 2 company messages marked read, the message notification too
  assert.equal(await db.rpc(IDS.parentA1, 'mark_conversation_read', { p_conversation: IDS.convA1 }), 2);
  assert.equal((await db.rpc(IDS.parentA1, 'my_conversations'))[0].unread, 0);
  assert.equal((await db.admin(`select count(*)::int n from public.notifications where user_id = $1 and kind = 'message' and read_at is null`, [IDS.parentA1]))[0].n, 0);
  // a new parent message after the answer notifies the company again
  await db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'شكرًا' });
  assert.equal((await notes(db, IDS.ownerA)).length, 2);
}));

test('first message from a parent creates the conversation; one per guardian per company', () => withDb(async (db) => {
  await db.rpc(IDS.parentA2, 'send_message', { p_company: IDS.companyA, p_body: 'سؤال' });
  await db.rpc(IDS.parentA2, 'send_message', { p_company: IDS.companyA, p_body: 'سؤال ثاني' });
  const l = await db.rpc(IDS.parentA2, 'my_conversations');
  assert.equal(l.length, 1);
  assert.ok(l[0].conversation_id);
  assert.equal((await db.admin(`select count(*)::int n from public.conversations where company_id = $1`, [IDS.companyA]))[0].n, 2);
  assert.equal((await db.rpc(IDS.ownerA, 'owner_conversations', { p_company: IDS.companyA })).conversations.length, 2);
  // the other family cannot see it
  assert.equal((await db.as(IDS.parentA1, `select count(*)::int n from public.conversations`))[0].n, 1);
}));

test('R-56 rate limit: 20 parent messages per 10 minutes; refused sends do not count', () => withDb(async (db) => {
  await assert.rejects(db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: '' }), pgError('invalid_input'));
  for (let i = 0; i < 20; i++) await db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: `رسالة ${i}` });
  await assert.rejects(db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'زيادة' }), pgError('rate_limited'));
  // another parent is not affected
  await db.rpc(IDS.parentA2, 'send_message', { p_company: IDS.companyA, p_body: 'عادي' });
}));

test('owner closes/reopens: parent cannot write while closed, company can; staff cannot close; audited', () => withDb(async (db) => {
  await addStaff(db);
  for (const who of [STAFF, IDS.parentA1, IDS.driverA, IDS.ownerB]) {
    await assert.rejects(db.rpc(who, 'set_conversation_closed', { p_conversation: IDS.convA1, p_closed: true }), NF, who);
  }
  assert.deepEqual(await db.rpc(IDS.ownerA, 'set_conversation_closed', { p_conversation: IDS.convA1, p_closed: true }),
    { id: IDS.convA1, closed: true });
  assert.equal((await db.rpc(IDS.parentA1, 'my_conversations'))[0].closed, true);
  await assert.rejects(db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'مرحبا' }), pgError('conversation_closed'));
  await db.rpc(STAFF, 'send_company_message', { p_conversation: IDS.convA1, p_body: 'تم إقفال المحادثة' });
  assert.equal((await db.rpc(IDS.ownerA, 'owner_conversations', { p_company: IDS.companyA, p_filter: 'closed' })).conversations.length, 1);
  await db.rpc(IDS.ownerA, 'set_conversation_closed', { p_conversation: IDS.convA1, p_closed: false });
  await db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'مرحبا' });
  const a = await db.admin(`select action from public.audit_log where entity_id = $1 order by id`, [IDS.convA1]);
  assert.deepEqual(a.map((x) => x.action), ['conversation.close', 'conversation.reopen']);
}));

test('clients cannot write messages or conversations directly', () => withDb(async (db) => {
  await assert.rejects(db.as(IDS.parentA1, `insert into public.messages(company_id, conversation_id, sender_user_id, sender_side, body)
    values ($1, $2, $3, 'company', 'fake')`, [IDS.companyA, IDS.convA1, IDS.parentA1]), pgError('42501'));
  await assert.rejects(db.as(IDS.ownerA, `update public.conversations set closed_at = now()`), pgError('42501'));
  await assert.rejects(db.as(IDS.parentA1, `select * from public.push_subscriptions`), pgError('42501'));
}));

test('F-2 submit_medical_note: guardian only, needs consent, encrypted, never returned, audited without text', () => withDb(async (db) => {
  // عمر: no medical consent yet
  await assert.rejects(db.rpc(IDS.parentA1, 'submit_medical_note', { p_student: IDS.omar, p_text: 'ربو' }), pgError('consent_required'));
  assert.equal((await db.admin(`select medical_notes_enc is null as e from public.students where id = $1`, [IDS.omar]))[0].e, true);
  // other family, other company, owner, crew: refused
  for (const who of [IDS.parentA2, IDS.parentB1, IDS.ownerA, IDS.driverA, IDS.attendantA]) {
    await assert.rejects(db.rpc(who, 'submit_medical_note', { p_student: IDS.sara, p_text: 'x' }), NF, who);
  }
  const r = await db.rpc(IDS.parentA1, 'submit_medical_note', { p_student: IDS.sara, p_text: '  حساسية من البيض  ' });
  assert.deepEqual(r, { ok: true, has_note: true });
  assert.ok(!JSON.stringify(r).includes('البيض'));
  const enc = await db.admin(`select app.decrypt_medical(medical_notes_enc) n, encode(medical_notes_enc, 'escape') raw from public.students where id = $1`, [IDS.sara]);
  assert.equal(enc[0].n, 'حساسية من البيض');
  assert.ok(!enc[0].raw.includes('البيض'), 'stored encrypted');
  // the parent cannot read it back anywhere they can reach
  await assert.rejects(db.as(IDS.parentA1, `select medical_notes_enc from public.students`), pgError('42501'));
  const kids = JSON.stringify(await db.rpc(IDS.parentA1, 'my_children'));
  assert.ok(!kids.includes('البيض'));
  const sm = await db.rpc(IDS.parentA1, 'student_medical', { p_student: IDS.sara });
  assert.equal(sm.allowed, false);
  assert.ok(!JSON.stringify(sm).includes('البيض'));
  const au = await db.admin(`select action, data from public.audit_log where entity_id = $1 and action like 'medical.%' order by id`, [IDS.sara]);
  assert.deepEqual(au.map((x) => x.action), ['medical.set_by_guardian']);
  assert.ok(!JSON.stringify(au).includes('البيض'));
  // too long is refused, empty clears
  await assert.rejects(db.rpc(IDS.parentA1, 'submit_medical_note', { p_student: IDS.sara, p_text: 'x'.repeat(1001) }), pgError('invalid_input'));
  assert.deepEqual(await db.rpc(IDS.parentA1, 'submit_medical_note', { p_student: IDS.sara, p_text: '' }), { ok: true, has_note: false });
  assert.equal((await db.admin(`select medical_notes_enc is null as e from public.students where id = $1`, [IDS.sara]))[0].e, true);
  // the owner sees it in the audit report
  const today = (await db.admin(`select app.today_riyadh()::text d`))[0].d;
  const rep = await db.rpc(IDS.ownerA, 'owner_report', { p_company: IDS.companyA, p_kind: 'audit', p_from: today, p_to: today });
  assert.ok(JSON.stringify(rep).includes('medical.set_by_guardian'));
}));

test('P5-5 the message filter also strips U+061C, U+2028, U+2029 and U+FEFF', () => withDb(async (db) => {
  const m = await db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'رقم \u061C123\u2028\u2029\uFEFF الحساب' });
  assert.equal(m.body, 'رقم 123 الحساب');
}));
