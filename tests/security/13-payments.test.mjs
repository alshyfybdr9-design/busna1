// Stage 4 payments (migration 20261231000200_payments.sql), database side. R-70..R-77, F-1.
// Edge-function logic (pay-create / pay-webhook / pay-status) is in 14-pay-edge.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable, uuid } from './helpers.mjs';
import { twoCompanies, newUser } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function as(c, uid, sql, args = []) {
  await asAdmin(c);
  if (uid === 'anon') await actAs(c, null, 'anon');
  else if (uid === 'service') await actAs(c, null, 'service_role');
  else await actAs(c, uid);
  return attempt(c, sql, args);
}
/** Like as(), but every effect is rolled back. */
async function probe(c, uid, sql, args = []) {
  await asAdmin(c);
  await c.query('savepoint probe');
  try {
    return await as(c, uid, sql, args);
  } finally {
    await asAdmin(c);
    await c.query('rollback to savepoint probe');
    await c.query('release savepoint probe');
  }
}
const one = async (c, sql, args = []) => { await asAdmin(c); return (await c.query(sql, args)).rows[0]; };

/** A stage-4 style invoice: per child (guardian_id null), with a subtotal. */
async function invoice(c, co, student = co.student, amount = 35000) {
  return (await one(c, `insert into public.fee_invoices(company_id, student_id, title, amount_halalas, subtotal_halalas, period, due_on)
                        values ($1,$2,'رسوم النقل',$3,$3,'يناير 2027', (now() at time zone 'Asia/Riyadh')::date + 10) returning id`,
  [co.id, student, amount])).id;
}
/** A second guardian of the same child (e.g. the mother), with its own account. */
async function coGuardian(c, co, student = co.student) {
  await asAdmin(c);
  const u = await newUser(c);
  const g = (await c.query(`insert into public.guardians(company_id, user_id, full_name) values ($1,$2,'أم') returning id`, [co.id, u])).rows[0].id;
  await c.query(`insert into public.student_guardians(company_id, student_id, guardian_id, relation) values ($1,$2,$3,'mother')`, [co.id, student, g]);
  return { user: u, guardian: g };
}
const meta = (pid, inv, co) => JSON.stringify({ payment_id: pid, invoice_id: inv, company_id: co });
const confirm = (c, pid, charge, status, amount, currency, m) => as(c, 'service',
  `select public.confirm_tap_charge($1, $2, $3, $4, $5, $6::jsonb, 'ref_1', true) j`, [pid, charge, status, amount, currency, m]);
const age = (c, pid, mins = 40) => one(c, `update public.payments set updated_at = now() - make_interval(mins => $2) where id = $1 returning id`, [pid, mins]);

// ------------------------------------------------------------------------------ who may call what
t('payment RPCs: guardian-only, manager-only and owner-only functions refuse everyone else with not_found', async () => {
  await tx(async (c) => {
    const { A, B, admin } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const plan = (await one(c, `insert into public.fee_plans(company_id, name, period, amount_halalas) values ($1,'شهري','month',35000) returning id`, [A.id])).id;
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    const due = `(now() at time zone 'Asia/Riyadh')::date + 5`;
    const calls = [
      ['guardian', `select public.my_invoice($1)`, [inv]],
      ['guardian', `select public.create_payment($1)`, [inv]],
      ['guardian', `select public.my_payment($1)`, [pid]],
      ['mgr', `select public.owner_payments($1)`, [A.id]],
      ['mgr', `select public.owner_invoice($1)`, [inv]],
      ['mgr', `select public.issue_invoices($1, $2, 'فبراير 2027', ${due})`, [A.id, plan]],
      ['owner', `select public.save_fee_plan($1, null, 'خطة', null, null, 'month', 30000)`, [A.id]],
      ['owner', `select public.set_fee_plan_active($1, false)`, [plan]],
      ['owner', `select public.discount_invoice($1, 5000, 'خصم أخوة')`, [inv]],
      ['owner', `select public.cancel_invoice($1, 'انسحب الطالب')`, [inv]],
    ];
    const roles = { owner: A.owner, staff: A.staff, driver: A.driver, attendant: A.attendant, parent: A.parent,
      parent2: A.parent2, otherOwner: B.owner, otherStaff: B.staff, otherParent: B.parent, admin };
    const allowed = { guardian: ['parent'], mgr: ['owner', 'staff'], owner: ['owner'] };
    for (const [kind, sql, args] of calls) {
      for (const [name, uid] of Object.entries(roles)) {
        const r = await probe(c, uid, sql, args);
        if (allowed[kind].includes(name)) {
          assert.ok(r.ok || !/not_found|permission denied/.test(r.error), `${name} refused: ${sql} (${r.error})`);
        } else {
          assert.equal(r.ok, false, `${name} allowed: ${sql}`);
          assert.match(r.error, /not_found/, `${name}: ${sql} -> ${r.error} (must be not_found, no oracle)`);
        }
      }
      const an = await probe(c, 'anon', sql, args);
      assert.match(an.error || '', /permission denied/, `anon: ${sql}`);
    }
    // mark_invoice_refunded: owner only (on a paid invoice)
    await one(c, `update public.fee_invoices set status='paid', paid_at=now() where id=$1`, [inv]);
    for (const uid of [A.staff, A.parent, B.owner, admin]) {
      const r = await probe(c, uid, `select public.mark_invoice_refunded($1, 'رد المبلغ')`, [inv]);
      assert.match(r.error || '', /not_found/);
    }
    assert.ok((await probe(c, A.owner, `select public.mark_invoice_refunded($1, 'رد المبلغ')`, [inv])).ok);
  });
});

