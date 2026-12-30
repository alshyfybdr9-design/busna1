// push-send: claims due notifications (public.notify_due, service_role) and delivers them as Web Push.
// The payload is minimal (R-44): a title and body in the app's words, the child's FIRST name only, a
// deep link into the app and a tag. Never medical data, receiver names, phone numbers or message text.
// Strings mirror web/js/copy.js (t.notifications.*, t.added.*); tests/db/14-push-send checks they match.
import { sendPush, type PushSubscription, type VapidKeys } from './webpush.ts';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type PushDeps = {
  fetch: Fetch;                                                          // push services only
  serviceRpc: (fn: string, args: Record<string, unknown>) => Promise<any>;
  vapid: VapidKeys;
  cronSecret: string;                                                    // Bearer the pg_cron job sends
  log?: (event: string, data?: Record<string, unknown>) => void;         // counts only
  concurrency?: number;
};

export type DueNotification = {
  id: string; kind: string; created_at: string; company_id: string; student_id: string | null;
  student_first_name: string | null; company_name: string | null; data: Record<string, any>;
  subscriptions: PushSubscription[];
};

export type PushPayload = { title: string; body: string; url: string; tag: string };

// ------------------------------------------------------------------ copy (mirror of copy.js) ---
export const PUSH_COPY = {
  tripMorning: 'رحلة الذهاب',
  tripReturn: 'رحلة العودة',
  busNear: { title: 'الباص قريب منكم', body: 'جهّزوا {name}، الباص قرّب يوصل.' },
  boarded: { title: '{name} في الباص', body: 'تم تسجيل الركوب الساعة {time} · {trip}.' },
  droppedSchool: { title: 'نزول {name} في المدرسة', body: 'تم تسجيل النزول الساعة {time}.' },
  handedOver: { title: 'تم تسليم {name}' },
  didNotBoard: { title: 'ما تم تسجيل ركوب {name}', body: 'مر الباص على محطتكم الساعة {time}. إذا عندك سؤال تواصل مع الشركة.' },
  didNotBoardSchool: { title: 'ما تم تسجيل ركوب {name} من المدرسة', body: 'تحرك الباص من المدرسة الساعة {time}. تواصل مع الشركة أو المدرسة للتأكد.' },
  noReceiver: { title: '{name} مع طاقم الباص', body: 'ما كان فيه أحد يستلم عند المحطة. تواصل مع الشركة عشان تتفقون على الاستلام.' },
  announcement: { title: 'إعلان من {company}' },
  invoiceIssued: { title: 'فاتورة جديدة', body: 'فاتورة {period} بمبلغ {amount} ر.س. آخر موعد {date}.' },
  paymentConfirmed: { title: 'تم الدفع', body: 'تأكد دفع {amount} ر.س لفاتورة {period}. شكرًا لك.' },
  paymentFailed: { title: 'ما تم الدفع', body: 'ما تأكد دفع فاتورة {period}. تقدر تحاول مرة ثانية من المدفوعات.' },
  newMessage: { title: 'رسالة من {company}' },
  resolved: {
    title: 'تحديث عن {name}',
    returned_to_school: 'رجّعت الشركة {name} للمدرسة الساعة {time}. تواصل مع الشركة للاستلام.',
    returned_to_office: 'رجّعت الشركة {name} لمكتب الشركة الساعة {time}. تواصل مع الشركة للاستلام.',
    handed_to_guardian_at_office: 'تم تسليم {name} في مكتب الشركة الساعة {time}.',
  },
  tripCanceled: {
    title: 'انلغت {trip}',
    body: 'ألغت الشركة {trip} يوم {day} لـ{name}.',
    bodyReason: 'ألغت الشركة {trip} يوم {day} لـ{name}. السبب: {reason}',
  },
  // t.added.push (push-only wording)
  push: {
    handedOverBody: 'تم التسليم الساعة {time}.',
    messageBody: 'افتح باصنا عشان تقرأ الرسالة.',
    messageCompanyTitle: 'رسالة جديدة من ولي أمر',
    messageCompanyBody: 'افتح المحادثات عشان تقرأها وترد.',
    fallbackTitle: 'باصنا',
    fallbackBody: 'عندك تحديث جديد.',
  },
};

