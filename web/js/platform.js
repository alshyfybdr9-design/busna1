// Platform owner panel (docs/ux.md §3.6, §10; security R-62). Top tabs: الشركات · الباقات ·
// الاشتراكات · الفواتير · السجل, and a company page. Every read and write is one platform_* SECURITY
// DEFINER function (supabase/migrations/…0600_platform.sql) that refuses anyone but a platform admin.
// The panel only ever gets COUNTS and company billing: no child, parent, message, location or
// parent-payment data reaches this screen. Text comes from copy.js; data is inserted with textContent.
import { t, fill, plural } from './copy.js';
import { h, formatPhoneLocal, normalizeSaudiPhone, formatDate, formatShortDate, formatTime, formatAmount } from './util.js';
import { icon, ltr, toast, render, errorCard, errorText, setFieldError, emptyState, listGroup, listRow, chips, confirmDialog, skeletonCard, sheetDialog } from './ui.js';
import { ApiError } from './supabase.js';
import { dash, subStatePill, platformInvoicePill } from './owner.js';
import { totpQrSvg } from './qr.js';
import { barChart, stackedBar, monthLabel, dayLabel } from './chart.js';

const PL = t.platform;
const P = t.added.platform;
const { pageHead, button, section, table, field, input, select, textarea, put, act, formSheet, clean, money, parseRiyals, riyals } = dash;

// stage 9: «نظرة عامة» (charts, aggregates only) comes first and is the landing tab
const TABS = ['overview', 'companies', 'plans', 'subscriptions', 'invoices', 'requests', 'log'];
const TAB_LABEL = { ...PL.tabs, overview: t.added.charts.platformTab, requests: t.added.platformRequests.tab, log: P.tabLog };

let ctx = null;
const S = { token: 0, q: '', invFilter: 'open', plans: null, mfaOk: false };

export function initPlatform(c) { ctx = c; }
export function leavePlatform() { S.token++; }
export function resetPlatform() { leavePlatform(); Object.assign(S, { q: '', invFilter: 'open', plans: null, mfaOk: false }); }

async function api(name, args = {}) {
  try {
    return await ctx.backend.rpc(name, args);
  } catch (ex) {
    if (ex instanceof ApiError && ex.code === 'session_expired') ctx.expired();
    if (ex instanceof ApiError && ex.code === 'mfa_required') { S.mfaOk = false; refresh(); }
    throw ex;
  }
}
const refresh = () => window.dispatchEvent(new HashChangeEvent('hashchange'));

// ------------------------------------------------------------------- router

export async function routePlatform(path) {
  if (path !== '/platform' && !path.startsWith('/platform/')) return false;
  let session = ctx.session();
  if (!session) {
    try { session = await ctx.reloadSession(); } catch (ex) {
      if (ex instanceof ApiError && ex.code === 'session_expired') { ctx.expired(); return true; }
      render(h('main', { class: 'page' }, errorCard(ex, () => routePlatform(path))));
      return true;
    }
  }
  if (!session.is_platform_admin) { location.hash = '#/home'; return true; }
  if (!S.mfaOk && !(await mfaGate(path))) return true;
  const parts = path.split('/').filter(Boolean);
  let tab = parts[1] || 'overview';
  const id = parts[2] ? decodeURIComponent(parts[2]) : null;
  if (tab === 'company' && id) tab = 'company';
  else if (!TABS.includes(tab)) { location.hash = '#/platform'; return true; }

  const token = ++S.token;
  const main = shell(tab === 'company' ? 'companies' : tab);
  const live = () => token === S.token;
  const run = async () => {
    put(main, skeletonCard(), skeletonCard());
    main.setAttribute('aria-busy', 'true');
    try {
      await VIEWS[tab](main, id, live);
    } catch (ex) {
      if (!live()) return;
      put(main, errorCard(ex, run));
    } finally {
      main.removeAttribute('aria-busy');
    }
  };
  await run();
  return true;
}

