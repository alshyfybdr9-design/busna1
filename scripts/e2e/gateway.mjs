// DEV ONLY (e2e harness). A tiny stand-in for the Supabase API gateway, so the REAL frontend runs
// against the REAL local database:
//   /            web/ (static) and a run-only /config.js (never written to disk)
//   /rest/v1/*   proxied to the local PostgREST (roles anon / authenticated / service_role)
//   /auth/v1/*   phone OTP like Supabase Auth: /otp creates the user (unconfirmed), /verify with the
//                fixed dev code confirms the phone and mints HS256 JWTs (sub, role, phone); /user,
//                /token?grant_type=refresh_token, /logout
//   /functions/v1/pay-create|pay-status|pay-webhook|pay-reconcile  the real edge handlers, in Node
//   /__tap/*     a MOCK Tap API (charges + a control endpoint for tests). Nothing goes to Tap.
// Local only: binds 127.0.0.1; keys are generated per run.
import http from 'node:http';
import https from 'node:https';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import pg from 'pg';
import { handlePayCreate, handleWebhook, handlePayStatus, handlePayReconcile, RpcError } from '../../supabase/functions/_shared/handlers.ts';
import { webhookHashInput, hmacSha256Hex } from '../../supabase/functions/_shared/tap.ts';

export const DEV_OTP = '123456';
const ACCESS_TTL = 3600;

