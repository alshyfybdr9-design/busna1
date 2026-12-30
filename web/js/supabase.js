// Backend wrapper. Screens talk only to `backend` (never to supabase-js directly), so the
// real Supabase client and the local demo adapter (js/demo.js, ?demo=1 on localhost only)
// are interchangeable.
//
// Real mode reads web/config.js (git-ignored; copy web/config.example.js). Only the public
// URL + anon/publishable key may be there; a service_role / secret key is refused.
//
// Errors: every failure is thrown as ApiError with a short `code`:
//   - database codes raised by our RPCs ('not_found', 'trip_not_running', 'child_onboard', ...)
//   - auth codes ('otp_invalid', 'otp_expired', 'sms_rate_limited', 'rate_limited', 'session_expired')
//   - 'network', 'not_configured', 'unknown'

export class ApiError extends Error {
  constructor(code, detail) {
    super(code);
    this.name = 'ApiError';
    this.code = code;
    this.detail = detail;
  }
}

const DB_CODE = /^[a-z][a-z0-9_]{2,40}$/;

function mapRpcError(error) {
  if (!error) return new ApiError('unknown');
  const msg = String(error.message || '');
  if (/fetch|network|Failed to fetch|NetworkError|Load failed/i.test(msg)) return new ApiError('network');
  if (error.code === 'PGRST301' || /JWT expired|invalid JWT/i.test(msg)) return new ApiError('session_expired');
  if (error.code === '42501') return new ApiError('not_allowed');
  if (DB_CODE.test(msg)) return new ApiError(msg);
  return new ApiError('unknown', msg);
}

function mapAuthError(error) {
  if (!error) return new ApiError('unknown');
  const code = error.code || '';
  const msg = String(error.message || '');
  if (/^mfa_.*(not_enabled|disabled)/.test(code)) return new ApiError('mfa_not_enabled');
  if (code === 'mfa_verification_failed' || code === 'mfa_challenge_expired') return new ApiError('otp_invalid');
  if (code === 'otp_expired' || /expired/i.test(msg)) return new ApiError('otp_expired');
  if (code === 'over_sms_send_rate_limit') return new ApiError('sms_rate_limited');
  if (code === 'over_request_rate_limit' || error.status === 429) return new ApiError('rate_limited');
  if (/invalid|token/i.test(msg) || code === 'invalid_credentials') return new ApiError('otp_invalid');
  if (/fetch|network/i.test(msg)) return new ApiError('network');
  return new ApiError('unknown', msg);
}

/** Refuse anything that is not a public key (R-93). */
function assertPublicKey(key) {
  if (typeof key !== 'string' || key.length < 20 || key.startsWith('YOUR-')) throw new ApiError('not_configured');
  if (key.startsWith('sb_secret_')) throw new ApiError('not_configured', 'secret key in browser config');
  const parts = key.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
      if (payload.role && payload.role !== 'anon') throw new ApiError('not_configured', 'non-anon JWT in browser config');
    } catch (e) {
      if (e instanceof ApiError) throw e;
    }
  }
}

async function loadConfig() {
  try {
    const mod = await import(new URL('../config.js', import.meta.url).href);
    const cfg = mod.default || {};
    if (!/^https:\/\/[^\s/]+\/?$/.test(cfg.SUPABASE_URL || '') || /YOUR-PROJECT/.test(cfg.SUPABASE_URL)) {
      throw new ApiError('not_configured');
    }
    assertPublicKey(cfg.SUPABASE_ANON_KEY);
    return cfg;
  } catch (e) {
    throw e instanceof ApiError ? e : new ApiError('not_configured');
  }
}

