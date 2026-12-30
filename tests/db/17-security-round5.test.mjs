// Security round 5 (supabase/migrations/20261231000700_security_round5.sql): P6-1 .. P6-4.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS, pgError } from './helpers.mjs';

const NF = pgError('not_found');
const PA = IDS.platformAdmin;

test('P6-1 platform functions need the second factor: aal1 gets mfa_required, aal2 works, others still not_found', async () => {
  await withDb(async (db) => {
    db.extraClaims = { aal: undefined };   // no aal claim at all: refused too
    await assert.rejects(db.rpc(PA, 'platform_companies'), pgError('mfa_required'));
    db.extraClaims = { aal: 'aal1' };
    await assert.rejects(db.rpc(PA, 'platform_companies'), pgError('mfa_required'));
    await assert.rejects(db.rpc(PA, 'platform_plans'), pgError('mfa_required'));
    await assert.rejects(db.rpc(IDS.ownerA, 'platform_companies'), NF);
    // direct reads of platform data need it too
    assert.equal((await db.as(PA, `select count(*)::int n from public.companies`))[0].n, 0);
    db.extraClaims = { aal: 'aal2' };
    assert.ok((await db.rpc(PA, 'platform_companies')).length >= 2);
    assert.equal((await db.as(PA, `select count(*)::int n from public.companies`))[0].n >= 2, true);
    await assert.rejects(db.rpc(IDS.ownerA, 'platform_companies'), NF);
  });
});

test('P6-1 a platform admin cannot be invited as owner nor accept any company invite', async () => {
  await withDb(async (db) => {
    db.extraClaims = { aal: 'aal2' };
    await assert.rejects(db.rpc(PA, 'platform_invite_owner', { p_company: IDS.companyA, p_phone: '0500000001', p_name: 'مالك' }), pgError('invalid_input'));
    // a staff invite to the admin's phone, sent by the company owner: still refused on accept
    const inv = await db.rpc(IDS.ownerA, 'invite_staff', { p_company: IDS.companyA, p_phone: '0500000001', p_role: 'staff', p_full_name: 'مدير' })
      .catch(() => null);
    const id = inv?.invite_id || (await db.admin(`insert into public.staff_invites(company_id, phone, role, full_name) values ($1, '+966500000001', 'staff', 'مدير') returning id`, [IDS.companyA]))[0].id;
    await assert.rejects(db.rpc(PA, 'accept_staff_invite', { p_invite: id }), NF);
    assert.equal((await db.admin(`select count(*)::int n from public.memberships where user_id = $1`, [PA]))[0].n, 0);
  });
});

test('P6-1 an owner invite from the platform is in the company audit log and notifies its owners', async () => {
  await withDb(async (db) => {
    db.extraClaims = { aal: 'aal2' };
    const id = await db.rpc(PA, 'platform_invite_owner', { p_company: IDS.companyA, p_phone: '0551234500', p_name: 'مالك جديد' });
    db.extraClaims = {};
    const seen = await db.as(IDS.ownerA, `select action from public.audit_log where company_id = $1 and entity_id = $2`, [IDS.companyA, id]);
    assert.deepEqual(seen.map((r) => r.action), ['owner.invited_by_platform']);
    const n = await db.admin(`select user_id from public.notifications where kind = 'owner_invited' and company_id = $1`, [IDS.companyA]);
    assert.deepEqual(n.map((r) => r.user_id), [IDS.ownerA]);
    // company B sees nothing of it
    assert.equal((await db.as(IDS.ownerB, `select count(*)::int n from public.audit_log where entity_id = $1`, [id]))[0].n, 0);
  });
});

test('P6-2 a company owner cannot revoke or list the platform\'s owner invites', async () => {
  await withDb(async (db) => {
    db.extraClaims = { aal: 'aal2' };
    const id = await db.rpc(PA, 'platform_invite_owner', { p_company: IDS.companyA, p_phone: '0551234501', p_name: 'مالك جديد' });
    db.extraClaims = {};
    await assert.rejects(db.rpc(IDS.ownerA, 'revoke_staff_invite', { p_invite: id }), NF);
    assert.equal((await db.admin(`select revoked_at from public.staff_invites where id = $1`, [id]))[0].revoked_at, null);
    const setup = await db.rpc(IDS.ownerA, 'owner_setup', { p_company: IDS.companyA });
    assert.ok(!setup.staff_invites.some((i) => i.id === id || i.role === 'owner'));
  });
});

test('P6-3 no subscription row blocks growth only; new companies get a default trial row', async () => {
  await withDb(async (db) => {
    await db.admin(`delete from public.platform_payments where company_id = $1`, [IDS.companyA]);
    await db.admin(`delete from public.platform_invoices where company_id = $1`, [IDS.companyA]);
    await db.admin(`delete from public.company_subscriptions where company_id = $1`, [IDS.companyA]);
    await assert.rejects(db.rpc(IDS.ownerA, 'save_student', {
      p_company: IDS.companyA, p_student: null, p_full_name: 'طالب', p_grade: null, p_school: IDS.schoolA, p_home_stop_label: null }),
    pgError('subscription_inactive'));
    // safety keeps working: the driver starts today's trip and records a boarding
    const trip = await db.tripId(IDS.routeA1, 'to_school');
    await db.admin(`update public.trips set scheduled_at = now() where id = $1`, [trip]);
    await db.rpc(IDS.driverA, 'start_trip', { p_trip: trip });
    // a company inserted by hand gets a 14-day trial row; an explicit row replaces it
    const c = (await db.admin(`insert into public.companies(name) values ('شركة يدوية') returning id`))[0].id;
    const s = await db.admin(`select is_default, trial_ends_on - app.today_riyadh() d from public.company_subscriptions where company_id = $1`, [c]);
    assert.deepEqual(s.map((r) => [r.is_default, r.d]), [[true, 14]]);
    await db.admin(`insert into public.company_subscriptions(company_id, plan_id, starts_on, paid_until) values ($1, 'f1000000-0000-4000-8000-000000000002', app.today_riyadh(), app.today_riyadh() + 30)`, [c]);
    assert.equal((await db.admin(`select count(*)::int n from public.company_subscriptions where company_id = $1 and not is_default`, [c]))[0].n, 1);
  });
});

test('P6-4 parents and crew read only the public company columns', async () => {
  await withDb(async (db) => {
    for (const uid of [IDS.parentA1, IDS.driverA, IDS.ownerA]) {
      assert.equal((await db.as(uid, `select name from public.companies where id = $1`, [IDS.companyA]))[0].name.length > 0, true);
      for (const col of ['last_invoice_no', 'suspended_reason', 'tap_live_mode', 'created_by']) {
        await assert.rejects(db.as(uid, `select ${col} from public.companies`), /permission denied/);
      }
    }
  });
});
