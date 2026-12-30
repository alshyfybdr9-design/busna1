// Stage 5 (migration 20261231000300_messages_push_retention.sql): messages, write-only medical note,
// push subscriptions + notify_due, retention and cron jobs. R-44, R-56, R-57, R-95, P-04, F-2, F-11, F-13.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable, uuid } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function as(c, uid, sql, args = []) {
  await asAdmin(c);
  if (uid === 'anon') await actAs(c, null, 'anon');
  else if (uid === 'service') await actAs(c, null, 'service_role');
  else await actAs(c, uid);
  return attempt(c, sql, args);
}
async function probe(c, uid, sql, args = []) {
  await asAdmin(c);
  await c.query('savepoint probe');
  try { return await as(c, uid, sql, args); } finally {
    await asAdmin(c); await c.query('rollback to savepoint probe'); await c.query('release savepoint probe');
  }
}
const q = async (c, sql, args = []) => { await asAdmin(c); return (await c.query(sql, args)).rows; };
const KEY = `B${'A'.repeat(86)}`;          // 65-byte P-256 point, base64url (format only; never used here)
const AUTH = 'AAAAAAAAAAAAAAAAAAAAAA';    // 16 bytes, base64url
const EP = (n = uuid()) => `https://fcm.googleapis.com/fcm/send/${n}`;

// ------------------------------------------------------------------------------ messages: who
t('R-57 parent RPCs: own company/conversation only; crew, other families and other companies get not_found', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    assert.ok((await probe(c, A.parent, `select public.my_conversation($1)`, [A.id])).ok);
    assert.ok((await probe(c, A.parent, `select public.send_message($1, 'السلام عليكم', $2)`, [A.id, A.student])).ok);
    for (const [uid, sql, args] of [
      [A.parent, `select public.my_conversation($1)`, [B.id]],
      [A.parent, `select public.send_message($1, 'مرحبا')`, [B.id]],
      [A.parent, `select public.send_message($1, 'عن طفل غيري', $2)`, [A.id, A.student2]],
      [A.parent, `select public.send_message($1, 'عن طفل شركة ثانية', $2)`, [A.id, B.student]],
      [A.driver, `select public.my_conversation($1)`, [A.id]],
      [A.driver, `select public.send_message($1, 'من السائق')`, [A.id]],
      [A.attendant, `select public.owner_conversation($1)`, [A.conversation]],
      [A.driver, `select public.send_company_message($1, 'من السائق')`, [A.conversation]],
      [A.parent2, `select public.mark_conversation_read($1)`, [A.conversation]],
      [A.parent2, `select public.owner_conversation($1)`, [A.conversation]],
      [B.owner, `select public.owner_conversation($1)`, [A.conversation]],
      [B.staff, `select public.send_company_message($1, 'من شركة أخرى')`, [A.conversation]],
      [B.owner, `select public.mark_conversation_read($1)`, [A.conversation]],
      [A.staff, `select public.set_conversation_closed($1, true)`, [A.conversation]],
      [A.owner, `select public.owner_conversation($1)`, [uuid()]],
    ]) {
      const r = await probe(c, uid, sql, args);
      assert.match(r.error || 'ok', /not_found/, `${sql} by ${uid}`);
    }
    for (const sql of [`select public.my_conversations()`, `select public.send_message('${A.id}', 'x')`, `select public.owner_conversations('${A.id}')`]) {
      assert.match((await probe(c, 'anon', sql)).error || '', /permission denied/);
    }
  });
});

t('R-57 crew and other families see no conversation or message rows; a parent sees only their own thread', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    await as(c, A.parent, `select public.send_message($1, 'رسالة خاصة من ولي أمر أ')`, [A.id]);
    for (const uid of [A.driver, A.attendant, A.parent2, B.owner, B.parent]) {
      const r = (await probe(c, uid, `select (select count(*)::int from public.messages where company_id=$1) m,
                                              (select count(*)::int from public.conversations where company_id=$1 and guardian_id=$2) c`, [A.id, A.guardian])).rows[0];
      assert.deepEqual(r, { m: 0, c: 0 }, `sees company A's conversation rows: ${uid}`);
      const mine = JSON.stringify((await probe(c, uid, `select public.my_conversations() j`)).rows[0].j);
      assert.ok(!mine.includes('رسالة خاصة'), `${uid} sees another family's message`);
    }
    const p2 = (await probe(c, A.parent2, `select count(*)::int n from public.messages where body like '%رسالة خاصة%'`)).rows[0].n;
    assert.equal(p2, 0);
    const own = JSON.stringify((await probe(c, A.parent, `select public.my_conversation($1) j`, [A.id])).rows[0].j);
    assert.ok(own.includes('رسالة خاصة'));
    assert.doesNotMatch(own, /sender_name":"[^n]/, 'parent sees the names of company staff');
  });
});

