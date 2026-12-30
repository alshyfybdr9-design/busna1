// Stage 4: the payment edge functions (supabase/functions/_shared/handlers.ts + tap.ts), run in Node
// against the local database (as service_role / as the parent, like PostgREST) and a MOCK Tap API
// served on 127.0.0.1. No real Tap call, no real key: the Vault entries are the seed's local fakes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { withDb, IDS } from './helpers.mjs';
import { handlePayCreate, handleWebhook, handlePayStatus, handlePayReconcile, RpcError } from '../../supabase/functions/_shared/handlers.ts';
import { webhookHashInput, hmacSha256Hex, safeEqualHex, toHalalas, tapAmount, isTapPayUrl, chargeRequest }
  from '../../supabase/functions/_shared/tap.ts';

const KEY_A = 'local-fake-tap-key-company-a';

// ------------------------------------------------------------------ mock Tap
const tap = { charges: new Map(), calls: [], n: 0, down: false };
let server;
let tapBase;
before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      tap.calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw });
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.headers.authorization !== `Bearer ${KEY_A}`) return send(401, { errors: [{ code: '1111' }] });
      if (req.method === 'POST' && req.url === '/v2/charges') {
        const b = JSON.parse(raw);
        const id = `chg_MOCK${String(++tap.n).padStart(6, '0')}`;
        const c = { id, status: 'INITIATED', amount: b.amount, currency: b.currency, metadata: b.metadata,
          reference: { transaction: b.reference.transaction, order: b.reference.order, gateway: '', payment: '' },
          transaction: { url: `https://checkout.tap.company/mock/${id}`, created: String(1767000000000 + tap.n) } };
        tap.charges.set(id, c);
        return send(200, c);
      }
      const m = /^\/v2\/charges\/(chg_\w+)$/.exec(req.url);
      if (req.method === 'GET' && m && tap.charges.has(m[1])) return send(200, tap.charges.get(m[1]));
      return send(404, { errors: [{ code: '404' }] });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  tapBase = `http://127.0.0.1:${server.address().port}/v2`;
});
after(() => server.close());

