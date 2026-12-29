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
- **R-72** Edge function `tap-webhook` verifies Tap `hashstring` (HMAC-SHA256 over the documented field order with the secret key) with constant-time compare; rejects otherwise.
- **R-73** Even after a valid webhook, the edge function **re-fetches** the charge `GET /v2/charges/{id}` with the secret key and compares status = `CAPTURED`, amount, currency, `metadata.payment_id`/`reference.order` with the DB row before marking paid.
- **R-74** Idempotent: unique constraint on `tap_charge_id`; marking paid is a no-op if already paid; one charge cannot pay two invoices.
- **R-75** Redirect page (`?tap_id=`) never marks anything paid; it only asks the server to verify.
- **R-76** Tap secret key only in edge function secrets (Supabase dashboard); only the publishable key may appear in `config.example.js`.
- **R-77** Parent can only create payment for invoices of their own children in their company.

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
- **P-04 Retention**: positions 24 h after trip end; board/drop events 1 school year (+ dispute window); messages 1 year; medical notes deleted when child leaves the company; audit log 2 years. Implemented as a scheduled cleanup function.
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
- [ ] Database → **Vault**: create secret `medical_key` (random 32+ bytes). Never paste it in chat or repo.
- [ ] Edge Functions → Secrets: `TAP_SECRET_KEY`, `TAP_WEBHOOK_SECRET` (if distinct). Never in repo.
- [ ] **Never** use the `service_role` key in the browser, in `config.js`, or in any HTML/JS file.
- [ ] Database → Network restrictions / SSL enforcement on; database password strong and stored only in a password manager.
- [ ] Run Supabase **Security Advisor** and **Performance Advisor**; zero errors before go-live.
- [ ] Enable Point-in-Time Recovery / backups; backups are also personal data (same region).
- [ ] Organization: MFA on for every dashboard member; minimum number of members.
- [ ] Region: closest to KSA (see P-06).
- [ ] Tap dashboard: webhook URL = edge function URL, allowed domains = production only, live keys only in production project.

---

## 5. Sign-off checklist (severity-ranked) — the lead uses this per stage

**Critical (blocks any demo with real data)**
1. [ ] RLS on every table; no write grants/policies for anon/authenticated (R-01, R-02). `npm test` in tests/security green.
2. [ ] Cross-company isolation proven for every table and every RPC (R-04, R-05, R-10).
3. [ ] Parent sees only own children; tracking only own child, only while running (R-20..R-22).
4. [ ] `end_trip` blocked with child on board (R-32).
5. [ ] Medical notes encrypted, refused to non-crew, every view logged (R-40..R-43).
6. [ ] Payment status writable only by service_role; amount server-side; Tap re-fetch verification (R-70..R-74).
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

---

## 7. Findings

Review of `supabase/migrations/20261229000100..001000`, `supabase/local/00_supabase_stub.sql`, `scripts/db-reset.sh`, `scripts/seed-demo.sql`, `web/index.html`, `web/sw.js`, `web/config.example.js` (stage 1, 2026-12-29).
Test run: `cd tests/security && npm test` → **104 tests, 104 pass, 0 fail** on `busna_schools` (seeded) and on a fresh `db-reset.sh --seed` build.

### 7.1 Fixed during stage 1 (found by these tests, fixed by the Code team, now regression-tested)

