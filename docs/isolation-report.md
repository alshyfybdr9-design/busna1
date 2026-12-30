# تقرير عزل البيانات: كل شركة وكل عائلة لا ترى إلا بياناتها

**النتيجة باختصار:** فحصنا آليًا كل جدول وكل دالة في قاعدة البيانات، بعشرة أدوار مختلفة. لم يقرأ أي دور بيانات شركة أخرى، ولا بيانات عائلة أخرى في نفس الشركة، ولم يستطع تعديلها. وبقيت ثلاث نقاط تخص صلاحيات مدير المنصة ودعوات المالك، وهي مذكورة في آخر التقرير.

*In short: every table and every function was checked automatically, for ten different roles. No role could read or change another company's data, or another family's data inside the same company. Three open points remain, all about the platform admin and owner invites (end of this report).*

Date: 2026-12-30, updated for migrations up to `20261231000800_stage7_ux.sql`. The tests ran on a fresh local database (`npm run db:reset`, all migrations, plus the demo seed). Nothing ran against a real Supabase project.

---

## 1. What was tested

The test file is `tests/security/17-isolation-matrix.test.mjs`. It builds its own list of what to test from the database catalog. A table or function added later is covered without anyone editing the test.

**Test data.** The test creates two companies, A and B. Each has an owner, staff, a driver, an attendant, two families (one child each), trips, live positions, invoices, payments, messages, medical notes, invites, alerts, push devices and platform invoices. It writes a unique marker into every row: names, phones, coordinates, message text and medical text. A leak is then easy to recognise.

**The 10 roles:**
1. Parent in A.
2. Parent in A with no children.
3. The other parent in A.
4. Driver in A.
5. Attendant in A.
6. Staff in A.
7. Owner of A.
8. Owner of B.
9. Driver of B.
10. Platform admin.

An anonymous (not signed-in) visitor is tested separately.

**Tables.** All 42 tables in the database. Every role reads every table, using only the columns it is allowed to read. Each row returned must:
- belong to the role's own company;
- for parents, belong to their own children and their own account;
- for the platform admin, contain no personal data at all.

**Functions.** All 128 functions a signed-in user can call. Every role calls every function with the IDs of the "victim" (the other company, or the other family). The test builds the arguments automatically from each function's argument types. For each call it checks:
- **No leak:** the reply contains none of the victim's markers.
- **No change:** a checksum of all the victim's rows is the same after the call.
- **No guessing:** the reply for a real foreign ID is the same as for a random ID. An attacker cannot even learn that a child or an invoice exists.

**Self-updating.** A new function that nobody has classified yet (as parent, crew, manager, owner, platform or "self") fails the test. So does an argument the test does not know how to fill. A positive control proves the detector does see the markers when the data is really returned.

Other test files cover the same ground with hand-written cases:
- `02-isolation` and `11-stage3`: who may call each company function;
- `18-platform`: platform admin versus companies;
- `07-payments`: who can change money.

## 2. Roles × data: what each role can read directly

Rows each role reads per table, in the test data. "–" means the role has no read permission on the table at all. Every row a role sees is its own; the test fails otherwise.

| Table | Parent A | Parent, no children | Other parent A | Driver A | Attendant A | Staff A | Owner A | Owner B | Driver B | Platform |
|---|---|---|---|---|---|---|---|---|---|---|
| students (children) | own 1 | 0 | own 1 | 0 | 0 | 2 | 2 | B's 2 | 0 | 0 |
| guardians (parents) | self | self | self | 0 | 0 | 3 | 3 | B's 2 | 0 | 0 |
| medical text | never readable as a table (encrypted); only through the audited crew function, today's trip only | | | | | | | | | |
| authorized_receivers | own child | 0 | own child | 0 | 0 | 2 | 2 | B's | 0 | 0 |
| trips / trip_students | own child's | 0 | 0 | today's trip | today's trip | all A | all A | all B | today's B | 0 |
| bus_positions (live location) | 0 (only via the tracking function, while the trip runs) | 0 | 0 | own trip | own trip | A | A | B | own B | 0 |
| messages / conversations | own | 0 | own | 0 | 0 | A | A | B | 0 | 0 |
| fee_invoices / payments | own | 0 | own | 0 | 0 | A | A | B | 0 | 0 |
| notifications / profiles | own | own | own | own | own | own | own | own | own | 0 |
| audit_log | 0 | 0 | 0 | 0 | 0 | 0 | A only | B only | 0 | platform log only |
| staff_invites, medical_access_log, platform_payments | 0 | 0 | 0 | 0 | 0 | 0 | A only | B only | 0 | 0 |
| companies | own company | own | own | own | own | own | own | own | own | all (names, status, counts) |
| company_subscriptions, platform_invoices | 0 | 0 | 0 | 0 | 0 | 0 | A only | B only | 0 | all |
| push_subscriptions, app_settings | – | – | – | – | – | – | – | – | – | – |

