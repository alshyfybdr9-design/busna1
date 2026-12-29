// R-70..R-77: client never decides amount or status. Payment flow RPCs/edge functions are not built yet;
// these tests lock the invariants so the stage-3 implementation cannot break them.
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

t('R-71 no function executable by authenticated/anon writes payment or invoice status', async () => {
  const fns = await tx(async (c) => (await c.query(`
    select n.nspname||'.'||p.proname as f, p.prosrc
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname in ('public','app')
       and (has_function_privilege('authenticated', p.oid, 'EXECUTE') or has_function_privilege('anon', p.oid, 'EXECUTE'))`)).rows);
  const bad = fns.filter((x) => /update\s+public\.(payments|fee_invoices|platform_invoices|company_subscriptions)\b[\s\S]*?\bset\b[\s\S]*?\b(status|paid_at|amount_halalas|verified_at)\b/i.test(x.prosrc))
    .map((x) => x.f);
  assert.deepEqual(bad, [], `client-callable functions that write payment status/amount: ${bad.join(', ')}`);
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
