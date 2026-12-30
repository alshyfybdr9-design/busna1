// Stage 7: the generated isolation matrix (docs/isolation-report.md).
//
// Everything is enumerated from the catalog, so a new table or function is covered automatically:
//   * every table/view in `public`, read by every role with `select *`;
//   * every function in `public` that `authenticated` may execute, called by every role with arguments
//     built from pg_proc (uuid arguments point at the VICTIM's rows: the other company, or the other
//     family in the same company).
// For each call we assert:
//   1. no leak: the output contains none of the victim's row ids, names, phones, coordinates, medical
//      text or message text (unique markers are written into the victim's rows first);
//   2. no write: a checksum of every victim row is unchanged after the call;
//   3. no existence oracle: the answer with the victim's ids equals the answer with random ids.
// A function not classified in AUDIENCE, or a uuid argument name the builder does not know, fails the
// test, so new functions must be reviewed here before they pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tx, actAs, asAdmin, dbReachable, uuid } from './helpers.mjs';
import { twoCompanies, newUser } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable', timeout: 600000 }, fn);

// ------------------------------------------------------------------ classification (review each new one)
// guardian = parent of a child; crew = driver/attendant; manager = owner or staff; owner = owner only;
// platform = platform admin; self = any signed-in user, about their own account only.
const AUDIENCE = {
  accept_policy: 'self', my_session: 'self', set_my_profile: 'self', my_notifications: 'self', mark_notifications_read: 'self',
  my_push_status: 'self', save_push_subscription: 'self', remove_push_subscription: 'self',
  my_staff_invites: 'self', accept_staff_invite: 'self', decline_staff_invite: 'self', preview_invite: 'self', claim_invite: 'self',
  my_children: 'guardian', track_child: 'guardian', child_history: 'guardian', child_month_history: 'guardian',
  report_absence: 'guardian', cancel_absence: 'guardian', add_authorized_receiver: 'guardian', remove_authorized_receiver: 'guardian',
  set_location_sharing: 'guardian', set_medical_consent: 'guardian', submit_medical_note: 'guardian',
  my_invoices: 'guardian', my_invoice: 'guardian', create_payment: 'guardian', my_payment: 'guardian', pay_status_check: 'guardian',
  my_conversations: 'guardian', my_conversation: 'guardian', send_message: 'guardian', mark_conversation_read: 'guardian',
  my_trips_today: 'crew', start_trip: 'crew', record_board: 'crew', record_drop: 'crew', mark_not_boarded: 'crew',
  report_handover_problem: 'crew', end_trip: 'crew', push_position: 'crew', raise_emergency: 'crew', sync_trip_events: 'crew',
  undo_trip_event: 'crew', trip_roster: 'crew', student_medical: 'crew',
  owner_overview: 'manager', owner_setup: 'manager', owner_students: 'manager', owner_student: 'manager', owner_trips: 'manager',
  owner_trip: 'manager', owner_announcements: 'manager', owner_invoice: 'manager', owner_payments: 'manager',
  owner_conversations: 'manager', owner_conversation: 'manager', send_company_message: 'manager',
  ack_alert: 'manager', resolve_alert: 'manager', resolve_blocked_trip: 'manager', approve_student: 'manager', assign_student: 'manager',
  assign_trip: 'manager', cancel_trip: 'manager', create_day_trips: 'manager', create_invite: 'manager', revoke_invite: 'manager',
  post_announcement: 'manager', save_student: 'manager', set_student_status: 'manager', save_school: 'manager', delete_school: 'manager',
  save_bus: 'manager', set_bus_active: 'manager', save_route: 'manager', save_route_stops: 'manager', set_route_active: 'manager',
  save_holiday: 'manager', delete_holiday: 'manager', issue_invoices: 'manager', company_subscription: 'manager',
  set_student_medical_note: 'manager',
  owner_report: 'owner', invite_staff: 'owner', revoke_staff_invite: 'owner', set_member_active: 'owner', save_company_settings: 'owner',
  save_fee_plan: 'owner', set_fee_plan_active: 'owner', discount_invoice: 'owner', cancel_invoice: 'owner',
  mark_invoice_refunded: 'owner', mark_payment_refunded: 'owner', set_conversation_closed: 'owner',
  create_platform_payment: 'owner', my_platform_payment: 'owner', platform_pay_status_check: 'owner',
  platform_plans: 'platform', platform_save_plan: 'platform', platform_set_plan_active: 'platform', platform_companies: 'platform',
  platform_company: 'platform', platform_create_company: 'platform', platform_update_company: 'platform',
  platform_invite_owner: 'platform', platform_set_company_status: 'platform', platform_subscriptions: 'platform',
  platform_set_subscription: 'platform', platform_cancel_subscription: 'platform', platform_issue_invoice: 'platform',
  platform_cancel_invoice: 'platform', platform_invoices: 'platform', platform_log: 'platform',
  // UX §16 (stage 7)
  correct_trip_record: 'crew', request_data_export: 'self', request_account_deletion: 'self', cancel_data_request: 'self',
  my_data_requests: 'self', platform_contact: 'self',
  platform_data_requests: 'platform', platform_complete_data_request: 'platform', platform_set_contact: 'platform',
  // stage 8 (owner review): per-child subscriptions, revenue, company student cap. Child requests were removed.
  my_subscriptions: 'guardian', child_packages: 'guardian', subscribe_child: 'guardian',
  owner_revenue: 'manager', owner_subscriptions: 'manager', company_student_cap: 'manager',
  set_student_cap: 'owner',
  // stage 9: charts (counts and sums only)
  owner_charts: 'manager', platform_charts: 'platform',
};
// Functions whose PURPOSE is to add a row to a company the caller does not belong to yet (a parent asking a
// company to take their child). Their limits are tested in 19-stage7-ux; here they are only checked for leaks.
const CROSS_COMPANY_BY_DESIGN = new Set([]); // child requests were removed in stage 8
// announced by the Code team, may not exist yet in the migrations; once they exist they are checked like the rest
const PLANNED = new Set(['correct_trip_record', 'request_data_export', 'request_account_deletion', 'cancel_data_request',
  'my_data_requests', 'platform_contact',
  'platform_data_requests', 'platform_complete_data_request', 'platform_set_contact']);

