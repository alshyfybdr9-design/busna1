// Stage 4: fees and payments (docs/security.md R-70..R-77, F-1). Edge-function logic: 11-pay-edge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';

const NF = pgError('not_found');
const DENIED = pgError('42501');
const STAFF = '0d000000-0000-4000-8000-0000000000aa';
async function addStaff(db) {
  await db.admin(`insert into auth.users(id, phone) values ($1, '966500000777') on conflict do nothing`, [STAFF]);
  await db.admin(`insert into public.memberships(company_id, user_id, role, full_name) values ($1, $2, 'staff', 'موظفة تجريبية')`,
    [IDS.companyA, STAFF]);
}
const meta = (pid, inv, co = IDS.companyA) => ({ payment_id: pid, invoice_id: inv, company_id: co });
const confirm = (db, pid, inv, over = {}) => db.service('confirm_tap_charge', {
  p_payment: pid, p_charge_id: over.charge || 'chg_TEST0001', p_status: over.status || 'CAPTURED',
  p_amount_halalas: over.amount ?? 35000, p_currency: over.currency || 'SAR', p_metadata: over.metadata || meta(pid, inv),
  p_reference: over.reference || 'REF0001' });
const guardianId = async (db, uid) => (await db.admin(`select id from public.guardians where user_id = $1`, [uid]))[0].id;

test('parents read only their own children\'s invoices; totals, overdue, receipts, lines (VAT included)', () => withDb(async (db) => {
  const a1 = await db.rpc(IDS.parentA1, 'my_invoices');
  assert.equal(a1.total_due_halalas, 105000);
  assert.deepEqual(a1.invoices.map((i) => [i.student_name, i.period, i.status]).sort(),
    [['سارة', 'يناير 2027', 'due'], ['عمر', 'ديسمبر 2026', 'overdue'], ['عمر', 'يناير 2027', 'due']].sort());
  assert.deepEqual(a1.receipts.map((i) => [i.id, i.status, i.reference]), [[IDS.invSaraDec, 'paid', 'LOCAL-0001']]);
  const inv = a1.invoices.find((i) => i.id === IDS.invSaraJan);
  assert.deepEqual(inv.lines, [{ kind: 'fee', label: 'رسوم النقل الشهرية', amount_halalas: 35000 }]);
  assert.equal(inv.vat_included, true);
  assert.equal(inv.company_name, 'نقل الواحة (تجريبي)');
  const a2 = await db.rpc(IDS.parentA2, 'my_invoices');
  assert.deepEqual(a2.invoices.map((i) => i.id), [IDS.invLinaJan]);
  assert.deepEqual((await db.rpc(IDS.parentB1, 'my_invoices')).invoices.map((i) => i.id), [IDS.invYousefJan]);
  for (const who of [IDS.parentA2, IDS.parentB1, IDS.ownerA, IDS.driverA, IDS.ownerB]) {
    await assert.rejects(db.rpc(who, 'my_invoice', { p_invoice: IDS.invSaraJan }), NF);
  }
  const d = await db.rpc(IDS.parentA1, 'my_invoice', { p_invoice: IDS.invSaraJan });
  assert.equal(d.my_pending_payment, null);
  assert.equal((await db.rpc(IDS.ownerA, 'my_invoices')).invoices.length, 0);
  await assert.rejects(db.rpc(null, 'my_invoices'), DENIED);
}));

test('create_payment: own child only, due invoices only (F-1), reuses the open payment, rate limited', () => withDb(async (db) => {
  const pid = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan });
  assert.match(pid, /^[0-9a-f-]{36}$/);
  assert.equal(await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan }), pid, 'reuses the open payment');
  const [p] = await db.admin(`select amount_halalas, currency, status, tap_charge_id from public.payments where id = $1`, [pid]);
  assert.deepEqual(p, { amount_halalas: 35000, currency: 'SAR', status: 'pending', tap_charge_id: null });
  for (const who of [IDS.parentA2, IDS.parentB1, IDS.ownerA, IDS.driverA, IDS.ownerB, IDS.platformAdmin]) {
    await assert.rejects(db.rpc(who, 'create_payment', { p_invoice: IDS.invSaraJan }), NF);
  }
  await assert.rejects(db.rpc(null, 'create_payment', { p_invoice: IDS.invSaraJan }), DENIED);
  await assert.rejects(db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraDec }), pgError('invoice_not_payable'));
  await db.rpc(IDS.ownerA, 'cancel_invoice', { p_invoice: IDS.invOmarDec, p_reason: 'سُدّدت نقدًا' });
  await assert.rejects(db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invOmarDec }), pgError('invoice_not_payable'));
  // a second guardian of the same child cannot open a parallel payment
  await db.admin(`insert into public.student_guardians(company_id, student_id, guardian_id, relation) values ($1, $2, $3, 'mother')`,
    [IDS.companyA, IDS.sara, await guardianId(db, IDS.parentA2)]);
  await assert.rejects(db.rpc(IDS.parentA2, 'create_payment', { p_invoice: IDS.invSaraJan }), pgError('payment_pending'));
  // rate limit: 10 an hour per person (refused calls roll back their count)
  for (let i = 0; i < 8; i++) await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan });
  await assert.rejects(db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan }), pgError('rate_limited'));
}));

