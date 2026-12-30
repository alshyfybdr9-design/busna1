// Web Push without dependencies (WebCrypto only; runs in Deno and Node 22).
//   RFC 8291  Message Encryption for Web Push (aes128gcm content coding, RFC 8188)
//   RFC 8292  VAPID (ES256 JWT in the Authorization header)
// Keys are base64url strings: the VAPID public key is the 65-byte uncompressed P-256 point, the
// private key its 32-byte scalar (what `npx web-push generate-vapid-keys` prints).

export type PushSubscription = { endpoint: string; p256dh: string; auth: string };
export type VapidKeys = { publicKey: string; privateKey: string; subject: string };

const enc = new TextEncoder();

export function b64uDecode(s: string): Uint8Array {
  const b = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64uEncode(bytes: Uint8Array | ArrayBuffer): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function ecJwk(publicRaw: Uint8Array, privateRaw?: Uint8Array): JsonWebKey {
  if (publicRaw.length !== 65 || publicRaw[0] !== 4) throw new Error('bad_public_key');
  const jwk: JsonWebKey = { kty: 'EC', crv: 'P-256', x: b64uEncode(publicRaw.slice(1, 33)), y: b64uEncode(publicRaw.slice(33, 65)), ext: true };
  if (privateRaw) {
    if (privateRaw.length !== 32) throw new Error('bad_private_key');
    jwk.d = b64uEncode(privateRaw);
  }
  return jwk;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** Test hook: fixed salt and server key pair (RFC 8291 §5 example). Never used in production. */
export type EncryptFixture = { salt: Uint8Array; serverPublic: Uint8Array; serverPrivate: Uint8Array };

/** RFC 8291: encrypts `payload` for one subscription. Returns the full aes128gcm body (one record). */
export async function encryptPayload(payload: Uint8Array, sub: { p256dh: string; auth: string }, fixture?: EncryptFixture): Promise<Uint8Array> {
  const uaPublic = b64uDecode(sub.p256dh);
  const authSecret = b64uDecode(sub.auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error('bad_subscription_keys');
  if (payload.length > 3993) throw new Error('payload_too_large');   // 4096 - 16 tag - 1 delimiter - 86 header

  let asPublic: Uint8Array;
  let asPrivate: CryptoKey;
  if (fixture) {
    asPublic = fixture.serverPublic;
    asPrivate = await crypto.subtle.importKey('jwk', ecJwk(fixture.serverPublic, fixture.serverPrivate), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  } else {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
    asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    asPrivate = pair.privateKey;
  }
  const salt = fixture ? fixture.salt : crypto.getRandomValues(new Uint8Array(16));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asPrivate, 256));

  const ikm = await hkdf(authSecret, ecdh, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(payload, new Uint8Array([2]))));
  const rs = 4096;
  const header = concat(salt, new Uint8Array([(rs >>> 24) & 255, (rs >>> 16) & 255, (rs >>> 8) & 255, rs & 255, asPublic.length]), asPublic);
  return concat(header, cipher);
}

/** RFC 8292: `vapid t=<jwt>, k=<public key>` for the endpoint's origin. Valid 12 h. */
export async function vapidAuthorization(endpoint: string, vapid: VapidKeys, nowSeconds = Math.floor(Date.now() / 1000)): Promise<string> {
  const aud = new URL(endpoint).origin;
  const header = b64uEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64uEncode(enc.encode(JSON.stringify({ aud, exp: nowSeconds + 12 * 3600, sub: vapid.subject })));
  const key = await crypto.subtle.importKey('jwk', ecJwk(b64uDecode(vapid.publicKey), b64uDecode(vapid.privateKey)),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // WebCrypto returns r||s (IEEE P1363), which is exactly the JWS ES256 signature format
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`));
  return `vapid t=${header}.${claims}.${b64uEncode(sig)}, k=${vapid.publicKey}`;
}

export type SendResult = { status: number; gone: boolean };

/**
 * P5-2: only the browsers' push services (same list as app.push_endpoint_ok in the database): https,
 * no IP literal, no port, no userinfo. Anything else is never contacted (no SSRF from push-send).
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+(\.[a-z0-9-]+)*\.notify\.windows\.com$/];
export function pushEndpointOk(endpoint: string): boolean {
  if (typeof endpoint !== 'string' || endpoint.length > 1000 || !/^https:\/\/[^\s]+$/.test(endpoint)) return false;
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  // the raw authority must be exactly the host (no "user@", no ":443")
  const authority = endpoint.slice(8).split(/[/?#]/)[0];
  if (authority !== url.hostname) return false;
  return PUSH_HOSTS.some((re) => re.test(url.hostname));
}

/** Sends one push. `gone` = the subscription no longer exists (404/410): delete it. */
export async function sendPush(
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>,
  sub: PushSubscription, payload: unknown, vapid: VapidKeys,
  opts: { ttl?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high'; topic?: string } = {},
): Promise<SendResult> {
  if (!pushEndpointOk(sub.endpoint)) throw new Error('bad_endpoint');
  const body = await encryptPayload(enc.encode(JSON.stringify(payload)), sub);
  const headers: Record<string, string> = {
    Authorization: await vapidAuthorization(sub.endpoint, vapid),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(opts.ttl ?? 3600),
    Urgency: opts.urgency || 'normal',
  };
  if (opts.topic) headers.Topic = opts.topic;
  const res = await fetchFn(sub.endpoint, { method: 'POST', headers, body, redirect: 'error' });
  await res.arrayBuffer().catch(() => null);
  return { status: res.status, gone: res.status === 404 || res.status === 410 };
}
