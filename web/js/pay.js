// Parent payments (docs/ux.md §4.16; docs/security.md R-70..R-77, F-1).
// Everything about money comes from the server: amounts and lines (my_invoices / my_invoice),
// the Tap page (pay-create edge function opens it with the server's amount) and the result
// (my_payment / pay-status, after the server re-checked the charge with Tap). The return page
// NEVER marks anything paid by itself (R-75): it only shows what the server says.
import { t, fill, plural } from './copy.js';
import { h, clear, formatDate, formatShortDate, formatAmount } from './util.js';
import {
  icon, toast, errorText, setBusy, compactTopbar, largeTopbar, render, errorCard, emptyState, listGroup, listRow,
  skeletonCard, firstName, ltr, fillNodes,
} from './ui.js';

const P = t.parent.payments;
const X = t.added.pay;
const POLL_MS = 3000;
const POLL_FOR_MS = 30_000;

let ctx = null;   // { rpc, functions, tabbar, paintBadge, onLeave, renderFail, demo }
export function initPay(c) { ctx = c; }

export const money = (halalas) => fill(t.common.amount, { amount: formatAmount(halalas) });

const STATUS = {
  due: ['status--due', 'i-clock', () => P.statusDue],
  overdue: ['status--overdue', 'i-alert', () => P.statusOverdue],
  pending: ['status--pending', 'i-clock', () => P.statusPending],
  paid: ['status--paid', 'i-check', () => P.statusPaid],
  refunded: ['status--refunded', 'i-check', () => X.statusRefunded],
  canceled: ['status--cancelled', 'i-x', () => P.statusCancelled],
};
export function invoiceStatus(status) {
  const [cls, ic, label] = STATUS[status] || STATUS.due;
  return h('span', { class: `status ${cls}` }, icon(ic), label());
}

const invoiceName = (inv) => fill(P.invoiceTitle, { period: inv.period });

// ------------------------------------------------------------------- list

export async function viewPayments() {
  const content = h('div', { class: 'stack stack--lg', 'aria-busy': 'true' }, skeletonCard());
  render(largeTopbar(P.title), h('main', { class: 'page' }, content), ctx.tabbar('payments'));
  ctx.paintBadge();
  const load = async () => {
    try {
      const r = await ctx.rpc('my_invoices');
      content.removeAttribute('aria-busy');
      const open = r.invoices.filter((i) => ['due', 'overdue', 'pending'].includes(i.status));
      const rest = r.invoices.filter((i) => !open.includes(i));
      const summary = h('section', { class: 'card card--lg stack stack--sm', 'aria-labelledby': 'pay-due-title' },
        h('h2', { class: 'card__subtitle', id: 'pay-due-title' }, P.dueTitle),
        r.total_due_halalas > 0
          ? h('p', { class: 'text-large-title num weight-bold' }, money(r.total_due_halalas))
          : h('p', { class: 'text-title-3' }, P.dueNone),
        r.total_due_halalas > 0 ? h('p', { class: 'text-subhead text-secondary' }, plural(open.length, X.dueSummary)) : null);
      const overdue = open.some((i) => i.status === 'overdue')
        ? h('div', { class: 'banner banner--warning', role: 'status' }, icon('i-alert'),
          h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, X.overdueNote)))
        : null;
      const row = (inv, paid = false) => listRow({
        href: `#/parent/invoice/${inv.id}`, tall: true,
        title: invoiceName(inv),
        subtitle: [fill(P.forStudents, { names: firstName(inv.student_name) || '—' }),
          paid ? (inv.paid_at ? fill(X.paidOn, { date: formatShortDate(inv.paid_at) }) : null)
            : (inv.due_on ? fill(P.dueDate, { date: formatShortDate(inv.due_on) }) : null)].filter(Boolean).join(' · '),
        value: h('span', { class: 'stack stack--xs text-end' }, h('span', { class: 'num weight-semibold' }, money(inv.amount_halalas)),
          invoiceStatus(inv.status)),
      });
      clear(content).append(...[
        summary,
        overdue,
        open.length || rest.length
          ? listGroup({ header: P.invoices, rows: [...open, ...rest].map((i) => row(i)) })
          : null,
        r.receipts.length ? listGroup({ header: X.receipts, rows: r.receipts.map((i) => row(i, true)) }) : null,
        !r.invoices.length && !r.receipts.length ? emptyState({ iconName: 'i-card', title: P.empty }) : null,
        h('p', { class: 'text-footnote text-secondary icon-line' }, icon('i-info'), h('span', {}, X.vatIncluded)),
      ].filter(Boolean));
    } catch (ex) {
      content.removeAttribute('aria-busy');
      if (ex?.code === 'session_expired') { ctx.renderFail(ex, load, '#/parent'); return; }
      clear(content).append(errorCard(ex, load));
    }
  };
  load();
}

