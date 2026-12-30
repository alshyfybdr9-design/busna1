// The three payment edge functions as plain request handlers. All I/O comes in through `deps`, so the
// local Node tests run them against the local database and a mock Tap server (tests/db/11-pay-edge).
//
//   pay-create   parent (JWT) → create_payment as that user → open (or continue) the Tap charge with
//                the amount from OUR row → remember the charge id → return only the Tap page URL.
//   pay-webhook  Tap → check `hashstring` → RE-FETCH the charge from Tap → confirm_tap_charge.
//                The webhook body is never trusted for amount or status. Replays change nothing.
//   pay-status   parent (JWT), from the return page → owns the payment? → if still pending, re-fetch
//                the charge from Tap and confirm it → return the payment state.
//
// Stage 6: the same handlers also take `kind: 'platform'`: a company owner paying the PLATFORM's invoice
// with the platform's own Tap key (Vault tap_secret_platform). Each kind has its own database functions
// (below); the Tap metadata carries kind 'platform', so a charge of one kind never settles the other.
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
  cronSecret?: string;                                            // pay-reconcile: Bearer from pg_cron
  sleep?: (ms: number) => Promise<void>;                          // tests may speed this up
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
  if (code === 'tap_key_missing' || code === 'tap_key_mode' || ex instanceof TapError) {
    deps.log?.('pay_unavailable', { code });
    return json(deps, 503, { error: 'pay_unavailable' }, true);
  }
  deps.log?.('pay_error', { code });
  return json(deps, 500, { error: 'server' }, true);
}

// The database functions of each kind of payment.
type PayKind = {
  kind: 'fee' | 'platform';
  create: string; context: string; claim: string; attach: string; confirm: string; mine: string; check: string;
  rechecks: string;
  secret: (deps: Deps, companyId: string) => Promise<string>;
  returnPath: (paymentId: string) => string;
};
const FEE: PayKind = {
  kind: 'fee', create: 'create_payment', context: 'pay_charge_context', claim: 'pay_claim_charge', attach: 'attach_tap_charge',
  confirm: 'confirm_tap_charge', mine: 'my_payment', check: 'pay_status_check', rechecks: 'pay_due_rechecks',
  secret: (deps, companyId) => deps.serviceRpc('pay_tap_secret', { p_company: companyId }),
  returnPath: (pid) => `/#/pay/return?pid=${pid}`,
};
const PLATFORM: PayKind = {
  kind: 'platform', create: 'create_platform_payment', context: 'platform_pay_charge_context',
  claim: 'platform_pay_claim_charge', attach: 'attach_platform_charge', confirm: 'confirm_platform_charge',
  mine: 'my_platform_payment', check: 'platform_pay_status_check', rechecks: 'platform_pay_due_rechecks',
  secret: (deps) => deps.serviceRpc('platform_pay_tap_secret', {}),
  returnPath: (pid) => `/#/company/settings?pid=${pid}`,
};
const kindOf = (body: any): PayKind => (body?.kind === 'platform' ? PLATFORM : FEE);

/** Confirm a payment from a charge FETCHED from Tap (never from a webhook body or a redirect). */
async function confirmFetched(deps: Deps, paymentId: string, fetched: TapCharge, k: PayKind = FEE) {
  return deps.serviceRpc(k.confirm, confirmArgs(paymentId, fetched));
}

// ------------------------------------------------------------------ pay-create
const sleep = (deps: Deps, ms: number) => (deps.sleep ? deps.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));

