// Web Push on this device (ux.md §4.8, §4.18). The VAPID PUBLIC key comes from web/config.js
// (VAPID_PUBLIC_KEY); the private key lives only in the push-send edge function's secrets.
// iPhone: Web Push works only in the installed app (iOS 16.4+), so on iPhone Safari we show the
// «add to home screen» steps instead of asking for permission.
// Demo mode never talks to a push service: it only remembers the choice for the session.

const DEMO_KEY = 'busna-demo-push';

export function isIos() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isStandalone() {
  return window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
}

/** 'unsupported' | 'ios-install' | 'denied' | 'on' | 'off' | 'not-configured' */
export async function pushState(backend) {
  if (backend.mode === 'demo') {
    if (isIos() && !isStandalone()) return 'ios-install';
    return sessionStorage.getItem(DEMO_KEY) === 'on' ? 'on' : 'off';
  }
  if (isIos() && !isStandalone()) return 'ios-install';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  if (!backend.vapidPublicKey) return 'not-configured';
  if (Notification.permission === 'denied') return 'denied';
  const sub = await currentSubscription();
  if (!sub || Notification.permission !== 'granted') return 'off';
  try {
    const st = await backend.rpc('my_push_status', { p_endpoint: sub.endpoint });
    return st.registered ? 'on' : 'off';
  } catch {
    return 'on';
  }
}

async function currentSubscription() {
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? await reg.pushManager.getSubscription() : null;
  } catch {
    return null;
  }
}

function keyBytes(b64u) {
  const b = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function toB64u(buf) {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function save(backend, sub) {
  await backend.rpc('save_push_subscription', {
    p_endpoint: sub.endpoint,
    p_key: toB64u(sub.getKey('p256dh')),
    p_auth: toB64u(sub.getKey('auth')),
    p_user_agent: (navigator.userAgent || '').slice(0, 200),
  });
}

/** Asks for permission (from a tap only) and registers this device. Returns the new state. */
export async function enablePush(backend) {
  if (backend.mode === 'demo') {
    sessionStorage.setItem(DEMO_KEY, 'on');
    return 'on';
  }
  const state = await pushState(backend);
  if (['unsupported', 'ios-install', 'not-configured', 'denied'].includes(state)) return state;
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return perm === 'denied' ? 'denied' : 'off';
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(backend.vapidPublicKey) });
  }
  await save(backend, sub);
  return 'on';
}

/** Stops pushes on this device: removes the server row, then the browser subscription. */
export async function disablePush(backend) {
  if (backend.mode === 'demo') {
    sessionStorage.removeItem(DEMO_KEY);
    return 'off';
  }
  const sub = await currentSubscription();
  if (sub) {
    try { await backend.rpc('remove_push_subscription', { p_endpoint: sub.endpoint }); } finally {
      await sub.unsubscribe().catch(() => {});
    }
  }
  return 'off';
}

/** On start: a granted device keeps its server row fresh (new user, new keys). Silent. */
export async function syncPush(backend) {
  if (backend.mode !== 'real' || !backend.vapidPublicKey || !('Notification' in window) || Notification.permission !== 'granted') return;
  const sub = await currentSubscription();
  if (sub) await save(backend, sub).catch(() => {});
}

/** Sign-out: the device stops receiving this user's pushes (ux.md §4.18). Never throws. */
export async function signOutPush(backend) {
  try { await disablePush(backend); } catch { /* offline: the row expires after 6 months or on 404/410 */ }
}
