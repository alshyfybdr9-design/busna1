// =============================================================================
// DEV-ONLY demo data for the company owner dashboard (loaded only through demo.js, which only
// loads on localhost with ?demo=1). Every function returns the SAME shape as the Postgres
// function of the same name in supabase/migrations/20261230000300_owner_dashboard.sql.
// All names, phones and plates below are MADE UP.
// =============================================================================

const MIN = 60_000;
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const riyadhDay = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const addDays = (day, n) => {
  const d = new Date(`${day}T12:00:00+03:00`);
  d.setUTCDate(d.getUTCDate() + n);
  return riyadhDay(d);
};
const at = (day, hhmm) => new Date(`${day}T${hhmm}:00+03:00`).toISOString();
const isSchoolDay = (day) => ![5, 6].includes(new Date(`${day}T12:00:00+03:00`).getUTCDay());
let seq = 0;
const id = (p) => `demo-${p}-${++seq}`;

// seeded random, so the demo looks the same on every load
function rng(seed) {
  let x = seed;
  return () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
}

const GIRLS = ['سارة', 'لينا', 'ريم', 'جود', 'لمى', 'دانة', 'رهف', 'شهد', 'غلا', 'نوف', 'هيا', 'مها', 'وعد', 'رغد', 'تالا', 'ليان', 'جنى', 'ديم', 'أسيل', 'العنود', 'جوري', 'سلمى'];
const BOYS = ['عمر', 'فيصل', 'عبدالله', 'خالد', 'سعود', 'تركي', 'ناصر', 'يوسف', 'محمد', 'سلمان', 'بدر', 'راكان', 'زياد', 'مشاري', 'نايف', 'عبدالعزيز', 'حمد', 'سلطان'];
const FAMILIES = ['العتيبي', 'القحطاني', 'الشهري', 'الدوسري', 'الحربي', 'الغامدي', 'الزهراني', 'السبيعي', 'المطيري', 'العنزي', 'الشمري', 'الرشيدي'];
const GRADES_G = ['الأول', 'الثاني', 'الثالث', 'الرابع', 'الخامس', 'السادس'];
const GRADES_B = ['الأول متوسط', 'الثاني متوسط', 'الثالث متوسط'];