test('clients cannot set payment status or amount; the Tap functions are service_role only', () => withDb(async (db) => {
  const pid = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan });
  for (const who of [IDS.parentA1, IDS.ownerA, STAFF]) {
    await assert.rejects(db.as(who, `update public.payments set status = 'captured' where id = $1`, [pid]), DENIED);
    await assert.rejects(db.as(who, `update public.fee_invoices set status = 'paid', amount_halalas = 1 where id = $1`, [IDS.invSaraJan]), DENIED);
    await assert.rejects(db.rpc(who, 'confirm_tap_charge', { p_payment: pid, p_charge_id: 'chg_TEST0001', p_status: 'CAPTURED',
      p_amount_halalas: 35000, p_currency: 'SAR', p_metadata: meta(pid, IDS.invSaraJan), p_reference: null }), DENIED);
    await assert.rejects(db.rpc(who, 'attach_tap_charge', { p_payment: pid, p_charge_id: 'chg_TEST0001' }), DENIED);
    await assert.rejects(db.rpc(who, 'pay_tap_secret', { p_company: IDS.companyA }), DENIED);
    await assert.rejects(db.rpc(who, 'pay_charge_context', { p_payment: pid, p_charge_id: null }), DENIED);
  }
  await assert.rejects(db.rpc(null, 'pay_tap_secret', { p_company: IDS.companyA }), DENIED);
  assert.equal(await db.service('pay_tap_secret', { p_company: IDS.companyA }), 'local-fake-tap-key-company-a');
  await db.admin(`delete from vault.secrets where name = $1`, [`tap_secret_${IDS.companyB}`]);
  await assert.rejects(db.service('pay_tap_secret', { p_company: IDS.companyB }), pgError('tap_key_missing'));
  // even service_role cannot record a capture for another amount (trigger)
  await assert.rejects(db.admin(`update public.payments set status = 'captured', amount_halalas = 1 where id = $1`, [pid]), pgError('payment_mismatch'));
}));

