// Driver A + attendant A (and owner A for the stuck-trip alert) through the real UI on the real local stack.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openBrowser, newDevice, signIn, settle, shot, assertNoLeak, mainText, sleep, PHONES, IDS } from './helpers.mjs';

let stack, browser, driver, attendant, owner;
let amTrip, pmTrip;
const dialog = (dev) => dev.page.locator('dialog[open]');
const go = async (dev, hash) => {
  if (await dev.page.evaluate(() => location.hash) === hash) await dev.page.reload();
  else await dev.page.evaluate((x) => { location.hash = x; }, hash);
  await dev.page.waitForTimeout(300);
  await settle(dev.page);
};
const childState = async (trip, student) =>
  (await stack.query('select status from public.trip_students where trip_id = $1 and student_id = $2', [trip, student]))[0]?.status;
const waitState = async (trip, student, want, ms = 8000) => {
  const until = Date.now() + ms;
  let got;
  while (Date.now() < until) {
    got = await childState(trip, student);
    if (got === want) return got;
    await sleep(250);
  }
  return got;
};
// company B and route A2 (another driver's) never show up on crew A devices
// the roster shows one filter at a time (في الباص / ما ركبوا / نزلوا / غياب)
const filter = async (dev, label) => {
  await dev.page.locator('.segmented__item', { hasText: label }).first().click();
  await dev.page.waitForTimeout(250);
};
const row = (dev, name) => dev.page.getByRole('button', { name: new RegExp(`^${name}`) }).first();
const FORBIDDEN = [IDS.companyB, IDS.lina, IDS.yousef, IDS.reem, 'لينا', 'يوسف', 'ريم', 'مسار حي الياسمين', 'مسارات الشمال'];

before(async () => {
  stack = await startStack();
  browser = await openBrowser();
  const trips = await stack.query(`select id, direction from public.trips where route_id = $1 and service_date = app.today_riyadh()`, [IDS.routeA1]);
  amTrip = trips.find((x) => x.direction === 'to_school').id;
  pmTrip = trips.find((x) => x.direction === 'to_home').id;
  driver = await newDevice(browser, stack);
  attendant = await newDevice(browser, stack);
  await signIn(driver.page, stack, PHONES.driverA);
  await signIn(attendant.page, stack, PHONES.attendantA);
});
after(async () => { await browser?.close(); await stack?.stop(); });

