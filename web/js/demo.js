// =============================================================================
// DEV-ONLY local preview adapter. Loaded ONLY when the page is opened on localhost /
// 127.0.0.1 with ?demo=1 (see demoRequested() in supabase.js). It never talks to any
// server and all data below is MADE UP. It must never be used as a production path.
//
// Every rpc() here returns the SAME shape as the real Postgres function of the same name
// (supabase/migrations/*), so screens work unchanged against real Supabase.
//
// Sign in with any valid Saudi mobile; the OTP is any 6 digits. The number picks the role
// (same numbers as scripts/seed-demo.sql):
//   0500000105 parent with two children (one on a running trip, one already at school)
//   0500000101 company owner (dashboard: 2 schools, 3 routes, ~40 students, a running and a blocked
//              trip) · 0500000111 company staff (same company) · 0500000001 platform owner
//   0500000102 driver: a running way-home trip (some children handed over, one on board, one absent)
//              and a to-school trip later today · 0500000104 attendant on the same running trip
//   0500000120 a phone the company invited as driver: the invite card shows after sign-in (accept/decline)
//   any other number = new parent (name → consent → link with code 12345678)
// =============================================================================

import { buildOwnerWorld, ownerRpcs } from './demo-owner.js';
import { buildParentPay, parentPayRpcs, buildOwnerPay, ownerPayRpcs } from './demo-pay.js';
import { buildChatWorld, chatRpcs } from './demo-chat.js';
import { buildPlatformWorld, platformRpcs, platformFunctions } from './demo-platform.js';

const KEY = 'busna.demo.session';
const MIN = 60_000;

const COMPANY = { id: 'demo-co', name: 'نقل الواحة' };
const SCHOOL_GIRLS = { name: 'مدارس الربيع الأهلية - بنات', lat: 24.7742, lng: 46.7386 };
const SCHOOL_BOYS = { name: 'مدارس الربيع الأهلية - بنين', lat: 24.7790, lng: 46.7310 };
const STOP_HOME = { lat: 24.7608, lng: 46.7184 };
// The bus path to سارة's stop (it loops slowly so the screen stays "approaching").
const BUS_PATH = [
  { lat: 24.7489, lng: 46.7032 }, { lat: 24.7521, lng: 46.7061 }, { lat: 24.7547, lng: 46.7102 },
  { lat: 24.7569, lng: 46.7131 }, { lat: 24.7585, lng: 46.7158 },
];

const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();
const riyadhDay = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const addDays = (day, n) => {
  const d = new Date(`${day}T12:00:00+03:00`);
  d.setUTCDate(d.getUTCDate() + n);
  return riyadhDay(d);
};
const at = (day, hhmm) => new Date(`${day}T${hhmm}:00+03:00`).toISOString();
const isSchoolDay = (day) => {
  const dow = new Date(`${day}T12:00:00+03:00`).getUTCDay(); // 5 Fri, 6 Sat
  return dow !== 5 && dow !== 6;
};
const uid = () => `demo-${Math.random().toString(36).slice(2, 10)}`;

const PEOPLE = {
  '+966500000101': { home: 'company', memberships: [{ company_id: COMPANY.id, company_name: COMPANY.name, role: 'owner', full_name: 'فهد القحطاني' }] },
  '+966500000111': { home: 'company', memberships: [{ company_id: COMPANY.id, company_name: COMPANY.name, role: 'staff', full_name: 'ريم العنزي' }] },
  '+966500000102': { home: 'crew', memberships: [{ company_id: COMPANY.id, company_name: COMPANY.name, role: 'driver', full_name: 'سالم الدوسري' }] },
  '+966500000104': { home: 'crew', memberships: [{ company_id: COMPANY.id, company_name: COMPANY.name, role: 'attendant', full_name: 'نورة السبيعي' }] },
  '+966500000001': { home: 'platform', is_platform_admin: true },
};

