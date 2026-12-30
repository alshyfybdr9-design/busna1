// Messages parent ↔ company (docs/ux.md §4.17, §9.2; docs/security.md R-56, R-57, R-95, F-2).
// Plain text only: every message is inserted as text nodes (never HTML) and links stay text.
// No read receipts, no attachments. "Live" = polling every 10 s while a thread is open; Supabase
// Realtime on public.messages is a later option (RLS already limits rows to the reader).
//
// Shared pieces (bubbles, composer) + the parent screens. The owner's «المحادثات» tab is in owner.js.
import { t, fill, newMessages } from './copy.js';
import { h, clear, formatTime, formatDate, riyadhToday } from './util.js';
import {
  icon, toast, errorText, setBusy, compactTopbar, largeTopbar, render, errorCard, emptyState, listGroup, listRow,
  skeletonCard,
} from './ui.js';

const M = t.parent.messages;
const X = t.added.messages;
export const CHAT_POLL_MS = 10_000;
export const MAX_LEN = 2000;
const COUNTER_FROM = 1800;

let ctx = null;   // { rpc, tabbar, paintBadge, onLeave, every, renderFail, setMsgUnread }
export function initChat(c) { ctx = c; }

// ------------------------------------------------------------------ pieces

function dayLabel(iso) {
  return riyadhToday(new Date(iso)) === riyadhToday() ? t.parent.notifications.today : formatDate(iso);
}

/** Message text as text nodes; newlines kept as <br>. Never HTML; links are plain text (R-95). */
function bodyNodes(text) {
  const out = [];
  String(text || '').split('\n').forEach((line, i) => { if (i) out.push(h('br')); out.push(line); });
  return out;
}

/**
 * One message. Mine on the end side (left in RTL, blue bubble), theirs on the start side (right in RTL,
 * grey bubble). The CSS (design.md "Messages (stage 5)") places them; the DOM order does not matter.
 */
export function bubble(m, { pending = false, failed = false, onRetry = null } = {}) {
  const mine = !!m.mine;
  const when = failed ? M.failed : pending ? M.sending : formatTime(m.created_at);
  const meta = [m.student_name ? fill(X.aboutChild, { name: m.student_name }) : null, m.sender_name, when].filter(Boolean).join(' · ');
  const card = h('div', {
    class: `chat__bubble card stack stack--xs${mine ? ' chat__bubble--mine badge--primary' : ''}`,
    dataset: { id: m.id || '' },
  },
  h('p', { class: 'chat__text text-body', dir: 'auto' }, ...bodyNodes(m.body)),
  failed && onRetry
    ? h('button', { class: 'btn btn--plain btn--sm chat__meta', type: 'button', onclick: onRetry }, icon('i-refresh'), h('span', {}, meta))
    : h('p', { class: `chat__meta text-caption${mine ? '' : ' text-secondary'}` }, meta));
  const spacer = h('span', { class: 'grow', 'aria-hidden': 'true' });
  return h('div', { class: `chat__msg row${mine ? ' chat__msg--mine' : ''}`, role: 'listitem' }, ...(mine ? [card, spacer] : [spacer, card]));
}

/** The thread: day separators + bubbles. */
export function bubbleList(messages) {
  const list = h('div', { class: 'chat stack stack--sm', role: 'list', 'aria-live': 'polite' });
  let day = null;
  for (const m of messages) {
    const d = riyadhToday(new Date(m.created_at));
    if (d !== day) {
      day = d;
      list.append(h('div', { class: 'chat__day text-footnote text-secondary text-center', role: 'listitem' }, dayLabel(m.created_at)));
    }
    list.append(bubble(m));
  }
  return list;
}

/**
 * Composer: multiline input + send. Counter from 1800 characters; over 2000 → tooLong, no send.
 * Offline or blocked → disabled with the reason. onSend(text) resolves or throws.
 */