t('R-71/R-76 Tap secret, charge context, attach and confirm are service_role only; clients cannot read Vault', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    for (const uid of [A.owner, A.staff, A.parent, 'anon']) {
      for (const [sql, args] of [
        [`select public.pay_tap_secret($1)`, [A.id]],
        [`select public.pay_charge_context($1)`, [pid]],
        [`select public.attach_tap_charge($1, 'chg_ATTACKER1')`, [pid]],
        [`select public.confirm_tap_charge($1, 'chg_ATTACKER1', 'CAPTURED', 35000, 'SAR', $2::jsonb, null, true)`, [pid, meta(pid, inv, A.id)]],
        [`select count(*) from vault.decrypted_secrets`, []],
      ]) {
        const r = await probe(c, uid, sql, args);
        assert.equal(r.ok, false, `${uid}: ${sql}`);
        assert.match(r.error, /permission denied/, `${uid}: ${sql} -> ${r.error}`);
      }
    }
    // the secret of a company without a key is an error, never an empty/other company's key
    await one(c, `delete from vault.secrets where name = 'tap_secret_' || $1`, [A.id]);
    const miss = await as(c, 'service', `select public.pay_tap_secret($1)`, [A.id]);
    assert.match(miss.error || '', /tap_key_missing/);
  });
});

t('R-71 every payment/invoice column is write-protected from clients (direct SQL), including the new ones', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invoice(c, A);
    for (const uid of [A.owner, A.staff, A.parent]) {
      for (const sql of [
        `update public.fee_invoices set discount_halalas = 0, amount_halalas = 1 where id = '${inv}'`,
        `update public.payments set needs_refund = false`,
        `update public.fee_plans set amount_halalas = 100`,
        `insert into public.fee_plans(company_id, name, period, amount_halalas) values ('${A.id}', 'x y', 'month', 100)`,
        `delete from public.fee_invoices where id = '${inv}'`,
        `select nextval('public.fee_invoice_no_seq')`,
      ]) {
        const r = await probe(c, uid, sql);
        assert.equal(r.ok, false, `${uid}: ${sql}`);
      }
    }
  });
});

// ------------------------------------------------------------------------------ guardians
t('R-77 a guardian of another child (same or other company) cannot read, pay or poll an invoice; a co-guardian can', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    for (const uid of [A.parent2, B.parent]) {
      for (const [sql, args] of [[`select public.my_invoice($1)`, [inv]], [`select public.create_payment($1)`, [inv]], [`select public.my_payment($1)`, [pid]]]) {
        const r = await probe(c, uid, sql, args);
        assert.match(r.error || '', /not_found/, `${sql} by another family -> ${r.error}`);
      }
      const rows = await probe(c, uid, `select (select count(*)::int from public.fee_invoices where id=$1) i, (select count(*)::int from public.payments where id=$2) p`, [inv, pid]);
      assert.deepEqual(rows.rows[0], { i: 0, p: 0 });
      const mine = await probe(c, uid, `select public.my_invoices() j`);
      assert.ok(!JSON.stringify(mine.rows[0].j).includes(inv), 'another family sees the invoice in my_invoices');
    }
    // an unknown id answers exactly like a foreign one
    for (const sql of [`select public.my_invoice($1)`, `select public.create_payment($1)`, `select public.my_payment($1)`]) {
      assert.match((await probe(c, A.parent, sql, [uuid()])).error || '', /not_found/);
    }
    // the child's other guardian sees it, and cannot open a second Tap page while the first is open
    const mom = await coGuardian(c, A);
    assert.ok((await probe(c, mom.user, `select public.my_invoice($1)`, [inv])).ok);
    const second = await probe(c, mom.user, `select public.create_payment($1)`, [inv]);
    assert.match(second.error || '', /payment_pending/);
  });
});

t('parent JSON carries no payment internals or other family data', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_SECRETCHARGE1')`, [pid]);
    const one1 = JSON.stringify((await as(c, A.parent, `select public.my_invoice($1) j`, [inv])).rows[0].j);
    const all = JSON.stringify((await as(c, A.parent, `select public.my_invoices() j`)).rows[0].j);
    const pay = JSON.stringify((await as(c, A.parent, `select public.my_payment($1) j`, [pid])).rows[0].j);
    for (const s of [one1, all, pay]) {
      assert.doesNotMatch(s, /chg_SECRETCHARGE1|needs_refund|guardian_id|tap_status|issued_by|payer_phone|ربو/, s);
    }
  });
});