// ----------------------------------------------------------------- detail

export async function viewInvoice(id, { note = null } = {}) {
  const top = () => compactTopbar(P.detailTitle, { back: '#/parent' });
  render(top(), h('main', { class: 'page', 'aria-busy': 'true' }, skeletonCard()));
  let inv;
  try {
    inv = await ctx.rpc('my_invoice', { p_invoice: id });
  } catch (ex) {
    ctx.renderFail(ex, () => viewInvoice(id), '#/parent');
    return;
  }
  const kv = (label, value) => [h('dt', {}, label), h('dd', {}, value)];
  const lines = inv.lines.map((l) => h('div', { class: 'row' },
    h('span', { class: 'grow' }, l.kind === 'discount' ? fill(X.discountLine, { reason: l.label || '' }) : l.label),
    h('span', { class: `num${l.amount_halalas < 0 ? ' text-primary' : ''}` },
      l.amount_halalas < 0 ? `− ${money(-l.amount_halalas)}` : money(l.amount_halalas))));

  const head = h('section', { class: 'card card--lg stack stack--sm' },
    h('div', { class: 'row' }, h('h2', { class: 'card__title grow' }, invoiceName(inv)), invoiceStatus(inv.status)),
    h('p', { class: 'text-large-title num weight-bold' }, money(inv.amount_halalas)),
    inv.due_on && ['due', 'overdue', 'pending'].includes(inv.status)
      ? h('p', { class: `text-subhead ${inv.status === 'overdue' ? 'text-danger' : 'text-secondary'}` }, fill(P.dueDate, { date: formatDate(inv.due_on) }))
      : null,
    inv.status === 'paid' && inv.paid_at ? h('p', { class: 'text-subhead text-secondary' }, fill(P.paidOn, { date: formatDate(inv.paid_at) })) : null);

  const details = h('section', { class: 'card stack stack--md' },
    h('dl', { class: 'kv' },
      ...kv(P.company, inv.company_name),
      ...kv(X.student, inv.student_name || '—'),
      ...kv(P.invoiceNo, ltr(String(inv.invoice_no))),
      ...(inv.reference && inv.status === 'paid' ? kv(t.added.ownerPay.reference, ltr(inv.reference)) : [])),
    h('h3', { class: 'section-title' }, P.lines),
    h('div', { class: 'stack stack--sm' }, ...lines),
    h('div', { class: 'row weight-semibold' }, h('span', { class: 'grow' }, P.total), h('span', { class: 'num' }, money(inv.amount_halalas))),
    h('p', { class: 'text-footnote text-secondary' }, X.vatIncluded));

  const notes = {
    pending: [P.cannotPayPending, 'banner--info', 'i-clock'],
    canceled: [X.cancelledNote, 'banner--info', 'i-info'],
    refunded: [X.refundedNote, 'banner--info', 'i-info'],
  };
  const extra = note ? [note, 'banner--info', 'i-info'] : notes[inv.status];
  const banner = extra ? h('div', { class: `banner ${extra[1]}`, role: 'status' }, icon(extra[2]),
    h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, extra[0]))) : null;

  let bar = null;
  if (['due', 'overdue'].includes(inv.status)) {
    const pay = h('button', { class: 'btn btn--primary btn--lg btn--block', type: 'button' }, fill(P.pay, { amount: formatAmount(inv.amount_halalas) }));
    const off = h('p', { class: 'action-bar__note' }, navigator.onLine ? P.payNote : X.offline);
    pay.disabled = !navigator.onLine;
    const onNet = () => { pay.disabled = !navigator.onLine; off.textContent = navigator.onLine ? P.payNote : X.offline; };
    window.addEventListener('online', onNet);
    window.addEventListener('offline', onNet);
    ctx.onLeave(() => { window.removeEventListener('online', onNet); window.removeEventListener('offline', onNet); });
    pay.addEventListener('click', () => startPayment(inv, pay));
    bar = h('div', { class: 'action-bar' }, h('div', { class: 'action-bar__inner' }, pay, off));
  } else if (inv.status === 'pending' && inv.my_pending_payment) {
    const check = h('a', { class: 'btn btn--secondary btn--block', href: `#/pay/return?pid=${inv.my_pending_payment}` }, X.checkNow);
    bar = h('div', { class: 'action-bar' }, h('div', { class: 'action-bar__inner' }, check));
  }
  render(top(), h('main', { class: 'page', 'data-pay': 'invoice' }, h('div', { class: 'stack stack--lg' }, ...[banner, head, details].filter(Boolean))), bar);
}

