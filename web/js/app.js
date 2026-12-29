// App shell: hash router, sign-in (Saudi phone + OTP), role-based home.
// Stage 1: role homes are placeholders; the real screens come in stage 2+ (docs/ux.md).
// All text comes from copy.js (UX). Data is only ever inserted with textContent (R-90).
import { t, fill, seconds } from './copy.js';
import { h, clear, normalizeDigits, digitsOnly, normalizeSaudiPhone, formatPhoneLocal } from './util.js';
import { getBackend, clearLocalAppData, ApiError } from './supabase.js';

const root = document.getElementById('app');
const ROLE_KEY = 'busna.role';

const state = {
  backend: null,
  session: null,      // my_session() result
  pendingPhone: null, // E.164, kept in memory only (never in the URL, R-97)
};

// --------------------------------------------------------------------- helpers

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `assets/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

/** fill() for DOM: placeholders whose value is a Node are inserted as that node. */
function fillNodes(str, vars) {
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

function ltr(text) {
  return h('bdi', { dir: 'ltr' }, text);
}

export function toast(text, { danger = false } = {}) {
  const region = document.getElementById('toasts');
  if (!region) return;
  const el = h('div', { class: danger ? 'toast toast--danger' : 'toast', role: 'status' },
    icon(danger ? 'i-alert' : 'i-check-circle'), h('span', {}, text));
  region.append(el);
  setTimeout(() => {
    el.classList.add('is-leaving');
    el.addEventListener('animationend', () => el.remove(), { once: true });
    setTimeout(() => el.remove(), 600);
  }, 4000);
}

function errorText(err) {
  const code = err instanceof ApiError ? err.code : 'unknown';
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
    default: return t.errors.generic;
  }
}

function setBusy(button, busy, busyText) {
  if (busy) {
    button.dataset.label = button.textContent;
    button.textContent = busyText;
    button.setAttribute('aria-busy', 'true');
    button.disabled = true;
  } else {
    if (button.dataset.label) button.textContent = button.dataset.label;
    button.removeAttribute('aria-busy');
    button.disabled = false;
  }
}

function setFieldError(field, input, errEl, text) {
  field.classList.toggle('field--error', !!text);
  input.setAttribute('aria-invalid', text ? 'true' : 'false');
  clear(errEl);
  if (text) errEl.append(icon('i-alert'), h('span', {}, text));
  errEl.hidden = !text;
}

function compactTopbar(title, { back = null, trail = [] } = {}) {
  return h('header', { class: 'topbar topbar--compact' },
    h('div', { class: 'topbar__row' },
      h('div', { class: 'topbar__lead' },
        back ? h('a', { class: 'topbar__btn topbar__btn--back', href: back, 'aria-label': t.a11y.back },
          icon('i-chevron-back'), h('span', {}, t.common.back)) : null),
      h('h1', { class: 'topbar__title' }, title),
      h('div', { class: 'topbar__trail' }, ...trail)));
}

function render(...nodes) {
  clear(root).append(...nodes);
  updateOfflineBar();
  const focusTarget = root.querySelector('[data-autofocus]') || root.querySelector('h1');
  if (focusTarget) {
    if (!focusTarget.hasAttribute('tabindex') && focusTarget.tagName === 'H1') focusTarget.setAttribute('tabindex', '-1');
    focusTarget.focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------- offline bar

function updateOfflineBar() {
  const existing = root.querySelector('.offline-bar');
  if (navigator.onLine) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const bar = h('div', { class: 'offline-bar', role: 'status' }, icon('i-wifi-off'), h('span', {}, t.common.offlineStale));
  const top = root.querySelector('.topbar');
  if (top) top.after(bar); else root.prepend(bar);
}
window.addEventListener('offline', updateOfflineBar);
window.addEventListener('online', () => { updateOfflineBar(); toast(t.common.backOnline); });

// ------------------------------------------------------------------- sign-in

function viewSignIn() {
  const input = h('input', {
    class: 'input input--ltr', id: 'phone', type: 'tel', inputmode: 'tel', autocomplete: 'tel-national', dir: 'ltr',
    placeholder: t.auth.phonePlaceholder, 'aria-describedby': 'phone-hint phone-err', 'data-autofocus': true,
    maxlength: 20,
  });
  if (state.pendingPhone) input.value = formatPhoneLocal(state.pendingPhone);
  const err = h('p', { class: 'field__error', id: 'phone-err', hidden: true });
  const field = h('div', { class: 'field' },
    h('label', { class: 'field__label', for: 'phone' }, t.auth.phoneLabel),
    input,
    h('p', { class: 'field__hint', id: 'phone-hint' }, t.auth.phoneHint),
    err);
  const button = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, t.auth.sendCode);
  const formErr = h('p', { class: 'field__error', role: 'alert', hidden: true });

  input.addEventListener('input', () => {
    const v = normalizeDigits(input.value);
    if (v !== input.value) input.value = v;
    if (field.classList.contains('field--error') && normalizeSaudiPhone(v)) setFieldError(field, input, err, null);
  });
  input.addEventListener('blur', () => {
    const p = normalizeSaudiPhone(input.value);
    if (p) input.value = formatPhoneLocal(p);
  });

  const form = h('form', { class: 'stack', novalidate: true }, field, button, formErr);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    formErr.hidden = true;
    const phone = normalizeSaudiPhone(input.value);
    if (!phone) {
      setFieldError(field, input, err, t.auth.phoneInvalid);
      input.focus();
      return;
    }
    setBusy(button, true, t.auth.sendingCode);
    try {
      await state.backend.sendOtp(phone);
      state.pendingPhone = phone;
      location.hash = '#/otp';
    } catch (ex) {
      clear(formErr).append(h('span', {}, errorText(ex)));
      formErr.hidden = false;
    } finally {
      setBusy(button, false);
    }
  });

  render(h('main', { class: 'page' },
    h('div', { class: 'stack stack--lg' },
      h('img', { class: 'logo logo--lg', src: 'assets/logo.svg', alt: t.a11y.logo }),
      h('div', { class: 'stack stack--sm' },
        h('h1', {}, t.auth.welcomeTitle),
        h('p', {}, t.auth.welcomeBody)),
      form,
      h('p', { class: 'field__hint' }, t.auth.terms))));
}

function viewOtp() {
  if (!state.pendingPhone) { location.hash = '#/signin'; return; }
  const phone = state.pendingPhone;
  const input = h('input', {
    class: 'input input--ltr', id: 'otp', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code',
    dir: 'ltr', maxlength: 12, 'aria-label': t.a11y.otpInput, 'aria-describedby': 'otp-err', 'data-autofocus': true,
  });
  const err = h('p', { class: 'field__error', id: 'otp-err', hidden: true });
  const field = h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'otp' }, t.auth.otpLabel), input, err);
  const button = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, t.auth.verify);
  const resendRow = h('p', { class: 'field__hint', 'aria-live': 'polite' });

  let left = 60;
  let timer = null;
  const tick = () => {
    clear(resendRow);
    if (left > 0) {
      resendRow.append(fill(t.auth.resendIn, { time: seconds(left) }));
      left -= 1;
      return;
    }
    clearInterval(timer);
    const link = h('button', { class: 'btn btn--plain btn--sm', type: 'button' }, t.auth.resend);
    link.addEventListener('click', async () => {
      try {
        await state.backend.sendOtp(phone);
        toast(t.auth.resent);
        left = 60;
        timer = setInterval(tick, 1000);
        tick();
      } catch (ex) {
        setFieldError(field, input, err, errorText(ex));
      }
    });
    resendRow.append(link);
  };
  timer = setInterval(tick, 1000);
  tick();
  window.addEventListener('hashchange', () => clearInterval(timer), { once: true });

  let submitting = false;
  const submit = async () => {
    const code = digitsOnly(input.value);
    if (code.length !== 6 || submitting) {
      if (code.length !== 6) setFieldError(field, input, err, t.auth.otpWrong);
      return;
    }
    submitting = true;
    setBusy(button, true, t.auth.verifying);
    try {
      await state.backend.verifyOtp(phone, code);
      state.pendingPhone = null;
      clearInterval(timer);
      location.hash = '#/home';
    } catch (ex) {
      input.value = '';
      setFieldError(field, input, err, errorText(ex));
      input.focus();
    } finally {
      submitting = false;
      setBusy(button, false);
    }
  };
  input.addEventListener('input', () => {
    const d = digitsOnly(input.value).slice(0, 6);
    if (d !== input.value) input.value = d;
    if (d.length === 6) submit();
  });

  const form = h('form', { class: 'stack', novalidate: true }, field, button, resendRow);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });

  render(
    compactTopbar('', { back: '#/signin' }),
    h('main', { class: 'page' },
      h('div', { class: 'stack stack--lg' },
        h('div', { class: 'stack stack--sm' },
          h('h1', {}, t.auth.otpTitle),
          h('p', {}, ...fillNodes(t.auth.otpBody, { phone: ltr(formatPhoneLocal(phone)) })),
          h('a', { href: '#/signin', class: 'btn btn--plain btn--sm' }, t.auth.changePhone)),
        form)));
}

// ------------------------------------------------------------------ role home

/** Distinct homes this user can open, from my_session(). */
function homesOf(session) {
  const homes = new Set();
  for (const m of session.memberships || []) homes.add(['owner', 'staff'].includes(m.role) ? 'company' : 'crew');
  if ((session.guardian_of || []).length) homes.add('parent');
  if (session.is_platform_admin) homes.add('platform');
  return [...homes];
}

const HOME_LABEL = {
  company: () => t.common.roles.owner,
  crew: () => t.common.crew,
  parent: () => t.common.roles.parent,
  platform: () => t.common.roles.platform,
  onboarding: () => t.common.roles.parent,
};

async function loadSession() {
  state.session = await state.backend.rpc('my_session');
  return state.session;
}

async function viewHome() {
  render(h('main', { class: 'page' }, h('span', { class: 'spinner', role: 'progressbar', 'aria-label': t.a11y.loading })));
  let session;
  try {
    session = await loadSession();
  } catch (ex) {
    if (ex instanceof ApiError && ex.code === 'session_expired') {
      toast(t.auth.sessionExpired);
      location.hash = '#/signin';
      return;
    }
    renderError(ex, viewHome);
    return;
  }
  const homes = homesOf(session);
  if (homes.length === 0) { location.hash = '#/onboarding'; return; }
  if (homes.length === 1) { location.hash = `#/${homes[0]}`; return; }
  const remembered = localStorage.getItem(ROLE_KEY);
  if (remembered && homes.includes(remembered)) { location.hash = `#/${remembered}`; return; }
  viewRolePicker(homes);
}

