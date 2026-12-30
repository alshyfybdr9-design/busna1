// pay-reconcile: called every 10 minutes by pg_cron (app.call_edge('pay-reconcile')) with CRON_SECRET.
// Re-fetches stuck pending payments from Tap and settles them (P4-4). Deploy with --no-verify-jwt.
import { handlePayReconcile } from '../_shared/handlers.ts';
import { depsFromEnv } from '../_shared/env.ts';

declare const Deno: { serve(handler: (req: Request) => Response | Promise<Response>): unknown };

const deps = depsFromEnv();
Deno.serve((req) => handlePayReconcile(req, deps));