const b64u = (b) => Buffer.from(b).toString('base64url');
export function signJwt(secret, payload) {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}
// ---- TOTP (RFC 6238: SHA-1, 6 digits, 30 s), for the MFA stand-in and for tests
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf) {
  let bits = 0, v = 0, out = '';
  for (const b of buf) { v = (v << 8) | b; bits += 8; while (bits >= 5) { out += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits) out += B32[(v << (5 - bits)) & 31];
  return out;
}
function unbase32(s) {
  let bits = 0, v = 0; const out = [];
  for (const ch of s.replace(/=+$/, '').toUpperCase()) { v = (v << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export function totp(secret, at = Date.now(), step = 0) {
  const counter = Math.floor(at / 30000) + step;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', unbase32(secret)).update(msg).digest();
  const o = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}

export function verifyJwt(secret, token) {
  const [h, b, s] = String(token || '').split('.');
  if (!s) return null;
  const want = createHmac('sha256', secret).update(`${h}.${b}`).digest('base64url');
  if (want !== s) return null;
  const p = JSON.parse(Buffer.from(b, 'base64url').toString());
  if (p.exp && p.exp < Date.now() / 1000) return null;
  return p;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };

export async function startGateway({ webDir, postgrestUrl, jwtSecret, dbConfig, httpsPort, httpPort, cert, key, universityUrl = '', log = () => {} }) {
  const db = new pg.Pool({ ...dbConfig, max: 4 });
  const anonKey = signJwt(jwtSecret, { role: 'anon', iss: 'busna-e2e', iat: 1700000000, exp: 4102444800 });
  const serviceKey = signJwt(jwtSecret, { role: 'service_role', iss: 'busna-e2e', iat: 1700000000, exp: 4102444800 });
  const publicUrl = `https://127.0.0.1:${httpsPort}`;
  const internalUrl = `http://127.0.0.1:${httpPort}`;
  const refresh = new Map();   // refresh token -> { id, aal, amr }
  const factors = new Map();   // user id -> [{ id, factor_type, status, friendly_name, secret, created_at, updated_at }]
  const challenges = new Map(); // challenge id -> { factorId, expires }
  const tap = { charges: new Map(), n: 0, calls: [] };

  // ------------------------------------------------------------------ helpers
  const send = (res, code, data, headers = {}) => {
    const body = data === undefined ? '' : typeof data === 'string' ? data : JSON.stringify(data);
    res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
    res.end(body);
  };
  const readBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
  const userJson = (u) => ({
    id: u.id, aud: 'authenticated', role: 'authenticated', phone: u.phone, phone_confirmed_at: u.phone_confirmed_at,
    confirmed_at: u.phone_confirmed_at, created_at: u.created_at, updated_at: u.created_at,
    app_metadata: { provider: 'phone', providers: ['phone'] }, user_metadata: {}, identities: [],
    factors: (factors.get(u.id) || []).map(({ secret, ...f }) => f),
  });
  // like Supabase Auth: aal1 after the SMS code, aal2 after a TOTP challenge (amr lists the methods)
  const session = (u, aal = 'aal1', amr = null) => {
    const now = Math.floor(Date.now() / 1000);
    const methods = amr || [{ method: 'otp', timestamp: now }];
    const access = signJwt(jwtSecret, { sub: u.id, role: 'authenticated', aud: 'authenticated', phone: u.phone,
      iat: now, exp: now + ACCESS_TTL, session_id: randomUUID(), aal, amr: methods });
    const rt = randomBytes(24).toString('hex');
    refresh.set(rt, { id: u.id, aal, amr: methods });
    return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL, expires_at: now + ACCESS_TTL, refresh_token: rt, user: userJson(u) };
  };
  const authErr = (res, status, error_code, msg) => send(res, status, { code: status, error_code, msg });
  const phoneOf = (p) => String(p || '').replace(/^\+/, '');

  // the edge functions' view of the database: PostgREST, like the deployed functions (env.ts)
  async function rpc(bearer, fn, args) {
    const r = await fetch(`${postgrestUrl}/rpc/${fn}`, {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args || {}),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok) {
      if (r.status === 401) throw new RpcError('session_expired');
      throw new RpcError(data && data.code === 'P0001' && typeof data.message === 'string' ? data.message : 'server');
    }
    return data;
  }
  const deps = {
    fetch: (u, init) => fetch(u, init),
    tapBase: `${internalUrl}/__tap/v2`,
    appUrl: publicUrl,
    webhookUrl: `${publicUrl}/functions/v1/pay-webhook`,
    allowedOrigin: publicUrl,
    serviceRpc: (fn, args) => rpc(serviceKey, fn, args),
    userRpc: (jwt, fn, args) => rpc(jwt, fn, args),
    cronSecret: 'local-e2e-cron-secret',
    log: (event, data) => log(`edge ${event} ${data ? JSON.stringify(data) : ''}`),
  };
  const EDGE = { 'pay-create': handlePayCreate, 'pay-status': handlePayStatus, 'pay-webhook': handleWebhook, 'pay-reconcile': handlePayReconcile };

  async function toRequest(req, body) {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    return new Request(`${publicUrl}${req.url}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
  }

  // -------------------------------------------------------------- mock Tap
  async function mockTap(req, res, path, body) {
    const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (path === '/__tap/v2/charges' && req.method === 'POST') {
      const b = JSON.parse(body.toString() || '{}');
      const id = `chg_E2E${String(++tap.n).padStart(6, '0')}`;
      const c = { id, status: 'INITIATED', amount: b.amount, currency: b.currency, metadata: b.metadata, live_mode: false,
        reference: { transaction: b.reference?.transaction, order: b.reference?.order, gateway: '', payment: `E2EPAY${tap.n}` },
        transaction: { url: `https://checkout.tap.company/mock/${id}`, created: String(Date.now()) },
        redirect: b.redirect, post: b.post, _key: key };
      tap.charges.set(id, c);
      tap.calls.push({ op: 'create', id, key, amount: b.amount, metadata: b.metadata });
      const { _key, ...out } = c;
      return send(res, 200, out);
    }
    const m = /^\/__tap\/v2\/charges\/(chg_\w+)$/.exec(path);
    if (m && req.method === 'GET') {
      const c = tap.charges.get(m[1]);
      tap.calls.push({ op: 'get', id: m[1], key });
      if (!c || c._key !== key) return send(res, 404, { errors: [{ code: '404' }] });
      const { _key, ...out } = c;
      return send(res, 200, out);
    }
    // test control: POST /__tap/control/<id> { status, webhook } → sets Tap's status, optionally sends
    // the signed webhook (as Tap would), and returns where Tap would send the browser back
    const ctl = /^\/__tap\/control\/(chg_\w+)$/.exec(path);
    if (ctl && req.method === 'POST' && !req.socket.encrypted) {
      const c = tap.charges.get(ctl[1]);
      if (!c) return send(res, 404, { error: 'unknown charge' });
      const b = JSON.parse(body.toString() || '{}');
      if (b.status) c.status = b.status;
      let hook = null;
      if (b.webhook) {
        const { _key, transaction, redirect, post, ...charge } = c;
        const hash = await hmacSha256Hex(c._key, webhookHashInput(charge));
        const r = await handleWebhook(new Request(`${publicUrl}/functions/v1/pay-webhook`, {
          method: 'POST', headers: { 'content-type': 'application/json', hashstring: hash }, body: JSON.stringify(charge),
        }), deps);
        hook = { status: r.status, body: await r.json().catch(() => null) };
      }
      return send(res, 200, { redirect: c.redirect?.url || null, webhook: hook });
    }
    if (path === '/__tap/calls' && !req.socket.encrypted) return send(res, 200, tap.calls);
    return send(res, 404, { error: 'mock tap: not found' });
  }

  // ---------------------------------------------------------------- router
  async function handle(req, res) {
    const url = new URL(req.url, publicUrl);
    const path = url.pathname;
    const body = ['GET', 'HEAD'].includes(req.method) ? Buffer.alloc(0) : await readBody(req);
    try {
      if (path.startsWith('/rest/v1/')) {
        const headers = {};
        for (const h of ['authorization', 'content-type', 'accept', 'prefer', 'content-profile', 'accept-profile', 'range']) {
          if (req.headers[h]) headers[h] = req.headers[h];
        }
        if (!headers.authorization && req.headers.apikey) headers.authorization = `Bearer ${req.headers.apikey}`;
        const r = await fetch(`${postgrestUrl}/${path.slice('/rest/v1/'.length)}${url.search}`, {
          method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
        });
        const out = Buffer.from(await r.arrayBuffer());
        const h = { 'Content-Type': r.headers.get('content-type') || 'application/json' };
        if (r.headers.get('content-range')) h['Content-Range'] = r.headers.get('content-range');
        res.writeHead(r.status, h);
        return res.end(out);
      }
      if (path.startsWith('/auth/v1/')) return await auth(req, res, path.slice('/auth/v1'.length), url, body);
      if (path.startsWith('/functions/v1/')) {
        const fn = EDGE[path.slice('/functions/v1/'.length)];
        if (!fn) return send(res, 404, { error: 'not_found' });
        const r = await fn(await toRequest(req, body), deps);
        const h = {};
        r.headers.forEach((v, k) => { h[k] = v; });
        res.writeHead(r.status, h);
        return res.end(Buffer.from(await r.arrayBuffer()));
      }
      if (path.startsWith('/__tap/')) return await mockTap(req, res, path, body);
      if (path === '/config.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(`// generated by scripts/e2e for this run only\nexport default ${JSON.stringify({ SUPABASE_URL: publicUrl, SUPABASE_ANON_KEY: anonKey, VAPID_PUBLIC_KEY: 'YOUR-VAPID-PUBLIC-KEY', universityUrl })};\n`);
      }
      // static web/
      const rel = normalize(decodeURIComponent(path === '/' ? '/index.html' : path)).replace(/^([/\\])+/, '');
      const file = join(webDir, rel);
      if (!file.startsWith(webDir + sep) || rel === 'config.js') return send(res, 404, { error: 'not found' });
      const data = await readFile(file).catch(() => null);
      if (!data) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      return res.end(data);
    } catch (e) {
      log(`gateway error ${req.method} ${path}: ${e.message}`);
      if (!res.headersSent) send(res, 500, { error: 'server' });
    }
  }

  // ------------------------------------------------------------------ auth
  async function auth(req, res, path, url, body) {
    const b = body.length ? JSON.parse(body.toString()) : {};
    if (path === '/otp' && req.method === 'POST') {
      const phone = phoneOf(b.phone);
      if (!/^9665\d{8}$/.test(phone)) return authErr(res, 400, 'validation_failed', 'Invalid phone number format');
      // like Supabase: the user row exists from the OTP request on, unconfirmed until verified
      await db.query(`insert into auth.users(id, phone, phone_confirmed_at) select $1, $2, null
                       where not exists (select 1 from auth.users where phone = $2)`, [randomUUID(), phone]);
      return send(res, 200, { message_id: `e2e-${Date.now()}` });
    }
    if (path === '/verify' && req.method === 'POST') {
      const phone = phoneOf(b.phone);
      const { rows } = await db.query(`select id, phone, created_at, phone_confirmed_at from auth.users where phone = $1`, [phone]);
      if (!rows.length || String(b.token) !== DEV_OTP) return authErr(res, 403, 'otp_expired', 'Token has expired or is invalid');
      const u = (await db.query(`update auth.users set phone_confirmed_at = coalesce(phone_confirmed_at, now()) where id = $1
                                 returning id, phone, created_at, phone_confirmed_at`, [rows[0].id])).rows[0];
      return send(res, 200, session(u));
    }
    if (path === '/token' && url.searchParams.get('grant_type') === 'refresh_token') {
      const r = refresh.get(b.refresh_token);
      if (!r) return authErr(res, 400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
      refresh.delete(b.refresh_token);
      const { rows } = await db.query(`select id, phone, created_at, phone_confirmed_at from auth.users where id = $1`, [r.id]);
      return send(res, 200, session(rows[0], r.aal, r.amr));
    }
    const claims = verifyJwt(jwtSecret, String(req.headers.authorization || '').replace(/^Bearer /, ''));
    if (path === '/user' && req.method === 'GET') {
      if (!claims?.sub) return authErr(res, 401, 'bad_jwt', 'invalid JWT');
      const { rows } = await db.query(`select id, phone, created_at, phone_confirmed_at from auth.users where id = $1`, [claims.sub]);
      return rows.length ? send(res, 200, userJson(rows[0])) : authErr(res, 404, 'user_not_found', 'User not found');
    }
    // MFA (TOTP): enroll, challenge, verify, unenroll
    const fm = /^\/factors(?:\/([\w-]+))?(?:\/(challenge|verify))?$/.exec(path);
    if (fm) {
      if (!claims?.sub) return authErr(res, 401, 'bad_jwt', 'invalid JWT');
      const list = factors.get(claims.sub) || [];
      factors.set(claims.sub, list);
      const [, fid, op] = fm;
      if (!fid && req.method === 'POST') {
        if (b.factor_type !== 'totp') return authErr(res, 422, 'mfa_factor_type_not_supported', 'only totp in the e2e gateway');
        if (list.some((f) => f.friendly_name === (b.friendly_name || '') && b.friendly_name)) return authErr(res, 422, 'mfa_factor_name_conflict', 'A factor with the friendly name already exists');
        const now = new Date().toISOString();
        const f = { id: randomUUID(), factor_type: 'totp', status: 'unverified', friendly_name: b.friendly_name || '', secret: base32(randomBytes(20)), created_at: now, updated_at: now };
        list.push(f);
        const uri = `otpauth://totp/${encodeURIComponent(b.issuer || 'busna-e2e')}:${claims.phone}?secret=${f.secret}&issuer=${encodeURIComponent(b.issuer || 'busna-e2e')}`;
        return send(res, 200, { id: f.id, type: 'totp', friendly_name: f.friendly_name, totp: { qr_code: '<svg xmlns="http://www.w3.org/2000/svg"/>', secret: f.secret, uri } });
      }
      const f = list.find((x) => x.id === fid);
      if (!f) return authErr(res, 404, 'mfa_factor_not_found', 'Factor not found');
      if (!op && req.method === 'DELETE') {
        list.splice(list.indexOf(f), 1);
        return send(res, 200, { id: f.id });
      }
      if (op === 'challenge' && req.method === 'POST') {
        const id = randomUUID();
        const expires = Math.floor(Date.now() / 1000) + 300;
        challenges.set(id, { factorId: f.id, expires });
        return send(res, 200, { id, type: 'totp', expires_at: expires });
      }
      if (op === 'verify' && req.method === 'POST') {
        const ch = challenges.get(b.challenge_id);
        if (!ch || ch.factorId !== f.id || ch.expires < Date.now() / 1000) return authErr(res, 422, 'mfa_challenge_expired', 'Challenge expired');
        const code = String(b.code || '');
        if (![-1, 0, 1].some((st) => totp(f.secret, Date.now(), st) === code)) return authErr(res, 422, 'mfa_verification_failed', 'Invalid TOTP code entered');
        challenges.delete(b.challenge_id);
        f.status = 'verified';
        f.updated_at = new Date().toISOString();
        const { rows } = await db.query(`select id, phone, created_at, phone_confirmed_at from auth.users where id = $1`, [claims.sub]);
        const now = Math.floor(Date.now() / 1000);
        return send(res, 200, session(rows[0], 'aal2', [{ method: 'totp', timestamp: now }, ...(claims.amr || [])]));
      }
    }
    if (path === '/logout' && req.method === 'POST') {
      if (claims?.sub) for (const [k, v] of refresh) if (v.id === claims.sub) refresh.delete(k);
      res.writeHead(204);
      return res.end();
    }
    return authErr(res, 404, 'not_found', 'not implemented in the e2e gateway');
  }

  const secure = https.createServer({ cert, key }, handle);
  const plain = http.createServer(handle);
  await new Promise((r) => secure.listen(httpsPort, '127.0.0.1', r));
  await new Promise((r) => plain.listen(httpPort, '127.0.0.1', r));
  return {
    publicUrl, internalUrl, anonKey, serviceKey,
    /** An access token as Supabase Auth would issue it after sign-in (aal1, or aal2 for MFA tests). */
    tokenFor: async (phone, aal = 'aal1') => {
      const { rows } = await db.query(`select id, phone, created_at, phone_confirmed_at from auth.users where phone = $1`, [phoneOf(phone)]);
      if (!rows.length) throw new Error(`no user ${phone}`);
      return session(rows[0], aal).access_token;
    },
    /** The TOTP secret a user enrolled through the UI (tests type the current code like an authenticator app). */
    totpSecret: (userId) => (factors.get(userId) || []).find((f) => f.factor_type === 'totp')?.secret || null,
    async close() {
      await new Promise((r) => secure.close(r));
      await new Promise((r) => plain.close(r));
      secure.closeAllConnections?.();
      plain.closeAllConnections?.();
      await db.end();
    },
  };
}