export function composer({ placeholder = M.inputPlaceholder, onSend, note = null, extra = null }) {
  // one line that grows with the text (up to ~5 lines); the send button sits beside it
  const input = h('textarea', { class: 'input composer__input', rows: '1', placeholder, 'aria-label': placeholder, dir: 'auto' });
  const send = h('button', { class: 'btn btn--primary btn--sm composer__send', type: 'button' }, M.send);
  const grow = () => {
    input.style.removeProperty('height');
    if (input.scrollHeight > input.clientHeight) input.style.setProperty('height', `${Math.min(input.scrollHeight + 2, 150)}px`);
  };
  const counter = h('p', { class: 'field__hint composer__counter', 'aria-live': 'polite', hidden: true });
  const reason = h('p', { class: 'action-bar__note composer__reason', role: 'status', hidden: true });
  let blockedText = null;
  let busy = false;
  const paint = () => {
    const n = input.value.length;
    counter.hidden = n < COUNTER_FROM;
    counter.textContent = n > MAX_LEN ? M.tooLong : fill(X.counter, { n });
    counter.classList.toggle('text-danger', n > MAX_LEN);
    const why = blockedText || (navigator.onLine ? null : t.errors.offlineAction);
    reason.hidden = !why;
    reason.textContent = why || '';
    input.disabled = !!blockedText || !navigator.onLine;
    if (!busy) send.disabled = input.disabled || !input.value.trim() || n > MAX_LEN;
  };
  const doSend = async () => {
    const text = input.value.trim();
    if (busy || !text || text.length > MAX_LEN || send.disabled) return;
    busy = true;
    setBusy(send, true, M.sending);
    input.value = '';
    grow();
    try {
      await onSend(text);
    } catch (ex) {
      if (!input.value) input.value = text;   // keep what they wrote
      toast(errorText(ex), { danger: true });
    } finally {
      busy = false;
      setBusy(send, false);
      paint();
    }
  };
  input.addEventListener('input', () => { paint(); grow(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doSend(); } });
  send.addEventListener('click', doSend);
  window.addEventListener('online', paint);
  window.addEventListener('offline', paint);
  const el = h('div', { class: 'composer stack stack--sm' },
    extra,
    h('div', { class: 'composer__field row' }, h('div', { class: 'grow' }, input), send),
    counter,
    note, reason);
  paint();
  return {
    el,
    input,
    setBlocked(text) { blockedText = text || null; paint(); },
    dispose() { window.removeEventListener('online', paint); window.removeEventListener('offline', paint); },
  };
}

/** Keeps the page padding in step with a fixed bottom bar whose height changes (design: action-bar). */
function trackBar(bar) {
  if (!('ResizeObserver' in window)) { document.body.classList.add('has-action-bar--2'); return () => {}; }
  const ro = new ResizeObserver(() => document.body.style.setProperty('--action-bar-space', `${Math.ceil(bar.offsetHeight)}px`));
  ro.observe(bar);
  return () => { ro.disconnect(); document.body.style.removeProperty('--action-bar-space'); };
}

const sameThread = (a, b) => a.length === b.length && a.every((m, i) => m.id === b[i].id);
const atBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
const toBottom = () => window.scrollTo(0, document.documentElement.scrollHeight);

// ----------------------------------------------------------------- parent

/** «الرسائل» tab: one row per company the parent's children ride with. */
export async function viewMessages() {
  const content = h('div', { class: 'stack stack--lg', 'aria-busy': 'true' }, skeletonCard());
  render(largeTopbar(M.title), h('main', { class: 'page' }, content), ctx.tabbar('messages'));
  ctx.paintBadge();
  const load = async () => {
    try {
      const list = await ctx.rpc('my_conversations');
      content.removeAttribute('aria-busy');
      clear(content);
      ctx.setMsgUnread(list.reduce((n, c) => n + (c.unread || 0), 0));
      if (!list.length) {
        content.append(emptyState({ iconName: 'i-chat', title: M.empty, text: M.emptyBody }));
        return;
      }
      content.append(listGroup({
        rows: list.map((c) => {
          const last = c.last_message;
          const sub = last
            ? fill(last.side === 'parent' ? X.lastFromMe : X.lastFromCompany, { company: c.company_name, text: last.body.split('\n')[0] })
            : M.emptyBody;
          return listRow({
            href: `#/parent/messages/${c.company_id}`, iconName: 'i-chat', tall: true,
            title: c.company_name, rowClass: c.unread ? 'list-row--unread' : '', subtitle: sub,
            value: c.unread
              ? h('span', { class: 'badge badge--primary', 'aria-label': newMessages(c.unread) }, String(Math.min(c.unread, 99)))
              : (last ? h('time', { datetime: last.created_at, class: 'text-footnote' }, formatTime(last.created_at)) : null),
          });
        }),
        footer: X.healthWarning,
      }));
    } catch (ex) {
      content.removeAttribute('aria-busy');
      clear(content).append(errorCard(ex, load));
    }
  };
  await load();
  ctx.every(CHAT_POLL_MS * 3, load);
}

