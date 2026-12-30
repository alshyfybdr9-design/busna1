# باصنا للمدارس (Busna for Schools)

School transport PWA for Saudi companies: parents follow the bus and pay fees, drivers and attendants record
boarding and drop-off, and the company runs routes, students, staff and invoices.

- `web/` is the app: plain ES modules with no build step. Text lives in `web/js/copy.js`.
- `supabase/migrations/` holds the database. Row-level security is on everywhere, and every write goes
  through a `SECURITY DEFINER` function.
- `supabase/functions/` holds the payment edge functions (Deno): `pay-create`, `pay-webhook` and
  `pay-status`. The pure logic is in `_shared/`.
- `tests/db/` holds the database and edge-logic tests (code team). `tests/security/` holds the security
  suite (security team).
- `docs/` holds `ux.md`, `design.md` and `security.md`.

The repo contains **no secrets**. `web/config.example.js` holds only placeholders. Real keys are entered
by the owner in Supabase (Vault / Edge Function secrets) and in the Tap dashboard, never in the repo or
in chat.

## Run locally

You need Node 22+, Python 3 and PostgreSQL 16 running locally. The local database stubs `auth`,
`vault` and the Supabase roles, and it never contacts Supabase.

```bash
npm install
npm run db:reset              # fresh local DB "busna_schools": migrations + made-up demo seed
npm test                      # tests/db: functions, RLS, payments, edge-function logic (mock Tap)
(cd tests/security && npm install && npm test)   # security suite
npm run serve                 # http://127.0.0.1:8080/index.html?demo=1
```

- If PostgreSQL is not running, start it with `service postgresql start`. You can set the connection
  with `PGHOST`, `PGPORT`, `PGUSER` and `BUSNA_DB`.
- `?demo=1` works only on localhost. It runs the app against made-up in-browser data, with no server and
  no Tap. Use any 6-digit OTP with these demo phones:
  - `0500000105`: parent
  - `0500000101`: company owner
  - `0500000111`: company staff
  - `0500000102`: driver
  - `0500000104`: attendant
  - `0500000120`: invited driver
  - `0500000001`: platform owner
- In demo, «ادفع» opens a local stand-in page (`#/pay/demo-tap`) where you pick the outcome: paid,
  declined, a slow confirmation, or going back without paying.
- The local Vault has obvious fake Tap keys (`local-fake-tap-key-company-a/b`). The edge tests run
  against a mock Tap server on 127.0.0.1.
- To use a real Supabase project, copy `web/config.example.js` to `web/config.js` (git-ignored). Put
  only the project URL and the **anon / publishable** key in it. The app refuses a service-role key.

## Payments in short

1. The parent taps «ادفع».
2. `pay-create` runs with the parent's JWT and calls `create_payment(invoice)`. That function refuses
   paid or canceled invoices, reuses an open payment, and is rate limited.
3. `pay-create` then opens a Tap charge using the company's own key and the amount from the database.
   The browser receives only Tap's page URL.
4. After paying, Tap redirects to `#/pay/return?pid=…`. The redirect itself marks nothing as paid.
5. `pay-webhook` checks Tap's `hashstring`, then **re-fetches the charge from Tap**. Only then does it
   call `confirm_tap_charge`, which checks amount, currency, charge id and metadata. It is idempotent.
6. `pay-status` does the same re-fetch when the parent is back before the webhook has arrived.
7. Refunds are made in the Tap dashboard. The owner then records them as status only.

## Before go-live (owner checklist)

Create everything below **by name** in the Supabase dashboard. Never put the values in the repo or in chat.

**Vault secrets** (Database → Vault):
- `invite_key`: random, 32+ bytes. Signs parent invite codes.
- `medical_key`: random, 32+ bytes. Encrypts medical notes.
- `tap_secret_<company_id>`: one per company. This is that company's own **Tap secret key** (`sk_live_…`),
  and it also verifies its webhooks. Use the company's UUID from the `companies` table. A company
  without this secret sees «الدفع مو متاح» and cannot take payments.

**Edge functions**:

```bash
supabase link --project-ref <your-project-ref>
supabase secrets set APP_URL=https://<your-app-domain>      # where Tap sends parents back
# optional: APP_ORIGIN=https://<your-app-domain> (CORS; defaults to APP_URL's origin)
supabase functions deploy pay-create
supabase functions deploy pay-status
supabase functions deploy pay-webhook --no-verify-jwt     # Tap calls it without a Supabase JWT
supabase db push                                          # migrations
```

- `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are provided to edge functions by
  Supabase automatically. Do not set them yourself, and never put the service-role key in the web app.
- `TAP_API_BASE` is only for tests. Leave it unset in production (the default is `https://api.tap.company/v2`).
- In each company's **Tap dashboard**:
  - Set the webhook / post URL to `https://<project-ref>.supabase.co/functions/v1/pay-webhook`. The
    functions also send it on every charge.
  - Set allowed domains to the production domain only.
  - Keep live keys in the production project only.

**Supabase settings** (full list in `docs/security.md` §4):
- Auth:
  - Phone sign-in only, with anonymous sign-ins off.
  - OTP expiry ≤ 300 s.
  - SMS rate limits and CAPTCHA on.
  - SMS geo-restriction to +966.
  - JWT expiry ≤ 3600 s, with refresh-token rotation.
  - Site / redirect URLs set to the production domain only.
- API: exposed schemas = `public` only.
- Database:
  - SSL enforced, network restrictions on, strong DB password.
  - Backups / PITR on, in the region closest to KSA.
- Run Security Advisor and Performance Advisor, with zero errors.
- Turn on MFA for every dashboard member.
- Host `web/` with the headers in `docs/security.md` (CSP, `frame-ancestors 'none'`).