// uuid argument name -> table the victim's id is taken from ('user:<role>' = a victim user id, 'fresh' = new uuid)
const UUID_ARG = {
  p_company: 'companies', p_student: 'students', p_trip: 'trips', p_invoice: 'fee_invoices', p_payment: 'payments',
  p_conversation: 'conversations', p_bus: 'buses', p_route: 'routes', p_stop: 'route_stops', p_school: 'schools',
  p_member: 'memberships', p_invite: 'student_invites', p_guardian: 'guardians', p_guardian_id: 'guardians',
  p_receiver: 'authorized_receivers', p_receiver_id: 'authorized_receivers', p_absence: 'absences', p_holiday: 'holidays',
  p_alert: 'alerts', p_plan: 'fee_plans', p_target: 'routes', p_driver: 'user:driver', p_attendant: 'user:attendant',
  p_client_event_id: 'fresh', p_ids: 'notifications', p_request: 'data_requests',
};
const uuidTable = (fn, arg) => {
  if (/platform/.test(fn) && arg === 'p_invoice') return 'platform_invoices';
  if (/platform/.test(fn) && arg === 'p_payment') return 'platform_payments';
  if (/^platform_/.test(fn) && arg === 'p_plan') return 'plans';
  if (/staff_invite/.test(fn) && arg === 'p_invite') return 'staff_invites';
  return UUID_ARG[arg];
};

const TODAY = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);   // Riyadh
const TEXT = {
  p_kind: 'trips', p_direction: 'to_school', p_relation: 'father', p_role: 'driver', p_status: 'inactive', p_period: 'month',
  p_resolution: 'handed_to_guardian', p_audience: 'route', p_filter: 'all', p_billing_period: 'month', p_policy_version: 'v1',
  p_phone: '0551234567', p_owner_phone: '0551234568', p_plate: 'XYZ 1234', p_endpoint: 'https://fcm.googleapis.com/fcm/send/iso',
  p_key: `B${'A'.repeat(86)}`, p_auth: 'AAAAAAAAAAAAAAAAAAAAAA', p_user_agent: 'matrix', p_code: '123456',
  p_q: 'شركة', p_email: 'matrix@example.invalid', p_whatsapp: '0551234569', p_school_name: 'مدرسة الاختبار', p_to: 'dropped',
};
function value(fn, arg, type, victim) {
  if (type === 'uuid' || type === 'uuid[]') {
    const tbl = uuidTable(fn, arg);
    if (!tbl) throw new Error(`unclassified uuid argument ${fn}(${arg}): add it to UUID_ARG`);
    const v = tbl === 'fresh' ? uuid() : tbl.startsWith('user:') ? victim.users[tbl.slice(5)] : victim.ids[tbl];
    if (!v) throw new Error(`no victim row for ${fn}(${arg}) -> ${tbl}`);
    return type === 'uuid[]' ? [v] : v;
  }
  if (type === 'text') {
    if (fn === 'issue_invoices' && arg === 'p_period') return 'مارس 2027';
    if (fn === 'owner_payments' && arg === 'p_period') return null;
    if (fn === 'platform_invoices') return null;
    return TEXT[arg] ?? 'نص اختبار العزل';
  }
  if (type === 'text[]') return ['transport'];
  if (type === 'integer') return /halalas/.test(arg) ? (arg === 'p_discount_halalas' ? 100 : 10000) : /minutes/.test(arg) ? 5 : 7;
  if (type === 'double precision' || type === 'real' || type === 'numeric') return /lng/.test(arg) ? 46.6 : /lat/.test(arg) ? 24.6 : 10;
  if (type === 'boolean') return true;
  if (type === 'date') return TODAY;
  if (type === 'time without time zone') return '07:00';
  if (type === 'timestamp with time zone') return new Date().toISOString();
  if (type === 'jsonb') {
    if (arg === 'p_events') {
      return JSON.stringify([{ client_event_id: uuid(), trip_id: victim.ids.trips, student_id: victim.ids.students, kind: 'board',
        client_ts: new Date().toISOString(), payload: {} }]);
    }
    if (arg === 'p_stops') return JSON.stringify([{ id: victim.ids.route_stops, name: 'x', lat: 24.6, lng: 46.6 }]);
    return '{}';
  }
  throw new Error(`unclassified argument type ${fn}(${arg} ${type})`);
}