| Sev | Finding | Where (at the time) | Test |
|---|---|---|---|
| High | Per-schema `alter default privileges ... revoke execute from public` does not remove Postgres' **global** PUBLIC EXECUTE default, so every function added later (e.g. stage-3 payment RPCs) would be callable by `anon`. Fixed with a global `alter default privileges revoke execute on functions from public`. | `20261229000100_foundation.sql:21` | 03 "a NEW function created later…" |
| High | Handover on the way home accepted any free-text receiver name (only audit-logged). Now only a listed receiver or linked guardian; otherwise `report_handover_problem` keeps the child on board and alerts the company. | `20261229000800_fn_crew.sql:152-176, 215-236` | 05 R-31 tests |
| High | Anyone knowing a company's 6-char join code could create a guardian row (`add_child`) and read company announcements/schools. Replaced by one-time 8-digit invites bound to the guardian's phone, hashed, 7-day expiry, rate-limited, no oracle. | `20261229000300_students.sql:85-110`, `…0700_fn_parent.sql:206-305` | 02 invite tests |
| Medium | Staff role could read medical notes (brief rule 5: crew + owner only). Now owner + crew of today's trip only. | `…0800_fn_crew.sql:581` | 06 "staff role…" |
| Medium | `track_child` ignored the guardian's `location_sharing` consent. Now required per guardian. | `…0700_fn_parent.sql:518-524` | 04 R-21 consent |
| Medium | A captured payment could be recorded for any amount. Trigger `app.check_payment` now enforces invoice amount/currency/guardian. | `…0500_comms_payments_logs.sql:114-133` | 07 R-70 |

### 7.2 Open findings (ranked)

| # | Sev | Finding | File:line | Concrete fix |
|---|---|---|---|---|
| F-1 | **High** (open until built) | Payments flow does not exist yet: no `create_payment`, no Tap edge functions, no webhook `hashstring` check, no `GET /v2/charges/{id}` re-fetch. The DB invariants are in place (status not client-writable, unique `tap_charge_id`, one captured per invoice, amount trigger). | `…0900_fn_company.sql:7-8` (TODO) | Build exactly per R-70..R-77; `create_payment(invoice_id)` must refuse `paid`/`void` invoices (the trigger allows a new *initiated* payment on a paid invoice); edge function sets status with service_role only after re-fetch. Add tests to `tests/security/07`. |
| F-2 | **Medium** | Medical notes are planned to arrive "by message" (parent → company chat), so the plaintext would sit unencrypted in `public.messages`, readable by every owner/staff, kept with the chat, outside the medical access log. | `…0900_fn_company.sql:167` | Give parents a write-only RPC `submit_medical_note(student, text)` that encrypts straight into `students.medical_notes_enc` (or a pending encrypted column the owner approves). Never route medical text through `messages`; copy.js should tell parents not to send health data in chat. |
| F-3 | **Medium** | A trip blocked by `child_onboard` / `no_receiver` has no audited way out: only crew `drop` with a listed receiver ends it. In real life the child is returned to the school/office, which today forces off-system workarounds (or adding a fake "receiver"). | `…0800_fn_crew.sql:215-275` | Owner-only `resolve_handover(trip, student, outcome in ('returned_to_school','returned_to_office','guardian_collected_at_office'), receiver_name)` that requires owner role, records name + server time, writes audit + resolves the alert, and notifies guardians. |
| F-4 | **Medium** | `start` uses the client timestamp (up to 24 h old) as `trips.started_at`; since board/drop windows are measured from `started_at`, a backdated start widens what offline events can claim. | `…0800_fn_crew.sql:97, 110` | For `start`, store `server_ts` as `started_at` and keep `client_ts` only in `trip_events`; or require `client_ts >= now() - interval '2 hours'` for `start`. |
| F-5 | Low | CSP `connect-src https://*.supabase.co wss://*.supabase.co` allows exfiltration to any Supabase project if an injection ever happens. | `web/index.html:8` | Pin the exact project host (`https://<ref>.supabase.co wss://<ref>.supabase.co`) at deploy; send CSP + `frame-ancestors 'none'` + `Referrer-Policy: no-referrer` as HTTP headers when hosted. |
| F-6 | Low | `trips.driver_user_id` / `attendant_user_id` and `routes.default_*_id` reference `auth.users`, not the company's memberships. Runtime checks (`has_company_role`) make this safe today, but a stage-3 "assign crew" RPC could assign a user of another company. | `…0400_transport.sql` (trips, routes) | In the assign RPC, require `app.has_company_role(company, array['driver'/'attendant'])` for the target user; optionally a composite FK to `memberships(company_id, user_id, role)`. |
| F-7 | Low | Invite code hash is `sha256('busna-invite:'||code)` with a constant salt; 10^8 codes are brute-forceable offline by anyone with DB read (insider/backup). Online brute force is well limited. | `…0300_students.sql:106-110` | Use HMAC with a Vault secret (`extensions.hmac(code, vault 'invite_key', 'sha256')`) or per-row salt. |
| F-8 | Low | Every guardian of a company reads all announcements (including other routes) and all schools of that company. | `…0600_rls.sql:123-124, 188-189` | Policy: route-specific announcements only for guardians of children on that route (`route_students` join). |
| F-9 | Low | `raise_emergency` / `report_handover_problem` online calls have no rate limit (sync has one) → alert flooding by a malicious/compromised crew account. | `…0800_fn_crew.sql:301-350` | `app.rate_limit('alert:'||uid, 20, '10 minutes')` in `apply_trip_event` for alert-creating kinds. |
| F-10 | Low | Attempts rejected by `rate_limit` in `student_medical` are not logged (the exception rolls back the log insert). | `…0800_fn_crew.sql:575` | Return `{allowed:false, error:'rate_limited'}` after logging instead of raising (same pattern as invites). |
| F-11 | Low | `app.rate_limits` and `trip_events`/`messages`/`notifications` have no retention job yet (P-04); `purge_positions` exists but must be scheduled. | `…0100_foundation.sql` (rate_limits), `…0900_fn_company.sql:234` | One `app.retention()` job (pg_cron) that calls `purge_positions()`, deletes expired `rate_limits`, and applies P-04 periods; owner schedules it (§4). |
| F-12 | Info | `push_position` accepts the attendant as well as the driver. Acceptable as fallback when the driver's phone is down; keep it audited. | `…0800_fn_crew.sql:372` | None required. |
| F-13 | Info (not built yet) | Messages (R-57), staff invitations (R-53), guardian phone change (R-54), data export/deletion requests (P-05), platform-owner RPCs, push delivery. | `…0900_fn_company.sql:3-11` | Build against the requirements above; each new RPC needs an explicit grant in a new lockdown migration and a test in `tests/security`. |

