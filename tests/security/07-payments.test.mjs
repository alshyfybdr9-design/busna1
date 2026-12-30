// R-70..R-77: the client never decides amount or status (invariants). Stage-4 flows: 13-payments, 14-pay-edge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

t('R-71 no role but service_role can change payments / invoices (direct SQL)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    for (const who of ['parent', 'owner', 'driver']) {
      await asAdmin(c);
      await actAs(c, A[who]);
      for (const sql of [
        `update public.payments set status='captured'`,
        `update public.fee_invoices set status='paid', paid_at=now()`,
        `update public.platform_invoices set status='paid'`,
        `insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas) values ('${A.id}','${A.invoice}','${A.guardian}',1)`,
      ]) {
        const r = await attempt(c, sql);
        assert.equal(r.ok, false, `${who}: ${sql}`);
      }
    }
  });
});

// Lead note (a): only "money" writes matter: a payment captured / its amount or charge id, an invoice
// paid / its amount, a platform invoice or subscription status. Follows calls into app.* helpers, so a
// client-callable wrapper around a private writer is caught too. Only the SET list of one statement is matched
// (not its WHERE clause, nor the next statement).
const MONEY_WRITES = [
  /update\s+public\.payments\b[^;]*?\bset\b(?:(?!\bwhere\b)[^;])*?\b(status|amount_halalas|tap_charge_id|verified_at|needs_refund)\s*=/i,
  /insert\s+into\s+public\.payments\b[^;]*?\b(status|verified_at|tap_charge_id)\b[^;]*?\)\s*values/i,
  /update\s+public\.fee_invoices\b[^;]*?\bset\b(?:(?!\bwhere\b)[^;])*?(\bstatus\s*=\s*'paid'|\bpaid_at\s*=)/i,
  /update\s+public\.(platform_invoices|company_subscriptions)\b[^;]*?\bset\b(?:(?!\bwhere\b)[^;])*?\b(status|paid_at|amount_halalas)\s*=/i,
  /update\s+public\.platform_payments\b[^;]*?\bset\b(?:(?!\bwhere\b)[^;])*?\b(status|amount_halalas|tap_charge_id|verified_at|needs_refund)\s*=/i,
  /insert\s+into\s+public\.platform_payments\b[^;]*?\b(status|verified_at|tap_charge_id)\b[^;]*?\)\s*values/i,
];
// a company's paid-until date: only the platform admin's audited manual change (bank transfer) and service_role
const PAID_UNTIL = /(update\s+public\.company_subscriptions\b[^;]*?\bset\b(?:(?!\bwhere\b)[^;])*?|insert\s+into\s+public\.company_subscriptions\b[^;]*?)\bpaid_until\b/i;
const PAID_UNTIL_ROOTS = new Set(['public.platform_set_subscription']);
// invoice AMOUNT changes a client may reach: only the owner discount path (tested in 13-payments)
const INVOICE_AMOUNT = /update\s+public\.fee_invoices\b[^;]*?\bset\b(?:(?!\bwhere\b)[^;])*?\bamount_halalas\s*=/i;
const AMOUNT_ALLOWED = new Set(['app.owner_change_invoice']);

