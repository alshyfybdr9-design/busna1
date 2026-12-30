// Edge function pay-status (docs/security.md R-70..R-75). Logic: ../_shared/handlers.ts (handlePayStatus).
import { handlePayStatus } from '../_shared/handlers.ts';
import { depsFromEnv } from '../_shared/env.ts';

declare const Deno: { serve(handler: (req: Request) => Response | Promise<Response>): unknown };

const deps = depsFromEnv();
Deno.serve((req) => handlePayStatus(req, deps));
