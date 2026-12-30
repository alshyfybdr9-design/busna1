// Parent screens (docs/ux.md §4.3–4.18): first run, home with child cards, child details,
// live tracking, absence, history, authorized receivers, notifications, settings, linking.
// Payments (stage 4) live in pay.js. Messages are left out until their backend exists.
// Every RPC used here has the same shape in demo.js and in the database.
import { t, fill, minutesAway, timeAgo, newNotifications, newMessages } from './copy.js';
import {
  h, clear, formatTime, formatDate, formatShortDate, riyadhToday, normalizeDigits, digitsOnly,
  normalizeSaudiPhone, formatPhoneLocal, formatAmount, LOCALE, TIME_ZONE,
} from './util.js';
import {
  icon, fillNodes, ltr, toast, errorText, setBusy, setFieldError, compactTopbar, largeTopbar, render,
  spinnerPage, errorCard, emptyState, listGroup, listRow, segmented, chips, confirmDialog, sheetDialog,
  successSheet, skeletonCard, avatarTone, firstName, relationLabel, tripName, backButton,
} from './ui.js';
import { createBusMap } from './map.js';
import { ApiError } from './supabase.js';
import { initPay, viewPayments, viewInvoice, viewPayReturn, viewDemoTap } from './pay.js';
import { initChat, viewMessages, viewThread } from './chat.js';
import { pushState, enablePush, disablePush } from './push.js';

const P = t.parent;
const A = t.added;
const POLICY_VERSION = 'v1';
const APP_VERSION = '0.2.0';
const MIN = 60_000;
const THEME_KEY = 'ui.theme'; // device setting, not personal data (kept after sign-out)

let ctx = null;            // { backend, getSession, reloadSession, signOut, homesOf }
const cache = { children: null, loadedAt: 0, unread: 0, msgUnread: 0 };
let cleanups = [];
let afterHome = null;      // one-shot sheet to show over Home (after linking a child)

export function initParent(c) {
  ctx = c;
  initPay({
    rpc: (name, args) => rpc(name, args),
    functions: (name, body) => ctx.backend.functions(name, body),
    tabbar, paintBadge, onLeave,
    renderFail: (ex, retry, back) => renderFail(ex, retry, back),
    demo: () => ctx.backend.mode === 'demo',
  });
  initChat({
    rpc: (name, args) => rpc(name, args),
    tabbar, paintBadge, onLeave, every,
    renderFail: (ex, retry, back) => renderFail(ex, retry, back),
    setMsgUnread: (n) => { cache.msgUnread = n; paintBadge(); },
  });
}

/** Called by the router before every screen: stops timers, maps and listeners of the last one. */
export function leaveScreen() {
  cleanups.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
  cleanups = [];
}
function onLeave(fn) { cleanups.push(fn); }

function every(ms, fn) {
  const id = setInterval(() => { if (!document.hidden) fn(); }, ms);
  const vis = () => { if (!document.hidden) fn(); };
  document.addEventListener('visibilitychange', vis);
  onLeave(() => { clearInterval(id); document.removeEventListener('visibilitychange', vis); });
}

const rpc = (name, args) => ctx.backend.rpc(name, args);

async function loadChildren() {
  cache.children = await rpc('my_children');
  cache.loadedAt = Date.now();
  return cache.children;
}
async function children() {
  return cache.children && Date.now() - cache.loadedAt < 15_000 ? cache.children : loadChildren();
}
function childById(list, id) {
  return list.find((c) => c.id === id) || null;
}

async function refreshUnread() {
  try {
    const [n, conv] = await Promise.all([rpc('my_notifications', { p_limit: 50 }), rpc('my_conversations').catch(() => null)]);
    // message notifications are counted on the «الرسائل» tab, not twice
    cache.unread = n.items.filter((x) => !x.read_at && x.kind !== 'message').length;
    if (conv) cache.msgUnread = conv.reduce((k, c) => k + (c.unread || 0), 0);
    paintBadge();
  } catch { /* badge is optional */ }
}

// ------------------------------------------------------------------- theme

export function applyTheme(pref = localStorage.getItem(THEME_KEY) || 'auto') {
  if (pref === 'light' || pref === 'dark') document.documentElement.dataset.theme = pref;
  else delete document.documentElement.dataset.theme;
}

// ------------------------------------------------------------------- tab bar

function tabbar(active) {
  const items = [
    ['home', '#/parent', 'i-home', P.tabs.home],
    ['notifications', '#/parent/notifications', 'i-bell', P.tabs.notifications],
    ['payments', '#/parent/payments', 'i-card', P.tabs.payments],
    ['messages', '#/parent/messages', 'i-chat', P.tabs.messages],
    ['settings', '#/parent/settings', 'i-user', P.tabs.settings],
  ];
  return h('nav', { class: 'tabbar', 'aria-label': t.a11y.tabBar },
    ...items.map(([key, href, ic, label]) => h('a', {
      class: 'tabbar__item', href, 'aria-current': key === active ? 'page' : null, dataset: { tab: key },
    }, icon(ic), h('span', {}, label))));
}

function paintBadge() {
  for (const [tab, n, label] of [['notifications', cache.unread, newNotifications], ['messages', cache.msgUnread, newMessages]]) {
    const item = document.querySelector(`.tabbar__item[data-tab="${tab}"]`);
    if (!item) continue;
    item.querySelector('.tabbar__badge')?.remove();
    item.querySelector('.visually-hidden')?.remove();
    if (n > 0) {
      item.append(h('span', { class: 'tabbar__badge', 'aria-hidden': 'true' }, String(Math.min(n, 99))),
        h('span', { class: 'visually-hidden' }, label(n)));
    }
  }
}

// ------------------------------------------------------------ child status

const RUNNING = ['in_progress', 'blocked'];
const minsSince = (iso) => (Date.now() - Date.parse(iso)) / MIN;

/** The trip that matters right now (ux.md §4.9 notes). */
function currentTrip(c, now = Date.now()) {
  const am = c.today.find((d) => d.direction === 'to_school');
  const pm = c.today.find((d) => d.direction === 'to_home');
  if (pm && pm.trip_status !== 'canceled' && (pm.trip_status !== 'planned' || (pm.scheduled_at && now >= Date.parse(pm.scheduled_at) - 30 * MIN))) return pm;
  if (am && am.trip_status === 'canceled' && pm && pm.trip_status !== 'canceled') return pm;
  if (am && am.trip_status === 'completed' && ['absent', 'expected'].includes(am.child_status) && pm) return pm;
  return am || pm || null;
}

/**
 * Status headline for a child card — first matching row of the table in docs/ux.md §4.9.
 * Returns { headline, caption, tone: attention|info|done|neutral, iconName, source, track, live }.
 */
export function childStatus(c, live = null) {
  const H = P.home;
  const today = c.today || [];
  const am = today.find((d) => d.direction === 'to_school');
  const pm = today.find((d) => d.direction === 'to_home');
  const eta = live?.active && live.eta_minutes != null ? fill(P.track.eta, { eta: minutesAway(live.eta_minutes) }) : null;

  // 1. way home, nobody to receive, child with the crew
  if (pm && pm.no_receiver && pm.child_status === 'boarded') {
    return { headline: H.statusWithCrew, caption: H.statusWithCrewBody, tone: 'attention', iconName: 'i-alert', track: c.trackable };
  }
  // 2. not boarded
  const missed = today.find((d) => d.child_status === 'no_show');
  if (missed && (missed === pm || !pm || pm.trip_status === 'planned')) {
    return { headline: H.statusDidNotBoard, caption: fill(H.statusDidNotBoardBody, { time: formatTime(missed.status_at) }), tone: 'attention', iconName: 'i-alert', source: true };
  }
  // 3. on board
  const onboard = today.find((d) => d.child_status === 'boarded' && RUNNING.includes(d.trip_status));
  if (onboard) {
    return { headline: H.statusOnBoard, caption: fill(H.statusOnBoardSince, { time: formatTime(onboard.boarded_at) }), tone: 'info', iconName: 'i-bus', source: true, track: c.trackable, eta };
  }
  const cur = currentTrip(c);
  if (!cur) {
    if (c.holiday_today) return { headline: H.statusHoliday, tone: 'neutral', iconName: 'i-calendar' };
    if (c.assigned === false) return { headline: H.statusNotAssigned, tone: 'neutral', iconName: 'i-clock' };
    return { headline: H.statusNoTrips, tone: 'neutral', iconName: 'i-calendar' };
  }
  // 4/5. running, not boarded yet
  if (RUNNING.includes(cur.trip_status) && cur.child_status === 'expected') {
    return { headline: cur.near ? H.statusNear : H.statusOnTheWay, caption: eta, tone: 'info', iconName: 'i-bus', track: c.trackable };
  }
  // 6. absence for the current/next trip
  if (cur.child_status === 'absent') {
    const both = am && pm && am.child_status === 'absent' && pm.child_status === 'absent' && cur === am;
    return { headline: fill(H.statusAbsent, { trip: both ? t.common.tripBoth : tripName(cur.direction) }), tone: 'neutral', iconName: 'i-minus' };
  }
  // 6b. the company called the trip off (stage 3b)
  if (cur.trip_status === 'canceled') {
    const TC = t.added.tripCanceled;
    return { headline: TC.status, caption: `${tripName(cur.direction)} · ${TC.caption}`, tone: 'neutral', iconName: 'i-calendar' };
  }
  // 7a. the company took the child it could not hand over (F-3)
  if (cur.direction === 'to_home' && cur.child_status === 'dropped' && cur.resolution) {
    const R = t.added.resolved;
    const head = { returned_to_school: R.statusSchool, returned_to_office: R.statusOffice, handed_to_guardian_at_office: R.statusGuardian }[cur.resolution] || R.statusOffice;
    return { headline: head, caption: fill(R.statusCaption, { time: formatTime(cur.dropped_at) }), tone: 'attention', iconName: 'i-info' };
  }
  // 7. handed over at home
  if (cur.direction === 'to_home' && cur.child_status === 'dropped') {
    return {
      headline: fill(H.statusHandedOver, { receiver: cur.handed_to_name || '' }),
      caption: fill(H.statusHandedOverAt, { relation: relationLabel(cur.handed_to_relation), time: formatTime(cur.handed_at || cur.dropped_at) }),
      tone: 'done', iconName: 'i-check-circle', source: true,
    };
  }
  // 8. dropped at school
  if (cur.direction === 'to_school' && cur.child_status === 'dropped') {
    return { headline: H.statusAtSchool, caption: fill(H.statusAtSchoolAt, { time: formatTime(cur.dropped_at) }), tone: 'done', iconName: 'i-check-circle', source: true };
  }
  // 9. before a trip today
  if (cur.trip_status === 'planned') {
    const key = cur.direction === 'to_home' ? H.statusBeforeReturn : H.statusBeforeMorning;
    return { headline: cur.scheduled_at ? fill(key, { time: formatTime(cur.scheduled_at) }) : tripName(cur.direction), tone: 'neutral', iconName: 'i-clock' };
  }
  return { headline: H.statusNoTrips, tone: 'neutral', iconName: 'i-calendar' };
}

const TONE_CLASS = { attention: 'text-danger', info: 'text-primary', done: '', neutral: 'text-secondary' };