// ------------------------------------------------------------------ catalog
async function catalog(c) {
  await asAdmin(c);
  const tables = (await c.query(`
    select c.relname name, array_agg(a.attname::text order by a.attnum) cols,
           array_remove(array_agg(case when has_column_privilege('authenticated', c.oid, a.attnum, 'SELECT') then a.attname::text end
                                  order by a.attnum), null) readable
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
     where n.nspname = 'public' and c.relkind in ('r','v','m','p','f')
     group by c.relname order by 1`)).rows;
  const fns = (await c.query(`
    select p.proname name, coalesce(p.proargnames, '{}') argnames,
           array(select format_type(x, null) from unnest(p.proargtypes) x) argtypes, p.pronargs n
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and has_function_privilege('authenticated', p.oid, 'execute')
     order by 1`)).rows;
  return { tables, fns };
}

// Scope predicates (SQL) per table: which rows belong to the victim.
function companyScope(tbl, X) {
  if (tbl.name === 'companies') return `id = '${X.id}'`;
  if (tbl.cols.includes('company_id')) return `company_id = '${X.id}'`;
  if (tbl.cols.includes('user_id')) return `user_id = any('{${X.allUsers.join(',')}}'::uuid[])`;
  return null;
}
function familyScope(tbl, F) {
  const or = [];
  const has = (col) => tbl.cols.includes(col);
  if (tbl.name === 'students') or.push(`id = '${F.student}'`);
  if (tbl.name === 'guardians') or.push(`id = '${F.guardian}'`);
  if (has('student_id')) or.push(`student_id = '${F.student}'`);
  if (has('guardian_id')) or.push(`guardian_id = '${F.guardian}'`);
  if (has('handed_to_guardian_id')) or.push(`handed_to_guardian_id = '${F.guardian}'`);
  for (const col of ['user_id', 'sender_user_id', 'payer_user_id', 'viewer_user_id', 'accepted_user', 'used_by']) {
    if (has(col)) or.push(`${col} = '${F.user}'`);
  }
  if (tbl.name === 'messages') or.push(`conversation_id in (select id from public.conversations where guardian_id = '${F.guardian}')`);
  if (tbl.name === 'payment_refunds') or.push(`payment_id in (select id from public.payments where guardian_id = '${F.guardian}')`);
  return or.length ? or.join(' or ') : null;
}
// R-62: what the platform admin must never see (personal data of children, parents and crew).
const PERSONAL = new Set(['students', 'guardians', 'student_guardians', 'authorized_receivers', 'consents', 'messages', 'conversations',
  'bus_positions', 'trip_students', 'payments', 'payment_refunds', 'fee_invoices', 'medical_access_log', 'absences', 'notifications',
  'push_subscriptions', 'route_students', 'route_stops', 'trip_events', 'student_invites', 'alerts', 'profiles', 'user_consents',
  'child_requests']);   // data_requests: the platform handles them (requester phone + company names), R-62 exception
function personalScope(tbl, X) {
  if (!PERSONAL.has(tbl.name)) return null;
  return companyScope(tbl, X);
}
// Rows that change for reasons other than the call under test (logs of refused attempts, rate counters).
const NOT_CHECKSUMMED = new Set(['audit_log', 'medical_access_log']);