test('confirm_tap_charge: checks amount, currency, charge id and metadata; idempotent; pays the invoice; tells the payer', () => withDb(async (db) => {
  const pid = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan });
  await db.service('attach_tap_charge', { p_payment: pid, p_charge_id: 'chg_TEST0001' });
  await db.service('attach_tap_charge', { p_payment: pid, p_charge_id: 'chg_TEST0001' });   // same again: fine
  await assert.rejects(db.service('attach_tap_charge', { p_payment: pid, p_charge_id: 'chg_OTHER0001' }), pgError('charge_mismatch'));
  // a Tap page is open: the parent sees «قيد التأكيد», the owner cannot change the amount
  assert.equal((await db.rpc(IDS.parentA1, 'my_invoice', { p_invoice: IDS.invSaraJan })).status, 'pending');
  await assert.rejects(db.rpc(IDS.ownerA, 'discount_invoice', { p_invoice: IDS.invSaraJan, p_discount_halalas: 5000, p_reason: 'خصم إخوان' }),
    pgError('payment_pending'));

  for (const over of [{ amount: 100 }, { currency: 'USD' }, { charge: 'chg_OTHER0001' },
    { metadata: meta(pid, IDS.invOmarJan) }, { metadata: meta(pid, IDS.invSaraJan, IDS.companyB) }, { metadata: {} }]) {
    const r = await confirm(db, pid, IDS.invSaraJan, over);
    assert.deepEqual([r.ok, r.error], [false, 'charge_mismatch'], JSON.stringify(over));
  }
  assert.equal((await db.admin(`select status from public.fee_invoices where id = $1`, [IDS.invSaraJan]))[0].status, 'due');
  assert.equal((await db.admin(`select count(*)::int n from public.audit_log where action = 'payment.mismatch' and entity_id = $1`, [pid]))[0].n, 6);

  // still in progress at Tap: nothing changes
  assert.equal((await confirm(db, pid, IDS.invSaraJan, { status: 'INITIATED' })).status, 'pending');
  const ok = await confirm(db, pid, IDS.invSaraJan);
  assert.deepEqual([ok.ok, ok.changed, ok.status, ok.invoice_status], [true, true, 'captured', 'paid']);
  const again = await confirm(db, pid, IDS.invSaraJan);
  assert.deepEqual([again.changed, again.status], [false, 'captured']);
  assert.equal((await confirm(db, pid, IDS.invSaraJan, { status: 'FAILED' })).status, 'captured', 'a later failure does not undo a capture');
  const n = await db.admin(`select user_id, kind, data from public.notifications where kind like 'payment_%'`);
  assert.deepEqual(n.map((x) => [x.user_id, x.kind, x.data.amount_halalas]), [[IDS.parentA1, 'payment_confirmed', 35000]]);
  const st = await db.rpc(IDS.parentA1, 'my_payment', { p_payment: pid });
  assert.deepEqual([st.status, st.invoice_status, st.reference], ['captured', 'paid', 'REF0001']);
  await assert.rejects(db.rpc(IDS.parentA2, 'my_payment', { p_payment: pid }), NF);
  // double pay refused
  await assert.rejects(db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan }), pgError('invoice_not_payable'));
  assert.ok((await db.rpc(IDS.parentA1, 'my_invoices')).receipts.some((r) => r.id === IDS.invSaraJan));
}));

test('a second capture for an already paid invoice is kept as needs_refund; failures notify and allow a new try', () => withDb(async (db) => {
  const p1 = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invOmarJan });
  await db.service('attach_tap_charge', { p_payment: p1, p_charge_id: 'chg_FAIL0001' });
  const f = await confirm(db, p1, IDS.invOmarJan, { charge: 'chg_FAIL0001', status: 'DECLINED' });
  assert.deepEqual([f.status, f.invoice_status], ['failed', 'due']);
  assert.equal((await db.admin(`select count(*)::int n from public.notifications where kind = 'payment_failed' and user_id = $1`, [IDS.parentA1]))[0].n, 1);
  const p2 = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invOmarJan });
  assert.notEqual(p2, p1);
  await db.service('attach_tap_charge', { p_payment: p2, p_charge_id: 'chg_OK0001' });
  await confirm(db, p2, IDS.invOmarJan, { charge: 'chg_OK0001' });
  // the declined charge turns out captured after all (Tap retried): the invoice is already paid
  const late = await confirm(db, p1, IDS.invOmarJan, { charge: 'chg_FAIL0001' });
  assert.deepEqual([late.needs_refund, late.status], [true, 'refund_due']);   // P4-2: final, blocks nothing
  const own = await db.rpc(IDS.ownerA, 'owner_invoice', { p_invoice: IDS.invOmarJan });
  assert.equal(own.needs_refund, true);
  assert.deepEqual(own.payments.map((p) => [p.status, p.needs_refund]), [['captured', false], ['refund_due', true]]);
  assert.equal((await db.admin(`select count(*)::int n from public.payments where invoice_id = $1 and status = 'captured'`, [IDS.invOmarJan]))[0].n, 1);
  // the owner records the refund (owner only, once, audited); the count clears
  await addStaff(db);
  for (const who of [STAFF, IDS.parentA1, IDS.ownerB, IDS.driverA]) {
    await assert.rejects(db.rpc(who, 'mark_payment_refunded', { p_payment: p1, p_note: 'رجعت من Tap' }), NF, who);
  }
  await assert.rejects(db.rpc(IDS.ownerA, 'mark_payment_refunded', { p_payment: p1, p_note: 'x' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'mark_payment_refunded', { p_payment: p2, p_note: 'رجعت من Tap' }), pgError('invalid_state'));
  assert.deepEqual(await db.rpc(IDS.ownerA, 'mark_payment_refunded', { p_payment: p1, p_note: 'رجعت من Tap' }), { payment_id: p1, refunded: true });
  await assert.rejects(db.rpc(IDS.ownerA, 'mark_payment_refunded', { p_payment: p1, p_note: 'مرة ثانية' }), pgError('invalid_state'));
  const after = await db.rpc(IDS.ownerA, 'owner_invoice', { p_invoice: IDS.invOmarJan });
  assert.equal(after.needs_refund, false);
  assert.equal(after.payments.find((p) => p.id === p1).refund_note, 'رجعت من Tap');
  assert.equal((await db.admin(`select count(*)::int n from public.audit_log where action = 'payment.refund' and entity_id = $1`, [p1]))[0].n, 1);
  await assert.rejects(db.as(IDS.ownerA, `insert into public.payment_refunds(company_id, payment_id, note) values ($1, $2, 'xyz')`, [IDS.companyA, p2]), DENIED);
}));

