// Platform admin through the real UI: SMS sign-in (aal1) → TOTP enrollment (aal2, security P6-1) →
// companies → suspend company B. Then B's owner cannot add a student, but B's running trip keeps working.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startStack, openBrowser, newDevice, signIn, settle, shot, mainText, PHONES, IDS } from './helpers.mjs';
import { totp } from '../../scripts/e2e/gateway.mjs';

let stack, browser, admin;
const ADMIN_ID = 'f0000000-0000-4000-8000-000000000001';
const go = async (dev, hash) => { await dev.page.evaluate((x) => { location.hash = x; }, hash); await dev.page.waitForTimeout(300); await settle(dev.page); };

before(async () => {
  stack = await startStack();
  browser = await openBrowser();
  admin = await newDevice(browser, stack);
  await signIn(admin.page, stack, PHONES.admin);
});
after(async () => { await browser?.close(); await stack?.stop(); });

test('without the second factor the platform functions refuse (aal1 → mfa_required; aal2 works)', async () => {
  const r1 = await stack.rpc(await stack.tokenFor(PHONES.admin), 'platform_companies');
  assert.equal(r1.data.message, 'mfa_required');
  const r2 = await stack.rpc(await stack.tokenFor(PHONES.admin, 'aal2'), 'platform_companies');
  assert.equal(r2.status, 200);
  // nobody else: not_found, whatever the assurance level
  const r3 = await stack.rpc(await stack.tokenFor(PHONES.ownerA, 'aal2'), 'platform_companies');
  assert.equal(r3.data.message, 'not_found');
});

test('first visit enrolls an authenticator app (QR) and a wrong code is refused', async () => {
  await admin.page.locator('[data-mfa=enroll]').waitFor();
  await admin.page.locator('.mfa-qr svg').waitFor();
  await shot(admin.page, 'platform-mfa-enroll');
  await admin.page.locator('#mfa-code').fill('000000');
  await admin.page.locator('[data-mfa] button[type=submit]').click();
  await admin.page.locator('#mfa-code-err').waitFor();
  assert.match(await admin.page.locator('#mfa-code-err').innerText(), /الرمز غير صحيح/);
  const secret = stack.totpSecret(ADMIN_ID);
  assert.ok(secret);
  await admin.page.locator('#mfa-code').fill(totp(secret));
  await admin.page.locator('[data-mfa] button[type=submit]').click();
  // lands on «نظرة عامة» (stage 9 charts)
  await admin.page.locator('[data-charts]').waitFor({ timeout: 15000 });
  await go(admin, '#/platform/companies');
  await admin.page.getByText('مسارات الشمال (تجريبي)').first().waitFor({ timeout: 15000 });
  await shot(admin.page, 'platform-companies');
});

test('«نظرة عامة»: platform revenue, companies (new per month + states) and trips per day; aggregates only', async () => {
  await stack.query(readFileSync(new URL('../../scripts/seed-history.sql', import.meta.url), 'utf8'));
  await go(admin, '#/platform');
  const charts = admin.page.locator('[data-charts]');
  await charts.locator('[data-chart="revenue"] svg rect').first().waitFor();
  assert.equal(await charts.locator('[data-chart="revenue"] .chart__axis').count(), 6);
  const comp = await charts.locator('[data-chart="companies"]').innerText();
  for (const re of [/فعّال\s*1/, /تجربة\s*1/, /متأخر السداد\s*1/, /منتهي\s*1/, /موقوف\s*1/]) assert.match(comp, re);
  assert.equal(await charts.locator('[data-chart="trips"] .chart__axis').count(), 14);
  const text = await charts.innerText();
  assert.doesNotMatch(text, /نقل الواحة|مسارات الشمال|شركة سجل/);
  const body = admin.bodies.filter((b) => b.url.includes('/platform_charts')).at(-1)?.body || '';
  assert.ok(body.includes('"states"'));
  assert.doesNotMatch(body, /نقل الواحة|مسارات الشمال|a0000000|b0000000|"name"/);
  await shot(admin.page, 'platform-overview-charts');
});

