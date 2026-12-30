// The three payment edge functions as plain request handlers. All I/O comes in through `deps`, so the
// local Node tests run them against the local database and a mock Tap server (tests/db/11-pay-edge).
//
//   pay-create   parent (JWT) → create_payment as that user → open (or continue) the Tap charge with
//                the amount from OUR row → remember the charge id → return only the Tap page URL.
//   pay-webhook  Tap → check `hashstring` → RE-FETCH the charge from Tap → confirm_tap_charge.
//                The webhook body is never trusted for amount or status. Replays change nothing.
//   pay-status   parent (JWT), from the return page → owns the payment? → if still pending, re-fetch
//                the charge from Tap and confirm it → return the payment state.
import {
  CHARGE_ID, TapError, type ChargeContext, type TapCharge, chargeMatches, confirmArgs, createTapCharge,
  getTapCharge, isTapPayUrl, verifyWebhookSignature,
} from './tap.ts';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type Deps = {
  fetch: Fetch;                                                   // used for Tap only
  tapBase: string;                                                // https://api.tap.company/v2
  appUrl: string;                                                 // https://app.example.sa (no trailing /)
  webhookUrl: string;                                             // .../functions/v1/pay-webhook
  allowedOrigin: string;                                          // CORS for pay-create / pay-status
  serviceRpc: (fn: string, args: Record<string, unknown>) => Promise<any>;            // as service_role
  userRpc: (jwt: string, fn: string, args: Record<string, unknown>) => Promise<any>;  // as the parent
  payUrlOk?: (url: string | undefined) => boolean;                // default: https on *.tap.company
  log?: (event: string, data?: Record<string, unknown>) => void;  // never secrets or personal data
};

export class RpcError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 64 * 1024;

function json(deps: Deps | null, status: number, data: unknown, cors = false): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (cors && deps) {
    headers['Access-Control-Allow-Origin'] = deps.allowedOrigin;
    headers['Vary'] = 'Origin';
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function preflight(deps: Deps): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': deps.allowedOrigin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    },
  });
}

function bearer(req: Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') || '');
  return m ? m[1] : null;
}

async function readJson(req: Request): Promise<any> {
  const text = await req.text();
  if (text.length > MAX_BODY) throw new RpcError('too_large');
  try { return JSON.parse(text); } catch { throw new RpcError('invalid_input'); }
}

const CLIENT_ERRORS = new Set(['not_found', 'invoice_not_payable', 'payment_pending', 'rate_limited', 'invalid_input']);
function clientError(deps: Deps, ex: unknown): Response {
  const code = ex instanceof RpcError ? ex.code : ex instanceof TapError ? ex.message : 'server';
  if (code === 'session_expired' || code === 'not_authenticated') return json(deps, 401, { error: 'session_expired' }, true);
  if (CLIENT_ERRORS.has(code)) return json(deps, code === 'not_found' ? 404 : 409, { error: code }, true);
  if (code === 'tap_key_missing' || ex instanceof TapError) {
    deps.log?.('pay_unavailable', { code });
    return json(deps, 503, { error: 'pay_unavailable' }, true);
  }
  deps.log?.('pay_error', { code });
  return json(deps, 500, { error: 'server' }, true);
}

/** Confirm a payment from a charge FETCHED from Tap (never from a webhook body or a redirect). */
async function confirmFetched(deps: Deps, paymentId: string, fetched: TapCharge) {
  return deps.serviceRpc('confirm_tap_charge', confirmArgs(paymentId, fetched));
}

// ------------------------------------------------------------------ pay-create
export async function handlePayCreate(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return preflight(deps);
  if (req.method !== 'POST') return json(deps, 405, { error: 'method' }, true);
  const jwt = bearer(req);
  if (!jwt) return json(deps, 401, { error: 'session_expired' }, true);
  try {
    const body = await readJson(req);
    const invoiceId = String(body?.invoice_id || '');
    if (!UUID.test(invoiceId)) return json(deps, 400, { error: 'invalid_input' }, true);
    const urlOk = deps.payUrlOk || isTapPayUrl;

    for (let attempt = 0; attempt < 2; attempt++) {
      // as the parent: proves the invoice is theirs, due, and gives the (reused) payment id
      const paymentId: string = await deps.userRpc(jwt, 'create_payment', { p_invoice: invoiceId });
      const ctx: ChargeContext = await deps.serviceRpc('pay_charge_context', { p_payment: paymentId });
      const secret: string = await deps.serviceRpc('pay_tap_secret', { p_company: ctx.company_id });

      if (ctx.tap_charge_id) {
        // a Tap page was already opened for this payment: continue it, or settle it and start again
        const fetched = await getTapCharge(deps.fetch, deps.tapBase, secret, ctx.tap_charge_id);
        if (String(fetched.status).toUpperCase() === 'INITIATED' && !chargeMatches(fetched, ctx) && urlOk(fetched.transaction?.url)) {
          return json(deps, 200, { url: fetched.transaction!.url }, true);
        }
        const r = await confirmFetched(deps, paymentId, fetched);
        if (r?.status === 'captured' || r?.invoice_status === 'paid') return json(deps, 200, { status: 'paid' }, true);
        if (r?.status === 'pending') return json(deps, 409, { error: 'payment_pending' }, true);
        continue;   // failed / canceled: create_payment opens a new payment
      }

      const redirect = `${deps.appUrl}/#/pay/return?pid=${paymentId}`;
      const charge = await createTapCharge(deps.fetch, deps.tapBase, secret, ctx, redirect, deps.webhookUrl);
      const wrong = chargeMatches(charge, { ...ctx, tap_charge_id: null });
      if (wrong || !urlOk(charge.transaction?.url)) {
        deps.log?.('tap_charge_unexpected', { reason: wrong || 'url' });
        return json(deps, 503, { error: 'pay_unavailable' }, true);
      }
      await deps.serviceRpc('attach_tap_charge', { p_payment: paymentId, p_charge_id: charge.id });
      return json(deps, 200, { url: charge.transaction!.url }, true);
    }
    return json(deps, 409, { error: 'payment_pending' }, true);
  } catch (ex) {
    return clientError(deps, ex);
  }
}

