// =============================================================================
// DEV-ONLY local preview adapter. Loaded ONLY when the page is opened on localhost /
// 127.0.0.1 with ?demo=1 (see demoRequested() in supabase.js). It never talks to any
// server and all data below is MADE UP. It must never be used as a production path.
//
// Sign in with any valid Saudi mobile; the OTP is any 6 digits. The number picks the role
// (same numbers as scripts/seed-demo.sql):
//   0500000101 owner · 0500000102 driver · 0500000104 attendant · 0500000105 parent
//   0500000001 platform owner · any other number = new parent (onboarding)
// =============================================================================

const KEY = 'busna.demo.session';

const COMPANY = { id: 'demo-co', name: 'نقل الواحة (تجريبي)' };

function riyadhNowIso(offsetMin = 0) {
  return new Date(Date.now() + offsetMin * 60_000).toISOString();
}

const PEOPLE = {
  '+966500000101': { home: 'company', memberships: [{ company_id: COMPANY.id, company_name: COMPANY.name, role: 'owner', full_name: 'فهد التجريبي' }] },
  '+966500000102': { home: 'crew', memberships: [{ company_id: COMPANY.id, company_name: COMPANY.name, role: 'driver', full_name: 'سالم السائق' }] },
  '+966500000104': { home: 'crew', memberships: [{ company_id: COMPANY.id, company_name: COMPANY.name, role: 'attendant', full_name: 'نورة المرافقة' }] },
  '+966500000105': { home: 'parent', full_name: 'أبو سارة', guardian_of: [{ company_id: COMPANY.id, company_name: COMPANY.name }] },
  '+966500000001': { home: 'platform', is_platform_admin: true },
};

function children() {
  return [
    {
      id: 'demo-sara', full_name: 'سارة', grade: 'الثالث', status: 'active', company_id: COMPANY.id,
      company_name: COMPANY.name, school_name: 'مدرسة الربيع (تجريبية)', home_stop_label: 'عند المسجد',
      board_code: '100001', relation: 'father', has_medical_note: true, medical_consent: true, trackable: true,
      guardians: [{ id: 'demo-g1', full_name: 'أبو سارة', relation: 'father', is_me: true }],
      today: [
        { trip_id: 'demo-t1', direction: 'to_school', trip_status: 'in_progress', child_status: 'boarded', boarded_at: riyadhNowIso(-12) },
        { trip_id: 'demo-t2', direction: 'to_home', trip_status: 'planned', child_status: 'expected' },
      ],
      receivers: [{ id: 'demo-r1', full_name: 'خالد (تجريبي)', relation: 'خال', phone: '+966500000199' }],
      absences: [],
    },
    {
      id: 'demo-omar', full_name: 'عمر', grade: 'الأول', status: 'active', company_id: COMPANY.id,
      company_name: COMPANY.name, school_name: 'مدرسة الربيع (تجريبية)', home_stop_label: 'عند السوق',
      board_code: '100002', relation: 'father', has_medical_note: false, medical_consent: false, trackable: false,
      guardians: [{ id: 'demo-g1', full_name: 'أبو سارة', relation: 'father', is_me: true }],
      today: [
        { trip_id: 'demo-t1', direction: 'to_school', trip_status: 'in_progress', child_status: 'absent' },
        { trip_id: 'demo-t2', direction: 'to_home', trip_status: 'planned', child_status: 'absent' },
      ],
      receivers: [],
      absences: [{ id: 'demo-a1', day: riyadhNowIso().slice(0, 10), direction: 'both' }],
    },
  ];
}

export function createDemoBackend(ApiError) {
  console.warn('[busna] DEMO MODE: made-up local data, no server. Dev only.');
  document.documentElement.dataset.demo = '1';
  const listeners = new Set();

  const read = () => {
    try { return JSON.parse(sessionStorage.getItem(KEY)); } catch { return null; }
  };
  const emit = (event, session) => listeners.forEach((cb) => cb(event, session));
  const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));

  const rpcs = {
    my_session() {
      const s = read();
      const p = PEOPLE[s.phone] || { home: 'onboarding' };
      return {
        user_id: s.user_id, phone: s.phone, full_name: p.full_name || null, policy_version: p.full_name ? 'v1' : null,
        is_platform_admin: !!p.is_platform_admin, memberships: p.memberships || [], guardian_of: p.guardian_of || [],
        home: p.home, today: riyadhNowIso().slice(0, 10),
      };
    },
    my_children() { return children(); },
    track_child({ p_student }) {
      if (p_student !== 'demo-sara') return { active: false };
      return {
        active: true, trip_id: 'demo-t1', direction: 'to_school', trip_status: 'in_progress', child_status: 'boarded',
        bus: { lat: 24.7205, lng: 46.6801, heading: 200, recorded_at: riyadhNowIso(-0.2), stale: false },
        target: { kind: 'school', lat: 24.7136, lng: 46.6753 }, distance_m: 900, eta_minutes: 4,
      };
    },
    my_trips_today() {
      return [{
        trip_id: 'demo-t1', company_id: COMPANY.id, route_name: 'مسار حي الورود', school_name: 'مدرسة الربيع (تجريبية)',
        bus_plate: 'ر ي ض 1001', bus_label: 'باص 1', direction: 'to_school', status: 'in_progress',
        started_at: riyadhNowIso(-25), my_role: 'driver',
        counts: { total: 2, expected: 0, boarded: 1, dropped: 0, no_show: 0, absent: 1 },
      }];
    },
    mark_notifications_read() { return 0; },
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
      emit('SIGNED_OUT', null);
    },

    async rpc(name, args = {}) {
      await wait(150);
      if (!read()) throw new ApiError('session_expired');
      const fn = rpcs[name];
      if (!fn) throw new ApiError('not_found');
      return structuredClone(fn(args));
    },
  };
}