### 7.3 What the tests prove today (stage 1)
- RLS on all 35 tables (public + app); no INSERT/UPDATE/DELETE privilege or policy for `anon`/`authenticated`; no `using(true)`; new tables/functions are not auto-granted.
- Every SECURITY DEFINER function has `search_path=''`; `anon` executes nothing; medical key/decrypt helpers and `vault` are unreachable by API roles.
- Every tenant table carries `company_id NOT NULL`; every FK between tenant tables is composite with `company_id` (or transitively pinned).
- Owner/driver/attendant/parent of company A see zero rows of company B in every table (with a positive control), on fixtures and on the demo seed; every probe of a uuid-taking RPC with B's ids leaks nothing.
- Parent sees only own child; `track_child` only for own child, only on a running trip today, only while expected/on board, only with location consent, latest point only, no trail; parents never read `bus_positions`/`trips`.
- `end_trip` refuses (online and offline) with a child on board, blocks the trip and alerts owner + crew; handover only to listed receiver/guardian of that child.
- Medical notes encrypted, readable only by owner + today's crew, every allowed/refused view logged, never in rosters/my_children/audit.
- Offline sync: replay idempotent (one event, one notification), id reuse for another trip/kind refused, other company's trip refused with no trace, future/old/pre-start timestamps refused, batch ≤ 200, no raw error text leaked.
- Frontend: no secrets in `web/`, `config.js` git-ignored, no `innerHTML` with data, no inline scripts/handlers, strict CSP meta, SW caches same-origin static only.

---

## 8. Requests to other teams

- **Code**: F-1..F-4 before stage 4 (child safety fully working); F-5..F-11 before pilot. When adding RPCs, add the grant in a new lockdown migration and ping Security to extend `tests/security`.
- **UX** (`web/js/copy.js`, `docs/ux.md`): (a) chat screen: one line telling parents not to send health information in chat (see F-2); (b) a crew screen for "returned to school/office" once F-3 exists; (c) the location-sharing consent text must say the bus location is shown only while the trip runs and the trail is deleted after 24 hours.
- **Owner** (not a team): complete the Supabase checklist in §4, and schedule the retention job (F-11) with pg_cron.
