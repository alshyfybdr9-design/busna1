// Stage 4 edge functions (supabase/functions/_shared/{handlers,tap}.ts), run in Node with NO network:
// Tap is an in-memory fake passed as deps.fetch, and the "PostgREST" calls run as service_role / as
// the parent inside one rolled-back transaction. Keys are made-up test strings set in the local Vault
// inside that transaction (never real keys).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, dbReachable } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';
import { handlePayCreate, handleWebhook, handlePayStatus, handlePayReconcile, RpcError } from '../../supabase/functions/_shared/handlers.ts';
import { webhookHashInput, hmacSha256Hex, safeEqualHex, chargeMatches, isTapPayUrl } from '../../supabase/functions/_shared/tap.ts';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

const APP = 'https://app.busna.test';
const CRON = 'test-only-cron-secret-0123456789abcdef';
const KEYS = { A: 'test-only-key-company-A-not-real', B: 'test-only-key-company-B-not-real' };

/** In-memory Tap: each charge belongs to the account (key) that created it. */
function fakeTap() {
  const tap = { charges: new Map(), calls: [], n: 0, down: false, urlFor: (id) => `https://checkout.tap.company/v2/${id}` };
  tap.fetch = async (url, init = {}) => {
    if (tap.down) throw new Error('network down');
    const key = (init.headers?.Authorization || '').replace(/^Bearer /, '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    tap.calls.push({ method: init.method, url, key, body });
    const send = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    const path = new URL(url).pathname;
    if (init.method === 'POST' && path.endsWith('/charges')) {
      const id = `chg_TS${String(++tap.n).padStart(8, '0')}`;
      const ch = { id, status: 'INITIATED', live_mode: true, amount: body.amount, currency: body.currency, metadata: body.metadata,
        reference: { gateway: '', payment: '' }, transaction: { url: tap.urlFor(id), created: String(1767000000000 + tap.n) }, _key: key };
      tap.charges.set(id, ch);
      return send(200, ch);
    }
    const m = /\/charges\/(chg_\w+)$/.exec(path);
    const ch = m && tap.charges.get(m[1]);
    if (init.method === 'GET' && ch && ch._key === key) return send(200, ch);
    return send(404, { errors: [{ code: '404', description: 'not found' }] });
  };
  /** A charge made directly in some Tap account (e.g. by another company's owner). */
  tap.make = (key, fields) => { const id = `chg_TS${String(++tap.n).padStart(8, '0')}`; const ch = { id, status: 'CAPTURED', live_mode: true, reference: {}, transaction: { created: '1' }, ...fields, _key: key }; tap.charges.set(id, ch); return ch; };
  return tap;
}

/** deps for the handlers: RPCs run in this transaction (one at a time), Tap is fake, logs are captured. */
function depsFor(c, tap, logs) {
  let chain = Promise.resolve();
  let n = 0;
  const run = (role, uid, fn, args) => {
    const job = chain.then(async () => {
      const sp = `rpc${++n}`;
      await c.query(`savepoint ${sp}`);
      try {
        await asAdmin(c);
        await actAs(c, uid, role);
        const keys = Object.keys(args);
        const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
        const r = await c.query(sql, keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k])));
        await c.query(`release savepoint ${sp}`);
        await asAdmin(c);
        return r.rows[0].r;
      } catch (e) {
        await c.query(`rollback to savepoint ${sp}`);
        await asAdmin(c);
        throw new RpcError(e.code === 'P0001' ? e.message : e.code === '42501' ? 'forbidden' : 'server');
      }
    });
    chain = job.catch(() => {});
    return job;
  };
  return {
    fetch: tap.fetch,
    tapBase: 'https://api.tap.company/v2',
    appUrl: APP,
    webhookUrl: 'https://project.supabase.test/functions/v1/pay-webhook',
    allowedOrigin: APP,
    serviceRpc: (fn, args) => run('service_role', null, fn, args),
    userRpc: (jwt, fn, args) => run('authenticated', jwt, fn, args),   // the "JWT" is the user id here
    log: (event, data) => logs.push(JSON.stringify({ event, ...(data || {}) })),
    cronSecret: CRON,
    sleep: async () => {},
  };
}

