// =============================================================================
// DEV-ONLY demo data for payments (loaded only through demo.js, which only loads on localhost with
// ?demo=1). Same shapes as supabase/migrations/20261231000200_payments.sql and the pay-create /
// pay-status edge functions. There is NO Tap here: «Tap's page» is an in-app stand-in
// (#/pay/demo-tap) whose buttons choose the outcome. All names and amounts are MADE UP.
// =============================================================================

const MIN = 60_000;
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const riyadhDay = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const addDays = (day, n) => {
  const d = new Date(`${day}T12:00:00+03:00`);
  d.setUTCDate(d.getUTCDate() + n);
  return riyadhDay(d);
};
const month = (day) => new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { timeZone: 'Asia/Riyadh', month: 'long', year: 'numeric' })
  .format(new Date(`${day}T12:00:00+03:00`));
let seq = 0;
const uid = (p) => `demo-${p}-${++seq}-${Math.random().toString(36).slice(2, 6)}`;
const OPEN_MS = 30 * MIN;
const lines = (i) => [{ kind: 'fee', label: i.title, amount_halalas: i.subtotal_halalas },
  ...(i.discount_halalas ? [{ kind: 'discount', label: i.discount_reason, amount_halalas: -i.discount_halalas }] : [])];

function state(i, payments) {
  if (i.status !== 'due') return i.status;
  if (payments.some((p) => p.invoice_id === i.id && p.status === 'pending' && p.charge && Date.now() - p.updated < OPEN_MS)) return 'pending';
  return i.due_on < riyadhDay() ? 'overdue' : 'due';
}

// ================================================================== parent
export function buildParentPay(company) {
  const today = riyadhDay();
  const thisMonth = month(today);
  const lastMonth = month(addDays(today, -30));
  const inv = (id, no, student, name, period, status, dueOn, extra = {}) => ({
    id, invoice_no: no, title: 'رسوم النقل الشهرية', period, student_id: student, student_name: name, company_name: company.name,
    company_phone: '+966500000101', amount_halalas: 35000, subtotal_halalas: 35000, discount_halalas: 0, discount_reason: null,
    currency: 'SAR', vat_included: true, status, due_on: dueOn, paid_at: null, created_at: iso(-3 * 24 * 60 * MIN), reference: null, ...extra,
  });
  return {
    invoices: [
      inv('demo-inv-1', 1041, 'demo-sara', 'سارة محمد العتيبي', lastMonth, 'paid', addDays(today, -20),
        { paid_at: iso(-24 * 24 * 60 * MIN), reference: 'DEMO-7731', created_at: iso(-32 * 24 * 60 * MIN) }),
      inv('demo-inv-2', 1042, 'demo-omar', 'عمر محمد العتيبي', lastMonth, 'due', addDays(today, -5), { created_at: iso(-32 * 24 * 60 * MIN) }),
      inv('demo-inv-3', 1077, 'demo-sara', 'سارة محمد العتيبي', thisMonth, 'due', addDays(today, 10)),
      inv('demo-inv-4', 1078, 'demo-omar', 'عمر محمد العتيبي', thisMonth, 'due', addDays(today, 10),
        { subtotal_halalas: 35000, discount_halalas: 5000, discount_reason: 'خصم الأخ الثاني', amount_halalas: 30000 }),
    ],
    payments: [],
    // stage 8: per-child subscription (paid_until) and the packages parents choose from
    subs: { 'demo-sara': addDays(today, 20), 'demo-omar': addDays(today, -3) },
    plans: [
      { id: 'demo-plan-m', name: 'رسوم النقل الشهرية', period: 'month', amount_halalas: 35000 },
      { id: 'demo-plan-t', name: 'باقة الفصل الدراسي', period: 'term', amount_halalas: 95000 },
    ],
  };
}

const addMonths = (day, m) => {
  const d = new Date(`${day}T12:00:00+03:00`);
  d.setUTCMonth(d.getUTCMonth() + m);
  return riyadhDay(d);
};