function avatar(c, size = 'avatar--lg') {
  return h('span', { class: `avatar avatar--${avatarTone(c.id)} ${size}`, 'aria-hidden': 'true' }, firstName(c.full_name).slice(0, 1));
}

function childCard(c, live) {
  const st = childStatus(c, live);
  const name = c.full_name;
  const actions = [];
  if (st.track && c.trackable) {
    actions.push(h('div', { class: 'child-card__actions' },
      h('a', { class: 'btn btn--primary', href: `#/parent/track/${c.id}` }, icon('i-pin'), h('span', {}, P.home.actionTrack))));
  }
  // a child with no route yet has no trips: no absence and no history (ux.md §16 #16)
  if (c.assigned !== false) {
    actions.push(h('div', { class: 'child-card__actions' },
      h('a', { class: 'btn btn--secondary', href: `#/parent/absence/${c.id}` }, P.home.actionAbsence),
      h('a', { class: 'btn btn--secondary', href: `#/parent/history/${c.id}` }, P.home.actionHistory)));
  }

  return h('article', {
    class: `card child-card${st.tone === 'attention' ? ' child-card--alert' : ''}`,
    'aria-label': fill(t.a11y.childCard, { name, status: st.headline }),
  },
  h('a', { class: 'child-card__head card--interactive', href: `#/parent/child/${c.id}`, 'aria-label': fill(P.child.title, { name }) },
    avatar(c),
    h('div', { class: 'child-card__info' },
      h('h2', { class: 'child-card__name' }, name),
      h('p', { class: 'child-card__school' }, c.school_name || '')),
    icon('i-chevron-forward', 'list-row__chevron')),
  h('div', { class: 'stack stack--xs' },
    h('p', { class: `row text-title-2 ${TONE_CLASS[st.tone]}` }, icon(st.iconName, 'icon--md'), h('span', {}, st.headline)),
    st.caption ? h('p', { class: 'text-subhead text-secondary' }, st.caption) : null,
    st.eta && st.caption !== st.eta ? h('p', { class: 'text-subhead text-secondary' }, st.eta) : null,
    st.source ? h('p', { class: 'text-footnote text-tertiary' }, P.home.statusSource) : null),
  ...actions);
}

function sortChildren(list) {
  const rank = (c) => {
    const st = childStatus(c);
    if (st.tone === 'attention') return 0;
    if (c.today.some((d) => RUNNING.includes(d.trip_status) && ['expected', 'boarded'].includes(d.child_status))) return 1;
    return 2;
  };
  return list.slice().sort((a, b) => rank(a) - rank(b) || a.full_name.localeCompare(b.full_name, 'ar'));
}

// ------------------------------------------------------------------- home

/** A request the company has not answered yet (ux.md §4.6): name, company, cancel. */
function pendingRequestCard(r, reload) {
  const H = P.home;
  const cancel = h('button', { class: 'btn btn--plain btn--sm', type: 'button' }, P.request.cancelRequest);
  cancel.addEventListener('click', async () => {
    if (!await confirmDialog({ title: fill(P.request.cancelConfirm, { name: firstName(r.full_name) }), confirm: P.request.cancelRequest, danger: true })) return;
    setBusy(cancel, true);
    try { await rpc('cancel_child_request', { p_student: r.student_id }); reload(); } catch (ex) { setBusy(cancel, false); toast(errorText(ex), { danger: true }); }
  });
  return h('article', { class: 'card stack stack--sm', 'data-pending-request': r.student_id },
    h('p', { class: 'row text-headline' }, icon('i-clock', 'icon--md'), h('span', {}, fill(H.pendingRequest, { name: firstName(r.full_name) }))),
    h('p', { class: 'text-subhead text-secondary' }, fill(H.pendingRequestBody, { company: r.company_name })),
    h('div', {}, cancel));
}

async function viewHome() {
  const s = ctx.session();
  const updated = h('p', { class: 'topbar__subtitle', 'aria-live': 'polite' });
  const cards = h('div', { class: 'stack', 'aria-busy': 'true' }, skeletonCard(), skeletonCard(),
    h('span', { class: 'visually-hidden' }, P.home.loading));
  const errorSlot = h('div');
  render(
    largeTopbar(P.home.title, { above: s.full_name ? fill(P.home.greeting, { name: firstName(s.full_name) }) : null, below: updated }),
    h('main', { class: 'page' }, h('div', { class: 'stack' }, errorSlot, cards)),
    tabbar('home'));
  paintBadge();

  let lastOk = 0;
  const paintUpdated = () => {
    updated.textContent = lastOk ? fill(P.home.updatedAgo, { ago: timeAgo(minsSince(new Date(lastOk).toISOString())) }) : '';
  };

  const load = async () => {
    try {
      const [list, asked] = await Promise.all([loadChildren(), rpc('my_child_requests').catch(() => [])]);
      const lives = {};
      await Promise.all(list.filter((c) => c.trackable).map(async (c) => {
        try { lives[c.id] = await rpc('track_child', { p_student: c.id }); } catch { /* ETA is optional */ }
      }));
      clear(errorSlot);
      cards.removeAttribute('aria-busy');
      clear(cards);
      cards.append(...asked.map((r) => pendingRequestCard(r, load)));
      if (!list.length && asked.length) {
        cards.append(h('a', { class: 'btn btn--plain', href: '#/parent/link' }, icon('i-plus'), h('span', {}, P.home.addChild)));
      } else if (!list.length) {
        cards.append(h('div', { class: 'card card--lg' },
          emptyState({
            iconName: 'i-child', title: P.home.emptyTitle, text: P.home.emptyBody,
            action: h('a', { class: 'btn btn--primary', href: '#/parent/link' }, P.home.emptyCta),
          })));
      } else {
        cards.append(...sortChildren(list).map((c) => childCard(c, lives[c.id])),
          h('a', { class: 'btn btn--plain', href: '#/parent/link' }, icon('i-plus'), h('span', {}, P.home.addChild)));
      }
      lastOk = Date.now();
      paintUpdated();
    } catch (ex) {
      if (ex instanceof ApiError && ex.code === 'session_expired') return ctx.expired();
      clear(errorSlot).append(errorCard(ex, load));
      if (!cache.children) { cards.removeAttribute('aria-busy'); clear(cards); }
    }
  };
  await load();
  refreshUnread();
  if (afterHome) { const fn = afterHome; afterHome = null; fn(); }
  // live refresh only while a trip of one of the children is running (ux.md §4.9)
  every(15_000, () => { if (cache.children?.some((c) => c.today.some((d) => RUNNING.includes(d.trip_status)))) load(); });
  every(30_000, paintUpdated);
}

// --------------------------------------------------------------- child details

async function viewChild(id) {
  render(compactTopbar('', { back: '#/parent' }), spinnerPage());
  let list;
  try { list = await children(); } catch (ex) { return renderFail(ex, () => viewChild(id), '#/parent'); }
  const c = childById(list, id);
  if (!c) { location.hash = '#/parent'; return; }
  const C = P.child;
  const tripRow = (dir) => {
    const d = c.today.find((x) => x.direction === dir);
    const label = dir === 'to_home' ? C.return : C.morning;
    const value = d ? (d.scheduled_at ? fill(C.tripTime, { time: formatTime(d.scheduled_at) }) : childStatus(c).headline) : C.noTripToday;
    return listRow({ title: label, value, iconName: dir === 'to_home' ? 'i-home' : 'i-school', iconTone: 'neutral' });
  };
  const bus = c.today.find((d) => d.bus_label)?.bus_label;
  const medical = listRow({
    iconName: 'i-medical', title: C.medical,
    subtitle: c.medical_consent ? C.medicalAllowed : C.medicalNotAllowed, onclick: () => medicalSheet(c),
  });
  const MN = A.medicalNote;
  const medicalNote = listRow({
    iconName: 'i-medical', title: c.has_medical_note ? MN.replace : MN.add,
    subtitle: c.has_medical_note ? MN.hasNote : MN.noNote, onclick: () => medicalNoteSheet(c),
  });
  render(
    compactTopbar(c.full_name, { back: '#/parent' }),
    h('main', { class: 'page' },
      h('div', { class: 'row' },
        avatar(c, 'avatar--lg'),
        h('div', { class: 'grow' }, h('h2', { class: 'text-title-3 weight-bold' }, c.full_name),
          h('p', { class: 'text-subhead text-secondary' }, childStatus(c).headline))),
      listGroup({ rows: [
        listRow({ title: C.school, subtitle: c.school_name || '—' }),
        listRow({ title: C.company, subtitle: c.company_name }),
        bus ? listRow({ title: C.bus, subtitle: bus }) : null,
      ] }),
      listGroup({ header: C.todayTrips, rows: c.today.length ? [tripRow('to_school'), tripRow('to_home')] : [listRow({ title: C.noTripToday })] }),
      listGroup({ rows: [
        listRow({ href: `#/parent/receivers/${c.id}`, iconName: 'i-user-check', title: C.receivers, value: String(c.receivers.length) }),
        c.assigned !== false ? listRow({ href: `#/parent/history/${c.id}`, iconName: 'i-calendar', title: C.history }) : null,
        c.assigned !== false ? listRow({ href: `#/parent/absence/${c.id}`, iconName: 'i-minus', title: C.absences, value: c.absences.length ? String(c.absences.length) : null }) : null,
        medical,
        medicalNote,
      ], footer: C.noDriverCall }),
      listGroup({ rows: [
        listRow({ href: `#/parent/messages/${c.company_id}/${c.id}`, iconName: 'i-chat', title: A.messages.entry, subtitle: c.company_name }),
      ] })));
}

/** F-2: the parent writes the medical note directly; it is encrypted and never shown back. */
function medicalNoteSheet(c) {
  const MN = A.medicalNote;
  const name = firstName(c.full_name);
  if (!c.medical_consent) {
    // consent first (P-02); the consent sheet explains who sees the note
    toast(MN.needConsent);
    medicalSheet(c);
    return;
  }
  const s = sheetDialog(fill(MN.title, { name }), { closeLabel: t.common.close });
  const area = h('textarea', { class: 'textarea', id: 'med-note', maxlength: '1000', placeholder: MN.placeholder, dir: 'auto',
    'aria-describedby': 'med-note-hint med-note-err' });
  const counter = h('p', { class: 'field__hint', id: 'med-note-hint' }, MN.hint);
  const err = h('p', { class: 'field__error', id: 'med-note-err', hidden: true });
  const field = h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'med-note' }, MN.label), area, counter, err);
  const save = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, MN.save);
  const clearBtn = c.has_medical_note ? h('button', { class: 'btn btn--danger-plain btn--block', type: 'button' }, MN.clear) : null;
  const form = h('form', { class: 'stack', novalidate: true },
    h('div', { class: 'banner banner--info', role: 'note' }, icon('i-lock'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, c.has_medical_note ? `${MN.hasNote}. ${MN.writeOnly}` : MN.writeOnly))),
    field, h('div', { class: 'btn-stack' }, save, clearBtn));
  area.addEventListener('input', () => {
    counter.textContent = area.value.length > 800 ? fill(MN.counter, { n: area.value.length }) : MN.hint;
  });
  const submit = async (text, btn, done) => {
    setBusy(btn, true, t.common.saving);
    try {
      await rpc('submit_medical_note', { p_student: c.id, p_text: text });
      area.value = '';            // never kept on the page after saving
      cache.children = null;
      s.close();
      toast(done);
      viewChild(c.id);
    } catch (ex) { setFieldError(field, area, err, errorText(ex)); setBusy(btn, false); }
  };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = area.value.trim();
    if (!v) { setFieldError(field, area, err, MN.empty); return; }
    if (v.length > 1000) { setFieldError(field, area, err, MN.tooLong); return; }
    submit(v, save, MN.saved);
  });
  clearBtn?.addEventListener('click', async () => {
    if (!(await confirmDialog({ title: MN.clear, text: fill(MN.clearConfirm, { name }), confirm: MN.clear, danger: true }))) return;
    submit('', clearBtn, MN.cleared);
  });
  s.body.append(form);
  s.open();
}

