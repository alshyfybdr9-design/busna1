// App shell: hash router, sign-in (Saudi phone + OTP), role-based home.
// Parent screens live in parent.js (stage 2), crew screens in crew.js (stage 3a), the company
// dashboard in owner.js (stage 3b), the platform owner panel in platform.js (stage 6). All text comes from copy.js (UX). Data is only ever inserted with textContent (R-90).
import { t, fill, seconds } from './copy.js';
import { h, clear, normalizeDigits, digitsOnly, normalizeSaudiPhone, formatPhoneLocal, formatDate } from './util.js';
import { getBackend, clearLocalAppData, ApiError } from './supabase.js';
import { getSegment, viewStart, viewUniGender, viewUniSoon, universityUrl, changeSegmentLink } from './start.js';
import {
  icon, fillNodes, ltr, toast, errorText, setBusy, setFieldError, compactTopbar, render, spinnerPage,
  updateOfflineBar, listGroup, listRow, confirmDialog,
} from './ui.js';
import { initParent, routeParent, leaveScreen, applyTheme, resetParentCache } from './parent.js';
import { initCrew, routeCrew, leaveCrew, resetCrew } from './crew.js';
import { initOwner, routeOwner, leaveOwner, resetOwner } from './owner.js';
import { initPlatform, routePlatform, leavePlatform, resetPlatform } from './platform.js';
import { signOutPush, syncPush } from './push.js';

const ROLE_KEY = 'busna.role';

const state = {
  backend: null,
  session: null,      // my_session() result
  pendingPhone: null, // E.164, kept in memory only (never in the URL, R-97)
};

applyTheme();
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
      clear(formErr).append(icon('i-alert'), h('span', {}, errorText(ex)));
      formErr.hidden = false;
      formErr.style.display = 'flex';
    } finally {
      setBusy(button, false);
    }
  });

  render(h('main', { class: 'page' },
    h('div', { class: 'stack stack--xl' },
      h('img', { class: 'logo logo--lg', src: 'assets/logo-lockup.svg', alt: t.a11y.logo }),
      h('div', { class: 'stack stack--sm' },
        h('h1', { class: 'text-large-title' }, t.auth.welcomeTitle),
        h('p', { class: 'text-callout text-secondary' }, t.auth.welcomeBody)),
      form,
      h('p', { class: 'text-footnote text-secondary' }, t.auth.terms),
      h('div', { class: 'start__change' }, changeSegmentLink()))));
}

function viewOtp() {
  if (!state.pendingPhone) { location.hash = '#/signin'; return; }
  const phone = state.pendingPhone;
  const input = h('input', {
    class: 'input input--ltr', id: 'otp', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code',
    dir: 'ltr', maxlength: 12, 'aria-label': t.a11y.otpInput, 'aria-describedby': 'otp-err', 'data-autofocus': true,
  });
  input.style.letterSpacing = '0.4em';
  input.style.fontVariantNumeric = 'tabular-nums';
  const err = h('p', { class: 'field__error', id: 'otp-err', hidden: true });
  const field = h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'otp' }, t.auth.otpLabel), input, err);
  const button = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, t.auth.verify);
  const resendRow = h('p', { class: 'text-footnote text-secondary', 'aria-live': 'polite' });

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
      state.session = null;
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
          h('h1', { class: 'text-title-1' }, t.auth.otpTitle),
          h('p', { class: 'text-callout text-secondary' }, ...fillNodes(t.auth.otpBody, { phone: ltr(formatPhoneLocal(phone)) })),
          h('div', {}, h('a', { href: '#/signin', class: 'btn btn--plain btn--sm' }, t.auth.changePhone))),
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
};
const HOME_ICON = { company: 'i-chart', crew: 'i-bus', parent: 'i-child', platform: 'i-shield' };

let pushSynced = false;
async function loadSession() {
  state.session = await state.backend.rpc('my_session');
  if (!pushSynced) { pushSynced = true; syncPush(state.backend); }   // keeps this device's push row current
  return state.session;
}

function sessionExpired() {
  toast(t.auth.sessionExpired);
  state.session = null;
  location.hash = '#/signin';
}

async function viewHome() {
  render(spinnerPage());
  let session;
  try {
    session = await loadSession();
  } catch (ex) {
    if (ex instanceof ApiError && ex.code === 'session_expired') { sessionExpired(); return; }
    renderError(ex, viewHome);
    return;
  }
  // N-1: a company invited this phone as crew/staff; nothing changes until the person accepts
  if (!sessionStorage.getItem(INVITES_LATER_KEY)) {
    let invites = [];
    try { invites = await state.backend.rpc('my_staff_invites'); } catch { /* optional, try next time */ }
    if (invites.length) { viewStaffInvites(invites); return; }
  }
  const homes = homesOf(session);
  if (homes.length === 0) { location.hash = '#/onboarding'; return; }
  if (homes.length === 1) { location.hash = `#/${homes[0]}`; return; }
  const remembered = localStorage.getItem(ROLE_KEY);
  if (remembered && homes.includes(remembered)) { location.hash = `#/${remembered}`; return; }
  viewRolePicker(homes);
}

const INVITES_LATER_KEY = 'busna.invites.later';