function viewRolePicker(homes) {
  const rows = homes.map((home) => {
    const btn = h('button', { class: 'list-row list-row--action', type: 'button' },
      h('span', { class: 'list-row__body' }, h('span', { class: 'list-row__title' }, HOME_LABEL[home]())),
      h('span', { class: 'list-row__chevron' }, icon('i-chevron')));
    btn.addEventListener('click', () => {
      localStorage.setItem(ROLE_KEY, home);
      location.hash = `#/${home}`;
    });
    return btn;
  });
  render(h('main', { class: 'page' },
    h('div', { class: 'stack stack--lg' },
      h('div', { class: 'stack stack--sm' }, h('h1', {}, t.auth.rolePickerTitle), h('p', {}, t.auth.rolePickerBody)),
      h('div', { class: 'list-group' }, h('div', { class: 'list' }, ...rows)))));
}

/** Placeholder for each role's home until its screens are built (stage 2+). */
async function viewRoleHome(home) {
  if (!state.session) {
    try { await loadSession(); } catch (ex) { renderError(ex, () => viewRoleHome(home)); return; }
  }
  const s = state.session;
  if (home !== 'onboarding' && !homesOf(s).includes(home)) { location.hash = '#/home'; return; }
  const signOut = h('button', { class: 'btn btn--danger-plain btn--block', type: 'button' }, icon('i-logout'),
    h('span', {}, t.parent.settings.signOut));
  signOut.addEventListener('click', doSignOut);
  const switchRole = homesOf(s).length > 1
    ? h('a', { class: 'btn btn--plain btn--block', href: '#/switch-role' }, t.parent.settings.switchRole) : null;
  render(
    compactTopbar(t.app.name),
    h('main', { class: 'page', 'data-home': home },
      h('div', { class: 'stack stack--lg' },
        h('div', { class: 'card card--lg stack stack--sm' },
          h('h1', { class: 'card__title' }, HOME_LABEL[home]()),
          s.phone ? h('p', { class: 'card__subtitle' }, ltr(formatPhoneLocal(s.phone))) : null),
        switchRole,
        signOut)));
}

