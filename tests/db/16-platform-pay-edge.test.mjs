// Stage 6: the payment edge functions with kind = 'platform' (a company owner paying the platform's
// invoice with the PLATFORM's Tap key). Same handlers, same rules as parent payments: amount from our
// row, signed webhook + server re-fetch, metadata kind parity, live-mode check. Mock Tap on 127.0.0.1;
// the Vault keys are the seed's local fakes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { withDb, IDS } from './helpers.mjs';
import { handlePayCreate, handleWebhook, handlePayStatus, handlePayReconcile, RpcError } from '../../supabase/functions/_shared/handlers.ts';
import { webhookHashInput, hmacSha256Hex, chargeRequest, chargeMatches } from '../../supabase/functions/_shared/tap.ts';

const KEY_P = 'local-fake-tap-key-platform';
const KEY_A = 'local-fake-tap-key-company-a';
const A_DUE = 'f3000000-0000-4000-8000-000000000002';

const tap = { charges: new Map(), calls: [], n: 0 };
let server;
let tapBase;
before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      tap.calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw });
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const key = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (key !== KEY_P && key !== KEY_A) return send(401, { errors: [{ code: '1111' }] });
      if (req.method === 'POST' && req.url === '/v2/charges') {
        const b = JSON.parse(raw);
        const id = `chg_PMOCK${String(++tap.n).padStart(6, '0')}`;
        const c = { id, key, status: 'INITIATED', amount: b.amount, currency: b.currency, metadata: b.metadata, live_mode: false,
          reference: { transaction: b.reference.transaction, order: b.reference.order, gateway: '', payment: '' },
          transaction: { url: `https://checkout.tap.company/mock/${id}`, created: String(1767000000000 + tap.n) } };
        tap.charges.set(id, c);
        return send(200, c);
      }
      const m = /^\/v2\/charges\/(chg_\w+)$/.exec(req.url);
      // a charge is only visible with the key of the account that made it
      if (req.method === 'GET' && m && tap.charges.get(m[1])?.key === key) {
        const { key: _k, ...c } = tap.charges.get(m[1]);
        return send(200, c);
      }
      return send(404, { errors: [{ code: '404' }] });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  tapBase = `http://127.0.0.1:${server.address().port}/v2`;
});
after(() => server.close());

function depsFor(db) {
  let chain = Promise.resolve();
  const serial = (f) => { const job = chain.then(f); chain = job.catch(() => {}); return job; };
  const wrap = (f) => serial(f).catch((e) => { throw new RpcError(e.code === 'P0001' ? e.message : e.code === '42501' ? 'forbidden' : 'server'); });
  return {
    fetch: (url, init) => fetch(url, init),
    tapBase,
    appUrl: 'https://app.example.test',
    webhookUrl: 'https://project.example.test/functions/v1/pay-webhook',
    allowedOrigin: 'https://app.example.test',
    serviceRpc: (fn, args) => wrap(() => db.service(fn, args)),
    userRpc: (jwt, fn, args) => wrap(() => db.rpc(jwt, fn, args)),
    cronSecret: 'local-test-cron-secret',
    log: () => {},
  };
}
const post = (body, { jwt, headers = {} } = {}) => new Request('https://fn.example.test/', {
  method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(jwt ? { authorization: `Bearer ${jwt}` } : {}), ...headers },
});
async function call(handler, req, deps) {
  const res = await handler(req, deps);
  return { status: res.status, body: await res.json() };
}
async function signed(charge, key = KEY_P) {
  const { key: _k, ...body } = charge;
  return post(body, { headers: { hashstring: await hmacSha256Hex(key, webhookHashInput(body)) } });
}
const pRow = async (db) => (await db.admin(
  `select id, status, tap_charge_id, amount_halalas from public.platform_payments where invoice_id = $1 order by created_at desc, id`, [A_DUE]));
const invStatus = async (db) => (await db.admin(`select status from public.platform_invoices where id = $1`, [A_DUE]))[0].status;
const paidUntil = async (db) => (await db.admin(`select paid_until::text p from public.company_subscriptions where company_id = $1`, [IDS.companyA]))[0].p;

