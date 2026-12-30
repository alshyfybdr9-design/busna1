// Owner A and staff A through the real UI: students and cards, invite → a new parent links, chats, revenue in
// «نظرة عامة», packages + the student cap in «الإعدادات», routes as boxes with a map, and what staff may not do.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startStack, openBrowser, newDevice, signIn, settle, shot, assertNoLeak, mainText, sleep, PHONES, IDS } from './helpers.mjs';

let stack, browser, owner, staff;
const dialog = (dev) => dev.page.locator('dialog[open]');
const go = async (dev, hash) => {
  if (await dev.page.evaluate(() => location.hash) === hash) await dev.page.reload();
  else await dev.page.evaluate((x) => { location.hash = x; }, hash);
  await dev.page.waitForTimeout(300);
  await settle(dev.page);
};
const FORBIDDEN = [IDS.companyB, IDS.yousef, IDS.reem, IDS.guardianB1, IDS.invYousef, 'يوسف', 'ريم', 'أم ريم', 'مسارات الشمال'];

before(async () => {
  stack = await startStack();
  browser = await openBrowser();
  owner = await newDevice(browser, stack);
  await signIn(owner.page, stack, PHONES.ownerA);
});
after(async () => { await browser?.close(); await stack?.stop(); });

test('owner: students are this company\'s only; the student card carries the board code', async () => {
  await go(owner, '#/company/students');
  const text = await mainText(owner.page);
  for (const n of ['سارة', 'عمر', 'لينا']) assert.match(text, new RegExp(n));
  await go(owner, `#/company/students/${IDS.lina}`);
  const card = owner.page.locator('.student-card').first();
  await card.waitFor();
  assert.match(await card.innerText(), /100003/);
  assert.equal(await card.locator('svg').count() > 0, true);
  await shot(owner.page, 'owner-a-student-card');
});

