// Driver and attendant screens (docs/ux.md §3.3, §3.4, §6, §7, §8, §12 undo).
// Every crew record goes through the offline queue (queue.js) and sync_trip_events, so online and
// offline use one path; the server re-checks everything (R-80..R-83). Text only via textContent (R-90).
import { t, fill, seconds, stopsLeft, unsynced, students as studentsCount } from './copy.js';
import { h, clear, formatTime, digitsOnly, riyadhToday } from './util.js';
import { ApiError } from './supabase.js';
import {
  icon, toast, actionToast, errorText, setBusy, compactTopbar, render, spinnerPage, errorCard, emptyState,
  listGroup, listRow, segmented, confirmDialog, sheetDialog, relationLabel, tripName, skeletonCard,
} from './ui.js';
import * as Q from './queue.js';

const C = t.crew;
const D = t.driver;
const AT = t.attendant;
const AC = t.added.crew;
const EMERGENCY_NUMBER = '911'; // config value; the owner confirms the number (ux.md §6 D6)
const UNDO_SECONDS = 10;        // must match the server's undo window (notifications.deliver_after)
const MOVING_KMH = 10;          // recording is locked above this speed when the speed is known
const RUNNING = ['in_progress', 'blocked'];

let ctx = null;
/** ctx: { backend, session(), homesOf(), signOut(), expired() } from app.js */
export function initCrew(c) {
  ctx = c;
  purgeStaleCache();
  window.addEventListener('online', () => { flush(); paintPills(); });
  window.addEventListener('offline', paintPills);
  Q.onQueueChange(() => { refreshPending(); });
  setInterval(() => { if (navigator.onLine && sync.pending + sync.positions > 0) flush(); }, 20_000);
  refreshPending();
}

// ------------------------------------------------------------------ lifecycle
const leaveFns = [];
function onLeave(fn) { leaveFns.push(fn); }
/** Called by the router before every screen change. */
export function leaveCrew() {
  while (leaveFns.length) {
    try { leaveFns.pop()(); } catch { /* keep leaving */ }
  }
  S = null;
}

/** Sign-out: send what can be sent, then forget the trip data on this phone (R-85). */
export async function resetCrew() {
  try { if (navigator.onLine) await Promise.race([flush(), new Promise((r) => setTimeout(r, 3000))]); } catch { /* best effort */ }
  await Q.clearQueue().catch(() => {});
}

export async function routeCrew(path) {
  if (path !== '/crew' && !path.startsWith('/crew/')) return false;
  if (!ctx.session()) {
    try { await ctx.reloadSession(); } catch (ex) { render(h('main', { class: 'page' }, errorCard(ex, () => routeCrew(path)))); return true; }
  }
  if (!ctx.homesOf(ctx.session()).includes('crew')) { location.hash = '#/home'; return true; }
  const [, , kind, id] = path.split('/');
  if (kind === 'trip' && id) viewTrip(id); else viewTrips();
  return true;
}

const vibrate = (p) => { try { navigator.vibrate?.(p); } catch { /* not supported */ } };

// ----------------------------------------------------------------- local cache
// Roster and trip list from the last sync, for offline use. Cleared at trip end and sign-out
// (keys start with "busna" so clearLocalAppData() removes them).
const cacheKey = (k) => `busna.crew.${k}`;
function saveCache(k, data) {
  try { localStorage.setItem(cacheKey(k), JSON.stringify({ saved_at: new Date().toISOString(), data })); } catch { /* full */ }
}
function readCache(k) {
  try { return JSON.parse(localStorage.getItem(cacheKey(k))); } catch { return null; }
}
function dropCache(k) { try { localStorage.removeItem(cacheKey(k)); } catch { /* ignore */ } }

/**
 * N-3 / R-85: rosters hold children's names, stops and guardian phones. Keep them only for today
 * (Riyadh): every busna.crew.* entry whose saved_at is not today is dropped when the crew screens
 * start, and a trip's roster is dropped once today's list no longer shows that trip open (ended, resolved by
 * the owner, canceled, or given to other crew).
 */
function purgeStaleCache(runningTripIds = null) {
  const today = riyadhToday();
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('busna.crew.')) continue;
      let entry = null;
      try { entry = JSON.parse(localStorage.getItem(key)); } catch { /* unreadable: drop */ }
      const savedDay = entry?.saved_at ? riyadhToday(new Date(entry.saved_at)) : null;
      const rosterTrip = key.startsWith('busna.crew.roster.') ? key.slice('busna.crew.roster.'.length) : null;
      if (savedDay !== today || (runningTripIds && rosterTrip && !runningTripIds.has(rosterTrip))) {
        localStorage.removeItem(key);
      }
    }
  } catch { /* storage unavailable */ }
}

// ------------------------------------------------------------------------ sync
const sync = { sending: false, failed: false, pending: 0, positions: 0, results: new Map(), inFlight: new Set() };
const awaiting = new Set();
const syncListeners = new Set();
let flushP = null;

async function refreshPending() {
  const all = await Q.allEvents();
  sync.pending = all.filter((e) => e.kind !== 'position').length;
  sync.positions = all.length - sync.pending;
  paintPills();
  return all;
}

const wire = (e) => ({ client_event_id: e.client_event_id, trip_id: e.trip_id, kind: e.kind, client_ts: e.client_ts, payload: e.payload });
// results that are answers, not rejections
const ANSWERS = new Set(['child_onboard', 'bus_check_required']);

function flush() {
  if (!flushP) flushP = doFlush().finally(() => { flushP = null; });
  return flushP;
}

async function doFlush() {
  const rejected = [];
  let all = await Q.allEvents();
  while (all.length && navigator.onLine && ctx) {
    const batch = all.slice(0, 100);
    sync.sending = true;
    batch.forEach((e) => sync.inFlight.add(e.client_event_id));
    paintPills();
    let res;
    try {
      res = await ctx.backend.rpc('sync_trip_events', { p_events: batch.map(wire) });
    } catch (ex) {
      sync.failed = true; // network, rate limit, session: keep everything and try again later
      batch.forEach((e) => sync.inFlight.delete(e.client_event_id));
      if (ex instanceof ApiError && ex.code === 'session_expired') ctx.expired();
      break;
    }
    sync.failed = false;
    batch.forEach((e, i) => {
      const r = res[i] || {};
      sync.results.set(e.client_event_id, r);
      if (!r.ok && !ANSWERS.has(r.error) && e.kind !== 'position' && !awaiting.has(e.client_event_id)) rejected.push({ e, r });
    });
    await Q.removeEvents(batch.map((e) => e.client_event_id));
    batch.forEach((e) => sync.inFlight.delete(e.client_event_id));
    all = await Q.allEvents();
  }
  sync.sending = false;
  await refreshPending();
  if (rejected.length) {
    toast(rejected.length === 1 ? errorText(rejected[0].r.error) : t.errors.syncRejected, { danger: true });
  }
  syncListeners.forEach((cb) => cb());
}

/** Queue a record and (when online) send it now. Returns { ev, result } or { ev, queued: true }. */
async function submit(kind, tripId, payload = {}, meta = {}) {
  const ev = await Q.addEvent({ client_event_id: Q.newEventId(), trip_id: tripId, kind, payload, meta });
  if (!navigator.onLine) return { ev, queued: true };
  awaiting.add(ev.client_event_id);
  try {
    await flush();
    if (!sync.results.has(ev.client_event_id) && navigator.onLine) await flush(); // queued behind a running send
  } finally {
    awaiting.delete(ev.client_event_id);
  }
  const result = sync.results.get(ev.client_event_id);
  return result ? { ev, result } : { ev, queued: true };
}

// ------------------------------------------------------------------- sync pill
function syncPill({ compact = false } = {}) {
  const pill = h('button', { class: 'sync-pill', type: 'button', 'data-sync-pill': '', 'data-compact': compact || null });
  pill.addEventListener('click', () => {
    if (sync.failed && sync.pending) toast(C.syncFailed, { danger: true });
    else toast(unsynced(sync.pending), { iconName: sync.pending ? (navigator.onLine ? 'i-refresh' : 'i-wifi-off') : null });
    if (navigator.onLine) flush();
  });
  paintPill(pill);
  return pill;
}

function paintPill(pill) {
  let cls = 'sync-pill';
  let name = 'i-check';
  let text = C.syncAllSaved;
  if (!navigator.onLine) {
    cls += ' sync-pill--offline';
    name = 'i-wifi-off';
    text = sync.pending ? fill(AC.syncWaiting, { n: sync.pending }) : C.syncOffline;
  } else if (sync.sending) {
    cls += ' sync-pill--syncing';
    name = 'i-refresh';
    text = C.syncSending;
  } else if (sync.pending) {
    cls += ' sync-pill--offline';
    name = 'i-refresh';
    text = fill(AC.syncWaiting, { n: sync.pending });
  }
  if (pill.hasAttribute('data-compact')) cls += ' sync-pill--compact';
  pill.className = cls;
  pill.setAttribute('aria-label', fill(t.a11y.syncState, { state: text }));
  // compact (driver bar, next to the emergency button): the icon, plus the count while waiting
  const shown = pill.hasAttribute('data-compact') ? (sync.pending ? String(sync.pending) : null) : text;
  clear(pill).append(icon(name));
  if (shown) pill.append(h('span', { 'aria-hidden': 'true' }, shown));
  if (!shown) pill.title = text;
}

