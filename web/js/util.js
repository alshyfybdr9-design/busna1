// Small pure helpers shared by every screen. No DOM access here except h()/clear(),
// so this file also runs in Node tests (tests/db/05-parent-flows-phone.test.mjs).

export const TIME_ZONE = 'Asia/Riyadh';
// Arabic text with Latin digits (UX can switch to 'ar-SA' for Arabic-Indic digits).
// Gregorian calendar explicitly: plain 'ar-SA' defaults to the Hijri calendar.
export const LOCALE = 'ar-SA-u-ca-gregory-nu-latn';

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN = '۰۱۲۳۴۵۶۷۸۹';

/** Arabic-Indic (٠-٩) and Persian (۰-۹) digits -> ASCII digits. Other characters unchanged. */
export function normalizeDigits(value) {
  if (value == null) return '';
  let out = '';
  for (const ch of String(value)) {
    const a = ARABIC_INDIC.indexOf(ch);
    const p = PERSIAN.indexOf(ch);
    out += a >= 0 ? String(a) : p >= 0 ? String(p) : ch;
  }
  return out;
}

/** Digits only (after normalizing scripts). Useful for OTP and code inputs. */
export function digitsOnly(value) {
  return normalizeDigits(value).replace(/[^0-9]/g, '');
}

/**
 * Saudi mobile -> '+9665XXXXXXXX', or null if invalid.
 * Same rules as app.normalize_sa_phone() in the database (the server re-checks anyway).
 */
export function normalizeSaudiPhone(value) {
  if (value == null) return null;
  const d = normalizeDigits(value)
    .replace(/[\s\-().\u00a0\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace('＋', '+');
  let m;
  if ((m = d.match(/^\+9665(\d{8})$/))) return `+9665${m[1]}`;
  if ((m = d.match(/^009665(\d{8})$/))) return `+9665${m[1]}`;
  if ((m = d.match(/^9665(\d{8})$/))) return `+9665${m[1]}`;
  if ((m = d.match(/^05(\d{8})$/))) return `+9665${m[1]}`;
  if ((m = d.match(/^5(\d{8})$/))) return `+9665${m[1]}`;
  return null;
}

/** '+966501234567' -> '050 123 4567' for display (05X XXX XXXX). */
export function formatPhoneLocal(e164) {
  const m = /^\+9665(\d)(\d{3})(\d{4})$/.exec(e164 || '');
  return m ? `05${m[1]} ${m[2]} ${m[3]}` : '';
}

/** Today's date in Riyadh as 'YYYY-MM-DD'. */
export function riyadhToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now);
}

const timeFmt = new Intl.DateTimeFormat(LOCALE, { timeZone: TIME_ZONE, hour: 'numeric', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat(LOCALE, { timeZone: TIME_ZONE, weekday: 'long', day: 'numeric', month: 'long' });
const shortDateFmt = new Intl.DateTimeFormat(LOCALE, { timeZone: TIME_ZONE, day: 'numeric', month: 'short' });

/** '7:05 ص' (Riyadh time). Accepts Date or ISO string. */
export function formatTime(value) {
  const d = toDate(value);
  return d ? timeFmt.format(d) : '';
}

/** 'الثلاثاء، 29 ديسمبر' (Riyadh time). */
export function formatDate(value) {
  const d = toDate(value);
  return d ? dateFmt.format(d) : '';
}

export function formatShortDate(value) {
  const d = toDate(value);
  return d ? shortDateFmt.format(d) : '';
}

function toDate(value) {
  if (!value) return null;
  // a bare 'YYYY-MM-DD' is a Riyadh calendar day: anchor it at noon Riyadh (UTC+3) to avoid day shifts
  const d = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T12:00:00+03:00`)
    : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Tiny DOM builder. Text is always set with textContent (never innerHTML), so data from the
 * database can never become markup.  h('button', { class: 'btn', onclick: fn }, 'نص')
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

const amountFmt = new Intl.NumberFormat('ar-SA-u-nu-latn', { maximumFractionDigits: 2 });

/** Halalas (integer) -> '1,250.5' (currency word added by copy: t.common.amount). */
export function formatAmount(halalas) {
  return amountFmt.format((Number(halalas) || 0) / 100);
}
