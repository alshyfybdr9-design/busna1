// Cross-company, through the real REST API (PostgREST + JWT): every user of company A calls EVERY function
// that takes an id with company B's ids. Nothing of B may come back and nothing of B may change.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, PHONES, IDS } from './helpers.mjs';

let stack;
let fns = [];
let bIds = {};
const CALLERS = ['ownerA', 'staffA', 'driverA', 'attendantA', 'parentA1'];
// what company B looks like from the outside: names, phones and ids that must never come back
const B_MARKERS = ['يوسف', 'ريم', 'أم ريم', 'أبو يوسف', 'مسارات الشمال', 'مسار حي النرجس', 'سعد الإداري', '9665000002', '966500000202'];
// (stage 8 dropped request_child, the only function that was skipped here)
const SKIP = new Set([]);

// one hash of all of B's rows that matter; compared before and after the sweep
const fingerprint = () => stack.query(`select md5(string_agg(x, '|' order by x)) h from (
  select 'c' || row(c.*)::text x from public.companies c where c.id = $1
  union all select 's' || row(s.*)::text from public.students s where s.company_id = $1
  union all select 'g' || row(g.*)::text from public.guardians g where g.company_id = $1
  union all select 't' || row(t.id, t.status, t.started_at, t.ended_at)::text from public.trips t where t.company_id = $1
  union all select 'x' || row(x.*)::text from public.trip_students x where x.company_id = $1
  union all select 'r' || row(r.*)::text from public.routes r where r.company_id = $1
  union all select 'b' || row(b.*)::text from public.buses b where b.company_id = $1
  union all select 'i' || row(i.id, i.status, i.amount_halalas)::text from public.fee_invoices i where i.company_id = $1
  union all select 'a' || row(a.*)::text from public.authorized_receivers a where a.company_id = $1
  union all select 'm' || row(m.*)::text from public.messages m where m.company_id = $1
  union all select 'v' || row(v.*)::text from public.conversations v where v.company_id = $1
  union all select 'n' || row(n.*)::text from public.memberships n where n.company_id = $1
  union all select 'k' || row(k.*)::text from public.consents k where k.company_id = $1
  union all select 'l' || row(l.id, l.resolved_at)::text from public.alerts l where l.company_id = $1) q`, [IDS.companyB]);

before(async () => {
  stack = await startStack();
  // B rows to aim at: one of each kind (a running trip, so trip functions reach their checks)
  await stack.query(`update public.trips set status = 'in_progress', started_at = now() where company_id = $1 and direction = 'to_school'
                       and service_date = app.today_riyadh()`, [IDS.companyB]);
  const one = async (sql) => (await stack.query(sql, [IDS.companyB]))[0]?.id ?? null;
  bIds = {
    p_company: IDS.companyB, p_student: IDS.yousef, p_route: IDS.routeB1, p_bus: IDS.busB1, p_stop: IDS.stopB1, p_school: IDS.schoolB,
    p_guardian: IDS.guardianB1, p_guardian_id: IDS.guardianB1, p_invoice: IDS.invYousef,
    p_trip: await one(`select id from public.trips where company_id = $1 and direction = 'to_school' and service_date = app.today_riyadh()`),
    p_receiver: await one('select id from public.authorized_receivers where company_id = $1 limit 1'),
    p_conversation: await one('select id from public.conversations where company_id = $1 limit 1'),
    p_payment: await one('select id from public.payments where company_id = $1 limit 1'),
    p_alert: await one('select id from public.alerts where company_id = $1 limit 1'),
    p_absence: await one('select id from public.absences where company_id = $1 limit 1'),
    p_invite: await one('select id from public.student_invites where company_id = $1 limit 1'),
    p_member: await one('select id from public.memberships where company_id = $1 and role = \'driver\' limit 1'),
    p_driver: IDS.driverB, p_attendant: IDS.attendantB, p_target: IDS.ownerB,
  };
  bIds.p_receiver_id = bIds.p_receiver;
  fns = await stack.query(`select p.proname, coalesce(p.proargnames, '{}') names, p.proargtypes::regtype[]::text[] types
      from pg_proc p where p.pronamespace = 'public'::regnamespace and has_function_privilege('authenticated', p.oid, 'execute')
       and 'uuid'::regtype = any(p.proargtypes::regtype[]) order by 1`);
});
after(async () => { await stack?.stop(); });