// ------------------------------------------------------------------ the family
function buildWorld(phone) {
  const today = riyadhDay();
  const me = { id: 'demo-g1', full_name: 'محمد العتيبي', relation: 'father', is_me: true };
  const mom = { id: 'demo-g2', full_name: 'نورة الشهري', relation: 'mother', is_me: false };
  const returnAt = new Date(Math.round((Date.now() + 5 * 60 * MIN) / (15 * MIN)) * 15 * MIN).toISOString(); // hours away

  const sara = {
    id: 'demo-sara', full_name: 'سارة محمد العتيبي', grade: 'الرابع', status: 'active',
    company_id: COMPANY.id, company_name: COMPANY.name, school_id: 'demo-s1', school_name: SCHOOL_GIRLS.name,
    home_stop_label: 'عند باب العمارة', board_code: '418203', relation: 'father',
    has_medical_note: true, medical_consent: true, location_sharing: true, assigned: true, holiday_today: false,
    trackable: true,
    guardians: [me, mom],
    today: [
      { trip_id: 'demo-t1', direction: 'to_school', trip_status: 'in_progress', scheduled_at: iso(-14 * MIN),
        started_at: iso(-16 * MIN), ended_at: null, bus_label: 'باص 3', child_status: 'expected', status_at: iso(-16 * MIN),
        boarded_at: null, dropped_at: null, handed_to_name: null, handed_to_relation: null, handed_to_guardian: false,
        handed_at: null, near: true, no_receiver: false, absence_cutoff_passed: true },
      { trip_id: 'demo-t2', direction: 'to_home', trip_status: 'planned', scheduled_at: returnAt, started_at: null,
        ended_at: null, bus_label: 'باص 3', child_status: 'expected', status_at: iso(-600 * MIN), boarded_at: null,
        dropped_at: null, handed_to_name: null, handed_to_relation: null, handed_to_guardian: false, handed_at: null,
        near: false, no_receiver: false, absence_cutoff_passed: false },
    ],
    receivers: [
      { id: 'demo-r1', full_name: 'خالد العتيبي', relation: 'العم', phone: '+966501234567' },
      { id: 'demo-r2', full_name: 'هيا الشهري', relation: 'الخالة', phone: null },
    ],
    absences: [],
  };

  const omar = {
    id: 'demo-omar', full_name: 'عمر محمد العتيبي', grade: 'الأول متوسط', status: 'active',
    company_id: COMPANY.id, company_name: COMPANY.name, school_id: 'demo-s2', school_name: SCHOOL_BOYS.name,
    home_stop_label: 'عند باب العمارة', board_code: '527716', relation: 'father',
    has_medical_note: false, medical_consent: false, location_sharing: true, assigned: true, holiday_today: false,
    trackable: false,
    guardians: [me, mom],
    today: [
      { trip_id: 'demo-t3', direction: 'to_school', trip_status: 'completed', scheduled_at: iso(-55 * MIN),
        started_at: iso(-54 * MIN), ended_at: iso(-20 * MIN), bus_label: 'باص 5', child_status: 'dropped',
        status_at: iso(-23 * MIN), boarded_at: iso(-47 * MIN), dropped_at: iso(-23 * MIN), handed_to_name: null,
        handed_to_relation: null, handed_to_guardian: false, handed_at: null, near: true, no_receiver: false,
        absence_cutoff_passed: true },
      { trip_id: 'demo-t4', direction: 'to_home', trip_status: 'planned', scheduled_at: iso(Date.parse(returnAt) - Date.now() + 30 * MIN),
        started_at: null, ended_at: null, bus_label: 'باص 5', child_status: 'expected', status_at: iso(-600 * MIN),
        boarded_at: null, dropped_at: null, handed_to_name: null, handed_to_relation: null, handed_to_guardian: false,
        handed_at: null, near: false, no_receiver: false, absence_cutoff_passed: false },
    ],
    receivers: [{ id: 'demo-r3', full_name: 'خالد العتيبي', relation: 'العم', phone: '+966501234567' }],
    absences: [],
  };
  // an absence already reported for the next school day
  let next = addDays(today, 1);
  while (!isSchoolDay(next)) next = addDays(next, 1);
  omar.absences.push({ id: 'demo-a1', day: next, direction: 'to_home', cancellable: true });

  for (const c of [sara, omar]) c.today.forEach((d) => { d.resolution = null; });
  const isFamily = phone === '+966500000105';
  const person = isFamily
    ? { full_name: me.full_name, policy_version: 'v1', policy_accepted_at: iso(-40 * 24 * 60 * MIN) }
    : { full_name: null, policy_version: null, policy_accepted_at: null };

  const notifications = [];
  if (isFamily) {
    const n = (kind, child, minsAgo, data, read = false, direction = 'to_school') => notifications.push({
      id: uid(), kind, data, created_at: iso(-minsAgo * MIN), read_at: read ? iso(-minsAgo * MIN + MIN) : null,
      student_id: child ? child.id : null, student_name: child ? child.full_name : null,
      trip_id: child ? 'demo-trip' : null, direction: child ? direction : null, company_name: COMPANY.name,
    });
    n('near', sara, 2, { direction: 'to_school' });
    n('dropped', omar, 23, { direction: 'to_school', at: iso(-23 * MIN) });
    n('boarded', omar, 47, { direction: 'to_school', at: iso(-47 * MIN) }, true);
    const y = addDays(today, -1);
    n('dropped', sara, (Date.now() - Date.parse(at(y, '13:41'))) / MIN, { direction: 'to_home', at: at(y, '13:41'), receiver_name: 'خالد العتيبي', receiver_relation: 'العم' }, true, 'to_home');
    n('boarded', sara, (Date.now() - Date.parse(at(y, '13:08'))) / MIN, { direction: 'to_home', at: at(y, '13:08') }, true, 'to_home');
    n('dropped', omar, (Date.now() - Date.parse(at(y, '13:32'))) / MIN, { direction: 'to_home', at: at(y, '13:32'), receiver_name: me.full_name, receiver_relation: 'father' }, true, 'to_home');
    n('announcement', null, (Date.now() - Date.parse(at(addDays(today, -2), '18:05'))) / MIN,
      { text: 'يوم الخميس الجاي الانصراف الساعة 11:30 بسبب الاختبارات، ورحلة العودة تتقدم.' }, true);
    n('invoice_issued', sara, 3 * 24 * 60, { invoice_id: 'demo-inv-3',
      period: new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { timeZone: 'Asia/Riyadh', month: 'long', year: 'numeric' }).format(new Date()), amount_halalas: 35000, due_on: addDays(today, 10) }, true);
  }

  return {
    person,
    children: isFamily ? [sara, omar] : [],
    notifications,
    pay: isFamily ? buildParentPay(COMPANY) : { invoices: [], payments: [] },
    history: isFamily ? { [sara.id]: buildHistory(sara, me), [omar.id]: buildHistory(omar, me) } : {},
    invites: { '12345678': { id: 'demo-lama', full_name: 'لمى محمد العتيبي', school_name: SCHOOL_GIRLS.name } },
  };
}