function medicalSheet(c, { after = () => viewChild(c.id) } = {}) {
  const CO = t.consent;
  const name = firstName(c.full_name);
  const s = sheetDialog(fill(CO.medicalTitle, { name }), { closeLabel: t.common.close });
  const act = async (grant, btn) => {
    if (!grant && !(await confirmDialog({ title: CO.medicalWithdraw, text: fill(CO.medicalWithdrawBody, { name }), confirm: CO.medicalWithdraw, danger: true }))) return;
    setBusy(btn, true, t.common.saving);
    try {
      await rpc('set_medical_consent', { p_student: c.id, p_granted: grant });
      cache.children = null;
      toast(t.common.saved);
      s.close();
      after();
    } catch (ex) { toast(errorText(ex), { danger: true }); setBusy(btn, false); }
  };
  const allow = h('button', { class: 'btn btn--primary btn--block', type: 'button' }, CO.medicalAllow);
  const skip = h('button', { class: 'btn btn--plain btn--block', type: 'button' }, CO.medicalSkip);
  const withdraw = h('button', { class: 'btn btn--danger-plain btn--block', type: 'button' }, CO.medicalWithdraw);
  allow.addEventListener('click', () => act(true, allow));
  skip.addEventListener('click', s.close);
  withdraw.addEventListener('click', () => act(false, withdraw));
  s.body.append(h('div', { class: 'stack' },
    h('p', {}, fill(CO.medicalBody, { name })),
    h('p', { class: 'text-subhead text-secondary' }, fill(CO.medicalWho, { name })),
    h('div', { class: 'btn-stack' }, ...(c.medical_consent ? [withdraw] : [allow, skip]))));
  s.open();
  return s;
}

/** «خلك على علم» once, after the first child is linked (ux.md §4.8). Nothing if not possible or already on. */
async function notifyPrompt() {
  const O = t.onboarding;
  let state = 'unsupported';
  try { state = await pushState(ctx.backend); } catch { return; }
  if (!['off', 'default', 'ios-install'].includes(state)) return;
  const s = sheetDialog(O.notifyTitle, { closeLabel: t.common.close });
  const later = h('button', { class: 'btn btn--plain btn--block', type: 'button' }, O.notifyLater);
  later.addEventListener('click', s.close);
  if (state === 'ios-install') {
    s.body.append(h('div', { class: 'stack' }, h('p', {}, O.notifyBody), h('p', { class: 'text-subhead text-secondary' }, O.installBodyIos), h('div', { class: 'btn-stack' }, later)));
  } else {
    const on = h('button', { class: 'btn btn--primary btn--block', type: 'button' }, O.notifyEnable);
    on.addEventListener('click', async () => {
      setBusy(on, true);
      try {
        const next = await enablePush(ctx.backend);
        toast(next === 'on' ? O.notifyOn : O.notifyDenied, { danger: next !== 'on' });
      } catch (ex) { toast(errorText(ex), { danger: true }); }
      s.close();
    });
    s.body.append(h('div', { class: 'stack' }, h('p', {}, O.notifyBody), h('div', { class: 'btn-stack' }, on, later)));
  }
  s.open();
}

// ---------------------------------------------------------------- tracking

async function viewTrack(id) {
  render(compactTopbar(P.track.title, { back: '#/parent' }), spinnerPage());
  let list;
  let live;
  try {
    list = await loadChildren();
    const c0 = childById(list, id);
    if (!c0) { location.hash = '#/parent'; return; }
    live = await rpc('track_child', { p_student: id });
  } catch (ex) { return renderFail(ex, () => viewTrack(id), '#/parent'); }
  const c = childById(list, id);
  if (!live.active) return renderTrackCalm(c, null);

  const name = firstName(c.full_name);
  const mapEl = h('div', { class: 'map-screen__map' });
  const recenter = h('button', { class: 'map-fab', type: 'button', 'aria-label': A.track.recenter }, icon('i-locate'));
  const back = h('a', { class: 'map-fab', href: '#/parent', 'aria-label': t.a11y.back }, icon('i-chevron-back'));
  const title = h('h1', { class: 'sheet__title', tabindex: '-1' });
  const sub = h('p', { class: 'text-subhead text-secondary' });
  const body = h('div', { class: 'sheet__body' });
  const grabber = h('button', { class: 'sheet__grabber', type: 'button', 'aria-label': t.a11y.sheetHandle, 'aria-expanded': 'false' });
  const sheet = h('section', { class: 'sheet', 'data-snap': 'half', 'aria-label': P.track.title },
    grabber, h('div', { class: 'sheet__header' }, title, sub), body);

  // other children on running trips → segmented control at the top (ux.md §4.11)
  const runningKids = list.filter((x) => x.trackable);
  const picker = runningKids.length > 1
    ? segmented('track-child', P.track.chooseChild, runningKids.map((x) => ({ value: x.id, label: firstName(x.full_name) })), id,
      (v) => { location.hash = `#/parent/track/${v}`; })
    : null;

  const screen = h('div', { class: 'map-screen' }, mapEl,
    h('div', { class: 'map-screen__controls' }, back, picker, recenter), sheet);
  render(screen);
  document.body.classList.remove('has-tabbar');
  title.focus({ preventScroll: true });

  grabber.addEventListener('click', () => {
    const full = sheet.dataset.snap !== 'full';
    sheet.dataset.snap = full ? 'full' : 'half';
    grabber.setAttribute('aria-expanded', String(full));
  });

  let map = null;
  try {
    map = await createBusMap(mapEl, {
      bottomPadding: () => sheet.offsetHeight,
      onTilesFailed: () => showMapNote(screen),
    });
    onLeave(() => map.destroy());
    recenter.addEventListener('click', () => map.fit(true));
  } catch {
    showMapNote(screen);
    recenter.hidden = true;
  }

  const paint = (lv, kid) => {
    const boarded = lv.child_status === 'boarded';
    title.textContent = boarded ? fill(P.track.onBoard, { name }) : lv.near ? P.track.near : P.track.onTheWay;
    sub.textContent = boarded ? (lv.direction === 'to_home' ? P.track.toHome : P.track.toSchool) : (kid.home_stop_label || '');
    sub.hidden = !sub.textContent;
    clear(body);
    if (lv.eta_minutes != null) {
      body.append(h('div', { class: 'stack stack--xs' },
        h('p', { class: 'text-title-3 weight-semibold' }, fill(P.track.eta, { eta: minutesAway(lv.eta_minutes) })),
        h('p', { class: 'text-footnote text-secondary' }, P.track.etaNote)));
    }
    if (lv.bus) {
      const ago = timeAgo(minsSince(lv.bus.recorded_at));
      body.append(lv.bus.stale
        ? h('div', { class: 'banner banner--warning', role: 'status' }, icon('i-wifi-off'),
          h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, fill(P.track.stale, { ago }))))
        : h('p', { class: 'row text-subhead text-secondary' }, icon('i-clock', 'icon--sm'), h('span', {}, fill(P.track.lastSeen, { ago }))));
    }
    if (lv.trip_status === 'blocked') {
      body.append(h('p', { class: 'text-subhead text-secondary' }, P.track.delayed));
    }
    body.append(listGroup({ rows: [
      listRow({ iconName: 'i-route', iconTone: 'neutral', title: P.track.tripLabel, value: tripName(lv.direction) }),
      lv.bus_label ? listRow({ iconName: 'i-bus', iconTone: 'neutral', title: P.track.busLabel, value: lv.bus_label }) : null,
      // the child's own state with its time («في الباص · من 1:05 م»), not the headline again (ux.md §16 #17)
      listRow({ iconName: 'i-child', iconTone: 'neutral', title: fill(P.track.statusLabel, { name }),
        value: (() => { const st = childStatus(kid, lv); return [st.headline, st.caption && st.caption !== st.eta ? st.caption : null].filter(Boolean).join(' · '); })() }),
    ] }),
    h('a', { class: 'btn btn--secondary btn--block', href: `#/parent/messages/${kid.company_id}/${kid.id}`, 'data-track-message': '' },
      icon('i-chat'), h('span', {}, P.track.messageCompany)));
    if (map) {
      const line = lv.direction === 'to_school'
        ? (boarded ? [lv.bus, lv.school] : [lv.bus, lv.stop, lv.school])
        : [lv.bus, lv.stop];
      map.update({ bus: lv.bus, stop: lv.stop, school: lv.direction === 'to_school' ? lv.school : null, line });
    }
  };
  paint(live, c);
  if (map) requestAnimationFrame(() => { map.invalidate(); map.fit(false); });

  let wasActive = true;
  every(10_000, async () => {
    try {
      const [lv, l2] = await Promise.all([rpc('track_child', { p_student: id }), loadChildren()]);
      const kid = childById(l2, id);
      if (!lv.active) {
        // trip ended / child dropped while open: remove the map at once (R-21)
        if (wasActive) { wasActive = false; leaveScreen(); renderTrackCalm(kid, live); }
        return;
      }
      live = lv;
      paint(lv, kid);
    } catch { /* keep the last state; the next tick retries */ }
  });
}

function showMapNote(screen) {
  if (screen.querySelector('[data-map-note]')) return;
  // .map-screen__note floats under the map buttons (design §26)
  const note = h('div', { class: 'banner banner--info map-screen__note', role: 'status', 'data-map-note': '' },
    icon('i-info'), h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, P.track.mapFailed)));
  const map = screen.querySelector('.map-screen__map');
  if (map) map.after(note); else screen.append(note);
}

/** No map: trip not running / ended / absent / location sharing off (ux.md §4.11). */
function renderTrackCalm(c, lastLive) {
  const name = firstName(c.full_name);
  const cur = currentTrip(c);
  let block;
  if (!c.location_sharing) {
    block = emptyState({
      iconName: 'i-lock', title: A.track.locationOffTitle, text: fill(A.track.locationOffBody, { name }),
      action: h('a', { class: 'btn btn--secondary', href: '#/parent/settings' }, A.track.openSettings),
    });
  } else if (cur && cur.child_status === 'absent') {
    block = emptyState({ iconName: 'i-minus', title: P.track.absentTitle, text: fill(P.track.absentBody, { name }) });
  } else if (lastLive) {
    block = emptyState({ iconName: 'i-check-circle', title: P.track.endedTitle, text: fill(P.track.endedBody, { name, status: childStatus(c).headline }) });
  } else {
    const next = c.today.find((d) => d.trip_status === 'planned' && d.scheduled_at && Date.parse(d.scheduled_at) > Date.now());
    block = emptyState({
      iconName: 'i-pin', title: P.track.notRunningTitle, text: P.track.notRunningBody,
      action: next ? h('p', { class: 'text-subhead text-secondary' },
        fill(P.track.nextTrip, { trip: tripName(next.direction), day: t.common.today, time: formatTime(next.scheduled_at) })) : null,
    });
  }
  render(compactTopbar(P.track.title, { back: '#/parent' }), h('main', { class: 'page' }, h('div', { class: 'card card--lg' }, block)));
}

