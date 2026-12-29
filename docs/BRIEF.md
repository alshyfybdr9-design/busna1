# باصنا للمدارس — Busna for Schools: product brief

This is the single source of truth for the team. Read it fully before you start.

## What we are building

A school transport app, built from scratch. Arabic, right-to-left, mobile first, installable as a PWA.
Multi-tenant: many transport companies use it, and each company's data is fully isolated from every other company.

## Users

Students have no account.

| Role | What they do |
|---|---|
| Parent (ولي أمر) | Adds their children, follows the bus live, reports absence, sees boarding and drop-off history, pays transport fees, messages the company. |
| Driver (سائق) | Sees today's trips and the stop order, starts and ends a trip, shares location, emergency button, works offline and syncs later. |
| Bus attendant (مرافق/ة) | Records a child boarding and leaving, by code or by hand. Sees the medical notes of the children on their trip. |
| Company owner (صاحب الشركة) | Students, schools, routes, buses, staff, trips, payments, calendar, announcements, chats, reports. |
| Platform owner (مالك المنصة) | Companies, plans, subscriptions, invoices. |

## Child safety rules (top priority)

1. A trip cannot end while a child is still on board and not dropped off. The driver and the company owner get an alert.
2. Parents are notified when the bus is near, when their child boards, when the child gets off, and when the child did not board.
3. On the way home a child is handed only to an authorized person. Record the receiver's name and the time.
4. The bus location is visible only to parents of children on that trip, and only while the trip is running.
5. Medical notes are visible only to the crew of that child's trip and to the company owner. Every view is logged.
6. Never ask for a national ID. Collect as little data as possible, with the parent's consent.

## Technical rules

- Stack: plain JavaScript ES modules, no framework, no build step required to run, with Supabase (Postgres + Auth + Edge Functions).
- Every permission is enforced in the database: RLS and SECURITY DEFINER functions. Never only in the UI.
  - Tables: RLS on, no direct writes from clients. Reads through narrow SELECT policies or definer functions. Writes only through definer functions.
  - Every definer function: `set search_path = ''` (fully qualify names), checks the caller's role and company first, returns only what that caller may see.
- Prices are calculated on the server. A payment counts as successful only after the server confirms it with Tap (edge function, server-to-server verification). The client never decides an amount or a payment status.
- Riyadh time (Asia/Riyadh) for all "today", schedules and display.
- Saudi mobile numbers (05XXXXXXXX → +9665XXXXXXXX). Accept Arabic-Indic digits (٠-٩) and Persian digits in every input and normalize them.
- All app text is short, simple Saudi Arabic. Never describe a feature that does not exist.
- Secrets are never in the repo and never pasted in chat. The owner enters keys in Supabase himself. The repo only has placeholders (`config.example.js`).

## Visual identity (Apple style, blue and white, no gradients, no green)

| Token | Light | Dark |
|---|---|---|
| Background | #F2F2F7 | #000000 |
| Card | #FFFFFF | #1C1C1E |
| Text | #1D1D1F | #F5F5F7 |
| Secondary text | #66666B | (choose an accessible equivalent, e.g. #A1A1A6) |
| Primary | #0071E3 | #0A6FE0 |
| Soft blue | #E8F2FD | (dark equivalent, e.g. #0A2A4A) |
| Link | #0058B0 | #6CB4FF |
| Danger | #C4281C | #FF6961 |
| Border | #E5E5EA | (dark equivalent, e.g. #38383A) |

- Font: `-apple-system, "SF Arabic", "IBM Plex Sans Arabic", system-ui, sans-serif`.
- Radius: cards 20px, inputs 12px, buttons 14px. Buttons 50px high. Tap targets at least 44px.
- Very light shadows only. No gradients anywhere.
- Translucent top bar (blur).
- Map screens: map on top, bottom sheet with 28px top corners.
- Logo: the Arabic letter «ب» with a bus inside it, with the word «للمدارس» next to it. The official file `busna-logo.svg` has not been delivered yet: use a clean placeholder at `web/assets/logo.svg` that can be swapped 1:1 later.
- Company owner dashboard: tabs at the top, not a side menu.

## Project layout and ownership

Everyone works in `/home/user/busna1` (git branch `busna-schools`). Only touch the files you own. Do not run `git commit`, `git push` or change branches — the lead commits after each stage.

| Path | Owner |
|---|---|
| `docs/design.md`, `web/css/**`, `web/assets/**`, `web/design-gallery.html` | Design |
| `docs/ux.md`, `web/js/copy.js` (all Arabic UI text) | UX |
| `docs/security.md`, `tests/security/**` | Security |
| `supabase/**`, `web/*.html` (except gallery), `web/js/**` (except copy.js), `web/sw.js`, `web/manifest.webmanifest`, `tests/db/**`, `scripts/**`, `package.json`, `README.md` | Code |

If you need a change in a file you don't own, write it under "Requests to other teams" at the end of your own doc.

## Local environment

- Postgres 16 runs locally: `psql -h 127.0.0.1 -U postgres` (trust auth). There is no Supabase locally. The code team provides a small stub of Supabase's `auth` schema and roles (`anon`, `authenticated`, `service_role`, `auth.uid()` reading `request.jwt.claims`) so RLS and functions can be tested for real.
- Node 22, npm (registry.npmjs.org reachable). Chromium + Playwright are pre-installed (`require('playwright')`).
- External map tiles are blocked in this sandbox. That is fine.

## Hard limits

- Never connect to, query or change any real Supabase project. Do not use any Supabase MCP tools. Never deploy anywhere (Netlify or other).
- Never ask for or store real secrets.
- Do not touch anything outside `/home/user/busna1`, except the local Postgres and your own temp files.

## Stage plan

1. Foundation: design system, UX flows and copy, security model, database schema with RLS and functions, app shell.
2. Parent screen first, in light and dark, shown to the owner as mobile screenshots. Wait for approval.
3. After approval: the other screens, one at a time.
4. Child safety features fully working.
5. Test every role with made-up data. Prove company isolation and that a parent sees only their own children.
