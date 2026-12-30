// Company owner dashboard (docs/ux.md §3.5 and §9). Top tabs, never a side menu; phone first,
// desktop from 1024px (design.md "Additions for stage 3"). Every read and write is one
// SECURITY DEFINER function (supabase/migrations/…0300_owner_dashboard.sql) that checks the
// owner / staff role on the server; the UI only hides what the server would refuse anyway.
// Text comes from copy.js; data is only ever inserted with textContent (R-90).
import { t, fill, plural, stopsLeft, timeAgo, joinNames } from './copy.js';
import {
  h, clear, normalizeDigits, normalizeSaudiPhone, formatPhoneLocal, formatTime, formatDate, formatShortDate, riyadhToday,
  formatAmount, LOCALE, TIME_ZONE,
} from './util.js';
import {
  icon, ltr, fillNodes, toast, errorText, setBusy, render, errorCard, emptyState, listGroup, listRow, segmented, chips,
  confirmDialog, sheetDialog, avatarTone, tripName, skeletonCard, setFieldError, relationLabel,
} from './ui.js';
import { ApiError } from './supabase.js';
import { qrSvg, drawQr } from './qr.js';
import { invoiceStatus, money, openTapPayment } from './pay.js';
import { bubbleList, composer, CHAT_POLL_MS } from './chat.js';
import { createRouteMap, inSaudi } from './map.js';
import { barChart, stackedBar, monthLabel as chartMonth, dayLabel as chartDay } from './chart.js';

const O = t.owner;
const A = t.added.owner;
const OPAY = t.added.ownerPay;

// stage 8: no «المدفوعات» (revenue is in «نظرة عامة», packages in «الإعدادات»), «التقويم», «التقارير»
const TABS = ['overview', 'trips', 'students', 'routes', 'buses', 'staff', 'schools', 'announcements', 'chats', 'settings'];
const POLL_MS = 15_000;

let ctx = null;
const S = {
  company: null,      // company id
  companyName: '',
  role: null,         // 'owner' | 'staff'
  setup: null,        // owner_setup() cache
  pending: 0,         // students waiting for approval (badge)
  timer: null,
  token: 0,
  reportKind: 'attendance',
  tripsRange: 'today',
  filters: { q: '', school: '', route: '', status: 'active', sub: '' },
  pay: { period: null, status: '', q: '' },
  chat: { filter: 'all' },
  chatUnread: 0,
  sub: null,          // company_subscription() cache (banner + settings card)
  subAt: 0,
};
const SUB = t.added.subscription;
const SUB_TTL = 5 * 60_000;

export function initOwner(c) { ctx = c; }

export function leaveOwner() {
  clearInterval(S.timer);
  S.timer = null;
  S.token++;
}

export function resetOwner() {
  leaveOwner();
  Object.assign(S, { company: null, companyName: '', role: null, setup: null, pending: 0, sub: null, subAt: 0 });
}

const isOwner = () => S.role === 'owner';

async function api(name, args = {}) {
  try {
    return await ctx.backend.rpc(name, args);
  } catch (ex) {
    if (ex instanceof ApiError && ex.code === 'session_expired') ctx.expired();
    throw ex;
  }
}

async function loadSetup(force = false) {
  if (!S.setup || force) {
    S.setup = await api('owner_setup', { p_company: S.company });
    S.role = S.setup.my_role;
    S.companyName = S.setup.company.name;
  }
  return S.setup;
}
const invalidate = () => { S.setup = null; };

// ------------------------------------------------------------------- router

export async function routeOwner(path) {
  if (path !== '/company' && !path.startsWith('/company/')) return false;
  let session = ctx.session();
  if (!session) {
    try { session = await ctx.reloadSession(); } catch (ex) {
      if (ex instanceof ApiError && ex.code === 'session_expired') { ctx.expired(); return true; }
      render(h('main', { class: 'page' }, errorCard(ex, () => routeOwner(path))));
      return true;
    }
  }
  const mine = (session.memberships || []).filter((m) => ['owner', 'staff'].includes(m.role));
  if (!mine.length) { location.hash = '#/home'; return true; }
  const m = mine.find((x) => x.company_id === S.company) || mine.find((x) => x.role === 'owner') || mine[0];
  if (S.company !== m.company_id) { resetOwner(); S.company = m.company_id; }
  S.companyName = S.companyName || m.company_name || '';
  S.role = S.role || m.role;

  const parts = path.split('/').filter(Boolean);
  const tab = parts[1] || 'overview';
  const id = parts[2] ? decodeURIComponent(parts[2]) : null;
  if (!TABS.includes(tab) || (tab === 'settings' && !isOwner())) { location.hash = '#/company'; return true; }

  const token = ++S.token;
  destroyRouteMaps();
  const main = shell(tab);
  const live = () => token === S.token;
  paintSubBanner(live);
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

// -------------------------------------------------------------------- shell

const chatCount = () => h('span', { class: 'toptabs__count', 'aria-label': fill(t.added.chats.unreadCount, { n: S.chatUnread }) }, String(Math.min(S.chatUnread, 99)));
function paintChatCount(n) {
  S.chatUnread = n;
  const tab = document.querySelector('.toptabs__item[data-tab="chats"]');
  if (!tab) return;
  tab.querySelector('.toptabs__count')?.remove();
  if (n > 0) tab.append(chatCount());
}

function shell(active) {
  const tabs = TABS.filter((k) => k !== 'settings' || isOwner()).map((k) => {
    const a = h('a', { class: 'toptabs__item', role: 'tab', 'aria-selected': String(k === active), href: `#/company/${k === 'overview' ? '' : k}`.replace(/\/$/, '') },
      O.tabs[k],
      k === 'students' && S.pending ? h('span', { class: 'toptabs__count', 'aria-label': fill(A.pendingBadge, { n: S.pending }) }, String(S.pending)) : null,
      k === 'chats' && S.chatUnread ? chatCount() : null);
    a.dataset.tab = k;
    return a;
  });
  const account = h('button', { class: 'topbar__btn', type: 'button', 'aria-label': A.account }, icon('i-user'));
  account.addEventListener('click', accountSheet);
  const title = h('h1', { class: 'topbar__title', id: 'dash-company' }, S.companyName || t.common.company);
  const header = h('header', { class: 'topbar topbar--dash' },
    h('div', { class: 'topbar__row' },
      h('div', { class: 'topbar__lead' },
        h('a', { class: 'topbar__brand', href: '#/company', 'aria-label': t.app.name },
          h('img', { src: 'assets/logo.svg', alt: '' }), h('span', { class: 'topbar__brand-text' }, t.app.short))),
      title,
      h('div', { class: 'topbar__trail' }, account)),
    h('nav', { class: 'toptabs', 'aria-label': A.tabsLabel }, h('div', { class: 'toptabs__list', role: 'tablist' }, ...tabs)));
  const main = h('main', { class: 'page page--wide', 'data-owner': active });
  // the subscription banner (trial ending, past due, expired, suspended) sits above every tab
  const subHost = h('div', { class: 'page page--wide', id: 'sub-banner', hidden: true });
  subHost.style.setProperty('padding-block-end', '0');
  render(header, subHost, main);
  const sel = header.querySelector('[aria-selected="true"]');
  sel?.scrollIntoView({ block: 'nearest', inline: 'center' });
  return main;
}

function setCompanyTitle() {
  const el = document.getElementById('dash-company');
  if (el && S.companyName) el.textContent = S.companyName;
}

// ------------------------------------------------------------ subscription

async function loadSub(force = false) {
  if (!S.sub || force || Date.now() - S.subAt > SUB_TTL) {
    const [sub, contact] = await Promise.all([api('company_subscription', { p_company: S.company }),
      api('platform_contact').catch(() => null)]);
    S.sub = sub;
    S.contact = contact;
    S.subAt = Date.now();
  }
  return S.sub;
}

/** «تواصل مع باصنا»: call / e-mail / WhatsApp links from the platform's settings (only safe schemes). */
export function contactLinks(contact) {
  const PC = t.added.platformContact;
  if (!contact) return null;
  const links = [
    contact.phone && /^\+9665\d{8}$/.test(contact.phone) ? h('a', { class: 'btn btn--secondary btn--sm', href: `tel:${contact.phone}` }, icon('i-phone'), h('span', {}, PC.call)) : null,
    contact.whatsapp && /^https:\/\/wa\.me\/\d{8,15}$/.test(contact.whatsapp)
      ? h('a', { class: 'btn btn--secondary btn--sm', href: contact.whatsapp, target: '_blank', rel: 'noopener noreferrer' }, icon('i-chat'), h('span', {}, PC.whatsapp)) : null,
    contact.email && /^[^@\s<>"]+@[^@\s<>"]+\.[a-z]{2,}$/.test(contact.email)
      ? h('a', { class: 'btn btn--secondary btn--sm', href: `mailto:${contact.email}` }, icon('i-send'), h('span', {}, PC.email)) : null,
  ].filter(Boolean);
  return links.length ? h('div', { class: 'cluster', 'data-platform-contact': '' }, ...links) : null;
}

const daysUntil = (day) => Math.round((Date.parse(`${day}T12:00:00+03:00`) - Date.parse(`${riyadhToday()}T12:00:00+03:00`)) / 86_400_000);

/** Banner text for a subscription state, or null when nothing needs saying. */
function subBannerOf(sub) {
  switch (sub?.state) {
    case 'trial': return sub.trial_ends_on && daysUntil(sub.trial_ends_on) <= 7
      ? { tone: 'info', text: fill(SUB.bannerTrial, { date: formatDate(sub.trial_ends_on) }) } : null;
    case 'past_due': return { tone: 'warning', text: fill(SUB.bannerPastDue, { date: formatDate(sub.grace_until) }) };
    case 'expired': return { tone: 'danger', text: sub.paid_until ? SUB.bannerExpired : SUB.bannerTrialEnded };
    case 'suspended': return { tone: 'danger', text: fill(SUB.bannerSuspended, { reason: sub.suspended_reason || '—' }) };
    case 'canceled': return { tone: 'danger', text: SUB.bannerCanceled };
    default: return null;
  }
}

function subBanner(sub, { withAction = true } = {}) {
  const b = subBannerOf(sub);
  if (!b) return null;
  const open = (sub.invoices || []).find((i) => ['due', 'overdue'].includes(i.status));
  // suspended / canceled / ended: «تواصلوا مع باصنا» needs a way to do it (ux.md §16 #3)
  const contact = isOwner() && ['suspended', 'canceled', 'expired', 'past_due'].includes(sub.state) ? contactLinks(S.contact) : null;
  const action = !withAction ? null
    : isOwner() ? (open ? h('a', { class: 'btn btn--secondary btn--sm', href: '#/company/settings' }, SUB.payNow) : contact)
      : h('p', { class: 'banner__text' }, SUB.staffNote);
  return h('div', { class: `banner banner--${b.tone}`, role: b.tone === 'info' ? 'note' : 'alert', 'data-sub': sub.state },
    icon(b.tone === 'info' ? 'i-info' : 'i-alert'),
    h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, b.text),
      action ? h('div', { class: 'banner__actions' }, action) : null));
}

async function paintSubBanner(live) {
  let sub;
  try { sub = await loadSub(); } catch { return; }   // the banner is optional; the tabs work without it
  const host = document.getElementById('sub-banner');
  if (!live() || !host) return;
  // settings shows the same banner inside the subscription card
  const b = document.querySelector('[data-owner="settings"]') && isOwner() ? null : subBanner(sub);
  put(host, b);
  host.hidden = !b;
}

function accountSheet() {
  const s = ctx.session() || {};
  const sh = sheetDialog(A.account, { closeLabel: t.common.close });
  const signOut = h('button', { class: 'btn btn--danger-plain btn--block', type: 'button' }, icon('i-logout'), h('span', {}, t.parent.settings.signOut));
  signOut.addEventListener('click', () => { sh.close(); ctx.signOut(); });
  const multi = ctx.homesOf(s).length > 1;
  sh.body.append(
    h('dl', { class: 'kv' },
      h('dt', {}, A.role), h('dd', {}, S.role === 'owner' ? t.common.roles.owner : A.roleStaff),
      s.phone ? h('dt', {}, O.staff.phone) : null, s.phone ? h('dd', {}, ltr(formatPhoneLocal(s.phone))) : null),
    h('div', { class: 'btn-stack' },
      multi ? h('a', { class: 'btn btn--secondary btn--block', href: '#/switch-role' }, t.parent.settings.switchRole) : null,
      signOut));
  sh.open();
}

// ---------------------------------------------------------------- builders

function pageHead(title, meta = null, actions = []) {
  return h('div', { class: 'page-head' },
    h('div', {}, h('h2', { class: 'page-head__title' }, title), meta ? h('p', { class: 'page-head__meta' }, meta) : null),
    actions.filter(Boolean).length ? h('div', { class: 'cluster' }, ...actions.filter(Boolean)) : null);
}

function button(label, { kind = 'secondary', iconName = null, onclick = null, href = null, sm = true, block = false, aria = null } = {}) {
  const cls = ['btn', `btn--${kind}`, sm && 'btn--sm', block && 'btn--block'].filter(Boolean).join(' ');
  const el = h(href ? 'a' : 'button', { class: cls, type: href ? null : 'button', href, 'aria-label': aria },
    iconName ? icon(iconName) : null, h('span', {}, label));
  if (onclick) el.addEventListener('click', onclick);
  return el;
}

function section(title, ...children) {
  return h('section', { class: 'stack stack--sm' }, h('h3', { class: 'section-title' }, title), ...children);
}

/** Responsive table: cards below 768px (design §26). cols: [{ label, num }]; rows: [[cell…]]. */
function table(caption, cols, rows) {
  return h('div', { class: 'table-wrap table-wrap--responsive' },
    // visually hidden caption: the section title above already shows it (ux.md §16 #13, design 9b)
    h('table', { class: 'table table--responsive' },
      h('caption', { class: 'visually-hidden' }, caption),
      h('thead', {}, h('tr', {}, ...cols.map((c) => h('th', { scope: 'col', class: c.num ? 'num' : null },
        c.hidden ? h('span', { class: 'visually-hidden' }, c.label) : c.label)))),
      h('tbody', {}, ...rows.map((cells) => h('tr', {}, ...cells.map((cell, i) => {
        const c = cols[i];
        if (c.primary) return h('td', { class: 'table__primary' }, cell);
        if (c.actions) return h('td', { class: 'table__actions' }, cell);
        return h('td', { 'data-label': c.label, class: c.num ? 'num' : null }, cell ?? '—');
      }))))));
}

function userCell(name, id) {
  return h('div', { class: 'table__cell-user' },
    h('span', { class: `avatar avatar--sm avatar--${avatarTone(id)}`, 'aria-hidden': 'true' }, (name || '؟').trim().charAt(0)), name);
}

let fieldSeq = 0;
/** Labelled field. control: input/select/textarea element. Returns { el, control, setError }. */
function field(label, control, { hint = null, optional = false, full = false } = {}) {
  const id = control.id || `f${++fieldSeq}`;
  control.id = id;
  const err = h('p', { class: 'field__error', id: `${id}-err`, hidden: true });
  const hintEl = hint ? h('p', { class: 'field__hint', id: `${id}-hint` }, hint) : null;
  control.setAttribute('aria-describedby', [hintEl && `${id}-hint`, `${id}-err`].filter(Boolean).join(' '));
  const el = h('div', { class: full ? 'field form-grid__full' : 'field' },
    h('label', { class: 'field__label', for: id }, label, optional ? h('span', { class: 'field__optional' }, ` ${t.common.optional}`) : null),
    control, hintEl, err);
  return { el, control, setError: (text) => setFieldError(el, control, err, text) };
}

function input(value = '', attrs = {}) {
  const el = h('input', { class: 'input', type: 'text', ...attrs });
  el.value = value ?? '';
  return el;
}

function select(options, value, attrs = {}) {
  const el = h('select', { class: 'select', ...attrs },
    ...options.map((o) => h('option', { value: o.value ?? '', selected: String(o.value ?? '') === String(value ?? '') }, o.label)));
  return el;
}

function textarea(value = '', attrs = {}) {
  const el = h('textarea', { class: 'textarea', rows: 3, ...attrs });
  el.value = value ?? '';
  return el;
}

/** Replace an element's children; null / false entries are skipped (Element.append would print "null"). */
function put(el, ...nodes) {
  clear(el).append(...nodes.flat().filter((x) => x != null && x !== false));
  return el;
}

const clean = (v) => normalizeDigits(String(v ?? '')).trim().replace(/\s+/g, ' ');

/** Runs fn with the button busy; shows the error as a toast. Returns fn's result or undefined. */
async function act(btn, fn, { busyText = t.common.saving } = {}) {
  if (btn) setBusy(btn, true, busyText);
  try {
    return await fn();
  } catch (ex) {
    toast(errorText(ex), { danger: true });
    return undefined;
  } finally {
    if (btn && btn.isConnected) setBusy(btn, false);
  }
}

/** Short form in a sheet. build(body) adds fields and returns an async submit() → truthy to close. */
function formSheet(title, build, { submitLabel = t.common.save, danger = false } = {}) {
  const sh = sheetDialog(title);
  const form = h('form', { class: 'stack stack--md', novalidate: true });
  const submit = build(form, sh);
  const btn = h('button', { class: `btn ${danger ? 'btn--danger' : 'btn--primary'} btn--block`, type: 'submit' }, submitLabel);
  form.append(btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = await act(btn, submit);
    if (ok) sh.close();
  });
  sh.body.append(form);
  sh.open();
  return sh;
}

function tripStatus(status) {
  const map = {
    planned: ['status--scheduled', 'i-calendar'],
    in_progress: ['status--running', null],
    blocked: ['status--attention', 'i-alert'],
    completed: ['status--done', 'i-check'],
    canceled: ['status--cancelled', 'i-x'],
  };
  const [cls, ic] = map[status] || map.planned;
  return h('span', { class: `status ${cls}` }, ic ? icon(ic) : h('span', { class: 'status__dot' }), A.tripStatus[status] || status);
}

function childStatus(status) {
  const map = {
    expected: ['status--waiting', 'i-clock'],
    boarded: ['status--onboard', 'i-bus'],
    dropped: ['status--arrived', 'i-check'],
    no_show: ['status--missed', 'i-alert'],
    absent: ['status--absent', 'i-minus'],
  };
  const [cls, ic] = map[status] || map.expected;
  return h('span', { class: `status ${cls}` }, icon(ic), A.childStatus[status] || status);
}

