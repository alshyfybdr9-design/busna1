// DEMO ONLY (?demo=1): stage 5 messages, the write-only medical note and push subscriptions,
// answered locally with the same shapes and errors as supabase/migrations/20261231000300_messages_push_retention.sql.
// Made-up data; nothing leaves the browser.
const MIN = 60_000;
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const first = (name) => String(name || '').trim().split(/\s+/)[0] || null;
let n = 0;
const uid = (p) => `demo-${p}-${(++n).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** The same cleaning as app.message_text: no tags, no control/bidi characters, max 2000. */
function messageText(v, fail) {
  const s = String(v ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!s) fail('invalid_input');
  if (s.length > 2000) fail('message_too_long');
  return s;
}

export function buildChatWorld(company) {
  const msg = (side, mins, body, extra = {}) => ({ id: uid('m'), side, body, created_at: iso(-mins * MIN), read_at: null,
    student_id: null, student_name: null, sender_name: side === 'company' ? 'فهد القحطاني' : null, ...extra });
  const read = (m) => ({ ...m, read_at: m.created_at });
  return {
    company,
    conversations: [
      { id: 'demo-conv-1', guardian_id: 'demo-g1', guardian_name: 'محمد العتيبي', guardian_phone: '+966500000105', family: true,
        children: [{ id: 'demo-sara', name: 'سارة محمد العتيبي' }, { id: 'demo-omar', name: 'عمر محمد العتيبي' }], closed_at: null,
        messages: [
          read(msg('parent', 26 * 60, 'السلام عليكم، عمر عنده موعد بكرة الساعة 10، بآخذه من المدرسة بنفسي ولا يرجع مع الباص.',
            { student_id: 'demo-omar', student_name: 'عمر' })),
          read(msg('company', 25 * 60, 'وعليكم السلام، تمام. سجّلنا الملاحظة وبلّغنا السائق.')),
          read(msg('parent', 130, 'وقت رحلة الرجوع بيتغير الأسبوع الجاي؟')),
          msg('company', 50, 'لا، نفس الوقت. وإذا صار أي تغيير يوصلكم إشعار قبلها بيوم.'),
        ] },
      { id: 'demo-conv-2', guardian_id: 'demo-g7', guardian_name: 'هند الزهراني', guardian_phone: '+966551234001',
        children: [{ id: 'demo-st-3', name: 'ريم الزهراني' }], closed_at: null,
        messages: [msg('parent', 12, 'ريم بتغيب بكرة، وسجلت الغياب في التطبيق. شكراً لكم.', { student_id: 'demo-st-3', student_name: 'ريم' })] },
      { id: 'demo-conv-3', guardian_id: 'demo-g8', guardian_name: 'سعود المطيري', guardian_phone: '+966551234002',
        children: [{ id: 'demo-st-5', name: 'فيصل المطيري' }, { id: 'demo-st-6', name: 'نوف المطيري' }], closed_at: null,
        messages: [
          read(msg('parent', 3 * 24 * 60, 'ممكن نغيّر نقطة الركوب لبيت جدهم الأسبوع الجاي؟')),
          read(msg('company', 3 * 24 * 60 - 40, 'أكيد، أرسل لنا الموقع ونرتب مع السائق.', { sender_name: 'ريم العنزي' })),
        ] },
      { id: 'demo-conv-4', guardian_id: 'demo-g9', guardian_name: 'عبدالله الغامدي', guardian_phone: '+966551234003',
        children: [{ id: 'demo-st-8', name: 'لانا الغامدي' }], closed_at: iso(-9 * 24 * 60 * MIN),
        messages: [read(msg('parent', 10 * 24 * 60, 'تم الدفع، شكراً.')), read(msg('company', 10 * 24 * 60 - 30, 'وصل، شكراً لك.'))] },
    ],
    push: new Set(),
  };
}

/**
 * rpcs: parent side (my_conversations, my_conversation, send_message, submit_medical_note), company side
 * (owner_conversations, owner_conversation, send_company_message, set_conversation_closed), both
 * (mark_conversation_read) and push subscriptions.
 */
export function chatRpcs({ CW, fail, isFamily, children, companyMember }) {
  const msgJson = (m, viewer) => ({
    id: m.id, side: m.side, mine: m.side === viewer, body: m.body, created_at: m.created_at, read: !!m.read_at,
    student_id: m.student_id, student_name: m.student_name, sender_name: viewer === 'company' ? m.sender_name : null,
  });
  const lastOf = (c) => c.messages[c.messages.length - 1] || null;
  const unreadFor = (c, viewer) => c.messages.filter((m) => m.side !== viewer && !m.read_at).length;
  const famConv = () => CW().conversations.find((c) => c.family);
  const parentCompany = (p_company) => {
    if (!isFamily() || p_company !== CW().company.id) fail('not_found');
    return famConv();
  };
  const convFor = (id) => {
    companyMember();
    return CW().conversations.find((c) => c.id === id) || fail('not_found');
  };
  const markRead = (c, viewer) => c.messages.forEach((m) => { if (m.side !== viewer && !m.read_at) m.read_at = iso(0); });

  return {
    my_conversations() {
      if (!isFamily()) return [];
      const c = famConv();
      const last = lastOf(c);
      return [{ company_id: CW().company.id, company_name: CW().company.name, company_phone: '+966500000101',
        conversation_id: c.id, closed: !!c.closed_at, unread: unreadFor(c, 'parent'),
        last_message: last ? { body: last.body.slice(0, 120), side: last.side, created_at: last.created_at } : null }];
    },
    my_conversation({ p_company }) {
      const c = parentCompany(p_company);
      return { company_id: CW().company.id, company_name: CW().company.name, company_phone: '+966500000101',
        conversation_id: c.id, closed: !!c.closed_at,
        children: children().map((k) => ({ id: k.id, name: first(k.full_name) })),
        messages: c.messages.slice(-200).map((m) => msgJson(m, 'parent')) };
    },
    send_message({ p_company, p_body, p_student = null }) {
      const c = parentCompany(p_company);
      if (c.closed_at) fail('conversation_closed');
      const body = messageText(p_body, fail);
      const kid = p_student ? children().find((k) => k.id === p_student) || fail('not_found') : null;
      const m = { id: uid('m'), side: 'parent', body, created_at: iso(0), read_at: null,
        student_id: kid?.id || null, student_name: kid ? first(kid.full_name) : null, sender_name: null };
      c.messages.push(m);
      return msgJson(m, 'parent');
    },
    mark_conversation_read({ p_conversation }) {
      const c = CW().conversations.find((x) => x.id === p_conversation) || fail('not_found');
      if (c.family && isFamily()) {
        const n0 = c.messages.filter((m) => m.side !== 'parent' && !m.read_at).length;
        markRead(c, 'parent');
        return n0;
      }
      companyMember();
      const n0 = c.messages.filter((m) => m.side !== 'company' && !m.read_at).length;
      markRead(c, 'company');
      return n0;
    },
    owner_conversations({ p_company, p_filter = 'all' }) {
      const me = companyMember();
      if (p_company !== CW().company.id) fail('not_found');
      const all = CW().conversations.map((c) => ({
        id: c.id, guardian_id: c.guardian_id, guardian_name: c.guardian_name, guardian_phone: c.guardian_phone,
        children: c.children.map((k) => first(k.name)), unread: unreadFor(c, 'company'), closed: !!c.closed_at,
        last_message_at: lastOf(c)?.created_at,
        last_message: lastOf(c) ? { body: lastOf(c).body.slice(0, 120), side: lastOf(c).side, created_at: lastOf(c).created_at } : null,
      })).sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));
      const conversations = all.filter((c) => (p_filter === 'unread' ? c.unread > 0 : p_filter === 'closed' ? c.closed : true));
      return { company: { id: CW().company.id, name: CW().company.name }, my_role: me.role,
        unread_total: all.reduce((k, c) => k + c.unread, 0), conversations };
    },
    owner_conversation({ p_conversation }) {
      const me = companyMember();
      const c = convFor(p_conversation);
      return { id: c.id, company_id: CW().company.id, guardian_id: c.guardian_id, guardian_name: c.guardian_name,
        guardian_phone: c.guardian_phone, closed: !!c.closed_at, closed_at: c.closed_at, my_role: me.role,
        children: c.children.map((k) => ({ id: k.id, name: k.name })),
        messages: c.messages.slice(-200).map((m) => msgJson(m, 'company')) };
    },
    send_company_message({ p_conversation, p_body }) {
      const me = companyMember();
      const c = convFor(p_conversation);
      const body = messageText(p_body, fail);
      markRead(c, 'company');
      const m = { id: uid('m'), side: 'company', body, created_at: iso(0), read_at: null, student_id: null, student_name: null,
        sender_name: me.full_name };
      c.messages.push(m);
      return msgJson(m, 'company');
    },
    set_conversation_closed({ p_conversation, p_closed }) {
      const me = companyMember();
      const c = convFor(p_conversation);
      if (me.role !== 'owner') fail('not_found');
      c.closed_at = p_closed ? iso(0) : null;
      return { id: c.id, closed: !!c.closed_at };
    },
    // F-2: write-only. Never returns the note.
    submit_medical_note({ p_student, p_text }) {
      const kid = children().find((k) => k.id === p_student) || fail('not_found');
      const text = String(p_text ?? '').trim();
      if (text.length > 1000) fail('invalid_input');
      if (!kid.medical_consent) fail('consent_required');
      kid.has_medical_note = !!text;
      return { ok: true, has_note: !!text };
    },
    save_push_subscription({ p_endpoint }) {
      if (!/^https:\/\//.test(String(p_endpoint || ''))) fail('invalid_input');
      CW().push.add(p_endpoint);
      return { ok: true, companies: 1 };
    },
    remove_push_subscription({ p_endpoint }) { return CW().push.delete(p_endpoint) ? 1 : 0; },
    my_push_status({ p_endpoint }) { return { registered: CW().push.has(p_endpoint) }; },
  };
}
