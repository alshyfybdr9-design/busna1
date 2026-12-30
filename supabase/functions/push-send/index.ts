// push-send: called every minute by pg_cron (app.call_edge('push-send')) with the shared CRON_SECRET.
// Deploy with --no-verify-jwt (the cron secret is checked in the handler). Logic: _shared/push.ts.
import { handlePushSend } from '../_shared/push.ts';
import { pushDepsFromEnv } from '../_shared/env.ts';

declare const Deno: { serve(handler: (req: Request) => Response | Promise<Response>): unknown };

const deps = pushDepsFromEnv();
Deno.serve((req) => handlePushSend(req, deps));