test('owner: fee plans (owner only), issue invoices (owner + staff, skips duplicates, tells guardians), cross-company refused', () => withDb(async (db) => {
  await addStaff(db);
  const ov = await db.rpc(STAFF, 'owner_payments', { p_company: IDS.companyA, p_period: null });
  assert.equal(ov.period, 'يناير 2027');
  assert.deepEqual([ov.totals.count, ov.totals.due_halalas, ov.totals.due_count], [3, 105000, 3]);
  assert.deepEqual(ov.periods.map((p) => p.period), ['يناير 2027', 'ديسمبر 2026']);
  const dec = await db.rpc(IDS.ownerA, 'owner_payments', { p_company: IDS.companyA, p_period: 'ديسمبر 2026' });
  assert.deepEqual([dec.totals.paid_count, dec.totals.overdue_count, dec.totals.overdue_halalas], [1, 1, 35000]);
  assert.equal(ov.plans.find((p) => p.id === IDS.planA).students, 3);
  for (const who of [IDS.ownerB, IDS.parentA1, IDS.driverA, IDS.platformAdmin]) {
    await assert.rejects(db.rpc(who, 'owner_payments', { p_company: IDS.companyA, p_period: null }), NF);
    await assert.rejects(db.rpc(who, 'owner_invoice', { p_invoice: IDS.invSaraJan }), NF);
    await assert.rejects(db.rpc(who, 'issue_invoices', { p_company: IDS.companyA, p_plan: IDS.planA, p_period: 'فبراير 2027',
      p_due_on: '2099-01-01' }), NF);
  }
  const plan = { p_company: IDS.companyA, p_plan: null, p_name: 'رسوم مدرسة الربيع', p_school: IDS.schoolA, p_route: null,
    p_period: 'month', p_amount_halalas: 40000 };
  await assert.rejects(db.rpc(STAFF, 'save_fee_plan', plan), NF);
  await assert.rejects(db.rpc(IDS.ownerB, 'save_fee_plan', plan), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'save_fee_plan', { ...plan, p_school: null, p_route: IDS.routeB1 }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'save_fee_plan', { ...plan, p_amount_halalas: 5 }), pgError('invalid_input'));
  const newPlan = await db.rpc(IDS.ownerA, 'save_fee_plan', plan);
  await assert.rejects(db.rpc(IDS.ownerB, 'set_fee_plan_active', { p_plan: newPlan, p_active: false }), NF);

  const today = (await db.admin(`select app.today_riyadh()::text d`))[0].d;
  await assert.rejects(db.rpc(STAFF, 'issue_invoices', { p_company: IDS.companyA, p_plan: IDS.planA2, p_period: 'الفصل الثاني',
    p_due_on: '2020-01-01' }), pgError('invalid_date'));
  const r = await db.rpc(STAFF, 'issue_invoices', { p_company: IDS.companyA, p_plan: IDS.planA2, p_period: 'الفصل الثاني', p_due_on: today });
  assert.deepEqual(r, { created: 1, skipped: 0, notified: 1 });
  assert.deepEqual(await db.rpc(IDS.ownerA, 'issue_invoices', { p_company: IDS.companyA, p_plan: IDS.planA2, p_period: 'الفصل الثاني', p_due_on: today }),
    { created: 0, skipped: 1, notified: 0 });
  const [n] = await db.admin(`select user_id, data from public.notifications where kind = 'invoice_issued'`);
  assert.deepEqual([n.user_id, n.data.amount_halalas, n.data.period], [IDS.parentA2, 120000, 'الفصل الثاني']);
  await assert.rejects(db.rpc(IDS.ownerA, 'issue_invoices', { p_company: IDS.companyA, p_plan: IDS.planA2, p_period: 'x', p_due_on: today }),
    pgError('invalid_input'));
  await db.rpc(IDS.ownerA, 'set_fee_plan_active', { p_plan: IDS.planA2, p_active: false });
  await assert.rejects(db.rpc(IDS.ownerA, 'issue_invoices', { p_company: IDS.companyA, p_plan: IDS.planA2, p_period: 'الفصل الثالث', p_due_on: today }),
    pgError('invalid_input'));
  // B's plan is not A's
  await assert.rejects(db.rpc(IDS.ownerA, 'issue_invoices', { p_company: IDS.companyA, p_plan: 'bc000000-0000-4000-8000-000000000001',
    p_period: 'مارس', p_due_on: today }), NF);
}));