test('tap.ts: platform charges say kind platform; a fee charge never matches a platform payment and the other way round', () => {
  const ctx = { kind: 'platform', payment_id: 'p1', invoice_id: 'i1', company_id: 'c1', amount_halalas: 50000, currency: 'SAR',
    invoice_no: 1002, payer_name: 'صاحب الشركة', payer_phone: '+966500000101', live_mode: false };
  const req = chargeRequest(ctx, 'https://app.example.test/#/company/settings?pid=p1', 'https://hook.example.test');
  assert.deepEqual(req.metadata, { payment_id: 'p1', invoice_id: 'i1', company_id: 'c1', kind: 'platform' });
  assert.equal(req.description, 'Busna platform invoice P-1002');
  const charge = { id: 'chg_X12345', status: 'CAPTURED', amount: 500, currency: 'SAR', metadata: req.metadata, live_mode: false };
  assert.equal(chargeMatches(charge, ctx), null);
  assert.equal(chargeMatches({ ...charge, metadata: { ...req.metadata, kind: undefined } }, ctx), 'metadata');
  const { kind: _kind, ...feeCtx } = ctx;
  assert.equal(chargeMatches(charge, feeCtx), 'metadata', 'a platform charge never settles a fee payment');
});

test('platform pay-create: owner only, the platform key, server amount, kind metadata, billing return URL', () => withDb(async (db) => {
  const deps = depsFor(db);
  tap.calls.length = 0;
  for (const who of [IDS.ownerB, IDS.parentA1, IDS.driverA, IDS.platformAdmin]) {
    assert.deepEqual(await call(handlePayCreate, post({ kind: 'platform', invoice_id: A_DUE }, { jwt: who }), deps),
      { status: 404, body: { error: 'not_found' } }, who);
  }
  // without kind it is looked up as a parent fee invoice: not found
  assert.equal((await call(handlePayCreate, post({ invoice_id: A_DUE }, { jwt: IDS.ownerA }), deps)).status, 404);
  const r = await call(handlePayCreate, post({ kind: 'platform', invoice_id: A_DUE, amount: 1 }, { jwt: IDS.ownerA }), deps);
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body), ['url']);
  const [p] = await pRow(db);
  const sent = JSON.parse(tap.calls.find((c) => c.method === 'POST').body);
  assert.equal(tap.calls.find((c) => c.method === 'POST').auth, `Bearer ${KEY_P}`, 'the platform\'s own key');
  assert.deepEqual([sent.amount, sent.currency], [500, 'SAR']);
  assert.deepEqual(sent.metadata, { payment_id: p.id, invoice_id: A_DUE, company_id: IDS.companyA, kind: 'platform' });
  assert.equal(sent.redirect.url, `https://app.example.test/#/company/settings?pid=${p.id}`);
  const again = await call(handlePayCreate, post({ kind: 'platform', invoice_id: A_DUE }, { jwt: IDS.ownerA }), deps);
  assert.equal(again.body.url, r.body.url);
  assert.equal(tap.calls.filter((c) => c.method === 'POST').length, 1);
  // no platform key → «الدفع غير متاح»
  await db.admin(`delete from vault.secrets where name = 'tap_secret_platform'`);
  await db.admin(`update public.platform_payments set status = 'canceled' where invoice_id = $1`, [A_DUE]);
  assert.deepEqual(await call(handlePayCreate, post({ kind: 'platform', invoice_id: A_DUE }, { jwt: IDS.ownerA }), deps),
    { status: 503, body: { error: 'pay_unavailable' } });
}));

