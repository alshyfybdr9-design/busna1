# باصنا للمدارس — Security & Privacy Model

Owner: Security team. Scope: database (Postgres RLS + SECURITY DEFINER functions), Supabase Auth (phone OTP), Edge Functions (Tap payments), PWA client.
This product stores **children's data, live bus locations and medical notes**. Every rule below is enforced **in the database or on the server**, never only in the UI.

Status of each requirement is tracked in "Findings" at the end. Requirement IDs (`R-xx`) are referenced by the tests in `tests/security/`.

---

## 1. Assets and actors

| Asset | Sensitivity |
|---|---|
| Child identity (name, school, grade, photo if any) | High (minor) |
| Live bus position + position trail | Critical (physical safety) |
| Pickup/drop-off addresses (stop coordinates) | Critical |
| Authorized receivers + handover records | Critical |
| Medical notes | Critical (special category under PDPL) |
| Parent phone numbers | High |
| Payment records | High (financial integrity) |
| Messages / announcements | Medium |
| Audit log | High (integrity) |

Actors: anonymous internet user, parent, driver, attendant, company owner, platform owner, Tap (webhook caller), edge function (service_role), platform insider (DB/Supabase dashboard access).

---

## 2. Threat model (STRIDE, concise)

S = Spoofing, T = Tampering, R = Repudiation, I = Information disclosure, D = Denial of service, E = Elevation of privilege.

| # | Threat | STRIDE | Impact | Main controls |
|---|---|---|---|---|
| T1 | Parent reads another family's child, or another company's data, by changing an id in an RPC/REST call (IDOR) | I, E | Child data leak | R-01..R-06, R-10 |
| T2 | Stalker tracks a bus (guesses trip id, keeps old link, ex-parent of a withdrawn child, anon REST call on `positions`) | I | Physical danger to children | R-20..R-24 |
| T3 | Ex-spouse / unauthorized person collects a child on the way home | S | Child abduction | R-30..R-33 |
| T4 | Malicious driver/attendant: views children of other trips, edits history, marks a child dropped without handover, ends trip with child on board, exports medical data | T, I, R | Child left on bus; data leak | R-02, R-25, R-31, R-34, R-40..R-43, R-60 |
| T5 | Compromised company-owner account (OTP stolen): mass export, changes receivers, changes parent phone to attacker | E, I, T | Large leak within one tenant | R-50..R-54, R-60, R-61 |
| T6 | Cross-tenant leak via a row referencing another company's row (e.g. trip of company A uses bus of company B; student of A placed on route of B) | I, T | Isolation breach | R-04, R-05 |
| T7 | Payment tampering: client sets amount/status, replays webhook, reuses one paid charge for another invoice, forged webhook | T, S, R | Financial fraud | R-70..R-77 |
| T8 | Offline sync abuse: forged events for another trip, replayed events, back-dated/future timestamps to hide a missed drop-off | T, R | False safety record | R-80..R-85 |
| T9 | Medical notes exposure: parent of another child, crew of another trip, logs, client cache, backups | I | Special-category data leak | R-40..R-44 |
| T10 | Account takeover via OTP: SIM swap, OTP brute force, phone enumeration via sign-in errors, SMS pumping (cost) | S, D | Full account access | R-50..R-55, S-checklist |
| T11 | PWA / service worker caches personal data (API responses, positions, medical notes) on shared device; stale data after logout | I | Leak on lost/shared phone | R-91..R-94 |
| T12 | Stored XSS via child name, message, announcement, receiver name; leads to token theft | T, E | Session hijack | R-90, R-95 |
| T13 | Abuse of messages: harassment, spam, phishing links, message to another company, flood | D, T | Abuse, cost | R-56, R-57 |
| T14 | Platform insider (Supabase dashboard / service_role / DB superuser) browses children/medical data | I | Silent bulk leak | R-42, R-60, R-62, P-xx |
| T15 | anon role abuse: calling RPCs or reading tables with the public anon key | I, E | Leak without login | R-07, R-08 |
| T16 | Definer-function hijack via `search_path` (object shadowing in a writable schema) | E | Full DB compromise | R-09 |
| T17 | Repudiation: staff denies changing receivers, ending trip, viewing medical notes | R | No accountability | R-60, R-61 |

---

## 3. Requirements for the Code team (testable)

Notation: **MUST** = release blocker. Each line names how it is tested (`[test: file]` refers to `tests/security/`).

### 3.1 Database access model

- **R-01** RLS is **enabled** (and preferably `force row level security`) on **every** table in schema `public` (and any app schema). [test: 01-structure]
- **R-02** Roles `anon` and `authenticated` have **no** INSERT / UPDATE / DELETE / TRUNCATE / REFERENCES / TRIGGER privilege on any app table; no INSERT/UPDATE/DELETE RLS policies exist for them. All writes go through SECURITY DEFINER functions. [test: 01-structure, 03-no-direct-writes]
- **R-03** Reads: only narrow SELECT policies (`to authenticated`) or definer functions. No policy `using (true)`. No SELECT grant for `anon` on any table that contains personal data. [test: 01-structure, 02-isolation]
- **R-04** Every tenant-owned row has `company_id uuid not null`. [test: 01-structure]
- **R-05** Composite foreign keys `(company_id, x_id) → parent(company_id, id)` (with a `unique (company_id, id)` on the parent) so a row can never reference another company's row (trip→bus, trip→route, stop→route, student→school, enrollment→trip, payment→invoice, message→thread...). [test: 01-structure: every FK to a tenant table includes company_id]
- **R-06** Helper functions for "who am I" (`current_company_id()`, `has_role()`, `is_guardian_of()`...) are SECURITY DEFINER, `stable`, `set search_path = ''`, and derive everything from `auth.uid()`. Never trust a `company_id` or `role` sent by the client. Never read role from `user_metadata` (user-editable); `app_metadata` or a membership table is fine.
- **R-07** `revoke execute on all functions in schema public from public, anon;` then grant `authenticated` only what the app calls. `anon` may execute only the explicit allowlist (§3.10). Default privileges altered so new functions are not executable by `public`. [test: 01-structure]
- **R-08** No view in `public` without `security_invoker = true` (otherwise views bypass RLS). No materialized views with personal data exposed to API roles. [test: 01-structure]
- **R-09** Every SECURITY DEFINER function has `set search_path = ''` (or `pg_catalog, pg_temp` at most) and uses fully qualified names. Function owner is not a role that `authenticated` can become. [test: 01-structure via `pg_proc.proconfig`]
- **R-10** Every definer function's **first statements** check: caller is authenticated (`auth.uid() is not null`), caller's role, caller's company matches the target row's company, and (for parents) the child belongs to the caller. Unknown/foreign ids return the **same** error as "not found" (no existence oracle). [test: 02-isolation, 04-tracking]
- **R-11** Errors raised to clients never include other users' data (no `raise exception '%', row_to_json(...)`).

### 3.2 Live location (child safety rule 4)

- **R-20** Position rows are readable only through a definer function (e.g. `track_child(child_id)`), not by table SELECT, except a policy equivalent to the same rule.
- **R-21** Returned only when: caller is a guardian of that child **and** the child is enrolled on the trip **and** trip status = `running` (started, not ended). Otherwise return nothing/no_access. [test: 04-tracking]
- **R-22** Only the latest position (or a short tail ≤ 10 min) is returned to parents, never the full trail, never the stop coordinates of other children.
- **R-23** Retention: position trail deleted (or reduced to start/end only) after the trip ends + N hours (proposal: 24 h), via `pg_cron` / scheduled function. Document N in README.
- **R-24** Only the driver assigned to that running trip can insert positions (definer function checks driver = caller, trip running, coordinates in valid range, timestamp not in the future, rate ≥ 2 s).
- **R-25** Driver/attendant see only trips assigned to them for today (Asia/Riyadh).

### 3.3 Pickup / handover (child safety rules 1 and 3)

- **R-30** Table of **authorized receivers** per child, managed by guardians (and company owner), each with name + relation (+ optional phone). Changes are audit-logged and the other guardians are notified.
- **R-31** Drop-off on the way home requires a handover record: `receiver_id` (from authorized list) or explicit "parent in person", `receiver_name`, server time. Unknown receiver → refuse, alert company owner.
- **R-32** `end_trip` refuses while any child on that trip has a `boarded` event without a later `dropped` event; it raises and creates an alert for driver + company owner. [test: 05-safety]
- **R-33** Board/drop events are append-only (no UPDATE/DELETE path, even for owner); corrections are new events.
- **R-34** Board/drop only by the crew (driver or attendant) of that trip, only while trip is running, only for children enrolled on that trip. [test: 05-safety]

### 3.4 Medical notes (child safety rule 5)

- **R-40** Medical notes stored encrypted at rest: `pgp_sym_encrypt` (pgcrypto) with a key held in **Supabase Vault** (`vault.decrypted_secrets`), never in the repo, never in a table readable by API roles. Locally, a dev key placeholder is acceptable and documented.
- **R-41** Plaintext is never in a column readable by `authenticated`. The column is not in any SELECT policy, grant, or view; `revoke select (medical_note_enc)` or keep in a separate table with no policies.
- **R-42** Read only via `get_medical_note(child_id)` (definer): allowed for the crew of a **running/today's** trip that the child is enrolled on, and the company owner of that child's company. Everyone else (incl. parents of other children, other company owners, platform owner) is refused. [test: 06-medical]
- **R-43** **Every** successful view inserts a row in `medical_access_log` (who, child, trip, time). Refused attempts are logged too. The log is not writable by clients. [test: 06-medical]
- **R-44** Medical notes are never returned by list endpoints (rosters return a boolean `has_medical_note` only), never put into notifications, push payloads, logs, or the service worker cache.

