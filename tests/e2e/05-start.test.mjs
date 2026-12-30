// One app entry (stage 10): «وين تدرس؟» before sign-in → «مدرسة» (this app) or «جامعة» → «طالب / طالبة»
// → the separate university app. Its address here is a made-up https URL on the reserved .test domain,
// served by a local stub (never a real site).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openBrowser, newDevice, signIn, settle, shot, PHONES } from './helpers.mjs';

const UNI = 'https://uni.example.test/app';
let stack, browser;

before(async () => {
  stack = await startStack({ universityUrl: UNI });
  browser = await openBrowser();
});
after(async () => { await browser?.close(); await stack?.stop(); });

async function fresh() {
  const dev = await newDevice(browser, stack, { segment: null });
  await dev.context.route(/^https:\/\/uni\.example\.test\//, (r) => r.fulfill({ status: 200, contentType: 'text/html',
    body: '<!doctype html><title>uni stub</title><h1>university app stub</h1>' }));
  return dev;
}
const segment = (page) => page.evaluate(() => localStorage.getItem('busna.segment'));

test('first open: the chooser; «مدرسة» saves the choice and opens the school sign-in; next time it is skipped', async () => {
  const dev = await fresh();
  await dev.page.goto(`${stack.base}/`);
  await dev.page.locator('[data-start=segment]').waitFor();
  assert.match(dev.page.url(), /#\/start$/);
  assert.equal(await dev.page.getByRole('heading', { name: 'وين تدرس؟' }).count(), 1);
  await shot(dev.page, 'start-chooser');
  await dev.page.getByRole('button', { name: /مدرسة/ }).click();
  await dev.page.locator('#phone').waitFor();
  assert.equal(await segment(dev.page), 'school');
  // a new visit goes straight to the sign-in
  await dev.page.goto(`${stack.base}/`);
  await dev.page.locator('#phone').waitFor();
  assert.equal(await dev.page.locator('[data-start]').count(), 0);
  // «مو مدرسة؟ غيّر» clears it and goes back to the chooser
  await dev.page.getByRole('link', { name: 'مو مدرسة؟ غيّر' }).click();
  await dev.page.locator('[data-start=segment]').waitFor();
  assert.equal(await segment(dev.page), null);
  assert.deepEqual(dev.errors, []);
  await dev.context.close();
});

test('«جامعة» → «طالب» opens the university app with g=m; the saved choice goes there again next time', async () => {
  const dev = await fresh();
  await dev.page.goto(`${stack.base}/`);
  await dev.page.getByRole('button', { name: /جامعة/ }).click();
  await dev.page.locator('[data-start=gender]').waitFor();
  await shot(dev.page, 'start-uni-gender');
  // back link returns to the first question
  await dev.page.getByRole('link', { name: 'رجوع' }).click();
  await dev.page.locator('[data-start=segment]').waitFor();
  await dev.page.getByRole('button', { name: /جامعة/ }).click();
  await dev.page.getByRole('button', { name: 'طالب', exact: true }).click();
  await dev.page.waitForURL((u) => u.href.startsWith(UNI));
  const u = new URL(dev.page.url());
  assert.equal(u.searchParams.get('g'), 'm');
  await dev.page.goto(`${stack.base}/`);
  await dev.page.waitForURL((x) => x.href.startsWith(UNI));
  await dev.context.close();
});

test('«طالبة» → g=f', async () => {
  const dev = await fresh();
  await dev.page.goto(`${stack.base}/#/start/uni`);
  await dev.page.getByRole('button', { name: 'طالبة', exact: true }).click();
  await dev.page.waitForURL((u) => u.href.startsWith(UNI));
  assert.equal(new URL(dev.page.url()).searchParams.get('g'), 'f');
  await dev.context.close();
});

test('deep links skip the chooser; signed-in users never see it', async () => {
  const dev = await fresh();
  await dev.page.goto(`${stack.base}/#/pay/return?pid=00000000-0000-4000-8000-000000000000`);
  await dev.page.locator('#phone').waitFor();
  assert.equal(await dev.page.locator('[data-start]').count(), 0);
  assert.equal(await segment(dev.page), null);
  // sign in from here (school flow), then the chooser is never shown
  await signIn(dev.page, stack, PHONES.parentA1);
  await dev.page.evaluate(() => { location.hash = '#/start'; });
  await dev.page.waitForTimeout(500);
  await settle(dev.page);
  assert.doesNotMatch(dev.page.url(), /#\/start/);
  assert.equal(await dev.page.locator('[data-start]').count(), 0);
  await dev.context.close();
});

test('no university address configured: a calm «يوصل قريب» note, never a link', async () => {
  const s2 = await startStack({ port: 8453, internalPort: 8454, pgrstPort: 3311, reset: false, universityUrl: '' });
  try {
    const dev = await newDevice(browser, s2, { segment: null });
    await dev.page.goto(`${s2.base}/#/start/uni`);
    await dev.page.getByRole('button', { name: 'طالب', exact: true }).click();
    await dev.page.locator('[data-start=soon]').waitFor();
    assert.match(dev.page.url(), new RegExp(`^${s2.base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(await dev.page.locator('main a[href^="http"]').count(), 0);
    await dev.page.getByRole('button', { name: 'غيّر الاختيار' }).click();
    await dev.page.locator('[data-start=segment]').waitFor();
    await dev.context.close();
  } finally { await s2.stop(); }
});
