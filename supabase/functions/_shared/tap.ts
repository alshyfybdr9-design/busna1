// Tap Payments: the small part of the API we use, as pure functions (no Deno or Supabase imports),
// so the same file runs in the edge functions (Deno) and in the local Node tests (mock Tap server).
//
// Tap API v2 endpoints used (Authorization: Bearer <the company's secret key>):
//   POST https://api.tap.company/v2/charges        create a charge   https://developers.tap.company/reference/create-a-charge
//   GET  https://api.tap.company/v2/charges/{id}   retrieve a charge https://developers.tap.company/reference/retrieve-a-charge
// Webhook ("post.url" of the charge) and its `hashstring` header:   https://developers.tap.company/docs/webhook
// Charge statuses: INITIATED, ABANDONED, CANCELLED, FAILED, DECLINED, RESTRICTED, CAPTURED, VOID,
// TIMEDOUT, UNKNOWN (https://developers.tap.company/docs/charge-status). Only CAPTURED means paid.
//
// Rules (docs/security.md R-70..R-75): the amount comes from our database, never from the client; a
// webhook body is only a hint (its signature is checked, then the charge is RE-FETCHED from Tap and only
// the fetched charge is used); the redirect back to the app never marks anything paid.

export const TAP_API_BASE = 'https://api.tap.company/v2';
export const CHARGE_ID = /^chg_[A-Za-z0-9_]{4,96}$/;

export type TapCharge = {
  id: string;
  status: string;
  amount: number | string;
  currency: string;
  metadata?: Record<string, string>;
  reference?: { transaction?: string; order?: string; payment?: string; gateway?: string };
  transaction?: { url?: string; created?: string | number };
  receipt?: { id?: string };
  live_mode?: boolean;
};

export type ChargeContext = {
  payment_id: string;
  invoice_id: string;
  company_id: string;
  amount_halalas: number;
  currency: string;
  status: string;
  tap_charge_id: string | null;
  invoice_no: number;
  invoice_amount_halalas?: number;   // the invoice's CURRENT amount (P4-1)
  live_mode?: boolean;               // the company's expected Tap mode (P4-6)
  kind?: 'platform';                 // stage 6: a company paying the platform's invoice
  payer_name: string;
  payer_phone: string | null;
};

export class TapError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

/** Tap amounts are in riyals with 2 decimals for SAR; ours are integer halalas. */
export function toHalalas(amount: number | string): number {
  const n = typeof amount === 'string' ? Number(amount) : amount;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new TapError('bad_amount');
  return Math.round(n * 100);
}
export function tapAmount(halalas: number): string {
  if (!Number.isInteger(halalas) || halalas <= 0) throw new TapError('bad_amount');
  return (halalas / 100).toFixed(2);
}

/**
 * The string Tap signs for a charge webhook (docs: "Webhook" → "hashstring"):
 *   x_id{id}x_amount{amount}x_currency{currency}x_gateway_reference{reference.gateway}
 *   x_payment_reference{reference.payment}x_status{status}x_created{transaction.created}
 * with the amount rounded to the currency's decimals (2 for SAR).
 */