export function buildOwnerWorld(company) {
  const today = riyadhDay();
  const R = rng(20261229);
  const pick = (arr) => arr[Math.floor(R() * arr.length)];

  const co = { id: company.id, name: company.name, phone: '+966500000101', city: 'الرياض', near_alert_minutes: 2, absence_cutoff_minutes: 30 };
  const schools = [
    { id: 'demo-sc1', name: 'مدارس الربيع الأهلية - بنات', district: 'الياسمين', address: null, lat: 24.7742, lng: 46.7386 },
    { id: 'demo-sc2', name: 'مدارس الربيع الأهلية - بنين', district: 'النرجس', address: null, lat: 24.7790, lng: 46.7310 },
  ];
  const buses = [
    { id: 'demo-b1', label: 'باص 1', plate_number: 'ر ي ض 4821', capacity: 24, is_active: true },
    { id: 'demo-b3', label: 'باص 3', plate_number: 'ر ي ض 5307', capacity: 30, is_active: true },
    { id: 'demo-b5', label: 'باص 5', plate_number: 'ر ي ض 6190', capacity: 24, is_active: true },
  ];
  const staff = [
    { member_id: 'demo-m0', user_id: 'demo-0101', role: 'owner', full_name: 'فهد القحطاني', phone: '+966500000101', is_active: true },
    { member_id: 'demo-m1', user_id: 'demo-u-reem', role: 'staff', full_name: 'ريم العنزي', phone: '+966551110001', is_active: true },
    { member_id: 'demo-m2', user_id: 'demo-0102', role: 'driver', full_name: 'سالم الدوسري', phone: '+966500000102', is_active: true },
    { member_id: 'demo-m3', user_id: 'demo-u-majed', role: 'driver', full_name: 'ماجد الحربي', phone: '+966551110003', is_active: true },
    { member_id: 'demo-m4', user_id: 'demo-u-faisal', role: 'driver', full_name: 'فيصل الشمري', phone: '+966551110004', is_active: true },
    { member_id: 'demo-m5', user_id: 'demo-0104', role: 'attendant', full_name: 'نورة السبيعي', phone: '+966500000104', is_active: true },
    { member_id: 'demo-m6', user_id: 'demo-u-munira', role: 'attendant', full_name: 'منيرة العتيبي', phone: '+966551110006', is_active: true },
    { member_id: 'demo-m7', user_id: 'demo-u-abdullah', role: 'driver', full_name: 'عبدالله الزهراني', phone: '+966551110007', is_active: false },
  ];
  const staffInvites = [
    { id: 'demo-si1', role: 'attendant', full_name: 'هيفاء الرشيدي', phone: '+966551110008', created_at: iso(-26 * 60 * MIN) },
    { id: 'demo-si2', role: 'driver', full_name: 'سعد العتيبي', phone: '+966551110009', created_at: iso(-9 * 24 * 60 * MIN) },
  ];
  const stop = (route, n, name, lat, lng) => ({ id: `demo-st-${route}-${n}`, route_id: route, seq: n, name, lat, lng });
  const routes = [
    { id: 'demo-r1', name: 'مسار الياسمين ١', school_id: 'demo-sc1', bus_id: 'demo-b3', default_driver_id: 'demo-0102', default_attendant_id: 'demo-0104',
      to_school_time: '06:30', to_home_time: '13:15', is_active: true,
      stops: [stop('r1', 1, 'عند مسجد الياسمين', 24.8221, 46.6405), stop('r1', 2, 'شارع الأمير سعود', 24.8183, 46.6461), stop('r1', 3, 'حديقة الياسمين', 24.8139, 46.6528),
        stop('r1', 4, 'عند صيدلية النهدي', 24.8096, 46.6587), stop('r1', 5, 'بوابة الحي الشرقية', 24.8052, 46.6640)] },
    { id: 'demo-r2', name: 'مسار النرجس ٢', school_id: 'demo-sc2', bus_id: 'demo-b5', default_driver_id: 'demo-u-majed', default_attendant_id: 'demo-u-munira',
      to_school_time: '06:15', to_home_time: '13:45', is_active: true,
      stops: [stop('r2', 1, 'دوار النرجس', 24.8390, 46.6705), stop('r2', 2, 'عند مدرسة تحفيظ', 24.8344, 46.6762), stop('r2', 3, 'شارع عثمان بن عفان', 24.8298, 46.6820),
        stop('r2', 4, 'مخطط الهدى', 24.8251, 46.6871)] },
    { id: 'demo-r3', name: 'مسار الملقا ١', school_id: 'demo-sc1', bus_id: 'demo-b1', default_driver_id: 'demo-u-faisal', default_attendant_id: null,
      to_school_time: '06:40', to_home_time: '13:30', is_active: true,
      stops: [stop('r3', 1, 'عند جامع الملقا', 24.8045, 46.6103), stop('r3', 2, 'شارع أنس بن مالك', 24.7998, 46.6170), stop('r3', 3, 'حديقة الملقا', 24.7951, 46.6236),
        stop('r3', 4, 'عند مخبز الحي', 24.7905, 46.6301)] },
  ];

  const students = [];
  const guardians = {};
  const addStudent = (first, school, grade, route, stopIdx, extra = {}) => {
    const fam = pick(FAMILIES);
    const s = {
      id: id('st'), full_name: `${first} ${pick(['محمد', 'عبدالله', 'سعد', 'فهد', 'ناصر', 'خالد'])} ${fam}`, grade, status: 'active',
      board_code: String(400000 + Math.floor(R() * 99999)), school_id: school, route_id: route, stop_id: route ? `demo-st-${route.slice(5)}-${stopIdx}` : null,
      direction: 'both', home_stop_label: pick(['عند باب العمارة', 'أمام البيت', 'عند البوابة', null]), medical: null, medical_consent: R() < 0.5,
      created_at: iso(-Math.floor(30 + R() * 200) * 24 * 60 * MIN), ...extra,
    };
    if (s.medical_consent && R() < 0.35) s.medical = pick(['حساسية من الفول السوداني (بيانات تجريبية)', 'ربو خفيف، معها بخاخ (بيانات تجريبية)', 'سكري نوع أول (بيانات تجريبية)']);
    const linked = R() < 0.85 || extra.linked;
    const father = R() < 0.6;
    guardians[s.id] = linked ? [{ id: id('g'), full_name: `${father ? 'أبو' : 'أم'} ${first}`, phone: `+9665${String(40000000 + Math.floor(R() * 9999999))}`, relation: father ? 'father' : 'mother' }] : [];
    students.push(s);
    return s;
  };
  GIRLS.forEach((g, i) => addStudent(g, 'demo-sc1', pick(GRADES_G), i < 12 ? 'demo-r1' : i < 20 ? 'demo-r3' : null, i < 12 ? (i % 5) + 1 : (i % 4) + 1));
  BOYS.forEach((b, i) => addStudent(b, 'demo-sc2', pick(GRADES_B), i < 16 ? 'demo-r2' : null, (i % 4) + 1));
  // a parent's requests waiting for approval, and one archived child
  addStudent('ميار', 'demo-sc1', 'الأول', null, null, { status: 'pending', board_code: String(480001) });
  addStudent('إياد', 'demo-sc2', 'الأول متوسط', null, null, { status: 'pending', board_code: String(480002) });
  addStudent('هتان', 'demo-sc2', 'الثالث متوسط', null, null, { status: 'inactive' });
  students[0].full_name = 'سارة محمد العتيبي';
  students[0].board_code = '418203';
  students[0].medical = 'حساسية من الفول السوداني (بيانات تجريبية)';
  students[0].medical_consent = true;

  const invites = { [students[5].id]: [{ id: 'demo-inv1', phone: '+966551239876', expires_at: iso(5 * 24 * 60 * MIN), created_at: iso(-2 * 24 * 60 * MIN) }] };
  const receivers = { [students[0].id]: [{ id: 'demo-rc1', full_name: 'خالد العتيبي', relation: 'العم', phone: '+966501234567' }] };

  // ----------------------------------------------------------------- trips today
  const trips = [];
  const mkTrip = (route, dir, status, scheduledMs, extra = {}) => {
    const r = routes.find((x) => x.id === route);
    const tr = {
      trip_id: id('trip'), service_date: today, direction: dir, status, scheduled_at: iso(scheduledMs),
      started_at: status === 'planned' ? null : iso(scheduledMs - 2 * MIN), ended_at: status === 'completed' ? iso(scheduledMs + 38 * MIN) : null,
      canceled_reason: null, route_id: route, bus_id: r.bus_id, driver_user_id: r.default_driver_id, attendant_user_id: r.default_attendant_id,
      position: null, alerts: [], students: [], ...extra,
    };
    tr.students = students.filter((s) => s.route_id === route && s.status === 'active').map((s, i) => ({
      student_id: s.id, status: 'expected', boarded_at: null, dropped_at: null, handed_to_name: null, handed_to_relation: null, resolution: null, i,
    }));
    trips.push(tr);
    return tr;
  };
  // the morning: all three ways to school are done (one child absent, one not recorded)
  const done1 = mkTrip('demo-r1', 'to_school', 'completed', -7 * 60 * MIN);
  done1.students.forEach((x, i) => Object.assign(x, i === 7 ? { status: 'absent' } : { status: 'dropped', boarded_at: iso((-415 + i) * MIN), dropped_at: iso(-385 * MIN) }));
  const done2 = mkTrip('demo-r2', 'to_school', 'completed', -7 * 60 * MIN - 15 * MIN);
  done2.students.forEach((x, i) => Object.assign(x, i === 3 ? { status: 'absent' } : { status: 'dropped', boarded_at: iso((-430 + i) * MIN), dropped_at: iso(-398 * MIN) }));
  const done3 = mkTrip('demo-r3', 'to_school', 'completed', -6 * 60 * MIN - 50 * MIN);
  done3.students.forEach((x, i) => Object.assign(x, i === 5 ? { status: 'no_show' } : { status: 'dropped', boarded_at: iso((-405 + i) * MIN), dropped_at: iso(-372 * MIN) }));
  // the way home, running now: some children handed over, the rest on board
  const running = mkTrip('demo-r1', 'to_home', 'in_progress', -20 * MIN, { position: { lat: 24.8139, lng: 46.6528, recorded_at: iso(-0.4 * MIN) } });
  running.students.forEach((x, i) => Object.assign(x, i === 7 ? { status: 'absent' } : i < 4
    ? { status: 'dropped', boarded_at: iso(-19 * MIN), dropped_at: iso((-9 + i) * MIN), handed_to_name: guardians[x.student_id][0]?.full_name || 'خالد العتيبي', handed_to_relation: 'father' }
    : { status: 'boarded', boarded_at: iso(-19 * MIN) }));
  // blocked: the driver tried to end the way home with a child still recorded on board
  const blocked = mkTrip('demo-r2', 'to_home', 'blocked', -50 * MIN, { position: { lat: 24.8251, lng: 46.6871, recorded_at: iso(-3 * MIN) } });
  blocked.students.forEach((x, i) => Object.assign(x, i === 9
    ? { status: 'boarded', boarded_at: iso(-48 * MIN) }
    : { status: 'dropped', boarded_at: iso(-48 * MIN), dropped_at: iso((-30 + i) * MIN), handed_to_name: guardians[x.student_id][0]?.full_name || 'ولي الأمر', handed_to_relation: 'father' }));
  const leftChild = students.find((s) => s.id === blocked.students[9].student_id);
  // the child left on board has a guardian and an authorized receiver (N-5: collected at the office = someone on the list)
  if (!guardians[leftChild.id].length) {
    guardians[leftChild.id] = [{ id: id('g'), full_name: `أبو ${leftChild.full_name.split(' ')[0]}`, phone: '+966551119901', relation: 'father' }];
  }
  receivers[leftChild.id] = [{ id: 'demo-rc2', full_name: 'منصور الرشيدي', relation: 'العم', phone: null }];
  mkTrip('demo-r3', 'to_home', 'planned', 25 * MIN);
  const alerts = [{
    id: 'demo-al1', kind: 'child_left_onboard', created_at: iso(-6 * MIN), acknowledged_at: null, trip_id: blocked.trip_id,
    data: { students: [{ student_id: leftChild.id, full_name: leftChild.full_name }], driver_user_id: 'demo-u-majed' },
  }];

  const holidays = [
    { id: 'demo-h1', starts_on: addDays(today, 7), ends_on: addDays(today, 8), title: 'إجازة منتصف الفصل' },
    { id: 'demo-h2', starts_on: addDays(today, -12), ends_on: addDays(today, -12), title: 'إجازة اليوم الوطني' },
  ];
  const announcements = [
    { id: 'demo-an1', title: 'تأخير رحلة الذهاب بكرة', body: 'رحلة الذهاب في مسار النرجس ٢ تتأخر 10 دقائق بكرة بسبب صيانة الباص.', audience: 'route', target_id: 'demo-r2', created_at: iso(-20 * 60 * MIN), recipients: 15, created_by_name: 'ريم العنزي' },
    { id: 'demo-an2', title: 'انصراف مبكر يوم الخميس', body: 'يوم الخميس الجاي الانصراف الساعة 11:30 بسبب الاختبارات، ورحلة العودة تتقدم.', audience: 'school', target_id: 'demo-sc1', created_at: iso(-2 * 24 * 60 * MIN), recipients: 19, created_by_name: 'فهد القحطاني' },
    { id: 'demo-an3', title: 'رقم الشركة الجديد', body: 'للتواصل مع الشركة على مدار الأسبوع: 0500000101', audience: 'all', target_id: null, created_at: iso(-9 * 24 * 60 * MIN), recipients: 34, created_by_name: 'فهد القحطاني' },
  ];
  const absences = [
    { day: today, student_id: students[7].id, direction: 'both', reason: 'موعد طبي', created_at: iso(-14 * 60 * MIN) },
    { day: today, student_id: students[25].id, direction: 'to_home', reason: null, created_at: iso(-3 * 60 * MIN) },
  ];
  const medicalLog = [
    { viewed_at: iso(-26 * 60 * MIN), student_id: students[0].id, viewer: 'نورة السبيعي', role: 'attendant', allowed: true },
    { viewed_at: iso(-3 * 24 * 60 * MIN), student_id: students[0].id, viewer: 'فهد القحطاني', role: 'owner', allowed: true },
  ];
  const audit = [
    { at: iso(-6 * MIN), action: 'trip.blocked', entity: 'trip', actor: 'ماجد الحربي' },
    { at: iso(-18 * MIN), action: 'trip.start', entity: 'trip', actor: 'سالم الدوسري' },
    { at: iso(-20 * 60 * MIN), action: 'announcement.send', entity: 'announcement', actor: 'ريم العنزي' },
    { at: iso(-26 * 60 * MIN), action: 'staff.invite', entity: 'staff_invite', actor: 'فهد القحطاني' },
  ];
  return { co, schools, buses, staff, staffInvites, routes, students, guardians, invites, receivers, trips, alerts, holidays, announcements, absences, medicalLog, audit, today };
}