// ---------------------------------------------------------- second factor
// Every platform_* function needs aal2 (security P6-1). After the SMS sign-in (aal1) the panel asks
// for a TOTP code; the first time it enrolls the authenticator app (QR drawn locally from the otpauth
// URI, never an image from the network). Returns true when the session is aal2.
async function mfaGate(path) {
  const MF = t.added.platformMfa;
  let st;
  try { st = await ctx.backend.mfa.status(); } catch (ex) {
    render(h('main', { class: 'page' }, errorCard(ex, () => routePlatform(path))));
    return false;
  }
  if (st.current === 'aal2') { S.mfaOk = true; return true; }
  const verified = st.factors.find((f) => f.verified);
  let factorId = verified ? verified.id : null;
  const box = h('div', { class: 'stack' });
  const codeIn = h('input', { class: 'input input--ltr', id: 'mfa-code', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code',
    maxlength: 6, dir: 'ltr', pattern: '[0-9]*' });
  const err = h('p', { class: 'field__error', id: 'mfa-code-err', role: 'alert', hidden: true });
  codeIn.setAttribute('aria-describedby', 'mfa-code-err');
  const submit = h('button', { class: 'btn btn--primary btn--block btn--lg', type: 'submit' }, verified ? MF.challengeSubmit : MF.enrollSubmit);
  const fieldEl = h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'mfa-code' }, MF.codeLabel), codeIn, err);
  const form = h('form', { class: 'stack', novalidate: true }, fieldEl, submit);
  const showErr = (text) => setFieldError(fieldEl, codeIn, err, text);
  const signOut = h('button', { class: 'btn btn--plain btn--block', type: 'button' }, t.parent.settings.signOut);
  signOut.addEventListener('click', () => ctx.signOut());
  render(h('main', { class: 'page', 'data-mfa': verified ? 'challenge' : 'enroll' },
    h('div', { class: 'stack stack--lg' },
      h('h1', { class: 'text-title-1', tabindex: '-1' }, verified ? MF.challengeTitle : MF.enrollTitle),
      h('p', { class: 'text-callout text-secondary' }, verified ? MF.challengeBody : MF.enrollBody),
      box, form, signOut)));
  if (!verified) {
    try {
      const en = await ctx.backend.mfa.enroll();
      factorId = en.factorId;
      const qr = totpQrSvg(en.uri, { label: MF.qrLabel });
      qr.setAttribute('width', '208');
      qr.setAttribute('height', '208');
      box.append(h('div', { class: 'mfa-qr' }, qr),
        h('p', { class: 'text-footnote text-secondary' }, MF.manualKey),
        h('p', { class: 'text-callout' }, ltr(en.secret)));
    } catch (ex) {
      box.append(h('p', { class: 'banner banner--warning', role: 'status' },
        ex instanceof ApiError && ex.code === 'mfa_not_enabled' ? MF.notSetUp : errorText(ex)));
      submit.disabled = true;
    }
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = codeIn.value.replace(/\D/g, '');
    showErr(null);
    if (!/^\d{6}$/.test(code) || !factorId) { showErr(t.auth.otpWrong); codeIn.focus(); return; }
    submit.disabled = true;
    try {
      await ctx.backend.mfa.verify(factorId, code);
      S.mfaOk = true;
      toast(MF.done);
      refresh();
    } catch (ex) {
      submit.disabled = false;
      showErr(errorText(ex));
      codeIn.select();
    }
  });
  codeIn.focus();
  return false;
}

function shell(active) {
  const tabs = TABS.map((k) => h('a', { class: 'toptabs__item', role: 'tab', 'aria-selected': String(k === active),
    href: k === 'overview' ? '#/platform' : `#/platform/${k}` }, TAB_LABEL[k]));
  const account = h('button', { class: 'topbar__btn', type: 'button', 'aria-label': t.added.owner.account }, icon('i-user'));
  account.addEventListener('click', accountSheet);
  const header = h('header', { class: 'topbar topbar--dash' },
    h('div', { class: 'topbar__row' },
      h('div', { class: 'topbar__lead' },
        h('a', { class: 'topbar__brand', href: '#/platform', 'aria-label': t.app.name },
          h('img', { src: 'assets/logo.svg', alt: '' }), h('span', { class: 'topbar__brand-text' }, t.app.short))),
      h('h1', { class: 'topbar__title' }, t.common.roles.platform),
      h('div', { class: 'topbar__trail' }, account)),
    h('nav', { class: 'toptabs', 'aria-label': P.tabsLabel }, h('div', { class: 'toptabs__list', role: 'tablist' }, ...tabs)));
  const main = h('main', { class: 'page page--wide', 'data-platform': active });
  render(header, main);
  header.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  return main;
}

function accountSheet() {
  const s = ctx.session() || {};
  const multi = ctx.homesOf(s).length > 1;
  const sh = sheetDialog(t.added.owner.account, { closeLabel: t.common.close });
  const signOut = h('button', { class: 'btn btn--danger-plain btn--block', type: 'button' }, icon('i-logout'), h('span', {}, t.parent.settings.signOut));
  signOut.addEventListener('click', () => { sh.close(); ctx.signOut(); });
  sh.body.append(
    h('dl', { class: 'kv' }, h('dt', {}, t.added.owner.role), h('dd', {}, t.common.roles.platform),
      s.phone ? h('dt', {}, t.owner.staff.phone) : null, s.phone ? h('dd', {}, ltr(formatPhoneLocal(s.phone))) : null),
    h('div', { class: 'btn-stack' },
      multi ? h('a', { class: 'btn btn--secondary btn--block', href: '#/switch-role' }, t.parent.settings.switchRole) : null,
      signOut));
  sh.open();
}

const privacyNote = () => h('p', { class: 'icon-line text-footnote text-secondary', 'data-privacy': '' }, icon('i-lock'), h('span', {}, PL.privacyNote));
const stack = (...nodes) => h('div', { class: 'stack stack--lg' }, ...nodes);
const statusPill = (status) => (status === 'suspended'
  ? h('span', { class: 'status status--missed' }, icon('i-x'), PL.companies.suspended)
  : h('span', { class: 'status status--done' }, icon('i-check'), PL.companies.active));
const untilText = (s) => (s.state === 'trial' && s.trial_ends_on ? fill(P.trialUntil, { date: formatShortDate(s.trial_ends_on) })
  : s.state === 'past_due' ? fill(P.graceUntil, { date: formatShortDate(s.grace_until) })
    : s.paid_until ? fill(P.paidUntil, { date: formatShortDate(s.paid_until) }) : '—');