test('owner: discount (owner only, reason, audited), cancel, mark refunded (status only)', () => withDb(async (db) => {
  await addStaff(db);
  const args = { p_invoice: IDS.invLinaJan, p_discount_halalas: 5000, p_reason: 'خصم إخوان' };
  for (const who of [STAFF, IDS.ownerB, IDS.parentA2]) await assert.rejects(db.rpc(who, 'discount_invoice', args), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'discount_invoice', { ...args, p_reason: '' }), pgError('invalid_input'));
  await assert.rejects(db.rpc(IDS.ownerA, 'discount_invoice', { ...args, p_discount_halalas: 35000 }), pgError('discount_too_big'));
  // P4-10: at least 1.00 SAR must stay (Tap's minimum); a full waiver is cancel_invoice
  for (const d of [34901, 34999]) await assert.rejects(db.rpc(IDS.ownerA, 'discount_invoice', { ...args, p_discount_halalas: d }), pgError('discount_too_big'));
  const d = await db.rpc(IDS.ownerA, 'discount_invoice', args);
  assert.deepEqual([d.subtotal_halalas, d.discount_halalas, d.amount_halalas, d.discount_reason], [35000, 5000, 30000, 'خصم إخوان']);
  const mine = await db.rpc(IDS.parentA2, 'my_invoice', { p_invoice: IDS.invLinaJan });
  assert.deepEqual(mine.lines.map((l) => [l.kind, l.amount_halalas]), [['fee', 35000], ['discount', -5000]]);
  const [au] = await db.admin(`select actor_user_id, data from public.audit_log where action = 'invoice.discount' and entity_id = $1`, [IDS.invLinaJan]);
  assert.deepEqual([au.actor_user_id, au.data.before_halalas, au.data.amount_halalas], [IDS.ownerA, 35000, 30000]);
  // the parent now pays the new amount
  const pid = await db.rpc(IDS.parentA2, 'create_payment', { p_invoice: IDS.invLinaJan });
  assert.equal((await db.admin(`select amount_halalas from public.payments where id = $1`, [pid]))[0].amount_halalas, 30000);

  for (const who of [STAFF, IDS.ownerB]) await assert.rejects(db.rpc(who, 'cancel_invoice', { p_invoice: IDS.invOmarJan, p_reason: 'انسحب' }), NF);
  await assert.rejects(db.rpc(IDS.ownerA, 'cancel_invoice', { p_invoice: IDS.invOmarJan, p_reason: '' }), pgError('invalid_input'));
  const c = await db.rpc(IDS.ownerA, 'cancel_invoice', { p_invoice: IDS.invOmarJan, p_reason: 'انسحب من النقل' });
  assert.equal(c.status, 'canceled');
  await assert.rejects(db.rpc(IDS.ownerA, 'cancel_invoice', { p_invoice: IDS.invOmarJan, p_reason: 'مرة ثانية' }), pgError('invalid_state'));

  await assert.rejects(db.rpc(IDS.ownerA, 'mark_invoice_refunded', { p_invoice: IDS.invSaraJan, p_note: 'رجعنا المبلغ' }), pgError('invalid_state'));
  for (const who of [STAFF, IDS.ownerB]) await assert.rejects(db.rpc(who, 'mark_invoice_refunded', { p_invoice: IDS.invSaraDec, p_note: 'رجعنا المبلغ' }), NF);
  const rf = await db.rpc(IDS.ownerA, 'mark_invoice_refunded', { p_invoice: IDS.invSaraDec, p_note: 'استرجاع من لوحة Tap' });
  assert.equal(rf.status, 'refunded');
  assert.equal((await db.admin(`select status from public.payments where invoice_id = $1`, [IDS.invSaraDec]))[0].status, 'captured',
    'the payment row keeps what Tap said; the refund is recorded on the invoice');
  const actions = (await db.admin(`select action from public.audit_log where action like 'invoice.%' order by id`)).map((x) => x.action);
  assert.deepEqual(actions, ['invoice.discount', 'invoice.cancel', 'invoice.refund']);
}));