// ------------------------------------------------------------------ absence

function addDays(day, n) {
  const d = new Date(`${day}T12:00:00+03:00`);
  d.setUTCDate(d.getUTCDate() + n);
  return riyadhToday(d);
}
const isSchoolDay = (day) => ![5, 6].includes(new Date(`${day}T12:00:00+03:00`).getUTCDay());

async function viewAbsence(id) {
  render(compactTopbar(P.absence.title, { back: '#/parent' }), spinnerPage());
  let list;
  try { list = await loadChildren(); } catch (ex) { return renderFail(ex, () => viewAbsence(id), '#/parent'); }
  if (!list.length) { location.hash = '#/parent'; return; }
  const AB = P.absence;
  const today = riyadhToday();
  const state = { child: childById(list, id)?.id || list[0].id, when: 'today', other: addDays(today, 2), trip: null };

  const form = h('div', { class: 'stack stack--lg' });
  const upcoming = h('div');
  const back = id ? `#/parent/child/${id}` : '#/parent';
  render(compactTopbar(AB.title, { back }), h('main', { class: 'page' }, h('div', { class: 'stack stack--xl' }, form, upcoming)));

  const day = () => (state.when === 'today' ? today : state.when === 'tomorrow' ? addDays(today, 1) : state.other);
  const kid = () => childById(list, state.child);
  const tripOf = (dir) => kid().today.find((d) => d.direction === dir);
  const passed = (dir) => {
    if (day() !== today) return false;
    if (dir === 'both') return passed('to_school') || passed('to_home');
    return !!tripOf(dir)?.absence_cutoff_passed;
  };
  const cutoffTime = (dir) => {
    const ref = tripOf(dir === 'both' ? 'to_school' : dir)?.scheduled_at;
    if (!ref) return null;
    const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ref));
    return new Date(Date.parse(`${day()}T${hhmm}:00+03:00`) - 30 * MIN);
  };
  if (passed('to_school') && !passed('to_home')) state.trip = 'to_home';
  else if (passed('to_home')) state.when = 'tomorrow';
  state.trip = state.trip || 'both';

  const paint = () => {
    clear(form);
    if (list.length > 1) {
      form.append(h('div', { class: 'field' }, h('p', { class: 'field__label' }, AB.childLabel),
        chips(AB.childLabel, list.map((c) => ({ value: c.id, label: firstName(c.full_name) })), state.child, (v) => { state.child = v; paint(); })));
    }
    const dateInput = h('input', { class: 'input', type: 'date', min: today, max: addDays(today, 30), value: state.other, 'aria-label': A.absence.dateInputLabel });
    dateInput.addEventListener('change', () => { if (dateInput.value) { state.other = dateInput.value; paint(); } });
    const noTrips = !isSchoolDay(day());
    form.append(h('div', { class: 'field' }, h('p', { class: 'field__label' }, AB.dateLabel),
      segmented('abs-when', AB.dateLabel, [
        { value: 'today', label: AB.today }, { value: 'tomorrow', label: AB.tomorrow }, { value: 'other', label: AB.otherDate },
      ], state.when, (v) => { state.when = v; paint(); }),
      state.when === 'other' ? dateInput : null,
      h('p', { class: 'field__hint' }, noTrips ? AB.noTripThatDay : formatDate(day()))));

    const isPassed = passed(state.trip);
    const cut = cutoffTime(state.trip);
    form.append(h('div', { class: 'field' }, h('p', { class: 'field__label' }, AB.tripLabel),
      segmented('abs-trip', AB.tripLabel, [
        { value: 'to_school', label: AB.morning, disabled: passed('to_school') },
        { value: 'to_home', label: AB.return, disabled: passed('to_home') },
        { value: 'both', label: AB.both, disabled: passed('both') },
      ], state.trip, (v) => { state.trip = v; paint(); }),
      isPassed
        ? h('div', { class: 'banner banner--warning', role: 'status' }, icon('i-clock'),
          h('div', { class: 'banner__body' }, h('p', { class: 'banner__title' }, AB.cutoffPassed), h('p', { class: 'banner__text' }, AB.cutoffPassedBody)))
        : cut ? h('p', { class: 'field__hint' }, fill(AB.cutoff, { time: formatTime(cut) })) : null));

    const submit = h('button', { class: 'btn btn--primary btn--block', type: 'button', disabled: isPassed || noTrips || !navigator.onLine }, AB.submit);
    const offline = !navigator.onLine ? h('p', { class: 'field__hint' }, t.errors.offlineAction) : null;
    submit.addEventListener('click', async () => {
      setBusy(submit, true, AB.submitting);
      try {
        await rpc('report_absence', { p_student: state.child, p_day: day(), p_direction: state.trip });
        list = await loadChildren();
        paint();
        paintUpcoming();
        successSheet({ title: AB.success, text: AB.successBody });
      } catch (ex) {
        toast(errorText(ex), { danger: true });
        setBusy(submit, false);
      }
    });
    form.append(h('div', { class: 'stack stack--sm' }, submit, offline));
  };

  const paintUpcoming = () => {
    const items = list.flatMap((c) => c.absences.map((a) => ({ ...a, c })))
      .sort((x, y) => x.day.localeCompare(y.day));
    const rows = items.map((a) => {
      const label = fill(AB.upcomingItem, { name: firstName(a.c.full_name), trip: tripName(a.direction), date: formatShortDate(a.day).replace(/ /g, '\u00a0') });
      const cancel = a.cancellable !== false
        ? h('button', { class: 'btn btn--plain btn--sm', type: 'button' }, AB.cancel) : null;
      cancel?.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: fill(AB.cancelConfirm, { name: firstName(a.c.full_name), trip: tripName(a.direction), date: formatShortDate(a.day) }),
          confirm: AB.cancel, danger: true,
        });
        if (!ok) return;
        try {
          await rpc('cancel_absence', { p_absence: a.id });
          toast(AB.cancelled);
          list = await loadChildren();
          paint();
          paintUpcoming();
        } catch (ex) { toast(errorText(ex), { danger: true }); }
      });
      return listRow({ iconName: 'i-calendar', iconTone: 'neutral', title: label, trailing: cancel, chevron: false });
    });
    clear(upcoming).append(listGroup({
      header: AB.upcomingTitle,
      rows: rows.length ? rows : [h('div', { class: 'list-row' }, h('span', { class: 'list-row__body text-secondary' }, AB.upcomingEmpty))],
    }));
  };
  paint();
  paintUpcoming();
}

// ------------------------------------------------------------------ history

function monthStart(day) { return `${day.slice(0, 7)}-01`; }
function shiftMonth(month, n) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}
const monthFmt = new Intl.DateTimeFormat(LOCALE, { timeZone: TIME_ZONE, month: 'long', year: 'numeric' });

function historyItem(r) {
  const H = P.history;
  const dirLabel = r.direction === 'to_home' ? H.return : H.morning;
  const parts = [];
  if (r.boarded_at) parts.push(fill(H.boarded, { time: formatTime(r.boarded_at) }));
  if (r.child_status === 'dropped') {
    if (r.direction === 'to_school') parts.push(fill(H.droppedSchool, { time: formatTime(r.dropped_at) }));
    else if (r.handed_to_guardian) parts.push(fill(H.handedOverParent, { receiver: r.handed_to_name || '', time: formatTime(r.handed_at || r.dropped_at) }));
    else parts.push(fill(H.handedOver, { receiver: r.handed_to_name || '', relation: relationLabel(r.handed_to_relation), time: formatTime(r.handed_at || r.dropped_at) }));
  }
  let state = 'done';
  let ic = r.direction === 'to_home' ? 'i-home' : 'i-school';
  if (r.child_status === 'absent') { parts.push(H.absent); state = 'muted'; ic = 'i-minus'; }
  else if (r.child_status === 'no_show') { parts.push(H.didNotBoard); state = 'danger'; ic = 'i-alert'; }
  else if (r.child_status === 'boarded') { state = 'current'; ic = 'i-bus'; }
  else if (r.trip_status === 'canceled') { parts.push(t.added.tripCanceled.status); state = 'muted'; ic = 'i-x'; }
  else if (r.child_status === 'expected' && RUNNING.includes(r.trip_status)) { state = 'current'; ic = 'i-bus'; parts.push(P.home.statusOnTheWay); }
  else if (r.child_status === 'expected') {
    state = 'muted'; ic = 'i-clock';
    if (r.trip_status === 'planned' && r.scheduled_at) {
      parts.push(fill(r.direction === 'to_home' ? P.home.statusBeforeReturn : P.home.statusBeforeMorning, { time: formatTime(r.scheduled_at) }));
    }
  }
  const lastAt = r.handed_at || r.dropped_at || r.boarded_at;
  return h('li', { class: `timeline__item timeline__item--${state}` },
    h('span', { class: 'timeline__dot' }, icon(ic)),
    h('div', { class: 'timeline__content' },
      h('p', { class: 'timeline__title' }, dirLabel),
      ...parts.map((p) => h('p', { class: 'timeline__meta' }, p))),
    lastAt ? h('time', { class: 'timeline__time', datetime: lastAt }, formatTime(lastAt)) : h('span'));
}

