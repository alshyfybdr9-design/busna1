// Shared helpers for the full-stack e2e scenarios (dev only). The real frontend (not demo mode)
// against the real local database, through scripts/e2e/stack.mjs.
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startStack } from '../../scripts/e2e/stack.mjs';

export { startStack };

/** Playwright: the project's node_modules if present, else the global install. */
export function playwright() {
  const req = createRequire(import.meta.url);
  try { return req('playwright'); } catch { /* fall through */ }
  const root = execSync('npm root -g', { encoding: 'utf8' }).trim();
  return createRequire(join(root, 'noop.js'))('playwright');
}

export const PHONES = {
  admin: '966500000001',
  ownerA: '966500000101', driverA: '966500000102', driverA2: '966500000103', attendantA: '966500000104',
  parentA1: '966500000105', parentA2: '966500000106', newParentA: '966500000107', staffA: '966500000111',
  ownerB: '966500000201', driverB: '966500000202', attendantB: '966500000203', parentB1: '966500000204',
  parentB2: '966500000205', staffB: '966500000211',
};

export const IDS = {
  companyA: 'a0000000-0000-4000-8000-000000000001', companyB: 'b0000000-0000-4000-8000-000000000001',
  sara: 'a5000000-0000-4000-8000-000000000001', omar: 'a5000000-0000-4000-8000-000000000002',
  lina: 'a5000000-0000-4000-8000-000000000003', yousef: 'b5000000-0000-4000-8000-000000000001',
  reem: 'b5000000-0000-4000-8000-000000000002',
  routeA1: 'aa000000-0000-4000-8000-000000000001', routeA2: 'aa000000-0000-4000-8000-000000000002',
  routeB1: 'ba000000-0000-4000-8000-000000000001',
  busA1: 'a9000000-0000-4000-8000-000000000001', busB1: 'b9000000-0000-4000-8000-000000000001',
  stopA1: 'ab000000-0000-4000-8000-000000000001', stopB1: 'bb000000-0000-4000-8000-000000000001',
  schoolA: 'a7000000-0000-4000-8000-000000000001', schoolB: 'b7000000-0000-4000-8000-000000000001',
  guardianA1: 'a6000000-0000-4000-8000-000000000001', guardianA2: 'a6000000-0000-4000-8000-000000000002',
  guardianB1: 'b6000000-0000-4000-8000-000000000001', guardianB2: 'b6000000-0000-4000-8000-000000000002',
  receiverKhalid: 'a8000000-0000-4000-8000-000000000001',
  invOmarDec: 'ad000000-0000-4000-8000-000000000002', invSaraJan: 'ad000000-0000-4000-8000-000000000003', invOmarJan: 'ad000000-0000-4000-8000-000000000004',
  invLinaJan: 'ad000000-0000-4000-8000-000000000005', invYousef: 'bd000000-0000-4000-8000-000000000001',
  convA1: 'ae000000-0000-4000-8000-000000000001',
  ownerA: 'a1000000-0000-4000-8000-000000000001', staffA: 'a1000000-0000-4000-8000-000000000002',
  driverA: 'a2000000-0000-4000-8000-000000000001', attendantA: 'a3000000-0000-4000-8000-000000000001',
  ownerB: 'b1000000-0000-4000-8000-000000000001', driverB: 'b2000000-0000-4000-8000-000000000001',
  attendantB: 'b3000000-0000-4000-8000-000000000001', parentB1: 'b4000000-0000-4000-8000-000000000001',
};

// a plain light tile, so maps render offline (no request leaves the machine)
const TILE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4/fs3AAXEAuJ0j9W2AAAAAElFTkSuQmCC', 'base64');

export const SHOTS = process.env.E2E_SHOTS || '/tmp/claude-0/s/943870034963/scratchpad/e2e';

/** One browser for a test file; one context (= one device) per user. */
export async function openBrowser() {
  const { chromium } = playwright();
  return chromium.launch({ headless: true });
}

/**
 * A fresh device. Records every /rest/v1 and /functions/v1 response body (for leak scans) and
 * page errors. Map tiles are blocked; Tap checkout pages are served by a local stub.
 */
export async function newDevice(browser, stack, { segment = 'school' } = {}) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true, serviceWorkers: 'block', locale: 'ar-SA', timezoneId: 'Asia/Riyadh',
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 1,
    geolocation: { latitude: 24.7290, longitude: 46.6890, accuracy: 10 }, permissions: ['geolocation'],
  });
  await context.route(/tile\.openstreetmap\.org/, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: TILE }));
  await context.route(/^https:\/\/checkout\.tap\.company\//, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>mock tap</title><h1>mock tap checkout</h1>' }));
  // one app entry (stage 10): devices start with «مدرسة» already chosen unless a test says otherwise
  // (set once per tab, so a test can still clear it with «مو مدرسة؟ غيّر»)
  if (segment) {
    await context.addInitScript((seg) => {
      try {
        if (!sessionStorage.getItem('e2e-segment-set')) {
          sessionStorage.setItem('e2e-segment-set', '1');
          if (!localStorage.getItem('busna.segment')) localStorage.setItem('busna.segment', seg);
        }
      } catch { /* about:blank */ }
    }, segment);
  }
  const page = await context.newPage();
  const bodies = [];
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/ERR_FAILED|net::|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  page.on('response', async (res) => {
    const u = res.url();
    if (!u.startsWith(stack.base) || !/\/(rest|functions)\/v1\//.test(u)) return;
    try { bodies.push({ url: u, status: res.status(), body: await res.text() }); } catch { /* navigation */ }
  });
  return { context, page, bodies, errors };
}

/** Real sign-in through the UI: phone → OTP (dev code from the e2e gateway). */
export async function signIn(page, stack, phone) {
  await page.goto(`${stack.base}/#/signin`);
  await page.locator('#phone').fill(phone.replace(/^966/, '0'));
  await page.locator('button[type=submit]').click();
  await page.locator('#otp').waitFor();
  await page.locator('#otp').fill('123456');
  await page.waitForFunction(() => !/^#\/(signin|otp|home)?$/.test(location.hash) || document.querySelector('main .list-group'), null, { timeout: 15000 });
  await settle(page);
}

export async function shot(page, name) {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

/** Text of the main page (without the toast area). */
export const mainText = (page) => page.evaluate(() => (document.querySelector('main') || document.body).innerText);

/** Asserts none of `needles` appear in the DOM nor in any API response this device received. */
export async function assertNoLeak(assert, dev, needles, label = '') {
  const dom = await dev.page.content();
  for (const n of needles) {
    assert.ok(!dom.includes(n), `${label}: DOM contains ${n}`);
    const hit = dev.bodies.find((b) => b.body.includes(n));
    assert.ok(!hit, `${label}: response ${hit?.url} contains ${n}`);
  }
}

/** Waits until the app has no request in flight and nothing is busy. */
export async function settle(page) {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForFunction(() => !document.querySelector('main .spinner, main [aria-busy=true]'), null, { timeout: 10000 }).catch(() => {});
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
