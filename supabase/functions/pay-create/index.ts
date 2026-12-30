// Edge function pay-create (docs/security.md R-70..R-75). Logic: ../_shared/handlers.ts (handlePayCreate).
import { handlePayCreate } from '../_shared/handlers.ts';
import { depsFromEnv } from '../_shared/env.ts';

declare const Deno: { serve(handler: (req: Request) => Response | Promise<Response>): unknown };

const deps = depsFromEnv();
Deno.serve((req) => handlePayCreate(req, deps));