async function viewHistory(id) {
  render(compactTopbar(P.history.title, { back: '#/parent' }), spinnerPage());
  let list;
  try { list = await children(); } catch (ex) { return renderFail(ex, () => viewHistory(id), '#/parent'); }
  const H = P.history;
  const state = { child: childById(list, id)?.id || list[0]?.id, month: monthStart(riyadhToday()) };
  if (!state.child) { location.hash = '#/parent'; return; }
  const thisMonth = state.month;
  const oldest = shiftMonth(thisMonth, -12);

  const content = h('div', { 'aria-live': 'polite' });
  const monthTitle = h('h2', { class: 'text-headline text-center grow' });
  const prev = h('button', { class: 'btn btn--plain btn--icon', type: 'button', 'aria-label': H.monthPrev }, icon('i-chevron-back'));
  const next = h('button', { class: 'btn btn--plain btn--icon', type: 'button', 'aria-label': H.monthNext }, icon('i-chevron-forward'));
  prev.addEventListener('click', () => { state.month = shiftMonth(state.month, -1); load(); });
  next.addEventListener('click', () => { state.month = shiftMonth(state.month, 1); load(); });

  render(
    compactTopbar(H.title, { back: id ? `#/parent/child/${id}` : '#/parent' }),
    h('main', { class: 'page' }, h('div', { class: 'stack' },
      list.length > 1 ? chips(t.parent.track.chooseChild, list.map((c) => ({ value: c.id, label: firstName(c.full_name) })), state.child, (v) => { state.child = v; load(); }) : null,
      h('div', { class: 'card card--flush' }, h('div', { class: 'row row--between' }, prev, monthTitle, next)),
      content,
      h('p', { class: 'text-footnote text-secondary' }, H.source))));

  const load = async () => {
    monthTitle.textContent = monthFmt.format(new Date(`${state.month}T12:00:00+03:00`));
    prev.disabled = state.month <= oldest;
    next.disabled = state.month >= thisMonth;
    content.setAttribute('aria-busy', 'true');
    clear(content).append(h('div', { class: 'card stack stack--sm', 'aria-hidden': 'true' },
      ...Array.from({ length: 4 }, () => h('span', { class: 'skeleton skeleton--text' }))));
    try {
      const rows = await rpc('child_month_history', { p_student: state.child, p_month: state.month });
      content.removeAttribute('aria-busy');
      clear(content);
      if (!rows.length) {
        content.append(h('div', { class: 'card' }, emptyState({ iconName: 'i-calendar', title: H.empty })));
        return;
      }
      const byDay = new Map();
      for (const r of rows) {
        if (!byDay.has(r.service_date)) byDay.set(r.service_date, []);
        byDay.get(r.service_date).push(r);
      }
      const card = h('div', { class: 'card' });
      for (const [d, items] of [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
        items.sort((a, b) => (a.direction === 'to_school' ? -1 : 1) - (b.direction === 'to_school' ? -1 : 1));
        card.append(h('p', { class: 'timeline-day' }, d === riyadhToday() ? t.common.today : formatDate(d)),
          h('ol', { class: 'timeline', role: 'list' }, ...items.map(historyItem)));
      }
      content.append(card);
    } catch (ex) {
      content.removeAttribute('aria-busy');
      clear(content).append(errorCard(ex, load));
    }
  };
  load();
}

// ---------------------------------------------------------------- receivers

const RELATION_KEYS = ['father', 'mother', 'brother', 'sister', 'grandfather', 'grandmother', 'uncle', 'aunt', 'maternalUncle', 'maternalAunt', 'familyDriver', 'other'];

async function viewReceivers(id) {
  render(compactTopbar(P.receivers.title, { back: '#/parent' }), spinnerPage());
  let list;
  try { list = await loadChildren(); } catch (ex) { return renderFail(ex, () => viewReceivers(id), '#/parent'); }
  const R = P.receivers;
  const state = { child: childById(list, id)?.id || list[0]?.id };
  if (!state.child) { location.hash = '#/parent'; return; }
  const content = h('div');
  render(compactTopbar(R.title, { back: id ? `#/parent/child/${id}` : '#/parent' }),
    h('main', { class: 'page' }, content));

  const paint = () => {
    const c = childById(list, state.child);
    const name = firstName(c.full_name);
    const running = c.today.some((d) => RUNNING.includes(d.trip_status));
    const guardians = c.guardians.map((g) => listRow({
      iconName: 'i-user-check', iconTone: 'soft',
      title: g.is_me ? `${g.full_name} (${R.you})` : g.full_name,
      subtitle: relationLabel(g.relation), value: R.alwaysAllowed, chevron: false,
    }));
    const receivers = c.receivers.map((r) => {
      const del = h('button', { class: 'btn btn--plain btn--icon', type: 'button', 'aria-label': fill(t.a11y.removeReceiver, { receiver: r.full_name }), disabled: !navigator.onLine },
        icon('i-x', 'text-danger'));
      del.addEventListener('click', () => removeReceiver(c, r));
      const subtitle = r.phone
        ? h('span', {}, relationLabel(r.relation), ' · ', ltr(formatPhoneLocal(r.phone)))
        : relationLabel(r.relation);
      return listRow({ iconName: 'i-user', iconTone: 'neutral', title: r.full_name, subtitle, trailing: del, chevron: false, tall: true });
    });
    const add = h('button', { class: 'btn btn--primary btn--block', type: 'button', disabled: !navigator.onLine || c.receivers.length >= 8 }, icon('i-plus'), h('span', {}, R.add));
    add.addEventListener('click', () => addReceiverSheet(c, list, running));
    clear(content).append(
      h('div', { class: 'stack' },
        list.length > 1 ? chips(P.track.chooseChild, list.map((x) => ({ value: x.id, label: firstName(x.full_name) })), state.child, (v) => { state.child = v; paint(); }) : null,
        h('p', { class: 'text-callout text-secondary' }, fill(R.intro, { name }))),
      listGroup({ header: R.guardian, rows: guardians }),
      listGroup({
        rows: receivers.length ? receivers : [h('div', { class: 'list-row' }, h('span', { class: 'list-row__body text-secondary' }, R.empty))],
        footer: c.receivers.length >= 8 ? R.limitReached : null,
      }),
      h('div', { class: 'stack stack--sm' },
        add,
        !navigator.onLine ? h('p', { class: 'field__hint' }, t.errors.offlineAction) : null,
        h('p', { class: 'text-footnote text-secondary' }, R.crewSees)));
  };

  const removeReceiver = async (c, r) => {
    const ok = await confirmDialog({
      title: fill(R.removeConfirmTitle, { receiver: r.full_name }),
      text: fill(R.removeConfirmBody, { name: firstName(c.full_name), receiver: r.full_name }),
      confirm: t.common.remove, danger: true, iconName: 'i-user',
    });
    if (!ok) return;
    try {
      await rpc('remove_authorized_receiver', { p_receiver: r.id });
      toast(fill(R.removed, { receiver: r.full_name }));
      list = await loadChildren();
      paint();
    } catch (ex) { toast(errorText(ex), { danger: true }); }
  };

  const addReceiverSheet = (c, all, running) => {
    const s = sheetDialog(R.addTitle);
    const nameIn = h('input', { class: 'input', id: 'rcv-name', autocomplete: 'off', maxlength: 60, placeholder: R.namePlaceholder, 'aria-describedby': 'rcv-name-err' });
    const nameErr = h('p', { class: 'field__error', id: 'rcv-name-err', hidden: true });
    const nameField = h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'rcv-name' }, R.nameLabel), nameIn, nameErr);
    let relation = null;
    const relErr = h('p', { class: 'field__error', role: 'alert', hidden: true });
    const relField = h('div', { class: 'field' }, h('p', { class: 'field__label' }, R.relationLabel),
      h('div', { class: 'cluster' }, ...chipsWrap(RELATION_KEYS.map((k) => ({ value: t.common.relations[k], label: t.common.relations[k] })), (v) => { relation = v; relField.classList.remove('field--error'); relErr.hidden = true; })),
      relErr);
    const phoneIn = h('input', { class: 'input input--ltr', id: 'rcv-phone', type: 'tel', inputmode: 'tel', dir: 'ltr', maxlength: 20, placeholder: t.auth.phonePlaceholder, 'aria-describedby': 'rcv-phone-hint rcv-phone-err' });
    const phoneErr = h('p', { class: 'field__error', id: 'rcv-phone-err', hidden: true });
    const phoneField = h('div', { class: 'field' },
      h('label', { class: 'field__label', for: 'rcv-phone' }, R.phoneLabel, ' ', h('span', { class: 'field__optional' }, t.common.optional)),
      phoneIn, h('p', { class: 'field__hint', id: 'rcv-phone-hint' }, R.phoneHint), phoneErr);
    phoneIn.addEventListener('input', () => { const v = normalizeDigits(phoneIn.value); if (v !== phoneIn.value) phoneIn.value = v; });
    phoneIn.addEventListener('blur', () => { const p = normalizeSaudiPhone(phoneIn.value); if (p) phoneIn.value = formatPhoneLocal(p); });
    const allBox = all.length > 1 ? h('input', { type: 'checkbox', id: 'rcv-all' }) : null;
    const save = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, R.save);
    const form = h('form', { class: 'stack', novalidate: true }, nameField, relField, phoneField,
      allBox ? h('label', { class: 'check', for: 'rcv-all' }, allBox, h('span', {}, R.applyToAll)) : null,
      running ? h('p', { class: 'field__hint' }, R.tripRunningNote) : null,
      save);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameIn.value.trim();
      let bad = false;
      if (name.length < 2) { setFieldError(nameField, nameIn, nameErr, R.nameInvalid); bad = true; } else setFieldError(nameField, nameIn, nameErr, null);
      if (!relation) { relField.classList.add('field--error'); clear(relErr).append(icon('i-alert'), h('span', {}, R.relationRequired)); relErr.hidden = false; bad = true; }
      const rawPhone = phoneIn.value.trim();
      const phone = rawPhone ? normalizeSaudiPhone(rawPhone) : null;
      if (rawPhone && !phone) { setFieldError(phoneField, phoneIn, phoneErr, t.auth.phoneInvalid); bad = true; } else setFieldError(phoneField, phoneIn, phoneErr, null);
      if (bad) return;
      setBusy(save, true, t.common.saving);
      try {
        const targets = allBox?.checked ? all : [c];
        for (const k of targets) {
          await rpc('add_authorized_receiver', { p_student: k.id, p_full_name: name, p_relation: relation, p_phone: phone });
        }
        s.close();
        toast(fill(R.added, { receiver: name }));
        list = await loadChildren();
        paint();
      } catch (ex) {
        toast(errorText(ex), { danger: true });
        setBusy(save, false);
      }
    });
    s.body.append(form);
    s.open();
    nameIn.focus();
  };

  paint();
}

/** Single-choice chips that wrap onto several lines (for the relation picker). */
function chipsWrap(options, onchange) {
  const buttons = options.map((o) => {
    const b = h('button', { class: 'chip', type: 'button', 'aria-pressed': 'false' }, o.label);
    b.addEventListener('click', () => {
      buttons.forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      onchange(o.value);
    });
    return b;
  });
  return buttons;
}

// ------------------------------------------------------------ notifications

