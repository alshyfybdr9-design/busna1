// Parent A1 (أبو سارة: سارة + عمر) through the real UI on the real local stack.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openBrowser, newDevice, signIn, settle, shot, assertNoLeak, mainText, PHONES, IDS } from './helpers.mjs';

let stack, browser, parent, driver;
const go = async (dev, hash) => {
  if (await dev.page.evaluate(() => location.hash) === hash) await dev.page.reload();
  else await dev.page.evaluate((x) => { location.hash = x; }, hash);
  await dev.page.waitForTimeout(300);
  await settle(dev.page);
};
const dialog = (dev) => dev.page.locator('dialog[open]');

// company B, and parent A2's child: never anywhere on this parent's device
const FORBIDDEN = [IDS.companyB, IDS.lina, IDS.yousef, IDS.reem, IDS.guardianA2, IDS.invLinaJan, IDS.invYousef, IDS.routeA2,
  'لينا', 'أم لينا', 'يوسف', 'أم ريم', 'مسارات الشمال', 'مسار حي الياسمين'];

before(async () => {
  stack = await startStack();
  browser = await openBrowser();
  parent = await newDevice(browser, stack);
  await signIn(parent.page, stack, PHONES.parentA1);
});
after(async () => { await browser?.close(); await stack?.stop(); });