function paintPills() { document.querySelectorAll('[data-sync-pill]').forEach(paintPill); }

// --------------------------------------------------------------- layout helpers
/** A line of text led by a small icon that stays on the first line (design .icon-line). */
function iconLine(cls, iconName, ...text) {
  return h('p', { class: `icon-line ${cls}` }, icon(iconName, 'icon--sm'), h('span', {}, ...text));
}

/** Bigger crew targets (ux.md §6): .btn--lg 56 px, main action .btn--xl 64 px. */
function big(el, px = 64) {
  el.classList.add(px >= 64 ? 'btn--xl' : 'btn--lg');
  return el;
}

/** Main action fixed at the bottom of the screen (thumb zone). render() sets body.has-action-bar,
 *  which pads the page and lifts the toasts above the bar. */
function bottomBar(...children) {
  return h('div', { class: 'action-bar', 'data-crew-bar': '' }, h('div', { class: 'action-bar__inner' }, ...children.filter(Boolean)));
}

function statusChip(cls, iconName, text) {
  return h('span', { class: `status ${cls}` }, iconName === 'dot' ? h('span', { class: 'status__dot' }) : icon(iconName), text);
}

function tripStatusChip(status) {
  if (status === 'planned') return statusChip('status--scheduled', 'i-calendar', C.tripStatusPlanned);
  if (status === 'completed') return statusChip('status--done', 'i-check', C.tripStatusEnded);
  if (status === 'blocked') return statusChip('status--attention', 'i-alert', t.added.owner.tripStatus.blocked || C.tripStatusRunning);
  return statusChip('status--running', 'dot', C.tripStatusRunning);
}

function menuButton() {
  const b = h('button', { class: 'topbar__btn', type: 'button', 'aria-label': t.a11y.menu }, icon('i-settings'));
  b.addEventListener('click', () => {
    const s = sheetDialog(AC.menuTitle, { closeLabel: t.common.close });
    const rows = [];
    if (ctx.homesOf(ctx.session() || {}).length > 1) {
      rows.push(listRow({ iconName: 'i-users', title: t.parent.settings.switchRole, onclick: () => { s.close(); location.hash = '#/switch-role'; } }));
    }
    rows.push(listRow({ iconName: 'i-logout', iconTone: 'danger', danger: true, title: t.parent.settings.signOut, chevron: false,
      onclick: () => { s.close(); ctx.signOut(); } }));
    s.body.append(listGroup({ rows }));
    s.open();
  });
  return b;
}

// =========================================================== D1 / A1 trips today
async function viewTrips() {
  const top = compactTopbar(C.tripsTitle, { trail: [menuButton()] });
  render(top, h('main', { class: 'page', 'data-crew': '' }, h('div', { class: 'stack' }, skeletonCard(), skeletonCard())));
  let trips;
  let savedAt = null;
  try {
    trips = await ctx.backend.rpc('my_trips_today');
    saveCache('trips', trips);
    // a roster stays only while today's list still shows its trip open (not ended, canceled or moved)
    purgeStaleCache(new Set(trips.filter((x) => x.status !== 'completed').map((x) => x.trip_id)));
  } catch (ex) {
    if (ex instanceof ApiError && ex.code === 'session_expired') { ctx.expired(); return; }
    const c = readCache('trips');
    if (ex instanceof ApiError && ex.code === 'network' && c) {
      trips = c.data;
      savedAt = c.saved_at;
    } else {
      render(top, h('main', { class: 'page', 'data-crew': '' }, errorCard(ex, viewTrips)));
      return;
    }
  }
  const next = trips.find((x) => x.status !== 'completed');
  const body = trips.length
    ? trips.map((trip) => tripCard(trip, trip === next))
    : [emptyState({ iconName: 'i-bus', title: C.tripsEmpty })];
  render(top, h('main', { class: 'page', 'data-crew': '' },
    h('div', { class: 'stack' },
      savedAt ? h('p', { class: 'text-footnote text-secondary' }, fill(t.common.lastUpdated, { time: formatTime(savedAt) })) : null,
      ...body)));
}

function tripCard(trip, isNext) {
  const driver = trip.my_role === 'driver';
  const title = fill(C.tripRow, { trip: tripName(trip.direction), route: trip.route_name });
  const when = trip.started_at && trip.status !== 'planned' ? trip.started_at : trip.scheduled_at;
  const href = `#/crew/trip/${encodeURIComponent(trip.trip_id)}`;
  const lines = h('div', { class: 'stack stack--xs' },
    when ? iconLine('text-callout', 'i-clock', fill(t.common.at, { time: formatTime(when) })) : null,
    iconLine('text-callout', 'i-bus', fill(C.busLabel, { bus: trip.bus_label || trip.bus_plate || '' })),
    RUNNING.includes(trip.status) ? iconLine('text-callout', 'i-users', fill(C.countOnBoard, { n: trip.counts?.boarded ?? 0 })) : null);

  let action = null;
  let note = null;
  if (isNext) {
    if (driver && trip.status === 'planned') {
      // the server's window: 60 minutes before the scheduled time (same rule as start_trip)
      const opensAt = trip.start_opens_at || (trip.scheduled_at ? new Date(Date.parse(trip.scheduled_at) - 3600e3).toISOString() : null);
      const early = opensAt && Date.now() < Date.parse(opensAt);
      const btn = big(h('button', { class: 'btn btn--primary btn--block', type: 'button' }, icon('i-play'), h('span', {}, D.today.start)));
      if (early) {
        btn.disabled = true;
        note = h('p', { class: 'text-subhead text-secondary text-center' }, fill(D.today.notTimeYet, { time: formatTime(trip.scheduled_at) }));
      } else {
        btn.addEventListener('click', () => openStartSheet(trip));
      }
      action = btn;
    } else if (driver) {
      action = big(h('a', { class: 'btn btn--primary btn--block', href }, D.today.resume));
    } else {
      action = big(h('a', { class: 'btn btn--primary btn--block', href }, AT.today.open));
      if (trip.status === 'planned') note = h('p', { class: 'text-subhead text-secondary text-center' }, AT.today.waitingDriver);
    }
  }
  const head = h('div', { class: 'row row--between' }, h('h2', { class: 'card__title' }, title), tripStatusChip(trip.status));
  if (!isNext) {
    const card = h('a', { class: 'card card--interactive stack stack--sm', href }, head, lines);
    return card;
  }
  return h('section', { class: 'card card--lg stack stack--md' }, head, lines, action, note);
}

// ================================================================= D2 start sheet
function openStartSheet(trip, onStarted = null) {
  const s = sheetDialog(fill(D.start.title, { trip: tripName(trip.direction) }));
  const locRow = h('li', {});
  const paintLoc = (state) => {
    clear(locRow);
    if (state === 'ok') {
      locRow.append(listRow({ iconName: 'i-check', title: D.start.checkLocation }));
    } else if (state === 'off') {
      const retry = h('button', { class: 'btn btn--secondary btn--sm', type: 'button' }, t.common.retry);
      retry.addEventListener('click', check);
      locRow.append(listRow({ iconName: 'i-locate', iconTone: 'warning', title: D.start.checkLocationOff, trailing: retry }));
    } else {
      locRow.append(listRow({ iconName: 'i-locate', title: t.common.loading }));
    }
  };
  const check = () => {
    paintLoc('checking');
    if (!navigator.geolocation) { paintLoc('off'); return; }
    navigator.geolocation.getCurrentPosition(() => paintLoc('ok'), () => paintLoc('off'), { timeout: 8000, maximumAge: 60_000 });
  };
  check();
  const list = h('section', { class: 'list-group' }, h('ul', { class: 'list' }, locRow,
    h('li', {}, listRow({ iconName: 'i-phone', title: D.start.keepOpen })),
    h('li', {}, listRow({ iconName: 'i-info', title: D.start.charge }))));
  const go = big(h('button', { class: 'btn btn--primary btn--block', type: 'button' }, D.start.confirm));
  go.addEventListener('click', async () => {
    setBusy(go, true, D.start.starting);
    const res = await submit('start', trip.trip_id, {}, {});
    if (res.result && !res.result.ok) {
      setBusy(go, false);
      toast(errorText(res.result.error), { danger: true });
      return;
    }
    vibrate(20);
    toast(res.result?.already ? D.start.alreadyStarted : D.start.started);
    s.close();
    if (onStarted) onStarted(); else location.hash = `#/crew/trip/${encodeURIComponent(trip.trip_id)}`;
  });
  s.body.append(h('div', { class: 'stack stack--lg' },
    h('p', { class: 'text-callout text-secondary' }, fill(D.start.body, { route: trip.route_name, bus: trip.bus_label || trip.bus_plate || '' })),
    list, go));
  s.open();
}

// ==================================================================== trip state
let S = null; // current trip screen

