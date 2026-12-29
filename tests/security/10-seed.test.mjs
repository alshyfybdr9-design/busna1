// Stage 5 proof on the Code team's demo seed (scripts/seed-demo.sql), when it is loaded:
// every seeded guardian sees exactly their own children, every seeded staff member sees only their company.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable } from './helpers.mjs';

const up = await dbReachable();
let seeded = false;
if (up) {
  seeded = await tx(async (c) => (await c.query(`select count(*)::int n from public.guardians`)).rows[0].n > 0).catch(() => false);
}
const t = (name, fn) => test(name, { skip: (!up && 'database not reachable') || (!seeded && 'demo seed not loaded (scripts/db-reset.sh --seed)') }, fn);

t('seed: every guardian sees exactly their own children (my_children and students table)', async () => {
  await tx(async (c) => {
    const users = (await c.query(`select distinct user_id from public.guardians`)).rows.map((x) => x.user_id);
    const bad = [];
    for (const u of users) {
      await asAdmin(c);
      const expected = (await c.query(`
        select distinct sg.student_id from public.student_guardians sg
          join public.guardians g on g.id = sg.guardian_id and g.company_id = sg.company_id
          join public.students s on s.id = sg.student_id where g.user_id=$1 and s.status <> 'inactive' order by 1`, [u])).rows.map((x) => x.student_id);
      await actAs(c, u);
      const viaRpc = (await c.query(`select public.my_children() j`)).rows[0].j.map((x) => x.id).sort();
      const viaTable = (await c.query(`select id from public.students order by 1`)).rows.map((x) => x.id);
      const isMember = (await attempt(c, `select count(*)::int n from public.memberships where user_id = auth.uid() and role in ('owner','staff')`)).rows?.[0]?.n > 0;
      if (JSON.stringify(viaRpc) !== JSON.stringify([...expected].sort())) bad.push(`${u}: my_children ${viaRpc} != ${expected}`);
      if (!isMember && JSON.stringify(viaTable) !== JSON.stringify(expected.slice().sort())) bad.push(`${u}: students table ${viaTable.length} rows, expected ${expected.length}`);
    }
    await asAdmin(c);
    assert.deepEqual(bad, [], bad.join('\n'));
  });
});

t('seed: every staff member sees no row of another company in any tenant table', async () => {
  await tx(async (c) => {
    const members = (await c.query(`select distinct user_id, company_id from public.memberships where is_active`)).rows;
    const tables = (await c.query(`
      select table_name from information_schema.columns
       where table_schema='public' and column_name='company_id' and table_name in (select tablename from pg_tables where schemaname='public')`)).rows.map((x) => x.table_name);
    const leaks = [];
    for (const m of members) {
      const mine = (await c.query(`select array_agg(company_id) a from public.memberships where user_id=$1 and is_active`, [m.user_id])).rows[0].a;
      const guard = (await c.query(`select coalesce(array_agg(company_id), '{}') a from public.guardians where user_id=$1`, [m.user_id])).rows[0].a;
      await actAs(c, m.user_id);
      for (const tb of tables) {
        const r = await attempt(c, `select count(*)::int n from public.${tb} where company_id is not null and not (company_id = any($1::uuid[]))`, [[...mine, ...guard]]);
        if (r.ok && r.rows[0].n > 0) leaks.push(`${m.user_id} sees ${r.rows[0].n} foreign rows in ${tb}`);
      }
      await asAdmin(c);
    }
    assert.deepEqual(leaks, [], leaks.join('\n'));
  });
});

t('seed: medical notes in the seed are encrypted (no plaintext bytes in students)', async () => {
  await tx(async (c) => {
    const r = await c.query(`select count(*)::int n from public.students where medical_notes_enc is not null
                              and position(convert_to('بيانات', 'UTF8') in medical_notes_enc) > 0`);
    assert.equal(r.rows[0].n, 0);
  });
});