/** rpcs + edge functions for the parent. notify(kind, data, student) adds to the demo notifications. */
export function parentPayRpcs({ P, fail, notify }) {
  const invOf = (id) => P().invoices.find((i) => i.id === id) || fail('not_found');
  const KEYS = ['id', 'invoice_no', 'title', 'period', 'student_id', 'student_name', 'company_name', 'company_phone', 'amount_halalas',
    'subtotal_halalas', 'discount_halalas', 'currency', 'vat_included', 'status', 'due_on', 'paid_at', 'created_at', 'lines', 'reference'];
  const json = (i) => {
    const full = { ...i, lines: lines(i), status: state(i, P().payments) };
    return Object.fromEntries(KEYS.map((k) => [k, full[k] ?? null]));
  };
  const settle = (p) => {
    // what the server would learn from Tap (webhook / pay-status re-fetch)
    if (p.status !== 'pending' || !p.outcome) return;
    if (p.outcome === 'slow' && Date.now() < p.slowUntil) return;
    const i = invOf(p.invoice_id);
    p.status = p.outcome === 'slow' ? 'captured' : p.outcome;
    p.updated = Date.now();
    if (p.status === 'captured') {
      Object.assign(i, { status: 'paid', paid_at: iso(0), reference: `DEMO-${Math.floor(1000 + Math.random() * 8999)}` });
      p.reference = i.reference;
      if (i.sub_months) {
        const w = P();
        w.subs ||= {};
        const today = riyadhDay();
        const from = w.subs[i.student_id] && w.subs[i.student_id] > today ? w.subs[i.student_id] : today;
        w.subs[i.student_id] = addMonths(from, i.sub_months);
      }
      notify('payment_confirmed', { invoice_id: i.id, period: i.period, amount_halalas: i.amount_halalas }, i.student_id);
    } else if (p.status === 'failed') {
      notify('payment_failed', { invoice_id: i.id, period: i.period }, i.student_id);
    }
  };
  const payJson = (p) => {
    const i = invOf(p.invoice_id);
    return { payment_id: p.id, invoice_id: i.id, student_id: i.student_id, invoice_no: i.invoice_no, period: i.period || i.title, status: p.status, invoice_status: state(i, P().payments),
      amount_halalas: p.amount_halalas, paid_at: p.status === 'captured' ? i.paid_at : null, reference: p.status === 'captured' ? p.reference : null,
      created_at: p.created_at };
  };
  const payOf = (id) => P().payments.find((p) => p.id === id) || fail('not_found');

  const rpcs = {
    my_invoices() {
      const w = P();
      w.payments.forEach(settle);
      const all = w.invoices.map(json);
      return {
        total_due_halalas: w.invoices.filter((i) => i.status === 'due').reduce((a, i) => a + i.amount_halalas, 0),
        invoices: all.filter((i) => !['paid', 'refunded'].includes(i.status))
          .sort((a, b) => (a.status === 'canceled') - (b.status === 'canceled') || a.due_on.localeCompare(b.due_on)),
        receipts: all.filter((i) => ['paid', 'refunded'].includes(i.status)).sort((a, b) => b.paid_at.localeCompare(a.paid_at)),
      };
    },
    my_invoice({ p_invoice }) {
      P().payments.forEach(settle);
      const i = invOf(p_invoice);
      const mine = P().payments.find((p) => p.invoice_id === i.id && p.status === 'pending');
      return { ...json(i), my_pending_payment: mine ? mine.id : null };
    },
    create_payment({ p_invoice }) {
      const i = invOf(p_invoice);
      if (i.status !== 'due') fail('invoice_not_payable');
      const open = P().payments.find((p) => p.invoice_id === i.id && p.status === 'pending');
      if (open) return open.id;
      const p = { id: uid('pay'), invoice_id: i.id, amount_halalas: i.amount_halalas, status: 'pending', charge: null, outcome: null,
        created_at: iso(0), updated: Date.now() };
      P().payments.push(p);
      return p.id;
    },
    my_payment({ p_payment }) {
      const p = payOf(p_payment);
      settle(p);
      return payJson(p);
    },
    my_subscriptions() {
      const w = P();
      w.payments.forEach(settle);
      return Object.entries(w.subs || {}).map(([student_id, paid_until]) => ({ student_id, paid_until, active: paid_until >= riyadhDay() }));
    },
    child_packages({ p_student }) {
      const w = P();
      w.payments.forEach(settle);
      if (!(p_student in (w.subs || {}))) fail('not_found');
      const paid_until = w.subs[p_student];
      const open = w.invoices.find((i) => i.student_id === p_student && i.status === 'due' && i.sub_months);
      return {
        student_id: p_student, paid_until, active: !!paid_until && paid_until >= riyadhDay(), plans: w.plans.map((x) => ({ ...x })),
        receipts: w.invoices.filter((i) => i.student_id === p_student && ['paid', 'refunded'].includes(i.status))
          .sort((a, b) => b.paid_at.localeCompare(a.paid_at))
          .map((i) => ({ invoice_id: i.id, invoice_no: i.invoice_no, title: i.title, amount_halalas: i.amount_halalas, status: i.status, paid_at: i.paid_at, months: i.sub_months || null })),
        open: open ? { invoice_id: open.id, plan_id: open.plan_id, amount_halalas: open.amount_halalas, title: open.title } : null,
      };
    },
    subscribe_child({ p_student, p_plan }) {
      const w = P();
      if (!(p_student in (w.subs || {}))) fail('not_found');
      const f = w.plans.find((x) => x.id === p_plan) || fail('plan_not_available');
      const same = w.invoices.find((i) => i.student_id === p_student && i.plan_id === f.id && i.status === 'due' && i.sub_months);
      if (same) return { invoice_id: same.id, reused: true };
      w.invoices.filter((i) => i.student_id === p_student && i.status === 'due' && i.sub_months).forEach((i) => { i.status = 'canceled'; });
      const any = w.invoices.find((i) => i.student_id === p_student) || {};
      const i = { id: uid('inv'), invoice_no: 1100 + w.invoices.length, title: f.name, period: null, student_id: p_student, student_name: any.student_name || '',
        company_name: any.company_name || '', company_phone: any.company_phone || null, amount_halalas: f.amount_halalas, subtotal_halalas: f.amount_halalas,
        discount_halalas: 0, discount_reason: null, currency: 'SAR', vat_included: true, status: 'due', due_on: riyadhDay(), paid_at: null,
        created_at: iso(0), reference: null, plan_id: f.id, sub_months: f.period === 'term' ? 3 : 1 };
      w.invoices.push(i);
      return { invoice_id: i.id, reused: false };
    },
    /** DEMO ONLY: the stand-in Tap page records what the "card holder" chose. */
    demo_tap_outcome({ p_payment, p_outcome }) {
      const p = payOf(p_payment);
      if (p.status !== 'pending' || !['captured', 'failed', 'canceled', 'slow'].includes(p_outcome)) fail('invalid_state');
      p.outcome = p_outcome;
      p.slowUntil = Date.now() + 45_000;
      return { ok: true };
    },
  };

  const functions = {
    'pay-create'({ invoice_id }) {
      const pid = rpcs.create_payment({ p_invoice: invoice_id });
      const p = payOf(pid);
      p.charge = p.charge || `chg_DEMO${Math.random().toString(36).slice(2, 10)}`;
      p.updated = Date.now();
      return { url: `${location.origin}${location.pathname}${location.search}#/pay/demo-tap?pid=${pid}` };
    },
    'pay-status'({ payment_id }) {
      return rpcs.my_payment({ p_payment: payment_id });
    },
  };
  return { rpcs, functions };
}

