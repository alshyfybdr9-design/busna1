// Shared UI building blocks (design classes from docs/design.md). Text is always inserted
// with textContent (via h()), never as HTML (R-90).
import { t, fill } from './copy.js';
import { h, clear } from './util.js';
import { ApiError } from './supabase.js';

export const root = document.getElementById('app');

export function icon(name, extra = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', extra ? `icon ${extra}` : 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `assets/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

/** fill() for DOM: placeholders whose value is a Node are inserted as that node. */
export function fillNodes(str, vars) {
  const out = [];
  let last = 0;
  String(str).replace(/\{(\w+)\}/g, (m, k, idx) => {
    out.push(str.slice(last, idx));
    const v = vars[k];
    out.push(v instanceof Node ? v : v != null ? String(v) : m);
    last = idx + m.length;
    return m;
  });
  out.push(str.slice(last));
  return out.filter((x) => x !== '');
}

/** Left-to-right island inside Arabic text (phones, codes). */
export function ltr(text) {
  return h('bdi', { dir: 'ltr' }, text);
}

/**
 * Toast with one action button (e.g. «تراجع» for 10 s after a crew record, ux.md §12).
 * label(remainingSeconds) gives the button text; returns { el, dismiss }.
 */
export function actionToast(text, { label, onAction, duration = 10, iconName = 'i-check-circle' } = {}) {
  const region = document.getElementById('toasts');
  const btn = h('button', { class: 'toast__action', type: 'button', 'aria-label': t.a11y.undo }, label(duration));
  btn.style.whiteSpace = 'nowrap';
  btn.style.flex = 'none';
  const el = h('div', { class: 'toast', role: 'status' }, icon(iconName), h('span', {}, text), btn);
  let left = duration;
  let gone = false;
  const dismiss = () => {
    if (gone) return;
    gone = true;
    clearInterval(timer);
    el.classList.add('is-leaving');
    el.addEventListener('animationend', () => el.remove(), { once: true });
    setTimeout(() => el.remove(), 600);
  };
  const timer = setInterval(() => {
    left -= 1;
    if (left <= 0) dismiss(); else btn.textContent = label(left);
  }, 1000);
  btn.addEventListener('click', () => { dismiss(); onAction(); });
  region?.append(el);
  return { el, dismiss };
}

export function toast(text, { danger = false, iconName = null } = {}) {
  const region = document.getElementById('toasts');
  if (!region) return;
  const el = h('div', { class: danger ? 'toast toast--danger' : 'toast', role: 'status' },
    icon(iconName || (danger ? 'i-alert' : 'i-check-circle')), h('span', {}, text));
  region.append(el);
  setTimeout(() => {
    el.classList.add('is-leaving');
    el.addEventListener('animationend', () => el.remove(), { once: true });
    setTimeout(() => el.remove(), 600);
  }, 4000);
}

/** Server/network error code -> Arabic text. Never shows raw server messages. */
export function errorText(err) {
  const code = err instanceof ApiError ? err.code : (typeof err === 'string' ? err : 'unknown');
  const A = t.added.errors;
  switch (code) {
    case 'network': return t.errors.network;
    case 'otp_invalid': return t.auth.otpWrong;
    case 'otp_expired': return t.auth.otpExpired;
    case 'sms_rate_limited': return t.auth.smsTooMany;
    case 'rate_limited': return t.errors.tooMany;
    case 'session_expired': return t.auth.sessionExpired;
    case 'not_found':
    case 'not_allowed': return t.errors.notAllowed;
    case 'trip_not_running': return t.errors.tripNotRunning;
    case 'code_invalid': return t.parent.link.codeInvalid;
    case 'cutoff_passed': return t.parent.absence.cutoffPassed;
    case 'cancel_too_late': return t.parent.absence.cancelTooLate;
    case 'duplicate': return t.parent.absence.duplicate;
    case 'limit_reached': return t.parent.receivers.limitReached;
    case 'invalid_name': return t.parent.receivers.nameInvalid;
    case 'invalid_phone': return t.errors.phoneInvalid;
    case 'invalid_date': return A.invalidDate;
    case 'invalid_input': return A.invalidInput;
    case 'consent_required': return A.consentRequired;
    case 'profile_required': return A.profileRequired;
    case 'child_onboard': return A.childOnboard;
    case 'receiver_required': return A.receiverRequired;
    case 'driver_only': return A.driverOnly;
    case 'too_early': return A.tooEarly;
    case 'already_dropped': return A.alreadyRecorded;
    case 'not_on_board': return A.notOnBoard;
    case 'invalid_state': return A.invalidState;
    case 'receiver_not_authorized': return A.receiverNotAuthorized;
    case 'invalid_time': return A.invalidTime;
    case 'trip_completed': return A.tripCompleted;
    case 'undo_expired': return t.attendant.trip.undoExpired;
    case 'in_use': return A.inUse;
    case 'plate_taken': return A.plateTaken;
    case 'invalid_crew': return A.invalidCrew;
    case 'trip_not_planned': return A.tripNotPlanned;
    case 'invite_key_missing': return A.inviteKeyMissing;
    case 'trip_canceled': return A.tripCanceled;
    case 'trip_not_blocked': return A.tripNotBlocked;
    case 'invoice_not_payable': return A.invoiceNotPayable;
    case 'payment_pending': return A.paymentPending;
    case 'tap_key_missing':
    case 'tap_key_mode':
    case 'pay_unavailable': return A.payUnavailable;
    case 'discount_too_big': return A.discountTooBig;
    case 'message_too_long': return t.parent.messages.tooLong;
    case 'conversation_closed': return t.parent.messages.blocked;
    case 'subscription_inactive': return A.subscriptionInactive;
    case 'plan_limit': return A.planLimit;
    case 'feature_off': return A.featureOff;
    case 'name_taken': return A.nameTaken;
    case 'invalid_plan': return A.invalidPlan;
    case 'invoice_open': return A.invoiceOpen;
    case 'student_cap': return t.added.studentCap.full;
    case 'cap_below_usage': return t.added.studentCap.belowUsage;
    case 'plan_not_available': return t.added.childSub.planGone;
    case 'invoice_not_payable':
    case 'payment_pending': return t.added.childSub.pending;
    default: return t.errors.generic;
  }
}

export function setBusy(button, busy, busyText) {
  if (busy) {
    button.dataset.label = button.textContent;
    button.style.minInlineSize = `${button.offsetWidth}px`; // keeps width (ux.md §12)
    button.textContent = busyText;
    button.setAttribute('aria-busy', 'true');
    button.disabled = true;
  } else {
    if (button.dataset.label) button.textContent = button.dataset.label;
    button.style.minInlineSize = '';
    button.removeAttribute('aria-busy');
    button.disabled = false;
  }
}

export function setFieldError(field, input, errEl, text) {
  field.classList.toggle('field--error', !!text);
  input.setAttribute('aria-invalid', text ? 'true' : 'false');
  clear(errEl);
  if (text) errEl.append(icon('i-alert'), h('span', {}, text));
  errEl.hidden = !text;
}

export function backButton(href) {
  return h('a', { class: 'topbar__btn topbar__btn--back', href, 'aria-label': t.a11y.back },
    icon('i-chevron-back'), h('span', {}, t.common.back));
}

export function compactTopbar(title, { back = null, trail = [] } = {}) {
  return h('header', { class: 'topbar topbar--compact' },
    h('div', { class: 'topbar__row' },
      h('div', { class: 'topbar__lead' }, back ? backButton(back) : null),
      h('h1', { class: 'topbar__title' }, title),
      h('div', { class: 'topbar__trail' }, ...trail)));
}

/** iOS large-title bar; the compact title fades in once the page scrolls. */
export function largeTopbar(title, { above = null, below = null, trail = [] } = {}) {
  const bar = h('header', { class: 'topbar topbar--large' },
    h('div', { class: 'topbar__row' },
      h('div', { class: 'topbar__lead' }),
      h('p', { class: 'topbar__title', 'aria-hidden': 'true' }, title),
      h('div', { class: 'topbar__trail' }, ...trail)),
    h('div', { class: 'topbar__large' },
      above ? h('p', { class: 'topbar__subtitle' }, above) : null,
      h('h1', { class: 'topbar__large-title' }, title),
      below));
  return bar;
}

let scrollHandler = null;
function watchScroll() {
  if (scrollHandler) window.removeEventListener('scroll', scrollHandler);
  const bar = root.querySelector('.topbar--large');
  if (!bar) { scrollHandler = null; return; }
  scrollHandler = () => bar.classList.toggle('is-scrolled', window.scrollY > 8);
  window.addEventListener('scroll', scrollHandler, { passive: true });
  scrollHandler();
}

/** Replace the screen. Keeps focus management simple: the first h1 (or [data-autofocus]). */
export function render(...nodes) {
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  clear(root).append(...nodes.filter(Boolean));
  window.scrollTo(0, 0);
  document.body.classList.toggle('has-tabbar', !!root.querySelector('.tabbar'));
  document.body.classList.toggle('has-action-bar', !!root.querySelector('.action-bar'));
  updateOfflineBar();
  watchScroll();
  const focusTarget = root.querySelector('[data-autofocus]') || root.querySelector('h1');
  if (focusTarget) {
    if (!focusTarget.hasAttribute('tabindex') && /^H\d$/.test(focusTarget.tagName)) focusTarget.setAttribute('tabindex', '-1');
    focusTarget.focus({ preventScroll: true });
  }
}

export function updateOfflineBar() {
  const existing = root.querySelector('.offline-bar');
  if (navigator.onLine) {
    existing?.remove();
    return;
  }
  if (existing) return;
  // crew screens keep working offline, so they say so (ux.md §6 D3) instead of "may be old"
  const text = root.querySelector('[data-crew]') ? `${t.crew.offlineBanner} ${t.crew.offlineParentsNote}` : t.common.offlineStale;
  const bar = h('div', { class: 'offline-bar', role: 'status' }, icon('i-wifi-off'), h('span', {}, text));
  const top = root.querySelector('.topbar');
  if (top) top.after(bar); else root.prepend(bar);
}

export function spinnerPage() {
  return h('main', { class: 'page', 'aria-busy': 'true' },
    h('div', { class: 'empty' }, h('span', { class: 'spinner', role: 'progressbar', 'aria-label': t.a11y.loading })));
}

/** Inline error card + retry (ux.md §12). */
export function errorCard(err, retry) {
  const btn = h('button', { class: 'btn btn--secondary', type: 'button' }, t.common.retry);
  btn.addEventListener('click', retry);
  return h('div', { class: 'banner banner--danger', role: 'alert' },
    icon('i-alert'),
    h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, errorText(err)),
      h('div', { class: 'banner__actions' }, btn)));
}