/** Apply queued (not yet sent) records to a roster so the screen shows what the crew did. */
function applyLocal(roster, events) {
  for (const e of events) {
    if (e.trip_id !== roster.trip_id) continue;
    const st = roster.students.find((x) => x.student_id === e.payload?.student_id);
    switch (e.kind) {
      case 'start':
        if (roster.status === 'planned') Object.assign(roster, { status: 'in_progress', started_at: e.client_ts });
        break;
      case 'board':
        if (st && st.status !== 'dropped') Object.assign(st, { status: 'boarded', boarded_at: e.client_ts });
        break;
      case 'drop':
        if (st && st.status === 'boarded') Object.assign(st, { status: 'dropped', dropped_at: e.client_ts, handed_to_name: e.meta?.receiver || null, handed_at: e.client_ts });
        break;
      case 'not_boarded':
        if (st && st.status === 'expected') st.status = 'no_show';
        break;
      case 'handover_problem':
        if (st) st.handover_problem = e.payload.problem;
        break;
      case 'end':
        if (e.payload?.bus_checked === true && !roster.students.some((x) => x.status === 'boarded')) roster.status = 'completed';
        break;
      default:
    }
  }
  return roster;
}

async function loadRoster(tripId) {
  let roster = null;
  if (navigator.onLine) {
    try {
      await flush();
      roster = await ctx.backend.rpc('trip_roster', { p_trip: tripId });
      saveCache(`roster.${tripId}`, roster);
    } catch (ex) {
      if (!(ex instanceof ApiError && ex.code === 'network')) throw ex;
    }
  }
  if (!roster) {
    roster = readCache(`roster.${tripId}`)?.data;
    if (!roster) throw new ApiError('network');
  }
  return applyLocal(structuredClone(roster), await Q.allEvents());
}

const isRunning = () => S && RUNNING.includes(S.roster.status);
const student = (id) => S.roster.students.find((x) => x.student_id === id);

/** Stops in driving order. Way to school: home stops, then the school. Way home: the school first. */
function buildStops(roster) {
  const byStop = new Map();
  for (const st of roster.students) {
    const key = st.stop_id || 'none';
    if (!byStop.has(key)) byStop.set(key, { key, name: st.stop_name || AC.noStop, seq: st.stop_seq ?? 999, lat: st.stop_lat, lng: st.stop_lng, students: [] });
    byStop.get(key).students.push(st);
  }
  const homes = [...byStop.values()].sort((a, b) => a.seq - b.seq);
  const school = { key: 'school', name: roster.school?.name || D.trip.school, school: true, students: roster.students.slice() };
  return roster.direction === 'to_home' ? [school, ...homes] : [...homes, school];
}

/** Does this child still need something at this stop? */
function pendingAt(stop, st, direction) {
  if (direction === 'to_school') return stop.school ? st.status === 'boarded' : st.status === 'expected';
  if (stop.school) return st.status === 'expected';
  return st.status === 'boarded' && !st.handover_problem;
}
const stopPending = (stop, dir) => stop.students.filter((st) => pendingAt(stop, st, dir));

function readPos(tripId, stops, dir) {
  const saved = readCache(`pos.${tripId}`)?.data;
  if (saved && Number.isInteger(saved.idx)) return { idx: Math.min(saved.idx, stops.length), arrived: !!saved.arrived };
  const first = stops.findIndex((s) => stopPending(s, dir).length > 0);
  return { idx: first < 0 ? stops.length : first, arrived: false };
}
const savePos = () => saveCache(`pos.${S.tripId}`, S.pos);

// ======================================================================= trip screen
async function viewTrip(tripId) {
  render(compactTopbar(t.common.trip, { back: '#/crew' }), spinnerPage());
  let roster;
  try {
    roster = await loadRoster(tripId);
  } catch (ex) {
    if (ex instanceof ApiError && ex.code === 'session_expired') { ctx.expired(); return; }
    render(compactTopbar(t.common.trip, { back: '#/crew' }), h('main', { class: 'page', 'data-crew': '' }, errorCard(ex, () => viewTrip(tripId))));
    return;
  }
  S = { tripId, roster, role: roster.my_role, filter: null, query: '', moving: false, blocked: null, geo: null };
  // keep both phones in step (the attendant records, the driver sees it) without disturbing open sheets
  const poll = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 15_000);
  onLeave(() => clearInterval(poll));
  const onSync = () => refresh();
  syncListeners.add(onSync);
  onLeave(() => syncListeners.delete(onSync));
  const onNet = () => { if (S) paint(); };
  window.addEventListener('online', onNet);
  window.addEventListener('offline', onNet);
  onLeave(() => { window.removeEventListener('online', onNet); window.removeEventListener('offline', onNet); });
  const onClose = () => { setTimeout(() => { if (S?.dirty && !document.querySelector('dialog[open]')) paint(); }, 0); };
  document.addEventListener('close', onClose, true);
  onLeave(() => document.removeEventListener('close', onClose, true));
  if (S.role === 'driver') startDriverServices();
  paint(true);
}

/** Re-read the roster and repaint, unless the crew is in the middle of something. */
async function refresh({ force = false } = {}) {
  if (!S) return;
  const id = S.tripId;
  let roster;
  try { roster = await loadRoster(id); } catch { return; }
  if (!S || S.tripId !== id) return;
  const changed = JSON.stringify(roster) !== JSON.stringify(S.roster);
  S.roster = roster;
  if (!changed && !force) return;
  if (document.querySelector('dialog[open]') || document.activeElement?.matches?.('input')) { S.dirty = true; return; }
  paint();
}

/** Repaint now, or once the open sheet closes (render() closes dialogs). */
function repaintSoon() {
  if (document.querySelector('dialog[open]')) S.dirty = true; else paint();
}

/** Full repaint of the current trip screen (keeps scroll position on updates). */
function paint(first = false) {
  if (!S) return;
  const y = window.scrollY;
  S.dirty = false;
  if (S.role === 'attendant') paintRoster(); else paintDriver();
  if (!first) window.scrollTo(0, y);
}

function tripTitle() {
  return tripName(S.roster.direction);
}

function emergencyButton() {
  const b = h('button', { class: 'btn btn--danger-soft btn--sm', type: 'button', 'aria-label': t.a11y.emergency },
    icon('i-alert'), h('span', {}, C.emergency.button));
  b.addEventListener('click', openEmergency);
  return b;
}

function crewTopbar({ back = true } = {}) {
  const sos = S.role === 'driver' && isRunning();
  const trail = [syncPill({ compact: sos })];
  if (sos) trail.push(emergencyButton());
  const bar = compactTopbar(tripTitle(), { back: back ? '#/crew' : null, trail });
  // the trail is wide here (sync + emergency): let the title take what is left, not a third
  bar.querySelector('.topbar__row')?.classList.add('topbar__row--wide-trail');
  return bar;
}

// ============================================================ driver services
function startDriverServices() {
  // screen wake lock while the trip runs (ux.md §6)
  let lock = null;
  const wake = async () => {
    if (!isRunning() || document.visibilityState !== 'visible') return;
    try { lock = await navigator.wakeLock?.request('screen'); } catch { lock = null; }
  };
  let wasHidden = false;
  const vis = () => {
    if (document.visibilityState === 'hidden') { wasHidden = true; return; }
    wake();
    if (wasHidden && isRunning()) toast(D.trip.keepOpenReminder);
    wasHidden = false;
  };
  document.addEventListener('visibilitychange', vis);
  wake();
  onLeave(() => { document.removeEventListener('visibilitychange', vis); lock?.release?.().catch(() => {}); });

  // location → push_position while the trip runs; the speed (when known) locks recording
  if (!navigator.geolocation) return;
  let lastSent = 0;
  let lastQueued = 0;
  const onPos = (p) => {
    if (!S) return;
    const kmh = p.coords.speed != null && p.coords.speed >= 0 ? p.coords.speed * 3.6 : null;
    const moving = kmh != null && kmh > MOVING_KMH;
    S.geo = { lat: p.coords.latitude, lng: p.coords.longitude, kmh, heading: p.coords.heading, acc: p.coords.accuracy, at: new Date(p.timestamp || Date.now()).toISOString(), error: null };
    if (moving !== S.moving) { S.moving = moving; applyMoving(); }
    const lost = document.querySelector('[data-location-lost]');
    if (lost) lost.remove();
    if (!isRunning()) return;
    const now = Date.now();
    const payload = { lat: S.geo.lat, lng: S.geo.lng, speed_kmh: kmh, heading: p.coords.heading ?? null, accuracy_m: p.coords.accuracy ?? null };
    if (navigator.onLine && now - lastSent >= 5000) {
      lastSent = now;
      ctx.backend.rpc('push_position', {
        p_trip: S.tripId, p_lat: payload.lat, p_lng: payload.lng, p_speed_kmh: payload.speed_kmh, p_heading: payload.heading,
        p_accuracy_m: payload.accuracy_m, p_recorded_at: S.geo.at,
      }).catch(() => {});
    } else if (!navigator.onLine && now - lastQueued >= 30_000) {
      lastQueued = now;
      Q.addEvent({ client_event_id: Q.newEventId(), trip_id: S.tripId, kind: 'position', client_ts: S.geo.at, payload })
        .then(() => Q.trimPositions(20)).catch(() => {});
    }
  };
  const onErr = () => {
    if (!S) return;
    S.geo = { ...(S.geo || {}), error: true };
    if (isRunning() && !document.querySelector('[data-location-lost]')) {
      document.querySelector('[data-crew-main]')?.prepend(locationLostBanner());
    }
  };
  const watch = navigator.geolocation.watchPosition(onPos, onErr, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30_000 });
  onLeave(() => navigator.geolocation.clearWatch(watch));
}