const period = (p) => P.periods[p] || p;
const companyLink = (id, name) => h('a', { class: 'link', href: `#/platform/company/${encodeURIComponent(id)}` }, name);

function stat(label, value, iconName) {
  return h('div', { class: 'stat' },
    h('div', { class: 'stat__head' }, h('span', { class: 'stat__label' }, label), h('span', { class: 'stat__icon' }, icon(iconName))),
    h('span', { class: 'stat__value num' }, String(value)));
}
const countStats = (c) => h('div', { class: 'stats' },
  stat(P.counts.students, c.students, 'i-child'), stat(P.counts.buses, c.buses, 'i-bus'),
  stat(P.counts.trips, c.trips_this_month, 'i-route'), stat(P.counts.parents, c.active_parents, 'i-users'));

async function plans() {
  if (!S.plans) S.plans = await api('platform_plans');
  return S.plans;
}

// ================================================================ companies

async function viewCompanies(main, _id, live) {
  const list = await api('platform_companies');
  if (!live()) return;
  const q = h('input', { class: 'input input--sm search__input', type: 'search', placeholder: P.search, 'aria-label': P.search, maxlength: 60 });
  q.value = S.q;
  const count = h('span', { class: 'filters__count', 'aria-live': 'polite' });
  const box = h('div', {});
  const draw = () => {
    const needle = clean(q.value);
    const rows = list.filter((c) => !needle || c.name.includes(needle) || (c.city || '').includes(needle));
    count.textContent = plural(rows.length, P.companiesCount);
    if (!list.length) { put(box, emptyState({ iconName: 'i-users', title: PL.companies.empty })); return; }
    if (!rows.length) { put(box, emptyState({ iconName: 'i-search', title: P.noMatch })); return; }
    put(box, table(PL.companies.title, [
      { label: PL.companies.name, primary: true }, { label: P.subscription }, { label: P.counts.students, num: true },
      { label: P.counts.buses, num: true }, { label: P.counts.trips, num: true }, { label: P.counts.parents, num: true },
      { label: t.added.owner.cols.status }, { label: t.added.owner.cols.actions, actions: true, hidden: true },
    ], rows.map((c) => [
      h('div', { class: 'stack stack--xs' }, companyLink(c.id, c.name),
        h('span', { class: 'text-footnote text-secondary' }, [c.city, c.subscription.plan_name].filter(Boolean).join(' · ') || '—')),
      h('span', { class: 'stack stack--xs' }, subStatePill(c.subscription.state),
        h('span', { class: 'text-footnote text-secondary' }, untilText(c.subscription))),
      String(c.counts.students), String(c.counts.buses), String(c.counts.trips_this_month), String(c.counts.active_parents),
      statusPill(c.status),
      button(P.open, { href: `#/platform/company/${encodeURIComponent(c.id)}` }),
    ])));
  };
  q.addEventListener('input', () => { S.q = q.value; draw(); });
  draw();
  put(main, stack(
    pageHead(PL.companies.title, null,
      [button(PL.companies.add, { kind: 'primary', iconName: 'i-plus', onclick: () => companySheet() })]),
    h('div', { class: 'stack stack--md' },
      h('div', { class: 'filters', role: 'search' }, h('div', { class: 'search' }, icon('i-search'), q), count),
      box),
    privacyNote()));
}

async function companySheet(c = null) {
  const all = c ? [] : (await plans()).filter((p) => p.is_active);
  formSheet(c ? P.edit : PL.companies.add, (form) => {
    const name = field(PL.companies.name, input(c?.name, { maxlength: 120 }));
    const phone = field(P.companyPhone, input(c?.phone ? formatPhoneLocal(c.phone) : '', { type: 'tel', inputmode: 'tel', dir: 'ltr', class: 'input input--ltr', maxlength: 20 }), { optional: true });
    const city = field(PL.companies.city, input(c?.city, { maxlength: 60 }), { optional: true });
    form.append(name.el, phone.el, city.el);
    let ownerName; let ownerPhone; let plan; let per; let trial;
    if (!c) {
      ownerName = field(P.ownerName, input('', { maxlength: 80 }));
      ownerPhone = field(PL.companies.ownerPhone, input('', { type: 'tel', inputmode: 'tel', dir: 'ltr', class: 'input input--ltr', maxlength: 20, placeholder: t.auth.phonePlaceholder }));
      plan = field(P.plan, select(all.map((p) => ({ value: p.id, label: `${p.name} · ${fill(P.perMonth, { amount: money(p.price_month_halalas) })}` })), all[0]?.id));
      per = field(P.billingPeriod, select([{ value: 'month', label: P.periods.month }, { value: 'term', label: P.periods.term }], 'month'));
      trial = field(P.trialDays, select([0, 7, 14, 30, 60].map((n) => ({ value: n, label: String(n) })), 14));
      form.append(ownerName.el, ownerPhone.el, plan.el, per.el, trial.el);
    }
    return async () => {
      const n = clean(name.control.value);
      if (n.length < 2) { name.setError(t.errors.required); return false; }
      const p = clean(phone.control.value);
      const e164 = p ? normalizeSaudiPhone(p) : null;
      if (p && !e164) { phone.setError(t.errors.phoneInvalid); return false; }
      if (c) {
        await api('platform_update_company', { p_company: c.id, p_name: n, p_phone: e164, p_city: clean(city.control.value) || null });
        toast(t.common.saved);
      } else {
        const on = clean(ownerName.control.value);
        if (on.length < 2) { ownerName.setError(t.errors.required); return false; }
        const op = normalizeSaudiPhone(clean(ownerPhone.control.value));
        if (!op) { ownerPhone.setError(t.errors.phoneInvalid); return false; }
        const r = await api('platform_create_company', { p_name: n, p_phone: e164, p_city: clean(city.control.value) || null,
          p_owner_phone: op, p_owner_name: on, p_plan: plan.control.value, p_billing_period: per.control.value,
          p_trial_days: Number(trial.control.value) });
        toast(P.created);
        location.hash = `#/platform/company/${encodeURIComponent(r.company_id)}`;
        return true;
      }
      refresh();
      return true;
    };
  }, { submitLabel: c ? t.common.save : PL.companies.add });
}

