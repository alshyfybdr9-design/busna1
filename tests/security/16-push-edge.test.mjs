// push-send edge function (supabase/functions/_shared/{push,webpush}.ts) and the service worker's push
// handlers, with NO network: the push services are a fake fetch, RPCs are mocks, keys are generated here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handlePushSend, buildPayload } from '../../supabase/functions/_shared/push.ts';
import { sendPush, b64uEncode } from '../../supabase/functions/_shared/webpush.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CRON = 'test-only-cron-secret-abcdef0123456789';

async function vapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { publicKey: b64uEncode(pub), privateKey: jwk.d, subject: 'mailto:security-test@example.invalid' };
}
async function deviceKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return { p256dh: b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))), auth: b64uEncode(crypto.getRandomValues(new Uint8Array(16))) };
}
const req = (headers = {}, method = 'POST') => new Request('https://fn.supabase.test/push-send', { method, headers, body: method === 'POST' ? '{}' : undefined });

const NOTE = {
  id: '11111111-1111-4111-8111-111111111111', kind: 'dropped', created_at: new Date().toISOString(),
  company_id: '22222222-2222-4222-8222-222222222222', student_id: '33333333-3333-4333-8333-333333333333',
  student_first_name: 'سارة', company_name: 'شركة النقل',
  data: { direction: 'to_home', at: new Date().toISOString(), receiver_name: 'خالد الجار', medical: 'ربو', phone: '+966500000001',
    text: 'x', reason: 'عطل', period: 'يناير', body: 'نص رسالة خاصة' },
};

test('push-send: only the cron secret opens it (no secret, wrong, prefix, unset)', async () => {
  const calls = [];
  const deps = { fetch: async () => new Response(null, { status: 201 }), serviceRpc: async (fn) => { calls.push(fn); return []; },
    vapid: await vapidKeys(), cronSecret: CRON };
  for (const h of [{}, { authorization: 'Bearer nope' }, { authorization: `Bearer ${CRON.slice(0, -1)}` }, { authorization: `Bearer ${CRON}0` }]) {
    assert.equal((await handlePushSend(req(h), deps)).status, 401, JSON.stringify(h));
  }
  assert.equal((await handlePushSend(req({ authorization: 'Bearer ' }), { ...deps, cronSecret: '' })).status, 401, 'empty CRON_SECRET opens push-send');
  assert.equal((await handlePushSend(req({ authorization: `Bearer ${CRON}` }, 'GET'), deps)).status, 405);
  assert.deepEqual(calls, [], 'notifications claimed without the secret');
  assert.equal((await handlePushSend(req({ authorization: `Bearer ${CRON}` }), deps)).status, 200);
});