// ------------------------------------------------------------------------------ amount / F-1
t('R-70 create_payment takes no amount; the row gets the invoice amount and SAR; F-1 non-due invoices are refused', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const args = (await one(c, `select pg_get_function_identity_arguments('public.create_payment'::regproc) a`)).a;
    assert.equal(args, 'p_invoice uuid', 'create_payment accepts more than the invoice id');
    const inv = await invoice(c, A, A.student, 42050);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    assert.deepEqual(await one(c, `select amount_halalas, currency, status from public.payments where id=$1`, [pid]),
      { amount_halalas: 42050, currency: 'SAR', status: 'pending' });
    for (const st of ['paid', 'canceled', 'refunded']) {
      const i2 = await invoice(c, A);
      await one(c, `update public.fee_invoices set status=$2 where id=$1 returning id`, [i2, st]);
      const r = await probe(c, A.parent, `select public.create_payment($1)`, [i2]);
      assert.match(r.error || '', /invoice_not_payable/, `payment opened on a ${st} invoice`);
    }
  });
});

t('R-74 double payment: the same guardian gets the same payment; a second pending row or second capture is impossible', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const p1 = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    const p2 = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    assert.equal(p1, p2);
    const dup = await as(c, 'service', `insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas) values ($1,$2,$3,35000)`, [A.id, inv, A.guardian]);
    assert.equal(dup.ok, false, 'a second pending payment for the same invoice was stored');
    // concurrent pay-create calls serialise on the invoice row
    const src = (await one(c, `select prosrc from pg_proc where oid = 'public.create_payment'::regproc`)).prosrc;
    assert.match(src, /from public\.fee_invoices x where x\.id = p_invoice for update/);
    // capture it, then nothing else can capture or re-open the invoice
    assert.equal((await confirm(c, p1, 'chg_DOUBLE0001', 'CAPTURED', 35000, 'SAR', meta(p1, inv, A.id))).rows[0].j.invoice_status, 'paid');
    assert.match((await probe(c, A.parent, `select public.create_payment($1)`, [inv])).error || '', /invoice_not_payable/);
    const sneak = await as(c, 'service', `insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, status) values ($1,$2,$3,35000,'captured')`, [A.id, inv, A.guardian]);
    assert.equal(sneak.ok, false);
  });
});

t('R-73 confirm_tap_charge refuses tampered amount, currency, metadata, another company, another charge; nothing changes', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_REAL000001')`, [pid]);
    const binv = await invoice(c, B);
    const bpid = (await as(c, B.parent, `select public.create_payment($1) id`, [binv])).rows[0].id;
    const bad = [
      ['amount lower', 'chg_REAL000001', 'CAPTURED', 100, 'SAR', meta(pid, inv, A.id)],
      ['amount higher', 'chg_REAL000001', 'CAPTURED', 35001, 'SAR', meta(pid, inv, A.id)],
      ['amount null', 'chg_REAL000001', 'CAPTURED', null, 'SAR', meta(pid, inv, A.id)],
      ['currency', 'chg_REAL000001', 'CAPTURED', 35000, 'KWD', meta(pid, inv, A.id)],
      ['metadata payment', 'chg_REAL000001', 'CAPTURED', 35000, 'SAR', meta(bpid, inv, A.id)],
      ['metadata invoice', 'chg_REAL000001', 'CAPTURED', 35000, 'SAR', meta(pid, binv, A.id)],
      ['metadata company (key mismatch)', 'chg_REAL000001', 'CAPTURED', 35000, 'SAR', meta(pid, inv, B.id)],
      ['metadata missing', 'chg_REAL000001', 'CAPTURED', 35000, 'SAR', '{}'],
      ['another charge', 'chg_OTHER00001', 'CAPTURED', 35000, 'SAR', meta(pid, inv, A.id)],
      ['bad charge id', "chg_x'; --", 'CAPTURED', 35000, 'SAR', meta(pid, inv, A.id)],
    ];
    for (const [name, ...a] of bad) {
      const r = await confirm(c, pid, ...a);
      assert.ok(r.ok, r.error);
      assert.equal(r.rows[0].j.ok, false, `accepted: ${name}`);
    }
    assert.deepEqual(await one(c, `select p.status, i.status inv from public.payments p join public.fee_invoices i on i.id=p.invoice_id where p.id=$1`, [pid]),
      { status: 'pending', inv: 'due' });
    assert.equal((await one(c, `select count(*)::int n from public.audit_log where action='payment.mismatch' and entity_id=$1`, [pid])).n, bad.length);
    // B's payment cannot be settled with A's charge either
    const cross = await confirm(c, bpid, 'chg_REAL000001', 'CAPTURED', 35000, 'SAR', meta(bpid, binv, B.id));
    assert.equal(cross.ok, false, 'one Tap charge was attached to two payments (unique tap_charge_id)');
  });
});