function locationLostBanner() {
  return h('div', { class: 'banner banner--warning', role: 'status', 'data-location-lost': '' }, icon('i-locate'),
    h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, D.trip.locationLost)));
}

function movingBanner() {
  const b = h('div', { class: 'banner banner--warning', role: 'status', 'data-moving-banner': '' }, icon('i-bus'),
    h('div', { class: 'banner__body' }, h('p', { class: 'banner__title' }, D.trip.moving)));
  b.hidden = !S.moving;
  return b;
}

/** Lock / unlock every recording control (driver only, ux.md §6). */
function applyMoving() {
  document.querySelectorAll('[data-record]').forEach((b) => { b.disabled = S.moving; });
  document.querySelectorAll('[data-moving-banner]').forEach((b) => { b.hidden = !S.moving; });
}

// ================================================================= recording
function undoLabel(n) { return fill(AT.trip.undoIn, { s: seconds(n) }); }

/**
 * Record one child event: queue → show it at once → toast with «تراجع» for 10 s → send.
 * Parents are told by the server only after the undo window (notifications.deliver_after).
 */
async function record(kind, st, payload = {}, { text, receiver = null } = {}) {
  if (S.role === 'driver' && S.moving) { toast(D.trip.moving); return null; }
  if (!isRunning()) { toast(AT.trip.notStarted); return null; }
  vibrate(15);
  const ev = await Q.addEvent({
    client_event_id: Q.newEventId(), trip_id: S.tripId, kind,
    payload: { student_id: st.student_id, ...payload }, meta: { name: st.full_name, receiver },
  });
  applyLocal(S.roster, [ev]);
  repaintSoon();
  const undoable = ['board', 'drop', 'not_boarded'].includes(kind);
  if (undoable && text) {
    actionToast(text, { label: undoLabel, duration: UNDO_SECONDS, onAction: () => undo(ev) });
  } else if (text) {
    toast(text);
  }
  if (navigator.onLine) {
    awaiting.add(ev.client_event_id);
    flush().then(async () => {
      awaiting.delete(ev.client_event_id);
      const r = sync.results.get(ev.client_event_id);
      if (r && !r.ok) {
        toast(errorText(r.error), { danger: true });
        await refresh({ force: true });
      }
    });
  }
  return ev;
}

async function undo(ev) {
  const id = ev.client_event_id;
  if (!sync.inFlight.has(id) && (await Q.allEvents()).some((e) => e.client_event_id === id)) {
    await Q.removeEvents([id]); // never left the phone
    toast(AT.trip.undone);
    await refresh({ force: true });
    return;
  }
  if (flushP) await flushP;
  if ((await Q.allEvents()).some((e) => e.client_event_id === id)) {
    await Q.removeEvents([id]);
    toast(AT.trip.undone);
    await refresh({ force: true });
    return;
  }
  if (!navigator.onLine) { toast(t.errors.offlineAction, { danger: true }); return; }
  try {
    await ctx.backend.rpc('undo_trip_event', { p_trip: ev.trip_id, p_client_event_id: id });
    toast(AT.trip.undone);
  } catch (ex) {
    toast(errorText(ex), { danger: true });
  }
  await refresh({ force: true });
}

const boardText = (st) => (S.role === 'attendant' ? fill(AT.trip.boarded, { name: st.full_name }) : fill(D.stop.undoTitle, { action: D.stop.boarded, name: st.full_name }));
const dropText = (st) => (S.role === 'attendant' ? fill(AT.trip.dropped, { name: st.full_name }) : fill(D.stop.undoTitle, { action: D.stop.dropped, name: st.full_name }));
const notBoardedText = (st) => fill(D.stop.undoTitle, { action: D.stop.notBoarded, name: st.full_name });

async function boardChild(st, method = 'manual', { quiet = false } = {}) {
  if (st.status === 'absent') {
    const ok = await confirmDialog({ title: fill(AT.trip.absentWarn, { name: st.full_name }), confirm: D.stop.boarded, iconName: 'i-alert' });
    if (!ok) return null;
  }
  return record('board', st, method === 'code' ? { method: 'code' } : {}, { text: quiet ? null : boardText(st) });
}

// ============================================================ D3 / D4 driver
function paintDriver() {
  const r = S.roster;
  if (r.status === 'completed') { paintEnded(); return; }
  if (r.status === 'blocked' || S.blocked) {
    const onboard = r.students.filter((x) => x.status === 'boarded');
    if (onboard.length) { paintBlocked(onboard); return; }
    S.blocked = null;
  }
  const main = h('main', { class: 'page', 'data-crew': '', 'data-crew-main': '' });
  const content = h('div', { class: 'stack' });
  main.append(content);

  if (r.status === 'planned') {
    const start = big(h('button', { class: 'btn btn--primary btn--block', type: 'button', 'data-record': '' }, icon('i-play'), h('span', {}, D.today.start)));
    start.addEventListener('click', () => openStartSheet({ ...r, bus_label: r.bus_label }, () => refresh({ force: true })));
    content.append(h('section', { class: 'card card--lg stack stack--sm' },
      h('h2', { class: 'card__title' }, fill(C.tripRow, { trip: tripTitle(), route: r.route_name })),
      h('p', { class: 'text-callout text-secondary' }, fill(C.busLabel, { bus: r.bus_label || '' })),
      r.scheduled_at ? h('p', { class: 'text-callout text-secondary' }, fill(t.common.at, { time: formatTime(r.scheduled_at) })) : null));
    render(crewTopbar(), main, bottomBar(start));
    return;
  }

  if (S.geo?.error) content.append(locationLostBanner());
  content.append(movingBanner());
  if (r.has_attendant) {
    content.append(iconLine('text-subhead text-secondary', 'i-users', D.trip.attendantRecords));
  }
  const stops = buildStops(r);
  if (!S.pos) S.pos = readPos(S.tripId, stops, r.direction);
  const idx = S.pos.idx;
  let barButton;

  if (idx >= stops.length) {
    content.append(h('section', { class: 'card card--lg stack stack--sm' },
      h('p', { class: 'text-title-2 weight-bold' }, stopsLeft(0)),
      h('p', { class: 'text-callout text-secondary' }, fill(C.countOnBoard, { n: r.students.filter((x) => x.status === 'boarded').length }))),
    allStopsLink(stops, idx));
    barButton = big(h('button', { class: 'btn btn--primary btn--block', type: 'button' }, C.end.button));
    barButton.addEventListener('click', endFlow);
  } else if (!S.pos.arrived) {
    content.append(nextStopCard(stops[idx], r), allStopsLink(stops, idx));
    barButton = big(h('button', { class: 'btn btn--primary btn--block', type: 'button' }, icon('i-pin'), h('span', {}, D.trip.arrived)));
    barButton.addEventListener('click', () => { S.pos.arrived = true; savePos(); paint(true); });
  } else {
    const stop = stops[idx];
    content.append(...atStop(stop, r));
    const last = idx === stops.length - 1;
    const pending = stopPending(stop, r.direction).length;
    barButton = big(h('button', { class: 'btn btn--primary btn--block', type: 'button' }, last ? C.end.button : D.trip.leave));
    if (pending) barButton.setAttribute('aria-disabled', 'true');
    barButton.addEventListener('click', () => {
      if (stopPending(stop, S.roster.direction).length) { toast(D.trip.unresolved); return; }
      S.pos = { idx: idx + 1, arrived: false };
      savePos();
      if (last) endFlow(); else paint(true);
    });
  }
  render(crewTopbar(), main, bottomBar(barButton));
  applyMoving();
}

function nextStopCard(stop, r) {
  const dir = r.direction;
  const onBoard = r.students.filter((x) => x.status === 'boarded').length;
  const pick = !stop.school || dir === 'to_home'
    ? stop.students.filter((x) => (dir === 'to_school' || stop.school) && x.status === 'expected').length : 0;
  const drop = (dir === 'to_school' && stop.school) || (dir === 'to_home' && !stop.school)
    ? stop.students.filter((x) => x.status === 'boarded').length : 0;
  return h('section', { class: 'card card--lg stack stack--md' },
    h('p', { class: 'text-subhead text-secondary weight-semibold' }, D.trip.nextStop),
    h('h2', { class: 'text-title-1 weight-bold row' }, icon(stop.school ? 'i-school' : 'i-pin', 'icon--lg'), h('span', {}, stop.name)),
    h('div', { class: 'cluster' },
      pick ? h('p', { class: 'text-title-3' }, fill(D.trip.toPick, { n: pick })) : null,
      drop ? h('p', { class: 'text-title-3' }, fill(D.trip.toDrop, { n: drop })) : null,
      h('p', { class: 'text-title-3 text-secondary' }, fill(C.countOnBoard, { n: onBoard }))));
}

function allStopsLink(stops, idx) {
  const left = Math.max(0, stops.length - idx);
  const btn = h('button', { class: 'btn btn--plain', type: 'button' }, D.trip.allStops);
  btn.addEventListener('click', () => openStopsSheet(stops, idx));
  return h('div', { class: 'row row--between' }, h('p', { class: 'text-callout weight-semibold' }, stopsLeft(left)), btn);
}