t('R-57 notifications for a parent message go to owner and staff only, without the message text', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await q(c, `update public.messages set read_at = now() where conversation_id=$1`, [A.conversation]);   // fixture message read
    await as(c, A.parent, `select public.send_message($1, 'نص لا يظهر في الإشعار')`, [A.id]);
    const rows = await q(c, `select user_id, data::text d from public.notifications where kind='message' and company_id=$1`, [A.id]);
    assert.deepEqual(rows.map((r) => r.user_id).sort(), [A.owner, A.staff].sort());
    assert.ok(rows.every((r) => !r.d.includes('نص لا يظهر')));
  });
});

// ------------------------------------------------------------------------------ messages: content
t('R-95/T12 stored text: no HTML tags, no control or bidi-override characters, 1..2000 chars', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const send = async (body) => as(c, A.parent, `select public.send_message($1, $2) j`, [A.id, body]);
    const stored = async (r) => (await q(c, `select body from public.messages where id=$1`, [r.rows[0].j.id]))[0].body;
    assert.equal(await stored(await send('<img src=x onerror=alert(1)>مرحبا<script>x</script>')), 'مرحباx');
    const spoof = await stored(await send('ادفع \u202Egpj.exe\u202C الآن \u2066x\u2069 \u200Fy\u200E'));
    assert.doesNotMatch(spoof, /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/, 'bidi override kept');
    assert.doesNotMatch(await stored(await send('a\u0007b\u001bc')), /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
    assert.match((await send('<b></b>   ')).error || '', /invalid_input/);
    assert.match((await send('ا'.repeat(2001))).error || '', /message_too_long/);
    assert.ok((await send('ا'.repeat(2000))).ok);
  });
});

t('R-95 the Arabic Letter Mark (U+061C), also a bidi control, is stripped too', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await as(c, A.parent, `select public.send_message($1, $2) j`, [A.id, 'رقم \u061C123\u061C الحساب']);
    const body = (await q(c, `select body from public.messages where id=$1`, [r.rows[0].j.id]))[0].body;
    assert.doesNotMatch(body, /\u061C/);
  });
});

t('R-56 message rate limits; a closed conversation stops the parent only; close/reopen is audited', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    let last;
    for (let i = 0; i < 21; i++) last = await as(c, A.parent, `select public.send_message($1, $2)`, [A.id, `رسالة ${i}`]);
    assert.match(last.error || '', /rate_limited/, 'no limit on parent messages');
    const conv = (await q(c, `select id from public.conversations where company_id=$1 and guardian_id=$2`, [A.id, A.guardian]))[0].id;
    assert.ok((await as(c, A.owner, `select public.set_conversation_closed($1, true)`, [conv])).ok);
    await q(c, `delete from app.rate_limits`);
    assert.match((await as(c, A.parent, `select public.send_message($1, 'بعد الإغلاق')`, [A.id])).error || '', /conversation_closed/);
    assert.ok((await as(c, A.staff, `select public.send_company_message($1, 'رد الشركة')`, [conv])).ok);
    assert.equal((await q(c, `select count(*)::int n from public.audit_log where action='conversation.close' and entity_id=$1`, [conv]))[0].n, 1);
  });
});

// ------------------------------------------------------------------------------ submit_medical_note (F-2)
t('F-2 submit_medical_note: the child\'s guardian only, needs consent, encrypted, never returned, audited without text', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const NOTE = 'حساسية فول سوداني شديدة - إبرة إبينفرين';
    for (const uid of [A.parent2, B.parent, A.owner, A.staff, A.driver, A.attendant]) {
      assert.match((await probe(c, uid, `select public.submit_medical_note($1, $2)`, [A.student, NOTE])).error || '', /not_found|not_allowed/, uid);
    }
    const r = await as(c, A.parent, `select public.submit_medical_note($1, $2) j`, [A.student, NOTE]);
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.rows[0].j, { ok: true, has_note: true });
    const enc = (await q(c, `select medical_notes_enc::text e, app.decrypt_medical(medical_notes_enc) d from public.students where id=$1`, [A.student]))[0];
    assert.ok(!enc.e.includes('فول'), 'stored in plaintext');
    assert.equal(enc.d, NOTE);
    const audit = await q(c, `select action, data::text d from public.audit_log where entity_id=$1 and action like 'medical.%'`, [A.student]);
    assert.ok(audit.some((a) => a.action === 'medical.set_by_guardian'));
    assert.ok(audit.every((a) => !a.d.includes('فول')), 'note text in the audit log');
    // the parent cannot read it back through any parent API
    for (const sql of [`select public.my_children() j`, `select public.my_conversations() j`]) {
      const x = await probe(c, A.parent, sql);
      if (x.ok) assert.ok(!JSON.stringify(x.rows).includes('فول'), `${sql} returns the note`);
    }
    const back = await probe(c, A.parent, `select public.student_medical($1) j`, [A.student]);
    assert.ok(!back.ok || !JSON.stringify(back.rows).includes('فول'), 'the parent can read the note back');
    // not through chat either: nothing about it in messages
    assert.equal((await q(c, `select count(*)::int n from public.messages where body like '%فول%'`))[0].n, 0);
    // consent withdrawn -> refused; clearing is always allowed
    await q(c, `update public.consents set withdrawn_at = now() where student_id=$1 and purpose='medical_note'`, [A.student]);
    assert.match((await probe(c, A.parent, `select public.submit_medical_note($1, 'ربو')`, [A.student])).error || '', /consent_required/);
    assert.ok((await probe(c, A.parent, `select public.submit_medical_note($1, null)`, [A.student])).ok);
    assert.match((await probe(c, A.parent, `select public.submit_medical_note($1, $2)`, [A.student2, 'x'])).error || '', /not_found|not_allowed/);
  });
});