function realBackend(client, cfg = {}) {
  // Web Push public key (65-byte P-256 point, base64url). Optional: without it, push stays off.
  const vapid = typeof cfg.VAPID_PUBLIC_KEY === 'string' && /^B[A-Za-z0-9_-]{86}$/.test(cfg.VAPID_PUBLIC_KEY) ? cfg.VAPID_PUBLIC_KEY : null;
  return {
    mode: 'real',
    vapidPublicKey: vapid,

    async sendOtp(phoneE164) {
      const { error } = await client.auth.signInWithOtp({ phone: phoneE164, options: { channel: 'sms' } });
      if (error) throw mapAuthError(error);
    },

    async verifyOtp(phoneE164, code) {
      const { data, error } = await client.auth.verifyOtp({ phone: phoneE164, token: code, type: 'sms' });
      if (error) throw mapAuthError(error);
      return data.session;
    },

    async getSession() {
      const { data } = await client.auth.getSession();
      return data.session || null;
    },

    onAuthChange(cb) {
      const { data } = client.auth.onAuthStateChange((event, session) => cb(event, session));
      return () => data.subscription.unsubscribe();
    },

    async signOut() {
      await client.auth.signOut().catch(() => {});
    },

    /** Second factor (Supabase TOTP MFA), required by the platform panel (security P6-1). */
    mfa: {
      async status() {
        const { data, error } = await client.auth.mfa.getAuthenticatorAssuranceLevel();
        if (error) throw mapAuthError(error);
        const f = await client.auth.mfa.listFactors();
        if (f.error) throw mapAuthError(f.error);
        const all = (f.data && f.data.all) || [];
        return {
          current: data.currentLevel, next: data.nextLevel,
          factors: all.filter((x) => x.factor_type === 'totp').map((x) => ({ id: x.id, verified: x.status === 'verified' })),
        };
      },
      /** Starts a TOTP enrollment (old unfinished ones are removed first). Returns { factorId, uri, secret }. */
      async enroll() {
        const f = await client.auth.mfa.listFactors();
        for (const x of ((f.data && f.data.all) || []).filter((y) => y.factor_type === 'totp' && y.status !== 'verified')) {
          await client.auth.mfa.unenroll({ factorId: x.id }).catch(() => {});
        }
        const { data, error } = await client.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Busna' });
        if (error) throw mapAuthError(error);
        return { factorId: data.id, uri: data.totp.uri, secret: data.totp.secret };
      },
      /** Challenge + verify: on success the session is upgraded to aal2. */
      async verify(factorId, code) {
        const { error } = await client.auth.mfa.challengeAndVerify({ factorId, code });
        if (error) throw mapAuthError(error);
      },
    },

    async rpc(name, args = {}) {
      let res;
      try {
        res = await client.rpc(name, args);
      } catch (e) {
        throw new ApiError('network');
      }
      if (res.error) throw mapRpcError(res.error);
      return res.data;
    },

    /** Edge functions (pay-create, pay-status): the user's JWT goes along; errors are { error: code }. */
    async functions(name, body = {}) {
      let res;
      try {
        res = await client.functions.invoke(name, { body });
      } catch {
        throw new ApiError('network');
      }
      if (res.error) {
        let code = 'unknown';
        try {
          const j = await res.error.context?.json?.();
          if (j && DB_CODE.test(j.error || '')) code = j.error;
        } catch { /* no JSON body */ }
        if (code === 'unknown' && /fetch|network/i.test(String(res.error.message || ''))) code = 'network';
        throw new ApiError(code);
      }
      return res.data;
    },
  };
}

/** Demo is allowed only with ?demo=1 AND on a local dev host. Never in production. */
export function demoRequested() {
  const host = location.hostname;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  return local && new URLSearchParams(location.search).get('demo') === '1';
}

let backendPromise = null;

/** Resolves to the backend: { mode, sendOtp, verifyOtp, getSession, onAuthChange, signOut, rpc, functions }. */
export function getBackend() {
  if (!backendPromise) {
    backendPromise = (async () => {
      if (demoRequested()) {
        const demo = await import('./demo.js');
        return demo.createDemoBackend(ApiError);
      }
      const cfg = await loadConfig();
      const { createClient } = await import('../vendor/supabase.js');
      const client = createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'busna-auth' },
      });
      return realBackend(client, cfg);
    })();
  }
  return backendPromise;
}

/** Public, optional settings from web/config.js (e.g. universityUrl). {} when there is no config (demo). */
let configPromise = null;
export function appConfig() {
  if (!configPromise) {
    configPromise = import(new URL('../config.js', import.meta.url).href).then((m) => m.default || {}).catch(() => ({}));
  }
  return configPromise;
}

/** Clears local app data on sign-out (R-94). Static caches stay; they hold no personal data.
 *  The school / university choice (busna.segment) stays: it is a device setting, not personal data. */
export function clearLocalAppData() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('busna') && k !== 'busna.segment') localStorage.removeItem(k);
    for (const k of Object.keys(sessionStorage)) if (k.startsWith('busna')) sessionStorage.removeItem(k);
  } catch { /* storage may be blocked */ }
}