export function emptyState({ iconName, title, text, action = null }) {
  return h('div', { class: 'empty' },
    h('span', { class: 'empty__icon' }, icon(iconName)),
    h('p', { class: 'empty__title' }, title),
    text ? h('p', { class: 'empty__text' }, text) : null,
    action);
}

/** Grouped list (iOS inset). rows: list-row elements. */
export function listGroup({ header = null, footer = null, rows = [], id = null }) {
  return h('section', { class: 'list-group', id },
    header ? h('h2', { class: 'list-group__header' }, header) : null,
    h('ul', { class: 'list' }, ...rows.filter(Boolean).map((r) => h('li', {}, r))),
    footer ? h('p', { class: 'list-group__footer' }, footer) : null);
}

export function listRow({ href = null, onclick = null, iconName = null, iconTone = 'soft', title, subtitle = null,
  value = null, chevron = !!(href || onclick), tall = false, danger = false, action = false, trailing = null, titleClass = '', rowClass = '' }) {
  const tag = href ? 'a' : onclick ? 'button' : 'div';
  const cls = ['list-row', tall && 'list-row--tall', danger && 'list-row--danger', action && 'list-row--action', rowClass].filter(Boolean).join(' ');
  const el = h(tag, { class: cls, href, type: tag === 'button' ? 'button' : null },
    iconName ? h('span', { class: `list-row__icon${iconTone ? ` list-row__icon--${iconTone}` : ''}` }, icon(iconName)) : null,
    h('span', { class: 'list-row__body' },
      h('span', { class: `list-row__title ${titleClass}`.trim() }, title),
      subtitle ? h('span', { class: 'list-row__subtitle' }, subtitle) : null),
    value != null ? h('span', { class: 'list-row__value' }, value) : null,
    trailing,
    chevron ? icon('i-chevron-forward', 'list-row__chevron') : null);
  if (onclick) el.addEventListener('click', onclick);
  return el;
}

