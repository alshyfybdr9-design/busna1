// R-90..R-97: static checks of the PWA (web/). Skipped parts are reported when files do not exist yet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../web');
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) : []);
const files = walk(ROOT).filter((f) => !f.includes(`${path.sep}vendor${path.sep}`));
const js = files.filter((f) => f.endsWith('.js'));
const html = files.filter((f) => f.endsWith('.html') && !f.endsWith('design-gallery.html'));
const rel = (f) => path.relative(path.resolve(ROOT, '..'), f);

test('R-93 no secrets in web/ (service_role, Tap secret keys, JWT-looking service keys)', () => {
  const hits = [];
  for (const f of walk(ROOT)) {
    if (!/\.(js|html|json|webmanifest)$/.test(f)) continue;
    const s = fs.readFileSync(f, 'utf8');
    if (f.includes(`${path.sep}vendor${path.sep}`)) continue; // library code mentions the words
    if (/sk_(live|test)_[A-Za-z0-9]{8,}/.test(s)) hits.push(`${rel(f)}: Tap secret key`);
    if (/sb_secret_[A-Za-z0-9_-]{10,}/.test(s)) hits.push(`${rel(f)}: Supabase secret key`);
    for (const m of s.matchAll(/eyJ[A-Za-z0-9_-]{10,}\.eyJ([A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g)) {
      try { if (/service_role/.test(Buffer.from(m[1], 'base64url').toString())) hits.push(`${rel(f)}: service_role JWT`); } catch {}
    }
  }
  assert.deepEqual(hits, []);
});

test('R-93 web/config.js is git-ignored; only config.example.js is committed', () => {
  const gi = fs.readFileSync(path.resolve(ROOT, '../.gitignore'), 'utf8');
  assert.match(gi, /^web\/config\.js$/m);
});

test('R-90 no innerHTML/outerHTML/insertAdjacentHTML/document.write with dynamic data in web/js', { skip: js.length === 0 && 'no app JS yet' }, () => {
  const hits = [];
  for (const f of js) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/\.(innerHTML|outerHTML)\s*[+]?=|insertAdjacentHTML\s*\(|document\.write\s*\(/.test(line)) return;
      // allowed: clearing (= '') or a pure static string literal without ${...} or + concatenation
      if (/\.(innerHTML|outerHTML)\s*=\s*(''|""|``)\s*;?\s*$/.test(line.trim())) return;
      const rhs = line.split(/innerHTML\s*=|outerHTML\s*=|insertAdjacentHTML\s*\(|document\.write\s*\(/)[1] || '';
      if (/^\s*(['"])[^'"]*\1\s*\)?;?\s*$/.test(rhs) || /^\s*`[^`$]*`\s*\)?;?\s*$/.test(rhs)) return;
      hits.push(`${rel(f)}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(hits, [], hits.join('\n'));
});

test('R-90 no eval / new Function / string timers / inline event handlers', { skip: js.length + html.length === 0 && 'no app files yet' }, () => {
  const hits = [];
  for (const f of js) {
    const s = fs.readFileSync(f, 'utf8');
    if (/\beval\s*\(|new\s+Function\s*\(|set(Timeout|Interval)\s*\(\s*['"`]/.test(s)) hits.push(rel(f));
  }
  for (const f of html) {
    const s = fs.readFileSync(f, 'utf8');
    if (/\son[a-z]+\s*=\s*["']/i.test(s)) hits.push(`${rel(f)} inline handler`);
    if (/<script(?![^>]*\bsrc=)[^>]*>\s*\S/i.test(s) && !/<script[^>]*type=["']?(application\/ld\+json|importmap)/i.test(s)) hits.push(`${rel(f)} inline <script>`);
  }
  assert.deepEqual(hits, []);
});

test('R-91 every app HTML page has a strict CSP meta (no unsafe-inline/unsafe-eval, object-src none)', { skip: html.length === 0 && 'no app pages yet' }, () => {
  const bad = [];
  for (const f of html) {
    const s = fs.readFileSync(f, 'utf8');
    const m = s.match(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*content=(?:"([^"]+)"|'([^']+)')/i)
      || s.match(/<meta[^>]+content=(?:"([^"]+)"|'([^']+)')[^>]*http-equiv=["']Content-Security-Policy["']/i);
    if (!m) { bad.push(`${rel(f)}: no CSP`); continue; }
    const csp = m[1] || m[2];
    if (/unsafe-eval/.test(csp)) bad.push(`${rel(f)}: unsafe-eval`);
    if (/script-src[^;]*unsafe-inline/.test(csp)) bad.push(`${rel(f)}: script unsafe-inline`);
    if (!/object-src\s+'none'/.test(csp)) bad.push(`${rel(f)}: object-src not none`);
    if (!/default-src\s+'self'/.test(csp)) bad.push(`${rel(f)}: default-src not self`);
    if (/script-src[^;]*\*(?![.\w])/.test(csp)) bad.push(`${rel(f)}: wildcard script-src`);
  }
  assert.deepEqual(bad, [], bad.join('\n'));
});

test('R-96 no runtime third-party scripts without SRI', { skip: html.length === 0 && 'no app pages yet' }, () => {
  const bad = [];
  for (const f of html) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/<script[^>]+src=["'](https?:)?\/\/[^"']+["'][^>]*>/gi)) {
      if (!/integrity=/.test(m[0])) bad.push(`${rel(f)}: ${m[0]}`);
    }
  }
  assert.deepEqual(bad, []);
});

const sw = path.join(ROOT, 'sw.js');
test('R-92 service worker never caches Supabase/API responses', { skip: !fs.existsSync(sw) && 'web/sw.js not written yet' }, () => {
  const s = fs.readFileSync(sw, 'utf8');
  // must explicitly bypass non-GET and cross-origin / supabase requests
  assert.match(s, /method\s*!==?\s*['"]GET['"]|request\.method/, 'sw.js does not filter by method');
  assert.match(s, /origin|supabase|\/rest\/v1|\/auth\/v1/, 'sw.js does not filter cross-origin / Supabase requests');
  assert.doesNotMatch(s, /cache\.put\([^)]*(supabase|rest\/v1|rpc)/i);
});

// ---------------------------------------------------------------- stage 2-3 screens
const src = (f) => (fs.existsSync(path.join(ROOT, f)) ? fs.readFileSync(path.join(ROOT, f), 'utf8') : null);

test('CSV export neutralises spreadsheet formulas (CSV injection) and quotes separators', { skip: !src('js/owner.js') && 'owner.js not written' }, () => {
  const s = src('js/owner.js');
  const m = s.match(/const esc = (\(v\) => \{[\s\S]*?\n  \});/);
  assert.ok(m, 'CSV cell escaper not found in owner.js');
  const esc = new Function(`return ${m[1]}`)(); // test-only evaluation of the app's own escaper
  for (const v of ['=HYPERLINK("http://x","y")', '+1+1', '-2+3', '@SUM(A1)', '\t=1', '\r=1']) {
    const out = esc(v);
    assert.ok(/^"?'/.test(out), `not neutralised: ${JSON.stringify(v)} -> ${out}`);
  }
  assert.equal(esc('أحمد, محمد'), '"أحمد, محمد"');
  assert.equal(esc('a"b'), '"a""b"');
  assert.equal(esc(null), '');
});

test('QR cards encode only BUSNA-<board code> (no names, phones or medical data)', { skip: !src('js/owner.js') && 'owner.js not written' }, () => {
  const bad = [];
  for (const f of js) {
    const s = fs.readFileSync(f, 'utf8');
    if (f.endsWith(`${path.sep}qr.js`)) continue;
    for (const m of s.matchAll(/\b(qrSvg|drawQr)\(\s*([^,]+),/g)) {
      const arg = m[2].replace(/^c,\s*/, '');
      if (m[1] === 'drawQr') {
        const a2 = s.slice(m.index).match(/drawQr\(\s*[^,]+,\s*([^,]+),/)[1];
        if (!/^`BUSNA-\$\{[\w.]*board_code\}`$/.test(a2.trim())) bad.push(`${rel(f)}: drawQr(${a2})`);
      } else if (!/^`BUSNA-\$\{[\w.]*board_code\}`$/.test(arg.trim())) bad.push(`${rel(f)}: qrSvg(${arg})`);
    }
  }
  assert.deepEqual(bad, []);
  assert.doesNotMatch(src('js/qr.js').replace(/\/\/.*$/gm, ''), /medical|phone|full_name/);
});

test('R-85/R-94 sign-out sends then clears the crew queue, crew cache and every busna.* key', { skip: !src('js/app.js') && 'app.js not written' }, () => {
  const app = src('js/app.js');
  const so = app.match(/async function doSignOut\(\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(so, /resetCrew\(\)/, 'sign-out does not reset crew data');
  assert.match(so, /clearLocalAppData\(\)/);
  assert.match(src('js/crew.js'), /export async function resetCrew\(\)\s*\{[\s\S]*?clearQueue\(\)/);
  assert.match(src('js/crew.js'), /const cacheKey = \(k\) => `busna\./, 'crew cache keys are not under the busna prefix');
  assert.match(src('js/supabase.js'), /startsWith\('busna'\)/);
  assert.match(src('js/queue.js'), /export async function clearQueue[\s\S]*?\.clear\(\)/);
});

test('R-85 crew cache of earlier days (roster with children, stops, guardian phones) is purged on start', { skip: !src('js/crew.js') && 'crew.js not written' }, () => {
  // finishTrip() drops the roster of a trip the driver ends on this phone; an attendant's roster, a trip
  // ended on another phone, resolved by the owner or canceled stays in localStorage until sign-out.
  const s = src('js/crew.js');
  assert.match(s, /saved_at[\s\S]{0,200}(today|toDateString|slice\(0,\s*10\))|purge(Stale|Old)Cache/,
    'no purge of busna.crew.* entries saved before today');
});

test('R-92 service worker never stores demo data or the demo backends', { skip: !fs.existsSync(sw) && 'no sw.js' }, () => {
  const s = fs.readFileSync(sw, 'utf8');
  // every dev-only demo backend (js/demo*.js), including ones added later such as demo-pay.js
  const demos = fs.readdirSync(path.join(ROOT, 'js')).filter((f) => /^demo.*\.js$/.test(f));
  const generic = /startsWith\(\s*['"]js\/demo/.test(s) || /js\\\/demo[^'"]*\\\.js|\^js\\\/demo/.test(s);
  const missing = demos.filter((f) => !generic && !s.includes(`'js/${f}'`));
  assert.deepEqual(missing, [], `sw.js may store these demo files: ${missing.join(', ')}`);
  const shell = s.match(/const SHELL = \[([\s\S]*?)\];/)?.[1] || '';
  assert.doesNotMatch(shell, /demo/);
});

test('R-75 pay.js leaves the app only for https Tap pages (demo page only in demo mode); nothing else navigates away', { skip: !src('js/pay.js') && 'pay.js not written' }, () => {
  const s = src('js/pay.js');
  const m = s.match(/function payUrlAllowed\(url\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'payUrlAllowed not found');
  const make = (demo) => new Function('ctx', 'location', `${m[0]}; return payUrlAllowed;`)( // test-only evaluation of the app's own check
    { demo: () => demo }, { href: 'https://app.busna.test/#/parent', origin: 'https://app.busna.test' });
  const prod = make(false);
  for (const u of ['https://checkout.tap.company/v2/chg_1', 'https://tap.company/x']) assert.equal(prod(u), true, u);
  for (const u of ['http://checkout.tap.company/x', 'https://tap.company.evil.test/x', 'https://evil.test/?u=tap.company',
    'javascript:alert(1)', '//evil.test', 'https://app.busna.test/#/pay/demo-tap?pid=1', 'data:text/html,x']) assert.equal(prod(u), false, u);
  assert.equal(make(true)('https://app.busna.test/#/pay/demo-tap?pid=1'), true);
  // the only full-page navigation in the app is the checked Tap URL
  const navs = [];
  for (const f of js) {
    const body = fs.readFileSync(f, 'utf8');
    for (const x of body.matchAll(/location\.(assign|replace)\(([^)]*)\)|window\.open\(|location\.href\s*=/g)) navs.push(`${rel(f)}: ${x[0]}`);
  }
  // stage 10: the only other navigation is to the university app, whose address comes from the deploy-time
  // web/config.js (universityUrl, https only, no credentials) through start.js universityUrl().
  assert.deepEqual(navs.filter((n) => !/demo/.test(n)),
    ['web/js/app.js: location.assign(url)', 'web/js/pay.js: location.assign(r.url)', 'web/js/start.js: location.assign(url)']);
  for (const f of ['js/app.js', 'js/start.js']) assert.match(src(f), /const url = await universityUrl\(seg\);[\s\S]{0,200}location\.assign\(url\)/, f);
  assert.match(src('js/start.js'), /u\.protocol !== 'https:' \|\| u\.username \|\| u\.password\) return null/);
  assert.match(s, /if \(!r\?\.url \|\| !payUrlAllowed\(r\.url\)\) throw[\s\S]{0,40}location\.assign\(r\.url\)/);
});
