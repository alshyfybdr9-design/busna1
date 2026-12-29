// R-02, R-07: no INSERT/UPDATE/DELETE on any table as authenticated or anon; future-function defaults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function publicTables(c) {
  return (await c.query(`select tablename from pg_tables where schemaname in ('public') order by 1`)).rows.map((x) => x.tablename);
}

t('authenticated (every role) cannot INSERT/UPDATE/DELETE any table directly', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const tables = await publicTables(c);
    const firstCol = {};
    for (const tb of tables) {
      firstCol[tb] = (await c.query(
        `select quote_ident(column_name) c from information_schema.columns where table_schema='public' and table_name=$1
          and is_generated='NEVER' and identity_generation is null order by ordinal_position limit 1`, [tb])).rows[0].c;
    }
    const holes = [];
    for (const who of ['owner', 'driver', 'attendant', 'parent']) {
      await asAdmin(c);
      await actAs(c, A[who]);
      for (const tb of tables) {
        const col = firstCol[tb];
        // Each statement must fail with "permission denied"; any other outcome means the privilege exists.
        for (const [kind, sql] of [
          ['UPDATE', `update public.${tb} set ${col} = ${col}`],
          ['DELETE', `delete from public.${tb}`],
          ['INSERT', `insert into public.${tb} default values`],
        ]) {
          const r = await attempt(c, sql);
          if (r.ok || !/permission denied/.test(r.error)) holes.push(`${who} ${kind} ${tb}: ${r.ok ? 'succeeded' : r.error}`);
        }
      }
    }
    await asAdmin(c);
    assert.deepEqual(holes, [], holes.join('\n'));
  });
});

t('specific high-value writes are refused: payments status, fee_invoices status, trip status, memberships role, audit/medical logs', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const tries = [
      ['parent', `update public.fee_invoices set status='paid' where id=$1`, [A.invoice]],
      ['parent', `insert into public.payments(company_id, invoice_id, guardian_id, amount_halalas, status) values ($1,$2,$3,1,'captured')`, [A.id, A.invoice, A.guardian]],
      ['owner', `update public.fee_invoices set amount_halalas=1 where id=$1`, [A.invoice]],
      ['driver', `update public.trips set status='completed' where id=$1`, [A.trip]],
      ['driver', `update public.trip_students set status='dropped', boarded_at=now(), dropped_at=now() where trip_id=$1`, [A.trip]],
      ['parent', `insert into public.memberships(company_id,user_id,role,full_name) values ($1,$2,'owner','x y')`, [A.id, A.parent]],
      ['owner', `delete from public.audit_log`, []],
      ['owner', `delete from public.medical_access_log`, []],
      ['parent', `insert into public.platform_admins(user_id) values ($1)`, [A.parent]],
      ['driver', `delete from public.trip_events`, []],
      ['driver', `update public.bus_positions set lat=0`, []],
    ];
    for (const [who, sql, args] of tries) {
      await asAdmin(c);
      await actAs(c, A[who]);
      const r = await attempt(c, sql, args);
      assert.equal(r.ok, false, `${who}: ${sql} succeeded`);
      assert.match(r.error, /permission denied/, `${who}: ${sql} -> ${r.error}`);
    }
  });
});

t('anon cannot write any table', async () => {
  await tx(async (c) => {
    const tables = await publicTables(c);
    await actAs(c, null, 'anon');
    for (const tb of tables) {
      const r = await attempt(c, `delete from public.${tb} where false`);
      assert.equal(r.ok, false, `anon DELETE ${tb}`);
    }
  });
});

t('R-07 a NEW function created later in public is not executable by PUBLIC/anon by default', async () => {
  // Supabase migrations run as role postgres. A per-schema "alter default privileges ... revoke from public"
  // does NOT remove the built-in global PUBLIC EXECUTE default, so every future function would be callable
  // by anon until someone remembers to revoke it.
  await tx(async (c) => {
    await c.query(`create function public.__sec_probe() returns int language sql security definer set search_path='' as 'select 1'`);
    const r = await c.query(`select has_function_privilege('anon', 'public.__sec_probe()', 'EXECUTE') anon_x,
                                    has_function_privilege('authenticated', 'public.__sec_probe()', 'EXECUTE') auth_x`);
    assert.deepEqual(r.rows[0], { anon_x: false, auth_x: false },
      'new definer functions are executable by anon/authenticated by default (global PUBLIC default not revoked)');
  });
});

t('R-02 a NEW table created later in public is not granted to anon/authenticated by default', async () => {
  await tx(async (c) => {
    await c.query(`create table public.__sec_probe_t(id int)`);
    const r = await c.query(`select has_table_privilege('anon','public.__sec_probe_t','SELECT,INSERT,UPDATE,DELETE') a,
                                    has_table_privilege('authenticated','public.__sec_probe_t','SELECT,INSERT,UPDATE,DELETE') b`);
    assert.deepEqual(r.rows[0], { a: false, b: false });
  });
});