// ----------------------------------------------------------- company page

async function viewCompany(main, id, live) {
  const c = await api('platform_company', { p_company: id });
  if (!live()) return;
  const s = c.subscription;
  const suspended = c.status === 'suspended';

  const toggle = button(suspended ? PL.companies.activate : PL.companies.suspend, { kind: suspended ? 'primary' : 'danger-plain',
    onclick: () => statusSheet(c) });
  const meta = [c.city, c.phone ? ltr(formatPhoneLocal(c.phone)) : null].filter(Boolean);
  const head = pageHead(c.name, meta.length ? h('span', {}, ...meta.flatMap((x, i) => (i ? [' · ', x] : [x]))) : null,
    [button(t.common.edit, { onclick: () => companySheet(c) }), toggle]);

  const subCard = h('section', { class: 'card card--lg stack' },
    h('div', { class: 'row row--between' }, h('h3', { class: 'card__title' }, P.subscription), subStatePill(s.state)),
    suspended && c.suspended_reason ? h('div', { class: 'banner banner--danger', role: 'note' }, icon('i-alert'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, fill(P.suspendedBecause, { reason: c.suspended_reason })))) : null,
    h('dl', { class: 'kv' },
      h('dt', {}, P.plan), h('dd', {}, s.plan_name || '—'),
      h('dt', {}, P.billingPeriod), h('dd', {}, s.billing_period ? period(s.billing_period) : '—'),
      h('dt', {}, PL.subscriptions.period), h('dd', {}, untilText(s))),
    h('div', { class: 'cluster' },
      button(P.editSubscription, { onclick: () => subscriptionSheet(c.id, c.name, s) }),
      s.state !== 'canceled' && s.state !== 'none' ? button(P.cancelSubscription, { kind: 'danger-plain', onclick: () => cancelSubSheet(c.id, c.name) }) : null));

  const owners = [
    ...c.owners.map((o) => listRow({ iconName: 'i-user-check', title: o.name, subtitle: o.phone ? ltr(formatPhoneLocal(o.phone)) : null })),
    ...c.owner_invites.filter((i) => i.state !== 'accepted').map((i) => listRow({ iconName: 'i-clock', title: i.name,
      subtitle: h('span', {}, ltr(formatPhoneLocal(i.phone)), ` · ${fill(P.inviteStates[i.state] || i.state, { date: formatShortDate(i.expires_at) })}`) })),
  ];
  const ownersCard = listGroup({
    header: P.owners,
    rows: owners.length ? owners : [listRow({ iconName: 'i-info', title: P.noOwner })],
    footer: null,
  });
  const invite = button(P.inviteOwner, { iconName: 'i-plus', onclick: () => inviteSheet(c) });

  const issue = button(P.issue, { kind: 'primary', iconName: 'i-plus', onclick: () => issueInvoice(c) });
  issue.disabled = c.invoices.some((i) => ['due', 'overdue'].includes(i.status)) || s.state === 'none';
  const invoices = c.invoices.length ? invoiceTable(c.invoices, { company: false }) : emptyState({ iconName: 'i-card', title: PL.invoices.empty });

  put(main, stack(
    h('div', { class: 'row' }, h('a', { class: 'btn btn--plain btn--sm', href: '#/platform/companies' }, icon('i-chevron-back'), h('span', {}, P.backToCompanies))),
    head,
    countStats(c.counts),
    h('div', { class: 'split' },
      h('div', { class: 'stack stack--lg' }, subCard,
        h('section', { class: 'stack stack--sm' },
          h('div', { class: 'row' }, h('h3', { class: 'section-title grow' }, PL.invoices.title), issue), invoices)),
      h('div', { class: 'stack stack--sm' }, ownersCard, invite)),
    privacyNote()));
}

function reasonSheet(title, text, submitLabel, danger, send) {
  formSheet(title, (form) => {
    const reason = field(P.reason, textarea('', { maxlength: 200, rows: 2 }), { hint: P.reasonHint });
    form.append(...[text ? h('p', { class: 'text-subhead text-secondary' }, text) : null, reason.el].filter(Boolean));
    return async () => {
      const r = clean(reason.control.value);
      if (r.length < 3) { reason.setError(t.errors.required); return false; }
      await send(r);
      refresh();
      return true;
    };
  }, { submitLabel, danger });
}

