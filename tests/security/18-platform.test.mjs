// Stage 6 (migration 20261231000600_platform.sql): platform owner panel, subscriptions, platform invoices.
// R-62 (platform sees companies and counts only), T14, R-71 (money), owner invites.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable, uuid } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function as(c, uid, sql, args = []) {
  await asAdmin(c);
  if (uid === 'anon') await actAs(c, null, 'anon'); else await actAs(c, uid);
  return attempt(c, sql, args);
}
async function probe(c, uid, sql, args = []) {
  await asAdmin(c);
  await c.query('savepoint probe');
  try { return await as(c, uid, sql, args); } finally {
    await asAdmin(c); await c.query('rollback to savepoint probe'); await c.query('release savepoint probe');
  }
}
async function setup(c) {
  const w = await twoCompanies(c);
  await asAdmin(c);
  w.plan = (await c.query(`insert into public.plans(name, price_month_halalas, price_term_halalas, is_active) values ('خطة ' || substr(md5(random()::text),1,6), 20000, 55000, true) returning id`)).rows[0].id;
  for (const X of [w.A, w.B]) {
    await asAdmin(c);
    await c.query(`insert into public.company_subscriptions(company_id, plan_id, starts_on, trial_ends_on) values ($1,$2, app.today_riyadh(), app.today_riyadh() + 14)`, [X.id, w.plan]);
    X.pinvoice = (await as(c, w.admin, `select public.platform_issue_invoice($1) j`, [X.id])).rows[0].j.id;
  }
  await asAdmin(c);
  return w;
}

t('platform functions: platform admin only; owners, staff, crew, parents get not_found; anon permission denied', async () => {
  await tx(async (c) => {
    const w = await setup(c);
    const { A, admin, plan } = w;
    const calls = [
      [`select public.platform_plans()`, []], [`select public.platform_companies()`, []], [`select public.platform_company($1)`, [A.id]],
      [`select public.platform_subscriptions()`, []], [`select public.platform_invoices(null)`, []], [`select public.platform_log(10)`, []],
      [`select public.platform_save_plan(null, 'خطة جديدة', 10000, null, null, null, '{}')`, []],
      [`select public.platform_set_plan_active($1, false)`, [plan]],
      [`select public.platform_create_company('شركة جديدة', null, 'جدة', '0551112233', 'مالك', $1)`, [plan]],
      [`select public.platform_update_company($1, 'اسم', null, null)`, [A.id]],
      [`select public.platform_invite_owner($1, '0551112244', 'مالك جديد')`, [A.id]],
      [`select public.platform_set_company_status($1, true, 'لم يدفع')`, [A.id]],
      [`select public.platform_set_subscription($1, $2, 'month', null, current_date + 30, 7, 'تحويل بنكي')`, [A.id, plan]],
      [`select public.platform_cancel_subscription($1, 'طلب الشركة')`, [A.id]],
      [`select public.platform_cancel_invoice($1, 'خطأ في الفاتورة')`, [A.pinvoice]],
    ];
    for (const [sql, args] of calls) {
      assert.ok((await probe(c, admin, sql, args)).ok, `platform admin refused: ${sql}`);
      for (const uid of [A.owner, A.staff, A.driver, A.parent]) {
        assert.match((await probe(c, uid, sql, args)).error || 'allowed', /not_found/, `${uid}: ${sql}`);
      }
      assert.match((await probe(c, 'anon', sql, args)).error || 'allowed', /permission denied/);
    }
    // the platform's money functions are service_role only
    for (const fn of [`platform_pay_charge_context('${uuid()}', null)`, `platform_pay_tap_secret()`, `platform_pay_claim_charge('${uuid()}')`,
      `attach_platform_charge('${uuid()}', 'chg_X0000001')`, `confirm_platform_charge('${uuid()}','chg_X0000001','CAPTURED',100,'SAR','{}',null,true)`,
      `platform_pay_due_rechecks(5)`]) {
      for (const uid of [admin, A.owner]) assert.match((await probe(c, uid, `select public.${fn}`)).error || 'allowed', /permission denied/, fn);
    }
  });
});