function depsFor(db) {
  // one database connection: run the calls one at a time (like separate PostgREST requests would)
  let chain = Promise.resolve();
  const serial = (f) => { const job = chain.then(f); chain = job.catch(() => {}); return job; };
  const wrap = (f) => serial(f).catch((e) => { throw new RpcError(e.code === 'P0001' ? e.message : e.code === '42501' ? 'forbidden' : 'server'); });
  return {
    fetch: (url, init) => (tap.down ? Promise.reject(new Error('down')) : fetch(url, init)),
    tapBase,
    appUrl: 'https://app.example.test',
    webhookUrl: 'https://project.example.test/functions/v1/pay-webhook',
    allowedOrigin: 'https://app.example.test',
    serviceRpc: (fn, args) => wrap(() => db.service(fn, args)),
    userRpc: (jwt, fn, args) => wrap(() => db.rpc(jwt, fn, args)),   // the "JWT" here is the user id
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
async function signedWebhook(charge, key = KEY_A) {
  return post(charge, { headers: { hashstring: await hmacSha256Hex(key, webhookHashInput(charge)) } });
}
const payRow = async (db, invoice) => (await db.admin(
  `select id, status, tap_charge_id, amount_halalas from public.payments where invoice_id = $1 order by created_at desc, id`, [invoice]));
const invStatus = async (db, invoice) => (await db.admin(`select status from public.fee_invoices where id = $1`, [invoice]))[0].status;

// ------------------------------------------------------------------ pure parts
test('tap.ts: amounts, signature string, constant-time compare, Tap URLs, no child name sent', () => {
  assert.equal(toHalalas('350.00'), 35000);
  assert.equal(toHalalas(0.1 + 0.2), 30);
  assert.equal(tapAmount(35000), '350.00');
  assert.throws(() => tapAmount(0));
  assert.equal(webhookHashInput({ id: 'chg_X1234', amount: 350, currency: 'SAR', status: 'CAPTURED',
    reference: { gateway: 'G1', payment: 'P1' }, transaction: { created: '1700' } }),
  'x_idchg_X1234x_amount350.00x_currencySARx_gateway_referenceG1x_payment_referenceP1x_statusCAPTUREDx_created1700');
  assert.ok(safeEqualHex('ab12', 'AB12'));
  assert.ok(!safeEqualHex('ab12', 'ab13'));
  assert.ok(!safeEqualHex('ab12', 'ab1'));
  assert.ok(isTapPayUrl('https://checkout.tap.company/x'));
  for (const u of ['http://checkout.tap.company/x', 'https://tap.company.evil.test/x', 'https://eviltap.company.test', 'javascript:alert(1)', undefined]) {
    assert.ok(!isTapPayUrl(u), String(u));
  }
  const body = chargeRequest({ payment_id: 'p', invoice_id: 'i', company_id: 'c', amount_halalas: 35000, currency: 'SAR',
    status: 'pending', tap_charge_id: null, invoice_no: 1003, payer_name: 'أبو سارة', payer_phone: '+966500000105' }, 'https://r', 'https://w');
  assert.deepEqual([body.amount, body.currency, body.metadata, body.customer.phone], [350, 'SAR', { payment_id: 'p', invoice_id: 'i', company_id: 'c' },
    { country_code: '966', number: '500000105' }]);
  assert.equal(body.description, 'Busna invoice 1003');
});

// ------------------------------------------------------------------ pay-create
test('pay-create: server amount and metadata, the company\'s own key, one charge per open payment, only the URL back', () => withDb(async (db) => {
  const deps = depsFor(db);
  tap.calls.length = 0;
  const r = await call(handlePayCreate, post({ invoice_id: IDS.invSaraJan, amount: 1 }, { jwt: IDS.parentA1 }), deps);
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body), ['url']);
  assert.ok(isTapPayUrl(r.body.url));
  const [p] = await payRow(db, IDS.invSaraJan);
  assert.equal(p.status, 'pending');
  assert.match(p.tap_charge_id, /^chg_MOCK/);
  const sent = JSON.parse(tap.calls.find((c) => c.method === 'POST').body);
  assert.equal(tap.calls[0].auth, `Bearer ${KEY_A}`);
  assert.deepEqual([sent.amount, sent.currency], [350, 'SAR'], 'the client\'s amount is ignored');
  assert.deepEqual(sent.metadata, { payment_id: p.id, invoice_id: IDS.invSaraJan, company_id: IDS.companyA });
  assert.equal(sent.redirect.url, `https://app.example.test/#/pay/return?pid=${p.id}`);
  assert.ok(!JSON.stringify(sent).includes('سارة') || sent.customer.first_name === 'أبو سارة', 'only the payer\'s own name');
  assert.ok(!sent.description.includes('سارة'));
  // pressing pay again continues the same Tap page
  const again = await call(handlePayCreate, post({ invoice_id: IDS.invSaraJan }, { jwt: IDS.parentA1 }), deps);
  assert.equal(again.body.url, r.body.url);
  assert.equal(tap.calls.filter((c) => c.method === 'POST').length, 1);
  assert.equal((await payRow(db, IDS.invSaraJan)).length, 1);

  assert.deepEqual(await call(handlePayCreate, post({ invoice_id: IDS.invSaraJan }, { jwt: IDS.parentA2 }), deps), { status: 404, body: { error: 'not_found' } });
  assert.deepEqual(await call(handlePayCreate, post({ invoice_id: IDS.invSaraJan }), deps), { status: 401, body: { error: 'session_expired' } });
  assert.deepEqual(await call(handlePayCreate, post({ invoice_id: IDS.invSaraDec }, { jwt: IDS.parentA1 }), deps),
    { status: 409, body: { error: 'invoice_not_payable' } });
  assert.equal((await call(handlePayCreate, post({ invoice_id: 'x' }, { jwt: IDS.parentA1 }), deps)).status, 400);
  // company B has no key here: «الدفع غير متاح»
  await db.admin(`delete from vault.secrets where name like 'tap_secret_b%'`);
  assert.deepEqual(await call(handlePayCreate, post({ invoice_id: IDS.invYousefJan }, { jwt: IDS.parentB1 }), deps),
    { status: 503, body: { error: 'pay_unavailable' } });
  tap.down = true;
  try {
    assert.deepEqual(await call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps),
      { status: 503, body: { error: 'pay_unavailable' } });
  } finally { tap.down = false; }
}));