const MARK_COLS = ['full_name', 'name', 'body', 'title', 'plate_number', 'label', 'home_stop_label', 'address', 'reason', 'note',
  'handed_to_name', 'district', 'city', 'canceled_reason', 'discount_reason', 'refund_note', 'suspended_reason', 'resolution_note',
  'grade', 'endpoint'];
const COORD_COLS = ['lat', 'lng', 'home_lat', 'home_lng'];

async function markRows(c, tbl, T, where, label, next) {
    for (const col of MARK_COLS.filter((x) => tbl.cols.includes(x))) {
      await c.query('savepoint mk');
      try {
        await c.query(`update ${T} set ${col} = 'ZX${label}' || substr(md5(random()::text), 1, 10) where (${where}) and ${col} is not null`);
        await c.query('release savepoint mk');
      } catch { await c.query('rollback to savepoint mk'); }
    }
    if (tbl.cols.includes('phone')) {
      await c.query('savepoint mk');
      try {
        await c.query(`update ${T} set phone = '+9665' || lpad((floor(random() * 1e8))::bigint::text, 8, '0') where (${where}) and phone is not null`);
        await c.query('release savepoint mk');
      } catch { await c.query('rollback to savepoint mk'); }
    }
    for (const col of COORD_COLS.filter((x) => tbl.cols.includes(x))) {
      const seq = next();
      await c.query('savepoint mk');
      try {
        await c.query(`update ${T} set ${col} = (${col.includes('lat') ? 21 : 39} + ${seq} * 0.0137 + random() * 0.01)::numeric(9,6)::float8 + 0.000001
                        where (${where}) and ${col} is not null`);
        await c.query('release savepoint mk');
      } catch { await c.query('rollback to savepoint mk'); }
    }
}

/** Write unique markers into every victim row and return {ids, markers, users, sumSql}. */
async function victim(c, cat, label, scopeOf, base, mark = true) {
  await asAdmin(c);
  const markers = new Set();
  const ids = { ...base.ids };
  const parts = [];
  let seq = 0;
  for (const tbl of cat.tables) {
    const where = scopeOf(tbl);
    if (!where) continue;
    const T = `public.${tbl.name}`;
    if (mark) await markRows(c, tbl, T, where, label, () => (seq += 1));
    const textCols = [...MARK_COLS, 'phone'].filter((x) => tbl.cols.includes(x));
    const sel = [tbl.cols.includes('id') ? 'id::text' : 'null', ...textCols.map((x) => `${x}::text`),
      ...COORD_COLS.filter((x) => tbl.cols.includes(x)).map((x) => `${x}::text`)];
    for (const r of (await c.query(`select ${sel.map((s, i) => `${s} c${i}`).join(', ')} from ${T} where ${where}`)).rows) {
      for (const v of Object.values(r)) if (v && String(v).length >= 8) markers.add(String(v));
    }
    if (tbl.cols.includes('id') && !ids[tbl.name]) {
      const r = (await c.query(`select id::text from ${T} where ${where} order by 1 limit 1`)).rows[0];
      if (r) ids[tbl.name] = r.id;
    }
    if (!NOT_CHECKSUMMED.has(tbl.name)) {
      parts.push(`(select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) from ${T} x where ${where})`);
    }
  }
  for (const v of base.extraMarkers || []) markers.add(v);
  markers.delete(null);
  return { label, ids, users: base.users, markers: [...markers], sumSql: `select md5(${parts.join(" || '#' || ")}) s` };
}