test('driver: today lists only my two trips; start needs the start window', async () => {
  const text = await mainText(driver.page);
  assert.match(text, /مسار حي الورود/);
  assert.doesNotMatch(text, /مسار حي الياسمين/);
  // the server window is 60 minutes before the scheduled time: outside it start is refused
  await stack.query(`update public.trips set scheduled_at = now() + interval '3 hours' where id = any($1)`, [[amTrip, pmTrip]]);
  await go(driver, '#/crew');
  assert.equal(await driver.page.getByText('ابدأ الرحلة', { exact: true }).first().isDisabled(), true);
  const early = await stack.rpc(await stack.tokenFor(PHONES.driverA), 'start_trip', { p_trip: amTrip });
  assert.notEqual(early.status, 200);
  await stack.query(`update public.trips set scheduled_at = now() + interval '45 minutes' where id = $1`, [amTrip]);
  await stack.query(`update public.trips set scheduled_at = now() + interval '50 minutes' where id = $1`, [pmTrip]);
  await go(driver, '#/crew');
  await shot(driver.page, 'driver-a-today');
  await driver.page.getByText('ابدأ الرحلة', { exact: true }).first().click();
  await dialog(driver).getByRole('button', { name: 'ابدأ', exact: true }).click();
  await driver.page.waitForURL(/#\/crew\/trip\//);
  assert.equal((await stack.query('select status from public.trips where id = $1', [amTrip]))[0].status, 'in_progress');
});

test('attendant: board by code, undo within 10 s, board again; manual board', async () => {
  await go(attendant, '#/crew');
  await attendant.page.getByText('فتح الرحلة', { exact: true }).first().click();
  await attendant.page.waitForURL(/#\/crew\/trip\//);
  await settle(attendant.page);
  await attendant.page.getByText('مسح بطاقة الطالب').first().click();
  await attendant.page.locator('#scan-code').fill('100001');
  await dialog(attendant).getByRole('button', { name: 'تسجيل', exact: true }).click();
  assert.equal(await waitState(amTrip, IDS.sara, 'boarded'), 'boarded');
  await dialog(attendant).getByRole('button', { name: /تراجع/ }).first().click();
  assert.equal(await waitState(amTrip, IDS.sara, 'expected'), 'expected');
  await attendant.page.locator('#scan-code').fill('100001');
  await dialog(attendant).getByRole('button', { name: 'تسجيل', exact: true }).click();
  assert.equal(await waitState(amTrip, IDS.sara, 'boarded'), 'boarded');
  await dialog(attendant).getByRole('button', { name: 'إغلاق' }).first().click();
  // manual: tap the row
  await filter(attendant, 'ما ركبوا');
  await row(attendant, 'عمر').click();
  assert.equal(await waitState(amTrip, IDS.omar, 'boarded'), 'boarded');
  await shot(attendant.page, 'attendant-a-roster');
});

test('attendant: opening a medical note is logged', async () => {
  const before = (await stack.query('select count(*)::int n from public.medical_access_log where student_id = $1', [IDS.sara]))[0].n;
  await filter(attendant, 'في الباص');
  await attendant.page.locator('[aria-label^="ملاحظة صحية لـسارة"]').first().click();
  const show = dialog(attendant).getByRole('button', { name: 'عرض الملاحظة' });
  if (await show.count()) await show.click();
  await sleep(1200);
  const after = await stack.query('select viewer_role, allowed from public.medical_access_log where student_id = $1 order by viewed_at', [IDS.sara]);
  assert.equal(after.length, before + 1);
  assert.deepEqual([after.at(-1).viewer_role, after.at(-1).allowed], ['attendant', true]);
  await attendant.page.keyboard.press('Escape');
});

test('correction after the undo window: a wrong «نزل» goes back to «في الباص» and the parent is told', async () => {
  // attendant drops سارة at school (tap = the one action that makes sense now)
  await filter(attendant, 'في الباص');
  await row(attendant, 'سارة').click();
  assert.equal(await waitState(amTrip, IDS.sara, 'dropped'), 'dropped');
  await sleep(10_500);   // the undo window is over
  // long press = every action, including «تصحيح التسجيل»
  await filter(attendant, 'نزلوا');
  const box = await row(attendant, 'سارة').boundingBox();
  await attendant.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await attendant.page.mouse.down();
  await sleep(800);
  await attendant.page.mouse.up();
  await dialog(attendant).getByText('تصحيح التسجيل').click();
  await dialog(attendant).locator('.segmented__item', { hasText: 'ضغطت بالغلط' }).click();
  await shot(attendant.page, 'attendant-a-correction');
  await dialog(attendant).getByRole('button', { name: 'تسجيل التصحيح' }).click();
  assert.equal(await waitState(amTrip, IDS.sara, 'boarded'), 'boarded');
  const ev = await stack.query(`select kind, payload from public.trip_events where trip_id = $1 and kind = 'correction'`, [amTrip]);
  assert.equal(ev.length, 1);
  const note = await stack.query(`select n.kind from public.notifications n join public.guardians g on g.user_id = n.user_id
     where n.kind = 'corrected' and n.student_id = $1 and g.id = $2`, [IDS.sara, IDS.guardianA1]);
  assert.equal(note.length, 1);
});

test('to school: the driver drops everyone at school and ends the trip', async () => {
  await go(driver, `#/crew/trip/${amTrip}`);
  // end refuses while children are on board (server rule), then «نزلوا كلهم» at school
  const r = await stack.rpc(await stack.tokenFor(PHONES.driverA), 'end_trip', { p_trip: amTrip });
  assert.ok(r.status !== 200 || r.data?.ok === false || /child_onboard/.test(JSON.stringify(r.data)), JSON.stringify(r.data));
  await go(attendant, `#/crew/trip/${amTrip}`);
  for (const id of [IDS.sara, IDS.omar]) {
    await filter(attendant, 'في الباص');
    await row(attendant, id === IDS.sara ? 'سارة' : 'عمر').click();
    assert.equal(await waitState(amTrip, id, 'dropped'), 'dropped');
  }
  await go(driver, `#/crew/trip/${amTrip}`);
  await driver.page.getByRole('button', { name: 'إنهاء الرحلة' }).first().click();
  await dialog(driver).getByText('تفقّدت الباص وما فيه أحد').click();
  await dialog(driver).getByRole('button', { name: 'إنهاء الرحلة' }).click();
  await driver.page.getByText('انتهت الرحلة').first().waitFor();
  assert.equal((await stack.query('select status from public.trips where id = $1', [amTrip]))[0].status, 'completed');
});

test('to home: offline board then sync; handover only to a listed receiver; nobody to receive → blocked → owner resolves', async () => {
  await stack.query(`update public.trips set scheduled_at = now() + interval '20 minutes' where id = $1`, [pmTrip]);
  await go(driver, '#/crew');
  await driver.page.getByText('ابدأ الرحلة', { exact: true }).first().click();
  await dialog(driver).getByRole('button', { name: 'ابدأ', exact: true }).click();
  await driver.page.waitForURL(new RegExp(`#/crew/trip/${pmTrip}`));

  await go(attendant, `#/crew/trip/${pmTrip}`);
  // offline: the record is queued on the device and synced when the network is back
  await attendant.context.setOffline(true);
  await row(attendant, 'عمر').click();
  await sleep(800);
  assert.equal(await childState(pmTrip, IDS.omar), 'expected');
  assert.match(await attendant.page.evaluate(() => document.body.innerText), /1 بانتظار الإرسال/);
  await shot(attendant.page, 'attendant-a-offline');
  await attendant.context.setOffline(false);
  await attendant.page.evaluate(() => window.dispatchEvent(new Event('online')));
  assert.equal(await waitState(pmTrip, IDS.omar, 'boarded', 20_000), 'boarded');
  await go(attendant, `#/crew/trip/${pmTrip}`);
  await filter(attendant, 'ما ركبوا');
  await row(attendant, 'سارة').click();
  assert.equal(await waitState(pmTrip, IDS.sara, 'boarded'), 'boarded');

  // handover: the server refuses a receiver that is not on the child's list
  const bad = await stack.rpc(await stack.tokenFor(PHONES.attendantA), 'sync_trip_events', { p_events: [{
    client_event_id: crypto.randomUUID(), trip_id: pmTrip, kind: 'drop', client_ts: new Date().toISOString(),
    payload: { student_id: IDS.sara, receiver_id: IDS.receiverKhalid.replace(/1$/, '9') } }] });
  assert.notEqual(bad.data?.[0]?.ok, true, JSON.stringify(bad.data));
  assert.equal(await childState(pmTrip, IDS.sara), 'boarded');
  // the UI offers the guardians and the listed receivers only
  await go(attendant, `#/crew/trip/${pmTrip}`);
  await filter(attendant, 'في الباص');
  await row(attendant, 'سارة').click();
  await dialog(attendant).getByText('خالد (تجريبي)').waitFor();
  await shot(attendant.page, 'attendant-a-handover');
  await dialog(attendant).getByText('خالد (تجريبي)').click();
  assert.equal(await waitState(pmTrip, IDS.sara, 'dropped'), 'dropped');
  const handed = await stack.query('select handed_to_name from public.trip_students where trip_id = $1 and student_id = $2', [pmTrip, IDS.sara]);
  assert.equal(handed[0].handed_to_name, 'خالد (تجريبي)');

  // nobody to receive عمر: he stays on the bus, the owner is alerted, end is blocked
  await filter(attendant, 'في الباص');
  await row(attendant, 'عمر').click();
  await dialog(attendant).getByText('ما فيه أحد يستلم').click();
  await dialog(attendant).getByRole('button', { name: 'تأكيد', exact: true }).click();
  await sleep(1200);
  const alerts = await stack.query(`select kind from public.alerts where trip_id = $1 and resolved_at is null`, [pmTrip]);
  assert.ok(alerts.length >= 1);
  await go(driver, `#/crew/trip/${pmTrip}`);
  await driver.page.getByRole('button', { name: 'إنهاء الرحلة' }).first().click();
  const cb = dialog(driver).getByText('تفقّدت الباص وما فيه أحد');
  if (await cb.count()) {
    await cb.click();
    await dialog(driver).getByRole('button', { name: 'إنهاء الرحلة' }).click();
  }
  await driver.page.getByText('باقي طالب في الباص').first().waitFor();
  await shot(driver.page, 'driver-a-end-blocked');
  assert.notEqual((await stack.query('select status from public.trips where id = $1', [pmTrip]))[0].status, 'completed');

  // owner A resolves from the dashboard («حل الموقف»), then the driver can end
  owner = await newDevice(browser, stack);
  await signIn(owner.page, stack, PHONES.ownerA);
  await go(owner, '#/company');
  await owner.page.getByRole('button', { name: 'حل الموقف' }).first().click();
  await dialog(owner).getByText('الرجوع لمكتب الشركة').first().click();
  await shot(owner.page, 'owner-a-resolve');
  await dialog(owner).last().getByRole('button', { name: 'تأكيد', exact: true }).click();
  // «are you sure?» confirm on top of the sheet
  await owner.page.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 2);
  await dialog(owner).last().getByRole('button', { name: 'تأكيد الحل' }).click();
  assert.equal(await waitState(pmTrip, IDS.omar, 'dropped'), 'dropped');
  // the last child resolved: the blocked trip ends by itself, and the driver's screen follows
  assert.equal((await stack.query('select status from public.trips where id = $1', [pmTrip]))[0].status, 'completed');
  await go(driver, `#/crew/trip/${pmTrip}`);
  await driver.page.getByText('انتهت الرحلة').first().waitFor();
  const told = await stack.query(`select count(*)::int n from public.notifications where kind = 'resolved' and student_id = $1`, [IDS.omar]);
  assert.ok(told[0].n >= 1);
});

test('crew devices never saw company B or the other route', async () => {
  await assertNoLeak(assert, driver, FORBIDDEN, 'driver');
  await assertNoLeak(assert, attendant, FORBIDDEN, 'attendant');
});