function openStopsSheet(stops, idx) {
  const s = sheetDialog(D.trip.allStops, { closeLabel: t.common.close });
  const dir = S.roster.direction;
  const items = stops.map((stop, i) => {
    const done = i < idx || (i === idx && S.pos.arrived && !stopPending(stop, dir).length);
    // the time the bus left: last boarding where children get on, last drop where they get off
    const getOn = (dir === 'to_home') === !!stop.school;
    const times = stop.students.map((x) => (getOn ? x.boarded_at : x.dropped_at)).filter(Boolean).sort();
    const cls = done ? 'timeline__item timeline__item--done' : i === idx ? 'timeline__item timeline__item--current' : 'timeline__item';
    const when = done && times.length ? times[times.length - 1] : null;
    return h('li', { class: cls },
      h('span', { class: 'timeline__dot' }, icon(stop.school ? 'i-school' : 'i-pin')),
      h('div', { class: 'timeline__content' },
        h('p', { class: `timeline__title${done ? ' text-secondary' : ''}` }, stop.name),
        h('p', { class: 'timeline__meta' }, studentsCount(stop.school ? stop.students.filter((x) => x.status !== 'absent').length : stop.students.length))),
      when ? h('time', { class: 'timeline__time', datetime: when }, fill(D.stop.leftAt, { time: formatTime(when) })) : null);
  });
  s.body.append(h('ol', { class: 'timeline' }, ...items));
  s.open();
}

/** Child rows at a stop (ux.md §6 D4). */
function atStop(stop, r) {
  const dir = r.direction;
  const out = [h('div', { class: 'stack stack--xs' },
    h('p', { class: 'text-subhead text-secondary weight-semibold' }, D.trip.atStop),
    h('h2', { class: 'text-title-1 weight-bold' }, stop.name))];
  let kids = stop.students;
  if (stop.school && dir === 'to_school') kids = kids.filter((x) => ['boarded', 'dropped'].includes(x.status));
  const rows = kids.map((st) => childCard(st, stop, dir));
  out.push(h('div', { class: 'stack' }, ...rows));
  if (stop.school && dir === 'to_school') {
    const onboard = kids.filter((x) => x.status === 'boarded');
    if (onboard.length) {
      const all = big(h('button', { class: 'btn btn--secondary btn--block', type: 'button', 'data-record': '' }, icon('i-school'), h('span', {}, D.trip.dropAllSchool)));
      all.addEventListener('click', () => dropAllAtSchool(onboard));
      out.push(all);
    }
  }
  return out;
}

function stateChip(st, dir) {
  if (st.status === 'boarded' && st.handover_problem) return statusChip('status--missed', 'i-alert', AC.keptOnBus);
  switch (st.status) {
    case 'boarded': return statusChip('status--onboard', 'i-bus', C.onBoard);
    case 'dropped':
      return dir === 'to_home' && st.handed_to_name
        ? statusChip('status--arrived', 'i-check', fill(AC.handedTo, { receiver: st.handed_to_name }))
        : statusChip('status--arrived', 'i-check', D.stop.dropped);
    case 'no_show': return statusChip('status--missed', 'i-alert', D.stop.notBoarded);
    case 'absent': return statusChip('status--absent', 'i-minus', C.absentReported);
    default: return null;
  }
}

function medicalButton(st) {
  if (!st.has_medical_note) return null;
  const b = h('button', { class: 'btn btn--danger-soft btn--sm', type: 'button', 'aria-label': fill(t.a11y.medicalButton, { name: st.full_name }) },
    icon('i-medical'), h('span', {}, C.medicalBadge));
  b.addEventListener('click', () => openMedical(st));
  return b;
}

function childCard(st, stop, dir) {
  const pending = pendingAt(stop, st, dir);
  const name = h('p', { class: `text-title-3 weight-semibold${st.status === 'absent' ? ' text-tertiary' : ''}` }, st.full_name);
  const head = h('div', { class: 'row row--between' }, name, medicalButton(st));
  const card = h('div', { class: 'card stack stack--sm' }, head);
  if (!pending) {
    const chip = stateChip(st, dir);
    const fix = correctable(st) && isRunning()
      ? h('button', { class: 'btn btn--plain btn--sm', type: 'button', 'data-correct': '' }, t.added.correction.action) : null;
    if (fix) fix.addEventListener('click', () => openCorrection(st));
    if (chip || fix) card.append(h('div', { class: 'row row--between' }, chip, fix));
    return card;
  }
  const boardStop = (dir === 'to_school' && !stop.school) || (dir === 'to_home' && stop.school);
  if (boardStop) {
    const yes = big(h('button', { class: 'btn btn--primary', type: 'button', 'data-record': '', 'aria-label': fill(t.a11y.boardedToggle, { name: st.full_name }) }, D.stop.boarded), 56);
    const no = big(h('button', { class: 'btn', type: 'button', 'data-record': '' }, D.stop.notBoarded), 56);
    yes.addEventListener('click', () => boardChild(st));
    no.addEventListener('click', () => record('not_boarded', st, {}, { text: notBoardedText(st) }));
    card.append(h('div', { class: 'btn-row' }, yes, no));
  } else if (dir === 'to_home') {
    const give = big(h('button', { class: 'btn btn--primary btn--block', type: 'button', 'data-record': '', 'aria-label': fill(t.a11y.handoverButton, { name: st.full_name }) },
      icon('i-user-check'), h('span', {}, D.stop.handover)), 56);
    give.addEventListener('click', () => openHandover(st));
    card.append(give);
  } else {
    const drop = big(h('button', { class: 'btn btn--primary btn--block', type: 'button', 'data-record': '', 'aria-label': fill(t.a11y.droppedToggle, { name: st.full_name }) }, D.stop.dropped), 56);
    drop.addEventListener('click', () => record('drop', st, {}, { text: dropText(st) }));
    card.append(drop);
  }
  return card;
}

async function dropAllAtSchool(onboard) {
  if (S.moving) { toast(D.trip.moving); return; }
  const s = sheetDialog(fill(D.trip.dropAllConfirm, { count: onboard.length }));
  const boxes = onboard.map((st) => {
    const box = h('input', { type: 'checkbox', checked: true });
    return { st, box, row: h('label', { class: 'check' }, box, h('span', { class: 'text-title-3' }, st.full_name)) };
  });
  const go = big(h('button', { class: 'btn btn--primary btn--block', type: 'button' }, D.trip.dropAllSchool));
  go.addEventListener('click', async () => {
    const chosen = boxes.filter((b) => b.box.checked).map((b) => b.st);
    s.close();
    const evs = [];
    for (const st of chosen) {
      // one toast for the batch; each record is still its own event (and its own undo on the server)
      const ev = await Q.addEvent({ client_event_id: Q.newEventId(), trip_id: S.tripId, kind: 'drop', payload: { student_id: st.student_id }, meta: { name: st.full_name } });
      evs.push(ev);
    }
    applyLocal(S.roster, evs);
    repaintSoon();
    vibrate(15);
    actionToast(fill(D.trip.dropAllConfirm, { count: evs.length }).replace(/[؟?]$/, ''), {
      label: undoLabel, duration: UNDO_SECONDS, onAction: async () => { for (const ev of evs) await undo(ev); },
    });
    if (navigator.onLine) flush();
  });
  s.body.append(h('div', { class: 'stack' }, ...boxes.map((b) => b.row), go));
  s.open();
}