const LOCALE = 'ar-SA-u-ca-gregory-nu-latn';
const TZ = 'Asia/Riyadh';
const timeFmt = new Intl.DateTimeFormat(LOCALE, { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat(LOCALE, { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
const shortDateFmt = new Intl.DateTimeFormat(LOCALE, { timeZone: TZ, day: 'numeric', month: 'short' });
const amountFmt = new Intl.NumberFormat('ar-SA-u-nu-latn', { maximumFractionDigits: 2 });

function toDate(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T12:00:00+03:00`) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
const fmt = (f: Intl.DateTimeFormat, v: unknown) => { const d = toDate(v); return d ? f.format(d) : ''; };

export function fill(str: string, vars: Record<string, unknown>): string {
  return str.replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? v : null);
// one line, no control characters, at most n characters
function clip(v: unknown, n: number): string {
  const s = String(v ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** The push payload for one due notification (pure; tested in Node). */
export function buildPayload(n: DueNotification): PushPayload {
  const C = PUSH_COPY;
  const d = n.data || {};
  const name = clip(n.student_first_name, 30);
  const company = clip(n.company_name, 60);
  const time = fmt(timeFmt, d.at || n.created_at);
  const trip = d.direction === 'to_home' ? C.tripReturn : C.tripMorning;
  const student = id(n.student_id);
  const child = student ? `#/parent/child/${student}` : '#/parent';
  const tag = `${n.kind}:${student || n.id}`;
  let title = '';
  let body = '';
  let url = '#/parent/notifications';
  switch (n.kind) {
    case 'near':
      title = C.busNear.title; body = fill(C.busNear.body, { name }); url = student ? `#/parent/track/${student}` : '#/parent'; break;
    case 'boarded':
      title = fill(C.boarded.title, { name }); body = fill(C.boarded.body, { time, trip }); url = child; break;
    case 'dropped':
      if (d.direction === 'to_home') { title = fill(C.handedOver.title, { name }); body = fill(C.push.handedOverBody, { time }); }
      else { title = fill(C.droppedSchool.title, { name }); body = fill(C.droppedSchool.body, { time }); }
      url = child; break;
    case 'not_boarded': {
      const x = d.direction === 'to_home' ? C.didNotBoardSchool : C.didNotBoard;
      title = fill(x.title, { name }); body = fill(x.body, { time }); url = child; break;
    }
    case 'no_receiver':
      title = fill(C.noReceiver.title, { name }); body = C.noReceiver.body; url = child; break;
    case 'resolved': {
      const r = C.resolved as Record<string, string>;
      title = fill(r.title, { name }); body = fill(r[d.resolution] || r.returned_to_office, { name, time }); url = child; break;
    }
    case 'trip_canceled': {
      const v = { trip, name, day: fmt(dateFmt, d.day), reason: clip(d.reason, 80) };
      title = fill(C.tripCanceled.title, v); body = fill(v.reason ? C.tripCanceled.bodyReason : C.tripCanceled.body, v); url = child; break;
    }
    case 'announcement':
      title = fill(C.announcement.title, { company }); body = clip(d.text, 140); break;
    case 'invoice_issued':
      title = C.invoiceIssued.title;
      body = fill(C.invoiceIssued.body, { period: clip(d.period, 30), amount: amountFmt.format((Number(d.amount_halalas) || 0) / 100), date: fmt(shortDateFmt, d.due_on) || '—' });
      url = id(d.invoice_id) ? `#/parent/invoice/${d.invoice_id}` : '#/parent/payments'; break;
    case 'payment_confirmed':
      title = C.paymentConfirmed.title;
      body = fill(C.paymentConfirmed.body, { period: clip(d.period, 30), amount: amountFmt.format((Number(d.amount_halalas) || 0) / 100) });
      url = id(d.invoice_id) ? `#/parent/invoice/${d.invoice_id}` : '#/parent/payments'; break;
    case 'payment_failed':
      title = C.paymentFailed.title; body = fill(C.paymentFailed.body, { period: clip(d.period, 30) });
      url = id(d.invoice_id) ? `#/parent/invoice/${d.invoice_id}` : '#/parent/payments'; break;
    case 'message':
      if (d.side === 'parent') {
        title = C.push.messageCompanyTitle; body = C.push.messageCompanyBody;
        url = id(d.conversation_id) ? `#/company/chats/${d.conversation_id}` : '#/company/chats';
      } else {
        title = fill(C.newMessage.title, { company }); body = C.push.messageBody;
        url = id(n.company_id) ? `#/parent/messages/${n.company_id}` : '#/parent/messages';
      }
      return { title, body, url, tag: `message:${id(d.conversation_id) || n.id}` };
    case 'corrected': // crew corrected a record after the undo window: open the child (no status on the lock screen)
      title = C.push.fallbackTitle; body = C.push.fallbackBody; url = child; break;
    case 'child_added':
      title = C.push.fallbackTitle; body = C.push.fallbackBody; url = '#/parent'; break;
    case 'owner_invited': // the platform invited another owner of this company (security P6-1)
      title = C.push.fallbackTitle; body = C.push.fallbackBody; url = '#/company/settings'; break;
    default:
      title = C.push.fallbackTitle; body = C.push.fallbackBody;
  }
  return { title, body, url, tag };
}

const URGENT = new Set(['near', 'not_boarded', 'no_receiver']);

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

function sameSecret(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

/** POST from pg_cron (Authorization: Bearer <CRON_SECRET>). Returns counts only. */
export async function handlePushSend(req: Request, deps: PushDeps): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const auth = req.headers.get('authorization') || '';
  if (!sameSecret(auth.replace(/^Bearer\s+/i, ''), deps.cronSecret)) return json(401, { error: 'unauthorized' });

  const stats = { notifications: 0, sent: 0, failed: 0, removed: 0 };
  let due: DueNotification[];
  try {
    due = (await deps.serviceRpc('notify_due', { p_limit: 200 })) || [];
  } catch {
    deps.log?.('push.claim_failed');
    return json(502, { error: 'server' });
  }
  stats.notifications = due.length;
  const jobs: Array<() => Promise<void>> = [];
  const gone = new Set<string>();
  for (const n of due) {
    const payload = buildPayload(n);
    const opts = { ttl: URGENT.has(n.kind) ? 900 : 4 * 3600, urgency: (URGENT.has(n.kind) ? 'high' : 'normal') as 'high' | 'normal' };
    for (const sub of n.subscriptions || []) {
      jobs.push(async () => {
        if (gone.has(sub.endpoint)) return;
        try {
          const r = await sendPush(deps.fetch, sub, payload, deps.vapid, opts);
          if (r.gone) gone.add(sub.endpoint);
          else if (r.status >= 200 && r.status < 300) stats.sent++;
          else stats.failed++;
        } catch {
          stats.failed++;
        }
      });
    }
  }
  const limit = Math.max(1, deps.concurrency || 10);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    while (next < jobs.length) await jobs[next++]();
  }));
  for (const endpoint of gone) {
    try { stats.removed += await deps.serviceRpc('push_remove_endpoint', { p_endpoint: endpoint }); } catch { /* next run */ }
  }
  deps.log?.('push.run', stats);
  return json(200, stats);
}