function notificationText(n) {
  const N = t.notifications;
  const name = firstName(n.student_name);
  const d = n.data || {};
  const time = d.at ? formatTime(d.at) : formatTime(n.created_at);
  const trip = tripName(d.direction || n.direction);
  switch (n.kind) {
    case 'near': return { icon: 'i-bus', title: fill(N.busNear.title, {}), body: fill(N.busNear.body, { name }) };
    case 'boarded': return { icon: 'i-bus', title: fill(N.boarded.title, { name }), body: fill(N.boarded.body, { time, trip }) };
    case 'dropped':
      return (d.direction || n.direction) === 'to_home'
        ? { icon: 'i-home', title: fill(N.handedOver.title, { name }), body: fill(N.handedOver.body, { receiver: d.receiver_name || '', relation: relationLabel(d.receiver_relation), time }) }
        : { icon: 'i-school', title: fill(N.droppedSchool.title, { name }), body: fill(N.droppedSchool.body, { time }) };
    case 'not_boarded':
      return (d.direction || n.direction) === 'to_home'
        ? { icon: 'i-alert', danger: true, title: fill(N.didNotBoardSchool.title, { name }), body: fill(N.didNotBoardSchool.body, { time }) }
        : { icon: 'i-alert', danger: true, title: fill(N.didNotBoard.title, { name }), body: fill(N.didNotBoard.body, { time }) };
    case 'no_receiver': return { icon: 'i-alert', danger: true, title: fill(N.noReceiver.title, { name }), body: N.noReceiver.body };
    case 'resolved': {
      const R = t.added.resolved;
      return { icon: 'i-info', title: fill(R.title, { name }), body: fill(R[d.resolution] || R.returned_to_office, { name, time }) };
    }
    case 'trip_canceled': {
      const TC = t.added.tripCanceled;
      const vars = { trip, name, day: d.day ? formatDate(d.day) : '', reason: d.reason };
      return { icon: 'i-calendar', title: fill(TC.title, vars), body: fill(d.reason ? TC.bodyReason : TC.body, vars) };
    }
    case 'announcement': return { icon: 'i-megaphone', title: fill(N.announcement.title, { company: n.company_name }), body: d.text || '' };
    case 'invoice_issued': return { icon: 'i-card', title: N.invoiceIssued.title,
      body: fill(N.invoiceIssued.body, { period: d.period || '', amount: formatAmount(d.amount_halalas), date: d.due_on ? formatShortDate(d.due_on) : '—' }) };
    case 'payment_confirmed': return { icon: 'i-check-circle', title: N.paymentConfirmed.title,
      body: fill(N.paymentConfirmed.body, { period: d.period || '', amount: formatAmount(d.amount_halalas) }) };
    case 'payment_failed': return { icon: 'i-alert', danger: true, title: N.paymentFailed.title, body: fill(N.paymentFailed.body, { period: d.period || '' }) };
    case 'message': return { icon: 'i-chat', title: fill(N.newMessage.title, { company: n.company_name }), body: A.messages.inAppBody };
    case 'corrected': {
      const CX = t.added.correction;
      return { icon: 'i-info', danger: d.status === 'no_show', title: fill(CX.notifyTitle, { name }),
        body: fill(d.status === 'boarded' ? CX.notifyBoarded : CX.notifyNotBoarded, { name, time }) };
    }
    case 'child_added': return { icon: 'i-child', title: fill(N.childAdded.title, { name }), body: fill(N.childAdded.body, { name }) };
    case 'request_rejected': return { icon: 'i-info', title: fill(N.requestRejected.title, { name: firstName(d.name) }),
      body: fill(N.requestRejected.body, { company: n.company_name || '' }) };
    default: return null;
  }
}

function dayLabel(iso) {
  const d = riyadhToday(new Date(iso));
  if (d === riyadhToday()) return P.notifications.today;
  if (d === addDays(riyadhToday(), -1)) return P.notifications.yesterday;
  return formatDate(iso);
}

async function viewNotifications() {
  const content = h('div', { 'aria-busy': 'true' }, h('div', { class: 'card stack stack--sm' },
    ...Array.from({ length: 5 }, () => h('span', { class: 'skeleton skeleton--text' }))));
  render(largeTopbar(P.notifications.title), h('main', { class: 'page' }, content), tabbar('notifications'));
  paintBadge();
  const load = async () => {
    try {
      const [res, list] = await Promise.all([rpc('my_notifications', { p_limit: 50 }), children().catch(() => [])]);
      content.removeAttribute('aria-busy');
      clear(content);
      const items = res.items.map((n) => ({ n, txt: notificationText(n) })).filter((x) => x.txt);
      if (!items.length) {
        content.append(emptyState({ iconName: 'i-bell', title: P.notifications.empty, text: P.notifications.emptyBody }));
      } else {
        const groups = new Map();
        for (const it of items) {
          const k = dayLabel(it.n.created_at);
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(it);
        }
        for (const [label, its] of groups) {
          content.append(listGroup({ header: label, rows: its.map(({ n, txt }) => {
            const kid = n.student_id ? childById(list, n.student_id) : null;
            const payKind = ['invoice_issued', 'payment_confirmed', 'payment_failed'].includes(n.kind);
            const href = n.kind === 'message' ? '#/parent/messages'
              : payKind ? (n.data?.invoice_id ? `#/parent/invoice/${n.data.invoice_id}` : '#/parent/payments')
              : kid ? (kid.trackable && n.kind !== 'dropped' ? `#/parent/track/${kid.id}` : `#/parent/child/${kid.id}`) : null;
            return listRow({
              href, iconName: txt.icon, iconTone: txt.danger ? 'danger' : 'soft', tall: true,
              title: txt.title, titleClass: n.read_at ? '' : 'weight-semibold', subtitle: txt.body,
              value: h('time', { datetime: n.created_at, class: 'text-footnote' }, formatTime(n.created_at)), chevron: false,
            });
          }) }));
        }
      }
      if (res.unread > 0) {
        await rpc('mark_notifications_read', { p_ids: null }).catch(() => {});
      }
      cache.unread = 0;
      paintBadge();
    } catch (ex) {
      content.removeAttribute('aria-busy');
      clear(content).append(errorCard(ex, load));
    }
  };
  load();
}

// ------------------------------------------------------------------ settings

async function viewSettings() {
  const S = P.settings;
  const content = h('div', {}, skeletonCard());
  render(largeTopbar(S.title), h('main', { class: 'page' }, content), tabbar('settings'));
  paintBadge();
  let list = [];
  try {
    list = await loadChildren();
  } catch (ex) {
    clear(content).append(errorCard(ex, viewSettings));
    return;
  }
  const s = ctx.session();
  const pref = localStorage.getItem(THEME_KEY) || 'auto';

  const nameRow = listRow({ title: S.name, value: s.full_name || '—', onclick: () => editNameSheet() });
  const phoneRow = listRow({ title: S.phone, value: ltr(formatPhoneLocal(s.phone)), chevron: false });

  const locationRows = list.map((c) => {
    const input = h('input', { type: 'checkbox', role: 'switch', checked: !!c.location_sharing, id: `loc-${c.id}` });
    input.addEventListener('change', async () => {
      input.disabled = true;
      try {
        const on = await rpc('set_location_sharing', { p_student: c.id, p_enabled: input.checked });
        input.checked = !!on;
        cache.children = null;
        toast(fill(on ? A.settings.locationOn : A.settings.locationOff, { name: firstName(c.full_name) }));
      } catch (ex) {
        input.checked = !input.checked;
        toast(errorText(ex), { danger: true });
      } finally { input.disabled = !navigator.onLine; }
    });
    if (!navigator.onLine) input.disabled = true;
    return h('label', { class: 'list-row', for: `loc-${c.id}` },
      h('span', { class: 'list-row__body' }, h('span', { class: 'list-row__title' }, firstName(c.full_name))),
      h('span', { class: 'switch' }, input, h('span', { class: 'switch__track' })));
  });

  const signOut = listRow({ title: S.signOut, danger: true, chevron: false, onclick: async () => {
    const ok = await confirmDialog({ title: S.signOutConfirmTitle, text: S.signOutConfirmBody, confirm: S.signOut, danger: true, iconName: 'i-logout' });
    if (ok) ctx.signOut();
  } });

  const notify = await notificationsSection();

  // P-05: copy of my data / delete my account, with the state of an open request
  const DR = A.dataRequests;
  const reqs = await rpc('my_data_requests').catch(() => []);
  const openReq = (k) => reqs.find((r) => r.kind === k && r.status === 'open');
  const doneExport = reqs.find((r) => r.kind === 'export' && r.status === 'done');
  const again = () => viewSettings();
  const privacyRows = [
    openReq('export')
      ? listRow({ iconName: 'i-clock', title: S.dataExport, subtitle: DR.exportPending, onclick: async () => {
        if (!await confirmDialog({ title: DR.exportCancel, confirm: DR.exportCancel, danger: true })) return;
        try { await rpc('cancel_data_request', { p_kind: 'export' }); toast(DR.exportCancelled); again(); } catch (ex) { toast(errorText(ex), { danger: true }); }
      } })
      : listRow({ iconName: 'i-share', title: S.dataExport, subtitle: doneExport ? fill(DR.exportDone, { date: formatDate(doneExport.closed_at) }) : null,
        onclick: async () => {
          try { await rpc('request_data_export'); toast(S.dataExportSent); again(); } catch (ex) { toast(errorText(ex), { danger: true }); }
        } }),
    openReq('delete')
      ? listRow({ iconName: 'i-clock', title: S.deletePending, subtitle: S.deleteCancel, onclick: async () => {
        if (!await confirmDialog({ title: S.deleteCancel, confirm: S.deleteCancel })) return;
        try { await rpc('cancel_data_request', { p_kind: 'delete' }); toast(DR.deleteCancelled); again(); } catch (ex) { toast(errorText(ex), { danger: true }); }
      } })
      : listRow({ href: '#/parent/delete-account', iconName: 'i-x', title: S.deleteAccount, danger: true }),
  ];

  clear(content).append(...[
    listGroup({ header: S.account, rows: [nameRow, phoneRow], footer: S.phoneChange }),
    notify,
    listGroup({ rows: [listRow({ href: '#/parent/messages', iconName: 'i-chat', title: A.messages.entry })] }),
    list.length ? listGroup({ header: S.children, rows: list.map((c) => listRow({ href: `#/parent/child/${c.id}`, title: c.full_name, subtitle: c.school_name })) }) : null,
    list.length ? listGroup({ header: A.settings.locationTitle, rows: locationRows, footer: A.settings.locationFooter }) : null,
    h('section', { class: 'list-group' }, h('h2', { class: 'list-group__header' }, S.appearance),
      segmented('theme', S.appearance, [
        { value: 'auto', label: S.themeAuto }, { value: 'light', label: S.themeLight }, { value: 'dark', label: S.themeDark },
      ], pref, (v) => { localStorage.setItem(THEME_KEY, v); applyTheme(v); })),
    listGroup({ header: S.privacy, rows: [listRow({ href: '#/parent/privacy', iconName: 'i-shield', title: S.consentView }), ...privacyRows] }),
    ctx.homesOf(s).length > 1 ? listGroup({ rows: [listRow({ href: '#/switch-role', iconName: 'i-users', title: S.switchRole })] }) : null,
    listGroup({ rows: [signOut],
      footer: [fill(S.version, { v: APP_VERSION }), ctx.backend.mode === 'demo' ? A.demoNotice : null].filter(Boolean).join(' · ') }),
  ].filter(Boolean));

  // «الإشعارات» on THIS device (ux.md §4.18, §4.8). iPhone Safari: install first, no permission prompt.
  async function notificationsSection() {
    const NT = A.notify;
    const O = t.onboarding;
    let state = 'unsupported';
    try { state = await pushState(ctx.backend); } catch { /* treat as unsupported */ }
    const help = listRow({ iconName: 'i-info', title: S.notificationsHelp, onclick: () => helpSheet(state) });
    const rows = [];
    if (state === 'ios-install') {
      rows.push(listRow({ iconName: 'i-bell', title: `${S.notifications} · ${NT.thisDevice}`, value: S.notificationsOff, chevron: false }));
      return h('div', { class: 'stack stack--sm' },
        h('section', { class: 'list-group' }, h('h2', { class: 'list-group__header' }, S.notifications), installCard()),
        listGroup({ rows: [help], footer: S.safetyAlwaysOn }));
    }
    const input = h('input', { type: 'checkbox', role: 'switch', checked: state === 'on', id: 'push-switch',
      disabled: ['unsupported', 'not-configured', 'denied'].includes(state) || !navigator.onLine });
    input.addEventListener('change', async () => {
      input.disabled = true;
      try {
        const next = input.checked ? await enablePush(ctx.backend) : await disablePush(ctx.backend);
        input.checked = next === 'on';
        if (next === 'on') toast(O.notifyOn);
        else if (next === 'denied') toast(O.notifyDenied, { danger: true });
        else if (!input.checked) toast(NT.turnedOff);
        status.textContent = next === 'on' ? S.notificationsOn : S.notificationsOff;
      } catch (ex) {
        input.checked = !input.checked;
        toast(ex?.code ? errorText(ex) : NT.failed, { danger: true });
      } finally { input.disabled = !navigator.onLine; }
    });
    const status = h('span', { class: 'list-row__subtitle' }, state === 'on' ? S.notificationsOn : S.notificationsOff);
    const row = h('label', { class: 'list-row', for: 'push-switch' },
      h('span', { class: 'list-row__icon list-row__icon--soft' }, icon('i-bell')),
      h('span', { class: 'list-row__body' }, h('span', { class: 'list-row__title' }, `${S.notifications} · ${NT.thisDevice}`), status),
      h('span', { class: 'switch' }, input, h('span', { class: 'switch__track' })));
    const why = { unsupported: NT.unsupported, 'not-configured': NT.notConfigured, denied: O.notifyDenied }[state];
    return listGroup({ header: S.notifications, rows: [row, help], footer: [why, S.safetyAlwaysOn].filter(Boolean).join(' ') });
  }

  // iPhone Safari: «أضف باصنا للشاشة الرئيسية» (design.md: .install-card + ol.install-steps, CSS numbers)
  function installCard() {
    const O = t.onboarding;
    const keys = ['i-share', 'i-add-square', 'i-bell'];
    return h('div', { class: 'card install-card' },
      h('div', { class: 'install-card__head' }, h('img', { class: 'install-card__icon', src: 'assets/app-icon.svg', alt: '' }),
        h('div', {}, h('p', { class: 'install-card__title' }, O.installTitle), h('p', { class: 'install-card__text' }, O.installBodyIos))),
      h('ol', { class: 'install-steps' }, ...O.installStepsIos.map((x, i) => h('li', {},
        h('span', { class: 'install-steps__text' }, x),
        keys[i] ? h('span', { class: 'install-steps__key', 'aria-hidden': 'true' }, icon(keys[i])) : null))));
  }

  function helpSheet(state) {
    const O = t.onboarding;
    const sh = sheetDialog(S.notificationsHelp, { closeLabel: t.common.close });
    const steps = state === 'ios-install' ? O.installStepsIos : A.notify.helpSteps;
    sh.body.append(h('div', { class: 'stack' },
      state === 'ios-install' ? installCard()
        : h('ol', { class: 'install-steps' }, ...steps.map((x) => h('li', {}, h('span', { class: 'install-steps__text' }, x)))),
      h('p', { class: 'text-subhead text-secondary' }, S.safetyAlwaysOn)));
    sh.open();
  }

  function editNameSheet() {
    const sh = sheetDialog(A.settings.editName);
    const input = h('input', { class: 'input', id: 'edit-name', autocomplete: 'name', maxlength: 60, value: s.full_name || '', 'aria-describedby': 'edit-name-err' });
    const err = h('p', { class: 'field__error', id: 'edit-name-err', hidden: true });
    const field = h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'edit-name' }, t.onboarding.nameLabel), input, err);
    const save = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, t.common.save);
    const form = h('form', { class: 'stack', novalidate: true }, field, save);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = input.value.trim();
      if (v.length < 2) { setFieldError(field, input, err, t.onboarding.nameInvalid); return; }
      setBusy(save, true, t.common.saving);
      try {
        await rpc('set_my_profile', { p_full_name: v });
        await ctx.reloadSession();
        sh.close();
        toast(t.common.saved);
        viewSettings();
      } catch (ex) { setFieldError(field, input, err, errorText(ex)); setBusy(save, false); }
    });
    sh.body.append(form);
    sh.open();
    input.focus();
  }
}