test('owner invites a new parent for لينا; that parent signs up and links with the code', async () => {
  await owner.page.getByRole('button', { name: 'إنشاء رمز ربط' }).first().click();
  await dialog(owner).locator('input').first().fill('0500000107');
  await dialog(owner).getByRole('button', { name: 'إنشاء رمز ربط' }).click();
  await owner.page.waitForFunction(() => /\d{4} \d{4}/.test(document.querySelector('dialog[open]')?.innerText || ''));
  const code = (await dialog(owner).innerText()).match(/(\d{4}) (\d{4})/).slice(1).join('');
  await shot(owner.page, 'owner-a-invite-code');
  await dialog(owner).getByRole('button', { name: 'تم' }).click();

  // (the medical-note consent is asked only while no guardian of the child has given it)
  await stack.query(`update public.consents set withdrawn_at = now() where student_id = $1 and purpose = 'medical_note'`, [IDS.lina]);
  const parent = await newDevice(browser, stack);
  await signIn(parent.page, stack, PHONES.newParentA);
  await parent.page.locator('#my-name').fill('أم لينا الثانية');
  await parent.page.getByRole('button', { name: 'التالي' }).click();
  await parent.page.getByText('قرأت وأوافق').click();
  await parent.page.getByRole('button', { name: 'موافق، كمّل' }).click();
  await parent.page.waitForURL(/#\/parent$/);
  await go(parent, '#/parent/link');
  await parent.page.locator('#link-code').fill(code);
  await parent.page.getByRole('button', { name: 'التالي' }).click();
  await parent.page.getByText('نعم، كمّل الإضافة').waitFor();
  assert.match(await mainText(parent.page), /لينا/);
  await parent.page.getByRole('button', { name: 'الأم', exact: true }).click();
  await parent.page.getByRole('button', { name: 'نعم، كمّل الإضافة' }).click();
  await parent.page.waitForURL(/#\/parent$/);
  // first child: success sheet, then the medical-note consent (ux.md §16 #18)
  await dialog(parent).getByRole('button', { name: 'بعدين' }).click();
  await dialog(parent).getByText('ملاحظة صحية عن لينا').waitFor();
  await shot(parent.page, 'new-parent-medical-consent');
  await dialog(parent).getByRole('button', { name: 'ما يحتاج' }).click();
  const kids = await stack.rpc(await stack.tokenFor(PHONES.newParentA), 'my_children');
  assert.deepEqual(kids.data.map((k) => k.full_name), ['لينا']);
  await assertNoLeak(assert, parent, [...FORBIDDEN, IDS.sara, IDS.omar, 'سارة', 'عمر'], 'new parent');
  await parent.context.close();
});

test('owner replies in a parent chat', async () => {
  await go(owner, '#/company/chats');
  await owner.page.getByText('أبو سارة').first().click();
  await owner.page.locator('textarea.composer__input').fill('تمام، وصلت رسالتك.');
  await owner.page.locator('button.composer__send').click();
  await sleep(1200);
  const m = await stack.query(`select sender_side from public.messages where body = 'تمام، وصلت رسالتك.'`);
  assert.deepEqual(m.map((x) => x.sender_side), ['company']);
  await shot(owner.page, 'owner-a-chat');
});

test('no «المدفوعات», «التقويم», «التقارير» tabs; «نظرة عامة» shows revenue (amounts as «350 ر.س») and links to expired subscriptions', async () => {
  await go(owner, '#/company');
  const tabs = await owner.page.locator('.toptabs a, nav a').allInnerTexts();
  assert.ok(!tabs.some((x) => /المدفوعات|التقويم|التقارير/.test(x)), tabs.join('|'));
  const rev = owner.page.locator('[data-revenue]');
  await rev.waitFor();
  const text = await rev.innerText();
  assert.match(text, /الإيرادات/);
  assert.match(text, /350 ر\.س/);
  assert.doesNotMatch(text, /\dر\.س/);   // always a space before the currency (ux.md §16 #14)
  assert.match(text, /اشتراكات منتهية\s*1/);
  await shot(owner.page, 'owner-a-overview-revenue');
  await rev.locator('[data-expired-link]').click();
  await owner.page.waitForURL(/#\/company\/students$/);
  assert.equal(await owner.page.locator('select[data-filter="sub"]').inputValue(), 'expired');
  await owner.page.locator(`a[href="#/company/students/${IDS.omar}"]`).first().waitFor();
  const names = await owner.page.locator('a[href^="#/company/students/"]').allInnerTexts();
  assert.ok(!names.some((x) => /سارة|لينا/.test(x)), names.join('|'));
  for (const hash of ['#/company/payments', '#/company/calendar', '#/company/reports']) {
    await go(owner, hash);
    assert.match(owner.page.url(), /#\/company$/);
  }
});

test('settings: packages (fee plans) and the company student cap «3 من 3»; adding past the cap is refused with a clear message', async () => {
  await go(owner, '#/company/settings');
  await owner.page.locator('[data-packages]').getByText('باقة الفصل الدراسي').waitFor();
  const used = (await stack.query(`select count(*)::int n from public.students where company_id = $1 and status = 'active'`, [IDS.companyA]))[0].n;
  const capBox = owner.page.locator('[data-student-cap]');
  assert.match(await capBox.innerText(), new RegExp(`${used} من 50`));
  await shot(owner.page, 'owner-a-settings-packages-cap');
  await capBox.locator('input').fill(String(used - 1));
  await capBox.getByRole('button', { name: 'حفظ' }).click();
  await owner.page.getByText('الحد أقل من عدد الطلاب الحاليين.').waitFor();
  await capBox.locator('input').fill(String(used));
  await capBox.getByRole('button', { name: 'حفظ' }).click();
  await owner.page.locator('[data-student-cap]', { hasText: `${used} من ${used}` }).waitFor();
  await go(owner, '#/company/students/new');
  await owner.page.locator('main input').first().fill('طالب فوق الحد');
  await owner.page.locator('main select').first().selectOption({ index: 1 });
  await owner.page.getByRole('button', { name: 'حفظ' }).click();
  await owner.page.getByText(/وصلتوا للحد الأعلى للطلاب/).waitFor();
  const n = await stack.query(`select count(*)::int n from public.students where full_name = 'طالب فوق الحد'`);
  assert.equal(n[0].n, 0);
  await stack.query(`update public.companies set student_cap = 50 where id = $1`, [IDS.companyA]);
});

test('routes: a closed box per route; ^ opens it with a map (numbered stops, school); a tap on the map sets a stop location', async () => {
  await go(owner, '#/company/routes');
  const box = owner.page.locator(`[data-route="${IDS.routeA1}"]`);
  await box.waitFor();
  const toggle = box.locator(`[data-route-toggle="${IDS.routeA1}"]`);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await owner.page.locator('[data-route-map]').count(), 0);
  await shot(owner.page, 'owner-a-routes-closed');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const map = box.locator('[data-route-map]');
  await map.locator('.leaflet-marker-icon').first().waitFor({ timeout: 10000 });
  assert.ok(await map.locator('.map-marker--num').count() >= 1);
  assert.equal(await map.locator('.map-marker--school').count(), 1);
  // set the first stop's location from the map, then save
  await box.locator('[data-locate="0"]').click();
  assert.equal(await map.getAttribute('data-picking'), 'true');
  await map.click({ position: { x: 120, y: 120 } });
  await owner.page.getByText('تم تحديد الموقع').waitFor();
  const before = (await stack.query(`select lat::text, lng::text from public.route_stops where route_id = $1 order by seq limit 1`, [IDS.routeA1]))[0];
  await box.getByRole('button', { name: 'حفظ المحطات' }).click();
  await sleep(1500);
  const after_ = (await stack.query(`select lat, lng from public.route_stops where route_id = $1 order by seq limit 1`, [IDS.routeA1]))[0];
  assert.notDeepEqual([String(after_.lat), String(after_.lng)], [before.lat, before.lng]);
  assert.ok(after_.lat > 16 && after_.lat < 32.5 && after_.lng > 34.4 && after_.lng < 55.7);
  // still open after the save (the open boxes are remembered); closing removes the map
  const toggle2 = owner.page.locator(`[data-route-toggle="${IDS.routeA1}"]`);
  await owner.page.locator(`[data-route="${IDS.routeA1}"] [data-route-map] .leaflet-marker-icon`).first().waitFor();
  await shot(owner.page, 'owner-a-routes-open');
  await toggle2.click();
  assert.equal(await owner.page.locator('[data-route-map]').count(), 0);
});

test('«نظرة عامة» charts: revenue 6 months, boarding 14 days, subscriptions; numbers in hidden tables; counts only', async () => {
  await stack.query(readFileSync(new URL('../../scripts/seed-history.sql', import.meta.url), 'utf8'));
  await go(owner, '#/company');
  const charts = owner.page.locator('[data-charts]');
  await charts.locator('[data-chart="revenue"] svg rect').first().waitFor();
  assert.equal(await charts.locator('[data-chart="revenue"] .chart__axis').count(), 6);
  assert.equal(await charts.locator('[data-chart="revenue"] .chart__bar--current').count(), 1);
  assert.match(await charts.locator('[data-chart="revenue"] [role=img]').getAttribute('aria-label'), /الإيرادات آخر 6 شهور/);
  const table = await charts.locator('[data-chart="revenue"] table').innerText();
  assert.match(table, /1,050 ر\.س|1050 ر\.س/);
  assert.equal(await charts.locator('[data-chart="boarding"] .chart__axis').count(), 14);
  assert.match(await charts.locator('[data-chart="boarding"] .chart__legend').innerText(), /ركب[\s\S]*غائب/);
  const subs = await charts.locator('[data-chart="subscriptions"]').innerText();
  assert.match(subs, /ساري\s*2/);
  assert.match(subs, /ما اشترك\s*1/);
  await shot(owner.page, 'owner-a-overview-charts');
  const body = owner.bodies.filter((b) => b.url.includes('/owner_charts')).at(-1)?.body || '';
  assert.ok(body.includes('"revenue"'));
  assert.doesNotMatch(body, /سارة|عمر|لينا|full_name|a5000000/);
});

test('staff: dashboard without owner-only actions, and the server refuses them', async () => {
  staff = await newDevice(browser, stack);
  await signIn(staff.page, stack, PHONES.staffA);
  await go(staff, '#/company/staff');
  const text = await mainText(staff.page);
  assert.match(text, /إضافة الطاقم وإيقافهم من صاحب الشركة/);
  assert.equal(await staff.page.getByRole('button', { name: 'إضافة سائق أو مرافق' }).count(), 0);
  assert.equal(await staff.page.locator('a[href="#/company/settings"]').count(), 0);
  await shot(staff.page, 'staff-a-staff');
  const tok = await stack.tokenFor(PHONES.staffA);
  const inv = await stack.rpc(tok, 'invite_staff', { p_company: IDS.companyA, p_phone: '+966500000188', p_role: 'driver', p_full_name: 'سائق' });
  assert.notEqual(inv.status, 200);
  const med = await stack.rpc(tok, 'student_medical', { p_student: IDS.sara });
  assert.equal(med.data?.allowed ?? false, false);
  const st = await stack.rpc(tok, 'owner_students', { p_company: IDS.companyA });
  assert.equal(st.status, 200);
  await assertNoLeak(assert, staff, FORBIDDEN, 'staff');
  await assertNoLeak(assert, owner, FORBIDDEN, 'owner');
});
