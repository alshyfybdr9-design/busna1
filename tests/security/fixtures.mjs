// Self-contained fixtures created as postgres INSIDE the test transaction (rolled back afterwards).
// Two companies (A, B), each with owner, driver, attendant, a parent with one child, and a
// stranger parent (guardian in the company but of a different child).
import { uuid, MFA_USERS } from './helpers.mjs';

let phoneSeq = 0;
function phone() {
  phoneSeq += 1;
  // 9665 + 8 digits, random high range to avoid clashing with any seed data
  const n = 70000000 + Math.floor(Math.random() * 9000000) + (phoneSeq % 1000);
  return `9665${String(n).slice(0, 8)}`;
}

async function user(c) {
  const id = uuid();
  await c.query(`insert into auth.users(id, phone) values ($1, $2)`, [id, phone()]);
  return id;
}

async function company(c, label) {
  const r = await c.query(
    `insert into public.companies(name) values ($1) returning id`, [`شركة ${label} ${uuid().slice(0, 4)}`]);
  const co = { id: r.rows[0].id, label };
  co.owner = await user(c);
  co.driver = await user(c);
  co.attendant = await user(c);
  co.parent = await user(c);
  co.parent2 = await user(c); // other family in the same company
  co.staff = await user(c);   // company employee (manager), not owner
  for (const [u, role] of [[co.owner, 'owner'], [co.driver, 'driver'], [co.attendant, 'attendant'], [co.staff, 'staff']]) {
    await c.query(`insert into public.memberships(company_id, user_id, role, full_name) values ($1,$2,$3,$4)`,
      [co.id, u, role, `موظف ${role}`]);
  }
  co.school = (await c.query(
    `insert into public.schools(company_id, name, lat, lng) values ($1, 'مدرسة', 24.7, 46.7) returning id`, [co.id])).rows[0].id;
  co.bus = (await c.query(
    `insert into public.buses(company_id, plate_number) values ($1, $2) returning id`, [co.id, `ABC ${Math.floor(Math.random() * 9999)}`])).rows[0].id;
  co.route = (await c.query(
    `insert into public.routes(company_id, name, school_id, bus_id, default_driver_id, default_attendant_id)
     values ($1, 'مسار ١', $2, $3, $4, $5) returning id`, [co.id, co.school, co.bus, co.driver, co.attendant])).rows[0].id;
  co.stop = (await c.query(
    `insert into public.route_stops(company_id, route_id, seq, name, lat, lng) values ($1,$2,1,'محطة',24.71,46.71) returning id`,
    [co.id, co.route])).rows[0].id;

  async function child(parentUid, name) {
    const g = (await c.query(
      `insert into public.guardians(company_id, user_id, full_name) values ($1,$2,'ولي أمر')
       on conflict (company_id, user_id) do update set full_name = excluded.full_name returning id`, [co.id, parentUid])).rows[0].id;
    const s = (await c.query(
      `insert into public.students(company_id, full_name, school_id, board_code, status, medical_notes_enc)
       values ($1,$2,$3, lpad((floor(random()*999999))::int::text, 6, '0'), 'active', app.encrypt_medical('ربو - بخاخ'))
       returning id`, [co.id, name, co.school])).rows[0].id;
    await c.query(`insert into public.student_guardians(company_id, student_id, guardian_id, relation) values ($1,$2,$3,'father')`, [co.id, s, g]);
    await c.query(`insert into public.route_students(company_id, route_id, student_id, stop_id) values ($1,$2,$3,$4)`, [co.id, co.route, s, co.stop]);
    await c.query(`insert into public.authorized_receivers(company_id, student_id, full_name, relation) values ($1,$2,'ولي أمر','father')`, [co.id, s]);
    for (const purpose of ['transport', 'location_sharing', 'notifications', 'medical_note']) {
      await c.query(`insert into public.consents(company_id, student_id, guardian_id, purpose, policy_version) values ($1,$2,$3,$4,'v1')`, [co.id, s, g, purpose]);
    }
    return { student: s, guardian: g };
  }
  const k1 = await child(co.parent, 'طفل أ');
  co.student = k1.student; co.guardian = k1.guardian;
  const k2 = await child(co.parent2, 'طفل ب');
  co.student2 = k2.student; co.guardian2 = k2.guardian;

  // a running trip today (Riyadh) carrying only child 1, and a planned trip for child 2 tomorrow-ish
  co.trip = (await c.query(
    `insert into public.trips(company_id, route_id, bus_id, driver_user_id, attendant_user_id, service_date, direction, status, started_at)
     values ($1,$2,$3,$4,$5, app.today_riyadh(), 'to_school', 'in_progress', now()) returning id`,
    [co.id, co.route, co.bus, co.driver, co.attendant])).rows[0].id;
  await c.query(`insert into public.trip_students(company_id, trip_id, student_id, stop_id) values ($1,$2,$3,$4)`,
    [co.id, co.trip, co.student, co.stop]);
  co.tripPlanned = (await c.query(
    `insert into public.trips(company_id, route_id, bus_id, driver_user_id, attendant_user_id, service_date, direction, status)
     values ($1,$2,$3,$4,$5, app.today_riyadh(), 'to_home', 'planned') returning id`,
    [co.id, co.route, co.bus, co.driver, co.attendant])).rows[0].id;
  await c.query(`insert into public.trip_students(company_id, trip_id, student_id, stop_id) values ($1,$2,$3,$4)`,
    [co.id, co.tripPlanned, co.student, co.stop]);
  await c.query(`insert into public.bus_positions(trip_id, company_id, lat, lng, recorded_at) values ($1,$2,24.705,46.705, now())`,
    [co.trip, co.id]);
  co.invoice = (await c.query(
    `insert into public.fee_invoices(company_id, guardian_id, student_id, title, amount_halalas) values ($1,$2,$3,'رسوم',50000) returning id`,
    [co.id, co.guardian, co.student])).rows[0].id;
  co.conversation = (await c.query(
    `insert into public.conversations(company_id, guardian_id) values ($1,$2) returning id`, [co.id, co.guardian])).rows[0].id;
  await c.query(`insert into public.messages(company_id, conversation_id, sender_user_id, sender_side, body) values ($1,$2,$3,'parent','مرحبا')`,
    [co.id, co.conversation, co.parent]);
  return co;
}

/** Build two companies. Call as postgres inside a transaction. */
export async function twoCompanies(c) {
  await c.query('reset role');
  const A = await company(c, 'أ');
  const B = await company(c, 'ب');
  // a platform owner (no company membership)
  const admin = await user(c);
  await c.query(`insert into public.platform_admins(user_id) values ($1)`, [admin]);
  MFA_USERS.add(admin);   // signs in with TOTP (aal2)
  return { A, B, admin };
}

/** A fresh, unused Saudi mobile in both formats. */
export function freshPhone() {
  const n = String(80000000 + Math.floor(Math.random() * 9999999)).slice(0, 8);
  return { local: `05${n}`, auth: `9665${n}`, e164: `+9665${n}` };
}

export { user as newUser };