### 3.5 Authentication & account

- **R-50** Phone OTP only for parents and staff; phone normalized server-side to E.164 `+9665XXXXXXXX` (Arabic-Indic/Persian digits converted).
- **R-51** OTP rate limits: ≤ 5 sends per phone per hour, ≤ 5 verify attempts per OTP, OTP expiry ≤ 5 min (Supabase setting; see §5).
- **R-52** No enumeration: sign-in response identical whether a phone is registered or not.
- **R-53** Staff (driver/attendant) accounts are created by the company owner via invitation (definer function); a phone signing up does not get any role until invited/linked.
- **R-54** Changing a guardian's phone or adding a second guardian requires the company owner and is audit-logged; existing guardian notified.
- **R-55** Session: JWT expiry ≤ 1 h, refresh token rotation on, sign-out clears local storage + caches.
- **R-56** Rate limits on sensitive RPCs (send_message, report_absence, medical view, payment create): e.g. a `rate_limit(key, max, window)` helper table checked in the definer function.
- **R-57** Messages: only between a parent and their child's company (or within company staff); body length ≤ 2000 chars; plain text only; no cross-company recipient; company owner can block a sender.

### 3.6 Audit

- **R-60** `audit_log` (append-only, no client write, readable only by company owner for own company and platform owner): role changes, staff invitations, receiver changes, guardian changes, trip start/end, forced actions, medical views, payment status changes, data export, deletion requests.
- **R-61** Audit rows written inside the same definer function (same transaction), not by the client.
- **R-62** Platform owner sees companies, plans, subscriptions, invoices only; **no** direct access to children, positions or medical notes through the app. Any support access is a logged, time-limited break-glass function.

### 3.7 Payments (Tap)