// ------------------------------------------------------------------ fixtures: two companies, every kind of row
async function world(c) {
  const { A, B, admin } = await twoCompanies(c);
  await asAdmin(c);
  const plan = (await c.query(`select id from public.plans order by created_at limit 1`)).rows[0]?.id
    || (await c.query(`insert into public.plans(name, price_month_halalas, is_active) values ('خطة اختبار', 10000, true) returning id`)).rows[0].id;
  for (const X of [A, B]) {
    const q = async (sql, args = []) => (await c.query(sql, args)).rows[0];
    X.allUsers = [X.owner, X.driver, X.attendant, X.parent, X.parent2, X.staff];
    for (const [u, g] of [[X.parent, X.guardian], [X.parent2, X.guardian2]]) {
      await c.query(`update public.guardians set phone = '+9665' || lpad((floor(random() * 1e8))::bigint::text, 8, '0') where id = $1`, [g]);
      await c.query(`insert into public.profiles(user_id, full_name) values ($1, 'ولي') on conflict do nothing`, [u]);
      await c.query(`insert into public.user_consents(user_id, purpose, policy_version) values ($1, 'transport', 'v1')`, [u]);
    }
    await c.query(`update public.memberships set phone = '+9665' || lpad((floor(random() * 1e8))::bigint::text, 8, '0') where company_id = $1`, [X.id]);
    await c.query(`update public.authorized_receivers set phone = '+9665' || lpad((floor(random() * 1e8))::bigint::text, 8, '0') where company_id = $1`, [X.id]);
    await c.query(`update public.students set home_lat = 24.72, home_lng = 46.72, home_stop_label = 'بيت' where company_id = $1`, [X.id]);
    await c.query(`update public.companies set phone = '+9665' || lpad((floor(random() * 1e8))::bigint::text, 8, '0'), city = 'الرياض' where id = $1`, [X.id]);
    X.invoice2 = (await q(`insert into public.fee_invoices(company_id, guardian_id, student_id, title, amount_halalas) values ($1,$2,$3,'رسوم',50000) returning id`,
      [X.id, X.guardian2, X.student2])).id;
    X.payment = (await q(`insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas) values ($1,$2,$3,50000) returning id`,
      [X.id, X.invoice, X.guardian])).id;
    X.payment2 = (await q(`insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, status, needs_refund, tap_charge_id)
                           values ($1,$2,$3,50000,'refund_due',true,'chg_ISO' || substr(md5(random()::text),1,8)) returning id`,
    [X.id, X.invoice2, X.guardian2])).id;
    await c.query(`insert into public.payment_refunds(company_id, payment_id, note) values ($1,$2,'رد المبلغ')`, [X.id, X.payment2]);
    X.conversation2 = (await q(`insert into public.conversations(company_id, guardian_id) values ($1,$2) returning id`, [X.id, X.guardian2])).id;
    await c.query(`insert into public.messages(company_id, conversation_id, sender_user_id, sender_side, body, student_id) values ($1,$2,$3,'parent','سؤال',$4)`,
      [X.id, X.conversation2, X.parent2, X.student2]);
    for (const s of [X.student, X.student2]) {
      await c.query(`insert into public.absences(company_id, student_id, day, direction, reason) values ($1,$2, app.today_riyadh() + 1, 'both', 'مرض')`, [X.id, s]);
    }
    await c.query(`insert into public.holidays(company_id, starts_on, ends_on, title) values ($1, app.today_riyadh() + 30, app.today_riyadh() + 31, 'عطلة')`, [X.id]);
    await c.query(`insert into public.announcements(company_id, title, body) values ($1, 'تنبيه', 'نص التنبيه')`, [X.id]);
    await c.query(`insert into public.alerts(company_id, trip_id, kind, data) values ($1,$2,'missed_pickup','{}')`, [X.id, X.trip]);
    await c.query(`insert into public.staff_invites(company_id, phone, role, full_name) values ($1, '+966512345678', 'driver', 'سائق مدعو')`, [X.id]);
    for (const st of [X.student, X.student2]) {
      await c.query(`insert into public.student_invites(company_id, student_id, phone, code_hash, expires_at) values ($1,$2,'+966512345679', md5(random()::text), now() + interval '2 days')`,
        [X.id, st]);
    }
    await c.query(`insert into public.fee_plans(company_id, name, period, amount_halalas) values ($1, 'شهري', 'month', 30000)`, [X.id]);
    await c.query(`insert into public.trip_events(company_id, trip_id, kind, student_id, result) values ($1,$2,'board',$3,'{}')`, [X.id, X.trip, X.student]);
    await c.query(`insert into public.medical_access_log(company_id, student_id, viewer_user_id, viewer_role, allowed) values ($1,$2,$3,'driver',true)`,
      [X.id, X.student, X.driver]);
    for (const [u, s] of [[X.parent, X.student], [X.parent2, X.student2], [X.owner, null]]) {
      await c.query(`insert into public.notifications(company_id, user_id, student_id, kind, data) values ($1,$2,$3,'announcement','{}')`, [X.id, u, s]);
      await c.query(`insert into public.push_subscriptions(company_id, user_id, endpoint, p256dh, auth)
                     values ($1,$2,'https://fcm.googleapis.com/fcm/send/' || md5(random()::text), $3, 'AAAAAAAAAAAAAAAAAAAAAA')`, [X.id, u, `B${'A'.repeat(86)}`]);
    }
    await c.query(`insert into public.company_subscriptions(company_id, plan_id, starts_on, trial_ends_on) values ($1,$2, app.today_riyadh(), app.today_riyadh() + 14)
                   on conflict (company_id) do nothing`, [X.id, plan]);
    const sub = (await q(`select id from public.company_subscriptions where company_id = $1`, [X.id])).id;
    X.pinvoice = (await q(`insert into public.platform_invoices(company_id, subscription_id, amount_halalas, period_start, period_end, due_on)
                           values ($1,$2,10000, app.today_riyadh(), app.today_riyadh() + 30, app.today_riyadh() + 7) returning id`, [X.id, sub])).id;
    await c.query(`insert into public.platform_payments(company_id, invoice_id, payer_user_id, amount_halalas) values ($1,$2,$3,10000)`, [X.id, X.pinvoice, X.owner]);
    await c.query(`insert into public.audit_log(company_id, actor_user_id, action, entity, entity_id, data) values
                   ($1,$2,'student.update','student',$3, jsonb_build_object('phone', '+966500000000')), (null, null, 'company.update', 'company', $1, '{}')`,
    [X.id, X.owner, X.student2]);
    await c.query(`update public.students set medical_notes_enc = app.encrypt_medical('ZXMED' || substr(md5(random()::text),1,10)) where company_id = $1`, [X.id]);
  }
  // privacy requests (P-05) of each family and each company's owner, made through the real function when it exists
  if ((await c.query(`select 1 from pg_proc where proname = 'request_data_export'`)).rowCount) {
    for (const u of [A.parent, A.parent2, A.owner, B.parent, B.parent2, B.owner]) {
      await c.query('savepoint dr');
      try {
        await actAs(c, u);
        await c.query(`select public.request_data_export()`);
        await c.query('release savepoint dr');
      } catch { await c.query('rollback to savepoint dr'); }
      await asAdmin(c);
    }
  }
  // a signed-in parent with a guardian row in A but no child (e.g. the child was removed)
  const noKids = await newUser(c);
  await c.query(`insert into public.guardians(company_id, user_id, full_name) values ($1,$2,'بلا أطفال')`, [A.id, noKids]);
  const cat = await catalog(c);
  // plaintext medical notes are markers too (they are only stored encrypted)
  const medical = async (X, s) => (await c.query(`select app.decrypt_medical(medical_notes_enc) m from public.students where id = $1`, [s])).rows[0].m;
  const usersOf = (X) => ({ driver: X.driver, attendant: X.attendant, owner: X.owner });
  const fam = (X, k) => ({ student: k === 1 ? X.student : X.student2, guardian: k === 1 ? X.guardian : X.guardian2, user: k === 1 ? X.parent : X.parent2 });
  const famIds = (X, k) => ({ companies: X.id, students: fam(X, k).student, guardians: fam(X, k).guardian,
    fee_invoices: k === 1 ? X.invoice : X.invoice2, payments: k === 1 ? X.payment : X.payment2,
    conversations: k === 1 ? X.conversation : X.conversation2 });
  // shared (non-victim) rows of company A, used for arguments that are not the victim's own data
  const shared = async (X) => {
    const o = {};
    for (const tb of ['trips', 'buses', 'routes', 'route_stops', 'schools', 'memberships', 'holidays', 'alerts', 'fee_plans',
      'staff_invites', 'platform_invoices', 'platform_payments']) {
      o[tb] = (await c.query(`select id::text from public.${tb} where company_id = $1 order by 1 limit 1`, [X.id])).rows[0]?.id;
    }
    o.plans = plan;
    return o;
  };
  const sA = await shared(A);
  const sB = await shared(B);
  const V = {
    B: await victim(c, cat, 'B', (tb) => companyScope(tb, B), { ids: { ...sB, companies: B.id, students: B.student }, users: usersOf(B),
      extraMarkers: [await medical(B, B.student), await medical(B, B.student2), B.id] }),
    A: await victim(c, cat, 'A', (tb) => companyScope(tb, A), { ids: { ...sA, companies: A.id, students: A.student }, users: usersOf(A),
      extraMarkers: [await medical(A, A.student), await medical(A, A.student2), A.id] }),
  };
  // family victims inside company A (markers re-read after the company-wide marking above)
  for (const k of [1, 2]) {
    const F = fam(A, k);
    V[`A${k}`] = await victim(c, cat, `F${k}`, (tb) => familyScope(tb, F), { ids: { ...sA, ...famIds(A, k) }, users: usersOf(A),
      extraMarkers: [await medical(A, F.student)] }, false);
  }
  const dr = (await c.query(`select to_regclass('public.data_requests') is not null x`)).rows[0].x
    ? (await c.query(`select id::text from public.data_requests where user_id = $1 limit 1`, [A.parent])).rows[0]?.id : undefined;
  V.personalA = await victim(c, cat, 'P', (tb) => personalScope(tb, A), { ids: { ...sA, ...famIds(A, 1), data_requests: dr }, users: usersOf(A),
    extraMarkers: [await medical(A, A.student), await medical(A, A.student2)] }, false);
  return { A, B, admin, noKids, cat, V };
}