t('F-2 submit_medical_note: length and rate limited', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    assert.match((await probe(c, A.parent, `select public.submit_medical_note($1, $2)`, [A.student, 'ر'.repeat(1001)])).error || '', /invalid_input/);
    let last;
    for (let i = 0; i < 11; i++) last = await as(c, A.parent, `select public.submit_medical_note($1, $2)`, [A.student, `ربو ${i}`]);
    assert.match(last.error || '', /rate_limited/);
  });
});

// ------------------------------------------------------------------------------ push subscriptions
t('push subscriptions: own rows only, unreadable and unwritable by clients, removed only by their owner', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const ep = EP();
    const r = (await as(c, A.parent, `select public.save_push_subscription($1, $2, $3, 'test') j`, [ep, KEY, AUTH])).rows[0].j;
    assert.equal(r.companies, 1);
    assert.deepEqual((await q(c, `select company_id, user_id from public.push_subscriptions where endpoint=$1`, [ep])), [{ company_id: A.id, user_id: A.parent }]);
    for (const uid of [A.parent, A.owner, A.staff, B.owner]) {
      const sel = await probe(c, uid, `select count(*) from public.push_subscriptions`);
      assert.match(sel.error || 'readable', /permission denied/, `${uid} can read push_subscriptions`);
      assert.equal((await probe(c, uid, `insert into public.push_subscriptions(company_id, user_id, endpoint, p256dh, auth) values ($1,$2,$3,$4,$5)`,
        [A.id, uid, EP(), KEY, AUTH])).ok, false);
    }
    assert.equal((await as(c, A.parent2, `select public.remove_push_subscription($1) n`, [ep])).rows[0].n, 0);
    assert.equal((await as(c, A.parent2, `select public.my_push_status($1) j`, [ep])).rows[0].j.registered, false);
    assert.equal((await as(c, A.parent, `select public.my_push_status($1) j`, [ep])).rows[0].j.registered, true);
    for (const uid of [A.parent, A.owner]) {
      for (const fn of [`select public.notify_due(10)`, `select public.push_remove_endpoint('${ep}')`]) {
        assert.match((await probe(c, uid, fn)).error || '', /permission denied/);
      }
    }
  });
});

t('push endpoint validation: https only, well-formed keys', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    for (const [ep, k, a] of [['http://fcm.googleapis.com/fcm/send/x', KEY, AUTH], ['javascript:alert(1)', KEY, AUTH],
      [`https://fcm.googleapis.com/${'x'.repeat(1000)}`, KEY, AUTH], [EP(), 'short', AUTH], [EP(), KEY, 'x'], [EP(), `${KEY}<`, AUTH]]) {
      assert.match((await probe(c, A.parent, `select public.save_push_subscription($1, $2, $3)`, [ep, k, a])).error || 'ok', /invalid_input/, ep.slice(0, 60));
    }
  });
});

t('push endpoint SSRF: only known push-service hosts are accepted (decision: allowlist)', async () => {
  // push-send POSTs to every stored endpoint. Without an allowlist any parent account can make the
  // platform send requests to internal or arbitrary https hosts (blind SSRF, once per notification).
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    for (const ep of ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/QAbc', 'https://wns2-par02p.notify.windows.com/w/?token=abc']) {
      assert.ok((await probe(c, A.parent, `select public.save_push_subscription($1, $2, $3)`, [ep, KEY, AUTH])).ok, ep);
    }
    for (const ep of ['https://127.0.0.1/x', 'https://localhost:8443/x', 'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/internal', 'https://db.internal/x', 'https://evil.example/collect', 'https://fcm.googleapis.com.evil.example/x',
      'https://user@fcm.googleapis.com/x']) {
      assert.match((await probe(c, A.parent, `select public.save_push_subscription($1, $2, $3)`, [ep, KEY, AUTH])).error || 'accepted', /invalid_input/, ep);
    }
  });
});