// ------------------------------------------------------------- consent view

function consentCards() {
  const C = t.consent;
  const card = (title, items) => h('section', { class: 'card stack stack--sm' },
    h('h2', { class: 'text-headline' }, title),
    h('ul', { class: 'stack stack--xs text-callout' }, ...items.map((x) => h('li', { class: 'row' }, icon('i-check', 'icon--sm text-primary'), h('span', {}, x)))));
  return [
    card(C.collectTitle, C.collect), card(C.whyTitle, C.why), card(C.whoTitle, C.who),
    card(C.notTitle, C.not), card(C.rightsTitle, C.rights),
  ];
}

/** «طلب حذف الحساب» (ux.md §4.18, P-05): the server refuses while an invoice is unpaid. */
async function viewDeleteAccount() {
  const S = P.settings;
  const note = h('div', { 'aria-live': 'polite' });
  const send = h('button', { class: 'btn btn--danger btn--block btn--lg', type: 'button' }, S.deleteConfirm);
  send.addEventListener('click', async () => {
    setBusy(send, true);
    try {
      await rpc('request_account_deletion');
      toast(S.deleteSent);
      location.hash = '#/parent/settings';
    } catch (ex) {
      setBusy(send, false);
      if (ex instanceof ApiError && ex.code === 'unpaid_invoices') {
        clear(note).append(h('div', { class: 'banner banner--warning', role: 'status' }, icon('i-alert'),
          h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, S.deleteBlockedUnpaid))));
      } else toast(errorText(ex), { danger: true });
    }
  });
  render(compactTopbar(S.deleteTitle, { back: '#/parent/settings' }), h('main', { class: 'page' },
    h('div', { class: 'stack stack--lg' },
      h('p', { class: 'text-body' }, S.deleteBody),
      h('p', { class: 'text-callout text-secondary' }, S.deleteKeep),
      note, send)));
}

function viewPrivacy() {
  const s = ctx.session();
  render(compactTopbar(P.settings.consentView, { back: '#/parent/settings' }),
    h('main', { class: 'page' }, h('div', { class: 'stack' },
      h('p', { class: 'text-callout text-secondary' }, t.consent.intro),
      ...consentCards(),
      s.policy_accepted_at ? h('p', { class: 'text-footnote text-secondary' }, fill(t.consent.acceptedOn, { date: formatDate(s.policy_accepted_at) })) : null)));
}

// ------------------------------------------------------------- first run

function viewName() {
  const O = t.onboarding;
  const input = h('input', { class: 'input', id: 'my-name', autocomplete: 'name', maxlength: 60, placeholder: O.namePlaceholder, 'aria-describedby': 'my-name-err', 'data-autofocus': true });
  const err = h('p', { class: 'field__error', id: 'my-name-err', hidden: true });
  const field = h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'my-name' }, O.nameLabel), input, err);
  const btn = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, t.common.continue);
  const form = h('form', { class: 'stack', novalidate: true }, field, btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = input.value.trim();
    if (v.length < 2) { setFieldError(field, input, err, O.nameInvalid); return; }
    setBusy(btn, true, t.common.saving);
    try {
      await rpc('set_my_profile', { p_full_name: v });
      await ctx.reloadSession();
      location.hash = '#/welcome/consent';
    } catch (ex) { setFieldError(field, input, err, errorText(ex)); setBusy(btn, false); }
  });
  render(h('main', { class: 'page' }, h('div', { class: 'stack stack--lg' },
    h('img', { class: 'logo', src: 'assets/logo.svg', alt: t.a11y.logo }),
    h('div', { class: 'stack stack--sm' }, h('h1', {}, O.nameTitle), h('p', { class: 'text-secondary' }, O.nameBody)),
    form)));
}

function viewConsent() {
  const C = t.consent;
  const box = h('input', { type: 'checkbox', id: 'consent-ok' });
  const accept = h('button', { class: 'btn btn--primary btn--block', type: 'button', disabled: true }, C.accept);
  const decline = h('button', { class: 'btn btn--plain btn--block', type: 'button' }, C.decline);
  box.addEventListener('change', () => { accept.disabled = !box.checked; });
  accept.addEventListener('click', async () => {
    setBusy(accept, true, t.common.saving);
    try {
      await rpc('accept_policy', { p_purposes: ['transport', 'location_sharing', 'notifications'], p_policy_version: POLICY_VERSION });
      await ctx.reloadSession();
      location.hash = '#/parent';
    } catch (ex) { toast(errorText(ex), { danger: true }); setBusy(accept, false); }
  });
  decline.addEventListener('click', async () => {
    const sh = sheetDialog(C.declineTitle, { closeLabel: t.common.close });
    const backBtn = h('button', { class: 'btn btn--primary btn--block', type: 'button' }, C.declineBack);
    const out = h('button', { class: 'btn btn--danger-plain btn--block', type: 'button' }, C.declineSignOut);
    backBtn.addEventListener('click', sh.close);
    out.addEventListener('click', () => { sh.close(); ctx.signOut(); });
    sh.body.append(h('div', { class: 'stack' }, h('p', {}, C.declineBody), h('div', { class: 'btn-stack' }, backBtn, out)));
    sh.open();
  });
  render(
    compactTopbar(C.title),
    h('main', { class: 'page' }, h('div', { class: 'stack' },
      h('p', { class: 'text-callout' }, C.intro),
      ...consentCards(),
      h('div', { class: 'card stack stack--md' },
        h('label', { class: 'check', for: 'consent-ok' }, box, h('span', {}, C.checkbox)),
        accept, decline))));
}

// -------------------------------------------------------------- link a child

function formatCode(d) {
  return d.length > 4 ? `${d.slice(0, 4)} ${d.slice(4, 8)}` : d;
}

function viewLink(prefill = '') {
  const L = P.link;
  const input = h('input', {
    class: 'input input--ltr', id: 'link-code', inputmode: 'numeric', autocomplete: 'off', dir: 'ltr', maxlength: 12,
    placeholder: L.codePlaceholder, 'aria-describedby': 'link-hint link-err', 'data-autofocus': true,
  });
  input.value = formatCode(digitsOnly(prefill).slice(0, 8));
  const err = h('p', { class: 'field__error', id: 'link-err', hidden: true });
  const field = h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'link-code' }, L.codeLabel), input,
    h('p', { class: 'field__hint', id: 'link-hint' }, L.codeHint), err);
  input.addEventListener('input', () => {
    const d = digitsOnly(input.value).slice(0, 8);
    const f = formatCode(d);
    if (f !== input.value) input.value = f;
    if (field.classList.contains('field--error')) setFieldError(field, input, err, null);
  });
  const btn = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, L.check);
  const form = h('form', { class: 'stack', novalidate: true }, field, btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = digitsOnly(input.value);
    if (code.length !== 8) { setFieldError(field, input, err, A.link.codeIncomplete); input.focus(); return; }
    setBusy(btn, true, L.checking);
    try {
      const p = await rpc('preview_invite', { p_code: code });
      if (!p.ok) { setFieldError(field, input, err, L.codeInvalid); setBusy(btn, false); input.focus(); return; }
      viewLinkConfirm(code, p);
    } catch (ex) {
      setFieldError(field, input, err, ex instanceof ApiError && ex.code === 'rate_limited' ? L.codeTooMany : errorText(ex));
      setBusy(btn, false);
    }
  });
  render(compactTopbar(L.title, { back: '#/parent' }),
    h('main', { class: 'page' }, h('div', { class: 'stack stack--lg' },
      h('p', { class: 'text-callout' }, L.intro),
      form,
      h('hr', { class: 'divider' }),
      h('section', { class: 'card stack stack--xs' },
        h('h2', { class: 'text-headline' }, L.noCodeTitle),
        h('p', { class: 'text-subhead text-secondary' }, L.noCodeBody),
        h('a', { class: 'btn btn--secondary', href: '#/parent/request' }, L.noCodeCta)))));
}