/** Chevron pointing up (the sprite has only «down»); CSSOM transform is CSP-safe. */
function upIcon() {
  const svg = icon('i-chevron-down');
  svg.style.transform = 'rotate(180deg)';
  return svg;
}

const dirShort = (d) => (d === 'to_home' ? t.common.tripReturnShort : d === 'to_school' ? t.common.tripMorningShort : t.common.tripBoth);
const phoneLink = (phone, name) => (phone
  ? h('a', { class: 'btn btn--secondary btn--sm', href: `tel:${phone}`, 'aria-label': fill(t.a11y.callPhone, { name }) }, icon('i-phone'), h('span', {}, ltr(formatPhoneLocal(phone))))
  : null);

function addDays(day, n) {
  const d = new Date(`${day}T12:00:00+03:00`);
  d.setUTCDate(d.getUTCDate() + n);
  return riyadhToday(d);
}

function startPolling(main, live, fn, ms = POLL_MS) {
  clearInterval(S.timer);
  S.timer = setInterval(async () => {
    if (!live()) { clearInterval(S.timer); return; }
    if (document.hidden || document.querySelector('dialog[open]')) return;
    try { await fn(); } catch { /* keep the last data; the next tick retries */ }
  }, ms);
}

// ================================================================ overview

async function viewOverview(main, _id, live) {
  const draw = async () => {
    const [o, rev, charts] = await Promise.all([api('owner_overview', { p_company: S.company }),
      api('owner_revenue', { p_company: S.company }).catch(() => null),
      api('owner_charts', { p_company: S.company }).catch(() => null)]);
    if (!live()) return;
    o.revenue = rev;
    o.charts = charts;
    S.role = o.my_role;
    S.companyName = o.company.name;
    S.pending = o.follow_up.pending_students;
    setCompanyTitle();
    put(main, ...overviewContent(o));
    api('owner_conversations', { p_company: S.company, p_filter: 'unread' }).then((l) => { if (live()) paintChatCount(l.unread_total); }).catch(() => {});
  };
  await draw();
  startPolling(main, live, draw);
}

function overviewContent(o) {
  const out = [pageHead(O.overview.title, formatDate(new Date()))];

  // 1. alerts
  const alerts = o.alerts;
  out.push(section(O.overview.alerts,
    alerts.length ? h('div', { class: 'stack stack--sm', 'aria-live': 'polite' }, ...alerts.map(alertCard))
      : h('div', { class: 'card' }, h('p', { class: 'icon-line text-secondary' }, icon('i-check-circle'), h('span', {}, O.overview.alertsNone)))));

  // 2. running trips
  out.push(section(O.overview.runningNow,
    o.running.length ? table(O.overview.runningNow,
      [{ label: t.common.route, primary: true }, { label: A.cols.status }, { label: A.cols.onBoard }, { label: A.cols.progress },
        { label: A.cols.lastPosition }, { label: A.cols.actions, actions: true, hidden: true }],
      o.running.map((r) => [
        h('div', { class: 'stack stack--xs' }, h('span', {}, fill(O.overview.runningRow, { bus: r.bus_label || '—', route: r.route_name })),
          h('span', { class: 'text-footnote text-secondary' }, `${tripName(r.direction)} · ${r.driver_name || '—'}`)),
        tripStatus(r.status),
        fill(O.overview.runningProgress, { onBoard: r.on_board, stopsLeft: stopsLeft(r.stops_left) }),
        progress(r.done, r.total),
        r.last_position_at ? timeAgo((Date.now() - Date.parse(r.last_position_at)) / 60000) : A.noPosition,
        button(O.trips.viewLive, { onclick: () => tripSheet(r.trip_id) }),
      ]))
      : h('div', { class: 'card' }, h('p', { class: 'text-secondary' }, O.overview.runningNone))));

  // 3. today's numbers
  const k = o.kpis;
  const stat = (label, value, iconName, meta = null, tone = '') => h('div', { class: 'stat' },
    h('div', { class: 'stat__head' }, h('span', { class: 'stat__label' }, label),
      h('span', { class: `stat__icon${tone ? ` stat__icon--${tone}` : ''}` }, icon(iconName))),
    h('span', { class: 'stat__value num' }, String(value)),
    meta ? h('span', { class: 'stat__meta' }, meta) : null);
  out.push(section(O.overview.todayNumbers,
    h('div', { class: 'stats' },
      stat(O.overview.kpiTrips, k.trips_today, 'i-bus', fill(A.kpiRunning, { n: k.running })),
      stat(O.overview.kpiOnBoard, k.on_board_now, 'i-child'),
      stat(O.overview.kpiAbsent, k.absent_today, 'i-calendar'),
      stat(O.overview.kpiDidNotBoard, k.not_boarded, 'i-alert', null, k.not_boarded ? 'warning' : ''))));

  // 4. revenue (stage 8: replaces the «المدفوعات» tab; join requests are gone)
  if (o.revenue) out.push(revenueSection(o.revenue));
  // 5. charts (stage 9)
  if (o.charts) out.push(ownerCharts(o.charts));
  return out;
}

const riyalsShort = (halalas) => formatAmount(halalas);

/** «الإيرادات آخر 6 شهور», «الركوب آخر 14 يوم», «الاشتراكات» (owner_charts: counts and sums only). */
function ownerCharts(c) {
  const CH = t.added.charts;
  const months = c.revenue.map((x, i) => ({ ...chartMonth(x.month), values: { v: x.halalas }, current: i === c.revenue.length - 1 }));
  const top = c.revenue.reduce((a, x) => (x.halalas > a.halalas ? x : a), c.revenue[0]);
  const revenue = barChart({
    label: fill(CH.revenueLabel, { current: money(c.revenue.at(-1).halalas), top: chartMonth(top.month).full, max: money(top.halalas) }),
    caption: CH.revenue, series: [{ key: 'v', label: t.added.revenue.colAmount, tone: 'soft' }], rows: months,
    format: money, short: riyalsShort, unit: CH.unitRiyal, emptyText: CH.empty,
  });
  const days = c.boarding.map((x, i) => ({ ...chartDay(x.day), values: { b: x.boarded, a: x.absent }, empty: !x.trips, current: i === c.boarding.length - 1 }));
  const sumOf = (k) => c.boarding.reduce((a, x) => a + x[k], 0);
  const boarding = barChart({
    label: fill(CH.boardingLabel, { boarded: sumOf('boarded'), absent: sumOf('absent') }), caption: CH.boarding,
    series: [{ key: 'b', label: CH.boarded, tone: 'primary' }, { key: 'a', label: CH.absent, tone: 'gray' }], rows: days,
    format: String, emptyText: CH.empty, height: 140,
  });
  const sb = c.subscriptions;
  const subs = stackedBar({
    label: fill(CH.subsLabel, sb), caption: CH.subs, format: String, emptyText: CH.empty,
    segments: [{ key: 'active', label: CH.subActive, value: sb.active, tone: 'primary' },
      { key: 'expired', label: CH.subExpired, value: sb.expired, tone: 'danger' },
      { key: 'never', label: CH.subNever, value: sb.never, tone: 'neutral' }],
  });
  const card = (title, body, key) => h('section', { class: 'card card--lg stack stack--md', 'data-chart': key },
    h('h4', { class: 'text-headline' }, title), body);
  return h('section', { class: 'stack stack--sm', 'data-charts': '' },
    h('h3', { class: 'section-title' }, CH.title),
    h('div', { class: 'charts-grid' },
      card(CH.revenue, revenue, 'revenue'), card(CH.boarding, boarding, 'boarding'), card(CH.subs, subs, 'subscriptions')));
}

function revenueSection(r) {
  const RV = t.added.revenue;
  const owner = r.my_role === 'owner';
  const stat = (label, value, iconName, meta = null, tone = '') => h('div', { class: 'stat' },
    h('div', { class: 'stat__head' }, h('span', { class: 'stat__label' }, label),
      h('span', { class: `stat__icon${tone ? ` stat__icon--${tone}` : ''}` }, icon(iconName))),
    h('span', { class: 'stat__value num' }, value),
    meta ? h('span', { class: 'stat__meta' }, meta) : null);
  const showExpired = h('a', { class: 'btn btn--plain btn--sm', href: '#/company/students', 'data-expired-link': '' }, RV.showExpired, icon('i-chevron'));
  showExpired.addEventListener('click', () => { Object.assign(S.filters, { sub: 'expired', status: 'active' }); });
  const refunds = r.needs_refund.length ? h('div', { class: 'banner banner--warning', role: 'status', 'data-needs-refund': '' }, icon('i-alert'),
    h('div', { class: 'banner__body' },
      h('p', { class: 'banner__title' }, plural(r.needs_refund.length, OPAY.needsRefund)),
      h('p', { class: 'banner__text' }, OPAY.needsRefundNote),
      ...r.needs_refund.map((p) => h('div', { class: 'row row--between' },
        h('span', { class: 'banner__text' }, `${p.student_name || '—'} · ${money(p.amount_halalas)}`),
        owner ? button(RV.refundAction, { onclick: () => revenueRefundSheet(p) }) : null)))) : null;
  const recent = r.recent.length ? table(RV.recent, [
    { label: RV.colChild, primary: true }, { label: RV.colPackage }, { label: RV.colAmount, num: true }, { label: RV.colDate },
  ], r.recent.map((x) => [
    x.student_id ? h('a', { href: `#/company/students/${x.student_id}` }, x.student_name || '—') : (x.student_name || '—'),
    x.package, h('span', { class: 'num' }, money(x.amount_halalas)), formatShortDate(x.paid_at),
  ])) : h('div', { class: 'card' }, h('p', { class: 'text-secondary' }, RV.recentEmpty));
  return h('section', { class: 'stack stack--sm', 'data-revenue': '' },
    h('h3', { class: 'section-title' }, RV.title),
    h('div', { class: 'stats' },
      stat(RV.thisMonth, money(r.month_halalas), 'i-card', fill(RV.paidThisMonth, { n: r.paid_this_month })),
      stat(RV.last30, money(r.last30_halalas), 'i-chart'),
      stat(RV.active, String(r.active_subscriptions), 'i-check-circle'),
      stat(RV.expired, String(r.expired_subscriptions), 'i-alert', r.expired_subscriptions ? showExpired : null, r.expired_subscriptions ? 'warning' : '')),
    refunds,
    h('h4', { class: 'text-headline' }, RV.recent),
    recent);
}

/** The owner refunded in Tap; record it here (mark_payment_refunded, owner only, audited). */
function revenueRefundSheet(p) {
  const RV = t.added.revenue;
  formSheet(fill(RV.refundTitle, { amount: money(p.amount_halalas) }), (form) => {
    const note = field(RV.refundNoteLabel, textarea('', { maxlength: 200, rows: 2 }));
    form.append(h('p', { class: 'text-subhead text-secondary' }, RV.refundNote), note.el);
    return async () => {
      const why = clean(note.control.value);
      if (why.length < 2) { note.setError(t.errors.required); return false; }
      await api('mark_payment_refunded', { p_payment: p.payment_id, p_note: why });
      toast(OPAY.refunded);
      refresh();
      return true;
    };
  }, { submitLabel: RV.refundAction });
}

function progress(done, total) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  const bar = h('span', { class: 'progress__bar' });
  bar.style.setProperty('--value', `${pct}%`);
  const el = h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100,
    'aria-label': fill(A.progressLabel, { done, total }) }, bar);
  el.style.minInlineSize = '96px'; // has no width of its own inside a table cell (card layout on phones)
  el.style.flex = '1 1 auto';
  return el;
}

function alertCard(a) {
  const time = formatTime(a.created_at);
  const names = joinNames(a.students.filter((s) => a.kind !== 'child_left_onboard' || s.status === 'boarded' || !s.status)
    .map((s) => s.full_name)) || joinNames(a.students.map((s) => s.full_name)) || '—';
  const bus = a.bus_label || '—';
  let title;
  let body;
  let critical = false;
  switch (a.kind) {
    case 'child_left_onboard':
      title = fill(O.overview.alertLeftOnBoard, { name: names });
      body = fill(O.overview.alertLeftOnBoardBody, { bus, route: a.route_name || '—', time });
      critical = true;
      break;
    case 'emergency':
      title = fill(O.overview.alertEmergency, { bus });
      body = fill(O.overview.alertEmergencyBody, { driver: a.driver_name || '—', time }) + (a.note ? ` · ${a.note}` : '');
      critical = true;
      break;
    case 'no_receiver':
      title = fill(O.overview.alertNoReceiver, { name: names });
      body = fill(O.overview.alertNoReceiverBody, { bus, time });
      break;
    case 'unknown_receiver':
      title = fill(O.overview.alertUnknownReceiver, { name: names });
      body = `${bus} · ${a.route_name || '—'} · ${fill(t.common.at, { time })}`;
      break;
    case 'missed_pickup':
      title = fill(A.alertMissedPickup, { name: names });
      body = `${bus} · ${a.route_name || '—'} · ${fill(t.common.at, { time })}`;
      break;
    default: // tracking_lost
      title = fill(O.overview.alertNoLocation, { bus });
      body = fill(O.overview.alertNoLocationBody, { ago: a.position_at ? timeAgo((Date.now() - Date.parse(a.position_at)) / 60000) : '—' });
  }
  const actions = [];
  const blocked = a.kind === 'child_left_onboard' && a.trip_status === 'blocked';
  if (blocked && isOwner()) actions.push(button(A.resolve.open, { kind: 'primary', onclick: () => resolveSheet(a) }));
  if (a.driver_phone) {
    actions.push(h('a', { class: 'btn btn--secondary btn--sm', href: `tel:${a.driver_phone}`,
      'aria-label': fill(t.a11y.callPhone, { name: a.driver_name || t.common.driver }) }, icon('i-phone'), h('span', {}, O.overview.alertCallDriver)));
  }
  if (a.trip_id) actions.push(button(O.overview.alertOpenTrip, { kind: 'plain', onclick: () => tripSheet(a.trip_id) }));
  if (!a.acknowledged_at) {
    const ack = button(A.ack, { kind: 'plain' });
    ack.addEventListener('click', () => act(ack, async () => {
      await api('ack_alert', { p_alert: a.id });
      toast(A.acked);
      refresh();
    }));
    actions.push(ack);
  }
  if (['emergency', 'missed_pickup', 'tracking_lost'].includes(a.kind)) {
    const close = button(A.closeAlert, { kind: 'plain' });
    close.addEventListener('click', async () => {
      if (!await confirmDialog({ title: A.closeAlertConfirm, text: A.closeAlertText, confirm: A.closeAlert })) return;
      await act(close, async () => { await api('resolve_alert', { p_alert: a.id }); toast(A.alertClosed); refresh(); });
    });
    actions.push(close);
  }
  return h('div', { class: `banner ${critical ? 'banner--critical' : 'banner--danger'}`, role: critical ? 'alert' : null },
    icon('i-alert'),
    h('div', { class: 'banner__body' },
      h('p', { class: 'banner__title' }, title),
      h('p', { class: 'banner__text' }, body),
      blocked && !isOwner() ? h('p', { class: 'banner__text' }, A.resolve.ownerOnly) : null,
      a.acknowledged_at ? h('p', { class: 'banner__text' }, fill(A.ackedAt, { time: formatTime(a.acknowledged_at) })) : null,
      h('div', { class: 'banner__actions cluster' }, ...actions)));
}