t('R-74 webhook replay: the same CAPTURED answer twice changes nothing; a late FAILED/INITIATED never un-pays', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const mom = await coGuardian(c, A);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    const m = meta(pid, inv, A.id);
    const first = (await confirm(c, pid, 'chg_REPLAY0001', 'CAPTURED', 35000, 'SAR', m)).rows[0].j;
    assert.deepEqual([first.changed, first.status, first.invoice_status], [true, 'captured', 'paid']);
    for (const st of ['CAPTURED', 'FAILED', 'INITIATED', 'CANCELLED', 'VOID']) {
      const r = (await confirm(c, pid, 'chg_REPLAY0001', st, 35000, 'SAR', m)).rows[0].j;
      assert.equal(r.changed, false, `${st} after capture changed the payment`);
    }
    assert.deepEqual(await one(c, `select p.status, i.status inv from public.payments p join public.fee_invoices i on i.id=p.invoice_id where p.id=$1`, [pid]),
      { status: 'captured', inv: 'paid' });
    // one confirmation notification, to the payer only
    const n = await one(c, `select count(*) filter (where user_id=$2)::int payer, count(*) filter (where user_id<>$2)::int others
                              from public.notifications where kind='payment_confirmed' and data->>'invoice_id'=$1`, [inv, A.parent]);
    assert.deepEqual(n, { payer: 1, others: 0 });
    assert.ok(mom.user);
  });
});

t('database guard: even service_role cannot capture for another amount, on a non-due invoice, or rewrite a payment', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_GUARD00001')`, [pid]);
    for (const sql of [
      `update public.payments set amount_halalas = 1 where id = '${pid}'`,
      `update public.payments set tap_charge_id = 'chg_GUARD00002' where id = '${pid}'`,
      `update public.payments set guardian_id = '${A.guardian2}' where id = '${pid}'`,
      `update public.payments set currency = 'KWD' where id = '${pid}'`,
    ]) {
      const r = await probe(c, 'service', sql);
      assert.equal(r.ok, false, sql);
    }
    await one(c, `update public.fee_invoices set status='canceled' where id=$1 returning id`, [inv]);
    const r = await probe(c, 'service', `update public.payments set status='captured' where id='${pid}'`);
    assert.equal(r.ok, false, 'captured on a canceled invoice');
  });
});

// ------------------------------------------------------------------------------ needs_refund / stale
t('needs_refund: a capture for a canceled invoice is kept for the owner, never marks the invoice paid', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_LATE000001')`, [pid]);
    // within 30 min of an open Tap page the owner cannot cancel
    assert.match((await probe(c, A.owner, `select public.cancel_invoice($1, 'انسحب الطالب')`, [inv])).error || '', /payment_pending/);
    await age(c, pid);
    assert.ok((await as(c, A.owner, `select public.cancel_invoice($1, 'انسحب الطالب')`, [inv])).ok);
    const r = (await confirm(c, pid, 'chg_LATE000001', 'CAPTURED', 35000, 'SAR', meta(pid, inv, A.id))).rows[0].j;
    assert.equal(r.needs_refund, true);
    assert.equal((await one(c, `select status from public.fee_invoices where id=$1`, [inv])).status, 'canceled');
    const o = (await as(c, A.owner, `select public.owner_invoice($1) j`, [inv])).rows[0].j;
    assert.equal(o.needs_refund, true);
    assert.equal((await one(c, `select count(*)::int n from public.audit_log where action='payment.needs_refund' and entity_id=$1`, [pid])).n, 1);
  });
});

t('a captured-but-refundable payment does not stay "pending" (it would block the invoice and the other guardian forever)', async () => {
  // confirm_tap_charge's needs_refund branch leaves payments.status = 'pending'. The unique index
  // payments_one_pending_uq then keeps it as THE open payment of that invoice: create_payment returns it to
  // the same guardian (pay-create then answers payment_pending forever) and refuses the co-guardian.
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const mom = await coGuardian(c, A);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_STUCK00001')`, [pid]);
    await age(c, pid);
    assert.ok((await as(c, A.owner, `select public.discount_invoice($1, 5000, 'خصم الأخ الثاني')`, [inv])).ok);
    await confirm(c, pid, 'chg_STUCK00001', 'CAPTURED', 35000, 'SAR', meta(pid, inv, A.id));
    const st = (await one(c, `select status, needs_refund from public.payments where id=$1`, [pid]));
    assert.equal(st.needs_refund, true);
    assert.notEqual(st.status, 'pending', 'a payment Tap captured is still "pending" (needs_refund)');
    const again = await probe(c, mom.user, `select public.create_payment($1) id`, [inv]);
    assert.ok(again.ok, `the other guardian cannot pay the discounted invoice: ${again.error}`);
  });
});