/** RPCs for the owner dashboard. W() returns the world; fail(code) throws ApiError. */
export function ownerRpcs({ W, fail, me }) {
  const company = (p) => { const w = W(); if (p !== w.co.id) fail('not_found'); return w; };
  const memberName = (w, uid) => w.staff.find((m) => m.user_id === uid && ['driver', 'attendant'].includes(m.role))?.full_name
    || w.staff.find((m) => m.user_id === uid)?.full_name || null;
  const memberPhone = (w, uid) => w.staff.find((m) => m.user_id === uid)?.phone || null;
  const route = (w, rid) => w.routes.find((r) => r.id === rid);
  const school = (w, sid) => w.schools.find((s) => s.id === sid);
  const bus = (w, bid) => w.buses.find((b) => b.id === bid);
  const stopOf = (w, sid) => w.routes.flatMap((r) => r.stops).find((s) => s.id === sid);
  const busLabel = (w, bid) => { const b = bus(w, bid); return b ? (b.label || b.plate_number) : null; };
  const companyJson = (w) => ({ ...w.co });
  const myRole = () => (me().role === 'staff' ? 'staff' : 'owner');
  const counts = (tr) => {
    const c = { total: tr.students.length, expected: 0, boarded: 0, dropped: 0, no_show: 0, absent: 0 };
    tr.students.forEach((x) => { c[x.status] += 1; });
    return c;
  };
  const tripRow = (w, tr) => ({
    trip_id: tr.trip_id, service_date: tr.service_date, direction: tr.direction, status: tr.status, scheduled_at: tr.scheduled_at,
    started_at: tr.started_at, ended_at: tr.ended_at, canceled_reason: tr.canceled_reason, route_id: tr.route_id,
    route_name: route(w, tr.route_id)?.name, bus_id: tr.bus_id, bus_label: busLabel(w, tr.bus_id),
    driver_user_id: tr.driver_user_id, driver_name: memberName(w, tr.driver_user_id),
    attendant_user_id: tr.attendant_user_id, attendant_name: memberName(w, tr.attendant_user_id), counts: counts(tr),
  });
  const tripOf = (w, tid) => w.trips.find((x) => x.trip_id === tid) || fail('not_found');
  const studentOf = (w, sid) => w.students.find((s) => s.id === sid) || fail('not_found');
  const ownerOnly = () => { if (myRole() !== 'owner') fail('not_found'); };
  const audit = (w, action, entity) => w.audit.unshift({ at: new Date().toISOString(), action, entity, actor: me().full_name });
  const checkCrew = (w, uid, role) => {
    if (uid && !w.staff.some((m) => m.user_id === uid && m.role === role && m.is_active)) fail('invalid_crew');
  };
  const studentsOnRoute = (w, rid) => w.students.filter((s) => s.route_id === rid && s.status === 'active');
  const text = (v, max) => { const s = String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max); return s || null; };
  const phone = (v) => {
    const d = String(v ?? '').replace(/[\s-]/g, '');
    const m = /^(?:\+?966|0)?5(\d{8})$/.exec(d);
    return m ? `+9665${m[1]}` : null;
  };

  return {
    owner_overview({ p_company }) {
      const w = company(p_company);
      const alerts = w.alerts.filter((a) => !a.resolved_at).map((a) => {
        const tr = w.trips.find((x) => x.trip_id === a.trip_id);
        const ids = a.data.student_id ? [a.data.student_id] : (a.data.students || []).map((x) => x.student_id);
        return {
          id: a.id, kind: a.kind, created_at: a.created_at, acknowledged_at: a.acknowledged_at, trip_id: a.trip_id,
          direction: tr?.direction ?? null, trip_status: tr?.status ?? null, route_name: tr ? route(w, tr.route_id).name : null,
          bus_label: tr ? busLabel(w, tr.bus_id) : null, driver_name: tr ? memberName(w, tr.driver_user_id) : null,
          driver_phone: tr ? memberPhone(w, tr.driver_user_id) : null, note: a.data.note ?? null,
          lat: a.data.lat ?? tr?.position?.lat ?? null, lng: a.data.lng ?? tr?.position?.lng ?? null,
          position_at: tr?.position?.recorded_at ?? null,
          students: ids.map((sid) => ({ student_id: sid, full_name: studentOf(w, sid).full_name, status: tr?.students.find((x) => x.student_id === sid)?.status ?? null }))
            .sort((x, y) => x.full_name.localeCompare(y.full_name, 'ar')),
        };
      });
      const today = w.trips.filter((x) => x.service_date === w.today);
      const run = today.filter((x) => ['in_progress', 'blocked'].includes(x.status)).map((tr) => {
        const c = counts(tr);
        const left = new Set(tr.students.filter((x) => (tr.direction === 'to_school' ? x.status === 'expected' : x.status === 'boarded'))
          .map((x) => studentOf(w, x.student_id).stop_id)).size + (tr.direction === 'to_school' && c.boarded ? 1 : 0);
        return {
          trip_id: tr.trip_id, direction: tr.direction, status: tr.status, started_at: tr.started_at, route_name: route(w, tr.route_id).name,
          bus_label: busLabel(w, tr.bus_id), driver_name: memberName(w, tr.driver_user_id), driver_phone: memberPhone(w, tr.driver_user_id),
          on_board: c.boarded, total: c.total - c.absent,
          done: c.dropped + c.no_show + (tr.direction === 'to_school' ? c.boarded : 0),
          stops_left: left, last_position_at: tr.position?.recorded_at ?? null,
        };
      });
      return {
        company: companyJson(w),
        my_role: myRole(),
        alerts: alerts.sort((a, b) => b.created_at.localeCompare(a.created_at)),
        running: run,
        kpis: {
          trips_today: today.filter((x) => x.status !== 'canceled').length,
          running: run.length,
          on_board_now: run.reduce((n, r) => n + r.on_board, 0),
          absent_today: new Set(w.absences.filter((a) => a.day === w.today).map((a) => a.student_id)).size,
          not_boarded: today.reduce((n, tr) => n + counts(tr).no_show, 0),
        },
        follow_up: { pending_students: w.students.filter((s) => s.status === 'pending').length },
      };
    },

    owner_students({ p_company }) {
      const w = company(p_company);
      return w.students.map((s) => {
        const r = route(w, s.route_id);
        return {
          id: s.id, full_name: s.full_name, grade: s.grade, status: s.status, board_code: s.board_code,
          school_id: s.school_id, school_name: school(w, s.school_id)?.name ?? null,
          route_id: r ? r.id : null, route_name: r ? r.name : null, stop_id: r ? s.stop_id : null, stop_name: r ? stopOf(w, s.stop_id)?.name ?? null : null,
          direction: r ? s.direction : null, guardians: (w.guardians[s.id] || []).length,
          open_invites: (w.invites[s.id] || []).length, has_medical_note: !!s.medical, created_at: s.created_at,
        };
      }).sort((a, b) => (a.status === 'inactive') - (b.status === 'inactive') || a.full_name.localeCompare(b.full_name, 'ar'));
    },

    owner_student({ p_student }) {
      const w = W();
      const s = studentOf(w, p_student);
      const r = route(w, s.route_id);
      return {
        id: s.id, full_name: s.full_name, grade: s.grade, status: s.status, board_code: s.board_code, home_stop_label: s.home_stop_label,
        school_id: s.school_id, school_name: school(w, s.school_id)?.name ?? null, company_name: w.co.name,
        route_id: r ? r.id : null, route_name: r ? r.name : null, stop_id: r ? s.stop_id : null, stop_name: r ? stopOf(w, s.stop_id)?.name ?? null : null,
        direction: r ? s.direction : 'both', has_medical_note: !!s.medical, medical_consent: !!s.medical_consent,
        guardians: (w.guardians[s.id] || []).map((g) => ({ ...g })),
        receivers: (w.receivers[s.id] || []).map((x) => ({ ...x })),
        invites: (w.invites[s.id] || []).map((x) => ({ ...x })),
      };
    },

    owner_setup({ p_company }) {
      const w = company(p_company);
      const owner = myRole() === 'owner';
      return {
        company: companyJson(w),
        my_role: myRole(),
        schools: w.schools.map((s) => ({ ...s, students: w.students.filter((x) => x.school_id === s.id && x.status !== 'inactive').length,
          routes: w.routes.filter((r) => r.school_id === s.id).length })).sort((a, b) => a.name.localeCompare(b.name, 'ar')),
        buses: w.buses.map((b) => ({ ...b, routes: w.routes.filter((r) => r.bus_id === b.id && r.is_active).length })),
        routes: w.routes.map((r) => ({
          id: r.id, name: r.name, is_active: r.is_active, school_id: r.school_id, school_name: school(w, r.school_id)?.name,
          bus_id: r.bus_id, bus_label: busLabel(w, r.bus_id), default_driver_id: r.default_driver_id, driver_name: memberName(w, r.default_driver_id),
          default_attendant_id: r.default_attendant_id, attendant_name: memberName(w, r.default_attendant_id),
          to_school_time: r.to_school_time, to_home_time: r.to_home_time, students: studentsOnRoute(w, r.id).length,
          stops: r.stops.map((st) => ({ id: st.id, seq: st.seq, name: st.name, lat: st.lat, lng: st.lng,
            students: w.students.filter((s) => s.stop_id === st.id && s.route_id === r.id && s.status !== 'inactive')
              .map((s) => ({ id: s.id, full_name: s.full_name, direction: s.direction })).sort((a, b) => a.full_name.localeCompare(b.full_name, 'ar')) })),
        })),
        staff: w.staff.map((m) => ({ ...m, is_me: m.user_id === me().user_id })),
        staff_invites: owner ? w.staffInvites.map((i) => {
          const expires = new Date(Date.parse(i.created_at) + 7 * 24 * 60 * MIN).toISOString();
          return { ...i, expires_at: expires, state: i.declined ? 'declined' : Date.parse(expires) <= Date.now() ? 'expired' : 'open' };
        }).map(({ declined, ...i }) => i) : [],
        holidays: w.holidays.filter((x) => x.ends_on >= addDays(w.today, -30)).sort((a, b) => a.starts_on.localeCompare(b.starts_on)),
      };
    },

    owner_trips({ p_company, p_from, p_to }) {
      const w = company(p_company);
      const from = p_from || w.today;
      const to = p_to || addDays(from, 7);
      if (to < from) fail('invalid_date');
      return w.trips.filter((x) => x.service_date >= from && x.service_date <= to)
        .sort((a, b) => a.service_date.localeCompare(b.service_date) || (a.scheduled_at || '').localeCompare(b.scheduled_at || ''))
        .map((tr) => tripRow(w, tr));
    },

    owner_trip({ p_trip }) {
      const w = W();
      const tr = tripOf(w, p_trip);
      return {
        ...tripRow(w, tr),
        position: tr.position ? { ...tr.position } : null,
        students: tr.students.map((x) => {
          const s = studentOf(w, x.student_id);
          const st = stopOf(w, s.stop_id);
          return { student_id: s.id, full_name: s.full_name, stop_name: st?.name ?? null, stop_seq: st?.seq ?? null, status: x.status,
            boarded_at: x.boarded_at, dropped_at: x.dropped_at, handed_to_name: x.handed_to_name, handed_to_relation: x.handed_to_relation, resolution: x.resolution };
        }).sort((a, b) => (a.stop_seq ?? 99) - (b.stop_seq ?? 99) || a.full_name.localeCompare(b.full_name, 'ar')),
        alerts: w.alerts.filter((a) => a.trip_id === tr.trip_id && !a.resolved_at).map((a) => ({ id: a.id, kind: a.kind, created_at: a.created_at })),
      };
    },

    owner_announcements({ p_company }) {
      const w = company(p_company);
      return w.announcements.map((a) => ({
        ...a, target_name: a.audience === 'route' ? route(w, a.target_id)?.name : a.audience === 'school' ? school(w, a.target_id)?.name : null,
      }));
    },

    owner_report({ p_company, p_kind, p_from, p_to }) {
      const w = company(p_company);
      if (['medical_log', 'audit'].includes(p_kind)) ownerOnly();
      if (!p_from || !p_to || p_to < p_from) fail('invalid_date');
      const days = [];
      for (let d = p_from; d <= p_to && d <= w.today; d = addDays(d, 1)) if (isSchoolDay(d)) days.push(d);
      const R = rng(7);
      let rows;
      if (p_kind === 'attendance') {
        rows = days.map((d) => {
          if (d === w.today) {
            const tt = w.trips.filter((x) => x.service_date === d && x.status !== 'canceled');
            const all = tt.flatMap((x) => x.students);
            return { day: d, trips: tt.length, expected: all.filter((x) => x.status !== 'absent').length,
              boarded: all.filter((x) => ['boarded', 'dropped'].includes(x.status)).length, no_show: all.filter((x) => x.status === 'no_show').length,
              absent: all.filter((x) => x.status === 'absent').length };
          }
          const absent = Math.floor(R() * 4);
          const noShow = Math.floor(R() * 2);
          return { day: d, trips: 6, expected: 72 - absent, boarded: 72 - absent - noShow, no_show: noShow, absent };
        });
      } else if (p_kind === 'on_time') {
        rows = days.flatMap((d) => w.routes.flatMap((r) => ['to_school', 'to_home'].map((dir) => {
          const tr = d === w.today ? w.trips.find((x) => x.route_id === r.id && x.direction === dir) : null;
          const sched = at(d, dir === 'to_school' ? r.to_school_time : r.to_home_time);
          const late = Math.floor(R() * 9);
          return tr ? { day: d, route: r.name, direction: dir, status: tr.status, scheduled_at: tr.scheduled_at, started_at: tr.started_at, ended_at: tr.ended_at,
            late_minutes: tr.started_at ? Math.max(0, Math.round((Date.parse(tr.started_at) - Date.parse(tr.scheduled_at)) / MIN)) : null }
            : { day: d, route: r.name, direction: dir, status: 'completed', scheduled_at: sched, started_at: new Date(Date.parse(sched) + late * MIN).toISOString(),
              ended_at: new Date(Date.parse(sched) + (40 + late) * MIN).toISOString(), late_minutes: late };
        })));
      } else if (p_kind === 'absences') {
        rows = w.absences.filter((a) => a.day >= p_from && a.day <= p_to)
          .map((a) => ({ day: a.day, student: studentOf(w, a.student_id).full_name, direction: a.direction, reason: a.reason, reported_at: a.created_at }));
      } else if (p_kind === 'handovers') {
        rows = w.trips.filter((x) => x.direction === 'to_home' && x.service_date >= p_from && x.service_date <= p_to)
          .flatMap((tr) => tr.students.filter((x) => x.status === 'dropped').map((x) => ({
            day: tr.service_date, student: studentOf(w, x.student_id).full_name, route: route(w, tr.route_id).name, dropped_at: x.dropped_at,
            receiver: x.handed_to_name, relation: x.handed_to_relation, method: x.resolution ? null : 'guardian', resolution: x.resolution,
            by: memberName(w, tr.attendant_user_id) })));
      } else if (p_kind === 'medical_log') {
        rows = w.medicalLog.map((l) => ({ viewed_at: l.viewed_at, student: studentOf(w, l.student_id).full_name, viewer: l.viewer, role: l.role, allowed: l.allowed }));
      } else if (p_kind === 'audit') {
        rows = w.audit.map((a) => ({ ...a }));
      } else fail('invalid_input');
      return { kind: p_kind, from: p_from, to: p_to, rows };
    },

    // ------------------------------------------------------------------ writes
    save_company_settings({ p_company, p_name, p_phone, p_near_alert_minutes, p_absence_cutoff_minutes }) {
      const w = company(p_company);
      ownerOnly();
      const name = text(p_name, 120);
      if (!name || name.length < 2) fail('invalid_input');
      if (p_phone && !phone(p_phone)) fail('invalid_phone');
      Object.assign(w.co, { name, phone: p_phone ? phone(p_phone) : null, near_alert_minutes: p_near_alert_minutes, absence_cutoff_minutes: p_absence_cutoff_minutes });
      audit(w, 'company.settings', 'company');
      return companyJson(w);
    },
    save_school({ p_company, p_school, p_name, p_district, p_lat, p_lng }) {
      const w = company(p_company);
      const name = text(p_name, 120);
      if (!name || name.length < 2) fail('invalid_input');
      if (p_school) {
        const s = school(w, p_school) || fail('not_found');
        Object.assign(s, { name, district: text(p_district, 60), lat: p_lat ?? null, lng: p_lng ?? null });
        return s.id;
      }
      const s = { id: id('sc'), name, district: text(p_district, 60), address: null, lat: p_lat ?? null, lng: p_lng ?? null };
      w.schools.push(s);
      return s.id;
    },
    delete_school({ p_school }) {
      const w = W();
      school(w, p_school) || fail('not_found');
      if (w.students.some((s) => s.school_id === p_school) || w.routes.some((r) => r.school_id === p_school)) fail('in_use');
      w.schools = w.schools.filter((s) => s.id !== p_school);
    },
    save_bus({ p_company, p_bus, p_label, p_plate, p_capacity }) {
      const w = company(p_company);
      const plate = text(p_plate, 20);
      if (!plate || plate.length < 2 || (p_capacity != null && (p_capacity < 1 || p_capacity > 100))) fail('invalid_input');
      if (w.buses.some((b) => b.plate_number === plate && b.id !== p_bus)) fail('plate_taken');
      if (p_bus) {
        const b = bus(w, p_bus) || fail('not_found');
        Object.assign(b, { label: text(p_label, 40), plate_number: plate, capacity: p_capacity ?? null });
        return b.id;
      }
      const b = { id: id('bus'), label: text(p_label, 40), plate_number: plate, capacity: p_capacity ?? null, is_active: true };
      w.buses.push(b);
      return b.id;
    },
    set_bus_active({ p_bus, p_active }) {
      const w = W();
      const b = bus(w, p_bus) || fail('not_found');
      if (!p_active && w.routes.some((r) => r.bus_id === p_bus && r.is_active)) fail('in_use');
      b.is_active = !!p_active;
    },
    save_route({ p_company, p_route, p_name, p_school, p_bus, p_driver, p_attendant, p_to_school_time, p_to_home_time }) {
      const w = company(p_company);
      if (p_route && !route(w, p_route)) fail('not_found');
      const name = text(p_name, 80);
      if (!name || name.length < 2 || !school(w, p_school) || (p_driver && p_driver === p_attendant)) fail('invalid_input');
      if (p_bus && !bus(w, p_bus)?.is_active) fail('invalid_input');
      checkCrew(w, p_driver, 'driver');
      checkCrew(w, p_attendant, 'attendant');
      const fields = { name, school_id: p_school, bus_id: p_bus || null, default_driver_id: p_driver || null, default_attendant_id: p_attendant || null,
        to_school_time: p_to_school_time ? p_to_school_time.slice(0, 5) : null, to_home_time: p_to_home_time ? p_to_home_time.slice(0, 5) : null };
      if (p_route) { Object.assign(route(w, p_route), fields); return p_route; }
      const r = { id: id('r'), is_active: true, stops: [], ...fields };
      w.routes.push(r);
      return r.id;
    },
    set_route_active({ p_route, p_active }) {
      const w = W();
      (route(w, p_route) || fail('not_found')).is_active = !!p_active;
    },
    save_route_stops({ p_route, p_stops }) {
      const w = W();
      const r = route(w, p_route) || fail('not_found');
      if (!Array.isArray(p_stops)) fail('invalid_input');
      const next = p_stops.map((e, i) => {
        const name = text(e.name, 80);
        if (!name) fail('invalid_input');
        if (e.id) {
          const st = r.stops.find((x) => x.id === e.id) || fail('invalid_input');
          return { ...st, seq: i + 1, name, lat: e.lat ?? null, lng: e.lng ?? null };
        }
        return { id: id('stop'), route_id: r.id, seq: i + 1, name, lat: e.lat ?? null, lng: e.lng ?? null };
      });
      const keep = new Set(next.map((x) => x.id));
      if (w.students.some((s) => s.route_id === r.id && s.stop_id && !keep.has(s.stop_id))) fail('in_use');
      r.stops = next;
      return next.map(({ id: sid, seq: n, name, lat, lng }) => ({ id: sid, seq: n, name, lat, lng }));
    },
    save_student({ p_company, p_student, p_full_name, p_grade, p_school, p_home_stop_label }) {
      const w = company(p_company);
      if (p_student && !w.students.some((s) => s.id === p_student)) fail('not_found');
      const name = text(p_full_name, 80);
      if (!name || name.length < 2 || (p_school && !school(w, p_school))) fail('invalid_input');
      const fields = { full_name: name, grade: text(p_grade, 30), school_id: p_school || null, home_stop_label: text(p_home_stop_label, 120) };
      if (p_student) { Object.assign(studentOf(w, p_student), fields); return p_student; }
      const s = { id: id('st'), status: 'active', board_code: String(500000 + Math.floor(Math.random() * 99999)), route_id: null, stop_id: null,
        direction: 'both', medical: null, medical_consent: false, created_at: new Date().toISOString(), ...fields };
      w.students.push(s);
      w.guardians[s.id] = [];
      return s.id;
    },
    set_student_status({ p_student, p_status }) {
      const w = W();
      const s = studentOf(w, p_student);
      if (!['active', 'inactive'].includes(p_status)) fail('invalid_input');
      s.status = p_status;
      if (p_status === 'inactive') w.invites[s.id] = [];
    },
    approve_student({ p_student }) {
      const w = W();
      const s = studentOf(w, p_student);
      if (s.status === 'pending') s.status = 'active';
      if (w.requests) delete w.requests[p_student];
    },
    reject_student_request({ p_student }) {
      const w = W();
      const s = studentOf(w, p_student);
      if (s.status !== 'pending') fail('not_found');
      w.students = w.students.filter((x) => x.id !== p_student);
      if (w.requests) delete w.requests[p_student];
    },
    owner_student_requests() {
      const w = W();
      return w.students.filter((s) => s.status === 'pending').map((s) => ({
        student_id: s.id, full_name: s.full_name, school_name: w.requests?.[s.id]?.school_name || null, district: w.requests?.[s.id]?.district || null,
        note: w.requests?.[s.id]?.note || null, guardian_name: w.requests?.[s.id]?.guardian_name || 'ولي أمر تجريبي', guardian_phone: '+966500000077',
        relation: 'father', created_at: s.created_at || new Date().toISOString() }));
    },
    correct_trip_record({ p_trip, p_student, p_to, p_reason }) {
      const w = W();
      if (myRole() !== 'owner') fail('not_found');
      const tr = tripOf(w, p_trip);
      const x = tr.students.find((y) => y.student_id === p_student) || fail('not_found');
      if (!['in_progress', 'blocked'].includes(tr.status)) fail('trip_not_running');
      if (!['wrong_child', 'mistake', 'other'].includes(p_reason)) fail('invalid_input');
      if (p_to === 'boarded' && ['dropped', 'no_show'].includes(x.status)) Object.assign(x, { status: 'boarded', dropped_at: null, handed_to_name: null, handed_to_relation: null });
      else if (p_to === 'not_boarded' && x.status === 'boarded') Object.assign(x, { status: 'no_show', boarded_at: null });
      else fail('invalid_state');
      audit(w, 'trip.correction', 'trip');
      return { ok: true, student_id: p_student, status: x.status };
    },
    assign_student({ p_student, p_route, p_stop, p_direction }) {
      const w = W();
      const s = studentOf(w, p_student);
      if (p_route) {
        const r = route(w, p_route) || fail('not_found');
        if (!r.stops.some((x) => x.id === p_stop)) fail('invalid_input');
      }
      Object.assign(s, { route_id: p_route || null, stop_id: p_route ? p_stop : null, direction: p_direction || 'both' });
    },
    create_invite({ p_student, p_phone }) {
      const w = W();
      const s = studentOf(w, p_student);
      if (s.status === 'inactive') fail('not_found');
      const p = phone(p_phone) || fail('invalid_phone');
      const code = String(Math.floor(10000000 + Math.random() * 89999999));
      const inv = { id: id('inv'), phone: p, expires_at: new Date(Date.now() + 7 * 24 * 60 * MIN).toISOString(), created_at: new Date().toISOString() };
      w.invites[s.id] = [inv, ...(w.invites[s.id] || []).filter((x) => x.phone !== p)];
      return { invite_id: inv.id, code, expires_at: inv.expires_at, phone: p };
    },
    revoke_invite({ p_invite }) {
      const w = W();
      for (const k of Object.keys(w.invites)) w.invites[k] = w.invites[k].filter((x) => x.id !== p_invite);
    },
    set_student_medical_note({ p_student, p_notes }) {
      const w = W();
      const s = studentOf(w, p_student);
      const v = text(p_notes, 1000);
      if (v && !s.medical_consent) fail('consent_required');
      s.medical = v;
    },
    invite_staff({ p_company, p_phone, p_role, p_full_name }) {
      const w = company(p_company);
      ownerOnly();
      const p = phone(p_phone) || fail('invalid_phone');
      const name = text(p_full_name, 80);
      if (!['staff', 'driver', 'attendant'].includes(p_role) || !name || name.length < 2) fail('invalid_input');
      // N-1: always a pending invite (the person accepts in the app), whatever the phone
      w.staffInvites = w.staffInvites.filter((i) => !(i.phone === p && i.role === p_role));
      const inv = { id: id('si'), role: p_role, full_name: name, phone: p, created_at: new Date().toISOString() };
      w.staffInvites.unshift(inv);
      return { status: 'pending', invite_id: inv.id, expires_at: new Date(Date.now() + 7 * 24 * 60 * MIN).toISOString() };
    },
    revoke_staff_invite({ p_invite }) {
      const w = W();
      ownerOnly();
      w.staffInvites = w.staffInvites.filter((i) => i.id !== p_invite);
    },
    set_member_active({ p_member, p_active }) {
      const w = W();
      ownerOnly();
      const m = w.staff.find((x) => x.member_id === p_member) || fail('not_found');
      if (m.role === 'owner' || m.user_id === me().user_id) fail('invalid_input');
      m.is_active = !!p_active;
    },
    assign_trip({ p_trip, p_bus, p_driver, p_attendant }) {
      const w = W();
      const tr = tripOf(w, p_trip);
      if (tr.status !== 'planned' || tr.service_date < w.today) fail('trip_not_planned');
      if (!p_driver || p_driver === p_attendant) fail('invalid_input');
      if (p_bus && !bus(w, p_bus)?.is_active) fail('invalid_input');
      checkCrew(w, p_driver, 'driver');
      checkCrew(w, p_attendant, 'attendant');
      Object.assign(tr, { bus_id: p_bus || null, driver_user_id: p_driver, attendant_user_id: p_attendant || null });
      return tripRow(w, tr);
    },
    cancel_trip({ p_trip, p_reason }) {
      const w = W();
      const tr = tripOf(w, p_trip);
      if (tr.status !== 'planned' || tr.service_date < w.today) fail('trip_not_planned');
      tr.status = 'canceled';
      tr.canceled_reason = text(p_reason, 120);
      const notified = new Set(tr.students.filter((x) => x.status === 'expected').flatMap((x) => (w.guardians[x.student_id] || []).map((g) => g.id))).size;
      return { ok: true, status: 'canceled', notified };
    },
    create_day_trips({ p_company, p_day }) {
      const w = company(p_company);
      const day = p_day || w.today;
      if (!isSchoolDay(day) || w.holidays.some((x) => day >= x.starts_on && day <= x.ends_on)) return 0;
      let n = 0;
      for (const r of w.routes.filter((x) => x.is_active)) {
        for (const dir of ['to_school', 'to_home']) {
          if (w.trips.some((x) => x.route_id === r.id && x.service_date === day && x.direction === dir)) continue;
          const time = dir === 'to_school' ? r.to_school_time : r.to_home_time;
          w.trips.push({
            trip_id: id('trip'), service_date: day, direction: dir, status: 'planned', scheduled_at: time ? at(day, time) : null, started_at: null,
            ended_at: null, canceled_reason: null, route_id: r.id, bus_id: r.bus_id, driver_user_id: r.default_driver_id, attendant_user_id: r.default_attendant_id,
            position: null, alerts: [],
            students: studentsOnRoute(w, r.id).filter((s) => ['both', dir].includes(s.direction)).map((s) => ({ student_id: s.id, status: 'expected' })),
          });
          n += 1;
        }
      }
      return n;
    },
    save_holiday({ p_company, p_holiday, p_starts_on, p_ends_on, p_title }) {
      const w = company(p_company);
      const title = text(p_title, 80);
      if (!title || !p_starts_on || !p_ends_on || p_ends_on < p_starts_on || p_ends_on < w.today) fail('invalid_input');
      let hId = p_holiday;
      if (p_holiday) Object.assign(w.holidays.find((x) => x.id === p_holiday) || fail('not_found'), { starts_on: p_starts_on, ends_on: p_ends_on, title });
      else { hId = id('h'); w.holidays.push({ id: hId, starts_on: p_starts_on, ends_on: p_ends_on, title }); }
      let n = 0;
      for (const tr of w.trips) {
        if (tr.status === 'planned' && tr.service_date >= p_starts_on && tr.service_date <= p_ends_on && tr.service_date >= w.today) {
          tr.status = 'canceled';
          tr.canceled_reason = title;
          n += 1;
        }
      }
      return { id: hId, canceled_trips: n };
    },
    delete_holiday({ p_holiday }) {
      const w = W();
      w.holidays = w.holidays.filter((x) => x.id !== p_holiday);
    },
    post_announcement({ p_company, p_audience, p_target, p_body, p_title }) {
      const w = company(p_company);
      const body = text(p_body, 1000);
      if (!body || !['all', 'school', 'route'].includes(p_audience) || (p_audience === 'all') !== !p_target) fail('invalid_input');
      if (p_audience === 'route' && !route(w, p_target)) fail('not_found');
      if (p_audience === 'school' && !school(w, p_target)) fail('not_found');
      const kids = w.students.filter((s) => s.status === 'active' && (p_audience === 'all'
        || (p_audience === 'school' && s.school_id === p_target) || (p_audience === 'route' && s.route_id === p_target)));
      const recipients = new Set(kids.flatMap((s) => (w.guardians[s.id] || []).map((g) => g.phone))).size;
      const a = { id: id('an'), title: text(p_title, 80) || body.slice(0, 60), body, audience: p_audience, target_id: p_target || null,
        created_at: new Date().toISOString(), recipients, created_by_name: me().full_name };
      w.announcements.unshift(a);
      return { id: a.id, recipients };
    },
    ack_alert({ p_alert }) {
      const w = W();
      const a = w.alerts.find((x) => x.id === p_alert) || fail('not_found');
      a.acknowledged_at = a.acknowledged_at || new Date().toISOString();
    },
    resolve_alert({ p_alert }) {
      const w = W();
      const a = w.alerts.find((x) => x.id === p_alert) || fail('not_found');
      if (!['emergency', 'missed_pickup', 'tracking_lost'].includes(a.kind)) fail('invalid_state');
      a.resolved_at = new Date().toISOString();
    },
    resolve_blocked_trip({ p_trip, p_student, p_resolution, p_guardian, p_receiver }) {
      const w = W();
      ownerOnly();
      const tr = tripOf(w, p_trip);
      if (!['returned_to_school', 'returned_to_office', 'handed_to_guardian_at_office'].includes(p_resolution)) fail('invalid_input');
      if (p_resolution === 'handed_to_guardian_at_office' && !p_guardian && !p_receiver) fail('invalid_input');
      if (!['in_progress', 'blocked'].includes(tr.status)) fail('trip_not_running');
      const x = tr.students.find((y) => y.student_id === p_student) || fail('not_found');
      if (x.status !== 'boarded') fail('not_on_board');
      if (tr.status !== 'blocked') fail('trip_not_blocked');
      let who = null;
      if (p_resolution === 'handed_to_guardian_at_office') {
        who = p_receiver ? (w.receivers[p_student] || []).find((r) => r.id === p_receiver) : (w.guardians[p_student] || []).find((g) => g.id === p_guardian);
        if (!who) fail('receiver_not_authorized');
      }
      Object.assign(x, { status: 'dropped', dropped_at: new Date().toISOString(), resolution: p_resolution,
        handed_to_name: who?.full_name ?? null, handed_to_relation: who?.relation ?? null });
      const ended = !tr.students.some((y) => y.status === 'boarded');
      if (ended) {
        Object.assign(tr, { status: 'completed', ended_at: new Date().toISOString() });
        w.alerts.filter((a) => a.trip_id === tr.trip_id && ['child_left_onboard', 'no_receiver', 'unknown_receiver'].includes(a.kind))
          .forEach((a) => { a.resolved_at = new Date().toISOString(); });
      }
      return { ok: true, student_id: p_student, status: 'dropped', trip_status: tr.status };
    },
  };
}