function refresh() {
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/**
 * Owner decides what happened to each child still on a blocked trip (F-3). «Collected at the office»
 * names a linked guardian or a listed receiver of that child, picked from the list (N-5).
 */
function resolveSheet(alert) {
  const onboard = alert.students.filter((s) => s.status === 'boarded');
  const list = onboard.length ? onboard : alert.students;
  const choices = new Map();
  const collectors = new Map();   // student_id -> { guardian } | { receiver }
  const people = new Map();       // student_id -> Promise<[{ value, label }]>
  const loadPeople = (sid) => {
    if (!people.has(sid)) {
      people.set(sid, api('owner_student', { p_student: sid }).then((st) => [
        ...st.guardians.map((g) => ({ value: `g:${g.id}`, label: `${g.full_name} · ${relationLabel(g.relation)}` })),
        ...st.receivers.map((r) => ({ value: `r:${r.id}`, label: `${r.full_name} · ${relationLabel(r.relation)}` })),
      ]));
    }
    return people.get(sid);
  };
  formSheet(A.resolve.title, (form) => {
    form.append(h('p', { class: 'text-subhead text-secondary' }, fill(A.resolve.body, { route: alert.route_name || '—', bus: alert.bus_label || '—' })));
    for (const s of list) {
      const gid = `res-${s.student_id}`;
      const who = h('div', { class: 'stack stack--xs', hidden: true });
      const showWho = async () => {
        put(who, h('span', { class: 'skeleton skeleton--text' }));
        who.hidden = false;
        let opts = [];
        try { opts = await loadPeople(s.student_id); } catch (ex) { put(who, h('p', { class: 'text-footnote text-danger' }, errorText(ex))); return; }
        if (!opts.length) { put(who, h('p', { class: 'text-footnote text-danger' }, A.noCollectors)); return; }
        const sel = select([{ value: '', label: '—' }, ...opts], '', { 'aria-label': A.whoCollected });
        sel.addEventListener('change', () => {
          const [k, id] = sel.value.split(':');
          if (!id) collectors.delete(s.student_id);
          else collectors.set(s.student_id, k === 'g' ? { p_guardian: id } : { p_receiver: id });
        });
        put(who, h('label', { class: 'field__label' }, A.whoCollected), sel);
      };
      form.append(h('div', { class: 'stack stack--xs', role: 'radiogroup', 'aria-labelledby': `${gid}-t` },
        h('p', { class: 'text-headline', id: `${gid}-t` }, fill(A.resolve.chooseFor, { name: s.full_name })),
        ...['returned_to_school', 'returned_to_office', 'handed_to_guardian_at_office'].map((v) => {
          const radio = h('input', { type: 'radio', name: gid, value: v });
          radio.addEventListener('change', () => {
            if (!radio.checked) return;
            choices.set(s.student_id, v);
            if (v === 'handed_to_guardian_at_office') showWho(); else { who.hidden = true; collectors.delete(s.student_id); }
          });
          return h('label', { class: 'check' }, radio, h('span', {}, A.resolve[v]));
        }),
        who));
    }
    const note = field(A.resolve.note, textarea('', { maxlength: 200 }), { optional: true });
    form.append(note.el);
    return async () => {
      if (list.some((s) => !choices.get(s.student_id))) { toast(A.resolve.chooseAll, { danger: true }); return false; }
      if (list.some((s) => choices.get(s.student_id) === 'handed_to_guardian_at_office' && !collectors.get(s.student_id))) {
        toast(A.pickCollector, { danger: true });
        return false;
      }
      const text = clean(note.control.value);
      if (!await confirmDialog({ title: A.resolve.confirmTitle, text: A.resolve.confirmText, confirm: A.resolve.confirm })) return false;
      for (const s of list) {
        await api('resolve_blocked_trip', { p_trip: alert.trip_id, p_student: s.student_id, p_resolution: choices.get(s.student_id),
          p_note: text || null, p_guardian: null, p_receiver: null, ...(collectors.get(s.student_id) || {}) });
      }
      toast(A.resolve.done);
      refresh();
      return true;
    };
  }, { submitLabel: A.resolve.submit });
}

/** Live view of one trip: crew, last position, children in stop order, open alerts. */
async function tripSheet(tripId) {
  const sh = sheetDialog(t.common.trip, { closeLabel: t.common.close });
  sh.body.append(skeletonCard());
  sh.open();
  let tr;
  try {
    tr = await api('owner_trip', { p_trip: tripId });
  } catch (ex) {
    put(sh.body, errorCard(ex, () => { sh.close(); tripSheet(tripId); }));
    return;
  }
  const title = sh.dlg.querySelector('.sheet__title');
  if (title) title.textContent = `${tripName(tr.direction)} · ${tr.route_name}`;
  const c = tr.counts;
  put(sh.body, h('div', { class: 'stack stack--md' },
    h('div', { class: 'cluster' }, tripStatus(tr.status), h('span', { class: 'text-subhead text-secondary' }, formatDate(tr.service_date))),
    h('dl', { class: 'kv' },
      h('dt', {}, O.trips.bus), h('dd', {}, tr.bus_label || '—'),
      h('dt', {}, O.trips.driver), h('dd', {}, tr.driver_name || '—'),
      h('dt', {}, O.trips.attendant), h('dd', {}, tr.attendant_name || O.trips.noAttendant),
      h('dt', {}, O.trips.startTime), h('dd', {}, tr.scheduled_at ? formatTime(tr.scheduled_at) : '—'),
      tr.started_at ? h('dt', {}, A.startedAt) : null, tr.started_at ? h('dd', {}, formatTime(tr.started_at)) : null,
      h('dt', {}, A.cols.lastPosition),
      h('dd', {}, tr.position ? timeAgo((Date.now() - Date.parse(tr.position.recorded_at)) / 60000) : A.noPosition),
      h('dt', {}, A.cols.onBoard), h('dd', {}, `${c.boarded} / ${c.total - c.absent}`)),
    tr.canceled_reason ? h('p', { class: 'text-subhead text-secondary' }, fill(A.trips.canceledReason, { reason: tr.canceled_reason })) : null,
    tr.alerts.length ? h('div', { class: 'banner banner--danger' }, icon('i-alert'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, fill(A.trips.openAlerts, { n: tr.alerts.length })))) : null,
    tr.students.length ? listGroup({
      header: t.common.students,
      rows: tr.students.map((s) => {
        // the owner can correct a crew record while the trip runs (ux.md §16 #2, appended + audited)
        const canFix = isOwner() && ['in_progress', 'blocked'].includes(tr.status) && ['boarded', 'dropped', 'no_show'].includes(s.status);
        const fix = canFix ? button(t.added.correction.action, { kind: 'plain', onclick: () => correctionSheet(tr, s, () => { sh.close(); tripSheet(tripId); }) }) : null;
        return listRow({
          title: s.full_name,
          subtitle: [s.stop_name || t.added.crew.noStop, s.handed_to_name ? fill(t.added.crew.handedTo, { receiver: s.handed_to_name }) : null]
            .filter(Boolean).join(' · '),
          trailing: fix ? h('span', { class: 'cluster' }, childStatus(s.status), fix) : childStatus(s.status),
        });
      }),
    }) : emptyState({ iconName: 'i-child', title: t.added.crew.emptyFilter })));
}

function correctionSheet(tr, s, done) {
  const CR = t.crew.correction;
  const AX = t.added.correction;
  const to = s.status === 'boarded' ? 'not_boarded' : 'boarded';
  const sh = sheetDialog(`${CR.title} · ${s.full_name}`);
  let reason = null;
  const submit = h('button', { class: 'btn btn--primary btn--block', type: 'button', disabled: true }, CR.submit);
  sh.body.append(h('div', { class: 'stack stack--md' },
    h('p', { class: 'text-callout text-secondary' }, CR.body),
    h('p', { class: 'text-subhead text-secondary' }, AX.targetLabel),
    h('p', { class: 'text-title-3 weight-semibold' }, to === 'boarded' ? AX.toOnBoard : AX.toNotBoarded),
    h('p', { class: 'text-subhead text-secondary' }, CR.reasonLabel),
    segmented('owner-corr-reason', CR.reasonLabel,
      [['mistake', CR.reasonMistake], ['wrong_child', CR.reasonWrongChild], ['other', CR.reasonOther]].map(([value, label]) => ({ value, label })),
      null, (v) => { reason = v; submit.disabled = false; }),
    submit));
  submit.addEventListener('click', () => act(submit, async () => {
    await api('correct_trip_record', { p_trip: tr.id || tr.trip_id, p_student: s.student_id, p_to: to, p_reason: reason });
    sh.close();
    toast(CR.done);
    done();
  }));
  sh.open();
}

// =================================================================== trips

async function viewTrips(main, _id, live) {
  const today = riyadhToday();
  const ranges = {
    today: [today, today],
    tomorrow: [addDays(today, 1), addDays(today, 1)],
    week: [today, addDays(today, 6)],
  };
  const [from, to] = ranges[S.tripsRange] || ranges.today;
  const [trips, setup] = await Promise.all([
    api('owner_trips', { p_company: S.company, p_from: from, p_to: to }),
    loadSetup(),
  ]);
  if (!live()) return;
  setCompanyTitle();

  const single = from === to;
  const create = single ? button(fill(A.trips.createFor, { day: S.tripsRange === 'today' ? t.common.today : t.common.tomorrow }), {
    iconName: 'i-plus', kind: trips.length ? 'secondary' : 'primary',
  }) : null;
  create?.addEventListener('click', () => act(create, async () => {
    const n = await api('create_day_trips', { p_company: S.company, p_day: from });
    toast(n ? fill(A.trips.created, { n }) : A.trips.createdNone);
    refresh();
  }, { busyText: t.common.saving }));

  const rangeChips = chips(A.trips.rangeLabel, [
    { value: 'today', label: t.common.today }, { value: 'tomorrow', label: t.common.tomorrow }, { value: 'week', label: A.trips.week },
  ], S.tripsRange, (v) => { S.tripsRange = v; refresh(); });

  const editable = (tr) => tr.status === 'planned' && tr.service_date >= today;
  const rows = trips.map((tr) => {
    const actions = [];
    if (editable(tr)) {
      actions.push(button(t.common.edit, { onclick: () => assignSheet(tr, setup) }));
      actions.push(button(A.trips.cancel, { kind: 'danger-plain', onclick: () => cancelSheet(tr) }));
    } else {
      actions.push(button(['in_progress', 'blocked'].includes(tr.status) ? O.trips.viewLive : A.view, { onclick: () => tripSheet(tr.trip_id) }));
    }
    return [
      h('div', { class: 'stack stack--xs' }, h('span', {}, tr.route_name),
        h('span', { class: 'text-footnote text-secondary' }, single ? tripName(tr.direction) : `${formatShortDate(tr.service_date)} · ${tripName(tr.direction)}`)),
      tr.scheduled_at ? formatTime(tr.scheduled_at) : '—',
      tripStatus(tr.status),
      tr.bus_label || '—',
      tr.driver_name || '—',
      tr.attendant_name || O.trips.noAttendant,
      `${tr.counts.boarded + tr.counts.dropped} / ${tr.counts.total - tr.counts.absent}`,
      h('div', { class: 'cluster' }, ...actions),
    ];
  });

  put(main, 
    pageHead(O.trips.title, single ? formatDate(from) : `${formatShortDate(from)} – ${formatShortDate(to)}`, [create]),
    h('div', { class: 'filters' }, rangeChips, h('span', { class: 'filters__count' }, plural(trips.length, A.trips.count))),
    trips.length ? table(O.trips.title, [
      { label: t.common.route, primary: true }, { label: O.trips.startTime }, { label: A.cols.status }, { label: O.trips.bus },
      { label: O.trips.driver }, { label: O.trips.attendant }, { label: A.cols.students }, { label: A.cols.actions, actions: true, hidden: true },
    ], rows) : emptyState({ iconName: 'i-bus', title: O.trips.empty }));
}

function crewOptions(setup, role, { none = null } = {}) {
  const opts = setup.staff.filter((m) => m.role === role && m.is_active).map((m) => ({ value: m.user_id, label: m.full_name }));
  return none ? [{ value: '', label: none }, ...opts] : opts;
}
function busOptions(setup, none = A.none) {
  return [{ value: '', label: none }, ...setup.buses.filter((b) => b.is_active).map((b) => ({ value: b.id, label: `${b.label || ''} ${b.plate_number}`.trim() }))];
}

function assignSheet(tr, setup) {
  formSheet(fill(A.trips.assignTitle, { trip: tripName(tr.direction), route: tr.route_name }), (form) => {
    const bus = field(O.trips.bus, select(busOptions(setup), tr.bus_id));
    const drv = field(O.trips.driver, select(crewOptions(setup, 'driver', { none: A.choose }), tr.driver_user_id));
    const att = field(O.trips.attendant, select(crewOptions(setup, 'attendant', { none: O.trips.noAttendant }), tr.attendant_user_id));
    form.append(h('p', { class: 'text-subhead text-secondary' }, formatDate(tr.service_date)), bus.el, drv.el, att.el);
    return async () => {
      if (!drv.control.value) { drv.setError(t.errors.required); return false; }
      await api('assign_trip', { p_trip: tr.trip_id, p_bus: bus.control.value || null, p_driver: drv.control.value, p_attendant: att.control.value || null });
      toast(t.common.saved);
      refresh();
      return true;
    };
  });
}

function cancelSheet(tr) {
  formSheet(A.trips.cancelTitle, (form) => {
    form.append(h('p', { class: 'text-subhead' }, `${tripName(tr.direction)} · ${tr.route_name} · ${formatDate(tr.service_date)}`),
      h('p', { class: 'text-subhead text-secondary' }, A.trips.cancelText));
    const reason = field(A.trips.cancelReason, input('', { maxlength: 120 }), { optional: true, hint: A.trips.cancelReasonHint });
    form.append(reason.el);
    return async () => {
      const r = await api('cancel_trip', { p_trip: tr.trip_id, p_reason: clean(reason.control.value) || null });
      toast(fill(A.trips.canceled, { n: r.notified }));
      refresh();
      return true;
    };
  }, { submitLabel: A.trips.cancelConfirm, danger: true });
}

// ================================================================ students

async function viewStudents(main, id, live) {
  if (id) return viewStudent(main, id, live);
  const [list, setup, subs] = await Promise.all([api('owner_students', { p_company: S.company }), loadSetup(),
    api('owner_subscriptions', { p_company: S.company }).catch(() => [])]);
  if (!live()) return;
  setCompanyTitle();
  S.pending = list.filter((s) => s.status === 'pending').length;
  const f = S.filters;
  const subOf = new Map(subs.map((x) => [x.student_id, x]));
  const subSel = select([{ value: '', label: A.statusAll }, { value: 'expired', label: t.added.studentsFilter.expired }], f.sub,
    { class: 'select select--sm', 'aria-label': t.added.childSub.section, 'data-filter': 'sub' });

  const search = h('input', { class: 'input input--sm search__input', type: 'search', placeholder: O.students.search, 'aria-label': O.students.search });
  search.value = f.q;
  const schoolSel = select([{ value: '', label: A.allSchools }, ...setup.schools.map((s) => ({ value: s.id, label: s.name }))], f.school,
    { class: 'select select--sm', 'aria-label': O.students.school });
  const routeSel = select([{ value: '', label: A.allRoutes }, { value: '-', label: A.noRoute }, ...setup.routes.map((r) => ({ value: r.id, label: r.name }))], f.route,
    { class: 'select select--sm', 'aria-label': O.students.route });
  const statusSel = select([{ value: 'active', label: A.statusActive }, { value: 'inactive', label: A.statusArchived }, { value: '', label: A.statusAll }], f.status,
    { class: 'select select--sm', 'aria-label': A.cols.status });
  const count = h('span', { class: 'filters__count', 'aria-live': 'polite' });
  const body = h('div', {});

  const filtered = () => {
    const q = clean(search.value);
    return list.filter((s) => s.status !== 'pending'
      && (!f.status || s.status === f.status)
      && (!f.school || s.school_id === f.school)
      && (!f.route || (f.route === '-' ? !s.route_id : s.route_id === f.route))
      && (f.sub !== 'expired' || subOf.get(s.id)?.active === false)
      && (!q || s.full_name.includes(q) || s.board_code === q));
  };
  const draw = () => {
    f.q = search.value;
    f.school = schoolSel.value;
    f.route = routeSel.value;
    f.status = statusSel.value;
    f.sub = subSel.value;
    const rows = filtered();
    count.textContent = fill(A.countOf, { n: rows.length, total: list.filter((s) => s.status !== 'pending').length });
    put(body, rows.length ? table(O.students.title, [
      { label: O.students.name, primary: true }, { label: O.students.school }, { label: O.students.route }, { label: O.students.stop },
      { label: A.linkCol }, { label: A.cardCode }, { label: A.cols.actions, actions: true, hidden: true },
    ], rows.map((s) => [
      h('a', { href: `#/company/students/${s.id}` }, userCell(s.full_name, s.id)),
      s.school_name || '—',
      s.route_name ? `${s.route_name}${s.direction && s.direction !== 'both' ? ` (${dirShort(s.direction)})` : ''}` : A.noRoute,
      s.stop_name || '—',
      h('span', { class: `status ${s.guardians ? 'status--done' : 'status--waiting'}` }, icon(s.guardians ? 'i-user-check' : 'i-clock'),
        s.status === 'inactive' ? A.statusArchived : s.guardians ? O.students.linked : O.students.notLinked),
      h('span', { class: 'ltr num' }, s.board_code || '—'),
      button(A.open, { href: `#/company/students/${s.id}`, aria: fill(A.openFor, { name: s.full_name }) }),
    ])) : emptyState({ iconName: 'i-child', title: list.length ? A.noMatch : O.students.empty }));
  };
  [schoolSel, routeSel, statusSel, subSel].forEach((el) => el.addEventListener('change', draw));
  search.addEventListener('input', draw);

  const print = button(A.printCards, { iconName: 'i-qr', onclick: () => {
    const rows = filtered().filter((s) => s.status === 'active' && s.board_code);
    if (!rows.length) { toast(A.noMatch, { danger: true }); return; }
    printCards(rows);
  } });

  put(main, 
    pageHead(O.students.title, plural(list.filter((s) => s.status === 'active').length, A.studentsCount), [
      print, button(O.students.add, { kind: 'primary', iconName: 'i-plus', href: '#/company/students/new' })]),
    h('div', { class: 'filters', role: 'search' },
      h('div', { class: 'search' }, icon('i-search'), search),
      h('div', { class: 'filters__group' }, schoolSel, routeSel, statusSel, subSel),
      count),
    body);
  draw();
}


async function viewStudent(main, id, live) {
  const setup = await loadSetup();
  const isNew = id === 'new';
  const st = isNew ? null : await api('owner_student', { p_student: id });
  if (!live()) return;
  setCompanyTitle();

  const back = h('a', { class: 'btn btn--plain btn--sm', href: '#/company/students' }, icon('i-chevron-back'), h('span', {}, O.students.title));
  const name = field(O.students.name, input(st?.full_name, { maxlength: 80, autocomplete: 'off', 'data-autofocus': isNew || null }));
  const grade = field(O.students.grade, input(st?.grade, { maxlength: 30 }), { optional: true });
  const school = field(O.students.school, select([{ value: '', label: A.choose }, ...setup.schools.map((s) => ({ value: s.id, label: s.name }))], st?.school_id));
  const label = field(A.homeLabel, input(st?.home_stop_label, { maxlength: 120 }), { optional: true, hint: A.homeLabelHint, full: true });
  const save = h('button', { class: 'btn btn--primary', type: 'submit' }, t.common.save);
  const form = h('form', { class: 'form-grid', novalidate: true }, name.el, grade.el, school.el, label.el,
    h('div', { class: 'form-actions form-grid__full' }, save, isNew ? button(t.common.cancel, { href: '#/company/students', sm: false }) : null));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const n = clean(name.control.value);
    if (n.length < 2) { name.setError(t.errors.required); name.control.focus(); return; }
    if (!school.control.value) { school.setError(t.errors.required); return; }
    act(save, async () => {
      const newId = await api('save_student', { p_company: S.company, p_student: st?.id || null, p_full_name: n,
        p_grade: clean(grade.control.value) || null, p_school: school.control.value, p_home_stop_label: clean(label.control.value) || null });
      invalidate();
      toast(t.common.saved);
      if (isNew) location.hash = `#/company/students/${newId}`; else refresh();
    });
  });

  const dataCard = h('div', { class: 'card card--lg' }, h('section', { class: 'form-section' },
    h('h3', { class: 'form-section__title' }, A.studentData), h('p', { class: 'form-section__text' }, A.studentDataText), form));

  if (isNew) {
    put(main, h('div', { class: 'stack stack--md' }, h('div', {}, back), pageHead(O.students.add), dataCard));
    return;
  }

  const side = [];
  const preview = h('div', { class: 'student-cards' }, studentCardEl(st));
  side.push(h('div', { class: 'stack stack--sm' },
    h('h3', { class: 'section-title' }, O.students.card),
    preview,
    h('div', { class: 'cluster' },
      button(O.students.cardPrint, { iconName: 'i-qr', onclick: () => printCards([st]) }),
      button(A.cardDownload, { onclick: () => downloadCard(st) })),
    h('p', { class: 'text-footnote text-secondary' }, A.cardNote)));

  put(main, h('div', { class: 'stack stack--md' },
    h('div', {}, back),
    pageHead(st.full_name, [st.school_name, st.status === 'inactive' ? A.statusArchived : null].filter(Boolean).join(' · ')),
    h('div', { class: 'split' },
      h('div', { class: 'stack stack--md' }, dataCard, routeCard(st, setup), guardiansCard(st), medicalCard(st), archiveCard(st)),
      h('div', { class: 'stack stack--md' }, ...side))));
}