test('P4-9 invoice numbers count per company; P4-5 pay_status_check is rate limited per user', () => withDb(async (db) => {
  const nos = await db.admin(`select company_id, invoice_no from public.fee_invoices order by company_id, invoice_no`);
  assert.deepEqual(nos.filter((x) => x.company_id === IDS.companyB).map((x) => Number(x.invoice_no)), [1001]);
  assert.deepEqual(nos.filter((x) => x.company_id === IDS.companyA).map((x) => Number(x.invoice_no)), [1001, 1002, 1003, 1004, 1005]);
  const r = await db.rpc(IDS.ownerB, 'issue_invoices', { p_company: IDS.companyB, p_plan: 'bc000000-0000-4000-8000-000000000001',
    p_period: 'فبراير 2027', p_due_on: (await db.admin(`select (app.today_riyadh() + 5)::text d`))[0].d });
  assert.equal(r.created, 1);
  assert.equal(Number((await db.admin(`select max(invoice_no) n from public.fee_invoices where company_id = $1`, [IDS.companyB]))[0].n), 1002);
  // pay_status_check: owner of the payment only; 60 per 10 minutes per user
  const pid = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan });
  await assert.rejects(db.rpc(IDS.parentA2, 'pay_status_check', { p_payment: pid }), NF);
  assert.equal(await db.rpc(IDS.parentA1, 'pay_status_check', { p_payment: pid }), false, 'no charge yet: nothing to ask Tap');
  for (let i = 1; i < 60; i++) await db.rpc(IDS.parentA1, 'pay_status_check', { p_payment: pid });
  await assert.rejects(db.rpc(IDS.parentA1, 'pay_status_check', { p_payment: pid }), pgError('rate_limited'));
}));

test('P5-3 live mode fails closed: a live company needs live_mode = true from Tap; a test company refuses a live charge', () => withDb(async (db) => {
  const pid = await db.rpc(IDS.parentA1, 'create_payment', { p_invoice: IDS.invSaraJan });
  const meta = { payment_id: pid, invoice_id: IDS.invSaraJan, company_id: IDS.companyA };
  const conf = (live) => db.service('confirm_tap_charge', { p_payment: pid, p_charge_id: 'chg_LIVE00001', p_status: 'CAPTURED',
    p_amount_halalas: 35000, p_currency: 'SAR', p_metadata: meta, p_reference: null, p_live_mode: live });
  await db.admin(`update public.companies set tap_live_mode = true where id = $1`, [IDS.companyA]);
  assert.equal((await conf(null)).ok, false, 'no live_mode settled a live company');
  assert.equal((await conf(false)).ok, false);
  await db.admin(`update public.companies set tap_live_mode = false where id = $1`, [IDS.companyA]);
  assert.equal((await conf(true)).ok, false, 'a live charge settled a test company');
  const ok = await conf(null);                                   // test company, Tap sandbox without the flag
  assert.deepEqual([ok.ok, ok.status], [true, 'captured']);
  const { chargeMatches } = await import('../../supabase/functions/_shared/tap.ts');
  const ctx = { payment_id: pid, invoice_id: IDS.invSaraJan, company_id: IDS.companyA, amount_halalas: 35000, currency: 'SAR', live_mode: true };
  const ch = { id: 'chg_X1234', status: 'CAPTURED', amount: 350, currency: 'SAR', metadata: meta };
  assert.equal(chargeMatches(ch, ctx), 'live_mode');
  assert.equal(chargeMatches({ ...ch, live_mode: true }, ctx), null);
  assert.equal(chargeMatches({ ...ch, live_mode: true }, { ...ctx, live_mode: false }), 'live_mode');
}));