test('a new sign-in asks for the code again (challenge, not enrollment)', async () => {
  const dev = await newDevice(browser, stack);
  await signIn(dev.page, stack, PHONES.admin);
  await dev.page.locator('[data-mfa=challenge]').waitFor();
  await dev.page.locator('#mfa-code').fill(totp(stack.totpSecret(ADMIN_ID)));
  await dev.page.locator('[data-mfa] button[type=submit]').click();
  await dev.page.locator('[data-charts]').waitFor({ timeout: 15000 });   // lands on «نظرة عامة»
  await dev.context.close();
});

test('the panel shows companies and counts only, never children or parents', async () => {
  await go(admin, `#/platform/company/${IDS.companyB}`);
  const text = await mainText(admin.page);
  assert.match(text, /مسارات الشمال/);
  for (const n of ['يوسف', 'ريم', 'أبو يوسف', 'أم ريم', 'سارة', IDS.yousef, IDS.reem]) {
    assert.ok(!text.includes(n), `panel shows ${n}`);
    assert.ok(!admin.bodies.some((b) => b.body.includes(n)), `an API response has ${n}`);
  }
});

test('suspends company B: B owner cannot add a student, B\'s running trip still works', async () => {
  // B's driver started the morning trip before the suspension
  const driverB = await stack.tokenFor(PHONES.driverB);
  const trip = (await stack.query(`select id from public.trips where route_id = $1 and direction = 'to_school' and service_date = app.today_riyadh()`, [IDS.routeB1]))[0].id;
  assert.equal((await stack.rpc(driverB, 'start_trip', { p_trip: trip })).status, 200);

  await go(admin, `#/platform/company/${IDS.companyB}`);
  await admin.page.getByRole('button', { name: 'إيقاف', exact: true }).click();
  await admin.page.locator('dialog[open] textarea').fill('تأخر السداد (تجربة)');
  await admin.page.locator('dialog[open] button[type=submit]').click();
  await admin.page.getByText('تم إيقاف الشركة.').waitFor();
  assert.equal((await stack.query(`select status from public.companies where id = $1`, [IDS.companyB]))[0].status, 'suspended');
  await shot(admin.page, 'platform-company-b-suspended');

  // B owner through the UI: the banner says suspended, and adding a student is refused by the server
  const ownerB = await newDevice(browser, stack);
  await signIn(ownerB.page, stack, PHONES.ownerB);
  await ownerB.page.getByText(/أوقفت حساب الشركة/).first().waitFor({ timeout: 10000 });
  await shot(ownerB.page, 'owner-b-suspended');
  const add = await stack.rpc(await stack.tokenFor(PHONES.ownerB), 'save_student', {
    p_company: IDS.companyB, p_student: null, p_full_name: 'طالب جديد', p_grade: null, p_school: IDS.schoolB, p_home_stop_label: null });
  assert.equal(add.data.message, 'subscription_inactive');

  // safety keeps working: positions, boarding by code, alert flow
  assert.equal((await stack.rpc(driverB, 'push_position', { p_trip: trip, p_lat: 24.83, p_lng: 46.64, p_speed_kmh: 0, p_heading: null,
    p_accuracy_m: 8, p_recorded_at: new Date().toISOString() })).status, 200);
  const att = await stack.tokenFor(PHONES.attendantB);
  const ev = await stack.rpc(att, 'sync_trip_events', { p_events: [{ client_event_id: crypto.randomUUID(), trip_id: trip, kind: 'board',
    client_ts: new Date().toISOString(), payload: { student_id: IDS.yousef, method: 'code' } }] });
  assert.equal(ev.status, 200, JSON.stringify(ev.data));
  const st = await stack.query(`select status from public.trip_students where trip_id = $1 and student_id = $2`, [trip, IDS.yousef]);
  assert.equal(st[0].status, 'boarded');
  // B's parent still tracks the bus
  const tr = await stack.rpc(await stack.tokenFor(PHONES.parentB1), 'track_child', { p_student: IDS.yousef });
  assert.equal(tr.data.active, true);
  await ownerB.context.close();
});

test('no page errors', () => {
  assert.deepEqual(admin.errors, []);
});