// ===================================================================== handover
function openHandover(st) {
  if (S.role === 'driver' && S.moving) { toast(D.trip.moving); return; }
  if (!isRunning()) { toast(AT.trip.notStarted); return; }
  const s = sheetDialog(fill(C.handover.title, { name: st.full_name }));
  const titleEl = s.dlg.querySelector('.sheet__title');
  const pick = (kind, person) => {
    s.close();
    const payload = kind === 'guardian' ? { guardian_id: person.id } : { receiver_id: person.id };
    record('drop', st, payload, { receiver: person.full_name, text: fill(C.handover.done, { receiver: person.full_name, time: formatTime(new Date()) }) });
  };
  const main = () => {
    titleEl.textContent = fill(C.handover.title, { name: st.full_name });
    const guardians = (st.guardians || []).map((g) => listRow({
      iconName: 'i-user', title: g.full_name, subtitle: `${relationLabel(g.relation)} · ${C.handover.parentInPerson}`, tall: true,
      onclick: () => pick('guardian', g),
    }));
    const receivers = (st.receivers || []).map((x) => listRow({
      iconName: 'i-user-check', title: x.full_name, subtitle: relationLabel(x.relation), tall: true, onclick: () => pick('receiver', x),
    }));
    const problems = [
      listRow({ iconName: 'i-alert', iconTone: 'warning', title: C.handover.notInList, tall: true, onclick: notInList }),
      listRow({ iconName: 'i-x', iconTone: 'danger', danger: true, title: C.handover.noOne, tall: true, onclick: noOne }),
    ];
    clear(s.body).append(...[
      h('p', { class: 'text-title-3 weight-semibold' }, C.handover.question),
      navigator.onLine ? null : h('div', { class: 'banner banner--info' }, icon('i-info'),
        h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, C.handover.listFromTripStart))),
      guardians.length ? listGroup({ header: C.handover.guardians, rows: guardians }) : null,
      receivers.length ? listGroup({ header: C.handover.receivers, rows: receivers }) : null,
      listGroup({ rows: problems }),
    ].filter(Boolean));
  };
  const statusLine = h('p', { class: 'text-subhead text-secondary', role: 'status' });
  const notInList = async () => {
    titleEl.textContent = fill(C.handover.notInListTitle, { name: st.full_name });
    const phone = (st.guardians || []).find((g) => g.phone)?.phone;
    const call = phone ? big(h('a', { class: 'btn btn--secondary btn--block', href: `tel:${phone}` }, icon('i-phone'), h('span', {}, C.handover.callParent)), 56) : null;
    const again = big(h('button', { class: 'btn btn--block', type: 'button' }, icon('i-refresh'), h('span', {}, C.handover.refreshList)), 56);
    again.addEventListener('click', async () => {
      if (!navigator.onLine) { toast(C.handover.refreshOffline); return; }
      setBusy(again, true, t.common.loading);
      await refresh({ force: true });
      const fresh = student(st.student_id);
      if (fresh) Object.assign(st, fresh);
      toast(C.handover.refreshed);
      main();
    });
    clear(s.body).append(...[
      h('div', { class: 'banner banner--danger', role: 'alert' }, icon('i-alert'),
        h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, C.handover.notInListBody))),
      statusLine, h('div', { class: 'btn-stack' }, call, again),
    ].filter(Boolean));
    statusLine.textContent = t.common.sending;
    const res = await submit('handover_problem', S.tripId, { student_id: st.student_id, problem: 'unknown_receiver' }, { name: st.full_name });
    if (res.result && !res.result.ok) { statusLine.textContent = errorText(res.result.error); return; }
    statusLine.textContent = res.queued ? C.end.blockedOwnerOffline : C.handover.ownerAlerted;
  };
  const noOne = () => {
    titleEl.textContent = fill(C.handover.noOneTitle, { name: st.full_name });
    const ok = big(h('button', { class: 'btn btn--danger btn--block', type: 'button' }, C.handover.noOneConfirm));
    const back = h('button', { class: 'btn btn--plain btn--block', type: 'button' }, t.common.back);
    back.addEventListener('click', main);
    ok.addEventListener('click', async () => {
      setBusy(ok, true, t.common.sending);
      const res = await submit('handover_problem', S.tripId, { student_id: st.student_id, problem: 'no_receiver' }, { name: st.full_name });
      if (res.result && !res.result.ok) { setBusy(ok, false); toast(errorText(res.result.error), { danger: true }); return; }
      st.handover_problem = 'no_receiver';
      s.close();
      toast(res.queued ? C.end.blockedOwnerOffline : C.handover.ownerAlerted);
      await refresh({ force: true });
      paint();
    });
    clear(s.body).append(h('p', { class: 'text-callout' }, C.handover.noOneBody), h('div', { class: 'btn-stack' }, ok, back));
  };
  main();
  s.open();
}

// ======================================================================= D5 end
async function endFlow() {
  const r = S.roster;
  if (r.students.some((x) => x.status === 'expected')) {
    toast(C.end.unresolvedStops);
    const stops = buildStops(r);
    const first = stops.findIndex((s) => stopPending(s, r.direction).length > 0);
    S.pos = { idx: first < 0 ? 0 : first, arrived: true };
    savePos();
    paint(true);
    return;
  }
  const onboard = r.students.filter((x) => x.status === 'boarded');
  if (navigator.onLine) {
    const res = await submit('end', S.tripId, { bus_checked: false });
    const out = res.result;
    if (out?.error === 'child_onboard') { await refresh(); showBlocked(true); return; }
    if (out?.ok) { finishTrip(); return; }
    if (out && out.error !== 'bus_check_required') { toast(errorText(out.error), { danger: true }); return; }
    if (res.queued && onboard.length) { showBlocked(false); return; }
  } else if (onboard.length) {
    await submit('end', S.tripId, { bus_checked: false }); // tells the company as soon as the phone is back online
    showBlocked(false);
    return;
  }
  openEndCheck();
}

function showBlocked(ownerAlerted) {
  S.blocked = { ownerAlerted };
  vibrate([300, 120, 300]);
  paint(true);
}

function openEndCheck() {
  const s = sheetDialog(C.end.checkTitle);
  const box = h('input', { type: 'checkbox' });
  const go = big(h('button', { class: 'btn btn--primary btn--block', type: 'button', disabled: true }, C.end.confirm));
  box.addEventListener('change', () => { go.disabled = !box.checked; });
  go.addEventListener('click', async () => {
    setBusy(go, true, C.end.ending);
    const res = await submit('end', S.tripId, { bus_checked: true });
    const out = res.result;
    if (out?.error === 'child_onboard') { s.close(); await refresh(); showBlocked(true); return; }
    if (out && !out.ok) { setBusy(go, false); toast(errorText(out.error), { danger: true }); return; }
    s.close();
    finishTrip();
  });
  s.body.append(h('div', { class: 'stack stack--lg' },
    h('div', { class: 'row' }, h('span', { class: 'list-row__icon list-row__icon--warning' }, icon('i-search')),
      h('p', { class: 'text-callout' }, C.end.checkBody)),
    big(h('label', { class: 'check' }, box, h('span', { class: 'text-title-3 weight-semibold' }, C.end.checkBox)), 56),
    go));
  s.open();
}

function finishTrip() {
  const id = S.tripId;
  // R-85: the roster, receivers and phones of this trip are not kept after it ends
  dropCache(`roster.${id}`);
  dropCache(`pos.${id}`);
  leaveCrew(); // stops location sharing and the wake lock now
  vibrate(30);
  render(compactTopbar(C.tripsTitle), h('main', { class: 'page', 'data-crew': '' },
    h('div', { class: 'empty' },
      h('span', { class: 'empty__icon' }, icon('i-check')),
      h('h1', { class: 'empty__title' }, C.end.endedTitle),
      h('p', { class: 'empty__text' }, C.end.endedBody),
      big(h('a', { class: 'btn btn--primary btn--block', href: '#/crew' }, C.tripsTitle)))));
}

function paintEnded() {
  render(crewTopbar(), h('main', { class: 'page', 'data-crew': '' },
    h('div', { class: 'empty' },
      h('span', { class: 'empty__icon' }, icon('i-check')),
      h('p', { class: 'empty__title' }, C.end.endedTitle),
      h('p', { class: 'empty__text' }, C.end.endedBody),
      big(h('a', { class: 'btn btn--secondary btn--block', href: '#/crew' }, C.tripsTitle)))));
}