/** «طلب إضافة طالب» (ux.md §4.6): the company reviews it; nothing is linked until it approves. */
function viewRequest() {
  const R = P.request;
  let company = null;
  let relation = null;
  const mk = (id, label, control, { hint = null, optional = false } = {}) => {
    control.id = id;
    const err = h('p', { class: 'field__error', id: `${id}-err`, hidden: true });
    const hintEl = hint ? h('p', { class: 'field__hint', id: `${id}-hint` }, hint) : null;
    control.setAttribute('aria-describedby', [hintEl && `${id}-hint`, `${id}-err`].filter(Boolean).join(' '));
    const el = h('div', { class: 'field' }, h('label', { class: 'field__label', for: id }, label,
      optional ? h('span', { class: 'field__optional' }, ` ${t.common.optional}`) : null), control, hintEl, err);
    return { el, control, err: (text) => setFieldError(el, control, err, text) };
  };
  const q = mk('req-company', R.companyLabel, h('input', { class: 'input', type: 'search', autocomplete: 'off', placeholder: R.companyPlaceholder, maxlength: 60 }));
  const results = h('div', { 'aria-live': 'polite' });
  const name = mk('req-name', R.nameLabel, h('input', { class: 'input', autocomplete: 'off', placeholder: R.namePlaceholder, maxlength: 80 }));
  const school = mk('req-school', R.schoolLabel, h('input', { class: 'input', autocomplete: 'off', maxlength: 120 }));
  const district = mk('req-district', R.districtLabel, h('input', { class: 'input', autocomplete: 'off', maxlength: 80 }), { hint: R.districtHint, optional: true });
  const note = mk('req-note', R.noteLabel, h('textarea', { class: 'textarea', rows: 2, maxlength: 300 }), { optional: true });
  const relErr = h('p', { class: 'field__error', role: 'alert', hidden: true });
  const relField = h('div', { class: 'field' }, h('p', { class: 'field__label' }, A.link.relationLabel),
    h('div', { class: 'cluster' }, ...chipsWrap([
      { value: 'father', label: t.common.relations.father }, { value: 'mother', label: t.common.relations.mother },
      { value: 'guardian', label: t.common.parent }, { value: 'other', label: t.common.relations.other },
    ], (v) => { relation = v; relField.classList.remove('field--error'); relErr.hidden = true; })),
    relErr);

  const pick = (c) => {
    company = c;
    q.control.value = c.city ? `${c.name} · ${c.city}` : c.name;
    q.err(null);
    clear(results);
  };
  let timer = 0;
  let seq = 0;
  q.control.addEventListener('input', () => {
    company = null;
    clearTimeout(timer);
    const v = q.control.value.trim();
    if (v.length < 2) { clear(results); return; }
    timer = setTimeout(async () => {
      const mine = ++seq;
      let list = [];
      try { list = await rpc('request_companies', { p_q: v }); } catch (ex) { if (mine === seq) clear(results).append(h('p', { class: 'text-footnote text-danger' }, errorText(ex))); return; }
      if (mine !== seq) return;
      clear(results).append(list.length
        ? listGroup({ rows: list.map((c) => listRow({ iconName: 'i-bus', title: c.name, subtitle: c.city || null, chevron: false, onclick: () => pick(c) })) })
        : h('p', { class: 'text-footnote text-secondary' }, R.companyNone));
    }, 300);
  });

  const btn = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, R.submit);
  const form = h('form', { class: 'stack', novalidate: true }, q.el, results, name.el, school.el, district.el, relField, note.el, btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    let bad = null;
    if (!company) { q.err(R.companyNone); bad ||= q.control; }
    if (name.control.value.trim().length < 2) { name.err(R.namePlaceholder); bad ||= name.control; }
    if (school.control.value.trim().length < 2) { school.err(R.schoolLabel); bad ||= school.control; }
    if (!relation) { relField.classList.add('field--error'); clear(relErr).append(icon('i-alert'), h('span', {}, A.link.relationRequired)); relErr.hidden = false; }
    if (bad || !relation) { bad?.focus(); return; }
    setBusy(btn, true, t.common.saving);
    try {
      await rpc('request_child', {
        p_company: company.id, p_full_name: name.control.value.trim(), p_school_name: school.control.value.trim(),
        p_district: district.control.value.trim() || null, p_note: note.control.value.trim() || null, p_relation: relation,
      });
      toast(R.sent);
      location.hash = '#/parent';
    } catch (ex) {
      setBusy(btn, false);
      toast(errorText(ex), { danger: true });
    }
  });
  render(compactTopbar(R.title, { back: '#/parent/link' }),
    h('main', { class: 'page' }, h('div', { class: 'stack stack--lg' }, h('p', { class: 'text-callout' }, R.intro), form)));
}

function viewLinkConfirm(code, p) {
  const L = P.link;
  if (p.already_linked) {
    toast(fill(L.alreadyLinked, { name: firstName(p.student_name) }));
    location.hash = '#/parent';
    return;
  }
  let relation = null;
  const relErr = h('p', { class: 'field__error', role: 'alert', hidden: true });
  const relField = h('div', { class: 'field' }, h('p', { class: 'field__label' }, A.link.relationLabel),
    h('div', { class: 'cluster' }, ...chipsWrap([
      { value: 'father', label: t.common.relations.father }, { value: 'mother', label: t.common.relations.mother },
      { value: 'guardian', label: t.common.parent }, { value: 'other', label: t.common.relations.other },
    ], (v) => { relation = v; relField.classList.remove('field--error'); relErr.hidden = true; })),
    relErr);
  const yes = h('button', { class: 'btn btn--primary btn--block', type: 'button' }, L.confirmYes);
  const no = h('button', { class: 'btn btn--plain btn--block', type: 'button' }, L.confirmNo);
  no.addEventListener('click', () => viewLink(''));
  yes.addEventListener('click', async () => {
    if (!relation) { relField.classList.add('field--error'); clear(relErr).append(icon('i-alert'), h('span', {}, A.link.relationRequired)); relErr.hidden = false; return; }
    setBusy(yes, true, L.checking);
    try {
      const r = await rpc('claim_invite', { p_code: code, p_relation: relation });
      if (!r.ok) {
        if (r.error === 'already_linked') { toast(fill(L.alreadyLinked, { name: firstName(p.student_name) })); location.hash = '#/parent'; return; }
        toast(L.codeInvalid, { danger: true });
        viewLink('');
        return;
      }
      await ctx.reloadSession();
      cache.children = null;
      const kids = await loadChildren().catch(() => []);
      const first = kids.length === 1;
      const kid = kids.find((x) => x.id === r.student_id);
      const name = firstName(p.student_name);
      // shown on top of Home once it has rendered (render() closes open dialogs)
      afterHome = () => {
        const go = h('a', { class: 'btn btn--primary btn--block', href: `#/parent/receivers/${r.student_id}` }, L.successNextCta);
        const later = h('button', { class: 'btn btn--plain btn--block', type: 'button' }, L.successLater);
        const sh = successSheet({ title: fill(L.success, { name }), text: fill(L.successNext, { name }), actions: [go, later] });
        later.addEventListener('click', sh.close);
        // first child only: the medical-note consent (§4.7), then notifications (§4.8) — ux.md §16 #18
        if (first && kid) {
          sh.dlg.addEventListener('close', () => {
            if (location.hash !== '#/parent') return;
            if (kid.medical_consent) { notifyPrompt(); return; }   // another guardian already agreed
            const m = medicalSheet(kid, { after: () => {} });
            m.dlg.addEventListener('close', () => { if (location.hash === '#/parent') notifyPrompt(); });
          });
        }
      };
      location.hash = '#/parent';
    } catch (ex) {
      toast(errorText(ex), { danger: true });
      setBusy(yes, false);
    }
  });
  render(compactTopbar(L.title, { back: '#/parent/link' }),
    h('main', { class: 'page' }, h('div', { class: 'stack stack--lg' },
      h('div', { class: 'stack stack--xs' }, h('h1', { class: 'text-title-2' }, L.confirmTitle), h('p', { class: 'text-secondary' }, L.confirmBody)),
      listGroup({ rows: [
        listRow({ iconName: 'i-child', title: L.confirmStudent, subtitle: p.student_name }),
        listRow({ iconName: 'i-school', title: L.confirmSchool, subtitle: p.school_name || '—' }),
        listRow({ iconName: 'i-bus', title: L.confirmCompany, subtitle: p.company_name }),
      ] }),
      relField,
      h('div', { class: 'btn-stack' }, yes, no))));
}

// ------------------------------------------------------------------- router

function renderFail(ex, retry, back) {
  if (ex instanceof ApiError && ex.code === 'session_expired') { ctx.expired(); return; }
  render(compactTopbar('', { back }), h('main', { class: 'page' }, errorCard(ex, retry)));
}

/** Handles '/parent…', '/onboarding' and '/welcome/…'. Returns false if the path is not a parent path. */
export async function routeParent(path) {
  const parts = path.split('/').filter(Boolean);
  if (!['parent', 'onboarding', 'welcome', 'pay'].includes(parts[0])) return false;
  let s = ctx.session();
  if (!s) {
    render(spinnerPage());
    try { s = await ctx.reloadSession(); } catch (ex) { renderFail(ex, () => routeParent(path), '#/home'); return true; }
  }
  // first run: name, then consent (ux.md §4.3, §4.4); policy changes bring the consent back
  if (!s.full_name) { if (path !== '/welcome/name') { location.hash = '#/welcome/name'; return true; } viewName(); return true; }
  if (s.policy_version !== POLICY_VERSION) { if (path !== '/welcome/consent') { location.hash = '#/welcome/consent'; return true; } viewConsent(); return true; }
  if (parts[0] === 'pay') {
    // back from Tap (or the demo stand-in); needs a guardian session like every parent screen
    if (parts[1] === 'return') return viewPayReturn(), true;
    if (parts[1] === 'demo-tap') return viewDemoTap(), true;
    location.hash = '#/parent/payments';
    return true;
  }
  if (parts[0] !== 'parent') { location.hash = '#/parent'; return true; }

  const [, screen, id] = parts;
  switch (screen) {
    case undefined: return viewHome(), true;
    case 'child': return viewChild(id), true;
    case 'track': return viewTrack(id), true;
    case 'absence': return viewAbsence(id), true;
    case 'history': return viewHistory(id), true;
    case 'receivers': return viewReceivers(id), true;
    case 'notifications': return viewNotifications(), true;
    case 'payments': return viewPayments(), true;
    case 'invoice': return viewInvoice(id), true;
    case 'settings': return viewSettings(), true;
    case 'messages': return (id ? viewThread(id, parts[3] ? decodeURIComponent(parts[3]) : null) : viewMessages()), true;
    case 'privacy': return viewPrivacy(), true;
    case 'delete-account': return viewDeleteAccount(), true;
    case 'link': return viewLink(id || ''), true;
    case 'request': return viewRequest(), true;
    default: location.hash = '#/parent'; return true;
  }
}

export function resetParentCache() {
  cache.children = null;
  cache.unread = 0;
}

export { backButton, fillNodes };
