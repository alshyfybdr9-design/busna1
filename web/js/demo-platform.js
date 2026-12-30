// DEMO ONLY (?demo=1): made-up platform data for the local preview. Mirrors the shapes of the
// platform_* functions and company_subscription (supabase/migrations/…0600_platform.sql). Counts
// only, like the server: there is no child, parent or location data in here. Nothing is charged:
// «pay» in demo marks the invoice paid at once.
const DAY = 86_400_000;
const riyadhDay = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const addDays = (day, n) => riyadhDay(new Date(Date.parse(`${day}T12:00:00+03:00`) + n * DAY));
const addMonths = (day, n) => {
  const d = new Date(`${day}T12:00:00+03:00`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return riyadhDay(d);
};
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const uid = () => `demo-p-${Math.random().toString(36).slice(2, 10)}`;

export function buildPlatformWorld(company) {
  const today = riyadhDay();
  const plans = [
    { id: 'demo-plan-basic', name: 'الباقة الأساسية', price_month_halalas: 50000, price_term_halalas: 135000, max_students: 300, max_buses: 10,
      features: { payments: true, messages: true }, is_active: true },
    { id: 'demo-plan-small', name: 'الباقة المبدئية', price_month_halalas: 20000, price_term_halalas: null, max_students: 60, max_buses: 3,
      features: { payments: false, messages: true }, is_active: true },
    { id: 'demo-plan-big', name: 'باقة المجمعات', price_month_halalas: 120000, price_term_halalas: 330000, max_students: null, max_buses: null,
      features: { payments: true, messages: true }, is_active: true },
    { id: 'demo-plan-old', name: 'باقة 2025', price_month_halalas: 40000, price_term_halalas: null, max_students: 200, max_buses: 8,
      features: { payments: true, messages: false }, is_active: false },
  ];
  const co = (id, name, city, status, counts, sub, extra = {}) => ({
    id, name, city, phone: extra.phone || null, status, created_at: iso(extra.age || 90 * DAY),
    suspended_reason: extra.reason || null, counts, sub: { grace_days: 7, canceled_at: null, canceled_reason: null, ...sub },
    owners: extra.owners || [], owner_invites: extra.invites || [],
  });
  const companies = [
    // the demo company: paid until 3 days ago, still in the grace days → «متأخر السداد» banner for its owner
    co(company.id, company.name, 'الرياض', 'active', { students: 4, buses: 2, trips_this_month: 38, active_parents: 3 },
      { plan_id: 'demo-plan-basic', billing_period: 'month', trial_ends_on: null, paid_until: addDays(today, -3) },
      { phone: '+966500000101', owners: [{ name: 'فهد القحطاني', phone: '+966500000101' }] }),
    co('demo-co-2', 'مسارات الشمال', 'الرياض', 'active', { students: 128, buses: 6, trips_this_month: 412, active_parents: 97 },
      { plan_id: 'demo-plan-basic', billing_period: 'term', trial_ends_on: null, paid_until: addDays(today, 64) },
      { owners: [{ name: 'خالد المطيري', phone: '+966500000201' }] }),
    co('demo-co-3', 'نقل الأمل', 'جدة', 'active', { students: 12, buses: 1, trips_this_month: 20, active_parents: 9 },
      { plan_id: 'demo-plan-small', billing_period: 'month', trial_ends_on: addDays(today, 9), paid_until: null },
      { age: 5 * DAY, invites: [{ id: 'demo-oi-1', name: 'عبدالله الغامدي', phone: '+966551112222', expires_at: iso(-5 * DAY), state: 'open' }] }),
    co('demo-co-4', 'رحلات الخبر', 'الخبر', 'suspended', { students: 41, buses: 3, trips_this_month: 0, active_parents: 30 },
      { plan_id: 'demo-plan-basic', billing_period: 'month', trial_ends_on: null, paid_until: addDays(today, -40) },
      { reason: 'فواتير متأخرة 3 أشهر', owners: [{ name: 'سعد الدوسري', phone: '+966500000301' }] }),
    co('demo-co-5', 'الدرب الآمن', 'المدينة المنورة', 'active', { students: 0, buses: 0, trips_this_month: 0, active_parents: 0 },
      { plan_id: 'demo-plan-small', billing_period: 'month', trial_ends_on: addDays(today, -2), paid_until: null },
      { age: 20 * DAY, owners: [{ name: 'منيرة الحربي', phone: '+966500000401' }] }),
  ];
  let no = 1000;
  const inv = (companyId, planId, per, start, status, extra = {}) => {
    const plan = plans.find((p) => p.id === planId);
    const end = addDays(addMonths(start, per === 'term' ? 3 : 1), -1);
    return { id: uid(), invoice_no: ++no, company_id: companyId, plan_id: planId, plan_name: plan.name, billing_period: per,
      amount_halalas: per === 'term' ? plan.price_term_halalas : plan.price_month_halalas, period_start: start, period_end: end,
      due_on: extra.due_on || addDays(start, 7), status, paid_at: status === 'paid' ? iso(extra.paidAgo || 20 * DAY) : null,
      created_at: iso(extra.age || 30 * DAY), canceled_reason: extra.reason || null, needs_refund: false };
  };
  const invoices = [
    inv(company.id, 'demo-plan-basic', 'month', addDays(today, -33), 'paid', { age: 40 * DAY, paidAgo: 32 * DAY }),
    inv(company.id, 'demo-plan-basic', 'month', addDays(today, -2), 'due', { age: 6 * DAY, due_on: addDays(today, -1) }),
    inv('demo-co-2', 'demo-plan-basic', 'term', addDays(today, -27), 'paid', { age: 35 * DAY, paidAgo: 30 * DAY }),
    inv('demo-co-4', 'demo-plan-basic', 'month', addDays(today, -39), 'due', { age: 45 * DAY, due_on: addDays(today, -32) }),
    inv('demo-co-4', 'demo-plan-basic', 'month', addDays(today, -70), 'canceled', { age: 75 * DAY, reason: 'خصم تعويض' }),
  ];
  const log = [
    { action: 'company.create', entity: 'company', entity_id: 'demo-co-3', company_name: 'نقل الأمل', data: { name: 'نقل الأمل' }, at: iso(5 * DAY) },
    { action: 'company.owner_invite', entity: 'company', entity_id: 'demo-co-3', company_name: 'نقل الأمل', data: {}, at: iso(5 * DAY - 60_000) },
    { action: 'company.suspend', entity: 'company', entity_id: 'demo-co-4', company_name: 'رحلات الخبر', data: { reason: 'فواتير متأخرة 3 أشهر' }, at: iso(9 * DAY) },
    { action: 'platform_invoice.paid', entity: 'company', entity_id: 'demo-co-2', company_name: 'مسارات الشمال', data: { invoice_no: 1003 }, at: iso(30 * DAY) },
    { action: 'plan.deactivate', entity: 'plan', entity_id: 'demo-plan-old', plan_name: 'باقة 2025', data: {}, at: iso(60 * DAY) },
  ].map((l, i) => ({ id: i + 1, actor: '+966500000001', ...l }));
  const contact = { phone: '+966500000009', email: 'support@busna.example', whatsapp: 'https://wa.me/966500000009' };
  const dataRequests = [
    { id: 'demo-dr-1', kind: 'export', status: 'open', created_at: iso(2 * DAY), closed_at: null, phone: '966500000031', companies: [company.name] },
    { id: 'demo-dr-2', kind: 'delete', status: 'done', created_at: iso(20 * DAY), closed_at: iso(15 * DAY), phone: '966500000032', companies: [company.name] },
  ];
  return { plans, companies, invoices, log, contact, dataRequests, no: () => ++no };
}

/** rpcs for the platform admin (isAdmin) and the company side (company_subscription, my_platform_payment). */
export function platformRpcs({ PW, fail, isAdmin, companyMember, companyId, usage }) {
  const admin = () => { if (!isAdmin()) fail('not_found'); return PW(); };
  const today = () => riyadhDay();
  const plan = (w, id) => w.plans.find((p) => p.id === id);
  const companyOf = (w, id) => w.companies.find((c) => c.id === id) || fail('not_found');
  const invState = (i) => (i.status === 'paid' ? 'paid' : i.status === 'canceled' ? 'canceled' : i.due_on < today() ? 'overdue' : 'due');
  const state = (c) => {
    const s = c.sub;
    if (c.status === 'suspended') return 'suspended';
    if (!s) return 'none';
    if (s.canceled_at) return 'canceled';
    if (s.paid_until && s.paid_until >= today()) return 'active';
    if (s.trial_ends_on && s.trial_ends_on >= today()) return 'trial';
    if (s.paid_until && addDays(s.paid_until, s.grace_days) >= today()) return 'past_due';
    return 'expired';
  };
  const subJson = (w, c) => {
    const p = plan(w, c.sub?.plan_id) || {};
    return {
      state: state(c), plan_id: p.id || null, plan_name: p.name || null, billing_period: c.sub?.billing_period || null,
      price_month_halalas: p.price_month_halalas ?? null, price_term_halalas: p.price_term_halalas ?? null,
      max_students: p.max_students ?? null, max_buses: p.max_buses ?? null, features: p.features || null,
      trial_ends_on: c.sub?.trial_ends_on || null, paid_until: c.sub?.paid_until || null, grace_days: c.sub?.grace_days ?? 7,
      grace_until: c.sub?.paid_until ? addDays(c.sub.paid_until, c.sub.grace_days) : null,
      canceled_at: c.sub?.canceled_at || null, canceled_reason: c.sub?.canceled_reason || null, suspended_reason: c.suspended_reason,
    };
  };
  const countsOf = (c) => (c.id === companyId ? { ...c.counts, ...usage() } : c.counts);
  const invJson = (w, i) => ({ ...i, status: invState(i), company_name: companyOf(w, i.company_id).name });
  const audit = (w, action, entity, entityId, data = {}) => {
    const c = entity === 'company' ? w.companies.find((x) => x.id === entityId) : null;
    const p = entity === 'plan' ? w.plans.find((x) => x.id === entityId) : null;
    w.log.unshift({ id: w.log.length + 1, action, entity, entity_id: entityId, company_name: c?.name || null, plan_name: p?.name || null,
      actor: '+966500000001', data, at: new Date().toISOString() });
  };
  const reasonOk = (r) => { const v = String(r || '').trim(); if (v.length < 3) fail('invalid_input'); return v; };
  const nameOk = (n, max = 120) => { const v = String(n || '').trim().replace(/\s+/g, ' '); if (v.length < 2 || v.length > max) fail('invalid_input'); return v; };

  return {
    platform_plans() {
      const w = admin();
      return w.plans.map((p) => ({ ...p, companies: w.companies.filter((c) => c.sub?.plan_id === p.id).length }))
        .sort((a, b) => Number(b.is_active) - Number(a.is_active) || a.price_month_halalas - b.price_month_halalas);
    },
    platform_save_plan({ p_plan, p_name, p_price_month_halalas, p_price_term_halalas, p_max_students, p_max_buses, p_features }) {
      const w = admin();
      const name = nameOk(p_name, 60);
      if (!(p_price_month_halalas >= 100) || (p_price_term_halalas != null && !(p_price_term_halalas >= 100))) fail('invalid_input');
      if (w.plans.some((p) => p.name === name && p.id !== p_plan)) fail('name_taken');
      const data = { name, price_month_halalas: p_price_month_halalas, price_term_halalas: p_price_term_halalas ?? null,
        max_students: p_max_students ?? null, max_buses: p_max_buses ?? null,
        features: { payments: p_features?.payments !== false, messages: p_features?.messages !== false } };
      let p = p_plan ? plan(w, p_plan) : null;
      if (p_plan && !p) fail('not_found');
      if (p) Object.assign(p, data);
      else { p = { id: uid(), is_active: true, ...data }; w.plans.push(p); }
      audit(w, p_plan ? 'plan.update' : 'plan.create', 'plan', p.id, { name });
      return p.id;
    },
    platform_set_plan_active({ p_plan, p_active }) {
      const w = admin();
      const p = plan(w, p_plan) || fail('not_found');
      p.is_active = !!p_active;
      audit(w, p_active ? 'plan.activate' : 'plan.deactivate', 'plan', p.id);
      return null;
    },
    // stage 9: aggregates only (same shape as public.platform_charts)
    platform_charts() {
      const w = admin();
      const months = [5, 4, 3, 2, 1, 0].map((m) => addMonths(`${today().slice(0, 8)}01`, -m).slice(0, 7));
      const inMonth = (at, ym) => at && riyadhDay(new Date(at)).slice(0, 7) === ym;
      const counts = { trial: 0, active: 0, past_due: 0, expired: 0, suspended: 0, other: 0 };
      w.companies.forEach((c) => { const st = state(c); counts[st in counts ? st : 'other'] += 1; });
      const history = [120000, 145000, 160000, 190000, 0, 0];   // made-up older months for the demo
      return {
        revenue: months.map((ym, i) => ({ month: ym,
          halalas: history[i] + w.invoices.filter((x) => x.status === 'paid' && inMonth(x.paid_at, ym)).reduce((a, x) => a + x.amount_halalas, 0) })),
        companies: months.map((ym) => ({ month: ym, count: w.companies.filter((c) => inMonth(c.created_at, ym)).length })),
        states: counts,
        trips: Array.from({ length: 14 }, (_, k) => {
          const day = addDays(today(), k - 13);
          const dow = new Date(`${day}T12:00:00+03:00`).getUTCDay();   // 5 Fri, 6 Sat: no school
          return { day, count: dow === 5 || dow === 6 ? 0 : 38 + ((k * 7) % 9) };
        }),
      };
    },
    platform_companies() {
      const w = admin();
      return w.companies.map((c) => ({
        id: c.id, name: c.name, city: c.city, status: c.status, created_at: c.created_at, subscription: subJson(w, c), counts: countsOf(c),
        has_owner: c.owners.length > 0, owner_invite_open: c.owner_invites.some((i) => i.state === 'open'),
        open_invoice: (() => { const i = w.invoices.find((x) => x.company_id === c.id && x.status === 'due'); return i ? invState(i) : null; })(),
      })).sort((a, b) => b.created_at.localeCompare(a.created_at));
    },
    platform_company({ p_company }) {
      const w = admin();
      const c = companyOf(w, p_company);
      return {
        id: c.id, name: c.name, phone: c.phone, city: c.city, status: c.status, suspended_reason: c.suspended_reason,
        created_at: c.created_at, tap_live_mode: true, counts: countsOf(c), subscription: subJson(w, c),
        owners: c.owners, owner_invites: c.owner_invites,
        invoices: w.invoices.filter((i) => i.company_id === c.id).sort((a, b) => b.created_at.localeCompare(a.created_at)).map((i) => invJson(w, i)),
      };
    },
    platform_create_company({ p_name, p_phone, p_city, p_owner_phone, p_owner_name, p_plan, p_billing_period, p_trial_days }) {
      const w = admin();
      const name = nameOk(p_name);
      const owner = nameOk(p_owner_name, 80);
      if (!/^\+9665\d{8}$/.test(p_owner_phone || '') || !['month', 'term'].includes(p_billing_period)) fail('invalid_input');
      const p = plan(w, p_plan);
      if (!p?.is_active || (p_billing_period === 'term' && !p.price_term_halalas)) fail('invalid_plan');
      const c = {
        id: uid(), name, city: p_city || null, phone: p_phone || null, status: 'active', created_at: new Date().toISOString(),
        suspended_reason: null, counts: { students: 0, buses: 0, trips_this_month: 0, active_parents: 0 },
        sub: { plan_id: p.id, billing_period: p_billing_period, trial_ends_on: addDays(today(), Number(p_trial_days) || 0), paid_until: null,
          grace_days: 7, canceled_at: null, canceled_reason: null },
        owners: [], owner_invites: [{ id: uid(), name: owner, phone: p_owner_phone, expires_at: iso(-7 * DAY), state: 'open' }],
      };
      w.companies.push(c);
      audit(w, 'company.create', 'company', c.id, { name });
      audit(w, 'company.owner_invite', 'company', c.id);
      return { company_id: c.id, invite_id: c.owner_invites[0].id };
    },
    platform_update_company({ p_company, p_name, p_phone, p_city }) {
      const w = admin();
      const c = companyOf(w, p_company);
      Object.assign(c, { name: nameOk(p_name), phone: p_phone || null, city: p_city || null });
      audit(w, 'company.update', 'company', c.id, { name: c.name });
      return null;
    },
    platform_invite_owner({ p_company, p_phone, p_name }) {
      const w = admin();
      const c = companyOf(w, p_company);
      if (!/^\+9665\d{8}$/.test(p_phone || '')) fail('invalid_input');
      const i = { id: uid(), name: nameOk(p_name, 80), phone: p_phone, expires_at: iso(-7 * DAY), state: 'open' };
      c.owner_invites.unshift(i);
      audit(w, 'company.owner_invite', 'company', c.id);
      return i.id;
    },
    platform_set_company_status({ p_company, p_suspended, p_reason }) {
      const w = admin();
      const reason = reasonOk(p_reason);
      const c = companyOf(w, p_company);
      c.status = p_suspended ? 'suspended' : 'active';
      c.suspended_reason = p_suspended ? reason : null;
      audit(w, p_suspended ? 'company.suspend' : 'company.reactivate', 'company', c.id, { reason });
      return { id: c.id, status: c.status };
    },
    platform_subscriptions() {
      const w = admin();
      return w.companies.map((c) => ({ ...subJson(w, c), company_id: c.id, company_name: c.name }))
        .sort((a, b) => a.company_name.localeCompare(b.company_name, 'ar'));
    },
    platform_set_subscription({ p_company, p_plan, p_billing_period, p_trial_ends_on, p_paid_until, p_grace_days, p_reason }) {
      const w = admin();
      const reason = reasonOk(p_reason);
      const c = companyOf(w, p_company);
      const p = plan(w, p_plan);
      if (!p || (p_billing_period === 'term' && !p.price_term_halalas)) fail('invalid_plan');
      c.sub = { plan_id: p.id, billing_period: p_billing_period, trial_ends_on: p_trial_ends_on || null, paid_until: p_paid_until || null,
        grace_days: Number(p_grace_days) || 0, canceled_at: null, canceled_reason: null };
      audit(w, 'subscription.set', 'company', c.id, { reason });
      return subJson(w, c);
    },
    platform_cancel_subscription({ p_company, p_reason }) {
      const w = admin();
      const reason = reasonOk(p_reason);
      const c = companyOf(w, p_company);
      if (!c.sub || c.sub.canceled_at) fail('not_found');
      Object.assign(c.sub, { canceled_at: new Date().toISOString(), canceled_reason: reason });
      audit(w, 'subscription.cancel', 'company', c.id, { reason });
      return subJson(w, c);
    },
    platform_issue_invoice({ p_company }) {
      const w = admin();
      const c = companyOf(w, p_company);
      if (!c.sub) fail('not_found');
      if (w.invoices.some((i) => i.company_id === c.id && i.status === 'due')) fail('invoice_open');
      const p = plan(w, c.sub.plan_id);
      const amount = c.sub.billing_period === 'term' ? p.price_term_halalas : p.price_month_halalas;
      if (!amount) fail('invalid_plan');
      const start = c.sub.paid_until && c.sub.paid_until >= today() ? addDays(c.sub.paid_until, 1) : today();
      const i = { id: uid(), invoice_no: w.no(), company_id: c.id, plan_id: p.id, plan_name: p.name, billing_period: c.sub.billing_period,
        amount_halalas: amount, period_start: start, period_end: addDays(addMonths(start, c.sub.billing_period === 'term' ? 3 : 1), -1),
        due_on: addDays(today(), 7), status: 'due', paid_at: null, created_at: new Date().toISOString(), canceled_reason: null, needs_refund: false };
      w.invoices.push(i);
      audit(w, 'platform_invoice.issue', 'company', c.id, { invoice_no: i.invoice_no });
      return invJson(w, i);
    },
    platform_cancel_invoice({ p_invoice, p_reason }) {
      const w = admin();
      const reason = reasonOk(p_reason);
      const i = w.invoices.find((x) => x.id === p_invoice) || fail('not_found');
      if (i.status !== 'due') fail('invalid_state');
      Object.assign(i, { status: 'canceled', canceled_reason: reason });
      audit(w, 'platform_invoice.cancel', 'company', i.company_id, { invoice_no: i.invoice_no, reason });
      return invJson(w, i);
    },
    platform_invoices({ p_status }) {
      const w = admin();
      return w.invoices.map((i) => invJson(w, i))
        .filter((i) => !p_status || i.status === p_status || (p_status === 'open' && ['due', 'overdue'].includes(i.status)))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
    },
    platform_log({ p_limit }) {
      const w = admin();
      return w.log.slice(0, p_limit || 100);
    },
    platform_data_requests() {
      const w = admin();
      w.dataRequests ||= [];
      return w.dataRequests.map((r) => ({ ...r }));
    },
    platform_complete_data_request({ p_request }) {
      const w = admin();
      const r = (w.dataRequests || []).find((x) => x.id === p_request && x.status === 'open') || fail('not_found');
      Object.assign(r, { status: 'done', closed_at: new Date().toISOString() });
      return { ok: true, kind: r.kind };
    },
    platform_contact() {
      const c = PW().contact || {};
      return { phone: c.phone || null, email: c.email || null, whatsapp: c.whatsapp || null };
    },
    platform_set_contact({ p_phone, p_email, p_whatsapp }) {
      const w = admin();
      const v = (x) => (x == null || String(x).trim() === '' ? null : String(x).trim());
      const c = { phone: v(p_phone), email: v(p_email), whatsapp: v(p_whatsapp) };
      if (c.phone && !/^\+9665\d{8}$/.test(c.phone)) fail('invalid_input');
      if (c.email && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(c.email)) fail('invalid_input');
      if (c.whatsapp && !/^https:\/\/wa\.me\/\d{8,15}$/.test(c.whatsapp)) fail('invalid_input');
      w.contact = c;
      return { ...c };
    },

    // ---- company side
    company_subscription({ p_company }) {
      const me = companyMember();
      if (p_company !== companyId) fail('not_found');
      const w = PW();
      const c = companyOf(w, companyId);
      const owner = me.role === 'owner';
      return {
        ...subJson(w, c), my_role: owner ? 'owner' : 'staff', usage: usage(),
        invoices: owner ? w.invoices.filter((i) => i.company_id === c.id).sort((a, b) => b.created_at.localeCompare(a.created_at))
          .map((i) => ({ ...invJson(w, i), my_pending_payment: null })) : [],
      };
    },
    my_platform_payment({ p_payment }) {
      const me = companyMember();
      if (me.role !== 'owner') fail('not_found');
      const w = PW();
      const i = w.invoices.find((x) => x.paid_payment === p_payment) || fail('not_found');
      return { payment_id: p_payment, invoice_id: i.id, invoice_no: i.invoice_no, kind: 'platform', status: 'captured', invoice_status: 'paid',
        amount_halalas: i.amount_halalas, paid_at: i.paid_at, reference: 'DEMO', paid_until: companyOf(w, companyId).sub.paid_until };
    },
  };
}

/** Demo pay-create / pay-status with kind 'platform': paid at once, nothing goes to Tap. */
export function platformFunctions({ PW, fail, companyMember, companyId }) {
  return {
    'pay-create'({ invoice_id }) {
      if (companyMember().role !== 'owner') fail('not_found');
      const w = PW();
      const i = w.invoices.find((x) => x.id === invoice_id && x.company_id === companyId) || fail('not_found');
      if (i.status !== 'due') fail('invoice_not_payable');
      const c = w.companies.find((x) => x.id === companyId);
      i.status = 'paid';
      i.paid_at = new Date().toISOString();
      i.paid_payment = uid();
      c.sub.paid_until = !c.sub.paid_until || c.sub.paid_until < i.period_end ? i.period_end : c.sub.paid_until;
      w.log.unshift({ id: w.log.length + 1, action: 'platform_invoice.paid', entity: 'company', entity_id: c.id, company_name: c.name,
        data: { invoice_no: i.invoice_no }, at: i.paid_at });
      return { status: 'paid' };
    },
    'pay-status'({ payment_id }) {
      const w = PW();
      const i = w.invoices.find((x) => x.paid_payment === payment_id) || fail('not_found');
      return { payment_id, status: 'captured', invoice_status: 'paid', kind: 'platform', paid_until: w.companies.find((x) => x.id === companyId).sub.paid_until, amount_halalas: i.amount_halalas };
    },
  };
}