/** «باقي طالب في الباص»: full screen, no way back until every child is recorded off (R-32). */
function paintBlocked(onboard) {
  const ownerAlerted = S.blocked ? S.blocked.ownerAlerted : true; // blocked on the server = company told
  const dir = S.roster.direction;
  const titleId = 'blocked-title';
  const rows = onboard.map((st) => {
    const act = big(h('button', { class: 'btn btn--primary', type: 'button', 'data-record': '' },
      dir === 'to_home' ? C.end.blockedHandover : C.end.blockedAction), 56);
    act.addEventListener('click', () => {
      if (dir === 'to_home') openHandover(st);
      else record('drop', st, {}, { text: dropText(st) });
    });
    return h('div', { class: 'card row row--between' },
      h('p', { class: 'text-title-2 weight-bold' }, st.full_name, st.handover_problem ? h('span', { class: 'text-subhead text-secondary' }, ` · ${AC.keptOnBus}`) : null),
      act);
  });
  const phone = S.roster.company_phone;
  const call = phone ? big(h('a', { class: 'btn btn--secondary btn--block', href: `tel:${phone}` }, icon('i-phone'), h('span', {}, C.end.callCompany))) : null;
  const ownerLine = iconLine('text-callout text-secondary', ownerAlerted ? 'i-check-circle' : 'i-wifi-off',
    ownerAlerted ? C.end.blockedOwner : C.end.blockedOwnerOffline);
  ownerLine.setAttribute('role', 'status');
  const main = h('main', { class: 'page', 'data-crew': '', 'data-crew-main': '', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
    h('div', { class: 'stack stack--lg' },
      h('div', { class: 'banner banner--critical', role: 'alert' }, icon('i-users', 'icon--lg'),
        h('div', { class: 'banner__body' },
          h('h1', { class: 'text-title-1 weight-bold', id: titleId, 'data-autofocus': '', tabindex: '-1' }, C.end.blockedTitle),
          h('p', { class: 'banner__text' }, C.end.blockedBody))),
      h('p', { class: 'text-callout weight-semibold' }, C.end.blockedList),
      h('div', { class: 'stack' }, ...rows),
      ownerLine));
  render(crewTopbar({ back: false }), main, bottomBar(call));
  applyMoving();
}

// ================================================================== D6 emergency
function openEmergency() {
  const E = C.emergency;
  const s = sheetDialog(E.title, { closeLabel: t.common.close });
  const call911 = big(h('a', { class: 'btn btn--danger btn--block', href: `tel:${EMERGENCY_NUMBER}` }, icon('i-phone'), h('span', {}, E.call911)));
  const phone = S.roster.company_phone;
  const callCo = phone ? big(h('a', { class: 'btn btn--secondary btn--block', href: `tel:${phone}` }, icon('i-phone'), h('span', {}, E.callCompany))) : null;
  const send = h('button', { class: 'emergency', type: 'button', 'aria-label': t.a11y.holdToSend }, icon('i-megaphone'), h('span', {}, E.alertOwner));
  const bar = h('span', { class: 'progress__bar' });
  const progress = h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, bar);
  const hint = h('p', { class: 'emergency__hint' }, E.holdHint);
  const status = h('div', { 'aria-live': 'assertive' });
  const setHold = (v) => {
    send.style.setProperty('--hold', String(v));
    bar.style.setProperty('--value', `${Math.round(v * 100)}%`);
    progress.setAttribute('aria-valuenow', String(Math.round(v * 100)));
  };
  setHold(0);
  let raf = 0;
  let t0 = 0;
  let sent = false;
  let pressed = false;
  const reset = () => { cancelAnimationFrame(raf); send.removeAttribute('data-holding'); setHold(0); pressed = false; };
  const fire = async () => {
    if (sent) return;
    sent = true;
    reset();
    send.disabled = true;
    vibrate([200, 80, 200]);
    clear(status).append(h('p', { class: 'text-callout' }, E.sending));
    const g = S.geo && !S.geo.error ? { lat: S.geo.lat, lng: S.geo.lng } : {};
    const res = await submit('emergency', S.tripId, g, {});
    if (res.result?.ok) {
      clear(status).append(h('div', { class: 'banner banner--critical', role: 'alert' }, icon('i-check-circle'),
        h('div', { class: 'banner__body' }, h('p', { class: 'banner__title' }, fill(E.sent, { time: formatTime(new Date()) })))));
    } else if (res.queued) {
      clear(status).append(h('div', { class: 'banner banner--danger', role: 'alert' }, icon('i-wifi-off'),
        h('div', { class: 'banner__body' }, h('p', { class: 'banner__title' }, E.offline), h('p', { class: 'banner__text' }, E.queued))));
    } else {
      sent = false;
      send.disabled = false;
      clear(status).append(h('div', { class: 'banner banner--danger', role: 'alert' }, icon('i-alert'),
        h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, errorText(res.result?.error)))));
    }
  };
  const tick = (now) => {
    const v = Math.min(1, (now - t0) / 2000);
    setHold(v);
    if (v >= 1) fire(); else raf = requestAnimationFrame(tick);
  };
  send.addEventListener('pointerdown', (e) => {
    if (sent) return;
    e.preventDefault();
    pressed = true;
    send.setAttribute('data-holding', '');
    t0 = performance.now();
    raf = requestAnimationFrame(tick);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((n) => send.addEventListener(n, () => { if (!sent) reset(); }));
  send.addEventListener('contextmenu', (e) => e.preventDefault());
  // keyboard / screen reader activation has no "hold": ask once instead (a11y.holdToSend)
  send.addEventListener('click', async (e) => {
    if (e.detail !== 0 || pressed || sent) return;
    if (await confirmDialog({ title: E.alertOwner, confirm: E.alertOwner, danger: true, iconName: 'i-alert' })) fire();
  });
  s.dlg.addEventListener('close', reset);
  s.body.append(h('div', { class: 'stack stack--lg' },
    h('div', { class: 'btn-stack' }, call911, callCo),
    h('div', { class: 'divider' }),
    h('div', { class: 'stack stack--sm' }, send, progress, hint),
    status));
  s.open();
}

// ================================================================= A3 medical note
function openMedical(st) {
  const M = C.medical;
  const s = sheetDialog(fill(M.title, { name: st.full_name }), { closeLabel: t.common.close });
  if (!navigator.onLine) {
    s.body.append(h('div', { class: 'banner banner--warning', role: 'status' }, icon('i-wifi-off'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, M.offline))));
    s.open();
    return;
  }
  const show = big(h('button', { class: 'btn btn--primary btn--block', type: 'button' }, icon('i-medical'), h('span', {}, M.show)), 56);
  const area = h('div', { class: 'stack' },
    h('div', { class: 'banner banner--info' }, icon('i-lock'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__title' }, M.notice))),
    show);
  show.addEventListener('click', async () => {
    setBusy(show, true, M.loading);
    try {
      const r = await ctx.backend.rpc('student_medical', { p_student: st.student_id });
      clear(area);
      if (!r || !r.allowed) area.append(h('p', { class: 'text-callout' }, M.refused));
      else if (!r.has_notes || !r.notes) area.append(h('p', { class: 'text-callout' }, M.none));
      else {
        area.append(h('div', { class: 'card' }, h('p', { class: 'text-body' }, r.notes)),
          iconLine('text-footnote text-secondary', 'i-lock', M.hidden));
      }
    } catch (ex) {
      setBusy(show, false);
      toast(ex instanceof ApiError && ex.code === 'network' ? M.offline : errorText(ex), { danger: true });
    }
  });
  // the text lives only in this sheet: closing it removes it from the page (ux.md §7 A3)
  s.dlg.addEventListener('close', () => clear(area));
  s.body.append(area);
  s.open();
}

// ================================================================ A2 attendant roster
const FILTERS = [
  { value: 'onboard', label: () => C.onBoard, match: (x) => x.status === 'boarded' },
  { value: 'notyet', label: () => C.notYet, match: (x) => x.status === 'expected' || x.status === 'no_show' },
  { value: 'dropped', label: () => C.dropped, match: (x) => x.status === 'dropped' },
  { value: 'absent', label: () => C.absent, match: (x) => x.status === 'absent' },
];

function paintRoster() {
  const r = S.roster;
  if (!S.filter) S.filter = r.students.some((x) => x.status === 'expected') ? 'notyet' : 'onboard';
  const main = h('main', { class: 'page', 'data-crew': '', 'data-crew-main': '' });
  const listWrap = h('div', {});
  const filterBar = segmented('roster-filter', t.common.students, FILTERS.map((f) => ({
    value: f.value, label: `${f.label()} ${r.students.filter(f.match).length}`,
  })), S.filter, (v) => { S.filter = v; paintList(listWrap); });
  const search = h('input', { class: 'input', type: 'search', id: 'roster-search', placeholder: AT.trip.searchPlaceholder, autocomplete: 'off', value: S.query });
  search.addEventListener('input', () => { S.query = search.value; paintList(listWrap); });
  main.append(h('div', { class: 'stack' },
    r.status === 'planned' ? h('div', { class: 'banner banner--info', role: 'status' }, icon('i-clock'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, AT.today.waitingDriver))) : null,
    r.status === 'completed' ? h('div', { class: 'banner banner--info', role: 'status' }, icon('i-check'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, C.end.endedTitle))) : null,
    filterBar,
    h('div', { class: 'field' }, h('label', { class: 'visually-hidden', for: 'roster-search' }, AT.trip.searchPlaceholder), search),
    listWrap));
  paintList(listWrap);
  const scan = big(h('button', { class: 'btn btn--primary btn--block', type: 'button', 'aria-label': t.a11y.scanButton },
    icon('i-qr'), h('span', {}, AT.trip.scan)));
  scan.addEventListener('click', () => (isRunning() ? openScanner() : toast(AT.trip.notStarted)));
  render(crewTopbar(), main, r.status === 'completed' ? null : bottomBar(scan));
}

function paintList(wrap) {
  const f = FILTERS.find((x) => x.value === S.filter) || FILTERS[0];
  const q = S.query.trim();
  const list = S.roster.students.filter(f.match).filter((x) => !q || x.full_name.includes(q));
  clear(wrap);
  if (!list.length) {
    wrap.append(h('p', { class: 'text-callout text-secondary text-center' }, AC.emptyFilter));
    return;
  }
  wrap.append(listGroup({ rows: list.map(rosterRow), footer: isRunning() ? AT.trip.tapToRecord : null }));
}

