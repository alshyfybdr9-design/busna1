// Structure: RLS everywhere, no client writes, definer functions hardened, anon gets nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDb, IDS } from './helpers.mjs';

test('RLS is enabled on every table in public and app', () => withDb(async (db) => {
  const rows = await db.admin(`
    select n.nspname || '.' || c.relname as t
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and n.nspname in ('public', 'app') and not c.relrowsecurity`);
  assert.deepEqual(rows.map((r) => r.t), []);
}));

test('anon and authenticated have no write privilege on any table', () => withDb(async (db) => {
  const rows = await db.admin(`
    select g.grantee, g.table_schema || '.' || g.table_name as t, g.privilege_type
      from information_schema.role_table_grants g
     where g.grantee in ('anon', 'authenticated', 'PUBLIC') and g.table_schema in ('public', 'app')
       and g.privilege_type <> 'SELECT'`);
  assert.deepEqual(rows, []);
  const policies = await db.admin(`select tablename, policyname from pg_policies
                                    where schemaname in ('public', 'app') and cmd <> 'SELECT'`);
  assert.deepEqual(policies, []);
}));

test('anon cannot read any table', () => withDb(async (db) => {
  const rows = await db.admin(`
    select g.table_schema || '.' || g.table_name as t from information_schema.role_table_grants g
     where g.grantee = 'anon' and g.table_schema in ('public', 'app')`);
  assert.deepEqual(rows, []);
  await assert.rejects(db.as(null, 'select * from public.students'), { code: '42501' });
}));

test('no policy is a blanket using(true)', () => withDb(async (db) => {
  const rows = await db.admin(`select tablename, policyname from pg_policies
                                where schemaname = 'public' and (qual is null or btrim(qual) in ('true', '(true)'))`);
  assert.deepEqual(rows, []);
}));

test('every SECURITY DEFINER function pins search_path to empty', () => withDb(async (db) => {
  const rows = await db.admin(`
    select n.nspname || '.' || p.proname as f, p.proconfig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('public', 'app') and p.prosecdef
       and not coalesce(p.proconfig @> array['search_path=""'], false)`);
  assert.deepEqual(rows, []);
}));

test('anon and PUBLIC cannot execute any app function; only allowlisted public RPCs for authenticated', () => withDb(async (db) => {
  const anon = await db.admin(`
    select n.nspname || '.' || p.proname as f
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('public', 'app')
       and (has_function_privilege('anon', p.oid, 'execute')
            or exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                        where a.grantee = 0 and a.privilege_type = 'EXECUTE'))`);
  assert.deepEqual(anon, []);
  await assert.rejects(db.as(null, 'select public.my_session()'), { code: '42501' });
  // internal mutators are not callable by signed-in users either
  await assert.rejects(db.as(IDS.driverA, `select app.generate_trips($1, current_date, true)`, [IDS.companyA]), { code: '42501' });
  await assert.rejects(db.as(IDS.ownerA, `select app.decrypt_medical(null)`), { code: '42501' });
  await assert.rejects(db.as(IDS.ownerA, `select app.medical_key()`), { code: '42501' });
}));

test('tenant tables carry company_id NOT NULL', () => withDb(async (db) => {
  const rows = await db.admin(`
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'
       and c.relname not in ('plans', 'companies', 'platform_admins', 'audit_log', 'profiles', 'user_consents', 'app_settings')
       and not exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'company_id' and a.attnotnull)`);
  assert.deepEqual(rows, []);
}));

test('medical ciphertext column is not readable by authenticated', () => withDb(async (db) => {
  await assert.rejects(db.as(IDS.ownerA, 'select medical_notes_enc from public.students'), { code: '42501' });
  const rows = await db.as(IDS.ownerA, 'select id, full_name from public.students order by full_name');
  assert.equal(rows.length, 3);
}));