function routeCard(st, setup) {
  const routes = setup.routes.filter((r) => r.is_active && (!st.school_id || r.school_id === st.school_id));
  const route = field(O.students.route, select([{ value: '', label: A.noRoute }, ...routes.map((r) => ({ value: r.id, label: r.name }))], st.route_id));
  const stop = field(O.students.stop, select([], null));
  const fillStops = () => {
    const r = setup.routes.find((x) => x.id === route.control.value);
    put(stop.control, ...(r ? r.stops : []).map((s) => h('option', { value: s.id, selected: s.id === st.stop_id }, `${s.seq}. ${s.name}`)));
    stop.control.disabled = !r || !r.stops.length;
    stop.el.hidden = !r;
  };
  route.control.addEventListener('change', fillStops);
  fillStops();
  let dir = st.direction || 'both';
  const dirSeg = segmented(`dir-${st.id}`, A.direction, [
    { value: 'both', label: t.common.tripBoth }, { value: 'to_school', label: t.common.tripMorningShort }, { value: 'to_home', label: t.common.tripReturnShort },
  ], dir, (v) => { dir = v; });
  const save = h('button', { class: 'btn btn--primary', type: 'submit' }, t.common.save);
  const form = h('form', { class: 'form-grid', novalidate: true }, route.el, stop.el,
    h('div', { class: 'field form-grid__full' }, h('span', { class: 'field__label' }, A.direction), dirSeg),
    h('div', { class: 'form-actions form-grid__full' }, save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (route.control.value && !stop.control.value) { stop.setError(A.addStopsFirst); return; }
    act(save, async () => {
      await api('assign_student', { p_student: st.id, p_route: route.control.value || null, p_stop: stop.control.value || null, p_direction: dir });
      invalidate();
      toast(t.common.saved);
      refresh();
    });
  });
  return h('div', { class: 'card card--lg' }, h('section', { class: 'form-section' },
    h('h3', { class: 'form-section__title' }, A.routeSection), h('p', { class: 'form-section__text' }, A.routeSectionText), form));
}

function guardiansCard(st) {
  const rows = st.guardians.map((g) => listRow({
    iconName: 'i-user-check', title: g.full_name, subtitle: [g.relation ? (t.common.relations[g.relation] || g.relation) : null].filter(Boolean).join(''),
    trailing: phoneLink(g.phone, g.full_name),
  }));
  const invites = st.invites.map((i) => {
    const revoke = button(O.students.inviteRevoke, { kind: 'danger-plain' });
    revoke.addEventListener('click', async () => {
      if (!await confirmDialog({ title: A.inviteRevokeConfirm, confirm: O.students.inviteRevoke, danger: true })) return;
      await act(revoke, async () => { await api('revoke_invite', { p_invite: i.id }); toast(A.inviteRevoked); refresh(); });
    });
    return listRow({ iconName: 'i-clock', iconTone: 'neutral', title: ltr(formatPhoneLocal(i.phone)),
      subtitle: fill(O.students.inviteExpires, { date: formatDate(i.expires_at) }), trailing: revoke });
  });
  const create = button(O.students.inviteCreate, { kind: 'primary', iconName: 'i-plus', onclick: () => inviteSheet(st) });
  const receivers = st.receivers.map((r) => listRow({ iconName: 'i-users', title: r.full_name, subtitle: r.relation || null,
    trailing: phoneLink(r.phone, r.full_name) }));
  return h('div', { class: 'card card--lg stack stack--md' },
    h('h3', { class: 'form-section__title' }, A.guardians),
    rows.length ? h('ul', { class: 'list' }, ...rows.map((r) => h('li', {}, r))) : h('p', { class: 'text-secondary' }, O.students.notLinked),
    invites.length ? h('div', { class: 'stack stack--xs' }, h('p', { class: 'text-subhead text-secondary' }, A.openInvites),
      h('ul', { class: 'list' }, ...invites.map((r) => h('li', {}, r)))) : null,
    st.status !== 'inactive' ? h('div', { class: 'stack stack--xs' }, h('p', { class: 'text-subhead text-secondary' }, A.inviteHelp), h('div', {}, create)) : null,
    receivers.length ? h('div', { class: 'stack stack--xs' }, h('p', { class: 'text-subhead text-secondary' }, O.students.receivers),
      h('ul', { class: 'list' }, ...receivers.map((r) => h('li', {}, r)))) : null);
}

function inviteSheet(st) {
  formSheet(O.students.inviteCreate, (form, sh) => {
    const phone = field(O.students.guardianPhone, input('', { type: 'tel', inputmode: 'tel', dir: 'ltr', class: 'input input--ltr', maxlength: 20,
      placeholder: t.auth.phonePlaceholder }), { hint: A.inviteHint });
    form.append(phone.el);
    return async () => {
      const p = normalizeSaudiPhone(phone.control.value);
      if (!p) { phone.setError(t.errors.phoneInvalid); return false; }
      const inv = await api('create_invite', { p_student: st.id, p_phone: p });
      sh.close();
      inviteCreatedSheet(st, inv);
      return false;
    };
  }, { submitLabel: O.students.inviteCreate });
}

/** The code is shown once (only its HMAC is stored, F-7). */
function inviteCreatedSheet(st, inv) {
  const sh = sheetDialog(O.students.inviteCode, { closeLabel: t.common.done });
  sh.dlg.addEventListener('close', refresh);
  const shareText = fill(O.students.inviteShareText, { name: st.full_name, code: inv.code });
  const copy = button(A.copyCode, { kind: 'secondary', sm: false, block: true });
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(inv.code); toast(A.copied); } catch { toast(A.copyFailed, { danger: true }); }
  });
  const share = navigator.share ? button(O.students.inviteShare, { kind: 'primary', sm: false, block: true, onclick: async () => {
    try { await navigator.share({ text: shareText }); } catch { /* closed */ }
  } }) : null;
  sh.body.append(h('div', { class: 'stack stack--md text-center' },
    h('p', { class: 'text-subhead text-secondary' }, ...fillNodes(O.students.inviteFor, { phone: ltr(formatPhoneLocal(inv.phone)) })),
    h('p', { class: 'text-large-title num', dir: 'ltr', 'aria-label': inv.code.split('').join(' ') },
      `${inv.code.slice(0, 4)} ${inv.code.slice(4)}`),
    h('p', { class: 'text-subhead' }, fill(O.students.inviteExpires, { date: formatDate(inv.expires_at) })),
    h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-lock'), h('span', {}, A.inviteOnce)),
    h('div', { class: 'btn-stack' }, share, copy)));
  sh.open();
}

function medicalCard(st) {
  const kids = [];
  if (!st.medical_consent) {
    kids.push(h('p', { class: 'icon-line text-subhead text-secondary' }, icon('i-lock'), h('span', {}, O.students.medicalNoConsent)));
  } else {
    kids.push(h('p', { class: 'text-subhead' }, st.has_medical_note ? A.medicalSaved : A.medicalNone));
    const actions = [];
    if (st.has_medical_note && isOwner()) {
      const view = button(A.medicalView, { iconName: 'i-medical' });
      view.addEventListener('click', () => act(view, async () => {
        const r = await api('student_medical', { p_student: st.id });
        const sh = sheetDialog(O.students.medical, { closeLabel: t.common.close });
        sh.body.append(h('div', { class: 'stack stack--md' },
          h('p', { class: 'text-body' }, r.allowed ? (r.notes || A.medicalNone) : errorText(r.error || 'not_allowed')),
          h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-info'), h('span', {}, O.students.medicalViewLogged))));
        sh.open();
      }, { busyText: t.common.loading }));
      actions.push(view);
    }
    actions.push(button(st.has_medical_note ? A.medicalReplace : A.medicalAdd, { onclick: () => medicalSheet(st) }));
    if (st.has_medical_note) {
      const del = button(A.medicalClear, { kind: 'danger-plain' });
      del.addEventListener('click', async () => {
        if (!await confirmDialog({ title: A.medicalClearConfirm, confirm: A.medicalClear, danger: true })) return;
        await act(del, async () => { await api('set_student_medical_note', { p_student: st.id, p_notes: null }); toast(A.medicalCleared); refresh(); });
      });
      actions.push(del);
    }
    kids.push(h('div', { class: 'cluster' }, ...actions));
    kids.push(h('p', { class: 'text-footnote text-secondary' }, isOwner() ? O.students.medicalViewLogged : A.medicalStaffNote));
  }
  return h('div', { class: 'card card--lg stack stack--sm' }, h('h3', { class: 'form-section__title' }, O.students.medical), ...kids);
}

function medicalSheet(st) {
  formSheet(O.students.medical, (form) => {
    const note = field(O.students.medical, textarea('', { maxlength: 1000, rows: 4 }), { hint: A.medicalHint });
    form.append(note.el);
    return async () => {
      const v = clean(note.control.value);
      if (v.length < 2) { note.setError(t.errors.required); return false; }
      await api('set_student_medical_note', { p_student: st.id, p_notes: v });
      toast(A.medicalSavedToast);
      refresh();
      return true;
    };
  });
}

function archiveCard(st) {
  const archived = st.status === 'inactive';
  const btn = button(archived ? A.restore : A.archive, { kind: archived ? 'secondary' : 'danger-plain' });
  btn.addEventListener('click', async () => {
    if (!archived && !await confirmDialog({ title: fill(A.archiveConfirm, { name: st.full_name }), text: A.archiveText, confirm: A.archive, danger: true })) return;
    await act(btn, async () => {
      await api('set_student_status', { p_student: st.id, p_status: archived ? 'active' : 'inactive' });
      invalidate();
      toast(archived ? A.restored : A.archived);
      refresh();
    });
  });
  return h('div', { class: 'card stack stack--xs' }, h('p', { class: 'text-subhead text-secondary' }, archived ? A.archivedText : A.archiveHint), h('div', {}, btn));
}

// -------------------------------------------------------------- student card

function studentCardEl(st) {
  const qr = h('div', { class: 'student-card__qr' });
  if (st.board_code) qr.append(qrSvg(`BUSNA-${st.board_code}`, { label: fill(A.qrLabel, { code: st.board_code }) }));
  return h('article', { class: 'student-card' },
    h('div', { class: 'student-card__head' }, h('img', { class: 'student-card__logo', src: 'assets/logo.svg', alt: '' }),
      h('span', { class: 'student-card__company' }, S.companyName)),
    h('div', { class: 'student-card__info' }, h('p', { class: 'student-card__name' }, st.full_name),
      h('p', { class: 'student-card__school' }, st.school_name || '')),
    h('div', { class: 'student-card__foot' }, h('span', { class: 'student-card__label' }, A.cardCode),
      h('span', { class: 'student-card__code' }, st.board_code || '—')),
    qr);
}

/** Print only the cards (design §26 print flow): 10 cards per A4 page. */
function printCards(list) {
  const sheet = h('div', { class: 'student-cards print-sheet print-only' }, ...list.map(studentCardEl));
  document.body.append(sheet);
  document.body.classList.add('print-only-cards');
  const done = () => { sheet.remove(); document.body.classList.remove('print-only-cards'); };
  window.addEventListener('afterprint', done, { once: true });
  setTimeout(() => { window.print(); setTimeout(() => { if (sheet.isConnected && !matchMedia('print').matches) done(); }, 1000); }, 50);
}

/** PNG of one card (ID-1, 85.6 × 54 mm at 300 dpi), drawn on a canvas; nothing leaves the device. */
async function downloadCard(st) {
  const W = 1011;
  const H = 638;
  const canvas = h('canvas', { width: W, height: H });
  const c = canvas.getContext('2d');
  c.fillStyle = '#fff';
  c.beginPath();
  c.roundRect(0, 0, W, H, 38);
  c.fill();
  c.strokeStyle = '#D1D1D6';
  c.lineWidth = 3;
  c.stroke();
  const logo = new Image();
  logo.src = 'assets/logo.svg';
  try { await logo.decode(); c.drawImage(logo, W - 60 - 72, 48, 72, 72); } catch { /* text only */ }
  c.direction = 'rtl';
  c.textAlign = 'right';
  c.fillStyle = '#3C3C43';
  c.font = '600 34px system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif';
  c.fillText(S.companyName, W - 150, 96);
  c.fillStyle = '#000';
  c.font = '700 56px system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif';
  c.fillText(st.full_name, W - 60, 260, W - 420);
  c.fillStyle = '#3C3C43';
  c.font = '400 38px system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif';
  c.fillText(st.school_name || '', W - 60, 320, W - 420);
  c.font = '500 30px system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif';
  c.fillText(A.cardCode, W - 60, 520);
  c.direction = 'ltr';
  c.font = '700 52px ui-monospace, "SF Mono", Menlo, Consolas, monospace';
  c.fillStyle = '#000';
  c.fillText(st.board_code || '', W - 60, 585);
  if (st.board_code) drawQr(c, `BUSNA-${st.board_code}`, 60, H - 60 - 307, 307);
  canvas.toBlob((blob) => {
    if (!blob) { toast(t.errors.generic, { danger: true }); return; }
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: `busna-card-${st.board_code || 'student'}.png` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }, 'image/png');
}

// ================================================================== routes

async function viewRoutes(main, id, live) {
  const setup = await loadSetup(true);
  if (!live()) return;
  setCompanyTitle();
  if (id) return viewRoute(main, id, setup);
  const routes = setup.routes;
  S.openRoutes ||= new Set();
  put(main, 
    pageHead(O.routes.title, plural(routes.filter((r) => r.is_active).length, A.routesCount),
      [button(O.routes.add, { kind: 'primary', iconName: 'i-plus', href: '#/company/routes/new' })]),
    routes.length ? h('div', { class: 'stack stack--md', 'data-routes': '' }, ...routes.map((r) => routeBox(r, setup)))
      : emptyState({ iconName: 'i-route', title: O.routes.empty,
        action: setup.schools.length ? button(O.routes.add, { kind: 'primary', href: '#/company/routes/new', sm: false }) : h('p', { class: 'text-secondary' }, A.addSchoolFirst) }));
}

// one Leaflet map per open route; all destroyed when the view changes (routeOwner) or the box closes
const routeMaps = new Map();
function destroyRouteMaps() {
  for (const m of routeMaps.values()) m.then((x) => x?.destroy()).catch(() => {});
  routeMaps.clear();
}

/** «المسارات» (stage 8): a box per route, closed by default; the ^ button opens it (map + stops). */
function routeBox(r, setup) {
  const RM = t.added.routeMap;
  const bodyId = `route-body-${r.id}`;
  // «^» while closed; .chevron-toggle turns it over when open
  const toggle = h('button', { class: 'btn btn--plain btn--icon chevron-toggle', type: 'button', 'aria-expanded': 'false', 'aria-controls': bodyId,
    'aria-label': fill(RM.open, { name: r.name }), 'data-route-toggle': r.id }, icon('i-chevron-down'));
  const body = h('div', { id: bodyId, class: 'stack stack--md', hidden: true });
  const meta = [r.school_name, r.bus_label, plural(r.students, A.studentsCount)].filter(Boolean).join(' · ');
  const box = h('section', { class: 'card card--lg stack stack--md', 'data-route': r.id },
    h('div', { class: 'row' },
      h('span', { class: 'list-row__icon list-row__icon--soft', 'aria-hidden': 'true' }, icon('i-route')),
      h('div', { class: 'grow' },
        h('h3', { class: 'text-headline' }, r.name, r.is_active ? null : ` (${A.statusArchived})`),
        h('p', { class: 'text-subhead text-secondary' }, `${meta} · ${plural(r.stops.length, RM.stopsCount)}`)),
      toggle),
    body);

  const close = () => {
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', fill(RM.open, { name: r.name }));
    body.hidden = true;
    clear(body);
    routeMaps.get(r.id)?.then((m) => m?.destroy()).catch(() => {});
    routeMaps.delete(r.id);
    S.openRoutes.delete(r.id);
  };
  const open = () => {
    toggle.setAttribute('aria-expanded', 'true');
    toggle.setAttribute('aria-label', fill(RM.close, { name: r.name }));
    body.hidden = false;
    S.openRoutes.add(r.id);
    fillRouteBody(r, setup, body);
  };
  toggle.addEventListener('click', () => (toggle.getAttribute('aria-expanded') === 'true' ? close() : open()));
  if (S.openRoutes.has(r.id)) queueMicrotask(open);
  return box;
}

function fillRouteBody(r, setup, body) {
  const RM = t.added.routeMap;
  const school = setup.schools.find((x) => x.id === r.school_id) || null;
  const mapEl = h('div', { class: 'route-map', 'data-route-map': r.id });
  const tilesNote = h('p', { class: 'text-footnote text-secondary', hidden: true }, RM.tilesFailed);
  const pickBar = h('div', { class: 'banner', role: 'status', hidden: true });
  let editor = null;
  const mapP = createRouteMap(mapEl, {
    label: fill(RM.mapLabel, { name: r.name }),
    onTilesFailed: () => { tilesNote.hidden = false; },
    onPick: (pos) => editor?.picked(pos),
  }).catch(() => null);
  routeMaps.set(r.id, mapP);
  let fitted = false;
  editor = stopsEditor(r, setup, {
    onDraw: (stops) => mapP.then((m) => {
      if (!m) return;
      m.update({ stops, school });
      if (!fitted) { fitted = true; m.invalidate(); m.fit(); }
    }),
    onPick: (name, cancel) => {
      mapP.then((m) => m?.pick(!!name));
      clear(pickBar);
      pickBar.hidden = !name;
      if (!name) return;
      const stop = button(RM.cancelPick, { onclick: cancel });
      pickBar.append(icon('i-locate'), h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, fill(RM.tapMap, { name }))), stop);
      mapEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    },
  });
  body.append(
    mapEl, tilesNote, pickBar,
    h('div', { class: 'row row--between' },
      h('p', { class: 'text-subhead text-secondary' },
        [r.driver_name, r.attendant_name, [r.to_school_time, r.to_home_time].filter(Boolean).join(' · ')].filter(Boolean).join(' · ') || '—'),
      button(RM.editRoute, { href: `#/company/routes/${r.id}`, iconName: 'i-settings', aria: fill(A.openFor, { name: r.name }) })),
    editor.el);
}