t('after a discount, create_payment never reuses an open payment for the old amount (parent would pay more than the invoice)', async () => {
  // discount_invoice is allowed once the open payment is older than 30 min, but create_payment then returns
  // that same payment (old amount). pay-create opens/continues the Tap charge from the PAYMENT row, so Tap
  // asks for 350 SAR while the invoice and the pay button say 300 SAR; the capture lands in needs_refund.
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    await age(c, pid);
    assert.ok((await as(c, A.owner, `select public.discount_invoice($1, 5000, 'خصم الأخ الثاني')`, [inv])).ok);
    const p2 = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    const amounts = await one(c, `select p.amount_halalas pay, i.amount_halalas inv from public.payments p
                                    join public.fee_invoices i on i.id = p.invoice_id where p.id=$1`, [p2]);
    assert.equal(amounts.pay, amounts.inv, `payment for ${amounts.pay} halalas reused for an invoice of ${amounts.inv}`);
  });
});

// ------------------------------------------------------------------------------ owner money actions
t('owner discount abuse: negative, equal/over the amount, huge, no reason, on paid, during an open payment are refused; audited', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invoice(c, A);
    for (const [d, why, code] of [
      [-1, 'خصم', /invalid_input/],
      [-35000, 'خصم سالب', /invalid_input/],
      [35000, 'خصم كامل', /discount_too_big/],
      [35001, 'أكثر من المبلغ', /discount_too_big/],
      [2147483647, 'رقم ضخم', /discount_too_big/],
      [5000, null, /invalid_input/],
      [5000, 'خ', /invalid_input/],
    ]) {
      const r = await probe(c, A.owner, `select public.discount_invoice($1, $2, $3)`, [inv, d, why]);
      assert.match(r.error || 'ok', code, `discount ${d} (${why})`);
    }
    const ok = (await as(c, A.owner, `select public.discount_invoice($1, 5000, 'خصم الأخ الثاني') j`, [inv])).rows[0].j;
    assert.deepEqual([ok.subtotal_halalas, ok.discount_halalas, ok.amount_halalas], [35000, 5000, 30000]);
    // a second discount replaces the first (never stacks below zero)
    const again = (await as(c, A.owner, `select public.discount_invoice($1, 34900, 'منحة') j`, [inv])).rows[0].j;
    assert.equal(again.amount_halalas, 100, 'a discount leaving exactly 1.00 SAR is allowed');
    assert.equal((await one(c, `select count(*)::int n from public.audit_log where action='invoice.discount' and entity_id=$1`, [inv])).n, 2);
    // an open Tap page blocks it
    const inv2 = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv2])).rows[0].id;
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_OPEN000001')`, [pid]);
    assert.match((await probe(c, A.owner, `select public.discount_invoice($1, 5000, 'خصم')`, [inv2])).error || '', /payment_pending/);
    // paid invoices cannot be discounted, canceled; only refunded (status only)
    await confirm(c, pid, 'chg_OPEN000001', 'CAPTURED', 35000, 'SAR', meta(pid, inv2, A.id));
    assert.match((await probe(c, A.owner, `select public.discount_invoice($1, 5000, 'خصم')`, [inv2])).error || '', /invalid_state/);
    assert.match((await probe(c, A.owner, `select public.cancel_invoice($1, 'إلغاء')`, [inv2])).error || '', /invalid_state/);
    assert.ok((await probe(c, A.owner, `select public.mark_invoice_refunded($1, 'رد عبر Tap')`, [inv2])).ok);
    // nothing an owner can call sets "paid"
    assert.match((await probe(c, A.owner, `select public.mark_invoice_refunded($1, 'رد')`, [inv])).error || '', /invalid_state/);
  });
});