/** The thread with one company. `about` = a child id to tag the next message with (from the child screen). */
export async function viewThread(companyId, about = null) {
  render(compactTopbar(M.title, { back: '#/parent/messages' }), h('main', { class: 'page' }, skeletonCard()));
  let data;
  try {
    data = await ctx.rpc('my_conversation', { p_company: companyId });
  } catch (ex) {
    return ctx.renderFail(ex, () => viewThread(companyId, about), '#/parent/messages');
  }
  let messages = data.messages;
  let aboutId = data.children.some((c) => c.id === about) ? about : null;

  const call = data.company_phone
    ? h('a', { class: 'topbar__btn', href: `tel:${data.company_phone}`, 'aria-label': M.callCompany }, icon('i-phone'))
    : null;
  const thread = h('div', { class: 'chat-thread' });
  const paintThread = () => {
    clear(thread).append(messages.length
      ? bubbleList(messages)
      : emptyState({ iconName: 'i-chat', title: M.empty, text: M.emptyBody }));
  };
  paintThread();

  const select = data.children.length > 0
    ? h('select', { class: 'select select--sm grow', 'aria-label': X.about },
      h('option', { value: '' }, X.aboutNone),
      ...data.children.map((c) => h('option', { value: c.id, selected: c.id === aboutId }, fill(X.aboutChild, { name: c.name }))))
    : null;
  select?.addEventListener('change', () => { aboutId = select.value || null; });

  const box = composer({
    extra: select,
    note: h('p', { class: 'action-bar__note composer__note' }, X.healthWarning),
    onSend: async (text) => {
      const temp = { id: `tmp-${Date.now()}`, mine: true, body: text, created_at: new Date().toISOString(),
        student_name: aboutId ? data.children.find((c) => c.id === aboutId)?.name : null };
      let list = thread.querySelector('.chat');
      if (!list) { clear(thread); list = thread.appendChild(h('div', { class: 'chat stack stack--sm', role: 'list', 'aria-live': 'polite' })); }
      const node = bubble(temp, { pending: true });
      list.append(node);
      toBottom();
      try {
        const m = await ctx.rpc('send_message', { p_company: companyId, p_body: text, p_student: aboutId });
        messages = [...messages, m];
        node.replaceWith(bubble(m));
      } catch (ex) {
        const retry = () => { box.input.value = text; box.input.dispatchEvent(new Event('input')); box.input.focus(); failedNode.remove(); };
        const failedNode = bubble(temp, { failed: true, onRetry: retry });
        node.replaceWith(failedNode);
        if (ex?.code === 'conversation_closed') box.setBlocked(M.blocked);
        throw ex;
      }
    },
  });
  if (data.closed) box.setBlocked(M.blocked);
  const bar = h('div', { class: 'action-bar' }, h('div', { class: 'action-bar__inner' }, box.el));

  render(
    compactTopbar(data.company_name, { back: '#/parent/messages', trail: call ? [call] : [] }),
    h('main', { class: 'page', 'data-chat': 'parent' },
      h('div', { class: 'stack stack--md' },
        h('div', { class: 'banner banner--info', role: 'note' }, icon('i-phone'),
          h('div', { class: 'banner__body' }, h('p', { class: 'banner__text' }, M.urgentNote))),
        thread)),
    bar);
  const stopBar = trackBar(bar);
  ctx.onLeave(() => { stopBar(); box.dispose(); });
  requestAnimationFrame(toBottom);

  const markRead = async () => {
    if (!data.conversation_id || !messages.some((m) => !m.mine && !m.read)) return;
    try {
      await ctx.rpc('mark_conversation_read', { p_conversation: data.conversation_id });
      messages = messages.map((m) => (m.mine ? m : { ...m, read: true }));
    } catch { /* next poll */ }
  };
  await markRead();

  ctx.every(CHAT_POLL_MS, async () => {
    try {
      const fresh = await ctx.rpc('my_conversation', { p_company: companyId });
      data = { ...data, conversation_id: fresh.conversation_id, closed: fresh.closed };
      box.setBlocked(fresh.closed ? M.blocked : null);
      if (thread.querySelector('[data-id^="tmp-"]')) return;   // a send is on its way
      if (!sameThread(messages, fresh.messages)) {
        const end = atBottom();
        messages = fresh.messages;
        paintThread();
        if (end) toBottom();
      }
      await markRead();
    } catch { /* offline: keep what we have */ }
  });
}