t('company billing: state for owner and staff; invoices and paying for the OWNER only; never another company', async () => {
  await tx(async (c) => {
    const { A, B, admin } = await setup(c);
    const own = (await as(c, A.owner, `select public.company_subscription($1) j`, [A.id])).rows[0].j;
    assert.equal(own.invoices.length, 1);
    const staff = (await as(c, A.staff, `select public.company_subscription($1) j`, [A.id])).rows[0].j;
    assert.deepEqual(staff.invoices, [], 'staff sees platform invoices');
    for (const uid of [A.driver, A.parent, B.owner, admin]) {
      assert.match((await probe(c, uid, `select public.company_subscription($1)`, [A.id])).error || '', /not_found/);
    }
    for (const uid of [A.staff, A.driver, A.parent, B.owner, admin]) {
      assert.match((await probe(c, uid, `select public.create_platform_payment($1)`, [A.pinvoice])).error || '', /not_found/, uid);
    }
    const pid = (await as(c, A.owner, `select public.create_platform_payment($1) id`, [A.pinvoice])).rows[0].id;
    for (const uid of [A.staff, B.owner, admin]) {
      assert.match((await probe(c, uid, `select public.my_platform_payment($1)`, [pid])).error || '', /not_found/);
      assert.match((await probe(c, uid, `select public.platform_pay_status_check($1)`, [pid])).error || '', /not_found/);
    }
    // table reads: platform payments and invoices of A visible to A's owner only (and invoices to the platform)
    const n = async (uid, tb) => (await probe(c, uid, `select count(*)::int n from public.${tb} where company_id = '${A.id}'`)).rows?.[0]?.n ?? 'denied';
    assert.deepEqual([await n(A.owner, 'platform_payments'), await n(A.staff, 'platform_payments'), await n(B.owner, 'platform_payments'),
      await n(admin, 'platform_payments')], [1, 0, 0, 0]);
    assert.deepEqual([await n(A.owner, 'platform_invoices'), await n(A.staff, 'platform_invoices'), await n(B.owner, 'platform_invoices')], [1, 0, 0]);
    // nobody but service_role marks a platform invoice paid or moves paid_until
    for (const uid of [A.owner, admin]) {
      assert.equal((await probe(c, uid, `update public.platform_invoices set status = 'paid' where company_id = '${A.id}'`)).rowCount ?? 0, 0);
      assert.equal((await probe(c, uid, `update public.company_subscriptions set paid_until = '2030-01-01' where company_id = '${A.id}'`)).rowCount ?? 0, 0);
    }
  });
});

t('R-62 the platform admin sees companies, owners (business contact) and counts, never children, parents, places or messages', async () => {
  await tx(async (c) => {
    const { A, admin } = await setup(c);
    await asAdmin(c);
    const secrets = (await c.query(`
      select array_agg(x) a from (
        select full_name x from public.students where company_id = $1 union select s.id::text from public.students s where company_id = $1
        union select g.id::text from public.guardians g where company_id = $1 union select body from public.messages where company_id = $1
        union select lat::text from public.route_stops where company_id = $1 union select lat::text from public.bus_positions where company_id = $1
        union select app.decrypt_medical(medical_notes_enc) from public.students where company_id = $1) q where length(x) >= 4`, [A.id])).rows[0].a;
    const out = JSON.stringify([
      (await as(c, admin, `select public.platform_company($1) j`, [A.id])).rows,
      (await as(c, admin, `select public.platform_companies() j`)).rows,
      (await as(c, admin, `select public.platform_subscriptions() j`)).rows,
      (await as(c, admin, `select public.platform_invoices(null) j`)).rows,
      (await as(c, admin, `select public.platform_log(500) j`)).rows]);
    assert.deepEqual(secrets.filter((s) => out.includes(s)), []);
    const co = (await as(c, admin, `select public.platform_company($1) j`, [A.id])).rows[0].j;
    assert.deepEqual(Object.keys(co.counts).sort(), ['active_parents', 'buses', 'students', 'trips_this_month']);
  });
});

t('every company has a subscription row (a company without one is not limited: "none" fails open)', async () => {
  await tx(async (c) => {
    await asAdmin(c);
    const missing = (await c.query(`select c.name from public.companies c where not exists (select 1 from public.company_subscriptions s where s.company_id = c.id)`)).rows;
    assert.deepEqual(missing, [], 'seeded/created companies without a subscription');
    const { admin } = await twoCompanies(c);
    const plan = (await c.query(`select id from public.plans where is_active limit 1`)).rows[0].id;
    const r = (await as(c, admin, `select public.platform_create_company('شركة تجربة', null, null, '0551119988', 'مالك', $1) j`, [plan])).rows[0].j;
    await asAdmin(c);
    assert.equal((await c.query(`select count(*)::int n from public.company_subscriptions where company_id = $1`, [r.company_id])).rows[0].n, 1);
  });
});

t('owner invites belong to the platform: a company owner cannot revoke them (ownership handover)', async () => {
  await tx(async (c) => {
    const { A, admin } = await setup(c);
    const inv = (await as(c, admin, `select public.platform_invite_owner($1, '0551237777', 'المالك الجديد') id`, [A.id])).rows[0].id;
    assert.match((await probe(c, A.staff, `select public.revoke_staff_invite($1)`, [inv])).error || 'allowed', /not_found/);
    const r = await probe(c, A.owner, `select public.revoke_staff_invite($1)`, [inv]);
    assert.match(r.error || 'allowed', /not_found|not_allowed/, 'the current owner revoked the platform\'s owner invite');
  });
});