/** Another pay-create is opening the Tap charge for this payment (P4-3): wait for it (max ~5 s). */
async function waitForCharge(deps: Deps, paymentId: string, k: PayKind): Promise<ChargeContext | null> {
  for (let i = 0; i < 20; i++) {
    await sleep(deps, 250);
    const ctx: ChargeContext = await deps.serviceRpc(k.context, { p_payment: paymentId });
    if (ctx.tap_charge_id || ctx.status !== 'pending') return ctx;
  }
  return null;
}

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
    const k = kindOf(body);

    for (let attempt = 0; attempt < 2; attempt++) {
      // as the parent: proves the invoice is theirs, due, and gives the (reused) payment id
      const paymentId: string = await deps.userRpc(jwt, k.create, { p_invoice: invoiceId });
      let ctx: ChargeContext = await deps.serviceRpc(k.context, { p_payment: paymentId });
      // P4-1: never open or continue a Tap page for another amount than the invoice's current one
      if (ctx.invoice_amount_halalas !== undefined && ctx.amount_halalas !== ctx.invoice_amount_halalas) {
        deps.log?.('pay_amount_stale');
        return json(deps, 409, { error: 'payment_pending' }, true);
      }
      const secret: string = await k.secret(deps, ctx.company_id);

      if (!ctx.tap_charge_id) {
        if (await deps.serviceRpc(k.claim, { p_payment: paymentId })) {
          const redirect = `${deps.appUrl}${k.returnPath(paymentId)}`;
          const charge = await createTapCharge(deps.fetch, deps.tapBase, secret, ctx, redirect, deps.webhookUrl);
          const wrong = chargeMatches(charge, { ...ctx, tap_charge_id: null });
          if (wrong || !urlOk(charge.transaction?.url)) {
            deps.log?.('tap_charge_unexpected', { reason: wrong || 'url' });
            return json(deps, 503, { error: 'pay_unavailable' }, true);
          }
          try {
            await deps.serviceRpc(k.attach, { p_payment: paymentId, p_charge_id: charge.id });
            return json(deps, 200, { url: charge.transaction!.url }, true);
          } catch (ex) {
            if (!(ex instanceof RpcError && ex.code === 'charge_mismatch')) throw ex;
            // someone attached another charge meanwhile: continue THAT one (ours is never shown)
            ctx = await deps.serviceRpc(k.context, { p_payment: paymentId });
            if (!ctx.tap_charge_id) return json(deps, 409, { error: 'payment_pending' }, true);
          }
        } else {
          const waited = await waitForCharge(deps, paymentId, k);
          if (!waited?.tap_charge_id) return json(deps, 409, { error: 'payment_pending' }, true);
          ctx = waited;
        }
      }

      // a Tap page was already opened for this payment: continue it, or settle it and start again
      const fetched = await getTapCharge(deps.fetch, deps.tapBase, secret, ctx.tap_charge_id!);
      if (String(fetched.status).toUpperCase() === 'INITIATED' && !chargeMatches(fetched, ctx) && urlOk(fetched.transaction?.url)) {
        return json(deps, 200, { url: fetched.transaction!.url }, true);
      }
      const r = await confirmFetched(deps, paymentId, fetched, k);
      if (r?.status === 'captured' || r?.invoice_status === 'paid') return json(deps, 200, { status: 'paid' }, true);
      if (r?.status === 'pending') return json(deps, 409, { error: 'payment_pending' }, true);
      // failed / canceled / refund_due: create_payment opens a new payment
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

  // which key signs this (a company's, or the platform's)? Find our payment by the charge id (or the
  // payment id Tap echoes back). The metadata kind is only a hint for where to look first.
  let ctx: ChargeContext | null = null;
  let k = kindOf(body?.metadata);
  const find = async (kind: PayKind): Promise<ChargeContext | null> => {
    try {
      return await deps.serviceRpc(kind.context, { p_charge_id: chargeId });
    } catch {
      const pid = body?.metadata?.payment_id;
      if (typeof pid === 'string' && UUID.test(pid)) {
        try { return await deps.serviceRpc(kind.context, { p_payment: pid }); } catch { return null; }
      }
      return null;
    }
  };
  ctx = await find(k);
  if (!ctx) {
    k = k === FEE ? PLATFORM : FEE;
    ctx = await find(k);
  }
  if (!ctx || (ctx.tap_charge_id && ctx.tap_charge_id !== chargeId)) {
    deps.log?.('webhook_unknown_charge');
    return json(null, 200, { ok: true, ignored: true });           // not ours: tell Tap to stop retrying
  }

  try {
    const secret: string = await k.secret(deps, ctx.company_id);
    if (!await verifyWebhookSignature(body, req.headers.get('hashstring'), secret)) {
      deps.log?.('webhook_bad_signature');
      return json(null, 401, { error: 'bad_signature' });
    }
    // R-73: the body is only a hint. Ask Tap for the charge and use ONLY that answer.
    const fetched = await getTapCharge(deps.fetch, deps.tapBase, secret, chargeId);
    const r = await confirmFetched(deps, ctx.payment_id, fetched, k);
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
    const k = kindOf(body);
    const st = await deps.userRpc(jwt, k.mine, { p_payment: paymentId });   // ownership check
    if (st.status !== 'pending') return json(deps, 200, st, true);
    // P4-5: rate limited per user; Tap is asked at most every 10 s per payment
    if (!await deps.userRpc(jwt, k.check, { p_payment: paymentId })) return json(deps, 200, st, true);
    const ctx: ChargeContext = await deps.serviceRpc(k.context, { p_payment: paymentId });
    if (!ctx.tap_charge_id) return json(deps, 200, st, true);
    const secret: string = await k.secret(deps, ctx.company_id);
    try {
      const fetched = await getTapCharge(deps.fetch, deps.tapBase, secret, ctx.tap_charge_id);
      await confirmFetched(deps, paymentId, fetched, k);
    } catch (ex) {
      // Tap did not answer: the page keeps polling our database; the webhook settles it later
      deps.log?.('pay_status_tap_error', { code: ex instanceof Error ? ex.message : 'error' });
    }
    return json(deps, 200, await deps.userRpc(jwt, k.mine, { p_payment: paymentId }), true);
  } catch (ex) {
    return clientError(deps, ex);
  }
}

