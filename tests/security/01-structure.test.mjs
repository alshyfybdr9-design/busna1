// R-01, R-02, R-03, R-04, R-05, R-07, R-08, R-09: catalog-level checks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect, dbReachable, appTables, APP_SCHEMAS, ANON_ALLOWLIST } from './helpers.mjs';

const up = await dbReachable();
let c;
before(async () => { if (up) c = await connect(); });
after(async () => { if (c) await c.end(); });
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

// Tables that are intentionally global (not tenant-owned).
const GLOBAL_TABLES = new Set(['companies', 'plans', 'platform_admins', 'rate_limits', 'app_settings', 'schema_migrations', 'profiles', 'user_consents']);
// Tables where company_id NULL has a documented meaning (audit_log: platform-level action).
const NULLABLE_COMPANY_OK = new Set(['audit_log']);

t('R-01 RLS is enabled on every app table', async () => {
  const tables = await appTables(c);
  assert.ok(tables.length > 0, 'no tables found in app schemas');
  const missing = tables.filter((x) => !x.rls).map((x) => `${x.schema}.${x.name}`);
  assert.deepEqual(missing, [], `RLS disabled on: ${missing.join(', ')}`);
});

t('R-02 anon/authenticated have no INSERT/UPDATE/DELETE/TRUNCATE privilege on any app table', async () => {
  const r = await c.query(`
    select g.table_schema||'.'||g.table_name||' '||g.grantee||' '||g.privilege_type as x
      from information_schema.role_table_grants g
     where g.table_schema = any($1)
       and g.grantee in ('anon','authenticated','PUBLIC')
       and g.privilege_type in ('INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
     order by 1`, [APP_SCHEMAS]);
  // column-level write grants too
  const col = await c.query(`
    select table_schema||'.'||table_name||'.'||column_name||' '||grantee||' '||privilege_type as x
      from information_schema.column_privileges
     where table_schema = any($1) and grantee in ('anon','authenticated','PUBLIC')
       and privilege_type in ('INSERT','UPDATE','REFERENCES')
     order by 1`, [APP_SCHEMAS]);
  const all = [...r.rows, ...col.rows].map((x) => x.x);
  assert.deepEqual(all, [], `write grants found:\n${all.join('\n')}`);
});

t('R-02 no INSERT/UPDATE/DELETE/ALL policies for client roles', async () => {
  const r = await c.query(`
    select schemaname||'.'||tablename||' '||policyname||' '||cmd||' '||roles::text as x
      from pg_policies
     where schemaname = any($1) and cmd in ('INSERT','UPDATE','DELETE','ALL')
       and (roles && array['anon','authenticated','public']::name[])
     order by 1`, [APP_SCHEMAS]);
  assert.deepEqual(r.rows.map((x) => x.x), []);
});

t('R-03 no SELECT policy with using(true) for client roles', async () => {
  const r = await c.query(`
    select schemaname||'.'||tablename||' '||policyname as x
      from pg_policies
     where schemaname = any($1)
       and (roles && array['anon','authenticated','public']::name[])
       and coalesce(trim(qual),'') in ('', 'true')
     order by 1`, [APP_SCHEMAS]);
  assert.deepEqual(r.rows.map((x) => x.x), []);
});

t('R-03 anon has no SELECT on any app table (and no policies for anon/public)', async () => {
  const r = await c.query(`
    select table_schema||'.'||table_name as x from information_schema.role_table_grants
     where table_schema = any($1) and grantee in ('anon','PUBLIC') and privilege_type='SELECT'
     order by 1`, [APP_SCHEMAS]);
  const p = await c.query(`
    select schemaname||'.'||tablename||' '||policyname as x from pg_policies
     where schemaname = any($1) and roles && array['anon','public']::name[]`, [APP_SCHEMAS]);
  assert.deepEqual([...r.rows, ...p.rows].map((x) => x.x), []);
});

t('R-04 every tenant table has company_id NOT NULL', async () => {
  const tables = await appTables(c);
  const bad = [];
  for (const tb of tables) {
    if (GLOBAL_TABLES.has(tb.name)) continue;
    const r = await c.query(`
      select is_nullable from information_schema.columns
       where table_schema=$1 and table_name=$2 and column_name='company_id'`, [tb.schema, tb.name]);
    if (r.rowCount === 0) bad.push(`${tb.schema}.${tb.name} (no company_id)`);
    else if (r.rows[0].is_nullable === 'YES' && !NULLABLE_COMPANY_OK.has(tb.name)) bad.push(`${tb.schema}.${tb.name} (company_id nullable)`);
  }
  assert.deepEqual(bad, [], bad.join('\n'));
});