function viewRoute(main, id, setup) {
  const isNew = id === 'new';
  const r = isNew ? null : setup.routes.find((x) => x.id === id);
  if (!isNew && !r) throw new ApiError('not_found');
  const back = h('a', { class: 'btn btn--plain btn--sm', href: '#/company/routes' }, icon('i-chevron-back'), h('span', {}, O.routes.title));

  const name = field(A.routeName, input(r?.name, { maxlength: 80, 'data-autofocus': isNew || null }));
  const school = field(O.students.school, select([{ value: '', label: A.choose }, ...setup.schools.map((s) => ({ value: s.id, label: s.name }))], r?.school_id));
  const bus = field(O.trips.bus, select(busOptions(setup), r?.bus_id));
  const drv = field(A.defaultDriver, select(crewOptions(setup, 'driver', { none: A.none }), r?.default_driver_id));
  const att = field(A.defaultAttendant, select(crewOptions(setup, 'attendant', { none: O.trips.noAttendant }), r?.default_attendant_id));
  const tSchool = field(A.toSchoolTime, input(r?.to_school_time, { type: 'time', dir: 'ltr' }), { optional: true });
  const tHome = field(A.toHomeTime, input(r?.to_home_time, { type: 'time', dir: 'ltr' }), { optional: true });
  const save = h('button', { class: 'btn btn--primary', type: 'submit' }, t.common.save);
  const form = h('form', { class: 'form-grid', novalidate: true }, name.el, school.el, tSchool.el, tHome.el, bus.el, drv.el, att.el,
    h('div', { class: 'form-actions form-grid__full' }, save, isNew ? button(t.common.cancel, { href: '#/company/routes', sm: false }) : null));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const n = clean(name.control.value);
    if (n.length < 2) { name.setError(t.errors.required); name.control.focus(); return; }
    if (!school.control.value) { school.setError(t.errors.required); return; }
    act(save, async () => {
      const newId = await api('save_route', { p_company: S.company, p_route: r?.id || null, p_name: n, p_school: school.control.value,
        p_bus: bus.control.value || null, p_driver: drv.control.value || null, p_attendant: att.control.value || null,
        p_to_school_time: tSchool.control.value || null, p_to_home_time: tHome.control.value || null });
      invalidate();
      toast(t.common.saved);
      if (isNew) location.hash = `#/company/routes/${newId}`; else refresh();
    });
  });
  const dataCard = h('div', { class: 'card card--lg' }, h('section', { class: 'form-section' },
    h('h3', { class: 'form-section__title' }, A.routeData), h('p', { class: 'form-section__text' }, A.routeDataText), form));
  if (isNew) {
    put(main, h('div', { class: 'stack stack--md' }, h('div', {}, back), pageHead(O.routes.add), dataCard));
    return;
  }
  const toggle = button(r.is_active ? A.routeStop : A.routeStart, { kind: r.is_active ? 'danger-plain' : 'secondary' });
  toggle.addEventListener('click', async () => {
    if (r.is_active && !await confirmDialog({ title: A.routeStopConfirm, text: A.routeStopText, confirm: A.routeStop, danger: true })) return;
    await act(toggle, async () => { await api('set_route_active', { p_route: r.id, p_active: !r.is_active }); invalidate(); refresh(); });
  });
  put(main, h('div', { class: 'stack stack--md' },
    h('div', {}, back),
    pageHead(r.name, `${r.school_name} · ${plural(r.students, A.studentsCount)}`),
    h('div', { class: 'split' },
      h('div', { class: 'stack stack--md' }, stopsEditor(r, setup)),
      h('div', { class: 'stack stack--md' }, dataCard, h('div', { class: 'card stack stack--xs' },
        h('p', { class: 'text-subhead text-secondary' }, r.is_active ? A.routeStopHint : A.routeStoppedText), h('div', {}, toggle))))));
}

/** Ordered stops with move up / down (keyboard and screen-reader friendly), rename, add, remove. */
function stopsEditor(r, setup, hooks = null) {
  let stops = r.stops.map((s) => ({ ...s }));
  let picking = -1; // index of the stop whose location is being set on the map (route boxes only)
  const RM = t.added.routeMap;
  let dirty = false;
  const list = h('ol', { class: 'list' });
  const saveBtn = h('button', { class: 'btn btn--primary', type: 'button', disabled: true }, A.saveOrder);
  const status = h('p', { class: 'text-footnote text-secondary', 'aria-live': 'polite' });
  const mark = () => { dirty = true; saveBtn.disabled = false; status.textContent = A.unsaved; };

  const draw = (focusIdx = null, focusDir = null) => {
    clear(list);
    stops.forEach((s, i) => {
      const up = h('button', { class: 'btn btn--plain btn--icon', type: 'button', 'aria-label': fill(A.moveUp, { name: s.name }), disabled: i === 0 || null },
        upIcon());
      const down = h('button', { class: 'btn btn--plain btn--icon', type: 'button', 'aria-label': fill(A.moveDown, { name: s.name }), disabled: i === stops.length - 1 || null },
        icon('i-chevron-down'));
      const del = h('button', { class: 'btn btn--plain btn--icon', type: 'button', 'aria-label': fill(A.removeStop, { name: s.name }) }, icon('i-x'));
      up.addEventListener('click', () => { [stops[i - 1], stops[i]] = [stops[i], stops[i - 1]]; mark(); draw(i - 1, 'up'); });
      down.addEventListener('click', () => { [stops[i + 1], stops[i]] = [stops[i], stops[i + 1]]; mark(); draw(i + 1, 'down'); });
      del.addEventListener('click', async () => {
        if (s.students?.length) { toast(A.stopHasStudents, { danger: true }); return; }
        stops.splice(i, 1); mark(); draw();
      });
      const kids = (s.students || []).map((x) => x.full_name);
      let locate = null;
      if (hooks) {
        locate = h('button', { class: 'btn btn--plain btn--icon', type: 'button', 'aria-label': `${RM.setLocation}: ${s.name}`,
          'aria-pressed': picking === i ? 'true' : 'false', 'data-locate': String(i) }, icon('i-locate'));
        locate.addEventListener('click', () => startPick(picking === i ? -1 : i));
      }
      const row = h('li', { 'data-stop': String(i) }, h('div', { class: `list-row list-row--tall${hooks ? ' list-row--stop' : ''}` },
        h('span', { class: 'list-row__icon list-row__icon--soft num', 'aria-hidden': 'true' }, String(i + 1)),
        h('span', { class: 'list-row__body' },
          h('span', { class: 'list-row__title' }, s.name),
          h('span', { class: 'list-row__subtitle' }, kids.length ? `${plural(kids.length, A.studentsCount)}: ${joinNames(kids)}` : A.noStudentsAtStop),
          hooks && (s.lat == null || s.lng == null) ? h('span', { class: 'list-row__subtitle text-danger' }, RM.noLocation) : null),
        h('span', { class: 'row stop-actions' }, locate, h('span', { class: 'stack' }, up, down), del)));
      if (!hooks) {
        row.querySelector('.row').style.gap = 'var(--space-1)';
        row.querySelector('.stack').style.gap = '0';
      }
      list.append(row);
      if (focusIdx === i) (focusDir === 'up' ? (up.disabled ? down : up) : (down.disabled ? up : down)).focus();
    });
    if (!stops.length) list.append(h('li', {}, h('div', { class: 'list-row' }, h('span', { class: 'list-row__body text-secondary' }, A.noStops))));
    hooks?.onDraw(stops);
  };
  const startPick = (i) => {
    picking = i;
    hooks?.onPick(i >= 0 ? stops[i].name : null, () => startPick(-1));
    draw();
  };

  const addName = input('', { maxlength: 80, placeholder: A.stopNamePlaceholder, 'aria-label': A.stopName });
  const addBtn = button(O.routes.addStop, { iconName: 'i-plus' });
  addBtn.addEventListener('click', () => {
    const n = clean(addName.value);
    if (n.length < 2) { addName.focus(); return; }
    stops.push({ id: null, name: n, lat: null, lng: null, students: [] });
    addName.value = '';
    mark();
    if (hooks) startPick(stops.length - 1); else draw();
  });
  addName.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addBtn.click(); } });

  saveBtn.addEventListener('click', () => act(saveBtn, async () => {
    const saved = await api('save_route_stops', { p_route: r.id, p_stops: stops.map((s) => ({ id: s.id || undefined, name: s.name, lat: s.lat ?? undefined, lng: s.lng ?? undefined })) });
    dirty = false;
    invalidate();
    toast(A.orderSaved);
    stops = saved.map((s) => ({ ...s, students: (stops.find((x) => x.id === s.id) || {}).students || [] }));
    saveBtn.disabled = true;
    status.textContent = '';
    picking = -1;
    hooks?.onPick(null);
    draw();
    refresh();
  }));

  // assign a child of this school to a stop
  const assign = assignToStop(r, setup);
  draw();
  const el = h(hooks ? 'div' : 'div', { class: hooks ? 'stack stack--md' : 'card card--lg stack stack--md' },
    h('div', { class: 'row row--between' }, h('h3', { class: 'form-section__title' }, O.routes.stops)),
    h('p', { class: 'text-subhead text-secondary' }, A.reorderHint),
    list,
    h('div', { class: 'row' }, h('div', { class: 'grow' }, addName), addBtn),
    h('div', { class: 'cluster' }, saveBtn, status),
    assign);
  if (!hooks) return el;
  return {
    el,
    /** a tap on the map while setting a stop's location */
    picked(pos) {
      if (picking < 0) return;
      if (!inSaudi(pos.lat, pos.lng)) { toast(RM.outside, { danger: true }); return; }
      Object.assign(stops[picking], pos);
      picking = -1;
      hooks.onPick(null);
      mark();
      status.textContent = RM.located;
      draw();
    },
  };
}

function assignToStop(r, setup) {
  if (!r.stops.length) return null;
  const wrap = h('div', { class: 'stack stack--sm' }, h('h4', { class: 'text-headline' }, A.assignTitle), h('p', { class: 'text-subhead text-secondary' }, A.assignText));
  const studentSel = select([{ value: '', label: A.loadingStudents }], '', { 'aria-label': t.common.student });
  const stopSel = select(r.stops.map((s) => ({ value: s.id, label: `${s.seq}. ${s.name}` })), r.stops[0].id, { 'aria-label': t.common.stop });
  const go = button(A.assignButton, { kind: 'primary' });
  wrap.append(h('div', { class: 'form-grid' }, field(t.common.student, studentSel).el, field(t.common.stop, stopSel).el,
    h('div', { class: 'form-actions form-grid__full' }, go)));
  api('owner_students', { p_company: S.company }).then((list) => {
    const options = list.filter((s) => s.status === 'active' && s.route_id !== r.id && (!s.school_id || s.school_id === r.school_id));
    put(studentSel, h('option', { value: '' }, options.length ? A.choose : A.noStudentsToAssign),
      ...options.map((s) => h('option', { value: s.id }, s.route_name ? `${s.full_name} (${s.route_name})` : s.full_name)));
  }).catch(() => { put(studentSel, h('option', { value: '' }, t.errors.generic)); });
  go.addEventListener('click', () => {
    if (!studentSel.value) { studentSel.focus(); return; }
    act(go, async () => {
      await api('assign_student', { p_student: studentSel.value, p_route: r.id, p_stop: stopSel.value, p_direction: 'both' });
      invalidate();
      toast(t.common.saved);
      refresh();
    });
  });
  return wrap;
}

// =================================================================== buses

async function viewBuses(main, _id, live) {
  const setup = await loadSetup(true);
  if (!live()) return;
  setCompanyTitle();
  put(main, 
    pageHead(O.buses.title, plural(setup.buses.filter((b) => b.is_active).length, A.busesCount),
      [button(O.buses.add, { kind: 'primary', iconName: 'i-plus', onclick: () => busSheet(null) })]),
    setup.buses.length ? table(O.buses.title, [
      { label: O.buses.name, primary: true }, { label: O.buses.plate }, { label: O.buses.capacity, num: true },
      { label: A.routesCol, num: true }, { label: A.cols.status }, { label: A.cols.actions, actions: true, hidden: true },
    ], setup.buses.map((b) => {
      const toggle = button(b.is_active ? A.deactivate : A.activate, { kind: b.is_active ? 'danger-plain' : 'secondary' });
      toggle.addEventListener('click', () => act(toggle, async () => {
        await api('set_bus_active', { p_bus: b.id, p_active: !b.is_active });
        invalidate();
        refresh();
      }));
      return [
        b.label || b.plate_number,
        h('bdi', { dir: 'rtl' }, b.plate_number),
        b.capacity != null ? String(b.capacity) : '—',
        String(b.routes),
        activeStatus(b.is_active),
        h('div', { class: 'cluster' }, button(t.common.edit, { onclick: () => busSheet(b) }), toggle),
      ];
    })) : emptyState({ iconName: 'i-bus', title: O.buses.empty }));
}

const activeStatus = (on) => h('span', { class: `status ${on ? 'status--done' : 'status--absent'}` }, icon(on ? 'i-check' : 'i-minus'), on ? A.active : A.inactive);

function busSheet(b) {
  formSheet(b ? t.common.edit : O.buses.add, (form) => {
    const label = field(O.buses.name, input(b?.label, { maxlength: 40, placeholder: A.busNamePlaceholder }), { optional: true });
    const plate = field(O.buses.plate, input(b?.plate_number, { maxlength: 20 }));
    const cap = field(O.buses.capacity, input(b?.capacity, { type: 'text', inputmode: 'numeric', maxlength: 3, dir: 'ltr', class: 'input input--ltr' }), { optional: true });
    form.append(label.el, plate.el, cap.el);
    return async () => {
      const p = clean(plate.control.value);
      if (p.length < 2) { plate.setError(t.errors.required); return false; }
      const c = clean(cap.control.value);
      if (c && !/^\d{1,3}$/.test(c)) { cap.setError(A.capacityInvalid); return false; }
      await api('save_bus', { p_company: S.company, p_bus: b?.id || null, p_label: clean(label.control.value) || null, p_plate: p, p_capacity: c ? Number(c) : null });
      invalidate();
      toast(t.common.saved);
      refresh();
      return true;
    };
  });
}

// =================================================================== staff

async function viewStaff(main, _id, live) {
  const setup = await loadSetup(true);
  if (!live()) return;
  setCompanyTitle();
  const owner = isOwner();
  const ROLE = { owner: t.common.roles.owner, staff: A.roleStaff, driver: t.common.roles.driver, attendant: t.common.roles.attendant };
  const rows = setup.staff.map((m) => {
    let action = null;
    if (owner && m.role !== 'owner' && !m.is_me) {
      action = button(m.is_active ? O.staff.deactivate : O.staff.activate, { kind: m.is_active ? 'danger-plain' : 'secondary' });
      action.addEventListener('click', async () => {
        if (m.is_active && !await confirmDialog({ title: fill(A.deactivateConfirm, { name: m.full_name }), text: A.deactivateText, confirm: O.staff.deactivate, danger: true })) return;
        await act(action, async () => { await api('set_member_active', { p_member: m.member_id, p_active: !m.is_active }); invalidate(); refresh(); });
      });
    }
    if (owner && !action) action = h('span', { class: 'text-footnote text-secondary' }, m.is_me ? A.you : '');
    const row = [userCell(m.full_name, m.user_id), ROLE[m.role], m.phone ? ltr(formatPhoneLocal(m.phone)) : '—', activeStatus(m.is_active)];
    return owner ? [...row, action] : row;
  });
  // N-1/N-2: an invite waits for that person to accept in the app, for 7 days
  const invites = setup.staff_invites.filter((i) => i.role !== 'owner').map((i) => {
    let action;
    if (i.state === 'open') {
      action = button(A.inviteCancel, { kind: 'danger-plain' });
      action.addEventListener('click', () => act(action, async () => { await api('revoke_staff_invite', { p_invite: i.id }); invalidate(); refresh(); }));
    } else {
      action = button(A.inviteAgain, { kind: 'secondary' });
      action.addEventListener('click', () => act(action, async () => {
        await api('invite_staff', { p_company: S.company, p_phone: i.phone, p_role: i.role, p_full_name: i.full_name });
        toast(A.staffInviteSent); invalidate(); refresh();
      }));
    }
    const state = i.state === 'open'
      ? h('span', { class: 'status status--waiting' }, icon('i-clock'), fill(A.inviteOpenUntil, { date: formatShortDate(i.expires_at) }))
      : h('span', { class: 'status status--cancelled' }, icon('i-x'), i.state === 'declined' ? A.inviteDeclined : A.inviteExpired);
    return [userCell(i.full_name, i.id), ROLE[i.role], ltr(formatPhoneLocal(i.phone)), state, action];
  });
  const cols = [{ label: O.staff.name, primary: true }, { label: O.staff.role }, { label: O.staff.phone }, { label: A.cols.status },
    owner ? { label: A.cols.actions, actions: true, hidden: true } : null].filter(Boolean);
  put(main, 
    pageHead(O.staff.title, plural(setup.staff.filter((m) => m.is_active).length, A.membersCount),
      [owner ? button(A.staffAdd, { kind: 'primary', iconName: 'i-plus', onclick: () => staffSheet() }) : null]),
    owner ? null : h('p', { class: 'icon-line text-subhead text-secondary' }, icon('i-info'), h('span', {}, A.staffOwnerOnly)),
    rows.length ? table(O.staff.title, cols, rows) : emptyState({ iconName: 'i-users', title: O.staff.empty }),
    invites.length ? section(A.invitesTitle, table(A.invitesTitle, cols, invites)) : null);
}

function staffSheet() {
  let role = 'driver';
  formSheet(A.staffAdd, (form) => {
    form.append(h('div', { class: 'field' }, h('span', { class: 'field__label' }, O.staff.role),
      segmented('staff-role', O.staff.role, [
        { value: 'driver', label: t.common.roles.driver }, { value: 'attendant', label: t.common.roles.attendant }, { value: 'staff', label: A.roleStaff },
      ], role, (v) => { role = v; })));
    const name = field(O.staff.name, input('', { maxlength: 80, autocomplete: 'off' }));
    const phone = field(O.staff.phone, input('', { type: 'tel', inputmode: 'tel', dir: 'ltr', class: 'input input--ltr', maxlength: 20, placeholder: t.auth.phonePlaceholder }),
      { hint: A.staffPhoneHint });
    form.append(name.el, phone.el);
    return async () => {
      const n = clean(name.control.value);
      if (n.length < 2) { name.setError(t.errors.required); return false; }
      const p = normalizeSaudiPhone(phone.control.value);
      if (!p) { phone.setError(t.errors.phoneInvalid); return false; }
      const r = await api('invite_staff', { p_company: S.company, p_phone: p, p_role: role, p_full_name: n });
      invalidate();
      if (r.status === 'pending') toast(A.staffInviteSent);
      refresh();
      return true;
    };
  }, { submitLabel: t.common.add });
}