function statusSheet(c) {
  const suspend = c.status !== 'suspended';
  reasonSheet(fill(suspend ? P.suspendTitle : P.activateTitle, { company: c.name }),
    suspend ? P.suspendText : null, suspend ? PL.companies.suspend : PL.companies.activate, suspend,
    async (reason) => {
      await api('platform_set_company_status', { p_company: c.id, p_suspended: suspend, p_reason: reason });
      toast(suspend ? P.suspended : P.activated);
    });
}

function cancelSubSheet(id, name) {
  reasonSheet(fill(P.cancelSubscriptionTitle, { company: name }), P.cancelSubscriptionText, P.cancelSubscription, true, async (reason) => {
    await api('platform_cancel_subscription', { p_company: id, p_reason: reason });
    toast(P.subscriptionCanceled);
  });
}

function inviteSheet(c) {
  formSheet(P.inviteOwner, (form) => {
    const name = field(P.ownerName, input('', { maxlength: 80 }));
    const phone = field(PL.companies.ownerPhone, input('', { type: 'tel', inputmode: 'tel', dir: 'ltr', class: 'input input--ltr', maxlength: 20, placeholder: t.auth.phonePlaceholder }));
    form.append(name.el, phone.el);
    return async () => {
      const n = clean(name.control.value);
      if (n.length < 2) { name.setError(t.errors.required); return false; }
      const p = normalizeSaudiPhone(clean(phone.control.value));
      if (!p) { phone.setError(t.errors.phoneInvalid); return false; }
      await api('platform_invite_owner', { p_company: c.id, p_phone: p, p_name: n });
      toast(P.inviteSent);
      refresh();
      return true;
    };
  }, { submitLabel: P.inviteOwner });
}

async function issueInvoice(c) {
  if (!await confirmDialog({ title: fill(P.issueTitle, { company: c.name }), text: P.issueText, confirm: P.issue })) return;
  try {
    await api('platform_issue_invoice', { p_company: c.id });
    toast(P.issued);
    refresh();
  } catch (ex) {
    toast(errorText(ex), { danger: true });
  }
}

async function subscriptionSheet(companyId, companyName, s) {
  const all = await plans();
  formSheet(`${P.editSubscription} · ${companyName}`, (form) => {
    const options = all.filter((p) => p.is_active || p.id === s.plan_id)
      .map((p) => ({ value: p.id, label: `${p.name} · ${fill(P.perMonth, { amount: money(p.price_month_halalas) })}` }));
    const plan = field(P.plan, select(options, s.plan_id || options[0]?.value));
    const per = field(P.billingPeriod, select([{ value: 'month', label: P.periods.month }, { value: 'term', label: P.periods.term }], s.billing_period || 'month'));
    const trial = field(P.trialEndsOn, input(s.trial_ends_on || '', { type: 'date', dir: 'ltr', class: 'input input--ltr' }), { optional: true });
    const paid = field(P.paidUntilLabel, input(s.paid_until || '', { type: 'date', dir: 'ltr', class: 'input input--ltr' }), { optional: true });
    const grace = field(P.graceDays, select([0, 3, 7, 14, 30].map((n) => ({ value: n, label: String(n) })), s.grace_days ?? 7));
    const reason = field(P.reason, textarea('', { maxlength: 200, rows: 2 }), { hint: P.reasonHint });
    form.append(plan.el, per.el, trial.el, paid.el, grace.el, reason.el);
    return async () => {
      const r = clean(reason.control.value);
      if (r.length < 3) { reason.setError(t.errors.required); return false; }
      await api('platform_set_subscription', { p_company: companyId, p_plan: plan.control.value, p_billing_period: per.control.value,
        p_trial_ends_on: trial.control.value || null, p_paid_until: paid.control.value || null,
        p_grace_days: Number(grace.control.value), p_reason: r });
      toast(P.subscriptionSaved);
      refresh();
      return true;
    };
  });
}

// ==================================================================== plans

async function viewPlans(main, _id, live) {
  S.plans = null;
  const list = await plans();
  if (!live()) return;
  const feat = (p) => [p.features?.payments ? P.featurePayments : null, p.features?.messages ? P.featureMessages : null].filter(Boolean).join('، ') || '—';
  const rows = list.map((p) => {
    const toggle = button(p.is_active ? P.hidePlan : P.showPlan, { kind: p.is_active ? 'danger-plain' : 'secondary' });
    toggle.addEventListener('click', () => act(toggle, async () => {
      await api('platform_set_plan_active', { p_plan: p.id, p_active: !p.is_active });
      S.plans = null;
      refresh();
    }));
    return [
      h('div', { class: 'stack stack--xs' }, h('span', {}, p.name), h('span', { class: 'text-footnote text-secondary' }, feat(p))),
      money(p.price_month_halalas),
      p.price_term_halalas ? money(p.price_term_halalas) : '—',
      p.max_students ? String(p.max_students) : P.unlimited,
      p.max_buses ? String(p.max_buses) : P.unlimited,
      plural(p.companies, P.planCompanies),
      h('span', { class: `status ${p.is_active ? 'status--done' : 'status--absent'}` }, icon(p.is_active ? 'i-check' : 'i-minus'), p.is_active ? P.planShown : P.planHidden),
      h('div', { class: 'cluster' }, button(t.common.edit, { onclick: () => planSheet(p) }), toggle),
    ];
  });
  put(main, stack(
    pageHead(PL.plans.title, null, [button(PL.plans.add, { kind: 'primary', iconName: 'i-plus', onclick: () => planSheet(null) })]),
    rows.length ? table(PL.plans.title, [
      { label: PL.plans.name, primary: true }, { label: PL.plans.price, num: true }, { label: P.priceTerm, num: true },
      { label: PL.plans.maxStudents, num: true }, { label: PL.plans.maxBuses, num: true }, { label: PL.companies.title },
      { label: t.added.owner.cols.status }, { label: t.added.owner.cols.actions, actions: true, hidden: true },
    ], rows) : emptyState({ iconName: 'i-card', title: P.noPlans }),
    h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-info'), h('span', {}, t.added.subscription.vatIncluded)),
    privacyNote()));
}