t('R-71 no function reachable by authenticated/anon (directly or via app.* helpers) marks paid/captured or changes amounts', async () => {
  const fns = await tx(async (c) => (await c.query(`
    select n.nspname||'.'||p.proname as f, p.prosrc,
           (has_function_privilege('authenticated', p.oid, 'EXECUTE') or has_function_privilege('anon', p.oid, 'EXECUTE')) as client
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname in ('public','app') and p.prokind = 'f'`)).rows);
  const src = new Map();
  for (const x of fns) src.set(x.f, (src.get(x.f) || '') + '\n' + x.prosrc.replace(/--.*$/gm, ''));
  const callees = (body) => [...body.matchAll(/\b(public|app)\.([a-z_0-9]+)\s*\(/gi)].map((m) => `${m[1]}.${m[2]}`).filter((f) => src.has(f));
  const reach = (root) => {
    const seen = new Set([root]); const todo = [root];
    while (todo.length) for (const g of callees(src.get(todo.pop()) || '')) if (!seen.has(g)) { seen.add(g); todo.push(g); }
    return seen;
  };
  const bad = [];
  const amount = new Set();
  for (const root of new Set(fns.filter((x) => x.client).map((x) => x.f))) {
    for (const f of reach(root)) {
      const body = src.get(f);
      if (MONEY_WRITES.some((re) => re.test(body))) bad.push(`${root} -> ${f}`);
      if (INVOICE_AMOUNT.test(body) && !AMOUNT_ALLOWED.has(f)) bad.push(`${root} -> ${f} (invoice amount)`);
      if (INVOICE_AMOUNT.test(body)) amount.add(root);
      if (PAID_UNTIL.test(body) && !PAID_UNTIL_ROOTS.has(root)) bad.push(`${root} -> ${f} (paid_until)`);
    }
  }
  assert.deepEqual(bad, [], `client-reachable money writes: ${bad.join(', ')}`);
  // the allowed amount writer is reached only through the owner discount wrapper
  const OWNER_WRAPPERS = new Set(['public.discount_invoice', 'public.cancel_invoice', 'public.mark_invoice_refunded']);
  assert.deepEqual([...amount].filter((f) => !OWNER_WRAPPERS.has(f)), [], 'invoice amount writer reachable from a non-owner wrapper');
  assert.ok(amount.has('public.discount_invoice'), 'scanner is blind (discount path not seen)');
  // positive control: the scanner does see the service-role writer
  assert.ok(MONEY_WRITES.some((re) => re.test(src.get('public.confirm_tap_charge') || '')), 'scanner is blind (confirm_tap_charge not matched)');
  assert.ok(MONEY_WRITES.some((re) => re.test(src.get('public.confirm_platform_charge') || '')), 'scanner is blind (confirm_platform_charge)');
  assert.ok(PAID_UNTIL.test(src.get('public.confirm_platform_charge') || '') && PAID_UNTIL.test(src.get('public.platform_set_subscription') || ''),
    'scanner is blind (paid_until writers)');
});

t('R-74 one charge id cannot be recorded twice; one captured payment per invoice', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await c.query(`insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, tap_charge_id, status)
                   values ($1,$2,$3,50000,'chg_TEST_1','captured')`, [A.id, A.invoice, A.guardian]);
    const dupCharge = await attempt(c, `insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, tap_charge_id)
                   values ($1,$2,$3,50000,'chg_TEST_1')`, [A.id, A.invoice, A.guardian]);
    assert.equal(dupCharge.ok, false);
    const dupCapture = await attempt(c, `insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, tap_charge_id, status)
                   values ($1,$2,$3,50000,'chg_TEST_2','captured')`, [A.id, A.invoice, A.guardian]);
    assert.equal(dupCapture.ok, false);
  });
});

t('R-05/R-77 a payment cannot reference an invoice of another company or another guardian', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const x = await attempt(c, `insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas) values ($1,$2,$3,1)`,
      [A.id, B.invoice, A.guardian]);
    assert.equal(x.ok, false, 'cross-company invoice reference accepted');
  });
});

t('R-70 payment amount must equal the invoice amount (DB-level guard)', async () => {
  // Defence in depth: even service_role code should not be able to record a captured payment for less
  // than the invoice amount. Expected: a trigger/check comparing payments.amount_halalas to fee_invoices.amount_halalas.
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await attempt(c, `insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, tap_charge_id, status)
                   values ($1,$2,$3,1,'chg_TEST_LOW','captured')`, [A.id, A.invoice, A.guardian]);
    assert.equal(r.ok, false, 'captured payment of 0.01 SAR accepted for a 500 SAR invoice');
  });
});

t('R-77 parent sees only own invoices and payments', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await actAs(c, A.parent2);
    assert.equal((await c.query(`select count(*)::int n from public.fee_invoices`)).rows[0].n, 0);
  });
});