const any = (fallback) => fallback ?? '00000000-0000-4000-8000-00000000b0b0';
function argsFor(f) {
  const a = {};
  f.names.forEach((n, i) => {
    const ty = f.types[i];
    if (ty === 'uuid') a[n] = any(bIds[n]);
    else if (ty === 'uuid[]') a[n] = [any(bIds[n.replace(/s$/, '')] || bIds.p_student)];
    else if (ty === 'text') {
      a[n] = { p_phone: '+966500000177', p_owner_phone: '+966500000178', p_direction: 'to_school', p_status: 'active', p_role: 'driver', p_to: 'boarded',
        p_reason: 'mistake', p_resolution: 'returned_to_office', p_relation: 'father', p_billing_period: 'month', p_audience: 'all', p_kind: 'no_receiver',
        p_period: 'month', p_client_event_id: crypto.randomUUID() }[n] ?? 'اختبار';
    } else if (/^(integer|smallint|bigint)$/.test(ty)) a[n] = 1;
    else if (/numeric|double|real/.test(ty)) a[n] = 24.7;
    else if (ty === 'boolean') a[n] = true;
    else if (ty === 'date') a[n] = new Date().toISOString().slice(0, 10);
    else if (/timestamp/.test(ty)) a[n] = new Date().toISOString();
    else if (/^time/.test(ty)) a[n] = '07:00';
    else if (ty === 'jsonb' || ty === 'json') a[n] = n === 'p_stops' ? [] : {};
    else if (ty === 'jsonb[]') a[n] = [];
    else if (ty === 'text[]') a[n] = ['transport'];
    else a[n] = null;
  });
  if (f.proname === 'sync_trip_events') {
    a.p_events = ['board', 'drop', 'start', 'end', 'not_boarded'].map((kind) => ({ client_event_id: crypto.randomUUID(), trip_id: bIds.p_trip, kind,
      client_ts: new Date().toISOString(), payload: { student_id: IDS.yousef, method: 'manual', lat: 24.7, lng: 46.6 } }));
  }
  return a;
}

// what a refusal may look like when the function answers 200 (no error): nothing, false, or not allowed
function harmless(data) {
  if (data == null || data === false) return true;
  if (Array.isArray(data)) return data.every((x) => harmless(x) || (x && x.ok === false));
  if (typeof data === 'object') {
    if (data.ok === false || data.allowed === false || data.active === false) return true;
    return Object.keys(data).length === 0;
  }
  return false;
}

test('every id-taking function refuses company B ids for every company A role', async () => {
  const before = (await fingerprint())[0].h;
  const leaks = [];
  let calls = 0;
  for (const who of CALLERS) {
    const tok = await stack.tokenFor(PHONES[who]);
    for (const f of fns) {
      if (SKIP.has(f.proname)) continue;
      const r = await stack.rpc(tok, f.proname, argsFor(f));
      calls++;
      // every call must reach the function (no «function not found» from PostgREST because of a wrong argument)
      if (/^PGRST2/.test(r.data?.code || '')) leaks.push(`${who} ${f.proname} → not reached: ${r.data.message}`);
      const body = JSON.stringify(r.data ?? '');
      const marker = B_MARKERS.find((m) => body.includes(m));
      if (marker || (r.status === 200 && !harmless(r.data))) leaks.push(`${who} ${f.proname} → ${r.status} ${body.slice(0, 160)}`);
    }
  }
  assert.ok(calls > 400, `only ${calls} calls`);
  assert.deepEqual(leaks, []);
  assert.equal((await fingerprint())[0].h, before, 'company B data changed');
});

test('company A rows are refused to company B users the same way (spot check)', async () => {
  const tok = await stack.tokenFor(PHONES.ownerB);
  for (const [fn, args] of [
    ['owner_student', { p_student: IDS.sara }], ['owner_trip', { p_trip: (await stack.query(`select id from public.trips where company_id = $1 limit 1`, [IDS.companyA]))[0].id }],
    ['owner_students', { p_company: IDS.companyA }], ['track_child', { p_student: IDS.sara }], ['student_medical', { p_student: IDS.sara }],
    ['correct_trip_record', { p_trip: (await stack.query(`select id from public.trips where company_id = $1 limit 1`, [IDS.companyA]))[0].id, p_student: IDS.sara, p_to: 'boarded', p_reason: 'mistake' }],
    ['owner_revenue', { p_company: IDS.companyA }], ['owner_subscriptions', { p_company: IDS.companyA }],
    ['company_student_cap', { p_company: IDS.companyA }], ['set_student_cap', { p_company: IDS.companyA, p_cap: 5 }],
    ['child_packages', { p_student: IDS.sara }], ['subscribe_child', { p_student: IDS.sara, p_plan: 'ac000000-0000-4000-8000-000000000001' }],
    ['save_route_stops', { p_route: 'aa000000-0000-4000-8000-000000000001', p_stops: [] }],
  ]) {
    const r = await stack.rpc(tok, fn, args);
    assert.ok(r.status !== 200 || harmless(r.data), `${fn}: ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
    assert.doesNotMatch(JSON.stringify(r.data ?? ''), /سارة|أبو سارة|نقل الواحة/);
  }
});