function planSheet(p) {
  formSheet(p ? P.editPlan : PL.plans.add, (form) => {
    const name = field(PL.plans.name, input(p?.name, { maxlength: 60 }));
    const money2 = (v) => input(v != null ? riyals(v) : '', { inputmode: 'decimal', dir: 'ltr', class: 'input input--ltr', maxlength: 10 });
    const month = field(PL.plans.price, money2(p?.price_month_halalas), { hint: P.riyalsHint });
    const term = field(P.priceTerm, money2(p?.price_term_halalas), { optional: true });
    const num = (v) => input(v ?? '', { inputmode: 'numeric', dir: 'ltr', class: 'input input--ltr', maxlength: 6 });
    const maxS = field(PL.plans.maxStudents, num(p?.max_students), { optional: true, hint: P.unlimited });
    const maxB = field(PL.plans.maxBuses, num(p?.max_buses), { optional: true, hint: P.unlimited });
    const box = (label, on) => {
      const cb = h('input', { type: 'checkbox', checked: on, role: 'switch' });
      return { el: h('label', { class: 'row row--between' }, h('span', {}, label), h('span', { class: 'switch' }, cb, h('span', { class: 'switch__track' }))), cb };
    };
    const pay = box(P.featurePayments, p ? !!p.features?.payments : true);
    const msg = box(P.featureMessages, p ? !!p.features?.messages : true);
    form.append(name.el, month.el, term.el, maxS.el, maxB.el,
      h('div', { class: 'stack stack--sm', role: 'group', 'aria-labelledby': 'plan-features' },
        h('p', { class: 'field__label', id: 'plan-features' }, P.features), pay.el, msg.el));
    return async () => {
      const n = clean(name.control.value);
      if (n.length < 2) { name.setError(t.errors.required); return false; }
      const m = parseRiyals(month.control.value);
      if (!m || m < 100) { month.setError(t.added.errors.invalidInput); return false; }
      const tv = clean(term.control.value);
      const tm = tv ? parseRiyals(tv) : null;
      if (tv && (!tm || tm < 100)) { term.setError(t.added.errors.invalidInput); return false; }
      const int = (f) => {
        const v = clean(f.control.value);
        if (!v) return null;
        if (!/^\d{1,6}$/.test(v) || Number(v) < 1) { f.setError(t.added.errors.invalidInput); throw new Error('stop'); }
        return Number(v);
      };
      let ms; let mb;
      try { ms = int(maxS); mb = int(maxB); } catch { return false; }
      await api('platform_save_plan', { p_plan: p?.id || null, p_name: n, p_price_month_halalas: m, p_price_term_halalas: tm,
        p_max_students: ms, p_max_buses: mb, p_features: { payments: pay.cb.checked, messages: msg.cb.checked } });
      S.plans = null;
      toast(P.planSaved);
      refresh();
      return true;
    };
  });
}

// ============================================================ subscriptions

async function viewSubscriptions(main, _id, live) {
  const list = await api('platform_subscriptions');
  if (!live()) return;
  const rows = list.map((s) => [
    companyLink(s.company_id, s.company_name),
    s.plan_name || '—',
    s.billing_period ? period(s.billing_period) : '—',
    subStatePill(s.state),
    untilText(s),
    button(P.editSubscription, { onclick: () => subscriptionSheet(s.company_id, s.company_name, s) }),
  ]);
  put(main, stack(
    pageHead(PL.subscriptions.title, plural(list.length, P.companiesCount)),
    rows.length ? table(PL.subscriptions.title, [
      { label: PL.subscriptions.company, primary: true }, { label: PL.subscriptions.plan }, { label: P.billingPeriod },
      { label: t.added.owner.cols.status }, { label: PL.subscriptions.period }, { label: t.added.owner.cols.actions, actions: true, hidden: true },
    ], rows) : emptyState({ iconName: 'i-users', title: PL.companies.empty }),
    privacyNote()));
}

// ================================================================= invoices