test('home lists exactly my two children', async () => {
  assert.match(parent.page.url(), /#\/parent$/);
  const text = await mainText(parent.page);
  assert.match(text, /سارة/);
  assert.match(text, /عمر/);
  await shot(parent.page, 'parent-a1-home');
});

test('tracking shows no bus before the driver starts', async () => {
  await go(parent, `#/parent/track/${IDS.sara}`);
  assert.match(await mainText(parent.page), /أول ما تبدأ الرحلة/);
  const r = await stack.rpc(await stack.tokenFor(PHONES.parentA1), 'track_child', { p_student: IDS.sara });
  assert.deepEqual(r.data, { active: false });
});

test('reports an absence for عمر (to school, today)', async () => {
  await go(parent, `#/parent/absence/${IDS.sara}`);
  await parent.page.getByText('عمر', { exact: true }).click();
  await parent.page.locator('input[name=abs-trip][value=to_school]').check({ force: true });
  await parent.page.getByRole('button', { name: 'تأكيد الغياب' }).click();
  await parent.page.getByText('تم تسجيل الغياب').waitFor();
  const rows = await stack.query(`select x.status from public.trip_students x join public.trips t on t.id = x.trip_id
     where x.student_id = $1 and t.direction = 'to_school' and t.service_date = app.today_riyadh()`, [IDS.omar]);
  assert.deepEqual(rows.map((r) => r.status), ['absent']);
});

test('after the driver starts and sends positions, the parent sees the bus', async () => {
  driver = await newDevice(browser, stack);
  await signIn(driver.page, stack, PHONES.driverA);
  await driver.page.getByText('ابدأ الرحلة', { exact: true }).first().click();
  await dialog(driver).getByRole('button', { name: 'ابدأ', exact: true }).click();
  await driver.page.waitForURL(/#\/crew\/trip\//);
  await driver.context.setGeolocation({ latitude: 24.7280, longitude: 46.6880, accuracy: 8 });
  await driver.page.waitForTimeout(5500);
  await driver.context.setGeolocation({ latitude: 24.7275, longitude: 46.6875, accuracy: 8 });
  await parent.page.waitForFunction(() => true);
  let pos = [];
  for (let i = 0; i < 20 && !pos.length; i++) {
    pos = await stack.query(`select 1 from public.bus_positions where company_id = $1`, [IDS.companyA]);
    if (!pos.length) await driver.page.waitForTimeout(500);
  }
  assert.ok(pos.length, 'push_position reached the database');

  await go(parent, `#/parent/track/${IDS.sara}`);
  await parent.page.getByText('آخر تحديث للموقع').waitFor({ timeout: 10000 });
  const text = await mainText(parent.page);
  assert.match(text, /رحلة الذهاب/);
  assert.match(text, /باص 1/);
  const r = await stack.rpc(await stack.tokenFor(PHONES.parentA1), 'track_child', { p_student: IDS.sara });
  assert.equal(r.data.active, true);
  await shot(parent.page, 'parent-a1-tracking');
});

test('adds an authorized receiver for سارة', async () => {
  await go(parent, `#/parent/receivers/${IDS.sara}`);
  await parent.page.getByRole('button', { name: 'إضافة مستلم' }).click();
  await dialog(parent).locator('#rcv-name').fill('فيصل (تجريبي)');
  await dialog(parent).getByRole('button', { name: 'الأخ', exact: true }).click();
  await dialog(parent).locator('#rcv-phone').fill('0500000777');
  await dialog(parent).locator('button[type=submit]').click();
  await parent.page.locator('dialog[open]').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
  await settle(parent.page);
  assert.match(await mainText(parent.page), /فيصل \(تجريبي\)/);
  const rows = await stack.query(`select relation, phone from public.authorized_receivers where student_id = $1 and full_name = 'فيصل (تجريبي)'`, [IDS.sara]);
  assert.equal(rows.length, 1);
});

test('sends a message to the company', async () => {
  await go(parent, '#/parent/messages');
  await parent.page.getByText('نقل الواحة (تجريبي)', { exact: true }).first().click();
  await settle(parent.page);
  const body = 'السلام عليكم، سارة بتتأخر بكرة (رسالة تجريبية)';
  await parent.page.locator('textarea.composer__input').fill(body);
  await parent.page.locator('button.composer__send').click();
  await parent.page.getByText(body).waitFor();
  const rows = await stack.query(`select sender_side from public.messages where body = $1 and company_id = $2`, [body, IDS.companyA]);
  assert.deepEqual(rows.map((r) => r.sender_side), ['parent']);
  await shot(parent.page, 'parent-a1-chat');
});

const PLAN_TERM = 'ac000000-0000-4000-8000-000000000003'; // «باقة الفصل الدراسي» 950 ر.س (seed-demo)
const paidUntil = async (id) => (await stack.query(`select paid_until::text d from public.students where id = $1`, [id]))[0].d;
const addMonths = async (from, m) => (await stack.query(`select (greatest(app.today_riyadh(), coalesce($1::date, app.today_riyadh())) + make_interval(months => $2))::date::text d`, [from, m]))[0].d;

/** Open the packages sheet from a red «تجديد الاشتراك», choose a package, pay; returns the mock Tap charge id. */
async function startRenewal(from, studentId, planName) {
  if (from === 'home') {
    await go(parent, '#/parent');
    await parent.page.locator(`button[data-renew="${studentId}"]`).click();
  } else {
    await go(parent, `#/parent/child/${studentId}`);
    await parent.page.locator(`[data-child-sub] button[data-renew="${studentId}"]`).click();
  }
  const sheet = dialog(parent);
  await sheet.getByText(planName).click();
  await sheet.getByRole('button', { name: /^ادفع / }).click();
  await parent.page.waitForURL(/^https:\/\/checkout\.tap\.company\/mock\//, { timeout: 15000 });
  return parent.page.url().split('/').pop();
}

test('no «الإشعارات» or «المدفوعات» tab; red «تجديد الاشتراك» only on the child without an active subscription', async () => {
  await go(parent, '#/parent');
  const tabs = await parent.page.locator('.tabbar__item').allInnerTexts();
  assert.ok(!tabs.some((x) => /الإشعارات|المدفوعات/.test(x)), tabs.join('|'));
  assert.equal(await parent.page.locator(`.btn--danger[data-renew="${IDS.omar}"]`).count(), 1);
  assert.equal(await parent.page.locator(`[data-renew="${IDS.sara}"]`).count(), 0);
  await shot(parent.page, 'parent-a1-home-renew');
  await go(parent, `#/parent/child/${IDS.sara}`);
  await parent.page.getByText(/الاشتراك ساري لين/).waitFor();
  await parent.page.getByText('الاشتراك والإيصالات').waitFor();
});

test('renewal: a declined charge never extends the subscription', async () => {
  const before = await paidUntil(IDS.omar);
  const charge = await startRenewal('home', IDS.omar, 'رسوم النقل الشهرية');
  const res = await stack.tap(`control/${charge}`, { status: 'DECLINED', webhook: true });
  await parent.page.goto(res.redirect);
  await parent.page.getByRole('heading', { name: 'ما تم الدفع' }).waitFor({ timeout: 15000 });
  assert.equal(await paidUntil(IDS.omar), before);
});

test('renewal for عمر: packages sheet → Tap → webhook → paid_until extended; the red button goes', async () => {
  const before = await paidUntil(IDS.omar);
  await go(parent, '#/parent');
  await parent.page.locator(`button[data-renew="${IDS.omar}"]`).click();
  const sheet = dialog(parent);
  await sheet.getByText('باقة الفصل الدراسي').waitFor();
  assert.doesNotMatch(await sheet.innerText(), /مسار حي الياسمين/); // a route-A2 package does not apply to عمر
  await shot(parent.page, 'parent-a1-packages');
  await sheet.getByRole('button', { name: /إغلاق|close/i }).first().click().catch(() => parent.page.keyboard.press('Escape'));
  const charge = await startRenewal('home', IDS.omar, 'باقة الفصل الدراسي');
  // not captured yet: coming back must not say paid
  const back = await stack.tap(`control/${charge}`, {});
  await parent.page.goto(back.redirect);
  await parent.page.getByRole('heading', { name: /الدفع قيد التأكيد|جاري تأكيد الدفع/ }).waitFor();
  assert.equal(await paidUntil(IDS.omar), before);
  const res = await stack.tap(`control/${charge}`, { status: 'CAPTURED', webhook: true });
  assert.equal(res.webhook.status, 200);
  const inv = await stack.query(`select amount_halalas, status from public.fee_invoices where student_id = $1 and sub_months = 3 and status = 'paid'`, [IDS.omar]);
  assert.deepEqual(inv.map((x) => x.amount_halalas), [95000]); // amount from the package, server-side
  assert.equal(await paidUntil(IDS.omar), await addMonths(before, 3));
  await parent.page.goto(back.redirect);
  await parent.page.getByRole('heading', { name: 'تم الدفع' }).waitFor({ timeout: 15000 });
  await go(parent, '#/parent');
  assert.equal(await parent.page.locator(`[data-renew="${IDS.omar}"]`).count(), 0);
  await go(parent, `#/parent/child/${IDS.omar}`);
  await parent.page.getByText(/الاشتراك ساري لين/).waitFor();
  await parent.page.getByText('باقة الفصل الدراسي').first().waitFor(); // the receipt
  await shot(parent.page, 'parent-a1-child-subscription');
});

test('early renewal for سارة from the child page: the return page confirms with Tap itself (no webhook); extends from her end date', async () => {
  const before = await paidUntil(IDS.sara);
  const charge = await startRenewal('child', IDS.sara, 'رسوم النقل الشهرية');
  const res = await stack.tap(`control/${charge}`, { status: 'CAPTURED' });
  await parent.page.goto(res.redirect);
  await parent.page.getByRole('heading', { name: 'تم الدفع' }).waitFor({ timeout: 15000 });
  assert.equal(await paidUntil(IDS.sara), await addMonths(before, 1));
});

test('P-05: asks for a copy of the data (status shown); deletion waits while an invoice is unpaid', async () => {
  await go(parent, '#/parent/settings');
  await parent.page.getByText('طلب نسخة من بياناتي').click();
  await parent.page.getByText('طلب النسخة قيد التجهيز').waitFor();
  const r = await stack.query(`select kind, status from public.data_requests where user_id = (select user_id from public.guardians where id = $1)`, [IDS.guardianA1]);
  assert.deepEqual([...new Set(r.map((x) => `${x.kind}:${x.status}`))], ['export:open']);
  await shot(parent.page, 'parent-a1-settings-privacy');
  await go(parent, '#/parent/delete-account');
  await parent.page.getByRole('button', { name: 'أرسل طلب الحذف' }).click();
  await parent.page.getByText('عليك فواتير مستحقة').waitFor();
  const d = await stack.query(`select count(*)::int n from public.data_requests where kind = 'delete'`);
  assert.equal(d[0].n, 0);
});

test("other families' and company B's pages are not reachable by URL", async () => {
  for (const hash of [`#/parent/track/${IDS.lina}`, `#/parent/child/${IDS.lina}`, `#/parent/absence/${IDS.lina}`, `#/parent/receivers/${IDS.lina}`,
    `#/parent/history/${IDS.lina}`, `#/parent/invoice/${IDS.invLinaJan}`, `#/parent/track/${IDS.yousef}`, `#/parent/invoice/${IDS.invYousef}`,
    `#/parent/messages/${IDS.companyB}`]) {
    await go(parent, hash);
    await parent.page.waitForTimeout(400);
  }
  for (const hash of ['#/parent', '#/parent/notifications', '#/parent/messages', '#/parent/settings', `#/parent/child/${IDS.sara}`,
    `#/parent/history/${IDS.omar}`]) {
    await go(parent, hash);
  }
});

test('never sees company B or parent A2 data: DOM and every API response', async () => {
  assert.ok(parent.bodies.length > 20, `captured ${parent.bodies.length} responses`);
  await assertNoLeak(assert, parent, FORBIDDEN, 'parent A1');
  assert.deepEqual(parent.errors, []);
  assert.deepEqual(driver.errors, []);
});