async function setup(c) {
  const { A, B } = await twoCompanies(c);
  await c.query(`insert into vault.secrets(name, secret, description) values ($1,$2,'test'), ($3,$4,'test')`,
    [`tap_secret_${A.id}`, KEYS.A, `tap_secret_${B.id}`, KEYS.B]);
  const inv = async (co, amount = 35000) => (await c.query(
    `insert into public.fee_invoices(company_id, student_id, title, amount_halalas, subtotal_halalas, period)
     values ($1,$2,'رسوم النقل',$3,$3,'يناير 2027') returning id`, [co.id, co.student, amount])).rows[0].id;
  return { A, B, inv };
}

const req = (body, { jwt, headers = {}, method = 'POST' } = {}) => new Request('https://fn.supabase.test/', {
  method, body: method === 'POST' ? JSON.stringify(body) : undefined,
  headers: { 'content-type': 'application/json', origin: 'https://evil.test', ...(jwt ? { authorization: `Bearer ${jwt}` } : {}), ...headers },
});
async function call(handler, r, deps) {
  const res = await handler(r, deps);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text, headers: res.headers };
}
const signed = async (charge, key) => req(charge, { headers: { hashstring: await hmacSha256Hex(key, webhookHashInput(charge)) } });
const payment = async (c, invoice) => (await c.query(
  `select id, status, tap_charge_id, amount_halalas, needs_refund from public.payments where invoice_id=$1 order by created_at desc`, [invoice])).rows;
const invStatus = async (c, invoice) => (await c.query(`select status from public.fee_invoices where id=$1`, [invoice])).rows[0].status;

// ------------------------------------------------------------------------------ pay-create
t('pay-create: amount, currency, metadata and return URL come from the server, not the request; only the Tap URL is returned', async () => {
  await tx(async (c) => {
    const { A, inv } = await setup(c);
    const tap = fakeTap(); const logs = []; const deps = depsFor(c, tap, logs);
    const invoice = await inv(A, 42050);
    const r = await call(handlePayCreate, req({ invoice_id: invoice, amount: 1, currency: 'KWD', metadata: { payment_id: 'x' },
      redirect: 'https://evil.test/steal', post: 'https://evil.test/hook' }, { jwt: A.parent }), deps);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(Object.keys(r.body), ['url']);
    assert.ok(isTapPayUrl(r.body.url));
    const create = tap.calls.find((x) => x.method === 'POST');
    assert.equal(create.key, KEYS.A, 'charge not opened with the company\'s own key');
    assert.equal(create.body.amount, 420.5);
    assert.equal(create.body.currency, 'SAR');
    const [p] = await payment(c, invoice);
    assert.deepEqual(create.body.metadata, { payment_id: p.id, invoice_id: invoice, company_id: A.id });
    assert.equal(create.body.redirect.url, `${APP}/#/pay/return?pid=${p.id}`, 'return URL not fixed by the server (open redirect)');
    assert.equal(create.body.post.url, deps.webhookUrl);
    assert.doesNotMatch(JSON.stringify(create.body), /طفل|ربو/, 'child data sent to Tap');
    assert.equal(r.headers.get('access-control-allow-origin'), APP, 'CORS reflects the caller origin');
    assert.equal(p.tap_charge_id, create.body && [...tap.charges.keys()][0]);
  });
});

t('pay-create: refuses no JWT, wrong method, bad ids, another family\'s invoice and a paid invoice', async () => {
  await tx(async (c) => {
    const { A, B, inv } = await setup(c);
    const tap = fakeTap(); const deps = depsFor(c, tap, []);
    const invoice = await inv(A);
    assert.equal((await call(handlePayCreate, req({ invoice_id: invoice }), deps)).status, 401);
    assert.equal((await call(handlePayCreate, req(null, { jwt: A.parent, method: 'GET' }), deps)).status, 405);
    assert.equal((await call(handlePayCreate, req({ invoice_id: "x' or 1=1" }, { jwt: A.parent }), deps)).status, 400);
    for (const who of [A.parent2, B.parent, A.owner, A.driver]) {
      const r = await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: who }), deps);
      assert.equal(r.status, 404, `${who}: ${r.text}`);
    }
    await c.query(`update public.fee_invoices set status='paid' where id=$1`, [invoice]);
    assert.equal((await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps)).body.error, 'invoice_not_payable');
    assert.equal(tap.calls.length, 0, 'Tap was called for a refused request');
  });
});