// ------------------------------------------------------------------------------ notify_due (F-13, R-44)
t('F-13/R-44 notify_due: only due, not held, not canceled; claims once; whitelisted data only; that user\'s devices only', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const ep1 = EP(); const ep2 = EP();
    await as(c, A.parent, `select public.save_push_subscription($1, $2, $3)`, [ep1, KEY, AUTH]);
    await as(c, A.parent2, `select public.save_push_subscription($1, $2, $3)`, [ep2, KEY, AUTH]);
    const ins = async (deliver, extra = '') => (await q(c, `insert into public.notifications(company_id, user_id, student_id, kind, data, deliver_after${extra ? ', canceled_at' : ''})
      values ($1,$2,$3,'dropped', $4::jsonb, ${deliver}${extra ? ', now()' : ''}) returning id`,
    [A.id, A.parent, A.student, JSON.stringify({ direction: 'to_home', receiver_name: 'خالد الجار', medical: 'ربو', phone: '+966500000000', body: 'نص رسالة' })]))[0].id;
    const due = await ins('now() - interval \'1 second\'');
    const held = await ins('now() + interval \'10 seconds\'');
    const canceled = await ins('now() - interval \'1 second\'', 'x');
    const out = (await as(c, 'service', `select public.notify_due(1000) j`)).rows[0].j;
    const ids = out.map((n) => n.id);
    assert.ok(ids.includes(due));
    assert.ok(!ids.includes(held), 'a held (undo window) notification was pushed');
    assert.ok(!ids.includes(canceled), 'a canceled notification was pushed');
    const n = out.find((x) => x.id === due);
    const s = JSON.stringify(n);
    assert.doesNotMatch(s, /خالد|ربو|\+9665|نص رسالة|طفل أ\b/, s);
    assert.equal(n.student_first_name, 'طفل');
    assert.deepEqual(n.subscriptions.map((x) => x.endpoint), [ep1], 'pushed to another user\'s device');
    const again = (await as(c, 'service', `select public.notify_due(1000) j`)).rows[0].j;
    assert.ok(!again.some((x) => x.id === due), 'claimed twice');
  });
});

// ------------------------------------------------------------------------------ retention + jobs (F-11, P-04)
t('F-11/P-04 retention: jobs and cron caller are not client-callable; call_edge holds no secret; periods as documented', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    for (const fn of ['app.retention()', 'app.call_edge(\'push-send\')', 'app.schedule_jobs()', 'app.purge_messages(0)']) {
      for (const uid of [A.owner, A.parent, 'anon']) {
        assert.equal((await probe(c, uid, `select ${fn}`)).ok, false, `${uid}: ${fn}`);
      }
    }
    const src = (await q(c, `select string_agg(prosrc, ' ') s from pg_proc where proname in ('call_edge','schedule_jobs')`))[0].s;
    assert.doesNotMatch(src, /Bearer [A-Za-z0-9_\-]{12,}|eyJ[A-Za-z0-9_-]{10,}/, 'a secret in SQL');
    assert.match((await attempt(c, `select app.call_edge('pay-create')`)).error || '', /invalid_input/, 'call_edge reaches any function');
    // periods: messages 365 d, notifications 180 d, rate limits 1 d, audit 730 d
    await q(c, `insert into public.messages(company_id, conversation_id, sender_user_id, sender_side, body, created_at)
                values ($1,$2,$3,'parent','قديمة', now() - interval '366 days'), ($1,$2,$3,'parent','حديثة', now() - interval '300 days')`,
    [A.id, A.conversation, A.parent]);
    await q(c, `insert into public.notifications(company_id, user_id, kind, data, created_at) values ($1,$2,'announcement','{}', now() - interval '181 days')`, [A.id, A.parent]);
    await q(c, `select app.retention()`);
    assert.deepEqual((await q(c, `select body from public.messages where conversation_id=$1 and body in ('قديمة','حديثة')`, [A.conversation])).map((r) => r.body), ['حديثة']);
    assert.equal((await q(c, `select count(*)::int n from public.notifications where created_at < now() - interval '180 days'`))[0].n, 0);
  });
});

t('P-04 medical notes are deleted when the child leaves the company (archived), not kept forever', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await as(c, A.owner, `select public.set_student_status($1, 'inactive')`, [A.student2]);
    await q(c, `update public.students set updated_at = now() - interval '40 days' where id=$1`, [A.student2]);
    await q(c, `select app.retention()`);
    const r = (await q(c, `select medical_notes_enc is null gone from public.students where id=$1`, [A.student2]))[0];
    assert.equal(r.gone, true, 'an archived child\'s medical note is kept indefinitely');
  });
});