t('R-62 the platform admin cannot turn into a company member (self owner invite) and reach children\'s data', async () => {
  await tx(async (c) => {
    const { A, admin } = await setup(c);
    await asAdmin(c);
    const phone = (await c.query(`select phone from auth.users where id = $1`, [admin])).rows[0].phone;
    const local = `0${String(phone).replace(/^\+?966/, '')}`;
    const inv = await as(c, admin, `select public.platform_invite_owner($1, $2, 'مالك') id`, [A.id, local]);
    if (!inv.ok) return;                                    // refused at invite time: fine
    const acc = await as(c, admin, `select public.accept_staff_invite($1)`, [inv.rows[0].id]);
    const kids = acc.ok ? (await as(c, admin, `select count(*)::int n from public.students where company_id = $1`, [A.id])).rows[0].n : 0;
    assert.equal(kids, 0, 'a platform admin invited their own phone as owner and now reads the company\'s children');
  });
});

t('an owner invite sent by the platform shows in the company\'s own audit log (owners can see who was invited)', async () => {
  await tx(async (c) => {
    const { A, admin } = await setup(c);
    const inv = (await as(c, admin, `select public.platform_invite_owner($1, '0551237778', 'مالك جديد') id`, [A.id])).rows[0].id;
    const seen = (await as(c, A.owner, `select count(*)::int n from public.audit_log where company_id = $1 and data::text like '%' || $2 || '%'`,
      [A.id, inv])).rows[0].n;
    assert.ok(seen >= 1, 'the company owner is not told that the platform invited another owner');
  });
});

t('P6-1 MFA: every platform function and every platform table read needs aal2; aal1 and a token without aal are refused', async () => {
  await tx(async (c) => {
    const { A, admin } = await setup(c);
    await asAdmin(c);
    const SELF_OR_OWNER = new Set(['platform_pay_status_check', 'platform_contact']);
    const fns = (await c.query(`select p.proname, array(select format_type(x, null) from unnest(p.proargtypes) x) types
                                  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                 where n.nspname = 'public' and p.proname like 'platform\\_%'
                                   and has_function_privilege('authenticated', p.oid, 'execute')`)).rows
      .filter((f) => !SELF_OR_OWNER.has(f.proname));
    assert.ok(fns.length >= 16, `only ${fns.length} platform functions found`);
    const call = async (aal, f) => {
      await asAdmin(c);
      await c.query('savepoint mfa');
      try {
        await actAs(c, admin, 'authenticated', { aal });
        await c.query(`select public.${f.proname}(${f.types.map((ty) => `null::${ty}`).join(', ')})`);
        return 'ok';
      } catch (e) { return e.message; } finally { await c.query('rollback to savepoint mfa'); await asAdmin(c); }
    };
    for (const f of fns) {
      for (const aal of ['aal1', null, 'AAL2', 'aal3']) {
        assert.match(await call(aal, f), /mfa_required|not_found/, `${f.proname} runs for a platform admin with aal=${aal}`);
      }
    }
    const reads = async (aal) => {
      const out = {};
      for (const tb of ['company_subscriptions', 'platform_invoices']) {
        await asAdmin(c); await actAs(c, admin, 'authenticated', { aal });
        out[tb] = (await c.query(`select count(*)::int n from public.${tb}`)).rows[0].n;
      }
      await actAs(c, admin, 'authenticated', { aal });
      out.companies = (await c.query(`select count(*)::int n from public.companies where id = $1`, [A.id])).rows[0].n;
      out.platform_log = (await c.query(`select count(*)::int n from public.audit_log where company_id is null`)).rows[0].n;
      out.inactive_plans = (await c.query(`select count(*)::int n from public.plans where not is_active`)).rows[0].n;
      await asAdmin(c);
      return out;
    };
    await asAdmin(c);
    await c.query(`insert into public.plans(name, price_month_halalas, is_active) values ('خطة موقوفة ' || substr(md5(random()::text),1,6), 10000, false)`);
    const full = await reads('aal2');
    assert.ok(full.company_subscriptions >= 2 && full.platform_invoices >= 2 && full.companies === 1 && full.inactive_plans >= 1, JSON.stringify(full));
    for (const aal of ['aal1', null]) {
      assert.deepEqual(await reads(aal), { company_subscriptions: 0, platform_invoices: 0, companies: 0, platform_log: 0, inactive_plans: 0 },
        `platform tables readable with aal=${aal}`);
    }
    // a company owner's own access does not depend on MFA (SMS sign-in, aal1)
    await actAs(c, A.owner, 'authenticated', { aal: 'aal1' });
    assert.equal((await c.query(`select count(*)::int n from public.platform_invoices where company_id = $1`, [A.id])).rows[0].n, 1);
    await asAdmin(c);
  });
});