/** 13 months of made-up past trips (Sun–Thu) for the history screen. */
function buildHistory(child, me) {
  const rows = [];
  const today = riyadhDay();
  const seed = child.id.length;
  for (let i = 1; i < 400; i++) {
    const day = addDays(today, -i);
    if (!isSchoolDay(day)) continue;
    const k = (i * 7 + seed) % 23;
    const am = { trip_id: uid(), service_date: day, direction: 'to_school', trip_status: 'completed', board_method: 'code', scheduled_at: at(day, '06:45') };
    const pm = { trip_id: uid(), service_date: day, direction: 'to_home', trip_status: 'completed', board_method: 'code', scheduled_at: at(day, '13:00') };
    if (k === 4) {
      Object.assign(am, { child_status: 'absent', status_at: at(day, '05:40') });
      Object.assign(pm, { child_status: 'absent', status_at: at(day, '05:40') });
    } else {
      const m1 = 48 + (i % 6);
      Object.assign(am, { child_status: 'dropped', boarded_at: at(day, `06:${m1}`), dropped_at: at(day, `07:${10 + (i % 9)}`) });
      am.status_at = am.dropped_at;
      if (k === 11) {
        Object.assign(pm, { child_status: 'no_show', status_at: at(day, '13:02') });
      } else {
        const byMe = i % 3 !== 0;
        Object.assign(pm, {
          child_status: 'dropped', boarded_at: at(day, `13:0${i % 7}`), dropped_at: at(day, `13:${35 + (i % 9)}`),
          handed_to_name: byMe ? me.full_name : 'خالد العتيبي', handed_to_relation: byMe ? 'father' : 'العم',
          handed_to_guardian: byMe,
        });
        pm.handed_at = pm.dropped_at;
        pm.status_at = pm.dropped_at;
      }
    }
    rows.push(pm, am);
  }
  return rows;
}

function busNow() {
  // 5 points over ~5 minutes, then start again; ETA follows the distance
  const phase = (Date.now() / 1000 / 60) % BUS_PATH.length;
  const i = Math.floor(phase);
  const a = BUS_PATH[i];
  const b = BUS_PATH[Math.min(i + 1, BUS_PATH.length - 1)];
  const f = phase - i;
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
}

function distanceM(a, b) {
  const r = 6371000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(x));
}


// ------------------------------------------------------------ the crew (driver + attendant)
// One shared world for the driver (0500000102) and the attendant (0500000104) in this tab, so
// what one records the other sees. Rebuilt on page reload.
const CREW = { driver: '+966500000102', attendant: '+966500000104', companyPhone: '+966500000101' };
const CREW_SCHOOL = { id: 'demo-sc1', name: 'مدارس الربيع الأهلية', lat: 24.7742, lng: 46.7386 };
let crewWorld = null;

function buildCrewWorld() {
  const stops = [
    { id: 'demo-st1', seq: 1, name: 'شارع الأمير سلطان', lat: 24.7560, lng: 46.7120 },
    { id: 'demo-st2', seq: 2, name: 'عند المسجد الكبير', lat: 24.7608, lng: 46.7184 },
    { id: 'demo-st3', seq: 3, name: 'بجانب الحديقة', lat: 24.7650, lng: 46.7240 },
  ];
  const kid = (id, full_name, grade, board_code, stop, extra = {}) => ({
    student_id: id, full_name, grade, board_code, stop_id: stop.id, stop_seq: stop.seq, stop_name: stop.name,
    stop_lat: stop.lat, stop_lng: stop.lng, status: 'expected', boarded_at: null, dropped_at: null,
    handed_to_name: null, handed_at: null, resolution: null, has_medical_note: false, handover_problem: null, ...extra,
  });
  const people = {
    'demo-k1': { guardians: [{ id: 'demo-kg1', full_name: 'منى القحطاني', relation: 'mother', phone: '+966500000311' }], receivers: [] },
    'demo-k2': { guardians: [{ id: 'demo-kg2', full_name: 'عبدالله الحربي', relation: 'father', phone: '+966500000312' }],
      receivers: [{ id: 'demo-kr2', full_name: 'خالد الحربي', relation: 'العم' }] },
    'demo-k3': { guardians: [{ id: 'demo-kg3', full_name: 'سلطان العنزي', relation: 'father', phone: '+966500000313' },
      { id: 'demo-kg4', full_name: 'هند العنزي', relation: 'mother', phone: '+966500000314' }],
    receivers: [{ id: 'demo-kr3', full_name: 'سعد العنزي', relation: 'الأخ' }, { id: 'demo-kr4', full_name: 'أم سعود', relation: 'الجدة' }] },
    'demo-k4': { guardians: [{ id: 'demo-kg5', full_name: 'فهد الدوسري', relation: 'father', phone: '+966500000315' }], receivers: [] },
    'demo-k5': { guardians: [{ id: 'demo-kg6', full_name: 'ماجد السبيعي', relation: 'father', phone: '+966500000316' }], receivers: [] },
  };
  const roster = () => [
    kid('demo-k1', 'ريم القحطاني', 'الثاني', '731004', stops[0]),
    kid('demo-k2', 'يزن الحربي', 'الرابع', '731018', stops[0]),
    kid('demo-k3', 'فيصل العنزي', 'الخامس', '731025', stops[1], { has_medical_note: true }),
    kid('demo-k4', 'لين الدوسري', 'الأول', '731033', stops[1]),
    kid('demo-k5', 'تركي السبيعي', 'الثالث', '731047', stops[2]),
  ];
  const home = roster();
  const set = (id, v) => Object.assign(home.find((x) => x.student_id === id), v);
  set('demo-k1', { status: 'dropped', boarded_at: iso(-26 * MIN), dropped_at: iso(-9 * MIN), handed_to_name: 'منى القحطاني', handed_at: iso(-9 * MIN) });
  set('demo-k2', { status: 'dropped', boarded_at: iso(-26 * MIN), dropped_at: iso(-8 * MIN), handed_to_name: 'خالد الحربي', handed_at: iso(-8 * MIN) });
  set('demo-k3', { status: 'boarded', boarded_at: iso(-25 * MIN) });
  set('demo-k4', { status: 'absent' });
  set('demo-k5', { status: 'no_show' });
  for (const k of home) Object.assign(k, structuredClone(people[k.student_id]));
  const morning = roster().map((k) => ({ ...k, receivers: null, guardians: null }));
  const base = { company_id: COMPANY.id, route_name: 'مسار حي الورود', school: CREW_SCHOOL, bus_label: 'باص 3', bus_plate: 'ر ي ض 1001', service_date: riyadhDay() };
  return {
    events: {},
    medical: { 'demo-k3': 'ربو. معه بخاخ في الشنطة الأمامية، ويحتاجه إذا ضاق نفسه. (بيانات تجريبية)' },
    trips: {
      'demo-ct1': { ...base, trip_id: 'demo-ct1', direction: 'to_home', status: 'in_progress', scheduled_at: iso(-30 * MIN),
        started_at: iso(-27 * MIN), ended_at: null, driver: CREW.driver, attendant: CREW.attendant, students: home },
      'demo-ct2': { ...base, trip_id: 'demo-ct2', direction: 'to_school', status: 'planned', scheduled_at: iso(3 * 60 * MIN),
        started_at: null, ended_at: null, driver: CREW.driver, attendant: null, students: morning },
    },
  };
}