test('R-44 payloads: fixed wording, child first name only, no receiver/medical/phone/message text; in-app links only', () => {
  for (const kind of ['near', 'boarded', 'dropped', 'not_boarded', 'no_receiver', 'resolved', 'trip_canceled', 'announcement',
    'invoice_issued', 'payment_confirmed', 'payment_failed', 'message', 'unknown_kind']) {
    for (const side of ['parent', 'company']) {
      const p = buildPayload({ ...NOTE, kind, data: { ...NOTE.data, side, conversation_id: NOTE.id, invoice_id: '../../evil' } });
      const s = JSON.stringify(p);
      assert.doesNotMatch(s, /خالد|ربو|\+9665|نص رسالة خاصة|\.\.\/|https?:|javascript:/, `${kind}: ${s}`);
      assert.match(p.url, /^#\/[\w/-]*$/, `${kind}: url ${p.url}`);
      assert.ok(p.title.length <= 120 && p.body.length <= 240);
    }
  }
  // a malicious first name / company name cannot inject lines or controls
  const p = buildPayload({ ...NOTE, kind: 'boarded', student_first_name: 'سارة\u202E\n<script>', company_name: 'x' });
  assert.doesNotMatch(p.title, /\n/);
});

test('webpush: https endpoints only, no redirects followed, payload encrypted (not readable by the push service)', async () => {
  const vapid = await vapidKeys();
  const dev = await deviceKeys();
  const seen = [];
  const fetch = async (url, init) => { seen.push({ url, init }); return new Response(null, { status: 201 }); };
  await assert.rejects(sendPush(fetch, { endpoint: 'http://fcm.googleapis.com/x', ...dev }, { title: 'سارة' }, vapid));
  assert.equal(seen.length, 0);
  await sendPush(fetch, { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', ...dev }, { title: 'سارة في الباص', body: 'x' }, vapid);
  const [{ init }] = seen;
  assert.equal(init.redirect, 'error', 'push request follows redirects');
  const body = Buffer.from(init.body);
  assert.ok(!body.toString('utf8').includes('سارة') && !body.includes(Buffer.from('سارة')), 'payload sent in clear text');
  assert.match(init.headers.Authorization || init.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
  const jwt = JSON.parse(Buffer.from((init.headers.Authorization || '').split('t=')[1].split('.')[1], 'base64url'));
  assert.equal(jwt.aud, 'https://fcm.googleapis.com', 'VAPID token not bound to the push service origin');
  assert.ok(jwt.exp - Date.now() / 1000 <= 24 * 3600);
});

test('push-send: a gone endpoint (410) is removed; nothing secret in the response or logs', async () => {
  const vapid = await vapidKeys();
  const dev = await deviceKeys();
  const removed = []; const logs = [];
  const deps = {
    fetch: async (url) => new Response(null, { status: url.includes('gone') ? 410 : 201 }),
    serviceRpc: async (fn, args) => {
      if (fn === 'notify_due') return [{ ...NOTE, subscriptions: [{ endpoint: 'https://fcm.googleapis.com/fcm/send/gone', ...dev }, { endpoint: 'https://fcm.googleapis.com/fcm/send/ok', ...dev }] }];
      if (fn === 'push_remove_endpoint') { removed.push(args.p_endpoint); return 1; }
      return null;
    },
    vapid, cronSecret: CRON, log: (e, d) => logs.push(JSON.stringify({ e, d })),
  };
  const res = await handlePushSend(req({ authorization: `Bearer ${CRON}` }), deps);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { notifications: 1, sent: 1, failed: 0, removed: 1 });
  assert.deepEqual(removed, ['https://fcm.googleapis.com/fcm/send/gone']);
  const all = text + logs.join('');
  for (const s of [CRON, vapid.privateKey, dev.auth, 'fcm/send']) assert.ok(!all.includes(s), `leaked: ${s.slice(0, 10)}`);
});

test('service worker: a push opens only an in-app hash route on our own origin', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'web/sw.js'), 'utf8');
  const m = sw.match(/function safeHash\(url\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'safeHash not found in sw.js');
  const safeHash = new Function(`${m[0]}; return safeHash;`)(); // test-only evaluation of the app's own check
  for (const u of ['#/parent/child/abc-1', '#/company/chats']) assert.equal(safeHash(u), u);
  for (const u of ['https://evil.test/#/x', '//evil.test', 'javascript:alert(1)', '#/x?next=https://evil', '#//evil.test', '#/../../x', null, 5, '#/a b']) {
    assert.ok(/^#\/[\w/-]*$/.test(safeHash(u)) && !String(safeHash(u)).includes('//') && !String(safeHash(u)).includes('..'), `${u} -> ${safeHash(u)}`);
  }
  const click = sw.match(/addEventListener\('notificationclick'[\s\S]*?\n\}\);/)?.[0] || '';
  assert.match(click, /new URL\('index\.html' \+ safeHash\(/, 'notificationclick target not built from safeHash on our scope');
  assert.match(click, /origin !== self\.location\.origin\) continue/, 'focuses windows of other origins');
  assert.doesNotMatch(click, /openWindow\((?!target\))/);
  const push = sw.match(/addEventListener\('push'[\s\S]*?\n\}\);/)?.[0] || '';
  assert.doesNotMatch(push, /innerHTML|eval|importScripts|fetch\(/);
});