/** Opens the Tap page for this invoice. The server decides the amount (R-70). */
function startPayment(inv, btn) {
  return openTapPayment({ invoice_id: inv.id }, btn, () => { location.hash = `#/parent/invoice/${inv.id}`; viewInvoice(inv.id); });
}

/**
 * pay-create, then the one full-page navigation of the app: to the checked Tap URL. Also used by the
 * company owner for the platform's invoices (body.kind = 'platform', stage 6). onPaid runs when the
 * server says the invoice is already paid.
 */
export async function openTapPayment(body, btn, onPaid) {
  setBusy(btn, true, P.redirecting);
  try {
    const r = await ctx.functions('pay-create', body);
    if (r?.status === 'paid') { await onPaid(); return; }
    if (!r?.url || !payUrlAllowed(r.url)) throw new Error('pay_unavailable');
    location.assign(r.url);
  } catch (ex) {
    if (btn.isConnected) setBusy(btn, false);
    toast(errorText(ex?.code ? ex : 'pay_unavailable'), { danger: true });
  }
}

/** Only Tap's own https pages (or the in-app demo page in demo mode). */
function payUrlAllowed(url) {
  try {
    const u = new URL(url, location.href);
    if (ctx.demo() && u.origin === location.origin && u.hash.startsWith('#/pay/demo-tap')) return true;
    return u.protocol === 'https:' && (u.hostname === 'tap.company' || u.hostname.endsWith('.tap.company'));
  } catch {
    return false;
  }
}

// ----------------------------------------------------------- return page

function hashParam(name) {
  const q = location.hash.split('?')[1] || '';
  return new URLSearchParams(q).get(name);
}

const UUIDISH = /^[A-Za-z0-9-]{8,64}$/;