// =================================================================== owner
export function buildOwnerPay(w) {
  const today = riyadhDay();
  const plans = [
    { id: 'demo-fp1', name: 'رسوم النقل الشهرية', school_id: null, route_id: null, period: 'month', amount_halalas: 35000, is_active: true },
    { id: 'demo-fp2', name: 'رسوم الفصل - بنين', school_id: 'demo-sc2', route_id: null, period: 'term', amount_halalas: 95000, is_active: true },
    { id: 'demo-fp3', name: 'رسوم قديمة', school_id: null, route_id: 'demo-r3', period: 'month', amount_halalas: 30000, is_active: false },
  ];
  const invoices = [];
  const payments = [];
  let no = 1001;
  const active = w.students.filter((s) => s.status === 'active');
  const issue = (period, dueOn, created, fate) => active.forEach((s, k) => {
    const i = { id: uid('inv'), invoice_no: no++, plan_id: 'demo-fp1', title: plans[0].name, period, student_id: s.id, subtotal_halalas: 35000,
      discount_halalas: 0, discount_reason: null, amount_halalas: 35000, status: 'due', due_on: dueOn, paid_at: null, created_at: created,
      canceled_reason: null, refund_note: null };
    if (k % 9 === 4) Object.assign(i, { discount_halalas: 5000, discount_reason: 'خصم الأخ الثاني', amount_halalas: 30000 });
    fate(i, k);
    invoices.push(i);
  });
  const pay = (i, status, ago, extra = {}) => payments.push({ id: uid('pay'), invoice_id: i.id, status, amount_halalas: i.amount_halalas,
    created_at: iso(-ago), verified_at: status === 'captured' ? iso(-ago + MIN) : null, tap_charge_id: `chg_DEMO${no}${payments.length}`,
    tap_reference: status === 'captured' ? `DEMO-${4000 + payments.length}` : null, tap_status: status.toUpperCase(), needs_refund: false,
    payer_name: (w.guardians?.[i.student_id] || [])[0]?.full_name || 'ولي أمر', updated: Date.now() - ago, ...extra });
  issue(month(addDays(today, -30)), addDays(today, -20), iso(-32 * 24 * 60 * MIN), (i, k) => {
    if (k % 7 === 3) return;                       // still unpaid → overdue
    if (k === 10) { Object.assign(i, { status: 'canceled', canceled_reason: 'انسحب من النقل' }); return; }
    Object.assign(i, { status: 'paid', paid_at: iso(-(22 + (k % 6)) * 24 * 60 * MIN) });
    pay(i, 'captured', (22 + (k % 6)) * 24 * 60 * MIN);
    if (k === 2) { Object.assign(i, { status: 'refunded', refund_note: 'استرجاع من لوحة Tap بعد الانسحاب' }); }
  });
  issue(month(today), addDays(today, 10), iso(-2 * 24 * 60 * MIN), (i, k) => {
    if (k % 3 === 0) {
      Object.assign(i, { status: 'paid', paid_at: iso(-(k % 2 + 1) * 24 * 60 * MIN) });
      pay(i, 'captured', (k % 2 + 1) * 24 * 60 * MIN);
      if (k === 6) pay(i, 'refund_due', 20 * 60 * MIN, { needs_refund: true, tap_status: 'CAPTURED', verified_at: iso(-19 * MIN) });   // a second capture
    } else if (k === 5) {
      pay(i, 'failed', 3 * 60 * MIN);
    } else if (k === 8) {
      pay(i, 'pending', 4 * MIN);
    }
  });
  // stage 8: subscription end per student (most active, some expired or never), company student cap
  const subs = {};
  active.forEach((s, k) => { subs[s.id] = k % 5 === 1 ? addDays(today, -(k % 4) - 1) : k % 7 === 6 ? null : addDays(today, 5 + (k * 3) % 40); });
  return { plans, invoices, payments, subs };
}