// ================================================================= schools

async function viewSchools(main, _id, live) {
  const setup = await loadSetup(true);
  if (!live()) return;
  setCompanyTitle();
  put(main, 
    pageHead(O.schools.title, plural(setup.schools.length, A.schoolsCount),
      [button(O.schools.add, { kind: 'primary', iconName: 'i-plus', onclick: () => schoolSheet(null) })]),
    setup.schools.length ? table(O.schools.title, [
      { label: O.schools.name, primary: true }, { label: O.schools.district }, { label: A.location }, { label: t.common.students, num: true },
      { label: A.routesCol, num: true }, { label: A.cols.actions, actions: true, hidden: true },
    ], setup.schools.map((s) => {
      const del = s.students || s.routes ? null : button(t.common.remove, { kind: 'danger-plain' });
      del?.addEventListener('click', async () => {
        if (!await confirmDialog({ title: fill(A.deleteConfirm, { name: s.name }), confirm: t.common.remove, danger: true })) return;
        await act(del, async () => { await api('delete_school', { p_school: s.id }); invalidate(); refresh(); });
      });
      return [s.name, s.district || '—', s.lat != null ? A.locationSet : A.locationMissing, String(s.students), String(s.routes),
        h('div', { class: 'cluster' }, button(t.common.edit, { onclick: () => schoolSheet(s) }), del)];
    })) : emptyState({ iconName: 'i-school', title: O.schools.empty }));
}

function schoolSheet(s) {
  formSheet(s ? t.common.edit : O.schools.add, (form) => {
    const name = field(O.schools.name, input(s?.name, { maxlength: 120 }));
    const district = field(O.schools.district, input(s?.district, { maxlength: 60 }), { optional: true });
    const coords = field(A.coords, input(s?.lat != null ? `${s.lat}, ${s.lng}` : '', { dir: 'ltr', class: 'input input--ltr', inputmode: 'decimal', placeholder: '24.7136, 46.6753' }),
      { optional: true, hint: A.coordsHint });
    const here = button(A.useMyLocation, { iconName: 'i-locate' });
    here.addEventListener('click', () => {
      if (!navigator.geolocation) { toast(t.errors.locationUnavailable, { danger: true }); return; }
      setBusy(here, true, t.common.loading);
      navigator.geolocation.getCurrentPosition((p) => {
        setBusy(here, false);
        coords.control.value = `${p.coords.latitude.toFixed(6)}, ${p.coords.longitude.toFixed(6)}`;
      }, (err) => {
        setBusy(here, false);
        toast(err.code === 1 ? t.errors.locationDenied : t.errors.locationUnavailable, { danger: true });
      }, { enableHighAccuracy: true, timeout: 15000 });
    });
    form.append(name.el, district.el, coords.el, h('div', {}, here));
    return async () => {
      const n = clean(name.control.value);
      if (n.length < 2) { name.setError(t.errors.required); return false; }
      const raw = clean(coords.control.value);
      let lat = null;
      let lng = null;
      if (raw) {
        const m = /^(-?\d{1,2}(?:\.\d+)?)\s*[,،]\s*(-?\d{1,3}(?:\.\d+)?)$/.exec(raw);
        if (!m || Math.abs(Number(m[1])) > 90 || Math.abs(Number(m[2])) > 180) { coords.setError(A.coordsInvalid); return false; }
        lat = Number(m[1]);
        lng = Number(m[2]);
      }
      await api('save_school', { p_company: S.company, p_school: s?.id || null, p_name: n, p_district: clean(district.control.value) || null, p_lat: lat, p_lng: lng });
      invalidate();
      toast(t.common.saved);
      refresh();
      return true;
    };
  });
}

// ================================================================ payments
// Fee plans, issuing a period's invoices, invoice statuses (ux.md §9.2). Amounts come from the
// saved plan on the server; «مدفوعة» only after the server verified the charge with Tap.

/** '350' / '350.5' / '٣٥٠٫٥' riyals -> halalas (integer) or null. */
function parseRiyals(v) {
  const s = normalizeDigits(String(v ?? '')).replace(/[٫,]/g, '.').replace(/\s+/g, '');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}
const riyals = (halalas) => (halalas % 100 ? (halalas / 100).toFixed(2) : String(halalas / 100));

function monthLabel(day) {
  return new Intl.DateTimeFormat(LOCALE, { timeZone: TIME_ZONE, month: 'long', year: 'numeric' }).format(new Date(`${day}T12:00:00+03:00`));
}

const PAY_FILTERS = ['', 'due', 'overdue', 'pending', 'paid', 'canceled', 'refunded'];
function payStatusLabel(st) {
  const P = t.parent.payments;
  return { '': OPAY.all, due: P.statusDue, overdue: P.statusOverdue, pending: P.statusPending, paid: P.statusPaid, canceled: P.statusCancelled,
    refunded: OPAY.statusRefunded }[st];
}

function planScope(p) {
  if (p.school_id) return fill(OPAY.scopeSchool, { name: p.school_name || '—' });
  if (p.route_id) return fill(OPAY.scopeRoute, { name: p.route_name || '—' });
  return OPAY.scopeAll;
}