test('platform webhook: platform key signature, re-fetch, captured → invoice paid and paid_until extended; replays do nothing', () => withDb(async (db) => {
  const deps = depsFor(db);
  await call(handlePayCreate, post({ kind: 'platform', invoice_id: A_DUE }, { jwt: IDS.ownerA }), deps);
  const [p] = await pRow(db);
  const real = tap.charges.get(p.tap_charge_id);
  const claim = { ...structuredClone(real), status: 'CAPTURED' };
  // signed with a company key: refused; unsigned: refused
  assert.equal((await call(handleWebhook, await signed(claim, KEY_A), deps)).status, 401);
  assert.equal((await call(handleWebhook, post(claim), deps)).status, 401);
  // signed, but Tap still says INITIATED: nothing paid
  const r1 = await call(handleWebhook, await signed(claim), deps);
  assert.deepEqual([r1.status, r1.body.status], [200, 'pending']);
  assert.equal(await invStatus(db), 'due');

  const before = await paidUntil(db);
  real.status = 'CAPTURED';
  const r2 = await call(handleWebhook, await signed({ ...structuredClone(real), amount: 1 }), deps);
  assert.deepEqual([r2.status, r2.body.status, r2.body.changed], [200, 'captured', true]);
  assert.equal(await invStatus(db), 'paid');
  const after = await paidUntil(db);
  assert.ok(after > before);
  for (let i = 0; i < 2; i++) assert.equal((await call(handleWebhook, await signed(real), deps)).body.changed, false);
  assert.equal(await paidUntil(db), after);

  // a webhook whose metadata says "fee" is still found (fallback) and still needs the platform signature
  const disguised = { ...structuredClone(real), metadata: { ...real.metadata, kind: undefined } };
  assert.equal((await call(handleWebhook, await signed(disguised, KEY_A), deps)).status, 401);
}));

test('platform webhook: a re-fetched charge without kind, with another amount or of live mode is refused', () => withDb(async (db) => {
  const deps = depsFor(db);
  await call(handlePayCreate, post({ kind: 'platform', invoice_id: A_DUE }, { jwt: IDS.ownerA }), deps);
  const [p] = await pRow(db);
  const real = tap.charges.get(p.tap_charge_id);
  real.status = 'CAPTURED';
  real.metadata = { payment_id: p.id, invoice_id: A_DUE, company_id: IDS.companyA };   // no kind
  assert.deepEqual(await call(handleWebhook, await signed(real), deps), { status: 409, body: { ok: false, error: 'charge_mismatch' } });
  real.metadata.kind = 'platform';
  real.amount = 1;
  assert.equal((await call(handleWebhook, await signed(real), deps)).status, 409);
  real.amount = 500;
  real.live_mode = true;                                     // the platform account is in test mode locally
  assert.equal((await call(handleWebhook, await signed(real), deps)).status, 409);
  assert.equal(await invStatus(db), 'due');
  assert.equal((await pRow(db))[0].status, 'pending');
}));

test('platform pay-status and reconcile: owner only; a lost capture is settled from Tap with the platform key', () => withDb(async (db) => {
  const deps = depsFor(db);
  await call(handlePayCreate, post({ kind: 'platform', invoice_id: A_DUE }, { jwt: IDS.ownerA }), deps);
  const [p] = await pRow(db);
  for (const who of [IDS.ownerB, IDS.parentA1, IDS.platformAdmin]) {
    assert.equal((await call(handlePayStatus, post({ kind: 'platform', payment_id: p.id }, { jwt: who }), deps)).status, 404);
  }
  const st = await call(handlePayStatus, post({ kind: 'platform', payment_id: p.id }, { jwt: IDS.ownerA }), deps);
  assert.deepEqual([st.status, st.body.status, st.body.kind], [200, 'pending', 'platform']);

  tap.charges.get(p.tap_charge_id).status = 'CAPTURED';   // paid, the webhook never came
  await db.admin(`update public.platform_payments set updated_at = now() - interval '6 minutes' where id = $1`, [p.id]);
  tap.calls.length = 0;
  const r = await call(handlePayReconcile, post({}, { jwt: 'local-test-cron-secret' }), deps);
  assert.deepEqual([r.status, r.body.checked, r.body.changed, r.body.errors], [200, 1, 1, 0]);
  assert.ok(tap.calls.every((c) => c.auth === `Bearer ${KEY_P}`));
  assert.equal(await invStatus(db), 'paid');
  const done = await call(handlePayStatus, post({ kind: 'platform', payment_id: p.id }, { jwt: IDS.ownerA }), deps);
  assert.deepEqual([done.body.status, done.body.invoice_status], ['captured', 'paid']);
}));