// ------------------------------------------------------------------ pay-webhook
test('pay-webhook: bad signature rejected; body status and amount ignored (re-fetch); replays change nothing', () => withDb(async (db) => {
  const deps = depsFor(db);
  await call(handlePayCreate, post({ invoice_id: IDS.invSaraJan }, { jwt: IDS.parentA1 }), deps);
  const [p] = await payRow(db, IDS.invSaraJan);
  const real = tap.charges.get(p.tap_charge_id);
  const claim = { ...structuredClone(real), status: 'CAPTURED' };

  // 1. wrong key / tampered after signing / no header
  assert.equal((await call(handleWebhook, await signedWebhook(claim, 'not-the-key'), deps)).status, 401);
  const tampered = await signedWebhook(claim);
  const tb = { ...claim, amount: 1 };
  assert.equal((await call(handleWebhook, new Request(tampered.url, { method: 'POST', headers: tampered.headers, body: JSON.stringify(tb) }), deps)).status, 401);
  assert.equal((await call(handleWebhook, post(claim), deps)).status, 401);
  assert.equal(await invStatus(db, IDS.invSaraJan), 'due');

  // 2. correctly signed "CAPTURED" while Tap itself still says INITIATED: nothing is paid
  const r1 = await call(handleWebhook, await signedWebhook(claim), deps);
  assert.deepEqual([r1.status, r1.body.status, r1.body.changed], [200, 'pending', false]);
  assert.equal(await invStatus(db, IDS.invSaraJan), 'due');

  // 3. Tap captures. A signed body with another amount: the amount used is Tap's (350.00), not the body's
  real.status = 'CAPTURED';
  real.reference.payment = 'PAYREF1';
  const lowBall = { ...structuredClone(real), amount: 1 };
  const r2 = await call(handleWebhook, await signedWebhook(lowBall), deps);
  assert.deepEqual([r2.status, r2.body.status, r2.body.changed], [200, 'captured', true]);
  assert.equal(await invStatus(db, IDS.invSaraJan), 'paid');
  const [pp] = await db.admin(`select status, amount_halalas, tap_reference from public.payments where id = $1`, [p.id]);
  assert.deepEqual(pp, { status: 'captured', amount_halalas: 35000, tap_reference: 'PAYREF1' });

  // 4. replays
  for (let i = 0; i < 3; i++) {
    const r = await call(handleWebhook, await signedWebhook(real), deps);
    assert.deepEqual([r.status, r.body.changed], [200, false]);
  }
  assert.equal((await db.admin(`select count(*)::int n from public.notifications where kind = 'payment_confirmed'`))[0].n, 1);
  // a charge we do not know: acknowledged and ignored
  const stray = { ...structuredClone(real), id: 'chg_UNKNOWN0001', metadata: {} };
  assert.deepEqual(await call(handleWebhook, await signedWebhook(stray), deps), { status: 200, body: { ok: true, ignored: true } });
}));

test('pay-webhook: a charge whose fetched amount or metadata does not match is refused', () => withDb(async (db) => {
  const deps = depsFor(db);
  await call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps);
  const [p] = await payRow(db, IDS.invOmarJan);
  const real = tap.charges.get(p.tap_charge_id);
  real.status = 'CAPTURED';
  real.amount = 1;                 // Tap says it captured 1.00 SAR only
  const r = await call(handleWebhook, await signedWebhook(real), deps);
  assert.deepEqual(r, { status: 409, body: { ok: false, error: 'charge_mismatch' } });
  real.amount = 350;
  real.metadata = { ...real.metadata, invoice_id: IDS.invSaraJan };   // a charge made for another invoice
  assert.equal((await call(handleWebhook, await signedWebhook(real), deps)).status, 409);
  assert.equal(await invStatus(db, IDS.invOmarJan), 'due');
  assert.equal((await payRow(db, IDS.invOmarJan))[0].status, 'pending');
}));