// -------------------------------------------------------------- pay-reconcile
// pg_cron (every 10 min, Bearer CRON_SECRET): re-fetch pending payments whose answer never arrived
// (webhook lost, parent closed the app) and settle them exactly like pay-status (P4-4). Counts only.
function sameSecret(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

export async function handlePayReconcile(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== 'POST') return json(null, 405, { error: 'method' });
  const token = bearer(req) || '';
  if (!deps.cronSecret || !sameSecret(token, deps.cronSecret)) return json(null, 401, { error: 'unauthorized' });
  const stats = { expired: 0, checked: 0, changed: 0, stuck: 0, errors: 0 };
  for (const k of [FEE, PLATFORM]) {
    let due: { expired: number; payments: { payment_id: string; company_id: string; tap_charge_id: string; stuck: boolean }[] };
    try {
      due = await deps.serviceRpc(k.rechecks, { p_limit: 50 });
    } catch {
      return json(null, 502, { error: 'server' });
    }
    stats.expired += due.expired || 0;
    const keys = new Map<string, string | null>();
    for (const p of due.payments || []) {
      try {
        const keyId = k === PLATFORM ? 'platform' : p.company_id;
        if (!keys.has(keyId)) keys.set(keyId, await k.secret(deps, p.company_id).catch(() => null));
        const secret = keys.get(keyId);
        if (!secret) { stats.errors++; continue; }
        const fetched = await getTapCharge(deps.fetch, deps.tapBase, secret, p.tap_charge_id);
        const r = await confirmFetched(deps, p.payment_id, fetched, k);
        stats.checked++;
        if (r?.changed) stats.changed++;
        else if (p.stuck) stats.stuck++;
      } catch {
        stats.errors++;
      }
    }
  }
  deps.log?.('pay_reconcile', stats);
  return json(null, 200, stats);
}