/** «شركة X تدعوك كسائق» with accept / decline (security N-1). */
function viewStaffInvites(invites) {
  const SI = t.added.staffInvite;
  const cards = invites.map((inv) => {
    const accept = h('button', { class: 'btn btn--primary btn--lg', type: 'button' }, SI.accept);
    const decline = h('button', { class: 'btn btn--danger-plain', type: 'button' }, SI.decline);
    accept.addEventListener('click', async () => {
      setBusy(accept, true);
      try {
        await state.backend.rpc('accept_staff_invite', { p_invite: inv.id });
        toast(fill(SI.accepted, { company: inv.company_name }));
        localStorage.removeItem(ROLE_KEY);
        viewHome();
      } catch (ex) { setBusy(accept, false); toast(errorText(ex), { danger: true }); }
    });
    decline.addEventListener('click', async () => {
      if (!await confirmDialog({ title: SI.declineTitle, text: SI.declineText, confirm: SI.decline, danger: true })) return;
      setBusy(decline, true);
      try {
        await state.backend.rpc('decline_staff_invite', { p_invite: inv.id });
        toast(SI.declined);
        viewHome();
      } catch (ex) { setBusy(decline, false); toast(errorText(ex), { danger: true }); }
    });
    return h('section', { class: 'card stack' },
      h('div', { class: 'row' }, h('span', { class: 'list-row__icon list-row__icon--soft', 'aria-hidden': 'true' }, icon(['staff', 'owner'].includes(inv.role) ? 'i-users' : 'i-bus')),
        h('h2', { class: 'text-title-3' }, fill(SI.body, { company: inv.company_name, role: SI.roleAs[inv.role] || '' }))),
      h('p', { class: 'text-subhead text-secondary' }, fill(SI.validUntil, { date: formatDate(inv.expires_at) })),
      h('p', { class: 'icon-line text-footnote text-secondary' }, icon('i-shield'), h('span', {}, SI.note)),
      h('div', { class: 'stack stack--sm' }, accept, decline));
  });
  const later = h('button', { class: 'btn btn--plain btn--block', type: 'button' }, SI.later);
  later.addEventListener('click', () => { sessionStorage.setItem(INVITES_LATER_KEY, '1'); viewHome(); });
  render(h('main', { class: 'page' },
    h('div', { class: 'stack stack--lg' },
      h('h1', { class: 'text-title-1' }, SI.title),
      ...cards, later)));
}

function viewRolePicker(homes) {
  const rows = homes.map((home) => listRow({
    iconName: HOME_ICON[home], title: HOME_LABEL[home](), onclick: () => {
      localStorage.setItem(ROLE_KEY, home);
      location.hash = `#/${home}`;
    },
  }));
  render(h('main', { class: 'page' },
    h('div', { class: 'stack stack--lg' },
      h('div', { class: 'stack stack--sm' }, h('h1', { class: 'text-title-1' }, t.auth.rolePickerTitle),
        h('p', { class: 'text-callout text-secondary' }, t.auth.rolePickerBody)),
      listGroup({ rows }))));
}

async function doSignOut() {
  await resetCrew(); // sends queued crew records if it can, then forgets trip data (R-85)
  await signOutPush(state.backend); // this device stops getting this user's notifications (ux.md §4.18)
  pushSynced = false;
  try { await state.backend.signOut(); } finally {
    clearLocalAppData();
    resetParentCache();
    resetOwner();
    resetPlatform();
    state.session = null;
    toast(t.auth.signedOut);
    location.hash = '#/signin';
  }
}

function renderError(err, retry) {
  const btn = h('button', { class: 'btn btn--secondary', type: 'button' }, t.common.retry);
  btn.addEventListener('click', retry);
  render(h('main', { class: 'page' },
    h('div', { class: 'banner banner--danger', role: 'alert' }, icon('i-alert'),
      h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, errorText(err)),
        h('div', { class: 'banner__actions' }, btn)))));
}

// --------------------------------------------------------------------- router

const PUBLIC_ROUTES = new Set(['/signin', '/otp', '/start', '/start/uni']);
let deepLinked = false; // signed out on a deep link (#/join/…, pay return, push): straight to the school sign-in

const ROUTES = {
  '/signin': viewSignIn,
  '/otp': viewOtp,
  '/home': viewHome,
  '/switch-role': () => { localStorage.removeItem(ROLE_KEY); viewRolePicker(homesOf(state.session || {})); },
};

async function route() {
  leaveScreen();
  leaveCrew();
  leaveOwner();
  leavePlatform();
  const path = (location.hash.replace(/^#/, '').split('?')[0]) || '/home';
  const signedIn = !!(await state.backend.getSession());
  if (!signedIn && !PUBLIC_ROUTES.has(path)) {
    if (path !== '/home') deepLinked = true;
    location.hash = '#/signin';
    return;
  }
  if (signedIn && PUBLIC_ROUTES.has(path)) { location.hash = '#/home'; return; }
  if (!signedIn && !deepLinked) {
    // one app entry (stage 10): «وين تدرس؟» until this device has a choice
    const seg = getSegment();
    if (path === '/start') return viewStart();
    if (path === '/start/uni') return viewUniGender();
    if (!seg) { location.hash = '#/start'; return; }
    if (seg !== 'school') {
      const url = await universityUrl(seg);
      if (url) { location.assign(url); return; }
      return viewUniSoon();
    }
  } else if (!signedIn && (path === '/start' || path === '/start/uni')) {
    deepLinked = false;
    return path === '/start' ? viewStart() : viewUniGender();
  }
  if (await routeParent(path)) return;
  if (await routeCrew(path)) return;
  if (await routeOwner(path)) return;
  if (await routePlatform(path)) return;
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
    if (event === 'SIGNED_OUT') { state.session = null; resetParentCache(); resetOwner(); resetPlatform(); }
  });
  const screenCtx = {
    backend: state.backend,
    session: () => state.session,
    reloadSession: loadSession,
    signOut: doSignOut,
    expired: sessionExpired,
    homesOf,
  };
  initParent(screenCtx);
  initCrew(screenCtx);
  initOwner(screenCtx);
  initPlatform(screenCtx);
  window.addEventListener('hashchange', route);
  route();

  if ('serviceWorker' in navigator && state.backend.mode === 'real') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

start();