t('pay-create race: two simultaneous taps give one payment and one Tap page', async () => {
  await tx(async (c) => {
    const { A, inv } = await setup(c);
    const tap = fakeTap(); const deps = depsFor(c, tap, []);
    const invoice = await inv(A);
    const [r1, r2] = await Promise.all([
      call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps),
      call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps),
    ]);
    const rows = await payment(c, invoice);
    assert.equal(rows.length, 1, 'two payments for one invoice');
    const urls = [r1, r2].filter((r) => r.status === 200).map((r) => r.body.url);
    assert.ok(urls.length >= 1);
    assert.ok(urls.every((u) => u.endsWith(rows[0].tap_charge_id)), `a page for an unattached charge was returned: ${urls}`);
    // a third tap continues the same Tap page instead of opening another
    const r3 = await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps);
    assert.ok(r3.body.url.endsWith(rows[0].tap_charge_id));
  });
});

t('pay-create: a Tap answer with a non-Tap page URL is never forwarded (open redirect)', async () => {
  for (const bad of ['https://evil.test/tap.company', 'https://tap.company.evil.test/x', 'http://checkout.tap.company/x', 'javascript:alert(1)//tap.company']) {
    await tx(async (c) => {
      const { A, inv } = await setup(c);
      const tap = fakeTap(); tap.urlFor = () => bad;
      const r = await call(handlePayCreate, req({ invoice_id: await inv(A) }, { jwt: A.parent }), depsFor(c, tap, []));
      assert.equal(r.status, 503, `${bad} -> ${r.text}`);
      assert.ok(!r.text.includes(bad));
    });
  }
});

t('pay-create after an owner discount opens Tap for the NEW amount (not the old open payment\'s)', async () => {
  await tx(async (c) => {
    const { A, inv } = await setup(c);
    const tap = fakeTap(); const deps = depsFor(c, tap, []);
    const invoice = await inv(A);
    await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps);   // parent opens Tap, leaves
    await c.query(`update public.payments set updated_at = now() - interval '40 minutes' where invoice_id=$1`, [invoice]);
    await asAdmin(c); await actAs(c, A.owner);
    await c.query(`select public.discount_invoice($1, 5000, 'خصم الأخ الثاني')`, [invoice]);
    await asAdmin(c);
    const r = await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps);
    const id = r.body?.url?.split('/').pop();
    const amount = tap.charges.get(id)?.amount;
    assert.equal(amount, 300, `Tap page asks ${amount} SAR for an invoice of 300 SAR`);
  });
});

// ------------------------------------------------------------------------------ pay-webhook
t('pay-webhook: unsigned, forged and other-company-signed webhooks are refused and change nothing', async () => {
  await tx(async (c) => {
    const { A, inv } = await setup(c);
    const tap = fakeTap(); const logs = []; const deps = depsFor(c, tap, logs);
    const invoice = await inv(A);
    const page = await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps);
    const id = page.body.url.split('/').pop();
    const body = { ...tap.charges.get(id), status: 'CAPTURED' };
    delete body._key;
    assert.equal((await call(handleWebhook, req(body), deps)).status, 401, 'unsigned webhook accepted');
    assert.equal((await call(handleWebhook, req(body, { headers: { hashstring: 'a'.repeat(64) } }), deps)).status, 401);
    assert.equal((await call(handleWebhook, await signed(body, KEYS.B), deps)).status, 401, 'signed with another company\'s key');
    assert.equal((await call(handleWebhook, await signed({ ...body, amount: 0.01 }, KEYS.A).then((r) => new Request(r, { body: JSON.stringify(body) })), deps)).status, 401,
      'signature over other values accepted');
    assert.equal((await payment(c, invoice))[0].status, 'pending');
    assert.equal(await invStatus(c, invoice), 'due');
    assert.ok(logs.some((l) => l.includes('webhook_bad_signature')));
  });
});