export function ownerPayRpcs({ W, PW, fail, me }) {
  const company = (p) => { const w = W(); if (p !== w.co.id) fail('not_found'); return w; };
  const owner = () => { if (me().role !== 'owner') fail('not_found'); };
  const invOf = (id) => PW().invoices.find((i) => i.id === id) || fail('not_found');
  const st = (w, sid) => w.students.find((s) => s.id === sid);
  const row = (w, i) => {
    const s = st(w, i.student_id);
    return {
      id: i.id, invoice_no: i.invoice_no, title: i.title, period: i.period, plan_id: i.plan_id, student_id: i.student_id,
      student_name: s?.full_name || null, school_name: w.schools.find((x) => x.id === s?.school_id)?.name || null,
      route_name: w.routes.find((x) => x.id === s?.route_id)?.name || null, subtotal_halalas: i.subtotal_halalas,
      discount_halalas: i.discount_halalas, discount_reason: i.discount_reason, amount_halalas: i.amount_halalas,
      status: state(i, PW().payments), due_on: i.due_on, paid_at: i.paid_at, created_at: i.created_at, canceled_reason: i.canceled_reason,
      refund_note: i.refund_note, guardians: (w.guardians?.[i.student_id] || []).length,
      needs_refund: PW().payments.some((p) => p.invoice_id === i.id && p.needs_refund && !p.refunded_at),
    };
  };
  const covers = (w, f) => w.students.filter((s) => s.status === 'active' && (!f.school_id || s.school_id === f.school_id)
    && (!f.route_id || s.route_id === f.route_id));
  const capJson = (w) => {
    const plan = w.platformPlanMax ?? 300;
    const cap = 'studentCap' in w ? w.studentCap : 50;
    return { cap, plan_max: plan, effective: cap == null ? plan : Math.min(cap, plan), used: w.students.filter((s) => s.status === 'active').length };
  };
  const openPay = (i) => PW().payments.some((p) => p.invoice_id === i.id && p.status === 'pending' && Date.now() - p.updated < OPEN_MS);

  return {
    owner_payments({ p_company, p_period }) {
      const w = company(p_company);
      const pw = PW();
      const periods = [...new Map(pw.invoices.slice().sort((a, b) => b.created_at.localeCompare(a.created_at))
        .map((i) => [i.period, { period: i.period, invoices: pw.invoices.filter((x) => x.period === i.period).length }])).values()];
      const period = p_period || periods[0]?.period || null;
      const inv = pw.invoices.filter((i) => !period || i.period === period).map((i) => row(w, i));
      const sum = (f) => inv.filter(f).reduce((a, i) => a + i.amount_halalas, 0);
      const cnt = (f) => inv.filter(f).length;
      return {
        company: { ...w.co }, my_role: me().role === 'staff' ? 'staff' : 'owner',
        plans: pw.plans.map((f) => ({ ...f, school_name: w.schools.find((x) => x.id === f.school_id)?.name || null,
          route_name: w.routes.find((x) => x.id === f.route_id)?.name || null, students: covers(w, f).length }))
          .sort((a, b) => (b.is_active - a.is_active) || a.name.localeCompare(b.name, 'ar')),
        periods, period,
        totals: {
          count: inv.length, due_count: cnt((i) => ['due', 'pending'].includes(i.status)), due_halalas: sum((i) => ['due', 'pending'].includes(i.status)),
          overdue_count: cnt((i) => i.status === 'overdue'), overdue_halalas: sum((i) => i.status === 'overdue'),
          paid_count: cnt((i) => i.status === 'paid'), paid_halalas: sum((i) => i.status === 'paid'),
          refunded_count: cnt((i) => i.status === 'refunded'), canceled_count: cnt((i) => i.status === 'canceled'),
          needs_refund_count: pw.payments.filter((p) => p.needs_refund && !p.refunded_at && inv.some((i) => i.id === p.invoice_id)).length,
        },
        invoices: inv.sort((a, b) => (b.status === 'overdue') - (a.status === 'overdue') || (a.status === 'canceled') - (b.status === 'canceled')
          || b.invoice_no - a.invoice_no),
      };
    },
    owner_invoice({ p_invoice }) {
      const w = W();
      const i = invOf(p_invoice);
      return { ...row(w, i), lines: lines(i), payments: PW().payments.filter((p) => p.invoice_id === i.id)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .map((p) => ({ id: p.id, status: p.status, amount_halalas: p.amount_halalas, created_at: p.created_at, verified_at: p.verified_at,
          tap_charge_id: p.tap_charge_id, tap_reference: p.tap_reference, tap_status: p.tap_status, needs_refund: p.needs_refund && !p.refunded_at,
          refunded_at: p.refunded_at || null, refund_note: p.refund_note || null, payer_name: p.payer_name })) };
    },
    // stage 8: «الإيرادات» in the overview
    owner_revenue({ p_company }) {
      const w = company(p_company);
      const pw = PW();
      const today = riyadhDay();
      const monthStart = `${today.slice(0, 8)}01`;
      const paid = pw.invoices.filter((i) => i.status === 'paid' && i.paid_at);
      const day = (x) => riyadhDay(new Date(x));
      const sum = (f) => paid.filter(f).reduce((a, i) => a + i.amount_halalas, 0);
      const act = w.students.filter((s) => s.status === 'active');
      const live = act.filter((s) => (pw.subs[s.id] || '') >= today).length;
      return {
        my_role: me().role === 'staff' ? 'staff' : 'owner',
        month_halalas: sum((i) => day(i.paid_at) >= monthStart),
        last30_halalas: sum((i) => day(i.paid_at) >= addDays(today, -30)),
        paid_this_month: paid.filter((i) => day(i.paid_at) >= monthStart).length,
        active_subscriptions: live,
        expired_subscriptions: act.length - live,
        recent: paid.slice().sort((a, b) => b.paid_at.localeCompare(a.paid_at)).slice(0, 10).map((i) => ({
          invoice_id: i.id, student_id: i.student_id, student_name: st(w, i.student_id)?.full_name || null, package: i.title,
          amount_halalas: i.amount_halalas, paid_at: i.paid_at })),
        needs_refund: pw.payments.filter((p) => p.needs_refund && !p.refunded_at).map((p) => {
          const i = invOf(p.invoice_id);
          return { payment_id: p.id, invoice_id: i.id, student_name: st(w, i.student_id)?.full_name || null, amount_halalas: p.amount_halalas,
            at: p.verified_at || p.created_at, status: p.status };
        }),
      };
    },
    // stage 9: same shape as public.owner_charts (counts and sums only)
    owner_charts({ p_company }) {
      const w = company(p_company);
      const pw = PW();
      const today = riyadhDay();
      const ym = (d) => d.slice(0, 7);
      const months = [];
      for (let m = 5; m >= 0; m -= 1) {
        const d = new Date(`${today.slice(0, 8)}15T12:00:00+03:00`);
        d.setUTCMonth(d.getUTCMonth() - m);
        months.push(riyadhDay(d).slice(0, 7));
      }
      const history = [980000, 1050000, 1120000, 1190000, 0, 0];   // made-up older months for the demo
      const act = w.students.filter((s) => s.status === 'active');
      return {
        revenue: months.map((m, i) => ({ month: m, halalas: history[i] + pw.invoices
          .filter((x) => x.status === 'paid' && x.paid_at && ym(riyadhDay(new Date(x.paid_at))) === m).reduce((a, x) => a + x.amount_halalas, 0) })),
        boarding: Array.from({ length: 14 }, (_, k) => {
          const day = addDays(today, k - 13);
          const dow = new Date(`${day}T12:00:00+03:00`).getUTCDay();
          if (dow === 5 || dow === 6) return { day, trips: 0, boarded: 0, absent: 0 };
          const absent = 1 + ((k * 5) % 5);
          return { day, trips: 6, boarded: act.length - absent - (k % 3), absent };
        }),
        subscriptions: {
          active: act.filter((s) => (pw.subs[s.id] || '') >= today).length,
          expired: act.filter((s) => pw.subs[s.id] && pw.subs[s.id] < today).length,
          never: act.filter((s) => !pw.subs[s.id]).length,
        },
      };
    },
    owner_subscriptions({ p_company }) {
      const w = company(p_company);
      const today = riyadhDay();
      return w.students.filter((s) => s.status === 'active')
        .map((s) => ({ student_id: s.id, paid_until: PW().subs[s.id] || null, active: (PW().subs[s.id] || '') >= today }));
    },
    company_student_cap({ p_company }) { return capJson(company(p_company)); },
    set_student_cap({ p_company, p_cap }) {
      const w = company(p_company);
      owner();
      if (p_cap != null && !(Number.isInteger(p_cap) && p_cap >= 1 && p_cap <= 100000)) fail('invalid_input');
      if (p_cap != null && p_cap < w.students.filter((s) => s.status === 'active').length) fail('cap_below_usage');
      w.studentCap = p_cap ?? null;
      return capJson(w);
    },
    // security round 3 (P4-2): the owner records a refund done in the Tap dashboard
    mark_payment_refunded({ p_payment, p_note }) {
      owner();
      const p = PW().payments.find((x) => x.id === p_payment) || fail('not_found');
      const note = String(p_note || '').trim();
      if (note.length < 3 || note.length > 200) fail('invalid_input');
      if (!p.needs_refund || p.refunded_at) fail('invalid_state');
      Object.assign(p, { refunded_at: new Date().toISOString(), refund_note: note });
      return { payment_id: p.id, refunded: true };
    },
    save_fee_plan({ p_company, p_plan, p_name, p_school, p_route, p_period, p_amount_halalas }) {
      const w = company(p_company);
      owner();
      const name = String(p_name || '').trim();
      if (name.length < 2 || !['month', 'term'].includes(p_period) || !(p_amount_halalas >= 100 && p_amount_halalas <= 10000000)
        || (p_school && p_route) || (p_school && !w.schools.some((s) => s.id === p_school)) || (p_route && !w.routes.some((r) => r.id === p_route))) fail('invalid_input');
      let f = p_plan ? PW().plans.find((x) => x.id === p_plan) || fail('not_found') : null;
      if (!f) { f = { id: uid('fp'), is_active: true }; PW().plans.push(f); }
      Object.assign(f, { name, school_id: p_school || null, route_id: p_route || null, period: p_period, amount_halalas: p_amount_halalas });
      return f.id;
    },
    set_fee_plan_active({ p_plan, p_active }) {
      owner();
      const f = PW().plans.find((x) => x.id === p_plan) || fail('not_found');
      f.is_active = !!p_active;
      return null;
    },
    issue_invoices({ p_company, p_plan, p_period, p_due_on }) {
      const w = company(p_company);
      const f = PW().plans.find((x) => x.id === p_plan) || fail('not_found');
      const period = String(p_period || '').trim();
      if (!f.is_active || period.length < 2) fail('invalid_input');
      if (!p_due_on || p_due_on < riyadhDay() || p_due_on > addDays(riyadhDay(), 180)) fail('invalid_date');
      let created = 0;
      let skipped = 0;
      for (const s of covers(w, f)) {
        if (PW().invoices.some((i) => i.student_id === s.id && i.plan_id === f.id && i.period === period && i.status !== 'canceled')) { skipped += 1; continue; }
        const maxNo = Math.max(1000, ...PW().invoices.map((i) => i.invoice_no));
        PW().invoices.push({ id: uid('inv'), invoice_no: maxNo + 1, plan_id: f.id, title: f.name, period, student_id: s.id, subtotal_halalas: f.amount_halalas,
          discount_halalas: 0, discount_reason: null, amount_halalas: f.amount_halalas, status: 'due', due_on: p_due_on, paid_at: null,
          created_at: iso(0), canceled_reason: null, refund_note: null });
        created += 1;
      }
      return { created, skipped, notified: created };
    },
    discount_invoice({ p_invoice, p_discount_halalas, p_reason }) {
      owner();
      const i = invOf(p_invoice);
      if (i.status !== 'due') fail('invalid_state');
      const reason = String(p_reason || '').trim();
      if (!(p_discount_halalas >= 0) || (p_discount_halalas > 0 && reason.length < 3)) fail('invalid_input');
      if (p_discount_halalas >= i.subtotal_halalas) fail('discount_too_big');
      if (openPay(i)) fail('payment_pending');
      Object.assign(i, { discount_halalas: p_discount_halalas, discount_reason: p_discount_halalas ? reason : null,
        amount_halalas: i.subtotal_halalas - p_discount_halalas });
      return row(W(), i);
    },
    cancel_invoice({ p_invoice, p_reason }) {
      owner();
      const i = invOf(p_invoice);
      if (i.status !== 'due') fail('invalid_state');
      if (String(p_reason || '').trim().length < 3) fail('invalid_input');
      if (openPay(i)) fail('payment_pending');
      Object.assign(i, { status: 'canceled', canceled_reason: String(p_reason).trim() });
      return row(W(), i);
    },
    mark_invoice_refunded({ p_invoice, p_note }) {
      owner();
      const i = invOf(p_invoice);
      if (i.status !== 'paid') fail('invalid_state');
      if (String(p_note || '').trim().length < 3) fail('invalid_input');
      Object.assign(i, { status: 'refunded', refund_note: String(p_note).trim() });
      return row(W(), i);
    },
  };
}
