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
