// Stage 5: push-send edge logic against the local database and a mock push service.
// Web Push crypto is checked against the RFC 8291 example; the mock service decrypts every push as a
// browser would, so the test sees exactly what reaches a lock screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS } from './helpers.mjs';
import { encryptPayload, vapidAuthorization, b64uDecode, b64uEncode } from '../../supabase/functions/_shared/webpush.ts';
import { handlePushSend, buildPayload, PUSH_COPY } from '../../supabase/functions/_shared/push.ts';
import { t } from '../../web/js/copy.js';

const enc = new TextEncoder();
const SECRET = 'local-test-cron-secret-not-real';

async function vapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { publicKey: b64uEncode(pub), privateKey: jwk.d, subject: 'mailto:push@example.test', verifyKey: pair.publicKey };
}

async function browser(n) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, p256dh: b64uEncode(pub), auth: b64uEncode(auth), priv: pair.privateKey, authRaw: auth, pubRaw: pub };
}

async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
// What the browser does (RFC 8291 §3, receiving side).
async function decrypt(body, ua) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const asKey = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, ua.priv, 256));
  const info = new Uint8Array([...enc.encode('WebPush: info\0'), ...ua.pubRaw, ...asPublic]);
  const ikm = await hkdf(ua.authRaw, ecdh, info, 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, body.slice(21 + idlen)));
  assert.equal(plain[plain.length - 1], 2, 'last-record delimiter');
  return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
}

test('Web Push encryption matches the RFC 8291 example; VAPID JWT verifies (RFC 8292)', async () => {
  const body = await encryptPayload(enc.encode('When I grow up, I want to be a watermelon'),
    { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
    { salt: b64uDecode('DGv6ra1nlYgDCS1FRnbzlw'),
      serverPublic: b64uDecode('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8'),
      serverPrivate: b64uDecode('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') });
  assert.equal(b64uEncode(body),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');

  const v = await vapidKeys();
  const h = await vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc?x=1', v, 1_800_000_000);
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h);
  assert.ok(m, h);
  assert.equal(m[4], v.publicKey);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(b64uDecode(m[1]))), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(b64uDecode(m[2]))),
    { aud: 'https://fcm.googleapis.com', exp: 1_800_000_000 + 43200, sub: 'mailto:push@example.test' });
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, v.verifyKey, b64uDecode(m[3]), enc.encode(`${m[1]}.${m[2]}`)));
});

test('push copy mirrors copy.js word for word', () => {
  const N = t.notifications;
  assert.equal(PUSH_COPY.tripMorning, t.common.tripMorning);
  assert.equal(PUSH_COPY.tripReturn, t.common.tripReturn);
  for (const k of ['busNear', 'boarded', 'droppedSchool', 'didNotBoard', 'didNotBoardSchool', 'noReceiver', 'invoiceIssued', 'paymentConfirmed', 'paymentFailed']) {
    assert.deepEqual(PUSH_COPY[k], N[k], k);
  }
  for (const k of ['handedOver', 'announcement', 'newMessage']) assert.equal(PUSH_COPY[k].title, N[k].title, k);
  for (const k of ['title', 'returned_to_school', 'returned_to_office', 'handed_to_guardian_at_office']) assert.equal(PUSH_COPY.resolved[k], t.added.resolved[k], k);
  for (const k of ['title', 'body', 'bodyReason']) assert.equal(PUSH_COPY.tripCanceled[k], t.added.tripCanceled[k], k);
  assert.deepEqual(PUSH_COPY.push, t.added.push);
});

test('payloads: first name only, no receiver, no message text, safe deep links', () => {
  const base = { id: 'a0000000-0000-4000-8000-0000000000ff', created_at: '2026-12-30T11:05:00Z', company_id: IDS.companyA,
    student_id: IDS.sara, student_first_name: 'سارة', company_name: 'نقل الواحة', subscriptions: [] };
  const p1 = buildPayload({ ...base, kind: 'dropped', data: { direction: 'to_home', at: '2026-12-30T11:05:00Z', receiver_name: 'خالد', receiver_relation: 'uncle' } });
  assert.equal(p1.title, 'تم تسليم سارة');
  assert.ok(!JSON.stringify(p1).includes('خالد'));
  assert.equal(p1.url, `#/parent/child/${IDS.sara}`);
  const p2 = buildPayload({ ...base, kind: 'message', student_id: null, data: { side: 'company', conversation_id: IDS.convA1, text: 'سر' } });
  assert.deepEqual(p2, { title: 'رسالة من نقل الواحة', body: t.added.push.messageBody, url: `#/parent/messages/${IDS.companyA}`, tag: `message:${IDS.convA1}` });
  const p3 = buildPayload({ ...base, kind: 'message', data: { side: 'parent', conversation_id: '../../evil' } });
  assert.equal(p3.url, '#/company/chats');
  const p4 = buildPayload({ ...base, kind: 'near', student_id: 'javascript:alert(1)', data: {} });
  assert.equal(p4.url, '#/parent');
  const p5 = buildPayload({ ...base, kind: 'announcement', data: { text: 'سطر\nثاني\u0007 ' + 'x'.repeat(300) } });
  assert.ok(p5.body.length <= 140 && !/[\n\u0007]/.test(p5.body));
});