t('R-05 every FK to a tenant table is composite and includes company_id', async () => {
  const r = await c.query(`
    select con.conname, src.relname as src, dst.relname as dst,
           (select array_agg(a.attname order by a.attname) from unnest(con.conkey) k
              join pg_attribute a on a.attrelid=con.conrelid and a.attnum=k)::text[] as cols,
           (select array_agg(a.attname order by a.attname) from unnest(con.confkey) k
              join pg_attribute a on a.attrelid=con.confrelid and a.attnum=k)::text[] as fcols
      from pg_constraint con
      join pg_class src on src.oid=con.conrelid
      join pg_class dst on dst.oid=con.confrelid
      join pg_namespace n on n.oid=dst.relnamespace
     where con.contype='f' and n.nspname = any($1)`, [APP_SCHEMAS]);
  const withCompany = (x) => x.cols.includes('company_id') && x.fcols.includes('company_id');
  // Columns of each table already pinned to the row's company by a (company_id, col) FK.
  const pinned = new Map();
  for (const x of r.rows.filter(withCompany)) {
    const s = pinned.get(x.src) || new Set();
    x.cols.forEach((col) => s.add(col));
    pinned.set(x.src, s);
  }
  // A composite FK such as (route_id, stop_id) -> route_stops(route_id, id) is also safe when
  // route_id is itself pinned to company_id by another FK (same company transitively).
  const transitive = (x) => x.cols.length >= 2 && x.cols.some((col) => col !== 'company_id' && pinned.get(x.src)?.has(col));
  const bad = r.rows.filter((x) =>
    !GLOBAL_TABLES.has(x.dst) && !GLOBAL_TABLES.has(x.src) && !withCompany(x) && !transitive(x))
    .map((x) => `${x.src} -> ${x.dst} (${x.conname}: ${x.cols.join(',')})`);
  assert.deepEqual(bad, [], `single-column FKs between tenant tables:\n${bad.join('\n')}`);
});

t('R-08 every view in app schemas is security_invoker', async () => {
  const r = await c.query(`
    select n.nspname||'.'||v.relname as x, v.reloptions
      from pg_class v join pg_namespace n on n.oid=v.relnamespace
     where v.relkind in ('v','m') and n.nspname = any($1)`, [APP_SCHEMAS]);
  const bad = r.rows.filter((x) => !(x.reloptions || []).some((o) => /security_invoker=(true|on|1)/i.test(o))).map((x) => x.x);
  assert.deepEqual(bad, []);
});

t('R-09 every SECURITY DEFINER function sets search_path to empty', async () => {
  const r = await c.query(`
    select n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')' as f, p.proconfig
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where p.prosecdef and n.nspname not in ('pg_catalog','information_schema','auth','extensions','vault','pgsodium','storage','graphql','realtime')`);
  assert.ok(r.rowCount > 0, 'no SECURITY DEFINER functions found (expected writes to go through them)');
  const bad = r.rows.filter((x) => {
    const sp = (x.proconfig || []).find((s) => s.startsWith('search_path='));
    if (!sp) return true;
    const v = sp.slice('search_path='.length).replace(/"/g, '').trim();
    return !(v === '' || v === 'pg_catalog, pg_temp' || v === 'pg_catalog,pg_temp');
  }).map((x) => `${x.f} ${JSON.stringify(x.proconfig)}`);
  assert.deepEqual(bad, [], bad.join('\n'));
});

t('R-09 no function (definer or not) in app schemas lacks a fixed search_path', async () => {
  const r = await c.query(`
    select n.nspname||'.'||p.proname as f
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname = any($1) and p.prokind='f'
       and not exists (select 1 from unnest(coalesce(p.proconfig,'{}')) s where s like 'search_path=%')
       and not exists (select 1 from pg_depend d where d.objid=p.oid and d.deptype='e')`, [APP_SCHEMAS]);
  // Supabase Security Advisor flags "function_search_path_mutable" for these.
  assert.deepEqual(r.rows.map((x) => x.f), []);
});

t('R-07 anon EXECUTE only on the allowlist', async () => {
  const r = await c.query(`
    select n.nspname as s, p.proname as f, pg_get_function_identity_arguments(p.oid) as args
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname = any($1)
       and not exists (select 1 from pg_depend d where d.objid=p.oid and d.deptype='e')
       and has_function_privilege('anon', p.oid, 'EXECUTE')`, [APP_SCHEMAS]);
  const bad = r.rows.filter((x) => !ANON_ALLOWLIST.has(x.f)).map((x) => `${x.s}.${x.f}(${x.args})`);
  assert.deepEqual(bad, [], `anon can execute:\n${bad.join('\n')}`);
});

t('R-07 allowlisted anon functions are not SECURITY DEFINER', async () => {
  const r = await c.query(`
    select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname = any($1) and p.prosecdef and p.proname = any($2)
       and has_function_privilege('anon', p.oid, 'EXECUTE')`, [APP_SCHEMAS, [...ANON_ALLOWLIST]]);
  assert.deepEqual(r.rows.map((x) => x.proname), []);
});

t('R-07 PUBLIC has no EXECUTE on SECURITY DEFINER functions in app schemas', async () => {
  const r = await c.query(`
    select n.nspname||'.'||p.proname as f
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname = any($1) and p.prosecdef
       and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee=0 and a.privilege_type='EXECUTE'))`, [APP_SCHEMAS]);
  assert.deepEqual(r.rows.map((x) => x.f), []);
});

t('R-09 definer functions are not owned by anon/authenticated', async () => {
  const r = await c.query(`
    select p.proname, pg_get_userbyid(p.proowner) as owner
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname = any($1) and p.prosecdef
       and pg_get_userbyid(p.proowner) in ('anon','authenticated','service_role')`, [APP_SCHEMAS]);
  assert.deepEqual(r.rows, []);
});

t('authenticated/anon cannot CREATE in public schema (object shadowing)', async () => {
  const r = await c.query(`
    select r from unnest(array['anon','authenticated']) r
     where has_schema_privilege(r, 'public', 'CREATE')`);
  assert.deepEqual(r.rows, []);
});

t('client roles are not superuser / bypassrls', async () => {
  const r = await c.query(`
    select rolname from pg_roles where rolname in ('anon','authenticated') and (rolsuper or rolbypassrls)`);
  assert.deepEqual(r.rows, []);
});
