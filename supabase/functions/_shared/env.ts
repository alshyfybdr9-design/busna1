// Edge-function wiring (Deno only): environment + PostgREST calls. No secrets in code: Supabase
// provides SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY to every edge function;
// APP_URL / APP_ORIGIN are set with `supabase secrets set` (README). Each company's Tap key is read
// from Vault through public.pay_tap_secret (service_role only), never from the environment.
// push-send: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT; push-send and pay-reconcile: CRON_SECRET
// (the same value as Vault 'cron_secret', which pg_cron sends). All set by the owner, never in the repo.
import { RpcError, type Deps } from './handlers.ts';
import { TAP_API_BASE } from './tap.ts';
import type { PushDeps } from './push.ts';

declare const Deno: { env: { get(name: string): string | undefined } };

function must(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

async function rpc(url: string, apikey: string, bearerToken: string, fn: string, args: Record<string, unknown>) {
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey, Authorization: `Bearer ${bearerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    // PostgREST: { code: 'P0001', message: 'invoice_not_payable' } for our errors; 401 for a bad JWT
    if (res.status === 401) throw new RpcError('session_expired');
    throw new RpcError(data && data.code === 'P0001' && typeof data.message === 'string' ? data.message : 'server');
  }
  return data;
}

export function depsFromEnv(): Deps {
  const url = must('SUPABASE_URL');
  const anon = must('SUPABASE_ANON_KEY');
  const service = must('SUPABASE_SERVICE_ROLE_KEY');
  const appUrl = must('APP_URL').replace(/\/+$/, '');
  return {
    fetch: (input, init) => fetch(input, init),
    tapBase: Deno.env.get('TAP_API_BASE') || TAP_API_BASE,
    appUrl,
    webhookUrl: `${url}/functions/v1/pay-webhook`,
    allowedOrigin: Deno.env.get('APP_ORIGIN') || new URL(appUrl).origin,
    serviceRpc: (fn, args) => rpc(url, service, service, fn, args),
    userRpc: (jwt, fn, args) => rpc(url, anon, jwt, fn, args),
    cronSecret: Deno.env.get('CRON_SECRET') || undefined,
    log: (event, data) => console.log(JSON.stringify({ event, ...(data || {}) })),
  };
}

export function pushDepsFromEnv(): PushDeps {
  const url = must('SUPABASE_URL');
  const service = must('SUPABASE_SERVICE_ROLE_KEY');
  return {
    fetch: (input, init) => fetch(input, init),
    serviceRpc: (fn, args) => rpc(url, service, service, fn, args),
    vapid: { publicKey: must('VAPID_PUBLIC_KEY'), privateKey: must('VAPID_PRIVATE_KEY'), subject: must('VAPID_SUBJECT') },
    cronSecret: must('CRON_SECRET'),
    log: (event, data) => console.log(JSON.stringify({ event, ...(data || {}) })),
  };
}