t('fee plans and issuing: amounts bounded, other company refs refused, staff may issue but not price; amount comes from the plan', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    for (const [amt, school, route] of [[99, null, null], [10000001, null, null], [-100, null, null], [0, null, null],
      [30000, B.school, null], [30000, null, B.route], [30000, A.school, A.route]]) {
      const r = await probe(c, A.owner, `select public.save_fee_plan($1, null, 'خطة', $2, $3, 'month', $4)`, [A.id, school, route, amt]);
      assert.match(r.error || 'ok', /invalid_input/, `plan accepted: ${amt} ${school} ${route}`);
    }
    const bPlan = (await one(c, `insert into public.fee_plans(company_id, name, period, amount_halalas) values ($1,'خطة ب','month',100) returning id`, [B.id])).id;
    assert.match((await probe(c, A.owner, `select public.save_fee_plan($1, $2, 'خطة', null, null, 'month', 30000)`, [A.id, bPlan])).error || '', /not_found/);
    const due = `(now() at time zone 'Asia/Riyadh')::date + 5`;
    assert.match((await probe(c, A.owner, `select public.issue_invoices($1, $2, 'يناير', ${due})`, [A.id, bPlan])).error || '', /not_found/);
    const plan = (await as(c, A.owner, `select public.save_fee_plan($1, null, 'رسوم النقل', null, null, 'month', 35000) id`, [A.id])).rows[0].id;
    for (const d of [`(now() at time zone 'Asia/Riyadh')::date - 1`, `(now() at time zone 'Asia/Riyadh')::date + 181`, 'null']) {
      assert.match((await probe(c, A.owner, `select public.issue_invoices($1, $2, 'يناير', ${d})`, [A.id, plan])).error || '', /invalid_date/);
    }
    const r1 = (await as(c, A.staff, `select public.issue_invoices($1, $2, 'يناير 2027', ${due}) j`, [A.id, plan])).rows[0].j;
    assert.equal(r1.created, 2);
    const r2 = (await as(c, A.staff, `select public.issue_invoices($1, $2, 'يناير 2027', ${due}) j`, [A.id, plan])).rows[0].j;
    assert.deepEqual([r2.created, r2.skipped], [0, 2], 'issuing twice duplicated invoices');
    const rows = (await c.query(`select company_id, amount_halalas, guardian_id from public.fee_invoices where plan_id=$1`, [plan])).rows;
    assert.ok(rows.every((x) => x.company_id === A.id && x.amount_halalas === 35000 && x.guardian_id === null));
    // only invoice_issued notifications to the guardians of those children, in company A
    const n = await one(c, `select count(*)::int n, count(*) filter (where company_id <> $1)::int foreign_n from public.notifications
                              where kind='invoice_issued' and data->>'period' = 'يناير 2027' and company_id in ($1, $2)`, [A.id, B.id]);
    assert.deepEqual(n, { n: 2, foreign_n: 0 });
  });
});

t('owner reads: another company\'s invoices and payments are not_found; staff sees the list but no Tap secrets', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const binv = await invoice(c, B);
    assert.match((await probe(c, A.owner, `select public.owner_invoice($1)`, [binv])).error || '', /not_found/);
    assert.match((await probe(c, A.owner, `select public.owner_payments($1)`, [B.id])).error || '', /not_found/);
    const inv = await invoice(c, A);
    const list = JSON.stringify((await as(c, A.staff, `select public.owner_payments($1) j`, [A.id])).rows[0].j);
    assert.ok(list.includes(inv));
    assert.ok(!list.includes(binv), 'owner_payments lists another company\'s invoice');
    assert.doesNotMatch(list, /local-fake-tap-key|sk_(live|test)_|ربو/);
  });
});

t('payment notifications reach the payer only, never the other guardian or another company', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const mom = await coGuardian(c, A);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    await confirm(c, pid, 'chg_FAIL000001', 'DECLINED', 35000, 'SAR', meta(pid, inv, A.id));
    const n = await one(c, `select count(*) filter (where user_id=$2)::int payer, count(*) filter (where user_id=$3)::int mom
                              from public.notifications where kind='payment_failed' and data->>'invoice_id'=$1`, [inv, A.parent, mom.user]);
    assert.deepEqual(n, { payer: 1, mom: 0 });
  });
});

// ============================================================================== round 4 (0400)
t('P4-10 rule: a discount must leave at least 1.00 SAR (100 halalas); a full waiver is cancel_invoice (with a reason)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invoice(c, A);
    for (const d of [34901, 34950, 34999]) {
      const r = await probe(c, A.owner, `select public.discount_invoice($1, $2, 'منحة كاملة')`, [inv, d]);
      assert.match(r.error || 'ok', /discount_too_big/, `discount ${d} leaves ${35000 - d} halalas (below Tap's minimum)`);
    }
    assert.ok((await probe(c, A.owner, `select public.discount_invoice($1, 34900, 'منحة')`, [inv])).ok);
    assert.ok((await probe(c, A.owner, `select public.cancel_invoice($1, 'إعفاء كامل')`, [inv])).ok, 'waiver = cancel');
  });
});