async function doSignOut() {
  try { await state.backend.signOut(); } finally {
    clearLocalAppData();
    state.session = null;
    toast(t.auth.signedOut);
    location.hash = '#/signin';
  }
}

function renderError(err, retry) {
  const btn = h('button', { class: 'btn btn--secondary', type: 'button' }, t.common.retry);
  btn.addEventListener('click', retry);
  render(h('main', { class: 'page' },
    h('div', { class: 'card stack stack--md', role: 'alert' }, h('p', {}, errorText(err)), btn)));
}

// --------------------------------------------------------------------- router

const PUBLIC_ROUTES = new Set(['/signin', '/otp']);

const ROUTES = {
  '/signin': viewSignIn,
  '/otp': viewOtp,
  '/home': viewHome,
  '/switch-role': () => { localStorage.removeItem(ROLE_KEY); viewRolePicker(homesOf(state.session || {})); },
  '/parent': () => viewRoleHome('parent'),
  '/onboarding': () => viewRoleHome('onboarding'),
  '/crew': () => viewRoleHome('crew'),
  '/company': () => viewRoleHome('company'),
  '/platform': () => viewRoleHome('platform'),
};

async function route() {
  const path = (location.hash.replace(/^#/, '').split('?')[0]) || '/home';
  const signedIn = !!(await state.backend.getSession());
  if (!signedIn && !PUBLIC_ROUTES.has(path)) { location.hash = '#/signin'; return; }
  if (signedIn && PUBLIC_ROUTES.has(path)) { location.hash = '#/home'; return; }
  (ROUTES[path] || viewHome)();
}

async function start() {
  try {
    state.backend = await getBackend();
  } catch (ex) {
    // Developer setup problem (no web/config.js, or a non-public key). Nothing personal is shown.
    console.error('[busna] Backend not configured. Copy web/config.example.js to web/config.js.', ex.detail || ex.code || ex);
    render(h('main', { class: 'page' }, h('div', { class: 'card', role: 'alert' }, h('p', {}, t.errors.server))));
    return;
  }
  state.backend.onAuthChange((event) => {
    if (event === 'SIGNED_OUT') { state.session = null; }
  });
  window.addEventListener('hashchange', route);
  route();

  if ('serviceWorker' in navigator && state.backend.mode === 'real') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

start();