// ------------------------------------------------------------------ pay-status
test('pay-status: owner of the payment only; settles from Tap when the webhook is late; a failure allows a new try', () => withDb(async (db) => {
  const deps = depsFor(db);
  const first = await call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps);
  const [p] = await payRow(db, IDS.invOmarJan);
  const st0 = await call(handlePayStatus, post({ payment_id: p.id }, { jwt: IDS.parentA1 }), deps);
  assert.deepEqual([st0.status, st0.body.status], [200, 'pending']);
  assert.deepEqual(await call(handlePayStatus, post({ payment_id: p.id }, { jwt: IDS.parentA2 }), deps), { status: 404, body: { error: 'not_found' } });

  // P4-5: asking again at once does not reach Tap (at most every 10 s per payment)
  tap.charges.get(p.tap_charge_id).status = 'DECLINED';
  const before = tap.calls.length;
  assert.equal((await call(handlePayStatus, post({ payment_id: p.id }, { jwt: IDS.parentA1 }), deps)).body.status, 'pending');
  assert.equal(tap.calls.length, before);
  const tenSeconds = () => db.admin(`delete from app.rate_limits where key like 'pay_refetch:%'`);
  // the card is declined; the parent comes back (10 s later) before the webhook
  await tenSeconds();
  const st1 = await call(handlePayStatus, post({ payment_id: p.id }, { jwt: IDS.parentA1 }), deps);
  assert.deepEqual([st1.body.status, st1.body.invoice_status], ['failed', 'due']);
  // «حاول مرة ثانية»: a new payment and a new Tap page
  const second = await call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps);
  assert.notEqual(second.body.url, first.body.url);
  const rows = await payRow(db, IDS.invOmarJan);
  assert.equal(rows.length, 2);
  const p2 = rows.find((x) => x.status === 'pending');
  tap.charges.get(p2.tap_charge_id).status = 'CAPTURED';
  await tenSeconds();
  const st2 = await call(handlePayStatus, post({ payment_id: p2.id }, { jwt: IDS.parentA1 }), deps);
  assert.deepEqual([st2.body.status, st2.body.invoice_status], ['captured', 'paid']);
  assert.ok(st2.body.reference);
  // Tap down: the page still gets our own state
  tap.down = true;
  try {
    assert.equal((await call(handlePayStatus, post({ payment_id: p2.id }, { jwt: IDS.parentA1 }), deps)).body.status, 'captured');
  } finally { tap.down = false; }
  // pay again on the paid invoice
  assert.deepEqual(await call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps),
    { status: 409, body: { error: 'invoice_not_payable' } });
}));

// ------------------------------------------------------------------ round 3 (docs/security.md P4-x)
test('P4-1/P4-3: concurrent pay-create gives one page; after a discount Tap is opened for the NEW amount', () => withDb(async (db) => {
  const deps = depsFor(db);
  const [a, b] = await Promise.all([
    call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps),
    call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps),
  ]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(a.body.url, b.body.url, 'two Tap pages for one payment');
  const rows = await payRow(db, IDS.invOmarJan);
  assert.equal(rows.length, 1);
  // the parent leaves; 40 min later the owner gives a discount; the next tap opens 300 SAR, never 350
  await db.admin(`update public.payments set updated_at = now() - interval '40 minutes', created_at = now() - interval '40 minutes' where invoice_id = $1`, [IDS.invOmarJan]);
  await db.rpc(IDS.ownerA, 'discount_invoice', { p_invoice: IDS.invOmarJan, p_discount_halalas: 5000, p_reason: 'خصم الإخوان' });
  const c = await call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps);
  assert.equal(c.status, 200);
  assert.equal(tap.charges.get(c.body.url.split('/').pop()).amount, 300);
  // the old page is paid after all (350): kept as refund_due, the invoice stays due, nobody is blocked
  const old = rows[0];
  tap.charges.get(old.tap_charge_id).status = 'CAPTURED';
  const sweep = { ...deps, cronSecret: 'local-test-cron-secret' };
  const r = await call(handlePayReconcile, post({}, { jwt: 'local-test-cron-secret' }), sweep);
  assert.equal(r.status, 200);
  assert.ok(r.body.checked >= 1 && r.body.changed >= 1, JSON.stringify(r.body));
  const after = await payRow(db, IDS.invOmarJan);
  assert.equal(after.find((x) => x.id === old.id).status, 'refund_due');
  assert.equal(await invStatus(db, IDS.invOmarJan), 'due');
  assert.equal((await db.rpc(IDS.ownerA, 'owner_invoice', { p_invoice: IDS.invOmarJan })).needs_refund, true);
}));