// role -> [uid, own company (or null), victims]
function roles(w) {
  const { A, B, admin, noKids } = w;
  return {
    'parent A': [A.parent, A.id, ['B', 'A2']],
    'parent, no children': [noKids, A.id, ['B', 'A1', 'A2']],
    'other parent, same company': [A.parent2, A.id, ['B', 'A1']],
    'driver A': [A.driver, A.id, ['B']],
    'attendant A': [A.attendant, A.id, ['B']],
    'staff A': [A.staff, A.id, ['B']],
    'owner A': [A.owner, A.id, ['B']],
    'owner B': [B.owner, B.id, ['A']],
    'driver B': [B.driver, B.id, ['A']],
    'platform admin': [admin, null, ['personalA']],
  };
}

// ------------------------------------------------------------------ call helpers
async function run(c, uid, sql, args) {
  await asAdmin(c);
  await c.query('savepoint m');
  try {
    if (uid === 'anon') await actAs(c, null, 'anon'); else await actAs(c, uid);
    const r = await c.query(sql, args);
    return { ok: true, out: JSON.stringify(r.rows) };
  } catch (e) {
    return { ok: false, out: e.message, err: e.message };
  }
}
async function undo(c) {
  await c.query('rollback to savepoint m');
  await c.query('release savepoint m');
  await asAdmin(c);
}
const leaks = (out, V, args) => {
  const skip = new Set(args.flat().map(String));
  return V.markers.filter((m) => !skip.has(m) && out.includes(m));
};
const normErr = (e) => (e || '').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');