async function viewPayments(main, _id, live) {
  const OP = O.payments;
  const AP = OPAY;
  const r = await api('owner_payments', { p_company: S.company, p_period: S.pay.period });
  if (!live()) return;
  S.role = r.my_role;
  S.companyName = r.company.name;
  S.pay.period = r.period;
  setCompanyTitle();
  const owner = isOwner();
  const T = r.totals;

  const stat = (label, value, iconName, meta = null, tone = '') => h('div', { class: 'stat' },
    h('div', { class: 'stat__head' }, h('span', { class: 'stat__label' }, label),
      h('span', { class: `stat__icon${tone ? ` stat__icon--${tone}` : ''}` }, icon(iconName))),
    h('span', { class: 'stat__value num' }, money(value)),   // «8,900 ر.س», same formatter as the parent side (ux.md §16 #14)
    meta ? h('span', { class: 'stat__meta' }, meta) : null);
  const stats = h('div', { class: 'stats' },
    stat(AP.totalDue, T.due_halalas, 'i-clock', plural(T.due_count, AP.invoicesCount)),
    stat(AP.totalOverdue, T.overdue_halalas, 'i-alert', plural(T.overdue_count, AP.invoicesCount), T.overdue_count ? 'danger' : ''),
    stat(AP.totalPaid, T.paid_halalas, 'i-check', plural(T.paid_count, AP.invoicesCount)),
    h('div', { class: 'stat' },
      h('div', { class: 'stat__head' }, h('span', { class: 'stat__label' }, AP.totalCount), h('span', { class: 'stat__icon' }, icon('i-card'))),
      h('span', { class: 'stat__value num' }, String(T.count)),
      h('span', { class: 'stat__meta' }, fill(AP.paidShare, { n: T.count ? Math.round((T.paid_count / Math.max(1, T.count - T.canceled_count)) * 100) : 0 }))));
  const refundBanner = T.needs_refund_count ? h('div', { class: 'banner banner--warning', role: 'status' }, icon('i-alert'),
    h('div', { class: 'banner__body' }, h('p', { class: 'banner__title' }, plural(T.needs_refund_count, AP.needsRefund)),
      h('p', { class: 'banner__text' }, AP.needsRefundNote))) : null;

  // ---- invoices of the period, filtered on this device
  const periodSel = select(r.periods.length ? r.periods.map((p) => ({ value: p.period, label: p.period })) : [{ value: '', label: '—' }],
    r.period || '', { class: 'select select--sm', 'aria-label': AP.periodLabel });
  periodSel.addEventListener('change', () => { S.pay.period = periodSel.value || null; refresh(); });
  const statusSel = select(PAY_FILTERS.map((v) => ({ value: v, label: payStatusLabel(v) })), S.pay.status, { class: 'select select--sm', 'aria-label': AP.statusLabel });
  const q = h('input', { class: 'input input--sm search__input', type: 'search', placeholder: AP.searchStudent, 'aria-label': AP.searchStudent, maxlength: 60 });
  q.value = S.pay.q;
  const count = h('span', { class: 'filters__count', 'aria-live': 'polite' });
  const listBox = h('div', {});
  const visible = () => {
    const needle = clean(q.value);
    return r.invoices.filter((i) => (!S.pay.status || i.status === S.pay.status)
      && (!needle || (i.student_name || '').includes(needle) || String(i.invoice_no).includes(needle)));
  };
  const drawList = () => {
    const rows = visible();
    count.textContent = fill(A.countOf, { n: rows.length, total: r.invoices.length });
    if (!r.invoices.length) { put(listBox, emptyState({ iconName: 'i-card', title: AP.invoicesEmpty })); return; }
    if (!rows.length) { put(listBox, emptyState({ iconName: 'i-search', title: AP.noMatch })); return; }
    put(listBox, table(OP.invoices, [
      { label: AP.cols.student, primary: true }, { label: AP.cols.no }, { label: AP.cols.amount, num: true }, { label: AP.cols.due },
      { label: AP.cols.status }, { label: A.cols.actions, actions: true, hidden: true },
    ], rows.map((i) => [
      h('div', { class: 'stack stack--xs' }, userCell(i.student_name || '—', i.student_id),
        h('span', { class: 'text-footnote text-secondary' }, [i.title, i.school_name].filter(Boolean).join(' · '))),
      ltr(String(i.invoice_no)),
      h('span', { class: 'stack stack--xs' }, h('span', { class: 'num' }, money(i.amount_halalas)),
        i.discount_halalas ? h('span', { class: 'text-footnote text-secondary' }, `${AP.discount} ${formatAmount(i.discount_halalas)}`) : null),
      i.due_on ? formatShortDate(i.due_on) : '—',
      h('span', { class: 'stack stack--xs' }, invoiceStatus(i.status),
        i.needs_refund ? h('span', { class: 'status status--refund' }, icon('i-alert'), plural(1, AP.needsRefund)) : null),
      button(AP.details, { onclick: () => invoiceSheet(i.id) }),
    ])));
  };
  statusSel.addEventListener('change', () => { S.pay.status = statusSel.value; drawList(); });
  q.addEventListener('input', () => { S.pay.q = q.value; drawList(); });
  drawList();

  const csv = button(A.reports.csv, { iconName: 'i-chart', onclick: () => {
    const rows = visible();
    downloadCsv(`${AP.csvName}-${(r.period || 'all').replace(/\s+/g, '-')}.csv`, AP.csvCols, rows.map((i) => [
      i.invoice_no, i.student_name, i.school_name, i.route_name, i.title, i.period, riyals(i.subtotal_halalas), riyals(i.discount_halalas),
      riyals(i.amount_halalas), payStatusLabel(i.status) || i.status, i.due_on || '', i.paid_at ? riyadhToday(new Date(i.paid_at)) : '',
    ]));
  } });
  csv.disabled = !r.invoices.length;

  // ---- fee plans
  const activePlans = r.plans.filter((p) => p.is_active);
  const issue = button(OP.issue, { kind: 'primary', iconName: 'i-plus', onclick: () => issueSheet(activePlans) });
  issue.disabled = !activePlans.length;
  const plans = r.plans.length ? table(OP.fees, [
    { label: AP.planName, primary: true }, { label: AP.scope }, { label: AP.period }, { label: AP.cols.amount, num: true },
    { label: t.common.students, num: true }, { label: A.cols.status }, owner ? { label: A.cols.actions, actions: true, hidden: true } : null,
  ].filter(Boolean), r.plans.map((p) => {
    const row = [p.name, planScope(p), p.period === 'term' ? AP.periodTerm : AP.periodMonth, money(p.amount_halalas),
      String(p.students), activeStatus(p.is_active)];
    if (!owner) return row;
    const toggle = button(p.is_active ? O.staff.deactivate : O.staff.activate, { kind: p.is_active ? 'danger-plain' : 'secondary' });
    toggle.addEventListener('click', () => act(toggle, async () => {
      await api('set_fee_plan_active', { p_plan: p.id, p_active: !p.is_active });
      refresh();
    }));
    return [...row, h('div', { class: 'cluster' }, button(t.common.edit, { onclick: () => planSheet(p) }), toggle)];
  })) : emptyState({ iconName: 'i-card', title: AP.plansEmpty });

  put(main,
    pageHead(OP.title, OP.serverNote, [issue, csv]),
    h('div', { class: 'stack stack--md' }, stats, refundBanner),
    section(OP.invoices,
      h('div', { class: 'filters', role: 'search' },
        h('div', { class: 'search' }, icon('i-search'), q),
        h('div', { class: 'filters__group' }, periodSel, statusSel),
        count),
      listBox),
    h('section', { class: 'stack stack--sm' },
      h('div', { class: 'row' }, h('h3', { class: 'section-title grow' }, OP.fees),
        owner ? button(AP.addPlan, { iconName: 'i-plus', onclick: () => planSheet(null) }) : null),
      plans,
      h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-info'), h('span', {}, t.added.pay.vatIncluded))),
    owner ? null : h('p', { class: 'icon-line text-subhead text-secondary' }, icon('i-lock'), h('span', {}, AP.ownerOnly)));
}

/** «الإعدادات» › «الباقات»: the packages parents choose from (fee plans; owner edits). */
function packagesCard(plans) {
  const AP = OPAY;
  const PK = t.added.packages;
  const owner = isOwner();
  const list = plans.length ? table(PK.title, [
    { label: AP.planName, primary: true }, { label: AP.scope }, { label: AP.period }, { label: AP.cols.amount, num: true },
    { label: A.cols.status }, owner ? { label: A.cols.actions, actions: true, hidden: true } : null,
  ].filter(Boolean), plans.map((p) => {
    const row = [p.name, planScope(p), p.period === 'term' ? AP.periodTerm : AP.periodMonth, money(p.amount_halalas), activeStatus(p.is_active)];
    if (!owner) return row;
    const toggle = button(p.is_active ? O.staff.deactivate : O.staff.activate, { kind: p.is_active ? 'danger-plain' : 'secondary' });
    toggle.addEventListener('click', () => act(toggle, async () => {
      await api('set_fee_plan_active', { p_plan: p.id, p_active: !p.is_active });
      refresh();
    }));
    return [...row, h('div', { class: 'cluster' }, button(t.common.edit, { onclick: () => planSheet(p) }), toggle)];
  })) : emptyState({ iconName: 'i-card', title: AP.plansEmpty });
  return h('section', { class: 'card card--lg stack stack--md', 'data-packages': '' },
    h('div', { class: 'row' }, h('h3', { class: 'form-section__title grow' }, PK.title),
      owner ? button(PK.add, { iconName: 'i-plus', onclick: () => planSheet(null) }) : null),
    h('p', { class: 'form-section__text' }, `${PK.text} ${PK.termNote}`),
    list,
    h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-info'), h('span', {}, t.added.pay.vatIncluded)));
}

/** «الحد الأعلى للطلاب» for the whole company (min with the platform plan's limit). */
function studentCapCard(c) {
  const SC = t.added.studentCap;
  const usage = h('p', { class: 'text-title-3 weight-semibold num', 'data-cap-usage': '' },
    c.effective ? fill(SC.usage, { n: c.used, max: c.effective }) : fill(SC.usageNoCap, { n: c.used }));
  const cap = field(SC.label, input(c.cap ?? '', { inputmode: 'numeric', dir: 'ltr', class: 'input input--ltr', maxlength: 6, id: 'student-cap' }),
    { hint: SC.hint, optional: true });
  const save = button(t.common.save, { kind: 'primary', sm: false });
  save.addEventListener('click', () => {
    const v = normalizeDigits(cap.control.value).trim();
    const n = v === '' ? null : Number(v);
    cap.setError(null);
    if (n !== null && (!Number.isInteger(n) || n < 1 || n > 100000)) { cap.setError(SC.invalid); return; }
    act(save, async () => {
      await api('set_student_cap', { p_company: S.company, p_cap: n });
      toast(SC.saved);
      refresh();
    });
  });
  return h('section', { class: 'card card--lg stack stack--md', 'data-student-cap': '' },
    h('h3', { class: 'form-section__title' }, SC.title),
    usage,
    c.plan_max ? h('p', { class: 'text-footnote text-secondary' }, fill(SC.planNote, { max: c.plan_max })) : null,
    cap.el, h('div', {}, save));
}

function planSheet(p) {
  const AP = OPAY;
  formSheet(p ? AP.editPlan : AP.addPlan, (form) => {
    const name = field(AP.planName, input(p?.name, { maxlength: 60, placeholder: AP.planNamePlaceholder }));
    const scopeOpts = [{ value: '', label: AP.scopeAll }];
    const setupP = loadSetup();
    const scope = field(AP.scope, select(scopeOpts, ''));
    setupP.then((setup) => {
      for (const sc of setup.schools) scope.control.append(h('option', { value: `s:${sc.id}` }, fill(AP.scopeSchool, { name: sc.name })));
      for (const ro of setup.routes) scope.control.append(h('option', { value: `r:${ro.id}` }, fill(AP.scopeRoute, { name: ro.name })));
      scope.control.value = p?.school_id ? `s:${p.school_id}` : p?.route_id ? `r:${p.route_id}` : '';
    }).catch(() => {});
    let period = p?.period || 'month';
    const per = h('div', { class: 'field' }, h('span', { class: 'field__label' }, AP.period),
      segmented('plan-period', AP.period, [{ value: 'month', label: AP.periodMonth }, { value: 'term', label: AP.periodTerm }], period, (v) => { period = v; }));
    const amount = field(AP.amount, input(p ? riyals(p.amount_halalas) : '', { inputmode: 'decimal', dir: 'ltr', class: 'input input--ltr', maxlength: 10 }),
      { hint: AP.amountHint });
    form.append(name.el, scope.el, per, amount.el);
    return async () => {
      const n = clean(name.control.value);
      if (n.length < 2) { name.setError(t.errors.required); return false; }
      const amt = parseRiyals(amount.control.value);
      if (amt == null || amt < 100 || amt > 10000000) { amount.setError(AP.amountInvalid); return false; }
      const v = scope.control.value;
      await api('save_fee_plan', { p_company: S.company, p_plan: p?.id || null, p_name: n,
        p_school: v.startsWith('s:') ? v.slice(2) : null, p_route: v.startsWith('r:') ? v.slice(2) : null, p_period: period, p_amount_halalas: amt });
      toast(t.common.saved);
      refresh();
      return true;
    };
  }, { submitLabel: p ? t.common.save : t.common.add });
}

function issueSheet(plans) {
  const AP = OPAY;
  const today = riyadhToday();
  formSheet(O.payments.issue, (form) => {
    const plan = field(AP.issueFor, select(plans.map((p) => ({ value: p.id, label: `${p.name} · ${money(p.amount_halalas)} · ${planScope(p)}` })), plans[0]?.id));
    const period = field(AP.issuePeriod, input(monthLabel(today), { maxlength: 40 }), { hint: AP.issuePeriodHint });
    const due = field(AP.dueOn, input(addDays(today, 10), { type: 'date', min: today, max: addDays(today, 180), dir: 'ltr', class: 'input input--ltr' }));
    form.append(plan.el, period.el, due.el, h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-info'), h('span', {}, AP.issueNote)));
    return async () => {
      const per = clean(period.control.value);
      if (per.length < 2) { period.setError(t.errors.required); return false; }
      if (!due.control.value || due.control.value < today) { due.setError(t.added.errors.invalidDate); return false; }
      const r = await api('issue_invoices', { p_company: S.company, p_plan: plan.control.value, p_period: per, p_due_on: due.control.value });
      toast(fill(AP.issued, { created: plural(r.created, AP.invoicesCount), skipped: plural(r.skipped, AP.invoicesCount) }));
      S.pay.period = per;
      S.pay.status = '';
      refresh();
      return true;
    };
  }, { submitLabel: AP.issueSubmit });
}

async function invoiceSheet(id) {
  const AP = OPAY;
  let inv;
  try { inv = await api('owner_invoice', { p_invoice: id }); } catch (ex) { toast(errorText(ex), { danger: true }); return; }
  const sh = sheetDialog(fill(AP.invoiceTitle, { no: inv.invoice_no }));
  const kv = (label, value) => [h('dt', {}, label), h('dd', {}, value ?? '—')];
  const attempts = inv.payments.length
    ? h('ul', { class: 'stack stack--sm' }, ...inv.payments.map((p) => h('li', { class: 'stack stack--xs' },
      h('div', { class: 'row' }, h('span', { class: 'grow' }, `${(p.status === 'refund_due' ? t.added.payRefund.statusRefundDue : AP.payStatus[p.status]) || p.status} · ${money(p.amount_halalas)}`),
        h('span', { class: 'text-footnote text-secondary' }, `${formatShortDate(p.created_at)} ${formatTime(p.created_at)}`)),
      h('span', { class: 'text-footnote text-secondary' }, [p.payer_name, p.tap_reference || p.tap_charge_id].filter(Boolean).join(' · ')),
      p.needs_refund ? h('span', { class: 'stack stack--xs' }, h('span', { class: 'status status--refund' }, icon('i-alert'), plural(1, AP.needsRefund)),
        h('span', { class: 'text-footnote text-secondary' }, AP.needsRefundNote)) : null,
      p.refunded_at ? h('span', { class: 'text-footnote text-secondary' }, fill(t.added.payRefund.refundedOn, { date: formatDate(p.refunded_at) })) : null,
      p.needs_refund && isOwner()
        ? button(t.added.payRefund.mark, { kind: 'plain', onclick: () => { sh.close(); paymentRefundSheet(inv, p); } }) : null)))
    : h('p', { class: 'text-secondary text-subhead' }, AP.attemptsEmpty);
  const actions = [];
  if (isOwner() && inv.status !== 'paid' && ['due', 'overdue', 'pending'].includes(inv.status)) {
    actions.push(button(AP.discount, { onclick: () => { sh.close(); discountSheet(inv); } }),
      button(AP.cancel, { kind: 'danger-plain', onclick: () => { sh.close(); cancelInvoiceSheet(inv); } }));
  }
  if (isOwner() && inv.status === 'paid') actions.push(button(AP.refund, { onclick: () => { sh.close(); refundSheet(inv); } }));
  sh.body.append(h('div', { class: 'stack stack--md' },
    h('div', { class: 'row' }, h('p', { class: 'text-title-3 num grow' }, money(inv.amount_halalas)), invoiceStatus(inv.status)),
    h('dl', { class: 'kv' },
      ...kv(AP.cols.student, inv.student_name), ...kv(AP.cols.fee, inv.title), ...kv(AP.periodLabel, inv.period),
      ...(inv.discount_halalas ? [...kv(AP.subtotal, money(inv.subtotal_halalas)),
        ...kv(AP.discount, `${money(inv.discount_halalas)} · ${inv.discount_reason || ''}`)] : []),
      ...kv(AP.cols.due, inv.due_on ? formatDate(inv.due_on) : null),
      ...(inv.paid_at ? kv(t.parent.payments.statusPaid, formatDate(inv.paid_at)) : []),
      ...(inv.canceled_reason ? kv(AP.cancelReason, inv.canceled_reason) : []),
      ...(inv.refund_note ? kv(AP.refundNote, inv.refund_note) : [])),
    h('h3', { class: 'section-title' }, AP.attempts), attempts,
    actions.length ? h('div', { class: 'cluster' }, ...actions) : null,
    !isOwner() ? h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-lock'), h('span', {}, AP.ownerOnly)) : null));
  sh.open();
}

function discountSheet(inv) {
  const AP = OPAY;
  formSheet(AP.discountTitle, (form) => {
    const amount = field(AP.discountAmount, input(inv.discount_halalas ? riyals(inv.discount_halalas) : '', { inputmode: 'decimal', dir: 'ltr', class: 'input input--ltr', maxlength: 10 }),
      { hint: fill(`${AP.subtotal}: {amount}`, { amount: money(inv.subtotal_halalas) }) });
    const reason = field(AP.discountReason, input(inv.discount_reason || '', { maxlength: 120 }), { hint: AP.discountHint });
    form.append(h('p', { class: 'text-subhead text-secondary' }, `${inv.student_name || ''} · ${inv.period}`), amount.el, reason.el);
    return async () => {
      const amt = parseRiyals(amount.control.value || '0');
      if (amt == null) { amount.setError(AP.amountInvalid); return false; }
      if (amt >= inv.subtotal_halalas) { amount.setError(t.added.errors.discountTooBig); return false; }
      const why = clean(reason.control.value);
      if (amt > 0 && why.length < 3) { reason.setError(AP.reasonRequired); return false; }
      await api('discount_invoice', { p_invoice: inv.id, p_discount_halalas: amt, p_reason: why || null });
      toast(AP.discountSaved);
      refresh();
      return true;
    };
  });
}

function cancelInvoiceSheet(inv) {
  const AP = OPAY;
  formSheet(AP.cancelConfirm, (form) => {
    const reason = field(AP.cancelReason, input('', { maxlength: 120 }));
    form.append(h('p', { class: 'text-subhead text-secondary' }, `${inv.student_name || ''} · ${inv.period} · ${money(inv.amount_halalas)}`), reason.el);
    return async () => {
      const why = clean(reason.control.value);
      if (why.length < 3) { reason.setError(AP.reasonRequired); return false; }
      await api('cancel_invoice', { p_invoice: inv.id, p_reason: why });
      toast(AP.canceled);
      refresh();
      return true;
    };
  }, { submitLabel: AP.cancel, danger: true });
}

// A payment Tap captured that could not settle its invoice (refund_due): the owner refunds it in the
// Tap dashboard, then records it here (security round 3, P4-2).
function paymentRefundSheet(inv, p) {
  const AP = OPAY;
  formSheet(t.added.payRefund.title, (form) => {
    const note = field(AP.refundNote, textarea('', { maxlength: 200 }), { hint: AP.refundHint });
    form.append(h('p', { class: 'text-subhead text-secondary' },
      [inv.student_name, inv.period, money(p.amount_halalas), p.payer_name].filter(Boolean).join(' · ')), note.el);
    return async () => {
      const why = clean(note.control.value);
      if (why.length < 3) { note.setError(AP.reasonRequired); return false; }
      await api('mark_payment_refunded', { p_payment: p.id, p_note: why });
      toast(AP.refunded);
      refresh();
      return true;
    };
  }, { submitLabel: t.added.payRefund.mark });
}

function refundSheet(inv) {
  const AP = OPAY;
  formSheet(AP.refund, (form) => {
    const note = field(AP.refundNote, textarea('', { maxlength: 200 }), { hint: AP.refundHint });
    form.append(h('p', { class: 'text-subhead text-secondary' }, `${inv.student_name || ''} · ${inv.period} · ${money(inv.amount_halalas)}`), note.el);
    return async () => {
      const why = clean(note.control.value);
      if (why.length < 3) { note.setError(AP.reasonRequired); return false; }
      await api('mark_invoice_refunded', { p_invoice: inv.id, p_note: why });
      toast(AP.refunded);
      refresh();
      return true;
    };
  }, { submitLabel: AP.refund });
}

// ================================================================ chats
// «المحادثات» (ux.md §9.2): owner and staff read and answer; only the owner closes/reopens. Crew never
// gets here (routeOwner is owner/staff only; the RPCs refuse everyone else). Polls every 10 s.

async function viewChats(main, id, live) {
  const CH = t.added.chats;
  const wide = window.matchMedia('(min-width: 1024px)').matches;
  const [list, conv] = await Promise.all([
    api('owner_conversations', { p_company: S.company, p_filter: S.chat.filter }),
    id ? api('owner_conversation', { p_conversation: id }) : null,
  ]);
  if (!live()) return;
  setCompanyTitle();

  const listPane = h(wide ? 'aside' : 'div', { class: `stack stack--sm${wide ? ' chat-layout__list' : ''}`, 'data-chat': 'list' });
  const paintList = (l) => {
    paintChatCount(l.unread_total);
    const rows = l.conversations.map((c) => {
      const last = c.last_message;
      const preview = last ? fill(last.side === 'company' ? CH.lastFromCompany : CH.lastFromGuardian, { text: last.body.split('\n')[0] }) : '';
      const row = listRow({
        href: `#/company/chats/${c.id}`, iconName: c.closed ? 'i-lock' : 'i-chat', iconTone: c.closed ? 'neutral' : 'soft', tall: true,
        title: c.guardian_name, rowClass: c.unread ? 'list-row--unread' : '',
        subtitle: [c.children.length ? fill(CH.children, { names: joinNames(c.children) }) : null, preview].filter(Boolean).join(' · '),
        value: c.unread ? h('span', { class: 'badge badge--primary', 'aria-label': fill(CH.unreadCount, { n: c.unread }) }, String(Math.min(c.unread, 99)))
          : h('time', { datetime: c.last_message_at, class: 'text-footnote' }, formatShortDate(c.last_message_at)),
      });
      if (c.id === id) row.setAttribute('aria-current', 'true');
      return row;
    });
    put(listPane,
      segmented('chat-filter', CH.filterLabel, [
        { value: 'all', label: CH.all }, { value: 'unread', label: CH.unread }, { value: 'closed', label: CH.closed },
      ], S.chat.filter, (v) => { S.chat.filter = v; refresh(); }),
      rows.length ? listGroup({ rows }) : emptyState({ iconName: 'i-chat', title: S.chat.filter === 'all' ? O.chats.empty : CH.emptyFiltered }));
  };
  paintList(list);

  let threadPane = null;
  if (conv) {
    let messages = conv.messages;
    let closed = conv.closed;
    const listEl = h('div', {}, bubbleList(messages));
    const body = h('div', { class: 'chat-pane__body' });
    const toEnd = () => { body.scrollTop = body.scrollHeight; };
    const banner = h('div', { class: 'banner banner--warning', role: 'status', hidden: !closed }, icon('i-lock'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, CH.closedBanner)));
    const box = composer({
      placeholder: CH.replyPlaceholder,
      onSend: async (text) => {
        const m = await api('send_company_message', { p_conversation: conv.id, p_body: text });
        messages = [...messages, m];
        put(listEl, bubbleList(messages));
        toEnd();
        listEl.lastElementChild?.lastElementChild?.scrollIntoView({ block: 'nearest' });
      },
    });
    const toggle = isOwner()
      ? button(closed ? CH.reopen : CH.close, { kind: closed ? 'secondary' : 'danger-plain', iconName: closed ? 'i-chat' : 'i-lock', onclick: async (e) => {
        const btn = e.currentTarget;
        if (!closed && !(await confirmDialog({ title: CH.closeConfirmTitle, text: CH.closeConfirmBody, confirm: CH.close, danger: true }))) return;
        await act(btn, async () => {
          await api('set_conversation_closed', { p_conversation: conv.id, p_closed: !closed });
          toast(closed ? CH.reopened : CH.closedDone);
          refresh();
        });
      } })
      : null;
    const call = conv.guardian_phone
      ? button(CH.callGuardian, { kind: 'plain', iconName: 'i-phone', href: `tel:${conv.guardian_phone}` }) : null;
    body.append(...[banner, listEl,
      !isOwner() ? h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-lock'), h('span', {}, CH.ownerOnlyClose)) : null].filter(Boolean));
    threadPane = h('section', { class: 'card chat-pane', 'aria-labelledby': 'chat-title', 'data-chat': 'thread' },
      h('header', { class: 'chat-pane__head' },
        h('div', {},
          h('h3', { class: 'card__title', id: 'chat-title' }, conv.guardian_name),
          conv.children.length ? h('p', { class: 'card__subtitle' }, fill(CH.children, { names: joinNames(conv.children.map((c) => c.name)) })) : null),
        call || toggle ? h('div', { class: 'cluster' }, call, toggle) : null),
      body, box.el);
    const reread = async () => {
      await api('mark_conversation_read', { p_conversation: conv.id });
      const l = await api('owner_conversations', { p_company: S.company, p_filter: S.chat.filter });
      if (live()) paintList(l);
    };
    if (messages.some((m) => !m.mine && !m.read)) reread().catch(() => {});

    startPolling(main, live, async () => {
      const [l, c] = await Promise.all([
        api('owner_conversations', { p_company: S.company, p_filter: S.chat.filter }),
        api('owner_conversation', { p_conversation: conv.id }),
      ]);
      if (!live()) return;
      paintList(l);
      closed = c.closed;
      banner.hidden = !closed;
      if (c.messages.length !== messages.length || c.messages.some((m, i) => m.id !== messages[i]?.id)) {
        const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 80;
        messages = c.messages;
        put(listEl, bubbleList(messages));
        if (atEnd) toEnd();
        if (messages.some((m) => !m.mine && !m.read)) await reread();
      }
    }, CHAT_POLL_MS);
  } else {
    startPolling(main, live, async () => {
      const l = await api('owner_conversations', { p_company: S.company, p_filter: S.chat.filter });
      if (live()) paintList(l);
    }, CHAT_POLL_MS);
  }

  const head = pageHead(O.chats.title, list.unread_total ? fill(CH.unreadCount, { n: list.unread_total }) : null);
  if (wide) {
    // list on the start side (right in RTL), thread fills the rest; full height (design.md stage 5)
    put(main, head, h('div', { class: 'chat-layout' },
      listPane,
      threadPane || h('section', { class: 'card chat-pane' }, emptyState({ iconName: 'i-chat', title: CH.select }))));
  } else if (threadPane) {
    put(main, h('a', { class: 'btn btn--plain btn--sm', href: '#/company/chats' }, icon('i-chevron-forward'), h('span', {}, CH.back)), threadPane);
  } else {
    put(main, head, listPane);
  }
  if (threadPane) requestAnimationFrame(() => { toEndPane(); });
  function toEndPane() { const b = threadPane.querySelector('.chat-pane__body'); if (b) b.scrollTop = b.scrollHeight; }
}

// ================================================================ calendar

async function viewCalendar(main, _id, live) {
  const setup = await loadSetup(true);
  if (!live()) return;
  setCompanyTitle();
  const today = riyadhToday();
  const upcoming = setup.holidays.filter((x) => x.ends_on >= today);
  const past = setup.holidays.filter((x) => x.ends_on < today);
  const row = (x) => {
    const del = button(t.common.remove, { kind: 'danger-plain' });
    del.addEventListener('click', async () => {
      if (!await confirmDialog({ title: fill(A.deleteConfirm, { name: x.title }), text: A.holidayDeleteText, confirm: t.common.remove, danger: true })) return;
      await act(del, async () => { await api('delete_holiday', { p_holiday: x.id }); invalidate(); refresh(); });
    });
    const range = x.starts_on === x.ends_on ? formatDate(x.starts_on) : `${formatShortDate(x.starts_on)} – ${formatShortDate(x.ends_on)}`;
    return listRow({ iconName: 'i-calendar', title: x.title, subtitle: range, trailing: x.ends_on >= today ? del : null });
  };
  put(main, 
    pageHead(O.calendar.title, A.calendarMeta, [button(O.calendar.addOffDay, { kind: 'primary', iconName: 'i-plus', onclick: holidaySheet })]),
    upcoming.length ? listGroup({ header: A.upcoming, rows: upcoming.map(row), footer: A.calendarFooter })
      : emptyState({ iconName: 'i-calendar', title: O.calendar.empty }),
    past.length ? listGroup({ header: A.past, rows: past.map(row) }) : null);
}

function holidaySheet() {
  const today = riyadhToday();
  formSheet(O.calendar.addOffDay, (form) => {
    const from = field(A.fromDate, input(today, { type: 'date', min: today, dir: 'ltr' }));
    const to = field(A.toDate, input(today, { type: 'date', min: today, dir: 'ltr' }));
    from.control.addEventListener('change', () => { if (to.control.value < from.control.value) to.control.value = from.control.value; to.control.min = from.control.value; });
    const reason = field(O.calendar.offDayReason, input('', { maxlength: 80, placeholder: A.holidayPlaceholder }));
    form.append(h('div', { class: 'form-grid' }, from.el, to.el), reason.el, h('p', { class: 'text-footnote text-secondary' }, A.holidayNote));
    return async () => {
      const title = clean(reason.control.value);
      if (!title) { reason.setError(t.errors.required); return false; }
      if (!from.control.value || !to.control.value || to.control.value < from.control.value) { to.setError(t.added.errors.invalidDate); return false; }
      const r = await api('save_holiday', { p_company: S.company, p_holiday: null, p_starts_on: from.control.value, p_ends_on: to.control.value, p_title: title });
      invalidate();
      toast(r.canceled_trips ? fill(A.holidaySavedTrips, { n: r.canceled_trips }) : A.holidaySaved);
      refresh();
      return true;
    };
  });
}

// =========================================================== announcements

async function viewAnnouncements(main, _id, live) {
  const [list, setup] = await Promise.all([api('owner_announcements', { p_company: S.company }), loadSetup(true)]);
  if (!live()) return;
  setCompanyTitle();
  let audience = 'all';
  const targetSchool = field(O.announcements.audienceSchool, select(setup.schools.map((s) => ({ value: s.id, label: s.name })), setup.schools[0]?.id));
  const targetRoute = field(O.announcements.audienceRoute, select(setup.routes.filter((r) => r.is_active).map((r) => ({ value: r.id, label: r.name })), null));
  const showTarget = () => { targetSchool.el.hidden = audience !== 'school'; targetRoute.el.hidden = audience !== 'route'; };
  const aud = segmented('ann-aud', O.announcements.audience, [
    { value: 'all', label: A.audienceAllShort }, { value: 'school', label: A.audienceSchoolShort, disabled: !setup.schools.length },
    { value: 'route', label: A.audienceRouteShort, disabled: !setup.routes.length },
  ], audience, (v) => { audience = v; showTarget(); });
  const title = field(A.annTitle, input('', { maxlength: 80 }), { optional: true });
  const text = field(O.announcements.textLabel, textarea('', { maxlength: 1000, rows: 4 }), { hint: A.annHint });
  const send = h('button', { class: 'btn btn--primary', type: 'submit' }, icon('i-megaphone'), h('span', {}, O.announcements.send));
  const form = h('form', { class: 'stack stack--md', novalidate: true },
    h('div', { class: 'field' }, h('span', { class: 'field__label' }, O.announcements.audience), aud),
    targetSchool.el, targetRoute.el, title.el, text.el, h('div', { class: 'form-actions' }, send));
  showTarget();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = clean(text.control.value);
    if (body.length < 2) { text.setError(t.errors.required); text.control.focus(); return; }
    const target = audience === 'school' ? targetSchool.control.value : audience === 'route' ? targetRoute.control.value : null;
    const who = audience === 'all' ? O.announcements.audienceAll : audience === 'school'
      ? targetSchool.control.selectedOptions[0]?.textContent : targetRoute.control.selectedOptions[0]?.textContent;
    if (!await confirmDialog({ title: A.annConfirm, text: fill(A.annConfirmText, { who }), confirm: O.announcements.send })) return;
    act(send, async () => {
      const r = await api('post_announcement', { p_company: S.company, p_audience: audience, p_target: target, p_body: body, p_title: clean(title.control.value) || null });
      toast(fill(A.annSent, { n: r.recipients }));
      refresh();
    }, { busyText: t.common.sending });
  });

  const past = list.map((a) => h('li', {}, h('div', { class: 'list-row list-row--tall' },
    h('span', { class: 'list-row__icon list-row__icon--soft' }, icon('i-megaphone')),
    h('span', { class: 'list-row__body' },
      h('span', { class: 'list-row__title' }, a.title),
      h('span', { class: 'list-row__subtitle' }, a.body),
      h('span', { class: 'list-row__subtitle' }, [
        a.audience === 'all' ? O.announcements.audienceAll : a.target_name,
        formatShortDate(a.created_at),
        fill(A.annRecipients, { n: a.recipients }),
      ].filter(Boolean).join(' · '))))));

  put(main, 
    pageHead(O.announcements.title, A.annMeta),
    h('div', { class: 'split' },
      h('div', { class: 'card card--lg' }, h('section', { class: 'form-section' },
        h('h3', { class: 'form-section__title' }, O.announcements.new), h('p', { class: 'form-section__text' }, A.annText), form)),
      section(A.annSentList, past.length ? h('ul', { class: 'list' }, ...past) : h('div', { class: 'card' }, h('p', { class: 'text-secondary' }, O.announcements.empty)))));
}

// ================================================================= reports

const REPORTS = {
  attendance: { label: () => O.reports.attendance, cols: ['day', 'trips', 'expected', 'boarded', 'no_show', 'absent'] },
  on_time: { label: () => O.reports.trips, cols: ['day', 'route', 'direction', 'status', 'scheduled_at', 'started_at', 'ended_at', 'late_minutes'] },
  absences: { label: () => A.reports.absences, cols: ['day', 'student', 'direction', 'reason', 'reported_at'] },
  handovers: { label: () => A.reports.handovers, cols: ['day', 'student', 'route', 'dropped_at', 'receiver', 'relation', 'method', 'resolution', 'by'] },
  medical_log: { label: () => O.reports.medicalLog, cols: ['viewed_at', 'student', 'viewer', 'role', 'allowed'], owner: true },
  audit: { label: () => O.reports.audit, cols: ['at', 'action', 'entity', 'actor'], owner: true },
};
const TIME_COLS = new Set(['scheduled_at', 'started_at', 'ended_at', 'dropped_at', 'reported_at']);
const DATETIME_COLS = new Set(['viewed_at', 'at']);

function reportValue(kind, col, v) {
  if (v == null || v === '') return '';
  if (col === 'day') return formatDate(v);
  if (TIME_COLS.has(col)) return formatTime(v);
  if (DATETIME_COLS.has(col)) return `${formatShortDate(v)} ${formatTime(v)}`;
  if (col === 'direction') return dirShort(v);
  if (col === 'status') return A.tripStatus[v] || v;
  if (col === 'allowed') return v ? A.reports.yes : A.reports.refused;
  if (col === 'role') return { owner: t.common.roles.owner, driver: t.common.roles.driver, attendant: t.common.roles.attendant }[v] || v;
  if (col === 'method') return A.reports.methods[v] || v;
  if (col === 'resolution') return A.reports.resolutions[v] || v;
  if (col === 'relation') return t.common.relations[v] || v;
  return String(v);
}

async function viewReports(main, _id, live) {
  if (!isOwner() && REPORTS[S.reportKind].owner) S.reportKind = 'attendance';
  const today = riyadhToday();
  const from = field(A.fromDate, input(S.reportFrom || addDays(today, -6), { type: 'date', max: today, dir: 'ltr', class: 'input input--sm' }));
  const to = field(A.toDate, input(S.reportTo || today, { type: 'date', dir: 'ltr', class: 'input input--sm' }));
  const kinds = Object.entries(REPORTS).filter(([, r]) => !r.owner || isOwner());
  const kindSel = select(kinds.map(([k, r]) => ({ value: k, label: r.label() })), S.reportKind, { class: 'select select--sm', 'aria-label': A.reports.kind });
  const out = h('div', { class: 'stack stack--md' });
  const show = button(A.reports.show, { kind: 'primary' });
  const csv = button(A.reports.csv, { iconName: 'i-chart' });
  csv.disabled = true;
  let last = null;

  const run = async () => {
    S.reportKind = kindSel.value;
    S.reportFrom = from.control.value;
    S.reportTo = to.control.value;
    if (!from.control.value || !to.control.value || to.control.value < from.control.value) { to.setError(t.added.errors.invalidDate); return; }
    to.setError(null);
    await act(show, async () => {
      const r = await api('owner_report', { p_company: S.company, p_kind: kindSel.value, p_from: from.control.value, p_to: to.control.value });
      if (!live()) return;
      last = r;
      csv.disabled = !r.rows.length;
      const def = REPORTS[r.kind];
      put(out, 
        h('p', { class: 'text-subhead text-secondary' }, `${def.label()} · ${formatShortDate(r.from)} – ${formatShortDate(r.to)} · ${plural(r.rows.length, A.reports.rowsCount)}`),
        r.kind === 'medical_log' ? h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-lock'), h('span', {}, A.reports.medicalNote)) : null,
        r.rows.length ? table(def.label(), def.cols.map((c, i) => ({ label: A.reports.cols[c] || c, primary: i === 0 })),
          r.rows.slice(0, 500).map((row) => def.cols.map((c) => reportValue(r.kind, c, row[c]) || '—')))
          : emptyState({ iconName: 'i-chart', title: A.reports.empty }),
        r.rows.length > 500 ? h('p', { class: 'text-footnote text-secondary' }, A.reports.truncated) : null);
    }, { busyText: t.common.loading });
  };
  show.addEventListener('click', run);
  csv.addEventListener('click', () => {
    if (!last) return;
    const def = REPORTS[last.kind];
    downloadCsv(`busna-${last.kind}-${last.from}-${last.to}.csv`, def.cols.map((c) => A.reports.cols[c] || c),
      last.rows.map((row) => def.cols.map((c) => (['day', 'late_minutes', 'trips', 'expected', 'boarded', 'no_show', 'absent'].includes(c) ? row[c] : reportValue(last.kind, c, row[c])))));
  });

  setCompanyTitle();
  put(main, 
    pageHead(O.reports.title, A.reports.meta),
    h('div', { class: 'card stack stack--md' },
      h('div', { class: 'form-grid' }, field(A.reports.kind, kindSel).el, h('div', { class: 'form-grid' }, from.el, to.el)),
      h('div', { class: 'cluster' }, show, csv)),
    out);
  await run();
}

/** CSV with a UTF-8 BOM (Excel opens Arabic correctly). Cells that a spreadsheet could run as a
 *  formula are prefixed with ' (CSV injection). */
function downloadCsv(filename, header, rows) {
  const esc = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const text = `\ufeff${[header, ...rows].map((r) => r.map(esc).join(',')).join('\r\n')}\r\n`;
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(A.reports.downloaded);
}

// ================================================================ settings

async function viewSettings(main, _id, live) {
  const setup = await loadSetup(true);
  if (!live()) return;
  setCompanyTitle();
  const c = setup.company;
  const name = field(O.settings.companyName, input(c.name, { maxlength: 120 }));
  const phone = field(O.settings.companyPhone, input(c.phone ? formatPhoneLocal(c.phone) : '', { type: 'tel', inputmode: 'tel', dir: 'ltr', class: 'input input--ltr', maxlength: 20 }),
    { hint: A.settings.phoneHint });
  const near = field(A.settings.near, select([1, 2, 3, 4, 5, 7, 10, 15].map((n) => ({ value: n, label: plural(n, A.settings.minutesBefore) })), c.near_alert_minutes),
    { hint: A.settings.nearHint });
  const cutoff = field(O.settings.absenceCutoff, select([0, 15, 30, 45, 60, 90, 120, 180, 240].map((n) => ({ value: n, label: n ? plural(n, A.settings.minutesBefore) : A.settings.untilStart })), c.absence_cutoff_minutes),
    { hint: O.settings.absenceCutoffHint });
  const save = h('button', { class: 'btn btn--primary', type: 'submit' }, t.common.save);
  const form = h('form', { class: 'form-grid', novalidate: true }, name.el, phone.el, near.el, cutoff.el,
    h('div', { class: 'form-actions form-grid__full' }, save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const n = clean(name.control.value);
    if (n.length < 2) { name.setError(t.errors.required); return; }
    const p = clean(phone.control.value);
    const e164 = p ? normalizeSaudiPhone(p) : null;
    if (p && !e164) { phone.setError(t.errors.phoneInvalid); return; }
    act(save, async () => {
      const r = await api('save_company_settings', { p_company: S.company, p_name: n, p_phone: e164, p_near_alert_minutes: Number(near.control.value),
        p_absence_cutoff_minutes: Number(cutoff.control.value) });
      S.companyName = r.name;
      invalidate();
      toast(t.common.saved);
      refresh();
    });
  });
  let sub = null;
  try { sub = await loadSub(true); } catch { /* the card is left out; settings still work */ }
  const [pays, cap] = await Promise.all([api('owner_payments', { p_company: S.company }).catch(() => null),
    api('company_student_cap', { p_company: S.company }).catch(() => null)]);
  if (!live()) return;
  put(main, 
    pageHead(O.settings.title),
    h('div', { class: 'stack stack--lg' },
      sub ? subscriptionCard(sub) : null,
      cap ? studentCapCard(cap) : null,
      pays ? packagesCard(pays.plans) : null,
      h('div', { class: 'card card--lg' }, h('section', { class: 'form-section' },
        h('h3', { class: 'form-section__title' }, A.settings.section), h('p', { class: 'form-section__text' }, A.settings.text), form))));
  paintSubBanner(live);
  const pid = new URLSearchParams(location.hash.split('?')[1] || '').get('pid');
  if (pid && /^[A-Za-z0-9-]{8,64}$/.test(pid)) checkPlatformPayment(pid, live);
}

const PSTATE = t.added.platform.states;
/** The state pill used on the company side and in the platform panel. */
export function subStatePill(state) {
  const map = {
    trial: ['status--scheduled', 'i-clock'], active: ['status--done', 'i-check'], past_due: ['status--waiting', 'i-alert'],
    expired: ['status--missed', 'i-alert'], suspended: ['status--missed', 'i-x'], canceled: ['status--cancelled', 'i-x'], none: ['status--absent', 'i-minus'],
  };
  const [cls, ic] = map[state] || map.none;
  return h('span', { class: `status ${cls}` }, icon(ic), PSTATE[state] || state);
}

/** «اشتراك باصنا»: plan, state, paid until / trial end, usage, invoices with «ادفع». Owner only. */
function subscriptionCard(sub) {
  const P = t.added.platform;
  const until = sub.state === 'trial' && sub.trial_ends_on ? [P.trialEndsOn, formatDate(sub.trial_ends_on)]
    : sub.paid_until ? [P.paidUntilLabel, formatDate(sub.paid_until)] : null;
  const usage = (n, max, forms) => (max ? fill(forms, { n, max }) : `${n} · ${P.unlimited}`);
  const invoices = (sub.invoices || []).map((inv) => {
    const open = ['due', 'overdue'].includes(inv.status);
    let action = null;
    if (open && inv.my_pending_payment) {
      action = button(t.added.pay.checkNow, { onclick: () => checkPlatformPayment(inv.my_pending_payment, () => true) });
    } else if (open) {
      action = button(fill(SUB.pay, { amount: money(inv.amount_halalas) }), { kind: 'primary' });
      action.addEventListener('click', () => payPlatformInvoice(inv, action));
    }
    return listRow({
      iconName: 'i-card',
      title: fill(P.invoiceNo, { n: inv.invoice_no }),
      subtitle: `${fill(P.invoicePeriod, { from: formatShortDate(inv.period_start), to: formatShortDate(inv.period_end) })} · ${money(inv.amount_halalas)}`,
      trailing: action || platformInvoicePill(inv.status),
    });
  });
  return h('section', { class: 'card card--lg stack', 'data-sub-card': sub.state },
    h('div', { class: 'row row--between' }, h('h3', { class: 'card__title' }, SUB.title), subStatePill(sub.state)),
    subBanner(sub, { withAction: false }),
    h('dl', { class: 'kv' },
      h('dt', {}, SUB.plan), h('dd', {}, sub.plan_name || '—'),
      until ? h('dt', {}, until[0]) : null, until ? h('dd', {}, until[1]) : null,
      h('dt', {}, SUB.usage), h('dd', {}, h('span', { class: 'stack stack--xs' },
        h('span', {}, usage(sub.usage.students, sub.max_students, SUB.students)),
        h('span', {}, usage(sub.usage.buses, sub.max_buses, SUB.buses))))),
    invoices.length ? listGroup({ header: SUB.invoices, rows: invoices, footer: SUB.vatIncluded })
      : h('p', { class: 'text-subhead text-secondary' }, SUB.noInvoices),
    contactLinks(S.contact) ? h('div', { class: 'stack stack--sm' },
      h('h4', { class: 'section-title' }, t.added.platformContact.title), contactLinks(S.contact)) : null);
}

export function platformInvoicePill(status) {
  const P = t.added.platform;
  const map = {
    paid: ['status--done', 'i-check', t.platform.invoices.paid], due: ['status--waiting', 'i-clock', t.platform.invoices.due],
    overdue: ['status--missed', 'i-alert', P.overdue], canceled: ['status--cancelled', 'i-x', P.canceled],
  };
  const [cls, ic, label] = map[status] || map.due;
  return h('span', { class: `status ${cls}` }, icon(ic), label);
}

/** Opens Tap for a platform invoice (pay-create, kind platform). The server sets the amount. */
function payPlatformInvoice(inv, btn) {
  return openTapPayment({ kind: 'platform', invoice_id: inv.id }, btn, async () => {
    const sub = await loadSub(true);
    toast(fill(SUB.paid, { date: formatDate(sub.paid_until) }));
    refresh();
  });
}

/** Back from Tap (#/company/settings?pid=…): ask the server to check with Tap, then poll our row for ~30 s. */
async function checkPlatformPayment(pid, live) {
  const started = Date.now();
  let first = true;
  toast(SUB.checking);
  while (live() && Date.now() - started < 30_000) {
    let st;
    try {
      st = first ? await ctx.backend.functions('pay-status', { kind: 'platform', payment_id: pid }) : await api('my_platform_payment', { p_payment: pid });
    } catch (ex) {
      if (ex?.code === 'not_found') { history.replaceState(null, '', '#/company/settings'); return; }
    }
    first = false;
    if (st && (st.status === 'captured' || st.invoice_status === 'paid')) {
      toast(fill(SUB.paid, { date: formatDate(st.paid_until) }));
      break;
    }
    if (st && ['failed', 'canceled'].includes(st.status)) { toast(SUB.notPaid, { danger: true }); break; }
    if (st && st.status === 'refund_due') { toast(t.added.payRefund.returnBody); break; }
    await new Promise((r) => setTimeout(r, 3000));
    if (Date.now() - started >= 30_000) toast(SUB.pendingLater);
  }
  if (!live()) return;
  history.replaceState(null, '', '#/company/settings');
  S.sub = null;
  refresh();
}

/** Dashboard builders shared with the platform panel (platform.js). */
export const dash = { pageHead, button, section, table, field, input, select, textarea, put, act, formSheet, activeStatus, clean, money, parseRiyals, riyals, userCell };

const VIEWS = {
  overview: viewOverview,
  trips: viewTrips,
  students: viewStudents,
  routes: viewRoutes,
  buses: viewBuses,
  staff: viewStaff,
  schools: viewSchools,
  payments: viewPayments,
  calendar: viewCalendar,
  announcements: viewAnnouncements,
  chats: viewChats,
  reports: viewReports,
  settings: viewSettings,
};