export function segmented(name, label, options, value, onchange) {
  const group = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': label });
  for (const o of options) {
    const input = h('input', { type: 'radio', name, value: o.value, checked: o.value === value, disabled: o.disabled });
    input.addEventListener('change', () => input.checked && onchange(o.value));
    group.append(h('label', { class: 'segmented__item' }, input, h('span', {}, o.label))); // disabled look: design §26
  }
  return group;
}

export function chips(label, options, value, onchange) {
  const wrap = h('div', { class: 'chips', role: 'group', 'aria-label': label });
  const buttons = options.map((o) => {
    const b = h('button', { class: 'chip', type: 'button', 'aria-pressed': String(o.value === value) }, o.label);
    b.addEventListener('click', () => {
      buttons.forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      onchange(o.value);
    });
    return b;
  });
  wrap.append(...buttons);
  return wrap;
}

/** Native-style alert. Resolves true when the main action is chosen. Cancel is the default. */
export function confirmDialog({ title, text = null, confirm, danger = false, iconName = null }) {
  return new Promise((resolve) => {
    const id = `dlg-${Math.random().toString(36).slice(2)}`;
    const ok = h('button', { class: `btn ${danger ? 'btn--danger' : 'btn--primary'} btn--block`, type: 'button' }, confirm);
    const cancel = h('button', { class: 'btn btn--plain btn--block', type: 'button', 'data-autofocus': true }, t.common.cancel);
    const dlg = h('dialog', { class: 'dialog', 'aria-labelledby': id },
      h('div', { class: 'dialog__body' },
        iconName ? h('span', { class: `dialog__icon${danger ? ' dialog__icon--danger' : ''}` }, icon(iconName)) : null,
        h('p', { class: 'dialog__title', id }, title),
        text ? h('p', { class: 'dialog__text' }, text) : null),
      h('div', { class: 'dialog__actions' }, ok, cancel));
    let result = false;
    ok.addEventListener('click', () => { result = true; dlg.close(); });
    cancel.addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
    document.body.append(dlg);
    dlg.showModal();
    cancel.focus();
  });
}