function invoiceTable(list, { company = true } = {}) {
  return table(PL.invoices.title, [
    { label: t.added.ownerPay.cols.no, primary: true }, company ? { label: PL.subscriptions.company } : null,
    { label: PL.subscriptions.period }, { label: t.added.ownerPay.cols.amount, num: true },
    { label: t.added.owner.cols.status }, { label: t.added.owner.cols.actions, actions: true, hidden: true },
  ].filter(Boolean), list.map((i) => {
    let action = null;
    if (['due', 'overdue'].includes(i.status)) {
      action = button(P.cancelInvoice, { kind: 'danger-plain', onclick: () => reasonSheet(P.cancelInvoice, null, P.cancelInvoice, true, async (reason) => {
        await api('platform_cancel_invoice', { p_invoice: i.id, p_reason: reason });
        toast(P.invoiceCanceled);
      }) });
    }
    const row = [
      h('div', { class: 'stack stack--xs' }, h('span', {}, fill(P.invoiceNo, { n: i.invoice_no })),
        h('span', { class: 'text-footnote text-secondary' }, `${i.plan_name || '—'} · ${period(i.billing_period)}`)),
      company ? companyLink(i.company_id, i.company_name) : null,
      fill(P.invoicePeriod, { from: formatShortDate(i.period_start), to: formatShortDate(i.period_end) }),
      money(i.amount_halalas),
      h('span', { class: 'stack stack--xs' }, platformInvoicePill(i.status),
        i.status === 'paid' && i.paid_at ? h('span', { class: 'text-footnote text-secondary' }, formatShortDate(i.paid_at))
          : ['due', 'overdue'].includes(i.status) && i.due_on ? h('span', { class: 'text-footnote text-secondary' }, fill(P.dueOn, { date: formatShortDate(i.due_on) })) : null,
        i.needs_refund ? h('span', { class: 'text-footnote text-danger' }, P.needsRefund) : null),
      action,
    ];
    return company ? row : row.filter((_, k) => k !== 1);
  }));
}

async function viewInvoices(main, _id, live) {
  const status = S.invFilter === 'all' ? null : S.invFilter;
  const list = await api('platform_invoices', { p_status: status });
  if (!live()) return;
  const filter = chips(PL.invoices.title, ['open', 'paid', 'canceled', 'all'].map((v) => ({ value: v, label: P.filters[v] })), S.invFilter,
    (v) => { S.invFilter = v; refresh(); });
  put(main, stack(
    pageHead(PL.invoices.title),
    h('div', { class: 'filters' }, filter),
    list.length ? invoiceTable(list) : emptyState({ iconName: 'i-card', title: PL.invoices.empty }),
    h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-info'), h('span', {}, t.added.subscription.vatIncluded)),
    privacyNote()));
}

// ====================================================================== log

async function viewLog(main, _id, live) {
  const list = await api('platform_log', { p_limit: 200 });
  if (!live()) return;
  const rows = list.map((l) => {
    const what = P.logActions[l.action] || l.action;
    const target = l.company_name || l.plan_name || '';
    const extra = l.data?.reason || (l.data?.invoice_no ? fill(P.invoiceNo, { n: l.data.invoice_no }) : '')
      || (l.data?.name && l.data.name !== target ? l.data.name : '');
    return listRow({
      iconName: l.action.startsWith('plan.') ? 'i-card' : l.action.startsWith('platform_') ? 'i-card' : l.action.includes('suspend') ? 'i-lock' : 'i-shield',
      title: target ? `${what} · ${target}` : what,
      subtitle: [extra, `${formatDate(l.at)} ${formatTime(l.at)}`].filter(Boolean).join(' · '),
    });
  });
  put(main, stack(
    pageHead(P.logTitle),
    rows.length ? listGroup({ rows }) : emptyState({ iconName: 'i-shield', title: P.logEmpty }),
    privacyNote()));
}

// ============================================== data requests + support contact
async function viewRequests(main, _id, live) {
  const R = t.added.platformRequests;
  const PC = t.added.platformContact;
  const [list, contact] = await Promise.all([api('platform_data_requests'), api('platform_contact')]);
  if (!live()) return;
  const statusPill = (st) => {
    const [cls, ic] = { open: ['status--waiting', 'i-clock'], done: ['status--done', 'i-check'], canceled: ['status--cancelled', 'i-x'] }[st] || ['status--waiting', 'i-clock'];
    return h('span', { class: `status ${cls}` }, icon(ic), R[st] || st);
  };
  const rows = list.map((r) => {
    const phone = formatPhoneLocal(r.phone ? `+${String(r.phone).replace(/^\+/, '')}` : '') || '—';
    const done = r.status === 'open' ? button(R.complete, { kind: r.kind === 'delete' ? 'danger' : 'secondary', onclick: () => {
      formSheet(fill(r.kind === 'delete' ? R.completeDeleteTitle : R.completeExportTitle, { phone }), (form) => {
        if (r.kind === 'delete') form.append(h('p', { class: 'text-callout text-secondary' }, R.completeDeleteBody));
        const note = field(R.note, textarea('', { maxlength: 200, rows: 2 }), { optional: true });
        form.append(note.el);
        return async () => {
          await api('platform_complete_data_request', { p_request: r.id, p_note: clean(note.control.value) || null });
          toast(R.completed);
          refresh();
          return true;
        };
      }, { submitLabel: R.complete, danger: r.kind === 'delete' });
    } }) : statusPill(r.status);
    return listRow({
      iconName: r.kind === 'delete' ? 'i-x' : 'i-share', iconTone: r.kind === 'delete' ? 'danger' : 'soft',
      title: `${r.kind === 'delete' ? R.delete : R.export} · ${phone}`,
      subtitle: [(r.companies || []).join('، '), fill(R.since, { date: formatDate(r.created_at) })].filter(Boolean).join(' · '),
      trailing: done,
    });
  });
  const phone = field(PC.phoneLabel, input(contact?.phone ? formatPhoneLocal(contact.phone) : '', { inputmode: 'tel', dir: 'ltr', autocomplete: 'off' }), { optional: true });
  const email = field(PC.emailLabel, input(contact?.email || '', { type: 'email', dir: 'ltr' }), { optional: true });
  const wa = field(PC.whatsappLabel, input(contact?.whatsapp || '', { type: 'url', dir: 'ltr' }), { optional: true });
  const save = button(t.common.save, { kind: 'primary', sm: false });
  save.addEventListener('click', () => act(save, async () => {
    const ph = clean(phone.control.value);
    const norm = ph ? normalizeSaudiPhone(ph) : null;
    phone.setError(null);
    if (ph && !norm) { phone.setError(t.auth.phoneInvalid); return; }
    const r = await api('platform_set_contact', { p_phone: norm, p_email: clean(email.control.value) || null, p_whatsapp: clean(wa.control.value) || null });
    phone.control.value = r?.phone ? formatPhoneLocal(r.phone) : '';
    toast(PC.saved);
  }));
  put(main, stack(
    pageHead(R.title),
    rows.length ? listGroup({ rows }) : emptyState({ iconName: 'i-shield', title: R.empty }),
    section(PC.settingsTitle, h('div', { class: 'card stack stack--md', 'data-contact-form': '' }, phone.el, email.el, wa.el, save)),
    privacyNote()));
}