/** Back from Tap: «جاري تأكيد الدفع…», ask the server, poll every 3 s for up to 30 s. */
export function viewPayReturn() {
  const pid = hashParam('pid');
  // Tap adds ?tap_id=… to the redirect URL; we do not need it (the server knows the charge)
  if (location.search.includes('tap_id')) {
    try { history.replaceState(null, '', `${location.pathname}${location.search.replace(/[?&]tap_id=[^&#]*/, '').replace(/^&/, '?')}${location.hash}`); } catch { /* ignore */ }
  }
  if (!pid || !UUIDISH.test(pid)) { location.hash = '#/parent'; return; }
  const title = h('h1', { class: 'empty__title', tabindex: '-1' }, P.confirming);
  const text = h('p', { class: 'empty__text' }, P.confirmingBody);
  const iconWrap = h('span', { class: 'spinner', role: 'progressbar', 'aria-label': P.confirming });
  const box = h('div', { class: 'empty', 'aria-live': 'polite' }, iconWrap, title, text);
  const actions = h('div', { class: 'btn-stack' });
  render(h('main', { class: 'page', 'data-pay': 'return' }, h('div', { class: 'stack stack--lg' }, box, actions)));

  const started = Date.now();
  let stopped = false;
  let timer = null;
  ctx.onLeave(() => { stopped = true; clearTimeout(timer); });

  const show = (state, st) => {
    stopped = true;
    clearTimeout(timer);
    clear(actions);
    // stage 8: no payments tab; back to the child (subscription + receipts) or Home
    const back = h('a', { class: 'btn btn--secondary btn--block', href: st?.student_id ? `#/parent/child/${st.student_id}` : '#/parent' }, t.added.childSub.backHome);
    if (state === 'paid') {
      iconWrap.replaceWith(h('span', { class: 'empty__icon' }, icon('i-check')));
      title.textContent = P.paidTitle;
      text.textContent = fill(P.paidBody, { amount: formatAmount(st.amount_halalas), period: st.period });
      box.append(...[st.paid_at ? h('p', { class: 'text-subhead text-secondary' }, fill(P.paidOn, { date: formatDate(st.paid_at) })) : null,
        st.reference ? h('p', { class: 'text-subhead text-secondary' }, ...fillNodes(P.reference, { ref: ltr(st.reference) })) : null].filter(Boolean));
      actions.append(back);
    } else if (state === 'failed') {
      iconWrap.replaceWith(h('span', { class: 'empty__icon text-danger' }, icon('i-alert')));
      title.textContent = P.failedTitle;
      text.textContent = P.failedBody;
      const again = h('a', { class: 'btn btn--primary btn--block', href: `#/parent/invoice/${st.invoice_id}` }, P.tryAgain);
      actions.append(again, back);
    } else if (state === 'refund_due') {
      iconWrap.replaceWith(h('span', { class: 'empty__icon' }, icon('i-info')));
      title.textContent = t.added.payRefund.returnTitle;
      text.textContent = t.added.payRefund.returnBody;
      actions.append(back);
    } else if (state === 'canceled') {
      location.hash = `#/parent/invoice/${st.invoice_id}`;
      toast(P.cancelledByUser);
      return;
    } else {
      iconWrap.replaceWith(h('span', { class: 'empty__icon' }, icon('i-clock')));
      title.textContent = P.pendingTitle;
      text.textContent = P.pendingBody;
      actions.append(back);
    }
    title.focus({ preventScroll: true });
  };

  const decide = (st) => {
    if (st.status === 'captured' || st.invoice_status === 'paid') return show('paid', st), true;
    if (st.status === 'failed') return show('failed', st), true;
    if (st.status === 'canceled') return show('canceled', st), true;
    if (st.status === 'refund_due') return show('refund_due', st), true;
    return false;
  };

  const tick = async (first) => {
    if (stopped) return;
    try {
      // first: ask the server to check with Tap now (pay-status); then read our own row
      const st = first ? await ctx.functions('pay-status', { payment_id: pid }) : await ctx.rpc('my_payment', { p_payment: pid });
      if (decide(st)) return;
      if (!first && Date.now() - started > POLL_FOR_MS) { show('pending', st); return; }
    } catch (ex) {
      if (ex?.code === 'not_found' || ex?.code === 'not_allowed') { location.hash = '#/parent'; return; }
      if (ex?.code === 'session_expired') { ctx.renderFail(ex, () => viewPayReturn(), '#/parent'); return; }
      if (Date.now() - started > POLL_FOR_MS) { show('pending', {}); return; }
    }
    // after ~15 s ask pay-status once more (it re-fetches from Tap); otherwise read the DB row
    const again = Date.now() - started > 15_000 && Date.now() - started < 15_000 + POLL_MS;
    timer = setTimeout(() => tick(again), POLL_MS);
  };
  tick(true);
}

// ------------------------------------------------------- demo «Tap» page
/** DEMO ONLY: stands in for Tap's hosted page on the local preview. Nothing is charged. */
export function viewDemoTap() {
  if (!ctx.demo()) { location.hash = '#/parent'; return; }
  const pid = hashParam('pid');
  const go = (outcome) => async () => {
    await ctx.rpc('demo_tap_outcome', { p_payment: pid, p_outcome: outcome }).catch(() => {});
    location.hash = `#/pay/return?pid=${pid}`;
  };
  const btn = (label, kind, outcome) => {
    const b = h('button', { class: `btn ${kind} btn--block`, type: 'button' }, label);
    b.addEventListener('click', go(outcome));
    return b;
  };
  render(compactTopbar(X.demoTapTitle),
    h('main', { class: 'page', 'data-pay': 'demo-tap' }, h('div', { class: 'stack stack--lg' },
      h('div', { class: 'banner banner--warning', role: 'note' }, icon('i-info'),
        h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, X.demoTapBody))),
      h('div', { class: 'btn-stack' },
        btn(X.demoTapPay, 'btn--primary', 'captured'),
        btn(X.demoTapSlow, 'btn--secondary', 'slow'),
        btn(X.demoTapDecline, 'btn--secondary', 'failed'),
        btn(X.demoTapCancel, 'btn--plain', 'canceled')))));
}
