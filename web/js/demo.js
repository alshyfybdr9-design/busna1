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
//   0500000101 owner · 0500000102 driver · 0500000104 attendant · 0500000001 platform owner
//   any other number = new parent (name → consent → link with code 12345678)
// =============================================================================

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
  }

  return {
    person,
    children: isFamily ? [sara, omar] : [],
    notifications,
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
    const am = { trip_id: uid(), service_date: day, direction: 'to_school', trip_status: 'completed', board_method: 'code' };
    const pm = { trip_id: uid(), service_date: day, direction: 'to_home', trip_status: 'completed', board_method: 'code' };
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

export function createDemoBackend(ApiError) {
  console.warn('[busna] DEMO MODE: made-up local data, no server. Dev only.');
  document.documentElement.dataset.demo = '1';
  const listeners = new Set();
  let world = null;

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
    my_trips_today() {
      return [{
        trip_id: 'demo-t1', company_id: COMPANY.id, route_name: 'مسار حي الورود', school_name: SCHOOL_GIRLS.name,
        bus_plate: 'ر ي ض 1001', bus_label: 'باص 3', direction: 'to_school', status: 'in_progress',
        started_at: iso(-16 * MIN), my_role: 'driver',
        counts: { total: 12, expected: 5, boarded: 6, dropped: 0, no_show: 0, absent: 1 },
      }];
    },
  };

  return {
    mode: 'demo',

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
      if (!read()) throw new ApiError('session_expired');
      const fn = rpcs[name];
      if (!fn) throw new ApiError('not_found');
      return structuredClone(fn(args));
    },
  };
}