t('pay-webhook: a valid signature is only a hint: the re-fetched charge decides; replays change nothing', async () => {
  await tx(async (c) => {
    const { A, inv } = await setup(c);
    const tap = fakeTap(); const deps = depsFor(c, tap, []);
    const invoice = await inv(A);
    const page = await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps);
    const id = page.body.url.split('/').pop();
    // body says CAPTURED (correctly signed, e.g. replayed from another charge state) but Tap says INITIATED
    const lie = { ...tap.charges.get(id), status: 'CAPTURED' }; delete lie._key;
    const r1 = await call(handleWebhook, await signed(lie, KEYS.A), deps);
    assert.equal(r1.status, 200);
    assert.equal(await invStatus(c, invoice), 'due', 'paid from the webhook body without re-fetching');
    // Tap really captures; the webhook arrives twice
    tap.charges.get(id).status = 'CAPTURED';
    const real = { ...tap.charges.get(id) }; delete real._key;
    const w1 = await call(handleWebhook, await signed(real, KEYS.A), deps);
    const w2 = await call(handleWebhook, await signed(real, KEYS.A), deps);
    assert.deepEqual([w1.body.changed, w2.body.changed], [true, false]);
    assert.equal(await invStatus(c, invoice), 'paid');
    assert.equal((await c.query(`select count(*)::int n from public.audit_log where action='payment.captured' and entity_id=$1`, [(await payment(c, invoice))[0].id])).rows[0].n, 1);
  });
});

t('pay-webhook: a charge from ANOTHER company\'s Tap account naming our payment in metadata cannot pay it', async () => {
  await tx(async (c) => {
    const { A, inv } = await setup(c);
    const tap = fakeTap(); const deps = depsFor(c, tap, []);
    const invoice = await inv(A);
    // the parent pressed pay (payment exists, Tap charge not attached yet: the attach race window)
    await asAdmin(c); await actAs(c, A.parent);
    const pid = (await c.query(`select public.create_payment($1) id`, [invoice])).rows[0].id;
    await asAdmin(c);
    // company B's owner makes a cheap charge in B's own Tap account and points it at A's payment
    const forged = tap.make(KEYS.B, { amount: 350, currency: 'SAR', metadata: { payment_id: pid, invoice_id: invoice, company_id: A.id } });
    const body = { ...forged }; delete body._key;
    const r = await call(handleWebhook, await signed(body, KEYS.B), deps);
    assert.notEqual(r.body?.changed, true);
    assert.equal(await invStatus(c, invoice), 'due');
    assert.equal((await payment(c, invoice))[0].tap_charge_id, null, 'a foreign charge was attached to our payment');
  });
});

t('pay-webhook: unknown charges are ignored without touching Vault; malformed bodies are refused', async () => {
  await tx(async (c) => {
    const { A } = await setup(c);
    const tap = fakeTap(); const deps = depsFor(c, tap, []);
    const r = await call(handleWebhook, req({ id: 'chg_UNKNOWN00001', status: 'CAPTURED', metadata: { payment_id: A.id } }), deps);
    assert.equal(r.status, 200);
    assert.equal(r.body.ignored, true);
    assert.equal(tap.calls.length, 0);
    for (const b of [{ id: "chg_x'--" }, { id: 5 }, []]) {
      assert.equal((await call(handleWebhook, req(b), deps)).status, 400);
    }
    const big = new Request('https://fn.supabase.test/', { method: 'POST', body: 'x'.repeat(70 * 1024) });
    assert.equal((await handleWebhook(big, deps)).status, 400);
  });
});