t('P4-1 (note b): a stale payment is never reused, cannot get a charge, and a late capture on its old page ends refund_due', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const mom = await coGuardian(c, A);
    const inv = await invoice(c, A);
    // (1) stale payment WITHOUT a charge: the discount makes it unusable at once
    const p0 = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    assert.ok((await as(c, A.owner, `select public.discount_invoice($1, 5000, 'خصم أخوة')`, [inv])).ok);
    const att = await as(c, 'service', `select public.attach_tap_charge($1, 'chg_STALE00001')`, [p0]);
    assert.match(att.error || '', /charge_mismatch/, 'a Tap charge was attached to a payment of the old amount');
    const p1 = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    assert.notEqual(p1, p0);
    assert.equal((await one(c, `select amount_halalas a from public.payments where id=$1`, [p1])).a, 30000);
    // (2) stale payment WITH a charge (page opened, then > 30 min, then a second discount)
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_OLDPAGE001')`, [p1]);
    assert.match((await probe(c, mom.user, `select public.create_payment($1)`, [inv])).error || '', /payment_pending/, 'co-guardian not told a page is open');
    await age(c, p1);
    assert.ok((await as(c, A.owner, `select public.discount_invoice($1, 10000, 'خصم إضافي')`, [inv])).ok);
    const p2 = (await as(c, mom.user, `select public.create_payment($1) id`, [inv])).rows[0].id;
    assert.equal((await one(c, `select amount_halalas a from public.payments where id=$1`, [p2])).a, 25000);
    // the new payment pays the invoice; the old page is paid later anyway -> refund_due, never a second "paid"
    const r2 = (await confirm(c, p2, 'chg_NEWPAGE001', 'CAPTURED', 25000, 'SAR', meta(p2, inv, A.id))).rows[0].j;
    assert.equal(r2.invoice_status, 'paid');
    const r1 = (await confirm(c, p1, 'chg_OLDPAGE001', 'CAPTURED', 30000, 'SAR', meta(p1, inv, A.id))).rows[0].j;
    assert.equal(r1.status, 'refund_due');
    // and the other order: the old page first -> refund_due, invoice still due and payable
    const inv2 = await invoice(c, A);
    const q1 = (await as(c, A.parent, `select public.create_payment($1) id`, [inv2])).rows[0].id;
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_OLDPAGE002')`, [q1]);
    await age(c, q1);
    await as(c, A.owner, `select public.discount_invoice($1, 5000, 'خصم أخوة')`, [inv2]);
    const x = (await confirm(c, q1, 'chg_OLDPAGE002', 'CAPTURED', 35000, 'SAR', meta(q1, inv2, A.id))).rows[0].j;
    assert.deepEqual([x.status, x.invoice_status], ['refund_due', 'due']);
    assert.ok((await probe(c, mom.user, `select public.create_payment($1)`, [inv2])).ok, 'a refund_due payment still blocks the invoice');
    assert.equal((await one(c, `select count(*)::int n from public.payments where invoice_id=$1 and status='captured'`, [inv])).n, 1);
  });
});

t('refund_due + mark_payment_refunded: owner only, only for an open refund, once, audited; refunds readable by managers only', async () => {
  await tx(async (c) => {
    const { A, B, admin } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_REFUND0001')`, [pid]);
    await age(c, pid);
    await as(c, A.owner, `select public.cancel_invoice($1, 'انسحب الطالب')`, [inv]);
    await confirm(c, pid, 'chg_REFUND0001', 'CAPTURED', 35000, 'SAR', meta(pid, inv, A.id));
    for (const uid of [A.staff, A.parent, A.driver, B.owner, admin]) {
      assert.match((await probe(c, uid, `select public.mark_payment_refunded($1, 'تم الرد')`, [pid])).error || '', /not_found/);
    }
    assert.match((await probe(c, A.owner, `select public.mark_payment_refunded($1, 'x')`, [pid])).error || '', /invalid_input/);
    assert.ok((await as(c, A.owner, `select public.mark_payment_refunded($1, 'تم الرد من لوحة Tap')`, [pid])).ok);
    assert.match((await probe(c, A.owner, `select public.mark_payment_refunded($1, 'مرة ثانية')`, [pid])).error || '', /invalid_state/);
    assert.equal((await one(c, `select count(*)::int n from public.audit_log where action='payment.refund' and entity_id=$1`, [pid])).n, 1);
    assert.equal((await as(c, A.owner, `select public.owner_invoice($1) j`, [inv])).rows[0].j.needs_refund, false);
    // a normal captured payment is not "refundable" through this path
    const inv2 = await invoice(c, A);
    const p2 = (await as(c, A.parent, `select public.create_payment($1) id`, [inv2])).rows[0].id;
    await confirm(c, p2, 'chg_NORMAL0001', 'CAPTURED', 35000, 'SAR', meta(p2, inv2, A.id));
    assert.match((await probe(c, A.owner, `select public.mark_payment_refunded($1, 'رد')`, [p2])).error || '', /invalid_state/);
    // payment_refunds: managers of A read; parent and B see nothing; nobody writes
    const cnt = async (uid) => (await probe(c, uid, `select count(*)::int n from public.payment_refunds`)).rows[0].n;
    assert.deepEqual([await cnt(A.staff), await cnt(A.parent), await cnt(B.owner)], [1, 0, 0]);
    for (const uid of [A.owner, A.staff]) {
      assert.equal((await probe(c, uid, `insert into public.payment_refunds(company_id, payment_id, note) values ($1,$2,'abc')`, [A.id, p2])).ok, false);
      assert.equal((await probe(c, uid, `delete from public.payment_refunds`)).ok, false);
    }
  });
});