export function createDemoBackend(ApiError) {
  console.warn('[busna] DEMO MODE: made-up local data, no server. Dev only.');
  document.documentElement.dataset.demo = '1';
  const listeners = new Set();
  let world = null;
  let ownerWorld = null;

  const read = () => {
    try { return JSON.parse(sessionStorage.getItem(KEY)); } catch { return null; }
  };
  const emit = (event, session) => listeners.forEach((cb) => cb(event, session));
  const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));
  const W = () => {
    const s = read();
    if (!world || world.phone !== s.phone) world = { phone: s.phone, ...buildWorld(s.phone) };
    return world;
  };
  const fail = (code) => { throw new ApiError(code); };
  const childOf = (id) => W().children.find((c) => c.id === id) || fail('not_found');
  const refreshTrackable = (c) => {
    c.trackable = c.location_sharing && c.today.some((d) => ['in_progress', 'blocked'].includes(d.trip_status)
      && ['expected', 'boarded'].includes(d.child_status));
  };

  // ------------------------------------------------------------ crew helpers
  const CW = () => { if (!crewWorld) crewWorld = buildCrewWorld(); return crewWorld; };
  const crewTrip = (id) => {
    const tr = CW().trips[id];
    const me = read().phone;
    if (!tr || ![tr.driver, tr.attendant].includes(me)) fail('not_found');
    return tr;
  };
  /** Same checks and answers as app.apply_trip_event (supabase/migrations/…0200_crew_screens.sql). */
  const crewEvent = (e) => {
    const w = CW();
    const tr = crewTrip(e.trip_id);
    const me = read().phone;
    const p = e.payload || {};
    if (['start', 'end', 'position'].includes(e.kind) && tr.attendant === me && tr.driver !== me) fail('driver_only');
    if (e.kind === 'position') {
      if (!['in_progress', 'blocked'].includes(tr.status)) fail('trip_not_running');
      return { ok: true, near_notified: 0 };
    }
    if (!e.client_event_id) fail('invalid_input');
    const prevEv = w.events[e.client_event_id];
    if (prevEv) {
      if (prevEv.trip_id !== tr.trip_id || prevEv.kind !== e.kind) fail('invalid_input');
      return { ...prevEv.result, duplicate: true };
    }
    const at = new Date(Math.min(Date.now(), Math.max(Date.parse(e.client_ts || iso(0)), Date.parse(tr.started_at || iso(0))))).toISOString();
    const running = ['in_progress', 'blocked'].includes(tr.status);
    const find = () => {
      const st = p.student_id ? tr.students.find((x) => x.student_id === p.student_id)
        : tr.students.find((x) => x.board_code === String(p.code || '').replace(/\D/g, ''));
      return st || fail('not_found');
    };
    let result;
    let st = null;
    let prev = null;
    switch (e.kind) {
      case 'start':
        if (running) result = { ok: true, already: true, status: tr.status };
        else if (tr.status === 'completed') fail('trip_completed');
        else if (Date.now() < Date.parse(tr.scheduled_at) - 60 * MIN) fail('too_early');
        else { Object.assign(tr, { status: 'in_progress', started_at: iso(0) }); result = { ok: true, status: 'in_progress' }; }
        break;
      case 'board':
        if (tr.status !== 'in_progress') fail('trip_not_running');
        st = find();
        if (st.status === 'boarded') result = { ok: true, already: true, student_id: st.student_id, status: 'boarded' };
        else if (st.status === 'dropped') fail('already_dropped');
        else { prev = { ...st }; Object.assign(st, { status: 'boarded', boarded_at: at }); result = { ok: true, student_id: st.student_id, status: 'boarded' }; }
        break;
      case 'drop': {
        if (!running) fail('trip_not_running');
        st = find();
        if (st.status === 'dropped') { result = { ok: true, already: true, student_id: st.student_id, status: 'dropped' }; break; }
        if (st.status !== 'boarded') fail('not_on_board');
        let who = null;
        if (tr.direction === 'to_home') {
          if (p.receiver_id) who = (st.receivers || []).find((x) => x.id === p.receiver_id) || fail('receiver_not_authorized');
          else if (p.guardian_id) who = (st.guardians || []).find((x) => x.id === p.guardian_id) || fail('receiver_not_authorized');
          else fail('receiver_required');
        }
        prev = { ...st };
        Object.assign(st, { status: 'dropped', dropped_at: at, handed_to_name: who?.full_name || null, handed_at: who ? at : null, handover_problem: null });
        result = { ok: true, student_id: st.student_id, status: 'dropped' };
        if (who) Object.assign(result, { receiver_name: who.full_name, receiver_relation: who.relation });
        break;
      }
      case 'not_boarded':
        if (tr.status !== 'in_progress') fail('trip_not_running');
        st = find();
        if (st.status === 'no_show') result = { ok: true, already: true, student_id: st.student_id, status: 'no_show' };
        else if (st.status !== 'expected') fail('invalid_state');
        else { prev = { ...st }; st.status = 'no_show'; result = { ok: true, student_id: st.student_id, status: 'no_show' }; }
        break;
      case 'handover_problem':
        if (tr.direction !== 'to_home' || !running) fail('trip_not_running');
        if (!['unknown_receiver', 'no_receiver'].includes(p.problem)) fail('invalid_input');
        st = find();
        if (st.status !== 'boarded') fail('not_on_board');
        st.handover_problem = p.problem;
        result = { ok: true, student_id: st.student_id, status: 'boarded' };
        break;
      case 'end': {
        if (tr.status === 'completed') { result = { ok: true, already: true, status: 'completed' }; break; }
        if (!running) fail('trip_not_running');
        const onboard = tr.students.filter((x) => x.status === 'boarded');
        if (onboard.length) {
          tr.status = 'blocked';
          result = { ok: false, error: 'child_onboard', status: 'blocked',
            students: onboard.map((x) => ({ student_id: x.student_id, full_name: x.full_name })).sort((a, b) => a.full_name.localeCompare(b.full_name)) };
        } else if (p.bus_checked === false) {
          result = { ok: false, error: 'bus_check_required', status: tr.status };
        } else {
          tr.students.forEach((x) => { if (x.status === 'expected') x.status = 'no_show'; });
          Object.assign(tr, { status: 'completed', ended_at: iso(0) });
          result = { ok: true, status: 'completed' };
        }
        break;
      }
      case 'emergency':
        result = { ok: true };
        break;
      default:
        fail('invalid_input');
    }
    w.events[e.client_event_id] = { trip_id: tr.trip_id, kind: e.kind, result, at: Date.now(), actor: me, student_id: st?.student_id || null, prev };
    return result;
  };

  const rpcs = {
    my_session() {
      const s = read();
      const p = PEOPLE[s.phone];
      const w = W();
      const guardianOf = w.children.length ? [{ company_id: COMPANY.id, company_name: COMPANY.name, guardian_id: 'demo-g1', full_name: w.person.full_name }] : [];
      return {
        user_id: s.user_id, phone: s.phone, full_name: p ? (p.memberships?.[0]?.full_name || null) : w.person.full_name,
        policy_version: p ? 'v1' : w.person.policy_version, policy_accepted_at: w.person.policy_accepted_at,
        is_platform_admin: !!p?.is_platform_admin, memberships: p?.memberships || [], guardian_of: p ? [] : guardianOf,
        home: p ? p.home : (guardianOf.length ? 'parent' : 'onboarding'), today: riyadhDay(),
      };
    },
    set_my_profile({ p_full_name }) {
      const name = String(p_full_name || '').trim();
      if (name.length < 2) fail('invalid_name');
      W().person.full_name = name;
      return null;
    },
    accept_policy({ p_purposes, p_policy_version }) {
      if (!Array.isArray(p_purposes) || !p_purposes.includes('transport')) fail('consent_required');
      Object.assign(W().person, { policy_version: p_policy_version, policy_accepted_at: iso(0) });
      return null;
    },
    preview_invite({ p_code }) {
      const inv = W().invites[String(p_code || '').replace(/\D/g, '')];
      if (!inv) return { ok: false, error: 'code_invalid' };
      return { ok: true, student_name: inv.full_name, school_name: inv.school_name, company_name: COMPANY.name,
        already_linked: W().children.some((c) => c.id === inv.id) };
    },
    claim_invite({ p_code, p_relation }) {
      const w = W();
      if (!w.person.full_name) fail('profile_required');
      if (!w.person.policy_version) fail('consent_required');
      if (!['father', 'mother', 'guardian', 'other'].includes(p_relation)) fail('invalid_input');
      const inv = w.invites[String(p_code || '').replace(/\D/g, '')];
      if (!inv) return { ok: false, error: 'code_invalid' };
      if (w.children.some((c) => c.id === inv.id)) return { ok: false, error: 'already_linked', student_id: inv.id };
      w.children.push({
        id: inv.id, full_name: inv.full_name, grade: 'الأول', status: 'active', company_id: COMPANY.id,
        company_name: COMPANY.name, school_id: 'demo-s1', school_name: inv.school_name, home_stop_label: null,
        board_code: '603115', relation: p_relation, has_medical_note: false, medical_consent: false,
        location_sharing: true, assigned: false, holiday_today: false, trackable: false,
        guardians: [{ id: 'demo-g1', full_name: w.person.full_name, relation: p_relation, is_me: true }],
        today: [], receivers: [], absences: [],
      });
      w.history[inv.id] = [];
      return { ok: true, student_id: inv.id };
    },
    my_children() {
      const w = W();
      w.children.forEach(refreshTrackable);
      return w.children;
    },
    set_location_sharing({ p_student, p_enabled }) {
      const c = childOf(p_student);
      c.location_sharing = !!p_enabled;
      refreshTrackable(c);
      return !!p_enabled;
    },
    set_medical_consent({ p_student, p_granted }) {
      const c = childOf(p_student);
      c.medical_consent = !!p_granted;
      if (!p_granted) c.has_medical_note = false;
      return null;
    },
    add_authorized_receiver({ p_student, p_full_name, p_relation, p_phone }) {
      const c = childOf(p_student);
      const name = String(p_full_name || '').trim();
      if (name.length < 2) fail('invalid_name');
      if (!p_relation) fail('invalid_input');
      if (p_phone && !/^\+9665\d{8}$/.test(p_phone)) fail('invalid_phone');
      if (c.receivers.length >= 8) fail('limit_reached');
      const id = uid();
      c.receivers.push({ id, full_name: name, relation: p_relation, phone: p_phone || null });
      return id;
    },
    remove_authorized_receiver({ p_receiver }) {
      const c = W().children.find((x) => x.receivers.some((r) => r.id === p_receiver)) || fail('not_found');
      c.receivers = c.receivers.filter((r) => r.id !== p_receiver);
      return null;
    },
    report_absence({ p_student, p_day, p_direction }) {
      const c = childOf(p_student);
      const today = riyadhDay();
      if (!p_day || p_day < today || p_day > addDays(today, 60)) fail('invalid_date');
      if (!['both', 'to_school', 'to_home'].includes(p_direction)) fail('invalid_input');
      if (c.absences.some((a) => a.day === p_day && (a.direction === 'both' || p_direction === 'both' || a.direction === p_direction))) fail('duplicate');
      if (p_day === today && c.today.some((d) => (p_direction === 'both' || d.direction === p_direction) && d.absence_cutoff_passed)) fail('cutoff_passed');
      const id = uid();
      c.absences.push({ id, day: p_day, direction: p_direction, cancellable: true });
      c.absences.sort((a, b) => a.day.localeCompare(b.day));
      if (p_day === today) {
        c.today.forEach((d) => {
          if ((p_direction === 'both' || d.direction === p_direction) && d.child_status === 'expected') d.child_status = 'absent';
        });
      }
      return id;
    },
    cancel_absence({ p_absence }) {
      const c = W().children.find((x) => x.absences.some((a) => a.id === p_absence)) || fail('not_found');
      const a = c.absences.find((x) => x.id === p_absence);
      if (!a.cancellable) fail('cancel_too_late');
      c.absences = c.absences.filter((x) => x.id !== p_absence);
      if (a.day === riyadhDay()) {
        c.today.forEach((d) => {
          if ((a.direction === 'both' || d.direction === a.direction) && d.child_status === 'absent' && d.trip_status === 'planned') d.child_status = 'expected';
        });
      }
      return null;
    },
    child_month_history({ p_student, p_month }) {
      const c = childOf(p_student);
      const month = String(p_month || riyadhDay()).slice(0, 7);
      const todayRows = c.today.map((d) => ({ ...d, service_date: riyadhDay() }));
      return [...todayRows.reverse(), ...(W().history[c.id] || [])].filter((r) => r.service_date.startsWith(month));
    },
    child_history({ p_student }) {
      return rpcs.child_month_history({ p_student, p_month: riyadhDay() });
    },
    my_notifications() {
      const items = W().notifications.slice().sort((a, b) => b.created_at.localeCompare(a.created_at));
      return { unread: items.filter((n) => !n.read_at).length, items };
    },
    mark_notifications_read({ p_ids }) {
      let n = 0;
      for (const x of W().notifications) {
        if (!x.read_at && (!p_ids || p_ids.includes(x.id))) { x.read_at = iso(0); n += 1; }
      }
      return n;
    },
    track_child({ p_student }) {
      const c = childOf(p_student);
      const trip = c.today.find((d) => ['in_progress', 'blocked'].includes(d.trip_status) && ['expected', 'boarded'].includes(d.child_status));
      if (!c.location_sharing || !trip) return { active: false };
      const bus = busNow();
      const school = c.id === 'demo-omar' ? SCHOOL_BOYS : SCHOOL_GIRLS;
      const boarded = trip.child_status === 'boarded';
      const target = trip.direction === 'to_school' && boarded ? school : STOP_HOME;
      const dist = distanceM(bus, target);
      return {
        active: true, trip_id: trip.trip_id, direction: trip.direction, trip_status: trip.trip_status,
        child_status: trip.child_status, boarded_at: trip.boarded_at, bus_label: trip.bus_label, near: trip.near,
        bus: { lat: bus.lat, lng: bus.lng, heading: 40, recorded_at: iso(-0.3 * MIN), stale: false },
        stop: { lat: STOP_HOME.lat, lng: STOP_HOME.lng }, school: { lat: school.lat, lng: school.lng },
        target: { kind: trip.direction === 'to_school' && boarded ? 'school' : 'stop', lat: target.lat, lng: target.lng },
        distance_m: Math.round(dist), eta_minutes: Math.max(1, Math.ceil((dist * 1.3) / (25 * 1000 / 60))),
      };
    },
    // ------------------------------------------------------------------- crew
    my_trips_today() {
      const me = read().phone;
      return Object.values(CW().trips).filter((tr) => [tr.driver, tr.attendant].includes(me))
        .sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at))
        .map((tr) => {
          const n = (st) => tr.students.filter((x) => x.status === st).length;
          return {
            trip_id: tr.trip_id, company_id: tr.company_id, route_name: tr.route_name, school_name: tr.school.name,
            bus_plate: tr.bus_plate, bus_label: tr.bus_label, direction: tr.direction, status: tr.status,
            scheduled_at: tr.scheduled_at, start_opens_at: new Date(Date.parse(tr.scheduled_at) - 60 * MIN).toISOString(),
            started_at: tr.started_at, ended_at: tr.ended_at, my_role: tr.driver === me ? 'driver' : 'attendant',
            has_attendant: !!tr.attendant,
            counts: { total: tr.students.length, expected: n('expected'), boarded: n('boarded'), dropped: n('dropped'),
              no_show: n('no_show'), absent: n('absent') },
          };
        });
    },
    trip_roster({ p_trip }) {
      const tr = crewTrip(p_trip);
      const me = read().phone;
      return {
        trip_id: tr.trip_id, direction: tr.direction, status: tr.status, service_date: tr.service_date,
        scheduled_at: tr.scheduled_at, started_at: tr.started_at, ended_at: tr.ended_at,
        route_name: tr.route_name, bus_label: tr.bus_label, bus_plate: tr.bus_plate, school: tr.school,
        company_phone: CREW.companyPhone, my_role: tr.driver === me ? 'driver' : 'attendant', has_attendant: !!tr.attendant,
        students: tr.students,
      };
    },
    sync_trip_events({ p_events }) {
      if (!Array.isArray(p_events)) fail('invalid_input');
      if (p_events.length > 200) fail('batch_too_large');
      return p_events.map((e) => {
        let r;
        try { r = crewEvent(e); } catch (ex) { r = { ok: false, error: ex.code || 'invalid_input' }; }
        return { ...r, client_event_id: e.client_event_id };
      });
    },
    undo_trip_event({ p_trip, p_client_event_id }) {
      const tr = crewTrip(p_trip);
      const ev = CW().events[p_client_event_id];
      if (!ev || ev.trip_id !== tr.trip_id || ev.actor !== read().phone) fail('not_found');
      if (ev.undone) return { ok: true, already: true, student_id: ev.student_id };
      if (!['board', 'drop', 'not_boarded'].includes(ev.kind) || !ev.prev) fail('invalid_state');
      if (Date.now() - ev.at > 10_000) fail('undo_expired');
      const st = tr.students.find((x) => x.student_id === ev.student_id);
      if (st.status !== ev.result.status) fail('invalid_state');
      Object.assign(st, ev.prev);
      ev.undone = true;
      return { ok: true, student_id: st.student_id, status: st.status, cancelled_notifications: 1 };
    },
    // P-05 data requests and §4.6 child requests (parent side, in-browser only)
    my_data_requests() { return (W().dataRequests ||= []).map((r) => ({ ...r })); },
    request_data_export() {
      const w = W(); w.dataRequests ||= [];
      const open = w.dataRequests.find((r) => r.kind === 'export' && r.status === 'open');
      if (open) return { ...open };
      const r = { id: uid(), kind: 'export', status: 'open', created_at: iso(0), closed_at: null, companies: [COMPANY.name] };
      w.dataRequests.unshift(r);
      return { ...r };
    },
    request_account_deletion() {
      const w = W(); w.dataRequests ||= [];
      if (PEOPLE[read().phone]) fail('not_allowed');
      const r = { id: uid(), kind: 'delete', status: 'open', created_at: iso(0), closed_at: null, companies: [COMPANY.name] };
      w.dataRequests.unshift(r);
      return { ...r };
    },
    cancel_data_request({ p_kind }) {
      const r = (W().dataRequests || []).find((x) => x.kind === p_kind && x.status === 'open') || fail('not_found');
      r.status = 'canceled'; r.closed_at = iso(0);
      return null;
    },
    request_companies({ p_q }) {
      const q = String(p_q || '').trim();
      if (q.length < 2) return [];
      return [{ id: COMPANY.id, name: COMPANY.name, city: 'الرياض' }].filter((c) => c.name.includes(q) || c.city.includes(q));
    },
    request_child({ p_company, p_full_name, p_school_name, p_relation }) {
      const w = W(); w.childRequests ||= [];
      if (p_company !== COMPANY.id) fail('not_found');
      if (String(p_full_name || '').trim().length < 2 || String(p_school_name || '').trim().length < 2
        || !['father', 'mother', 'guardian', 'other'].includes(p_relation)) fail('invalid_input');
      const r = { student_id: uid(), full_name: String(p_full_name).trim(), company_id: COMPANY.id, company_name: COMPANY.name, created_at: iso(0) };
      w.childRequests.push(r);
      return { ok: true, student_id: r.student_id, status: 'pending' };
    },
    my_child_requests() { return (W().childRequests || []).map((r) => ({ ...r })); },
    cancel_child_request({ p_student }) {
      const w = W();
      if (!(w.childRequests || []).some((r) => r.student_id === p_student)) fail('not_found');
      w.childRequests = w.childRequests.filter((r) => r.student_id !== p_student);
      return null;
    },
    correct_trip_record({ p_trip, p_student, p_to, p_reason }) {
      const tr = crewTrip(p_trip);
      const st = tr.students.find((x) => x.student_id === p_student);
      if (!st) fail('not_found');
      if (!['boarded', 'not_boarded'].includes(p_to) || !['wrong_child', 'mistake', 'other'].includes(p_reason)) fail('invalid_input');
      if (!['in_progress', 'blocked'].includes(tr.status)) fail('trip_not_running');
      if ((p_to === 'boarded' && !['dropped', 'no_show'].includes(st.status)) || (p_to === 'not_boarded' && st.status !== 'boarded')) fail('invalid_state');
      const from = st.status;
      if (p_to === 'boarded') Object.assign(st, { status: 'boarded', dropped_at: null, handed_to_name: null, handed_to_relation: null, handed_at: null });
      else Object.assign(st, { status: 'no_show', boarded_at: null });
      return { ok: true, student_id: p_student, status: st.status, from };
    },
    push_position({ p_trip }) {
      const tr = crewTrip(p_trip);
      if (tr.driver !== read().phone) fail('driver_only');
      if (!['in_progress', 'blocked'].includes(tr.status)) fail('trip_not_running');
      return { ok: true, near_notified: 0 };
    },
    student_medical({ p_student }) {
      const mem = PEOPLE[read().phone]?.memberships?.[0];
      if (mem && ['owner', 'staff'].includes(mem.role)) {
        const s = OW().students.find((x) => x.id === p_student);
        if (!s || mem.role !== 'owner') return { allowed: false };
        OW().medicalLog.unshift({ viewed_at: new Date().toISOString(), student_id: s.id, viewer: mem.full_name, role: 'owner', allowed: true });
        return { allowed: true, student_id: s.id, has_notes: !!s.medical, notes: s.medical };
      }
      const known = Object.values(CW().trips).some((tr) => tr.students.some((x) => x.student_id === p_student));
      if (!known) return { allowed: false };
      const notes = CW().medical[p_student] || null;
      return { allowed: true, student_id: p_student, has_notes: !!notes, notes };
    },
  };

  // company owner / staff dashboard (demo-owner.js)
  const OW = () => { if (!ownerWorld) ownerWorld = buildOwnerWorld(COMPANY); return ownerWorld; };
  const meOwner = () => {
    const s = read();
    const m = PEOPLE[s.phone]?.memberships?.find((x) => ['owner', 'staff'].includes(x.role));
    if (!m) fail('not_found');
    return { user_id: s.phone === '+966500000101' ? 'demo-0101' : 'demo-u-reem', role: m.role, full_name: m.full_name };
  };
  const owner = ownerRpcs({ W: () => { meOwner(); return OW(); }, fail, me: meOwner });
  for (const [name, fn] of Object.entries(owner)) {
    const crewFn = rpcs[name];
    // ack_alert etc. exist only for the company; keep any crew/parent version for other people
    rpcs[name] = crewFn ? (args) => (PEOPLE[read().phone]?.home === 'company' ? fn(args) : crewFn(args)) : fn;
  }

  // stage 4: payments. Parent invoices + the stand-in Tap page; the company's «المدفوعات» tab
  const parentPay = parentPayRpcs({
    P: () => W().pay, fail,
    notify: (kind, data, studentId) => {
      const c = W().children.find((x) => x.id === studentId);
      W().notifications.push({ id: uid(), kind, data, created_at: iso(0), read_at: null, student_id: studentId,
        student_name: c ? c.full_name : null, trip_id: null, direction: null, company_name: COMPANY.name });
    },
  });
  Object.assign(rpcs, parentPay.rpcs);
  let ownerPayWorld = null;
  const owPay = ownerPayRpcs({ W: () => { meOwner(); return OW(); }, PW: () => { if (!ownerPayWorld) ownerPayWorld = buildOwnerPay(OW()); return ownerPayWorld; },
    fail, me: meOwner });
  Object.assign(rpcs, owPay);
  const edge = parentPay.functions;

  // stage 5: messages, the write-only medical note, push subscriptions (demo-chat.js)
  let chatWorld = null;
  Object.assign(rpcs, chatRpcs({
    CW: () => { if (!chatWorld) chatWorld = buildChatWorld(COMPANY); return chatWorld; },
    fail,
    isFamily: () => read().phone === '+966500000105',
    children: () => W().children,
    companyMember: meOwner,
  }));

  // stage 6: the platform owner panel (0500000001) and the company's own subscription (demo-platform.js)
  let platformWorld = null;
  const PFW = () => { if (!platformWorld) platformWorld = buildPlatformWorld(COMPANY); return platformWorld; };
  Object.assign(rpcs, platformRpcs({
    PW: PFW, fail, isAdmin: () => read().phone === '+966500000001', companyMember: meOwner, companyId: COMPANY.id,
    usage: () => ({ students: OW().students.filter((x) => x.status === 'active').length, buses: OW().buses.filter((b) => b.is_active).length }),
  }));
  const platformEdge = platformFunctions({ PW: PFW, fail, companyMember: meOwner, companyId: COMPANY.id });

  // N-1: 0500000120 was invited as a driver; the invite shows after sign-in until accepted or declined
  let inviteState = 'open';
  const INVITED = '+966500000120';
  rpcs.my_staff_invites = () => (read().phone === INVITED && inviteState === 'open'
    ? [{ id: 'demo-si-me', company_id: COMPANY.id, company_name: COMPANY.name, role: 'driver', full_name: 'بدر الشهري', expires_at: iso(6 * 24 * 60 * MIN) }]
    : []);
  rpcs.accept_staff_invite = ({ p_invite }) => {
    if (read().phone !== INVITED || p_invite !== 'demo-si-me' || inviteState !== 'open') fail('not_found');
    inviteState = 'accepted';
    PEOPLE[INVITED] = { home: 'crew', memberships: [{ company_id: COMPANY.id, company_name: COMPANY.name, role: 'driver', full_name: 'بدر الشهري' }] };
    return { ok: true, company_id: COMPANY.id, role: 'driver', member_id: 'demo-m-me' };
  };
  rpcs.decline_staff_invite = ({ p_invite }) => {
    if (read().phone !== INVITED || p_invite !== 'demo-si-me' || inviteState !== 'open') fail('not_found');
    inviteState = 'declined';
    return { ok: true };
  };

  return {
    mode: 'demo',
    // the demo platform panel needs no second factor (no real account behind it)
    mfa: {
      async status() { return { current: 'aal2', next: 'aal2', factors: [] }; },
      async enroll() { throw new ApiError('mfa_not_enabled'); },
      async verify() { throw new ApiError('mfa_not_enabled'); },
    },

    async sendOtp(phoneE164) {
      await wait();
      if (!/^\+9665\d{8}$/.test(phoneE164)) throw new ApiError('otp_invalid');
      sessionStorage.setItem('busna.demo.pending', phoneE164);
    },

    async verifyOtp(phoneE164, code) {
      await wait();
      if (!/^\d{6}$/.test(code)) throw new ApiError('otp_invalid');
      const session = { user_id: 'demo-' + phoneE164.slice(-4), phone: phoneE164, demo: true };
      sessionStorage.setItem(KEY, JSON.stringify(session));
      world = null;
      ownerWorld = null;
      ownerPayWorld = null;
      emit('SIGNED_IN', session);
      return session;
    },

    async getSession() { return read(); },

    onAuthChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    async signOut() {
      sessionStorage.removeItem(KEY);
      world = null;
      emit('SIGNED_OUT', null);
    },

    async rpc(name, args = {}) {
      await wait(120);
      if (!navigator.onLine) throw new ApiError('network'); // behaves like the real client offline
      if (!read()) throw new ApiError('session_expired');
      const fn = rpcs[name];
      if (!fn) throw new ApiError('not_found');
      return structuredClone(fn(args));
    },

    /** Edge functions (pay-create / pay-status): the demo answers locally; nothing goes to Tap. */
    async functions(name, body = {}) {
      await wait(400);
      if (!navigator.onLine) throw new ApiError('network');
      if (!read()) throw new ApiError('session_expired');
      const fn = body?.kind === 'platform' ? platformEdge[name] : edge[name];
      if (!fn) throw new ApiError('not_found');
      return structuredClone(fn(body));
    },
  };
}
