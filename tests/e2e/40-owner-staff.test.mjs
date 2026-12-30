// Owner A and staff A through the real UI: students and cards, invite → a new parent links, chats, invoices,
// the parent «طلب إضافة طالب» → owner approves, and what staff may not do.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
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

test('owner replies in a parent chat; invoices show amounts as «350 ر.س»', async () => {
  await go(owner, '#/company/chats');
  await owner.page.getByText('أبو سارة').first().click();
  await owner.page.locator('textarea.composer__input').fill('تمام، وصلت رسالتك.');
  await owner.page.locator('button.composer__send').click();
  await sleep(1200);
  const m = await stack.query(`select sender_side from public.messages where body = 'تمام، وصلت رسالتك.'`);
  assert.deepEqual(m.map((x) => x.sender_side), ['company']);
  await shot(owner.page, 'owner-a-chat');
  await go(owner, '#/company/payments');
  const text = await mainText(owner.page);
  assert.match(text, /350 ر\.س/);
  assert.doesNotMatch(text, /\dر\.س/);   // always a space before the currency (ux.md §16 #14)
  await shot(owner.page, 'owner-a-payments');
});

test('§4.6: a parent asks for a new child; nothing is linked until the owner approves', async () => {
  const parent = await newDevice(browser, stack);
  await signIn(parent.page, stack, PHONES.parentA1);
  await go(parent, '#/parent/link');
  await parent.page.getByRole('link', { name: 'طلب إضافة طالب' }).click();
  await parent.page.locator('#req-company').fill('الواحة');
  await parent.page.getByText('نقل الواحة (تجريبي)').first().click();
  await parent.page.locator('#req-name').fill('فيصل التجريبي');
  await parent.page.locator('#req-school').fill('مدرسة الربيع (تجريبية)');
  await parent.page.locator('#req-district').fill('الورود');
  await parent.page.getByRole('button', { name: 'الأب', exact: true }).click();
  await shot(parent.page, 'parent-a1-request');
  await parent.page.getByRole('button', { name: 'إرسال الطلب' }).click();
  await parent.page.waitForURL(/#\/parent$/);
  await parent.page.locator('[data-pending-request]').first().waitFor();
  assert.match(await mainText(parent.page), /طلب إضافة فيصل/);
  const pending = (await stack.rpc(await stack.tokenFor(PHONES.parentA1), 'my_children')).data;
  assert.ok(!pending.some((k) => k.full_name === 'فيصل التجريبي'));

  await go(owner, '#/company/students');
  const req = owner.page.locator('[data-request]').first();
  await req.waitFor();
  assert.match(await req.innerText(), /أبو سارة/);
  await shot(owner.page, 'owner-a-requests');
  await req.getByRole('button', { name: 'قبول' }).click();
  await sleep(1200);
  const kids = (await stack.rpc(await stack.tokenFor(PHONES.parentA1), 'my_children')).data;
  assert.ok(kids.some((k) => k.full_name === 'فيصل التجريبي' && k.status === 'active'));
  const n = await stack.query(`select count(*)::int n from public.notifications where kind = 'child_added' and user_id = (select user_id from public.guardians where id = $1)`, [IDS.guardianA1]);
  assert.equal(n[0].n, 1);
  await parent.context.close();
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