/** Bottom sheet dialog for short forms. Returns { dlg, body, close }. */
export function sheetDialog(title, { closeLabel = t.common.cancel } = {}) {
  const id = `sh-${Math.random().toString(36).slice(2)}`;
  const closeBtn = h('button', { class: 'btn btn--plain btn--sm', type: 'button' }, closeLabel);
  const body = h('div', { class: 'sheet__body' });
  const dlg = h('dialog', { class: 'sheet-dialog', 'aria-labelledby': id },
    h('span', { class: 'sheet__grabber', 'aria-hidden': 'true' }),
    h('div', { class: 'sheet__header' }, h('h2', { class: 'sheet__title', id }, title), closeBtn),
    body);
  const close = () => dlg.close();
  closeBtn.addEventListener('click', close);
  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  return { dlg, body, close, open: () => dlg.showModal() };
}

/** Success sheet with a check icon (ux.md §12: absence reported, child added). */
export function successSheet({ title, text = null, actions = [] }) {
  const s = sheetDialog('', { closeLabel: t.common.close });
  s.body.append(...[h('div', { class: 'empty' },
    h('span', { class: 'empty__icon' }, icon('i-check')),
    h('p', { class: 'empty__title' }, title),
    text ? h('p', { class: 'empty__text' }, text) : null),
  actions.length ? h('div', { class: 'btn-stack' }, ...actions) : null].filter(Boolean));
  s.open();
  return s;
}

export function skeletonCard() {
  return h('div', { class: 'card stack stack--md', 'aria-hidden': 'true' },
    h('div', { class: 'row' }, h('span', { class: 'skeleton skeleton--circle' }),
      h('div', { class: 'grow' }, h('span', { class: 'skeleton skeleton--title' }), h('span', { class: 'skeleton skeleton--text skeleton--w-40' }))),
    h('span', { class: 'skeleton skeleton--text skeleton--w-60' }),
    h('span', { class: 'skeleton skeleton--block' }));
}

/** Stable avatar colour 1..5 from an id (design.md §Avatar). */
export function avatarTone(id) {
  let hsh = 0;
  for (const ch of String(id)) hsh = (hsh * 31 + ch.charCodeAt(0)) >>> 0;
  return 1 + (hsh % 5);
}

export function firstName(fullName) {
  return String(fullName || '').trim().split(/\s+/)[0] || '';
}

/** Relation code or free text -> Arabic label. */
export function relationLabel(rel) {
  if (!rel) return '';
  if (rel === 'guardian') return t.common.parent;
  return t.common.relations[rel] || rel;
}

export function tripName(direction) {
  return direction === 'to_home' ? t.common.tripReturn : direction === 'both' ? t.common.tripBoth : t.common.tripMorning;
}

export { t, fill, h, clear };
