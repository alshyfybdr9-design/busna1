# باصنا للمدارس (Busna for Schools)

School transport PWA for Saudi companies: parents follow the bus and pay fees, drivers and attendants record
boarding and drop-off, and the company runs routes, students, staff and invoices.

- `web/` is the app: plain ES modules with no build step. Text lives in `web/js/copy.js`.
- `supabase/migrations/` holds the database. Row-level security is on everywhere, and every write goes
  through a `SECURITY DEFINER` function.
- `supabase/functions/` holds the edge functions (Deno): `pay-create`, `pay-webhook`, `pay-status`,
  `pay-reconcile` (payments), and `push-send` (Web Push). The pure logic is in `_shared/`.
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
6. `pay-status` does the same re-fetch when the parent is back before the webhook has arrived (rate
   limited; Tap is asked at most every 10 s per payment).
7. `pay-reconcile` (pg_cron, every 10 min) re-fetches payments still pending after 5 minutes (lost
   webhook) and expires payments that never reached Tap after 30 minutes.
8. A charge that is paid but can no longer settle its invoice (already paid, amount changed by a
   discount, invoice canceled) becomes `refund_due`. The owner refunds it in the Tap dashboard and then
   records it with «تسجيل استرجاع الدفعة». Whole-invoice refunds are recorded the same way (status only).
9. Each company has a Tap mode (`companies.tap_live_mode`, default **live**). A test key or a test charge
   is refused for a live company and the other way round.

## Messages, notifications, retention

- Parents write to the company in «الرسائل», and the owner and staff answer in «المحادثات». Only the
  owner can close a conversation. Messages are plain text and are refreshed every 10 s while open
  (Supabase Realtime can come later). Health information never goes in messages: the parent writes
  the medical note in the child's screen, it is stored encrypted, and it is never shown back.
- Notifications are stored in `notifications`. `push-send` (pg_cron, every minute) sends the due ones
  as Web Push (own RFC 8291/8292 implementation, no medical data, child first name only) and removes
  dead subscriptions.
- `app.retention()` (pg_cron, daily) deletes old positions (24 h after the trip), rate-limit rows,
  trip events (400 days), messages (365), notifications (180), audit logs (730), old invites and stale
  push subscriptions (docs/security.md F-11).

## Platform owner panel (stage 6)

- The platform admin (row in `platform_admins`) gets the «مالك المنصة» panel: الشركات · الباقات ·
  الاشتراكات · الفواتير · السجل. It shows **counts only** (students, buses, trips this month, active
  parents) and company billing: never a child, parent, message, location or parent payment.
- A new company is created with an owner invite (the owner's phone, 7 days, accepted after phone
  sign-in, like staff invites) and a trial. Suspend / reactivate, subscription changes and invoice
  cancels need a reason and are written to the platform log.
- Subscription state is computed: trial, active (paid until today or later), past due (inside the grace
  days), expired, suspended, canceled. When expired / suspended / canceled the company cannot add
  students, buses, trips or fee invoices, and the plan's student / bus limits always apply. Nothing
  safety-related is ever blocked: running trips, boarding / drop-off, ending trips, alerts, tracking and
  the parents' screens keep working.
- Platform invoices are priced from the plan on the server. The company owner pays them with Tap using
  the **platform's** Tap key (same pay-create / webhook / status / reconcile functions, `kind: platform`;
  same signature, re-fetch and live-mode checks). A captured payment marks the invoice paid and moves
  the company's paid-until date to the end of the invoice period.

## Before go-live (owner checklist)

Create everything below **by name** in the Supabase dashboard. Never put the values in the repo or in chat.

**Vault secrets** (Database → Vault):
- `invite_key`: random, 32+ bytes. Signs parent invite codes.
- `medical_key`: random, 32+ bytes. Encrypts medical notes.
- `tap_secret_<company_id>`: one per company. This is that company's own **Tap secret key** (`sk_live_…`),
  and it also verifies its webhooks. Use the company's UUID from the `companies` table. A company
  without this secret sees «الدفع مو متاح» and cannot take payments. A company that should run in Tap
  **test** mode (staging only) needs `update companies set tap_live_mode = false where id = '<uuid>';`.
- `tap_secret_platform`: the **platform's own** Tap secret key (`sk_live_…`). Companies pay their
  باصنا subscription invoices with it, and it verifies those webhooks. Without it «سداد الفاتورة» shows
  «الدفع مو متاح». The platform's Tap mode is `app_settings.platform_tap_live_mode` (default **live**;
  only a staging project sets it to `false`).
- `project_url`: `https://<project-ref>.supabase.co` (pg_cron calls the edge functions there).
- `cron_secret`: random, 32+ bytes. The same value as the `CRON_SECRET` edge secret below.

**Edge functions**:

```bash
supabase link --project-ref <your-project-ref>
supabase secrets set APP_URL=https://<your-app-domain>      # where Tap sends parents back
# optional: APP_ORIGIN=https://<your-app-domain> (CORS; defaults to APP_URL's origin)
# Web Push + cron (set the values yourself; generate the VAPID pair once, e.g. `npx web-push generate-vapid-keys`):
#   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:… or https://…), CRON_SECRET (= Vault cron_secret)
supabase functions deploy pay-create
supabase functions deploy pay-status
supabase functions deploy pay-webhook --no-verify-jwt     # Tap calls it without a Supabase JWT
supabase functions deploy pay-reconcile --no-verify-jwt   # pg_cron calls it with CRON_SECRET
supabase functions deploy push-send --no-verify-jwt       # pg_cron calls it with CRON_SECRET
supabase db push                                          # migrations
```

**Schedules** (after `db push`):
1. Database → Extensions: enable `pg_cron` and `pg_net`.
2. SQL editor: `select app.schedule_jobs();`. It schedules `busna-retention` (daily), `busna-push-send`
   (every minute) and `busna-pay-reconcile` (every 10 minutes). Running it again just replaces them.
3. Check: `select jobname, schedule, active from cron.job;` shows the three jobs, and after a few
   minutes `select status, return_message from cron.job_run_details order by start_time desc limit 10;`
   shows `succeeded`. Without the Vault entries `project_url` / `cron_secret` the jobs do nothing.

**Web app**: copy `web/config.example.js` to `config.js` and fill `SUPABASE_URL`, `SUPABASE_ANON_KEY` and
`VAPID_PUBLIC_KEY` (the public half only; the private key stays an edge secret).

- `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are provided to edge functions by
  Supabase automatically. Do not set them yourself, and never put the service-role key in the web app.
- `TAP_API_BASE` is only for tests. Leave it unset in production (the default is `https://api.tap.company/v2`).
- In each company's **Tap dashboard**:
  - Set the webhook / post URL to `https://<project-ref>.supabase.co/functions/v1/pay-webhook`. The
    functions also send it on every charge.
  - Set allowed domains to the production domain only.
  - Keep live keys in the production project only.
  - The same for the platform's own Tap account (`tap_secret_platform`): webhook URL and allowed domains.
- Make yourself platform admin once, in the SQL editor:
  `insert into platform_admins(user_id) select id from auth.users where phone = '9665XXXXXXXX';`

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