Anonymous visitors cannot call any function and read 0 rows from every table.

## 3. Results

- **223 security tests: 219 pass, 4 fail.**
- The 12 isolation-matrix tests all pass. They now cover 128 functions and 42 tables, about 5,000 generated calls.
- The 4 failures are the open points P7-1 (2 tests), P7-2 and P7-3 below.

| Check | Result |
|---|---|
| Company A cannot see or change company B (and the reverse), for every role | ✅ pass |
| A parent cannot see or change another family's child, even in the same company | ✅ pass |
| A parent with no children sees nothing about any child | ✅ pass |
| Crew see only today's trip; no invoices, payments, messages or parents' table | ✅ pass |
| Staff cannot do owner-only things (money, staff, settings, platform billing) | ✅ pass |
| Platform admin sees companies, owners' business contact and counts; no child, parent, location, message or medical data | ✅ pass |
| Platform admin needs a second factor (MFA) for every platform function and platform table; an SMS-only sign-in is refused | ✅ pass |
| The platform admin cannot make themselves a company owner; owners see owner invites in their own log and cannot cancel them | ✅ pass (fixed) |
| No "this ID exists" hints (same answer for real and random foreign IDs) | ✅ pass |
| Only the payment server (service role) can mark anything paid, for companies and for the platform | ✅ pass |
| Someone who only *asked* a company to take a child cannot read its announcements to parents | ❌ P7-1 |
| After the company rejects a request, the person can no longer message the company | ❌ P7-1 |
| The company list (for parents asking to join) cannot be scraped without limit | ❌ P7-2 |
| One company cannot be flooded with child requests from many accounts | ❌ P7-3 |

## 4. Remaining risks (ranked)

1. **P7-1 Medium – a child request opens the company's parent channels to a stranger.**
   - Anyone with a phone can file a request for a made-up child. No approval happens first.
   - While the request is pending, that person reads the company's announcements to all parents, which can include pickup times and places, and can message the company.
   - After the company rejects the request, the person can still message the company indefinitely.
   - Fix:
     - announcements only for parents with an approved (active) child;
     - when a request is rejected or canceled, the link to the company is removed.
2. **P7-2 Low – the company list can be scraped.** Only names and cities, which are public, but there is no limit. Fix: a rate limit.
3. **P7-3 Low – no per-company cap on child requests.** Many accounts could flood one company's approval list. Fix: a per-company hourly limit.
4. **P7-4 Info – an account deletion keeps the people the parent added as receivers.** These are third parties' names and phones. Fix: remove them as well.
5. **P7-5 Info (bug) – clearing a field of the platform contact fails** with a database error.
6. **Earlier items still open** (details in docs/security.md §7):
   - F-5: the browser's content policy allows any Supabase project;
   - Info items: P5-6, P5-7, P5-8, P5-9, N-6, N-7.

The earlier platform risks P6-1, P6-2, P6-3 and P6-4 are fixed and covered by tests.

## 5. How to re-run

```bash
npm run db:reset                       # fresh local database (local Postgres only)
cd tests/security && npm test          # whole security suite
node --test 17-isolation-matrix.test.mjs          # the isolation matrix only (~10 s)
ISOLATION_TABLE=/tmp/vis.json node --test --test-name-pattern=tables 17-isolation-matrix.test.mjs   # dump the roles × tables counts
```

If other people use the same local database at the same time, run on a private copy:

```bash
BUSNA_DB=busna_security bash scripts/db-reset.sh --seed
PGDATABASE=busna_security npm test
```

When a new database function is added, the matrix fails with "unclassified functions". Add the function to `AUDIENCE` in `17-isolation-matrix.test.mjs` (guardian, crew, manager, owner, platform or self) after checking who should call it. If it takes a new kind of ID, add it to `UUID_ARG` too.