// ----------------------------------------------------------------- pay-webhook
export async function handleWebhook(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== 'POST') return json(null, 405, { error: 'method' });
  let body: any;
  try { body = await readJson(req); } catch { return json(null, 400, { error: 'invalid_input' }); }
  const chargeId = typeof body?.id === 'string' ? body.id : '';
  if (!CHARGE_ID.test(chargeId)) return json(null, 400, { error: 'invalid_input' });

  // which company's key signs this? Find our payment by the charge id (or the payment id Tap echoes back)
  let ctx: ChargeContext | null = null;
  try {
    ctx = await deps.serviceRpc('pay_charge_context', { p_charge_id: chargeId });
  } catch {
    const pid = body?.metadata?.payment_id;
    if (typeof pid === 'string' && UUID.test(pid)) {
      try { ctx = await deps.serviceRpc('pay_charge_context', { p_payment: pid }); } catch { ctx = null; }
    }
  }
  if (!ctx || (ctx.tap_charge_id && ctx.tap_charge_id !== chargeId)) {
    deps.log?.('webhook_unknown_charge');
    return json(null, 200, { ok: true, ignored: true });           // not ours: tell Tap to stop retrying
  }

  try {
    const secret: string = await deps.serviceRpc('pay_tap_secret', { p_company: ctx.company_id });
    if (!await verifyWebhookSignature(body, req.headers.get('hashstring'), secret)) {
      deps.log?.('webhook_bad_signature');
      return json(null, 401, { error: 'bad_signature' });
    }
    // R-73: the body is only a hint. Ask Tap for the charge and use ONLY that answer.
    const fetched = await getTapCharge(deps.fetch, deps.tapBase, secret, chargeId);
    const r = await confirmFetched(deps, ctx.payment_id, fetched);
    if (r?.ok === false) return json(null, 409, { ok: false, error: r.error });
    return json(null, 200, { ok: true, status: r?.status, changed: !!r?.changed });
  } catch (ex) {
    deps.log?.('webhook_error', { code: ex instanceof Error ? ex.message : 'error' });
    return json(null, 500, { error: 'server' });                    // Tap retries later
  }
}

// ------------------------------------------------------------------ pay-status
export async function handlePayStatus(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return preflight(deps);
  if (req.method !== 'POST') return json(deps, 405, { error: 'method' }, true);
  const jwt = bearer(req);
  if (!jwt) return json(deps, 401, { error: 'session_expired' }, true);
  let paymentId = '';
  try {
    const body = await readJson(req);
    paymentId = String(body?.payment_id || '');
    if (!UUID.test(paymentId)) return json(deps, 400, { error: 'invalid_input' }, true);
    const st = await deps.userRpc(jwt, 'my_payment', { p_payment: paymentId });   // ownership check
    if (st.status !== 'pending') return json(deps, 200, st, true);
    const ctx: ChargeContext = await deps.serviceRpc('pay_charge_context', { p_payment: paymentId });
    if (!ctx.tap_charge_id) return json(deps, 200, st, true);
    const secret: string = await deps.serviceRpc('pay_tap_secret', { p_company: ctx.company_id });
    try {
      const fetched = await getTapCharge(deps.fetch, deps.tapBase, secret, ctx.tap_charge_id);
      await confirmFetched(deps, paymentId, fetched);
    } catch (ex) {
      // Tap did not answer: the page keeps polling our database; the webhook settles it later
      deps.log?.('pay_status_tap_error', { code: ex instanceof Error ? ex.message : 'error' });
    }
    return json(deps, 200, await deps.userRpc(jwt, 'my_payment', { p_payment: paymentId }), true);
  } catch (ex) {
    return clientError(deps, ex);
  }
}