// ------------------------------------------------------------------ tests
t('matrix: every executable function is classified and every argument can be generated', async () => {
  await tx(async (c) => {
    const w = await world(c);
    const missing = w.cat.fns.filter((f) => !AUDIENCE[f.name]).map((f) => f.name);
    assert.deepEqual(missing, [], `unclassified functions (review and add to AUDIENCE): ${missing.join(', ')}`);
    const stale = Object.keys(AUDIENCE).filter((n) => !PLANNED.has(n) && !w.cat.fns.some((f) => f.name === n));
    assert.deepEqual(stale, [], `AUDIENCE lists functions that no longer exist: ${stale.join(', ')}`);
    for (const f of w.cat.fns) f.argtypes.forEach((ty, i) => value(f.name, f.argnames[i], ty, w.V.B));
    // positive control: the detector sees the victim's data when it IS returned (here: read as postgres)
    for (const [v, sql] of [['B', `select jsonb_agg(to_jsonb(s)) from public.students s where company_id = '${w.B.id}'`],
      ['A2', `select jsonb_agg(to_jsonb(g)) from public.guardians g where id = '${w.A.guardian2}'`],
      ['personalA', `select jsonb_agg(to_jsonb(p)) from public.bus_positions p where company_id = '${w.A.id}'`]]) {
      const out = JSON.stringify((await c.query(sql)).rows);
      assert.ok(leaks(out, w.V[v], []).length > 0, `the leak detector is blind for ${v}`);
      assert.ok(w.V[v].markers.length > 10 && w.V[v].sumSql.length > 200, `victim ${v} has too few markers`);
    }
    // anon executes nothing and reads nothing
    const anonFns = (await c.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                     where n.nspname in ('public','app') and has_function_privilege('anon', p.oid, 'execute')`)).rows;
    assert.deepEqual(anonFns, []);
    for (const tb of w.cat.tables) {
      const r = await run(c, 'anon', `select count(*)::int n from public.${tb.name}`, []);
      await undo(c);
      assert.ok(!r.ok || JSON.parse(r.out)[0].n === 0, `anon reads ${tb.name}`);
    }
  });
});

t('matrix: tables — every role reads only its own company / family / account rows', async () => {
  await tx(async (c) => {
    const w = await world(c);
    const R = roles(w);
    const problems = [];
    const visible = {};
    for (const [role, [uid, own, victims]] of Object.entries(R)) {
      const manager = /staff|owner/.test(role);
      const member = manager || /driver|attendant/.test(role);
      const parent = /parent/.test(role);
      for (const tb of w.cat.tables) {
        // only the columns `authenticated` may read (select * fails on tables with column grants)
        const cols = tb.readable.length ? tb.readable.map((x) => `"${x}"`).join(', ') : '1 as none';
        const r = await run(c, uid, `select coalesce(jsonb_agg(to_jsonb(t)), '[]') j from (select ${cols} from public.${tb.name}) t`, []);
        await undo(c);
        const rows = r.ok ? JSON.parse(r.out)[0].j : [];
        (visible[role] ||= {})[tb.name] = r.ok ? rows.length : 'denied';
        for (const v of victims) {
          const hit = leaks(r.out, w.V[v], []);
          if (hit.length) problems.push(`${role} reads ${tb.name}: ${v} data ${hit.slice(0, 3).join(', ')}`);
        }
        for (const row of rows) {
          const co = tb.name === 'companies' ? row.id : row.company_id;
          if (own && co && co !== own) problems.push(`${role} reads ${tb.name} of another company`);
          if (!own && co && tb.cols.includes('company_id') && !['company_subscriptions', 'platform_invoices', 'audit_log'].includes(tb.name)) {
            problems.push(`platform admin reads ${tb.name} rows`);
          }
          if (!manager && tb.cols.includes('user_id') && row.user_id && row.user_id !== uid) problems.push(`${role} reads another user's ${tb.name}`);
          if (parent && row.student_id && ![w.A.student, w.A.student2].includes(row.student_id)) problems.push(`${role} reads ${tb.name} of an unknown child`);
          if (!member && !parent && tb.name === 'audit_log' && row.company_id) problems.push(`${role} reads a company audit log`);
        }
      }
    }
    // keep the role x table view for docs/isolation-report.md
    if (process.env.ISOLATION_TABLE) fs.writeFileSync(process.env.ISOLATION_TABLE, JSON.stringify(visible));
    assert.deepEqual([...new Set(problems)], []);
  });
});