function rosterRow(st) {
  const dir = S.roster.direction;
  const main = h('button', { class: 'grow text-start', type: 'button' },
    h('span', { class: 'list-row__title' }, st.full_name),
    h('span', { class: 'list-row__subtitle' }, st.stop_name || AC.noStop));
  main.querySelector('.list-row__title').style.fontSize = 'var(--text-title-3)';
  Object.assign(main.style, { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minBlockSize: '56px', justifyContent: 'center' });
  const chip = stateChip(st, dir) || statusChip('status--waiting', 'i-clock', C.notYet);
  const row = h('div', { class: 'list-row list-row--tall' }, main, medicalIcon(st), chip);
  // tap = the one action that makes sense now; long press = every action
  let pressTimer = 0;
  let long = false;
  main.addEventListener('pointerdown', () => { long = false; pressTimer = setTimeout(() => { long = true; openActions(st); }, 550); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((n) => main.addEventListener(n, () => clearTimeout(pressTimer)));
  main.addEventListener('contextmenu', (e) => { e.preventDefault(); });
  main.addEventListener('click', () => { if (!long) primaryAction(st); });
  return row;
}

function medicalIcon(st) {
  if (!st.has_medical_note) return null;
  const b = h('button', { class: 'btn btn--danger-soft btn--icon', type: 'button', 'aria-label': fill(t.a11y.medicalButton, { name: st.full_name }) }, icon('i-medical'));
  b.addEventListener('click', () => openMedical(st));
  return b;
}

function primaryAction(st) {
  if (!isRunning()) { toast(AT.trip.notStarted); return; }
  const dir = S.roster.direction;
  if (st.status === 'dropped') { toast(fill(AT.trip.alreadyDropped, { name: st.full_name })); return; }
  if (st.status === 'boarded') {
    if (dir === 'to_home') openHandover(st);
    else record('drop', st, {}, { text: dropText(st) });
    return;
  }
  boardChild(st);
}

function openActions(st) {
  if (!isRunning()) { toast(AT.trip.notStarted); return; }
  const dir = S.roster.direction;
  const s = sheetDialog(st.full_name, { closeLabel: t.common.close });
  const go = (fn) => () => { s.close(); fn(); };
  const rows = [];
  if (st.status !== 'boarded' && st.status !== 'dropped') rows.push(listRow({ iconName: 'i-bus', title: D.stop.boarded, tall: true, onclick: go(() => boardChild(st)) }));
  if (st.status === 'expected') rows.push(listRow({ iconName: 'i-x', iconTone: 'neutral', title: D.stop.notBoarded, tall: true, onclick: go(() => record('not_boarded', st, {}, { text: notBoardedText(st) })) }));
  if (st.status === 'boarded') {
    rows.push(dir === 'to_home'
      ? listRow({ iconName: 'i-user-check', title: D.stop.handover, tall: true, onclick: go(() => openHandover(st)) })
      : listRow({ iconName: 'i-school', title: D.stop.dropped, tall: true, onclick: go(() => record('drop', st, {}, { text: dropText(st) })) }));
  }
  if (correctable(st)) rows.push(listRow({ iconName: 'i-refresh', iconTone: 'neutral', title: t.added.correction.action, tall: true, onclick: go(() => openCorrection(st)) }));
  if (st.has_medical_note) rows.push(listRow({ iconName: 'i-medical', iconTone: 'danger', title: C.medicalBadge, tall: true, onclick: go(() => openMedical(st)) }));
  s.body.append(rows.length ? listGroup({ rows }) : h('p', { class: 'text-callout text-secondary' }, stateChip(st, dir)));
  s.open();
}

// ==================================================================== correction
// After the 10-second undo: an appended, audited correction with a reason (R-33). A wrong «نزل» goes
// back to «في الباص» (the trip cannot end with the child on board), a wrong «ركب» to «ما ركب».
const correctable = (st) => ['boarded', 'dropped', 'no_show'].includes(st.status);

function openCorrection(st) {
  const CR = C.correction;
  const AX = t.added.correction;
  if (!isRunning()) { toast(AT.trip.notStarted); return; }
  if (!navigator.onLine) { toast(AX.onlineOnly, { danger: true }); return; }
  const to = st.status === 'boarded' ? 'not_boarded' : 'boarded';
  const s = sheetDialog(`${CR.title} · ${st.full_name}`);
  let reason = null;
  const submit = h('button', { class: 'btn btn--primary btn--block btn--lg', type: 'button', disabled: true }, CR.submit);
  const reasons = segmented('corr-reason', CR.reasonLabel,
    [['mistake', CR.reasonMistake], ['wrong_child', CR.reasonWrongChild], ['other', CR.reasonOther]].map(([value, label]) => ({ value, label })),
    null, (v) => { reason = v; submit.disabled = false; });
  s.body.append(
    h('p', { class: 'text-callout text-secondary' }, CR.body),
    h('p', { class: 'text-subhead text-secondary' }, AX.targetLabel),
    h('p', { class: 'text-title-3 weight-semibold', 'data-correct-to': to }, to === 'boarded' ? AX.toOnBoard : AX.toNotBoarded),
    h('p', { class: 'text-subhead text-secondary' }, CR.reasonLabel), reasons, submit);
  submit.addEventListener('click', async () => {
    if (!reason) return;
    setBusy(submit, true);
    try {
      await ctx.backend.rpc('correct_trip_record', { p_trip: S.tripId, p_student: st.student_id, p_to: to, p_reason: reason });
      s.close();
      toast(CR.done);
      await refresh({ force: true });
    } catch (ex) {
      setBusy(submit, false);
      if (ex instanceof ApiError && ex.code === 'session_expired') { ctx.expired(); return; }
      toast(errorText(ex), { danger: true });
    }
  });
  s.open();
}

// ======================================================================= scanner
function openScanner() {
  const s = sheetDialog(AT.trip.scan, { closeLabel: t.common.close });
  const last = h('div', { 'aria-live': 'polite' });
  const cam = h('div', { class: 'stack stack--sm' });
  let stream = null;
  let timer = 0;
  let lastCode = '';
  let lastAt = 0;

  const showResult = (text, { danger = false, ev = null } = {}) => {
    clear(last);
    const btn = ev ? h('button', { class: 'btn btn--secondary btn--sm', type: 'button' }, undoLabel(UNDO_SECONDS)) : null;
    last.append(h('div', { class: `banner ${danger ? 'banner--danger' : 'banner--info'}` }, icon(danger ? 'i-alert' : 'i-check-circle'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__title' }, text), btn ? h('div', { class: 'banner__actions' }, btn) : null)));
    if (btn) {
      let n = UNDO_SECONDS;
      const iv = setInterval(() => {
        n -= 1;
        if (n <= 0 || !btn.isConnected) { clearInterval(iv); btn.remove(); } else btn.textContent = undoLabel(n);
      }, 1000);
      btn.addEventListener('click', () => { clearInterval(iv); btn.remove(); undo(ev); });
    }
  };

  const handle = async (raw) => {
    const code = (digitsOnly(raw).match(/\d{6}/) || [])[0];
    if (!code) { showResult(AT.trip.unknownCode, { danger: true }); return; }
    if (code === lastCode && Date.now() - lastAt < 3000) return; // same card still in front of the camera
    lastCode = code;
    lastAt = Date.now();
    const st = S.roster.students.find((x) => x.board_code === code);
    if (!st) { vibrate([60, 60, 60]); showResult(AT.trip.wrongTrip, { danger: true }); return; }
    if (st.status === 'dropped') { showResult(fill(AT.trip.alreadyDropped, { name: st.full_name }), { danger: true }); return; }
    if (st.status === 'boarded') {
      if (S.roster.direction === 'to_home') { s.close(); openHandover(st); return; }
      const ev = await record('drop', st, { method: 'code' }, {});
      if (ev) showResult(fill(AT.trip.dropped, { name: st.full_name }), { ev });
      return;
    }
    const ev = await boardChild(st, 'code', { quiet: true });
    if (ev) { vibrate([20, 40, 20]); showResult(fill(AT.trip.boarded, { name: st.full_name }), { ev }); }
  };

  // camera (BarcodeDetector) when the phone supports it
  const startCamera = async () => {
    if (!('BarcodeDetector' in window) || !navigator.mediaDevices?.getUserMedia) {
      cam.append(h('div', { class: 'banner banner--info', role: 'status' }, icon('i-info'),
        h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, AC.scanUnsupported))));
      return;
    }
    let detector;
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats?.();
      if (formats && !formats.includes('qr_code')) throw new Error('no qr');
      detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    } catch (ex) {
      const denied = ex && (ex.name === 'NotAllowedError' || ex.name === 'SecurityError');
      cam.append(h('div', { class: 'banner banner--warning', role: 'status' }, icon('i-alert'),
        h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, denied ? AT.trip.cameraDenied : AC.scanUnsupported))));
      return;
    }
    const video = h('video', { playsinline: '', muted: '', autoplay: '', 'aria-hidden': 'true' });
    Object.assign(video.style, { inlineSize: '100%', aspectRatio: '1', objectFit: 'cover', borderRadius: 'var(--radius-card)', background: '#000' });
    video.muted = true;
    video.srcObject = stream;
    cam.append(video, h('p', { class: 'text-subhead text-secondary text-center' }, AT.trip.scanHint));
    const loop = async () => {
      if (!stream) return;
      try {
        const codes = await detector.detect(video);
        if (codes[0]?.rawValue) await handle(codes[0].rawValue);
      } catch { /* frame not ready */ }
      timer = setTimeout(loop, 250);
    };
    loop();
  };

  // manual entry fallback (always available)
  const input = h('input', { class: 'input input--ltr', id: 'scan-code', inputmode: 'numeric', autocomplete: 'off', dir: 'ltr', maxlength: '12', 'aria-describedby': 'scan-code-hint' });
  const err = h('p', { class: 'field__error', id: 'scan-code-err', hidden: true });
  const field = h('div', { class: 'field' },
    h('label', { class: 'field__label', for: 'scan-code' }, AC.manualCodeLabel), input,
    h('p', { class: 'field__hint', id: 'scan-code-hint' }, AC.manualCodeHint), err);
  const submitBtn = big(h('button', { class: 'btn btn--secondary btn--block', type: 'submit' }, AC.manualSubmit), 56);
  const form = h('form', { class: 'stack', novalidate: true }, field, submitBtn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = digitsOnly(input.value);
    if (code.length !== 6) {
      field.classList.add('field--error');
      clear(err).append(icon('i-alert'), h('span', {}, AC.codeIncomplete));
      err.hidden = false;
      return;
    }
    field.classList.remove('field--error');
    err.hidden = true;
    lastCode = '';
    await handle(code);
    input.value = '';
  });

  s.dlg.addEventListener('close', () => {
    clearTimeout(timer);
    stream?.getTracks().forEach((tr) => tr.stop());
    stream = null;
  });
  s.body.append(h('div', { class: 'stack stack--lg' }, cam, last, form));
  s.open();
  startCamera();
}