/** «نظرة عامة»: platform revenue, companies (new per month + subscription states), trips per day. Counts only. */
async function viewOverview(main, _id, live) {
  const c = await api('platform_charts');
  if (!live()) return;
  const CH = t.added.charts;
  const last = (a) => a[a.length - 1];
  const top = c.revenue.reduce((a, x) => (x.halalas > a.halalas ? x : a), c.revenue[0]);
  const revenue = barChart({
    label: fill(CH.platformRevenueLabel, { current: money(last(c.revenue).halalas), top: monthLabel(top.month).full, max: money(top.halalas) }),
    caption: CH.platformRevenue, series: [{ key: 'v', label: CH.platformRevenue, tone: 'soft' }],
    rows: c.revenue.map((x, i) => ({ ...monthLabel(x.month), values: { v: x.halalas }, current: i === c.revenue.length - 1 })),
    format: money, short: (n) => formatAmount(n), unit: CH.unitRiyal, emptyText: CH.empty,
  });
  const companies = barChart({
    label: fill(CH.newCompaniesLabel, { n: c.companies.reduce((a, x) => a + x.count, 0) }), caption: CH.newCompanies,
    series: [{ key: 'v', label: CH.count, tone: 'soft' }],
    rows: c.companies.map((x, i) => ({ ...monthLabel(x.month), values: { v: x.count }, current: i === c.companies.length - 1 })),
    format: String, emptyText: CH.empty, height: 120,
  });
  const STATES = [['active', 'primary'], ['trial', 'soft'], ['past_due', 'warning'], ['expired', 'danger'], ['suspended', 'gray'], ['other', 'neutral']];
  const segs = STATES.filter(([k]) => k !== 'other' || c.states.other)
    .map(([k, tone]) => ({ key: k, label: k === 'other' ? CH.other : PSTATE[k], value: c.states[k] || 0, tone }));
  const states = stackedBar({
    label: fill(CH.statesLabel, { list: segs.map((x) => `${x.label} ${x.value}`).join('، ') }), caption: CH.states, segments: segs,
    format: String, emptyText: CH.empty,
  });
  const trips = barChart({
    label: fill(CH.tripsLabel, { n: c.trips.reduce((a, x) => a + x.count, 0) }), caption: CH.trips,
    series: [{ key: 'v', label: CH.count, tone: 'primary' }],
    rows: c.trips.map((x, i) => ({ ...dayLabel(x.day), values: { v: x.count }, empty: !x.count, current: i === c.trips.length - 1 })),
    format: String, emptyText: CH.empty, height: 120,
  });
  const card = (title, key, ...body) => h('section', { class: 'card card--lg stack stack--md', 'data-chart': key }, h('h3', { class: 'text-headline' }, title), ...body);
  put(main,
    pageHead(CH.platformTab, CH.privacy),
    h('div', { class: 'charts-grid', 'data-charts': '' },
      card(CH.platformRevenue, 'revenue', revenue),
      card(CH.companies, 'companies', h('p', { class: 'text-subhead text-secondary' }, CH.newCompanies), companies,
        h('p', { class: 'text-subhead text-secondary' }, CH.states), states),
      card(CH.activity, 'trips', h('p', { class: 'text-subhead text-secondary' }, CH.trips), trips)));
}

const PSTATE = t.added.platform.states;

const VIEWS = {
  overview: viewOverview,
  requests: viewRequests,
  companies: viewCompanies,
  company: viewCompany,
  plans: viewPlans,
  subscriptions: viewSubscriptions,
  invoices: viewInvoices,
  log: viewLog,
};