t('P4-5 pay_status_check: family only; 60 checks per 10 min per user; Tap at most once per 10 s per payment', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    for (const uid of [A.parent2, B.parent, A.owner]) {
      assert.match((await probe(c, uid, `select public.pay_status_check($1)`, [pid])).error || '', /not_found/);
    }
    assert.equal((await as(c, A.parent, `select public.pay_status_check($1) b`, [pid])).rows[0].b, false, 'Tap asked without a charge');
    await as(c, 'service', `select public.attach_tap_charge($1, 'chg_STATUS0001')`, [pid]);
    const answers = [];
    for (let i = 0; i < 5; i++) answers.push((await as(c, A.parent, `select public.pay_status_check($1) b`, [pid])).rows[0].b);
    assert.deepEqual(answers, [true, false, false, false, false]);
    let last;
    for (let i = 0; i < 60; i++) last = await as(c, A.parent, `select public.pay_status_check($1) b`, [pid]);
    assert.match(last.error || '', /rate_limited/, 'no per-user limit on pay-status');
  });
});

t('P4-6 live/test mode: a key of the other mode is refused; a charge of the other mode, or without live_mode, never settles a live company', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const set = (k) => one(c, `insert into vault.secrets(name, secret) values ('tap_secret_' || $1, $2) returning id`, [A.id, k]);
    await one(c, `delete from vault.secrets where name = 'tap_secret_' || $1 returning 1`, [A.id]);
    await set('sk_test_fake_for_this_test');
    assert.match((await as(c, 'service', `select public.pay_tap_secret($1)`, [A.id])).error || '', /tap_key_mode/);
    await one(c, `update public.companies set tap_live_mode = false where id=$1 returning id`, [A.id]);
    assert.ok((await as(c, 'service', `select public.pay_tap_secret($1)`, [A.id])).ok);
    await one(c, `update vault.secrets set secret = 'sk_live_fake_for_this_test' where name = 'tap_secret_' || $1 returning id`, [A.id]);
    assert.match((await as(c, 'service', `select public.pay_tap_secret($1)`, [A.id])).error || '', /tap_key_mode/);
    await one(c, `update public.companies set tap_live_mode = true where id=$1 returning id`, [A.id]);
    // clients cannot flip the mode
    for (const uid of [A.owner, A.staff]) {
      assert.equal((await probe(c, uid, `update public.companies set tap_live_mode = false where id='${A.id}'`)).rowCount ?? 0, 0);
    }
    const inv = await invoice(c, A);
    const pid = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    const m = meta(pid, inv, A.id);
    const test = await as(c, 'service', `select public.confirm_tap_charge($1,'chg_MODE000001','CAPTURED',35000,'SAR',$2::jsonb,null,false) j`, [pid, m]);
    assert.equal(test.rows[0].j.ok, false, 'a test-mode charge paid a live company invoice');
    const unknown = await as(c, 'service', `select public.confirm_tap_charge($1,'chg_MODE000001','CAPTURED',35000,'SAR',$2::jsonb,null,null) j`, [pid, m]);
    assert.equal(unknown.rows[0].j.ok, false, 'a charge without live_mode settles a live company (fail-open)');
  });
});

t('P4-4/P4-7 pay_due_rechecks is service_role only, expires charge-less payments after 30 min, lists only pending charges', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    for (const uid of [A.owner, A.parent]) {
      assert.match((await probe(c, uid, `select public.pay_due_rechecks(50)`)).error || '', /permission denied/);
      assert.match((await probe(c, uid, `select public.pay_claim_charge($1)`, [A.id])).error || '', /permission denied/);
    }
    const inv = await invoice(c, A);
    const p0 = (await as(c, A.parent, `select public.create_payment($1) id`, [inv])).rows[0].id;
    await one(c, `update public.payments set created_at = now() - interval '31 minutes' where id=$1 returning id`, [p0]);
    const r = (await as(c, 'service', `select public.pay_due_rechecks(50) j`)).rows[0].j;
    assert.ok(r.expired >= 1);
    assert.equal((await one(c, `select status from public.payments where id=$1`, [p0])).status, 'canceled');
    assert.ok(!JSON.stringify(r).match(/sk_|secret|phone|full_name/));
    // an expired payment that Tap captures after all (webhook) still lands as refund_due or paid, never lost
    const late = (await confirm(c, p0, 'chg_LATE0000X1', 'CAPTURED', 35000, 'SAR', meta(p0, inv, A.id))).rows[0].j;
    assert.ok(late.ok && ['captured', 'refund_due'].includes(late.status), JSON.stringify(late));
  });
});

t('P4-9 invoice numbers count per company; clients cannot touch the counter', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const a1 = await invoice(c, A); const a2 = await invoice(c, A); const b1 = await invoice(c, B);
    const no = async (id) => (await one(c, `select invoice_no n from public.fee_invoices where id=$1`, [id])).n;
    assert.equal(Number(await no(a2)) - Number(await no(a1)), 1);
    assert.ok(Number(await no(b1)) <= 1003, 'B\'s numbers reveal A\'s volume');
    for (const uid of [A.owner, A.staff]) {
      const r = await probe(c, uid, `update public.companies set last_invoice_no = 1 where id='${A.id}'`);
      assert.ok(!r.ok || r.rowCount === 0);
    }
  });
});