export function webhookHashInput(c: TapCharge): string {
  const decimals = ['KWD', 'BHD', 'OMR', 'JOD'].includes(String(c.currency).toUpperCase()) ? 3 : 2;
  const amount = Number(c.amount).toFixed(decimals);
  return `x_id${c.id}x_amount${amount}x_currency${c.currency}`
    + `x_gateway_reference${c.reference?.gateway ?? ''}x_payment_reference${c.reference?.payment ?? ''}`
    + `x_status${c.status}x_created${c.transaction?.created ?? ''}`;
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time comparison of two hex strings (R-72). */
export function safeEqualHex(a: string, b: string): boolean {
  const x = String(a || '').toLowerCase();
  const y = String(b || '').toLowerCase();
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

export async function verifyWebhookSignature(body: TapCharge, hashstring: string | null, secret: string): Promise<boolean> {
  if (!hashstring || !body || typeof body.id !== 'string' || !CHARGE_ID.test(body.id)) return false;
  const expected = await hmacSha256Hex(secret, webhookHashInput(body));
  return safeEqualHex(expected, hashstring);
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function tapRequest(fetchImpl: Fetch, base: string, secret: string, method: string, path: string, body?: unknown): Promise<TapCharge> {
  let res: Response;
  try {
    res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new TapError('tap_unreachable');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || typeof data.id !== 'string' || !CHARGE_ID.test(data.id)) {
    throw new TapError('tap_error', res.status);
  }
  return data as TapCharge;
}

export function getTapCharge(fetchImpl: Fetch, base: string, secret: string, chargeId: string): Promise<TapCharge> {
  if (!CHARGE_ID.test(chargeId)) throw new TapError('bad_charge_id');
  return tapRequest(fetchImpl, base, secret, 'GET', `/charges/${encodeURIComponent(chargeId)}`);
}

/** Body of POST /v2/charges. Everything money-related comes from our database row (ctx). */
export function chargeRequest(ctx: ChargeContext, redirectUrl: string, webhookUrl: string) {
  const phone = (ctx.payer_phone || '').replace(/^\+966/, '');
  return {
    amount: Number(tapAmount(ctx.amount_halalas)),
    currency: ctx.currency,
    threeDSecure: true,
    save_card: false,
    customer_initiated: true,
    description: ctx.kind === 'platform' ? `Busna platform invoice P-${ctx.invoice_no}` : `Busna invoice ${ctx.invoice_no}`,  // no child name goes to Tap
    metadata: { payment_id: ctx.payment_id, invoice_id: ctx.invoice_id, company_id: ctx.company_id,
                ...(ctx.kind === 'platform' ? { kind: 'platform' } : {}) },
    reference: { transaction: ctx.payment_id, order: String(ctx.invoice_no) },
    receipt: { email: false, sms: false },
    customer: {
      first_name: (ctx.payer_name || (ctx.kind === 'platform' ? 'صاحب الشركة' : 'ولي أمر')).slice(0, 40),
      ...(phone ? { phone: { country_code: '966', number: phone } } : {}),
    },
    source: { id: 'src_all' },
    post: { url: webhookUrl },
    redirect: { url: redirectUrl },
  };
}

export function createTapCharge(fetchImpl: Fetch, base: string, secret: string, ctx: ChargeContext,
                                redirectUrl: string, webhookUrl: string): Promise<TapCharge> {
  return tapRequest(fetchImpl, base, secret, 'POST', '/charges', chargeRequest(ctx, redirectUrl, webhookUrl));
}

/** Does a charge (as Tap returned it) belong to this payment row, for this exact amount? */
export function chargeMatches(charge: TapCharge, ctx: ChargeContext): string | null {
  if (ctx.tap_charge_id && charge.id !== ctx.tap_charge_id) return 'charge_id';
  if (String(charge.currency).toUpperCase() !== ctx.currency) return 'currency';
  let amount: number;
  try { amount = toHalalas(charge.amount); } catch { return 'amount'; }
  if (amount !== ctx.amount_halalas) return 'amount';
  const m = charge.metadata || {};
  if (m.payment_id !== ctx.payment_id || m.invoice_id !== ctx.invoice_id || m.company_id !== ctx.company_id) return 'metadata';
  if ((ctx.kind === 'platform') !== (m.kind === 'platform')) return 'metadata';   // a charge of one kind never settles the other
  // P5-3: fail closed for a live company (Tap must say live_mode: true); a test company refuses a live charge
  if (ctx.live_mode === true && charge.live_mode !== true) return 'live_mode';
  if (ctx.live_mode === false && charge.live_mode === true) return 'live_mode';
  return null;
}

/** Arguments for public.confirm_tap_charge, taken ONLY from a charge fetched from Tap. */
export function confirmArgs(paymentId: string, fetched: TapCharge) {
  let amount: number | null = null;
  try { amount = toHalalas(fetched.amount); } catch { amount = null; }
  return {
    p_payment: paymentId,
    p_charge_id: fetched.id,
    p_status: String(fetched.status || ''),
    p_amount_halalas: amount,
    p_currency: String(fetched.currency || ''),
    p_metadata: fetched.metadata || {},
    p_reference: fetched.reference?.payment || fetched.receipt?.id || null,
    // P4-6: the database refuses a charge of the other mode (test vs live)
    p_live_mode: typeof fetched.live_mode === 'boolean' ? fetched.live_mode : null,
  };
}

/** Only send parents to Tap's own payment pages. */
export function isTapPayUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'tap.company' || u.hostname.endsWith('.tap.company'));
  } catch {
    return false;
  }
}