- **R-70** Amount and currency computed server-side from the invoice/plan (`create_payment(invoice_id)`), never from client input.
- **R-71** `payments.status`, `paid_at`, `tap_charge_id` writable **only** by `service_role` (edge function). No function callable by `authenticated` can set status to paid. [test: 07-payments]
- **R-72** Edge function `pay-webhook` verifies Tap `hashstring` (HMAC-SHA256 over the documented field order with **that company's** secret key) with constant-time compare; rejects otherwise.
- **R-73** Even after a valid webhook, the edge function **re-fetches** the charge `GET /v2/charges/{id}` with the secret key and compares status = `CAPTURED`, amount, currency, `metadata.payment_id`/`reference.order` with the DB row before marking paid.
- **R-74** Idempotent: unique constraint on `tap_charge_id`; marking paid is a no-op if already paid; one charge cannot pay two invoices.
- **R-75** Redirect page (`?tap_id=`) never marks anything paid; it only asks the server to verify.
- **R-76** Each company's Tap secret key lives only in Supabase Vault as `tap_secret_<company_id>`. The same key opens/re-fetches charges and verifies that company's webhooks. Only `service_role` can read it (`public.pay_tap_secret`). It is never in the repo, the client, a response or a log line. [test: 13-payments, 14-pay-edge]
- **R-77** Parent can only create payment for invoices of their own children in their company.
- **R-78** The Tap charge is always for the invoice's **current** amount: a payment opened before a discount/cancel is never reused for the new amount. [test: 13-payments, 14-pay-edge]
- **R-79** A capture that cannot settle its invoice (`needs_refund`) leaves the open state, never blocks the invoice, and the owner can record the refund. [test: 13-payments]

### 3.8 Offline sync (driver/attendant)

- **R-80** Each offline event carries a client-generated UUID `client_event_id`; unique `(company_id, client_event_id)` makes replay idempotent (second submit returns the same result, no duplicate). [test: 08-offline]
- **R-81** The sync function re-checks every event as if online: caller is crew of that trip, child enrolled on that trip, same company. An event for another trip/company is rejected, not "best-effort" applied. [test: 08-offline]
- **R-82** Store both `client_ts` and `server_ts`. Reject `client_ts` in the future (> server now + 2 min) or older than trip start − 10 min / older than 24 h.
- **R-83** Event order is by `client_ts` for display but safety logic (end_trip check) uses the full set of events; a late "dropped" cannot be inserted after the trip is ended unless via an audited correction function.
- **R-84** Batch size limit (e.g. ≤ 200 events/call).
- **R-85** Offline queue on device stores minimum data (ids, not names/medical) and is cleared after successful sync and on logout.

### 3.9 Frontend (PWA)

- **R-90** No `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write` with any data that came from the DB or user. Use `textContent`, `createElement`, attribute setters. Templates with only static strings are fine. Grep gate: `grep -rnE "innerHTML|outerHTML|insertAdjacentHTML|document\.write" web/js` must show only static strings.
- **R-91** Content-Security-Policy (meta tag in every HTML page, or header if hosted):
  `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob: https://*.tile.openstreetmap.org; connect-src 'self' https://<project>.supabase.co wss://<project>.supabase.co https://api.tap.company; frame-src https://*.tap.company; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` (frame-ancestors only effective as header). No `unsafe-inline`, no `unsafe-eval`. No inline `onclick=`.
- **R-92** Service worker caches **only static assets** (HTML shell, JS, CSS, icons, fonts) from same origin. Never cache Supabase REST/RPC/Auth responses, never cache map positions. Cache name versioned; old caches deleted on activate.
- **R-93** No secrets in the client: only Supabase URL + anon (publishable) key from `config.js` (git-ignored; `config.example.js` committed with placeholders). Never `service_role`, Tap secret key, or Vault keys.
- **R-94** Logout: `supabase.auth.signOut()`, clear localStorage/IndexedDB app data and offline queue, `caches` keeps only static.
- **R-98** Web Push: subscriptions are per user and unreadable by clients; endpoints are accepted only on known push-service hosts (`fcm.googleapis.com`, `*.push.services.mozilla.com`, `web.push.apple.com`, `*.notify.windows.com`), https, no IP literal, port or userinfo; payloads carry fixed wording, the child's first name at most, and in-app `#/…` links only; only `deliver_after <= now()` notifications are pushed. [test: 15-messages-push, 16-push-edge]
- **R-95** Input validation client-side for UX only (phone normalization, length limits); server validates again. Links in messages rendered as text (not clickable) or only `https:` with `rel="noopener noreferrer"`.
- **R-96** Third-party scripts: none from CDNs at runtime unless pinned with SRI (`integrity=`) and allowed in CSP. Prefer vendoring (e.g. map library in `web/vendor/`).
- **R-97** `Referrer-Policy: no-referrer` (meta), no personal data in URLs (no phone or child names in query strings).

### 3.10 anon EXECUTE allowlist

`anon` may execute **only** the functions listed here. Any function needed before login must be pure, non-definer, and listed here. Supabase's own `auth.*`/`storage.*`/`graphql` functions are out of scope.

Current allowlist: **empty** (`tests/security/helpers.mjs` ANON_ALLOWLIST). [test: 01-structure]

### 3.11 Privacy — Saudi PDPL alignment

- **P-01 Minimal data**: child: name, school, grade, stop, optional medical note. No national ID, no birth date unless needed (grade suffices), no photos by default.
- **P-02 Consent records**: `consents` table (guardian, child, purpose: `transport`, `location_sharing`, `medical_note`, `notifications`; version of policy text; granted_at; withdrawn_at). Medical note cannot be stored without a `medical_note` consent.
- **P-03 Purpose limitation**: location data used only for live tracking of that trip; no analytics/ad use.
- **P-04 Retention**: positions 24 h after trip end; board/drop events 1 school year (+ dispute window; implemented as 400 days, covering `trip_events`, `trip_students` handover records and `alerts`); messages 1 year; notifications 180 days; finished invites 30 days; push devices unused for 180 days; medical notes deleted when child leaves the company (archived for 30 days); audit log and medical-view log 2 years; invoices/payments kept for the legal accounting period. Implemented as `app.retention()` scheduled daily by pg_cron.
- **P-05 Data subject rights**: `request_data_export()` and `request_account_deletion()` functions create a request row handled within 30 days; deletion anonymizes events (keeps safety records without names after legal period).
- **P-06 Data residency**: note for owner — choose a Supabase region closest to KSA (currently Middle East / e.g. `me-central-1` if available, otherwise document the cross-border transfer and its legal basis per PDPL Transfer Regulation). Tap processing is in-region.
- **P-07 Privacy notice** in Arabic shown at sign-up and in settings; contact for privacy requests.
- **P-08 Breach handling**: notify SDAIA within 72 h of a qualifying breach; owner keeps the contact list.

---

## 4. Supabase settings checklist (the owner sets these himself, in the dashboard)

Nobody on the team touches the real project. The owner does each of these and ticks it:

- [ ] Auth → Providers: enable **Phone** only; disable email/password, magic link, all OAuth providers not used, and **anonymous sign-ins**.
- [ ] Auth → Phone: SMS provider configured (e.g. Unifonic/Twilio) with its key entered in the dashboard only.
- [ ] Auth → OTP expiry ≤ **300 s**; OTP length 6.
- [ ] Auth → Rate limits: SMS sends per hour (low, e.g. 30 project-wide to start), token verifications per IP; enable **CAPTCHA** (hCaptcha/Turnstile) on sign-in to fight SMS pumping.
- [ ] Auth → **Leaked password protection** on (if passwords are ever enabled) and minimum password strength.
- [ ] Auth → JWT expiry **3600 s** or less; refresh token rotation on, reuse interval ≤ 10 s.
- [ ] Auth → Disable "Allow new users to sign up" for staff flows if invitation-only is used; enable SMS geo-restriction to `+966` if available.
- [ ] Auth → Site URL and Redirect URLs: only the production domain.
- [ ] API → Exposed schemas: `public` only (not `private`, `vault`, `auth`).
- [ ] Database → **Vault**: create secrets `medical_key` and `invite_key` (each random 32+ bytes). Never paste them in chat or repo. Without `invite_key` no parent invite code can be created or claimed.
- [ ] Database → **Vault**: one secret per company named `tap_secret_<company_id>` (the company's UUID) holding that company's own Tap **live** secret key (`sk_live_…`). The same key verifies that company's webhooks, so there is no separate webhook secret. There are no `TAP_SECRET_KEY` / `TAP_WEBHOOK_SECRET` edge-function secrets. Never in the repo or chat, never an `sk_test_` key in production (see P4-6).
- [ ] Edge Functions → Secrets: `APP_URL` (and optionally `APP_ORIGIN`, not secrets), `CRON_SECRET` (random, 32+ bytes; the same value as Vault `cron_secret`), `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`. Leave `TAP_API_BASE` unset. Deploy `pay-webhook`, `push-send` and `pay-reconcile` with `--no-verify-jwt` (they check the Tap signature or the cron secret themselves); keep JWT verification on `pay-create` and `pay-status`.
- [ ] Database → **Vault**: `project_url` (`https://<ref>.supabase.co`) and `cron_secret` (same value as the edge secret `CRON_SECRET`). Database → Extensions: enable `pg_cron` and `pg_net`, then run `select app.schedule_jobs();` once (retention daily, push every minute, payment reconcile every 10 min). Keep the `net` and `cron` schemas out of the exposed schemas.
- [ ] `companies.tap_live_mode` stays `true` for every real company (only a staging company may be `false`).
- [ ] **Never** use the `service_role` key in the browser, in `config.js`, or in any HTML/JS file.
- [ ] Database → Network restrictions / SSL enforcement on; database password strong and stored only in a password manager.
- [ ] Run Supabase **Security Advisor** and **Performance Advisor**; zero errors before go-live.
- [ ] Enable Point-in-Time Recovery / backups; backups are also personal data (same region).
- [ ] Organization: MFA on for every dashboard member; minimum number of members.
- [ ] Region: closest to KSA (see P-06).
- [ ] Tap dashboard (each company): webhook/post URL = `https://<ref>.supabase.co/functions/v1/pay-webhook`, allowed domains = production only, live keys only in the production project.
- [ ] Before the first real payment: run the Tap **sandbox** checks in §7 (Round 3, "Needs a Tap sandbox check") with a test key on a staging project, never on production.

---

## 5. Sign-off checklist (severity-ranked) — the lead uses this per stage

**Critical (blocks any demo with real data)**
1. [ ] RLS on every table; no write grants/policies for anon/authenticated (R-01, R-02). `npm test` in tests/security green.
2. [ ] Cross-company isolation proven for every table and every RPC (R-04, R-05, R-10).
3. [ ] Parent sees only own children; tracking only own child, only while running (R-20..R-22).
4. [ ] `end_trip` blocked with child on board (R-32).
5. [ ] Medical notes encrypted, refused to non-crew, every view logged (R-40..R-43).
6. [ ] Payment status writable only by service_role; amount server-side; Tap re-fetch verification (R-70..R-74, R-78, R-79); Tap sandbox checks of §7 done.
7. [ ] No service_role / secret key in repo or client (R-76, R-93); `git grep -i "service_role\|sk_live\|sk_test"` clean except docs.
8. [ ] Every definer function has `search_path = ''`; anon EXECUTE only allowlist (R-07, R-09).

**High (before pilot)**
9. [ ] Handover to authorized receivers only, recorded (R-30, R-31).
10. [ ] Offline sync idempotent and re-validated (R-80..R-82).
11. [ ] No innerHTML with data; CSP meta in every page; SW caches static only (R-90..R-92).
12. [ ] Position retention job (R-23) and audit log (R-60).
13. [ ] Supabase settings checklist §4 done by owner.

**Medium (before public launch)**
14. [ ] RPC rate limits (R-56), message rules (R-57).
15. [ ] Consent records, privacy notice, data export/deletion requests (P-02, P-05, P-07).
16. [ ] Retention jobs for all categories (P-04).

**Low**
17. [ ] Referrer-Policy, SRI for any external script (R-96, R-97).
18. [ ] Break-glass support access for platform owner (R-62).

---

## 6. How to run the security tests

```
cd tests/security && npm install && npm test
```
Requires the local database `busna_schools` created by `scripts/db-reset.sh` (Code team) on `127.0.0.1`, user `postgres`. Tests act as a user with `set local role authenticated` + `set local request.jwt.claims` inside a transaction that is always rolled back. Override with `PGDATABASE=...`.
`14-pay-edge.test.mjs` imports the edge-function TypeScript directly (Node ≥ 22.18 strips the types). It uses **no network**: Tap is an in-memory fake passed as `deps.fetch`, and the Vault keys are made-up strings inserted inside the rolled-back transaction.

---

## 7. Findings

### Round 6 (round-5 fixes, stage 7 UX §16): 2026-12-30
Reviewed: `20261231000700_security_round5.sql` and `20261231000800_stage7_ux.sql`.
Round 5 is fixed:
- P6-1: platform admins cannot accept invites; owner invites go into the company's own log; MFA is required.
- P6-2: the owner can no longer revoke owner invites.
- P6-3: a company with no subscription row now gets a default subscription.
- P6-4: column grants on `companies`.

Changes to the tests:
- `helpers.actAs` now sends `aal` the way Supabase Auth does: `aal1` by default; `aal2` for platform admins, who are listed in `MFA_USERS`; `{ aal: null }` sends a token without the claim. A new test in `18` proves that every platform function and every read of a platform table refuses `aal1`, a missing `aal` and odd values (`AAL2`, `aal3`).
- The new stage-7 functions and tables are classified in the `17` matrix. `request_child` is the one function allowed by design to write into another company, so the matrix only checks it for leaks; its limits are tested in `19`.
- New `19-stage7-ux` (9 tests).

Fresh private reset (`BUSNA_DB=busna_security`): **223 tests: 219 pass, 4 fail**. The 4 failures are P7-1 (2 tests), P7-2 and P7-3.

| # | Sev | Finding | File:line | Concrete fix |
|---|---|---|---|---|
| P7-1 | **Medium** | **Filing one child request turns any signed-in stranger into a guardian of the company.** `request_child` needs only a phone, a profile and a consent, and the company does not approve anything first. While the request is pending, the stranger reads the company's announcements to all parents (pickup times, places) and can message the company. After the company **rejects** the request, the guardian row and the conversation stay, so the stranger can keep messaging the company indefinitely (20 messages per 10 min). | `…0800:375-434, 457-481`; `app.guardian_sees_announcement`, `app.my_guardian_in` | Announcements need at least one **active** child of the guardian in that company. Messaging is allowed while a request is pending (about the request) or with an active child. When a request is rejected or canceled and no other child is linked, delete the guardian row (and close the conversation). Tests: `19` "P7-1 …" ×2. |
| P7-2 | Low | `request_companies` has no rate limit. A script can list every active company, 2 letters at a time. Name and city only are returned, which is acceptable: it is a public directory. | `…0800:355-373` | `app.rate_limit('companies_q:'‖uid, 60, '10 minutes')`. Test: `19` "P7-2". |
| P7-3 | Low | There is no per-company limit on child requests. The limit is 5 a day *per parent*, but many accounts can flood one company's approval list. Each account costs an SMS sign-up, so the cost is bounded. | `…0800:407-411` | Also `app.rate_limit('child_request_co:'‖company, 100, '1 hour')`, and show the requester's phone to the manager. Test: `19` (101 requesters). |
| P7-4 | Info | When an account is deleted, the parent is anonymized, but the authorized receivers the parent added (third parties' names and phones) stay. The child's own record stays with the company, which is correct for safety records. | `…0800:240-257` | Also deactivate and blank `authorized_receivers` with `added_by = p_user`. Tell the parent the company keeps the child's transport records. |
| P7-5 | Info (bug) | `platform_set_contact` with an empty field fails with a database error (`app_settings.value` is not-null). | `…0800:306-330` | Delete the setting when the value is null. |

Checked and passing:
- `correct_trip_record` works only for today's crew of that trip or the owner; it is audited.
- `cancel_child_request`, `reject_student_request` and `owner_student_requests` work only on your own request or your own company, and they never delete an active child.
- Privacy requests:
  - you see only your own;
  - the requests table is not readable by any client;
  - deletion is refused for staff or crew accounts and while an invoice is unpaid;
  - deletion anonymizes the parent and keeps the trip records.
- The platform contact is readable by any signed-in user and settable only by the platform admin, and it rejects `javascript:` links and links other than wa.me.
- The platform admin sees data requests, including the requester's phone. This is an R-62 exception, needed to handle P-05.

### Round 5 (stage 6 platform panel, stage 7 isolation proof): 2026-12-30
Reviewed: `20261231000500_security_round4.sql` (the round-4 fixes: verified, all round-4 tests pass) and `20261231000600_platform.sql` (plans, companies, subscriptions, platform invoices and payments, owner invites).
Full suite on a fresh private copy (`BUSNA_DB=busna_security bash scripts/db-reset.sh --seed`, then `PGDATABASE=busna_security npm test`): **213 tests: 210 pass, 3 fail**. The 3 failures are P6-1 (2 tests) and P6-2.
New tests:
- `17-isolation-matrix`: 12 tests, generated from the catalog. It covers 41 tables and 114 functions × 10 roles × each victim. For every call it checks for leak markers, a victim-row checksum and an existence oracle. An unclassified function or argument fails it. The owner-facing summary is in `docs/isolation-report.md`.
- `18-platform`: 7 tests.
- `11-stage3` `calls()` adds company_subscription, create_platform_payment, my_platform_payment and platform_pay_status_check.
- The `07` R-71 scanner now also covers `platform_payments`, and `paid_until` writes, which are allowed only from `platform_set_subscription`.
Tip: the shared `busna_schools` database was dropped and recreated by other work while the suite ran, which gave false failures. Run on a private copy as above.

#### 7.0 Verification
| Check | Verdict | Evidence |
|---|---|---|
| Company ↔ company isolation, all roles, all tables and functions | Pass | `17` tables and functions for owner B, driver B, and all A roles against B. |
| Family ↔ family isolation in one company (incl. a parent with no children) | Pass | `17` (victims A1/A2). |
| No existence oracle with a foreign id | Pass | `17`: the same answer for a victim id and a random id. |
| R-62 platform sees companies, owners' contact, counts only | Pass (P6-1) | `17` (personal victim), `18` R-62. |
| Platform functions: platform admin only; platform money functions service_role only | Pass | `18`. |
| Company billing: staff see the state; invoices and paying owner-only | Pass | `18`, `11`. |
| R-71 for platform money (invoice paid, payment captured, paid_until) | Pass | `07` (manual paid_until by the platform admin is audited with a reason). |
| Round-4 fixes P4-10, P5-1..P5-5, P5-10 | Fixed | `0500`; tests in `13`, `15` and `16` pass. |
| Subscription "none" fails open (Code note) | **Accepted for now** (P6-3) | Every company has a row: tested, and `platform_create_company` always creates one. |
| `owner_setup` lists owner invites to the owner (Code note) | Info, folded into P6-2 | Same company only; but the owner can revoke them (P6-2). |

#### 7.1 New findings (ranked; older open items in R4.1 stay open: F-5, P5-6..P5-9, P4-11, P4-12, N-6, N-7)
| # | Sev | Finding | File:line | Concrete fix |
|---|---|---|---|---|
| P6-1 | **Medium** | **The platform admin can become an owner of any company and read its children.** `platform_invite_owner` accepts any phone, including the admin's own. `accept_staff_invite` makes it an owner membership, and from then on everything in that company is readable. This defeats R-62. The company's owners are not told: the audit row goes to the platform log only (company_id null). The admin account is protected by SMS OTP only. | `…0600:482-501, 565-580`; `…0100_security_round2.sql:138-160` | (1) `accept_staff_invite` refuses when `app.is_platform_admin()`. (2) An owner invite for a company that already has an active owner also writes `app.audit(company, 'owner.invited_by_platform', …)` and notifies the existing owners. (3) `app.require_platform_admin()` requires `auth.jwt()->>'aal' = 'aal2'`: enable Supabase TOTP MFA for platform admins (§4). Tests: `18` "cannot turn into a company member", "shows in the company's own audit log". |
| P6-2 | Low | A company owner can revoke an owner invite sent by the platform: `revoke_staff_invite` has no role filter. This can block a handover of the company. `owner_setup` also lists owner invites, hidden only in the UI. | `…0300_owner_dashboard.sql:1287-1299`; `…0100:184+` | `revoke_staff_invite` raises `not_found` for `role = 'owner'`. `owner_setup` filters `role <> 'owner'`. Test: `18` "owner invites belong to the platform". |
| P6-3 | Low | Subscription state `none` (no row) is unlimited (fail-open). It is safe today, because every company has a row. A company inserted by hand or by a future path would bypass plan limits; this is billing, not data. | `…0600:164-175, 209-218` | Treat `none` like `expired` in `require_can_grow` (growth only; never safety). Keep the `18` test that every company has a row. |
| P6-4 | Info | Parents and crew can read `companies.last_invoice_no` (the invoice volume), `suspended_reason`, `tap_live_mode` and `created_by` (the platform admin's user id). | `companies` grants | Use column grants: `id, name, phone, city, status, near_alert_minutes, absence_cutoff_minutes` for non-managers, or a `company_public` view. |
| P6-5 | Info | The platform admin can set `paid_until` by hand. It is audited with a reason. A stolen admin session could also grant free time. | `…0600:629-670` | Covered by P6-1(3) MFA. Show the manual changes in the platform log (already listed). |

### Round 4 (stage 5 messages/push/retention, payment round-3 fixes): 2026-12-30 (history; current status of new items in Round 5 above)
Reviewed line by line: `supabase/migrations/20261231000300_messages_push_retention.sql`, `20261231000400_payments_round3.sql`, `supabase/functions/_shared/{webpush,push,handlers,tap,env}.ts`, `push-send`, `pay-reconcile`, `web/js/chat.js`, `web/js/push.js` and the push handlers in `web/sw.js`.
Test run after a fresh `npm run db:reset` at commit b06041b: `cd tests/security && npm test` gives **194 tests: 189 pass, 5 fail**. The 5 failures are P4-10 (the agreed rule, waiting for Code), P5-1, P5-2, P5-3 and P5-5 below.
New in this round:
- `15-messages-push` (14 tests) and `16-push-edge` (5 tests, no network).
- 7 more tests in `13-payments` and 2 more in `14-pay-edge`.
- `11-stage3` `calls()` now includes owner_payments, owner_invoice, issue_invoices, save_fee_plan, set_fee_plan_active, discount_invoice, cancel_invoice, mark_payment_refunded, owner_conversations, owner_conversation, send_company_message and set_conversation_closed.
- Parent-side functions (send_message, my_conversation(s), mark_conversation_read, submit_medical_note, the push functions, pay_status_check) are covered by family/crew/other-company matrices in `15` and `13`.

**Follow-up (same day):** Code fixed P4-10, P5-1, P5-2, P5-3, P5-4 and P5-5 in `20261231000500_security_round4.sql`, plus `webpush.ts`, `tap.ts` and `chat.js` (`dir="auto"`, P5-10). This is not committed yet. The push host allowlist is checked twice: `app.push_endpoint_ok` in the database and `sendPush` in the edge function. The live-mode check now refuses anything except `live_mode = true` for a live company.

P5-3 fail-closed showed that the payment fixtures sent no `live_mode`. They now do:
- `14` fakeTap charges carry `live_mode: true`;
- the `13` `confirm` helper passes `p_live_mode = true`;
- the test that checks the other mode still sends `false`.

After a fresh `npm run db:reset`: **194 tests, 194 pass, 0 fail**. Still open: P5-6..P5-9 (Info) and F-5 (Low), plus the older Info items.

#### R4.0 Verification

| ID / check | Verdict | Evidence |
|---|---|---|
| P4-1 stale payment (Code note b: not cancelled in `create_payment`, left to expire or end as `refund_due`) | **Fixed, safe** | `…0400:106-144, 419-443`; `handlers.ts:121-125`. Tested: after a discount the old payment is not reused, cannot get a Tap charge (`charge_mismatch`), and pay-create opens Tap for the new amount. If the old page is paid anyway, in either order, it ends `refund_due` and the invoice is paid exactly once, for the current amount. The co-guardian is told `payment_pending` while a page is live. Residual (Info): a parent can still pay twice (old page and new page); the second capture becomes a refund (P5-6). The R-71 scanner stays clean: only service-role code changes status. |
| P4-2 refund_due + `mark_payment_refunded` | **Fixed** | `…0400:23-52, 199-228, 550-563`. Tested: final status `refund_due` blocks nothing. The refund record is owner-only (staff, parent, other owner and platform admin get `not_found`), only for an open refund, once, with a note, and audited. `payment_refunds` is readable by managers only and writable by nobody. |
| P4-3 race | **Fixed** | `pay_claim_charge` (`…0400:401-415`) and `handlers.ts:128-150`. Two simultaneous taps give one payment and one page. |
| P4-4 reconciliation | **Fixed** | `pay_due_rechecks` (`…0400:448-486`) and `handlePayReconcile`. Tested: a capture whose webhook was lost is settled by the cron run. The cron run answers with counts only and leaks no key. |
| P4-5 pay-status rate limit | **Fixed** | `pay_status_check` (`…0400:170-196`). Tested: family only; one Tap re-fetch per 10 s per payment; the 61st check in 10 min gives `rate_limited`. |
| P4-6 live/test mode | **Partly fixed** (P5-3) | A key of the other mode gives `tap_key_mode`, and a charge with the other `live_mode` is refused (DB and webhook). A charge *without* `live_mode` is still accepted. Clients cannot change `tap_live_mode`. |
| P4-7 charge-less payment expiry | **Fixed** | Payments with no charge expire after 30 min. Tested: an expired payment that Tap captures after all still settles (paid or refund_due), never lost. |
| P4-8 SW demo files | **Fixed** | `sw.js` excludes `/^js\/demo[\w-]*\.js$/`. |
| P4-9 invoice numbers | **Fixed** | Numbered per company by a trigger and a row lock. Tested: another company's numbers do not move. |
| P4-10 minimum amount | **Rule decided, open** | See the decision under 7.1. The test is updated and currently fails until Code implements it. |
| F-2 health text through chat | **Fixed** | `submit_medical_note` (`…0300:365-389`). Tested: only a guardian of that child (crew, owner, staff, other families: refused). It needs a live `medical_note` consent (clearing is always allowed), stores ciphertext, returns only `has_note`, and is never readable back by the parent. It is audited without the text, limited to 1000 characters and 10 per hour. |
| F-13 push respects `deliver_after` | **Fixed** | `notify_due` (`…0300:485-520`). Tested: held (undo window) and canceled notifications are never claimed. Each is claimed once. Only whitelisted data keys go out (no receiver name, medical text, phone or message text), and only to that user's devices. |
| F-11 retention | **Fixed, with gaps** (P5-1, P5-4) | `app.retention()` (`…0300:541-643`). Tested: periods for messages (365 d) and notifications (180 d). It is not client-callable. Scheduling waits for the owner (§4). |
| Message isolation | Pass | Crew, other families and other companies get `not_found` from every message RPC and see 0 rows of company A's conversations. Only the owner closes a conversation. A parent's message notifies owner and staff (not crew) without the text. The parent never sees staff names. |
| Stored XSS / bidi spoofing | Pass (Info P5-5) | Tags are stripped server-side, and the client renders text nodes only (`chat.js` `bodyNodes`, `h()` uses `createTextNode`). RLO/LRO/LRI/RLM/LRM and control characters are stripped. Length is 1..2000. Missed: U+061C (P5-5). |
| Rate limits | Pass | Parent messages 20/10 min (tested), company 60/10 min, medical note 10/h (tested), push registration 30/h, pay-status 60/10 min (tested). |
| Push subscription isolation | Pass | No client can read or write `push_subscriptions`. Only the owner of a row removes it, and `my_push_status` is per user. Endpoints must be https and keys are checked. Missing: a host allowlist (P5-2). |
| Payload minimal / encrypted | Pass | `buildPayload` uses fixed wording and the child's first name only. Every link is an in-app `#/…` hash, including for a hostile `invoice_id`. RFC 8291 encryption is checked: the push service never sees the text. The VAPID token is bound to the push-service origin with exp ≤ 24 h. Redirects are refused, and a 410 removes the endpoint. |
| notificationclick | Pass | `safeHash` accepts only `#/[\w/-]{0,200}`, so other origins, `//`, `..` and `javascript:` all fall back to `#/home`. The target is `index.html` on our own scope, and windows of other origins are skipped. |
| Cron auth | Pass | `push-send` and `pay-reconcile` compare `Bearer CRON_SECRET` in constant time. Missing, wrong, prefix or suffix secrets, or an unset secret, give 401 and claim nothing. `app.call_edge` reads `project_url` / `cron_secret` from Vault at run time; there is no secret in SQL, it targets only its two functions, and it is not client-callable. |

#### R4.1 Open findings as of round 4

**Decision P4-10 (the rule for Code):** after a discount the invoice must still be at least **100 halalas (1.00 SAR)**, otherwise `discount_too_big`. A full waiver is not a 0-amount invoice: the owner uses `cancel_invoice` with a reason, which is audited. That keeps `amount_halalas > 0`, the payments trigger and the totals unchanged. I could not confirm Tap's SAR minimum charge offline (S-5). If the sandbox shows a higher minimum, raise this constant to it. Test: `13` "P4-10 rule…".

| # | Sev | Finding | File:line | Concrete fix |
|---|---|---|---|---|
| P5-1 | **Medium** (new) | **An archived child's medical note is kept forever.** `set_student_status('inactive')` does not clear `medical_notes_enc`, and `app.retention()` has no medical step. P-04 promises deletion when the child leaves, and this is a child's health data (PDPL special category). | `20261230000300_owner_dashboard.sql:1179-1185`; `…0300:629-643` | Add `app.purge_medical_notes(30)` to `retention()`: `update students set medical_notes_enc = null where status='inactive' and updated_at < now() - 30 days and medical_notes_enc is not null`, with audit `medical.purged` and no text. The 30 days allow an archive to be undone. Test: `15` "P-04 medical notes…". |
| P4-10 | Low | Minimum amount after a discount (rule above). | `…0200:621` | Implement the rule. |
| P5-2 | Low (new) | **Push endpoints are not allowlisted.** Any parent can register `https://10.0.0.5/…`, `https://169.254.169.254/…` or any host, and `push-send` then POSTs there once per notification: a blind SSRF from the edge runtime, with a fixed method, encrypted body and status-only result. **Decision: allowlist.** | `…0300:396, 438`; `webpush.ts:105, 115` | Accept only https on `fcm.googleapis.com`, `*.push.services.mozilla.com`, `web.push.apple.com`, `*.notify.windows.com`, with no IP literal, port or userinfo, in the table check, in `save_push_subscription`, and again in `sendPush`. Test: `15` "push endpoint SSRF…". |
| P5-3 | Low (new) | **Live-mode check fails open.** If the re-fetched charge has no `live_mode`, `confirmArgs` passes `null` and `confirm_tap_charge` skips the check. Combined with a key that has no `sk_` prefix, a test charge could settle a live company. | `tap.ts:180`; `…0400:520` | For a company with `tap_live_mode = true`, treat `p_live_mode is distinct from true` as a mismatch (after S-2 confirms Tap returns `live_mode`). Test: `13` "P4-6 live/test mode…". |
| P5-4 | Low (new) | Retention misses the handover records. `trip_students` (receiver names, handover times), `alerts` and old `trips` are never purged; only `trip_events` are (P-04: board/drop records 1 school year). | `…0300:552-561` | Purge `trip_students` and `alerts` of trips with `service_date` older than 400 days (then the trips), in `retention()`. |
| F-5 | Low | CSP `connect-src https://*.supabase.co wss://*.supabase.co` still allows any Supabase project. | `web/index.html:9` | Pin the project ref at deploy; send CSP, `frame-ancestors 'none'` and `Referrer-Policy` as HTTP headers. |
| P5-5 | Info (new) | The message filter strips the main bidi controls but not U+061C (ARABIC LETTER MARK), U+2028/U+2029 or U+FEFF. Rendering is safe (text nodes); this is display spoofing only. | `…0300:49` | Add `\u061C\u2028\u2029\uFEFF` to the character class. Test: `15` "Arabic Letter Mark…". |
| P5-6 | Info (new) | A stale payment that already has a Tap page stays `pending` and is re-fetched every 10 min forever while Tap keeps it INITIATED. A parent can pay the old page and the new one; the second capture becomes `refund_due`, so no money is lost, but the refund is manual. | `…0400:469-475` | After Tap's page lifetime (S-3; e.g. 24 h), cancel it locally. A late webhook still settles it, which is tested. Optionally show "you have an older open payment page" in the app. |
| P5-7 | Info (new) | `save_push_subscription` deletes another user's row with the same endpoint, so someone who knows a victim's endpoint URL can stop their pushes. Endpoints are unguessable capability URLs that no API returns. | `…0300:444-445` | Accept, or delete only rows whose keys match. |
| P5-8 | Info (new) | Push is at most once: rows are marked sent when claimed and not retried. A lost "bus near / not boarded / no receiver" push is not re-sent; the in-app list still has it. | `…0300:494-503`; `push.ts:185-206` | One retry for URGENT kinds, or leave unsent until a 2xx. |
| P5-9 | Info (new) | The cron secret travels through pg_net's request queue (`net` schema) as a header. | `…0300:679-683` | Keep `net` unexposed (§4) and rotate `cron_secret` / `CRON_SECRET` together if a DB dump leaks. |
| P5-10 | Info (new) | Chat bubbles have no `dir="auto"`, so mixed Arabic/Latin text reorders by the page direction. | `web/js/chat.js:48` | Add `dir="auto"` (and `unicode-bidi: plaintext`) to `.chat__text` and the composer preview (Design team is editing `chat.js`). |
| P4-11 | Info | `pay-webhook` answers 200 for an unknown charge, 401 for a known one with a bad signature. | `handlers.ts:187-197` | Accept, or answer 200 to both and only log. |
| P4-12 | Info | The payer's first name and phone go to Tap as `customer`. | `tap.ts:170-189` | List Tap as a processor in the privacy notice and DPA. |
| N-6 | Info | The printed student card shows full name and school next to the QR code. | `web/js/owner.js` | First name + class only. |
| N-7 | Info | `trip_roster` gives the crew guardian phones on way-home trips. | `…0200_crew_screens.sql:676-682` | Acceptable as limited. |
| F-13 | Info | Still not built: guardian phone change (R-54), data export/deletion requests (P-05), platform-owner RPCs. | — | Build against the requirements, with grants and tests. |

Closed in this round: P4-1, P4-2, P4-3, P4-4, P4-5, P4-7, P4-8, P4-9, F-2, F-11 (gaps P5-1/P5-4), F-13 push part. P4-6 is replaced by P5-3.

#### R4.2 Needs a Tap sandbox check
S-1..S-4 as in Round 3, plus:
- **S-5** Tap's minimum charge for SAR (the P4-10 constant).
- **S-6** `GET /v2/charges/{id}` really returns `live_mode` (P5-3).

#### R4.3 What the tests prove (round 4 additions)
- Messages stay between a guardian and that guardian's company: crew, other families and other companies get `not_found` and 0 rows. The text is plain (tags and bidi overrides stripped, length bounded) and rate limited. Close/reopen is owner-only and audited.
- Health information has a write-only, consented, encrypted, audited path that the parent cannot read back.
- Push: subscriptions are private per user, only due notifications go out, the payload is minimal and encrypted, clicks open only in-app routes, and the cron endpoints need the secret.
- Payments round 3: stale payments are never reused or charged and late captures become `refund_due`. Refund records are owner-only and one-time. Pay-status and reconcile are limited and authenticated, the mode check works, and invoice numbers are per company.

### Round 3 (stage 4 payments, round-2 fixes): 2026-12-30 (history; current status of every finding is in Round 4 above)
Reviewed line by line: `supabase/migrations/20261231000100_security_round2.sql`, `20261231000200_payments.sql`, `supabase/functions/_shared/{tap,handlers,env}.ts`, `pay-create`, `pay-webhook`, `pay-status`, `web/js/pay.js`, `web/js/demo-pay.js`, the payment parts of `web/js/owner.js`, and `README.md`. Migrations after `20261231000200` are out of scope for this round.
Test run after a fresh `npm run db:reset`: `cd tests/security && npm test` gives **166 tests: 163 pass, 3 fail**. The 3 failures are P4-1 (2 tests) and P4-2 below. That reset already included the Code team's uncommitted stage-5 migration `20261231000300_messages_push_retention.sql`. It applies cleanly and breaks none of these tests, but I have not reviewed it.
New in this round:
- `12-round2-fixes` (8 tests): N-1, N-2 (including a user with `phone_confirmed_at = null`), N-4 and N-5.
- `13-payments` (17 tests): the payment RPCs in the database.
- `14-pay-edge` (12 tests): the edge-function handlers, with a fake Tap and no network.
- 1 more test in `09-frontend` (payment redirects). The `R-71` scanner in `07-payments` now looks only at money writes (paid/captured/amount/charge id) and follows calls into `app.*` helpers (Lead note a).

#### R3.0 Verification: round-2 fixes and the payment checks

| ID / check | Verdict | Evidence |
|---|---|---|
| N-1 consent to join | **Fixed** | `…0100:74-181`. `invite_staff` always answers `pending`. Tested: an existing user (another company's driver) is not a member until **they** call `accept_staff_invite`. Only the invited phone sees the invite (`my_staff_invites`). Anyone else gets `not_found` from accept/decline. Accepting twice and accepting after decline or revoke both fail. |
| N-2 expiry + verified phone | **Fixed** | `…0100:17-71`. Tested (Lead note c): an `auth.users` row with `phone_confirmed_at = null` does **not** join; setting it joins (positive control). An invite 8 days old neither activates nor can be accepted. An account that existed before the invite, or that changes its number to an invited one, must accept. |
| N-3 crew cache purge | **Fixed** | `web/js/crew.js`. The `09-frontend` test now passes. |
| N-4 device time | **Fixed** | `…0100:263-285`. Tested: a start with a device time 1 day ahead stores `client_ts = null` and nothing in the audit log. |
| N-5 resolve | **Fixed** | `…0100:288-408`. Tested: a running (not blocked) trip gives `trip_not_blocked`. "Handed at office" accepts only this child's linked guardian or listed receiver. Another child's guardian or receiver, another company's, or a random id gives `receiver_not_authorized`. |
| F-1 payments | **Built; reviewed** | See the rows below and the findings P4-x. |
| Amount / currency / metadata tampering | Pass | `create_payment(p_invoice)` takes no amount. Tap gets the amount, currency (SAR), metadata and return URL from the DB row; client-sent `amount`, `currency`, `metadata` and `redirect` are ignored. `confirm_tap_charge` refuses 10 tampered variants, audits each as `payment.mismatch`, and changes nothing. The DB trigger blocks even service_role from capturing another amount or rewriting a payment. |
| Webhook replay / forged signature | Pass | Unsigned webhooks, a wrong signature, one signed with another company's key, or a signature over other values all get 401 and change nothing. With a valid signature the body is only a hint: body `CAPTURED` while Tap says `INITIATED` leaves the invoice due. The same capture twice gives `changed: true` then `false`, with one audit row and one notification. A late FAILED/VOID/INITIATED never un-pays. |
| Charge from another company (key mismatch) | Pass | A charge made in company B's Tap account whose metadata names A's payment is refused (signature checked with A's key; the re-fetch with A's key would also 404). Metadata naming another company or invoice is refused in SQL too. One charge id cannot settle two payments (unique). |
| Double payment race | Pass (Low P4-3) | `create_payment` locks the invoice row (`for update`), and there is a unique open payment per invoice and a unique captured payment per invoice. Two simultaneous `pay-create` calls give one payment and one returned Tap page, but see P4-3. |
| needs_refund | Safe, but **P4-2** | A capture for a canceled or changed invoice never marks it paid; the owner sees `needs_refund` and it is audited. The payment then stays `pending` forever. |
| Guardian of another child | Pass | `my_invoice`, `create_payment`, `my_payment` and `pay-status` give the same `not_found`/404 for another family (same or other company) as for a random id. RLS shows them 0 rows. The child's other guardian can read the invoice and is told `payment_pending` while a page is open. |
| Owner discount abuse | Pass (but **P4-1**) | Refused: negative, equal to or above the subtotal, `2^31-1`, no reason or a 1-letter reason, on a paid invoice, and during an open Tap page. A second discount replaces the first. Both are audited with before/after. Nothing an owner can call sets `paid`. |
| Staff vs owner | Pass | Staff may read `owner_payments`/`owner_invoice` and issue invoices. Plans, discount, cancel and refund are owner-only. Every other role, another company and the platform admin get `not_found`; anon gets `permission denied`. |
| Plans and issuing | Pass | The amount is bounded 1–100,000 SAR, and another company's school, route or plan is refused. The due date must be today to +180 days. Issuing twice skips existing invoices. The amount comes from the plan, and only that company's guardians are notified. |
| CSV export | Pass | The payments CSV uses the same escaper (formulas neutralised, tested). It is owner/staff only. |
| Return URL / open redirect / pid enumeration | Pass (Low P4-5) | The return URL is `APP_URL/#/pay/return?pid=…`, set server-side. A Tap answer with a non-Tap URL (`http:`, `tap.company.evil`, `evil/?tap.company`, `javascript:`) is never forwarded (503). `pay.js` re-checks the URL before `location.assign`, and that is the only navigation in the app. `pay-status` checks ownership before any Tap call. A foreign pid and a random pid give identical 404s. |
| Secrets never logged / returned | Pass | Across every path (success, bad signature, Tap down, missing key) no response, log line or console output contains a key, `Bearer`, a guardian name or a phone. `pay_tap_secret`, `pay_charge_context`, `attach_tap_charge` and `confirm_tap_charge` give `permission denied` to clients; Vault is unreadable. Parent JSON has no charge id, Tap status, `needs_refund` or `guardian_id`. |
| Tap `hashstring` field order | **Needs a sandbox check** (S-1) | `tap.ts:107-119` matches the order I know from Tap's docs. This cannot be verified offline; see below. |

#### R3.1 Findings as of round 3

| # | Sev | Finding | File:line | Concrete fix |
|---|---|---|---|---|
| P4-1 | **Medium** (new) | **A Tap charge for the old amount after a discount.** `discount_invoice` is allowed once the open payment is more than 30 min old, but `create_payment` then returns that same payment, with its old amount. `pay-create` takes the amount from the **payment** row, so it opens (or continues) a Tap page for 350 SAR while the invoice and the pay button say 300 SAR. If the parent pays, the capture lands in `needs_refund` and the invoice stays due (then P4-2). | `20261231000200_payments.sql:328-334, 592-600, 624`; `handlers.ts:105-122` | In `create_payment`: if the open payment's amount differs from `i.amount_halalas`, close it (`canceled`; when it has a charge id, let the edge re-fetch it first and cancel only if not CAPTURED) and open a new one. Add `invoice_amount_halalas` to `pay_charge_context`; `pay-create` refuses to continue a charge whose amount differs from it. Tests: `13` "after a discount…", `14` "pay-create after an owner discount…". |
| P4-2 | **Medium** (new) | **A `needs_refund` payment stays `pending` forever.** It stays the invoice's single open payment (`payments_one_pending_uq`): the same guardian's `pay-create` answers `payment_pending` on every try, and the other guardian is refused. The invoice can never be paid. The owner cannot record the refund (`mark_invoice_refunded` works only on paid invoices), so the `needs_refund` count never clears. | `…0200:823-833, 85, 663-684` | Give such a payment its own final status (e.g. `refund_due`, allowed by `app.check_payment`, outside the pending index). Add an owner-only `mark_payment_refunded(payment, note)` that clears `needs_refund` (audited). Test: `13` "a captured-but-refundable payment…". |
| F-2 | **Medium** | Medical notes are still planned to arrive "by message", so the plaintext would sit unencrypted in `public.messages`. Stage 5 (messages) is being built now. | `20261229000900_fn_company.sql:167` | Write-only parent RPC `submit_medical_note(student, text)` that encrypts directly. Never route health text through chat. |
| P4-3 | Low (new) | Two simultaneous `pay-create` calls each open a Tap charge. The second `attach_tap_charge` fails, so that parent gets a 500 error and an orphan INITIATED charge stays at Tap. No money risk: its URL is never returned. | `handlers.ts:109-129` | On `charge_mismatch` from attach, re-read `pay_charge_context` and return the attached charge's URL. Better: claim the payment in the DB (`opening_until`) before calling Tap. |
| P4-4 | Low (new) | No reconciliation. If webhooks fail verification (see S-1) and the parent closes the app before the return page, a CAPTURED payment stays `pending` and the owner sees the invoice as due. The parent's next pay attempt settles it via re-fetch, so there is no double charge. | no job | A scheduled service-role job every ~10 min re-fetches `pending` payments that have a charge id and are older than 5 min (`confirm_tap_charge`). Alert the owner when one is older than 1 h. |
| P4-5 | Low (new) | `pay-status` / `my_payment` are not rate limited. Each `pay-status` on a pending payment makes a Tap GET with the company's key, so a parent (or a stolen session) can burn that company's Tap API quota. | `handlers.ts:178-200`; `…0200:345-367` | Apply `app.rate_limit('pay_status:'||uid, 60, '10 minutes')` before the re-fetch. Re-fetch a given payment at most every 10 s (`last_checked_at`). |
| P4-6 | Low (new) | Nothing checks that a charge is **live**. If a `tap_secret_<id>` holds an `sk_test_` key in production, test-card "payments" mark real invoices paid. | `tap.ts:198-207`; `…0200:721-736` | In production, `pay_tap_secret` refuses keys that are not `sk_live_…`, unless an explicit `app_settings` flag allows test keys. The edge also requires `fetched.live_mode === true`. Added to §4. |
| P4-7 | Low (new) | An open payment without a charge (pay pressed, app closed before Tap answered) never expires. The other guardian gets `payment_pending` until the first one pays, and for 30 min the owner cannot discount or cancel. | `…0200:328-334, 592-600` | `create_payment` (any guardian of the child) cancels a pending payment that has no charge id and is older than 5 min, then opens a new one. `invoice_has_open_payment` counts only payments that have a charge id. |
| P4-8 | Low (new; **fixed in the working tree**) | At commit df988b2, `sw.js` excluded `js/demo.js` and `js/demo-owner.js` but not the new `js/demo-pay.js` (dev-only, so the impact was small). The Code team's uncommitted stage-5 `sw.js:75` now excludes `/^js\/demo[\w-]*\.js$/`, and the test passes. | `web/sw.js:73` (df988b2) | Commit it with stage 5. Test: `09` "service worker never stores demo…" (now generic over `js/demo*.js`). |
| F-5 | Low | CSP `connect-src https://*.supabase.co wss://*.supabase.co` still allows any Supabase project. | `web/index.html:9` | Pin `https://<ref>.supabase.co wss://<ref>.supabase.co` at deploy; send CSP, `frame-ancestors 'none'` and `Referrer-Policy` as HTTP headers. |
| F-11 | Low | Still no retention job (positions, `rate_limits`, `trip_events`, `notifications`, `messages`). Now also payments/audit retention rules for money records (P-04). | `20261229000900_fn_company.sql:234` | One `app.retention()` run by pg_cron (owner schedules it, §4). Keep invoices/payments for the legal accounting period only. |
| P4-9 | Info (new) | `invoice_no` comes from one global sequence, so every parent and owner can see how many invoices the whole platform issues. | `…0200:40, 51` | A per-company counter (`companies.next_invoice_no`, row lock), or show `<company prefix>-<n>`. |
| P4-10 | Info (new) | A discount may leave 0.01 SAR to pay, which is below Tap's minimum charge, so the parent gets «الدفع مو متاح». | `…0200:621` | Require `subtotal - discount ≥ 100` halalas (the same as the plan minimum), else cancel. |
| P4-11 | Info (new) | `pay-webhook` answers 200 (`ignored`) for an unknown charge but 401 for a known charge with a bad signature, which confirms that a charge id is Busna's. The ids are Tap's random ids. | `handlers.ts:155-165` | Accept, or answer 200 to both and only log. |
| P4-12 | Info (new) | The payer's first name and phone go to Tap as `customer` (needed by Tap); the child's name does not (verified). | `tap.ts:170-189` | List Tap as a processor in the privacy notice and DPA (P-02, P-03). |
| N-6 | Info | The printed student card shows full name, school and company next to the QR code. | `web/js/owner.js:963-1017` | First name + class only, without the school name. |
| N-7 | Info | `trip_roster` gives the crew every guardian's phone on way-home trips. | `…0200_crew_screens.sql:676-682` | Acceptable: limited to to_home trips and today's crew, and purged with the crew cache (N-3 fixed). |
| F-13 | Info | Not built yet: messages (R-57; in progress as stage 5), guardian phone change (R-54), data export/deletion (P-05), platform-owner RPCs, push delivery. Push **must** send only notifications with `deliver_after <= now()`, and never payment details beyond the period and amount. | — | Build against the requirements; add grants and tests. |

Closed in this round: N-1, N-2, N-3, N-4, N-5, F-1 (replaced by P4-x).

#### R3.2 Needs a Tap sandbox check (cannot be verified offline; staging project + Tap test key only)
- **S-1 `hashstring`.** `tap.ts` builds `x_id{id}x_amount{amount}x_currency{currency}x_gateway_reference{reference.gateway}x_payment_reference{reference.payment}x_status{status}x_created{transaction.created}`, with the amount at 2 decimals for SAR, as Tap's webhook docs describe. Check with real sandbox webhooks:
  - (a) an amount **≥ 1,000 SAR**: Tap's PHP sample formats with `number_format`, which may produce `1,000.00`;
  - (b) `x_created` really is `transaction.created`;
  - (c) empty references;
  - (d) the header name is `hashstring`.

  A mismatch is fail-safe (401, nothing marked paid), but then payments settle only through `pay-status` (see P4-4).
- **S-2.** `GET /v2/charges/{id}` returns `metadata`, `amount` and `currency` as the code expects, and `reference.payment` is the receipt reference.
- **S-3.** How long an INITIATED charge's page stays payable, and whether Tap moves it to ABANDONED/CANCELLED by itself (the 30-min "pending" window and P4-1/P4-7 depend on it).
- **S-4.** Where Tap appends `tap_id` to a redirect URL that has a hash route (`/#/pay/return?pid=…`); check that the parent lands on the return page and that `pay.js:190` strips it.

#### R3.3 What the tests prove (round 3 additions)
- No function a client can reach, directly or through `app.*` helpers, sets paid/captured, writes a charge id, or changes an invoice amount, except the owner-only discount path. The scanner has positive controls.
- Clients cannot write any payment, invoice or plan column, use the invoice sequence, read Vault, or call the four service-role payment functions.
- Payment amounts and currency come only from the invoice. Tampered confirmations change nothing and are audited. Replays are idempotent, and nothing un-pays a paid invoice.
- The edge handlers ignore client-sent amount, metadata and return URL, refuse forged/foreign-key webhooks, decide only from the re-fetched charge, never forward a non-Tap URL, give no pid oracle, and never leak a key.
- Staff invites need the invited person's consent, expire after 7 days, and activate only on a verified phone.

### Round 2 (stages 2, 3a, 3b): 2026-12-30 (history; current status of every finding is in Round 4 above)
I reviewed migrations `20261230000100_parent_screens.sql`, `20261230000200_crew_screens.sql` and `20261230000300_owner_dashboard.sql`. In the PWA I reviewed `web/js/{app,parent,crew,queue,owner,qr,demo-owner,supabase}.js`, `web/sw.js` and `web/index.html`. Payments migrations were out of scope for this round.
Test run after a fresh `npm run db:reset` (with the seed): `cd tests/security && npm test` gives **128 tests: 125 pass, 3 fail**. The 3 failures are the new findings N-1, N-2 and N-3 below.
New tests: `11-stage3.test.mjs` (19 tests) and 5 more in `09-frontend.test.mjs`.

#### R2.0 Claimed fixes: verification

| ID | Claim | Verdict | Evidence |
|---|---|---|---|
| F-3 | Owner-only, audited exit from a blocked trip | **Fixed** | `public.resolve_blocked_trip` (`20261230000200_crew_screens.sql:464-545`). Tested: refused for staff, driver, attendant, parent, other owner and platform admin (`not_found`). It needs a name for "handed at office", writes audit `trip.resolve`, sends the parents a `resolved` notification, closes the alerts and completes the blocked trip. |
| F-4 | Server time for start/end; clamped offline times | **Fixed** | `…0200_crew_screens.sql:112-132`. Tested: `started_at` is server time even when the device claims 5 h earlier; a board claimed 90 min before start is stored at or after `started_at`; a device time ahead of the server is stored as no later than now. |
| F-6 | Crew must be an active member with that role in the same company | **Fixed** | `app.check_crew` (`…0300_owner_dashboard.sql:90-102`), used in `save_route` and `assign_trip`. Tested with another company's driver, a parent, and an attendant put in the driver role: all give `invalid_crew`. |
| F-7 | HMAC invite hash with a Vault key | **Fixed** | `…0300:169-191`. Tested: the hash differs from the old fixed-salt hash, and `app.invite_key()` cannot be executed by anon/authenticated. |
| F-8 | Parents see only their children's announcements and schools | **Fixed** | `…0300:249-279`. Tested: a route announcement reaches only parents on that route and a school announcement only parents at that school, both in the table and in notifications. Other companies see nothing, and parents cannot read other schools. |
| F-9 | Rate limit on alert-creating crew actions | **Fixed** | `…0200:135-137` (20 per 10 min per person, online and offline sync). |
| F-10 | Medical views refused by the rate limit are logged | **Fixed** | `…0300:206-241`. Tested: a rate-limited view returns `allowed:false` and writes a log row with `allowed=false`. |
| F-12 | Driver-only start/end/positions | **Fixed** | `app.require_driver_if_attendant` (`…0100_parent_screens.sql:67-106`). Tested: the attendant gets `driver_only`. A start more than 60 min before the schedule gives `too_early`. |

Also verified with tests:
- Every new company RPC (28 calls) is allowed for the owner. Staff may do manager work but not owner-only work. Parent, driver, attendant, another company's owner or staff, and the platform admin get `not_found`; anon gets `permission denied`.
- 16 cross-company references inside owner writes are refused.
- Held notifications (the 10 s undo window) are invisible to parents through the table, `my_notifications` and `mark_notifications_read`.
- Undo works only for the person who recorded the event, only within 10 s and only while the trip runs. It cancels the held notifications and is audited. It cannot undo end/start, or a child whose status changed since.
- Canceled trips cannot be started or recorded on.
- `owner_report` `medical_log` and `audit` are owner-only and contain no note text. The date range is capped.
- Staff invites are owner-only, can never create an owner, and activate only for the invited phone in that company. Revoked invites do not activate. Staff and parents cannot read invites, and no client can write them.
- CSV export neutralises `= + - @ TAB CR`.
- QR cards encode only `BUSNA-<board code>`.
- Sign-out sends and then clears the crew queue, the crew cache and every `busna.*` key.
- The service worker never stores `demo.js` or `demo-owner.js`, API responses or cross-origin requests.
- No `innerHTML` with data and no inline script/handler in any new JS. The CSP is still strict (only `img-src` changed to the exact tile host).

#### R2.1 Fixed during stage 1 (regression-tested)

| Sev | Finding | Test |
|---|---|---|
| High | Built-in PUBLIC EXECUTE default not revoked (future functions callable by anon). Fixed: global `alter default privileges revoke execute on functions from public` (`20261229000100_foundation.sql:21`). | 03 |
| High | Free-text receiver on the way home. Fixed: listed receiver or linked guardian only; `report_handover_problem` keeps the child on board. | 05 |
| High | Join code made anyone a company "guardian". Fixed: one-time phone-bound 8-digit invites, hashed, expiring, rate-limited, no oracle. | 02 |
| Medium | Staff could read medical notes. Fixed: owner + crew of today's trip only. | 06 |
| Medium | `track_child` ignored location consent. Fixed. | 04 |
| Medium | A captured payment could be for any amount. Fixed: trigger `app.check_payment`. | 07 |

#### R2.2 Findings as of round 2 (N-1..N-5 and F-1 closed in round 3)

| # | Sev | Finding | File:line | Concrete fix |
|---|---|---|---|---|
| F-1 | **High** (being built) | Payments flow (create_payment, Tap edge functions, `hashstring` webhook check, `GET /v2/charges/{id}` re-fetch) not reviewed yet. | next migrations | Build per R-70..R-77. `create_payment` must refuse `paid`/`void` invoices. Security reviews it in the next round. |
| N-1 | **Medium** (new) | `invite_staff` for a phone that already has an account immediately creates an **active membership without that person's consent**, and returns `status:'active'` vs `'pending'`. Any company owner can therefore (a) find out whether any phone number has a Busna account (enumeration, R-52), and (b) silently make a parent, or another company's driver, into their crew: that person's app home switches to the crew/company screens and they receive children's rosters they never asked for. | `20261230000300_owner_dashboard.sql:1268-1283` | Always create a `staff_invites` row and return `pending`. An existing user sees "Company X invited you as driver" and must call `accept_staff_invite(id)` (or decline). Only that call creates the membership. Test: `11-stage3` "inviting a phone that already has an account…". |
| N-2 | **Medium** (new) | Staff invites **never expire**. A number that changes hands (Saudi carriers recycle numbers) or an invite the owner forgot makes the next holder of that number a driver/attendant, with rosters, stops, guardian phones and medical notes on their trips. Activation also fires on the `auth.users` insert, which Supabase does when an OTP is *requested*, before the phone is verified. | `…0300:43-57, 403-430` | Add `expires_at` (e.g. 7 days) and check `expires_at > now()` in `activate_staff_invites`. Activate on `update of phone_confirmed_at` (verified phone) instead of `insert`, or check `new.phone_confirmed_at is not null`. Show expiry in the owner UI. Test: `11-stage3` "an old open invite…". |
| F-2 | **Medium** | Medical notes are still planned to arrive "by message", so the plaintext would sit unencrypted in `public.messages`. | `20261229000900_fn_company.sql:167` | Write-only parent RPC `submit_medical_note(student, text)` that encrypts directly. Never route health text through chat. |
| N-3 | Low (new) | The crew offline cache (`busna.crew.roster.<trip>`, with children's names, stops, receivers and guardian phones) is removed only when the driver ends the trip on this phone, or at sign-out. An attendant's roster, or a trip that was ended elsewhere, resolved by the owner or canceled, stays in `localStorage` indefinitely on a phone that never signs out. | `web/js/crew.js:65-73, 385, 1003` | On crew start, drop every `busna.crew.*` entry whose `saved_at` is not today (Riyadh), and drop a trip's roster when `my_trips_today` no longer lists it as running. Test: `09-frontend` "crew cache of earlier days…". |
| N-4 | Low (new) | The `start` event stores any client `client_ts` unvalidated in `trip_events` and in `audit_log.data` (the trip itself uses server time, so the safety impact is nil). This pollutes the audit trail. | `…0200_crew_screens.sql:112-114, 154-155` | Apply the same `now()+2min / now()-24h` check to `client_ts` for start/end, or drop it when out of range. |
| N-5 | Low (new) | `resolve_blocked_trip` also works on a trip that is still `in_progress` (not blocked). `handed_to_guardian_at_office` takes a free-text name instead of a listed guardian/receiver. It is owner-only and audited, so this is a data-quality risk only. | `…0200:484-502` | Accept `p_guardian_id`/`p_receiver_id` (validated as in `record_drop`) and use the note only as a fallback. Optionally require `status='blocked'` or an open handover alert for that child. |
| F-5 | Low | CSP `connect-src https://*.supabase.co wss://*.supabase.co` still allows any Supabase project. | `web/index.html:9` | Pin `https://<ref>.supabase.co wss://<ref>.supabase.co` at deploy; send CSP, `frame-ancestors 'none'` and `Referrer-Policy` as HTTP headers. |
| F-11 | Low | Still no retention job: `purge_positions` is not scheduled, and `rate_limits`, `trip_events`, `notifications` and `messages` are never trimmed (P-04). | `20261229000900_fn_company.sql:234` | One `app.retention()` run by pg_cron (owner schedules it, §4). |
| N-6 | Info (new) | The printed student card shows full name, school and company next to the QR code. A lost card identifies the child. | `web/js/owner.js:963-1017` | Consider first name + class only, without the school name. The QR itself holds only the board code (verified). |
| N-7 | Info (new) | `trip_roster` gives the crew every guardian's phone on way-home trips (needed for "call the parent"). | `…0200:676-682` | Acceptable. Keep it limited to to_home trips and today's crew (as now). Never cache it beyond the trip (see N-3). |
| F-13 | Info | Not built yet: messages (R-57), guardian phone change (R-54), data export/deletion (P-05), platform-owner RPCs, push delivery. Push **must** send only notifications with `deliver_after <= now()`. | `…0900_fn_company.sql:3-11`, `…0200:11` | Build against the requirements; add grants and tests. |

Closed: F-3, F-4, F-6, F-7, F-8, F-9, F-10, F-12 (see 7.0).

#### R2.3 What the tests prove (rounds 1 and 2)
- RLS on every table, including `staff_invites`. Clients have no write privileges or policies, and new tables and functions are not granted automatically. Every SECURITY DEFINER function has `search_path=''`. anon executes nothing. Vault keys and the decrypt/HMAC helpers cannot be reached.
- Tenancy is enforced by composite foreign keys plus runtime checks. Every role in company A sees zero rows of company B. Probing every uuid-taking RPC and every new owner RPC with B's ids leaks nothing.
- Parents see only their own children, and only the announcements and schools of their own children. Tracking is limited to the parent's own child, today, while the trip runs, while the child is expected or on board, and with consent. It returns the latest point only.
- Safety rules: `end_trip` is refused with a child on board (online and offline). Handover goes only to a listed receiver or guardian. The owner-only resolve is audited. Undo is limited to the person who recorded the event within 10 s, and held notifications stay hidden.
- Medical notes are encrypted and readable only by the owner and today's crew. Every view is logged, rate-limited views included. The log is owner-only.
- Offline sync is idempotent and re-validated. Times are clamped and start/end use server time.
- Frontend: no secrets, no data in `innerHTML`, strict CSP, the service worker caches static files only (no API or demo data), CSV formulas are neutralised, the QR holds only the board code, and sign-out clears local data.

---

## 8. Requests to other teams

- **Code (round 6)**: P7-1 before the pilot; P7-2, P7-3, P7-4, P7-5 when convenient. Keep the `aal` check strict: a missing claim is refused.
- **Code (round 5)**:
  - Before the pilot: P6-1 (platform admin cannot accept invites; owner invites logged to the company and notified; `aal2` for platform functions) and P6-2.
  - When convenient: P6-3, P6-4.
  - Every new function must be added to `AUDIENCE` in `tests/security/17-isolation-matrix.test.mjs`. The matrix fails until it is.
- **Owner (round 5)**: enable Supabase Auth MFA (TOTP) and require it for every platform admin account.
- **Code**:
  - Before real children's data: P5-1 (purge archived children's medical notes).
  - Before the first real payment: the P4-10 rule (≥ 1.00 SAR after a discount; waiver = cancel) and P5-3 (live-mode fail-closed).
  - Before the pilot: P5-2 (push host allowlist in DB and `sendPush`) and P5-4 (purge handover records).
  - When convenient: P5-5, P5-6, P5-8.
  - Every new RPC needs an explicit grant and a line in a security test (`11-stage3` `calls()`, `13`, or `15`).
- **Design / UX**:
  - (a) `dir="auto"` on chat text (P5-10).
  - (b) Owner invoice sheet: explain that a full waiver is "cancel with reason" (P4-10).
  - (c) The student card: first name + class only (N-6).
- **Owner** (not a team):
  - Complete §4: Vault `invite_key`, `medical_key`, `tap_secret_<company_id>`, `project_url`, `cron_secret`; edge secrets `CRON_SECRET` and VAPID; enable `pg_cron` + `pg_net` and run `select app.schedule_jobs();`.
  - Tap sandbox checks S-1..S-6 on a staging project before taking real payments.