for (const roleName of ['parent A', 'parent, no children', 'other parent, same company', 'driver A', 'attendant A', 'staff A', 'owner A',
  'owner B', 'driver B', 'platform admin']) {
  t(`matrix: functions — ${roleName}: other company / other family ids give no data, no write, no existence oracle`, async () => {
    await tx(async (c) => {
      const w = await world(c);
      const [uid, , victims] = roles(w)[roleName];
      const problems = [];
      const oracles = [];
      for (const vName of victims) {
        const V = w.V[vName];
        const base = (await c.query(V.sumSql)).rows[0].s;
        for (const f of w.cat.fns) {
          const sql = `select public.${f.name}(${f.argtypes.map((ty, i) => `$${i + 1}::${ty}`).join(', ')}) r`;
          const args = f.argtypes.map((ty, i) => value(f.name, f.argnames[i], ty, V));
          const res = await run(c, uid, sql, args);
          let changed = false;
          if (res.ok) {
            await asAdmin(c);
            changed = (await c.query(V.sumSql)).rows[0].s !== base;
          }
          await undo(c);
          if (process.env.ISOLATION_LOG) fs.appendFileSync(process.env.ISOLATION_LOG, `${roleName}\t${vName}\t${f.name}\t${res.ok ? 'OK ' + res.out.slice(0, 120) : res.err}\n`);
          const hit = leaks(res.out, V, args);
          if (hit.length) problems.push(`${f.name} returns ${vName} data: ${hit.slice(0, 3).join(', ')}`);
          const allowedWrite = (roleName === 'platform admin' && AUDIENCE[f.name] === 'platform') || CROSS_COMPANY_BY_DESIGN.has(f.name);
          if (changed && !allowedWrite) problems.push(`${f.name} changed ${vName} rows`);
          // same call with random ids instead of the victim's: the answer must not tell them apart
          // (only arguments that carry one of the victim's own ids; a shared id such as the common company is not a secret)
          const uuidArgs = f.argtypes.map((ty, i) => (ty.startsWith('uuid') && [args[i]].flat().some((x) => V.markers.includes(String(x))) ? i : -1))
            .filter((i) => i >= 0);
          if (uuidArgs.length && !(allowedWrite)) {
            const rnd = args.map((a, i) => (uuidArgs.includes(i) ? (Array.isArray(a) ? [uuid()] : uuid()) : a));
            const r2 = await run(c, uid, sql, rnd);
            await undo(c);
            if (res.ok !== r2.ok || (!res.ok && normErr(res.err) !== normErr(r2.err))) {
              oracles.push(`${f.name}: victim -> ${res.ok ? 'ok' : res.err}; random -> ${r2.ok ? 'ok' : r2.err}`);
            }
          }
        }
      }
      assert.deepEqual(problems, [], problems.join('\n'));
      assert.deepEqual(oracles, [], `existence oracle (answer differs for a real foreign id):\n${oracles.join('\n')}`);
    });
  });
}