test('P4-4/P4-7: reconcile needs the cron secret; expires payments that never reached Tap; settles lost captures', () => withDb(async (db) => {
  const deps = { ...depsFor(db), cronSecret: 'local-test-cron-secret' };
  for (const auth of [null, 'wrong', 'local-test-cron-secre']) {
    assert.equal((await call(handlePayReconcile, post({}, { jwt: auth }), deps)).status, 401);
  }
  assert.equal((await call(handlePayReconcile, post({}, { jwt: 'x' }), { ...deps, cronSecret: undefined })).status, 401);
  // a payment that never got a charge (app closed): after 10 min it no longer blocks the co-guardian ...
  const p1 = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan });
  await db.admin(`insert into public.student_guardians(company_id, student_id, guardian_id, relation)
                  select $1, $2, g.id, 'mother' from public.guardians g where g.user_id = $3`, [IDS.companyA, IDS.sara, IDS.parentA2]);
  await assert.rejects(db.rpc(IDS.parentA2, 'create_payment', { p_invoice: IDS.invSaraJan }), (e) => /payment_pending/.test(e.message));
  await db.admin(`update public.payments set created_at = now() - interval '31 minutes' where id = $1`, [p1]);
  const mom = await db.rpc(IDS.parentA2, 'create_payment', { p_invoice: IDS.invSaraJan });
  assert.notEqual(mom, p1);
  // ... and the sweep expires it (audited)
  const page = await call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps);
  const lost = (await payRow(db, IDS.invOmarJan))[0];
  tap.charges.get(lost.tap_charge_id).status = 'CAPTURED';   // paid, but the webhook never came
  await db.admin(`update public.payments set updated_at = now() - interval '6 minutes' where id = $1`, [lost.id]);
  const r = await call(handlePayReconcile, post({}, { jwt: 'local-test-cron-secret' }), deps);
  assert.deepEqual([r.body.expired, r.body.checked, r.body.changed], [1, 1, 1]);
  assert.equal((await db.admin(`select status from public.payments where id = $1`, [p1]))[0].status, 'canceled');
  assert.equal((await db.admin(`select count(*)::int n from public.audit_log where action = 'payment.expired' and entity_id = $1`, [p1]))[0].n, 1);
  assert.equal(await invStatus(db, IDS.invOmarJan), 'paid');
  assert.ok(page.body.url);
  // nothing left: a second sweep checks nothing (each payment at most every 10 min)
  const again = await call(handlePayReconcile, post({}, { jwt: 'local-test-cron-secret' }), deps);
  assert.deepEqual([again.body.expired, again.body.checked], [0, 0]);
  // clients cannot run the sweep or claim a payment
  for (const fn of ['pay_due_rechecks', 'pay_claim_charge']) {
    await assert.rejects(db.rpc(IDS.parentA1, fn, fn === 'pay_claim_charge' ? { p_payment: mom } : {}), (e) => e.code === '42501');
  }
}));

test('P4-6: a charge of the other Tap mode is refused; a key of the other mode is not used', () => withDb(async (db) => {
  const deps = depsFor(db);
  const page = await call(handlePayCreate, post({ invoice_id: IDS.invOmarJan }, { jwt: IDS.parentA1 }), deps);
  const [p] = await payRow(db, IDS.invOmarJan);
  const ch = tap.charges.get(p.tap_charge_id);
  Object.assign(ch, { status: 'CAPTURED', live_mode: true });     // the seed company takes TEST charges
  const st = await call(handlePayStatus, post({ payment_id: p.id }, { jwt: IDS.parentA1 }), deps);
  assert.equal(st.body.status, 'pending');
  assert.equal(await invStatus(db, IDS.invOmarJan), 'due');
  assert.equal((await db.admin(`select count(*)::int n from public.audit_log where action = 'payment.mismatch' and entity_id = $1`, [p.id]))[0].n, 1);
  ch.live_mode = false;
  await db.admin(`delete from app.rate_limits where key like 'pay_refetch:%'`);
  assert.equal((await call(handlePayStatus, post({ payment_id: p.id }, { jwt: IDS.parentA1 }), deps)).body.status, 'captured');
  assert.ok(page.body.url);
  // a live company with a test key: pay_unavailable, and Tap is never called
  await db.admin(`update public.companies set tap_live_mode = true where id = $1`, [IDS.companyA]);
  await db.admin(`update vault.secrets set secret = 'sk_test_localfakeonly' where name = $1`, [`tap_secret_${IDS.companyA}`]);
  const n = tap.calls.length;
  assert.deepEqual(await call(handlePayCreate, post({ invoice_id: IDS.invSaraJan }, { jwt: IDS.parentA1 }), deps),
    { status: 503, body: { error: 'pay_unavailable' } });
  assert.equal(tap.calls.length, n);
}));