// ------------------------------------------------------------------------------ pay-status
t('pay-status: only the payer\'s family can poll; random and foreign pids look the same (no enumeration)', async () => {
  await tx(async (c) => {
    const { A, B, inv } = await setup(c);
    const tap = fakeTap(); const deps = depsFor(c, tap, []);
    const invoice = await inv(A);
    const page = await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps);
    const pid = (await payment(c, invoice))[0].id;
    const calls = tap.calls.length;
    const foreign = [];
    for (const who of [A.parent2, B.parent, B.owner]) foreign.push(await call(handlePayStatus, req({ payment_id: pid }, { jwt: who }), deps));
    const random = await call(handlePayStatus, req({ payment_id: crypto.randomUUID() }, { jwt: A.parent2 }), deps);
    for (const r of foreign) assert.deepEqual([r.status, r.body], [random.status, random.body]);
    assert.equal(random.status, 404);
    assert.equal(tap.calls.length, calls, 'Tap was queried for someone else\'s payment');
    assert.equal((await call(handlePayStatus, req({ payment_id: pid }), deps)).status, 401);
    // the payer: Tap captured -> paid, from the re-fetch (not from the redirect's tap_id)
    tap.charges.get(page.body.url.split('/').pop()).status = 'CAPTURED';
    const mine = await call(handlePayStatus, req({ payment_id: pid, tap_id: 'chg_FAKE0000001', status: 'CAPTURED' }, { jwt: A.parent }), deps);
    assert.equal(mine.body.status, 'captured');
    assert.equal(mine.body.invoice_status, 'paid');
    // Tap down: answers from our database, no error, nothing invented
    const inv2 = await inv(A);
    await call(handlePayCreate, req({ invoice_id: inv2 }, { jwt: A.parent }), deps);
    tap.down = true;
    const st = await call(handlePayStatus, req({ payment_id: (await payment(c, inv2))[0].id }, { jwt: A.parent }), deps);
    assert.deepEqual([st.status, st.body.status], [200, 'pending']);
  });
});

// ------------------------------------------------------------------------------ secrets
t('R-76 no Tap key ever appears in a response or a log line, through every path including errors', async () => {
  await tx(async (c) => {
    const { A, inv } = await setup(c);
    const tap = fakeTap(); const logs = []; const deps = depsFor(c, tap, logs);
    const out = [];
    const keep = async (p) => { const r = await p; out.push(r.text, JSON.stringify([...r.headers])); return r; };
    const origLog = console.log; const origErr = console.error; const consoleLines = [];
    console.log = (...a) => consoleLines.push(a.join(' ')); console.error = (...a) => consoleLines.push(a.join(' '));
    try {
      const invoice = await inv(A);
      const page = await keep(call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps));
      const id = page.body.url.split('/').pop();
      const body = { ...tap.charges.get(id) }; delete body._key;
      await keep(call(handleWebhook, await signed(body, KEYS.B), deps));
      await keep(call(handleWebhook, await signed(body, KEYS.A), deps));
      tap.down = true;
      await keep(call(handlePayCreate, req({ invoice_id: await inv(A) }, { jwt: A.parent }), deps));
      await keep(call(handleWebhook, await signed(body, KEYS.A), deps));
      tap.down = false;
      await c.query(`delete from vault.secrets where name = $1`, [`tap_secret_${A.id}`]);
      const miss = await keep(call(handlePayCreate, req({ invoice_id: await inv(A) }, { jwt: A.parent }), deps));
      assert.equal(miss.body.error, 'pay_unavailable');
    } finally {
      console.log = origLog; console.error = origErr;
    }
    const all = [...out, ...logs, ...consoleLines].join('\n');
    for (const k of Object.values(KEYS)) assert.ok(!all.includes(k), 'a Tap key leaked into a response or log');
    assert.doesNotMatch(all, /Bearer|service_role|ولي أمر|\+9665/);
  });
});