test('push-send: secret required; due notifications pushed and decryptable; 404/410 devices removed; nothing medical', () => withDb(async (db) => {
  await db.admin(`update public.notifications set sent_at = now() where sent_at is null`);
  const vapid = await vapidKeys();
  const okDev = await browser('ok');
  const goneDev = await browser('gone');
  const lostDev = await browser('lost');
  const errDev = await browser('err');
  for (const d of [okDev, goneDev, errDev]) {
    await db.rpc(IDS.parentA1, 'save_push_subscription', { p_endpoint: d.endpoint, p_key: d.p256dh, p_auth: d.auth });
  }
  await db.rpc(IDS.ownerA, 'save_push_subscription', { p_endpoint: lostDev.endpoint, p_key: lostDev.p256dh, p_auth: lostDev.auth });
  // a handover with a receiver, a held one (undo window) and a parent message (company device)
  await db.admin(`insert into public.notifications(company_id, user_id, student_id, kind, data) values ($1, $2, $3, 'dropped', $4)`,
    [IDS.companyA, IDS.parentA1, IDS.sara, { direction: 'to_home', at: new Date().toISOString(), receiver_name: 'خالد', receiver_relation: 'uncle' }]);
  await db.admin(`insert into public.notifications(company_id, user_id, student_id, kind, data, deliver_after) values ($1, $2, $3, 'boarded', '{}', now() + interval '10 seconds')`,
    [IDS.companyA, IDS.parentA1, IDS.omar]);
  await db.rpc(IDS.parentA1, 'send_message', { p_company: IDS.companyA, p_body: 'عند سارة حساسية من الفول' });

  const seen = [];
  const fetchMock = async (url, init) => {
    const dev = [okDev, goneDev, lostDev, errDev].find((d) => d.endpoint === url);
    assert.ok(dev, `unexpected fetch ${url}`);
    assert.equal(init.headers['Content-Encoding'], 'aes128gcm');
    assert.match(init.headers.Authorization, /^vapid t=.+, k=/);
    seen.push({ dev: url.split('/').pop(), payload: await decrypt(init.body, dev), urgency: init.headers.Urgency });
    const status = { ok: 201, gone: 410, lost: 404, err: 500 }[url.split('/').pop()];
    return new Response(null, { status });
  };
  const deps = { fetch: fetchMock, serviceRpc: (fn, args) => db.service(fn, args), vapid, cronSecret: SECRET };

  assert.equal((await handlePushSend(new Request('https://x/push-send', { method: 'POST' }), deps)).status, 401);
  assert.equal((await handlePushSend(new Request('https://x/push-send', { method: 'POST', headers: { Authorization: 'Bearer wrong' } }), deps)).status, 401);
  assert.equal((await handlePushSend(new Request('https://x/push-send', { method: 'GET', headers: { Authorization: `Bearer ${SECRET}` } }), deps)).status, 405);
  assert.equal(seen.length, 0);

  const res = await handlePushSend(new Request('https://x/push-send', { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } }), deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { notifications: 2, sent: 1, failed: 1, removed: 2 });
  assert.deepEqual(seen.map((s) => s.dev).sort(), ['err', 'gone', 'lost', 'ok']);
  const toParent = seen.find((s) => s.dev === 'ok').payload;
  assert.equal(toParent.title, 'تم تسليم سارة');
  assert.equal(toParent.url, `#/parent/child/${IDS.sara}`);
  const toOwner = seen.find((s) => s.dev === 'lost').payload;
  assert.equal(toOwner.title, t.added.push.messageCompanyTitle);
  assert.match(toOwner.url, /^#\/company\/chats\/[0-9a-f-]{36}$/);
  const all = JSON.stringify(seen);
  for (const bad of ['حساسية', 'الفول', 'خالد', 'عمر', '966', 'uncle']) assert.ok(!all.includes(bad), bad);
  // 404/410 endpoints are gone, others stay
  const left = (await db.admin(`select endpoint from public.push_subscriptions order by endpoint`)).map((x) => x.endpoint.split('/').pop());
  assert.deepEqual(left, ['err', 'ok']);
  // a second run sends nothing (sent once); the held notification goes when due
  seen.length = 0;
  const again = await handlePushSend(new Request('https://x/push-send', { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } }), deps);
  assert.deepEqual(await again.json(), { notifications: 0, sent: 0, failed: 0, removed: 0 });
  await db.admin(`update public.notifications set deliver_after = now() - interval '1 second' where kind = 'boarded' and student_id = $1 and sent_at is null`, [IDS.omar]);
  await handlePushSend(new Request('https://x/push-send', { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } }), deps);
  assert.deepEqual(seen.map((s) => [s.dev, s.payload.title]).sort(), [['err', 'عمر في الباص'], ['ok', 'عمر في الباص']]);
}));

test('P5-2 sendPush contacts only the browsers\' push services (no SSRF)', async () => {
  const { sendPush, pushEndpointOk } = await import('../../supabase/functions/_shared/webpush.ts');
  for (const ep of ['https://fcm.googleapis.com/fcm/send/a', 'https://updates.push.services.mozilla.com/wpush/v2/a',
    'https://web.push.apple.com/QA', 'https://wns2-par02p.notify.windows.com/w/?token=a']) assert.equal(pushEndpointOk(ep), true, ep);
  for (const ep of ['http://fcm.googleapis.com/a', 'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://[::1]/x',
    'https://fcm.googleapis.com:443/x', 'https://user@fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x',
    'https://evil.example/fcm.googleapis.com', 'javascript:alert(1)', '']) assert.equal(pushEndpointOk(ep), false, ep);
  let called = 0;
  const fetchFn = async () => { called++; return new Response(null, { status: 201 }); };
  await assert.rejects(sendPush(fetchFn, { endpoint: 'https://169.254.169.254/latest/', p256dh: 'x', auth: 'y' }, {}, {}), /bad_endpoint/);
  assert.equal(called, 0);
});