// ------------------------------------------------------------------------------ pure parts
t('Tap hashstring: documented field order and SAR rounding; constant-time compare; charge matching', async () => {
  const ch = { id: 'chg_ABC12345', amount: 1500, currency: 'SAR', status: 'CAPTURED',
    reference: { gateway: 'GW1', payment: 'PAY1' }, transaction: { created: '1767000000000' } };
  // Tap docs ("Webhook" → hashstring): x_id, x_amount, x_currency, x_gateway_reference, x_payment_reference,
  // x_status, x_created. Format of x_amount for >= 1,000 SAR ("1500.00" vs "1,500.00") needs a sandbox check.
  assert.equal(webhookHashInput(ch),
    'x_idchg_ABC12345x_amount1500.00x_currencySARx_gateway_referenceGW1x_payment_referencePAY1x_statusCAPTUREDx_created1767000000000');
  assert.equal(webhookHashInput({ ...ch, amount: '0.1' }).includes('x_amount0.10x'), true);
  assert.equal(safeEqualHex('ab', 'AB'), true);
  assert.equal(safeEqualHex('ab', 'ab00'), false);
  assert.equal(safeEqualHex('', ''), true);
  // RFC 4231 test case 2
  assert.equal(await hmacSha256Hex('Jefe', 'what do ya want for nothing?'), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  const ctx = { payment_id: 'p', invoice_id: 'i', company_id: 'c', amount_halalas: 35000, currency: 'SAR', tap_charge_id: null };
  const ok = { id: 'chg_X1234', amount: '350.00', currency: 'sar', metadata: { payment_id: 'p', invoice_id: 'i', company_id: 'c' } };
  assert.equal(chargeMatches(ok, ctx), null);
  assert.equal(chargeMatches({ ...ok, amount: '349.999' }, ctx), null, 'rounding to halalas');
  assert.equal(chargeMatches({ ...ok, amount: '349.99' }, ctx), 'amount');
  assert.equal(chargeMatches({ ...ok, amount: 'NaN' }, ctx), 'amount');
  assert.equal(chargeMatches({ ...ok, amount: -350 }, ctx), 'amount');
  assert.equal(chargeMatches({ ...ok, metadata: { ...ok.metadata, company_id: 'other' } }, ctx), 'metadata');
  assert.equal(chargeMatches(ok, { ...ctx, tap_charge_id: 'chg_OTHER' }), 'charge_id');
});

// ------------------------------------------------------------------------------ pay-reconcile (round 4)
t('pay-reconcile: only the cron secret (constant-time), settles a capture whose webhook was lost, returns counts only', async () => {
  await tx(async (c) => {
    const { A, inv } = await setup(c);
    const tap = fakeTap(); const logs = []; const deps = depsFor(c, tap, logs);
    const invoice = await inv(A);
    const page = await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps);
    const id = page.body.url.split('/').pop();
    tap.charges.get(id).status = 'CAPTURED';                       // paid at Tap; the webhook never came
    await c.query(`update public.payments set updated_at = now() - interval '6 minutes' where invoice_id=$1`, [invoice]);
    for (const h of [{}, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${CRON}x` }, { authorization: `Bearer ${A.parent}` }]) {
      const r = await call(handlePayReconcile, req({}, { headers: h }), deps);
      assert.equal(r.status, 401, JSON.stringify(h));
    }
    assert.equal(await invStatus(c, invoice), 'due');
    const ok = await call(handlePayReconcile, req({}, { headers: { authorization: `Bearer ${CRON}` } }), deps);
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(ok.body).sort(), ['changed', 'checked', 'errors', 'expired', 'stuck']);
    assert.equal(await invStatus(c, invoice), 'paid');
    const noSecret = await call(handlePayReconcile, req({}, { headers: { authorization: 'Bearer ' } }), { ...deps, cronSecret: undefined });
    assert.equal(noSecret.status, 401, 'an unset CRON_SECRET must not open the endpoint');
    assert.ok(![...logs, ok.text].join(' ').includes(KEYS.A));
  });
});

t('pay-create / webhook refuse a charge of the other Tap mode (live company, test charge)', async () => {
  await tx(async (c) => {
    const { A, inv } = await setup(c);
    const tap = fakeTap(); const deps = depsFor(c, tap, []);
    const invoice = await inv(A);
    const page = await call(handlePayCreate, req({ invoice_id: invoice }, { jwt: A.parent }), deps);
    const ch = tap.charges.get(page.body.url.split('/').pop());
    Object.assign(ch, { status: 'CAPTURED', live_mode: false });
    const body = { ...ch }; delete body._key;
    await call(handleWebhook, await signed(body, KEYS.A), deps);
    assert.equal(await invStatus(c, invoice), 'due', 'a test-mode capture paid a live company invoice');
  });
});
