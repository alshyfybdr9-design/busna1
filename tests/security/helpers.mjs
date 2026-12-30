// Shared helpers for security tests.
// Every test runs inside a transaction that is ALWAYS rolled back.
import pg from 'pg';

export const DB = {
  host: process.env.PGHOST || '127.0.0.1',
  user: process.env.PGUSER || 'postgres',
  database: process.env.PGDATABASE || 'busna_schools',
  port: Number(process.env.PGPORT || 5432),
};

// Functions anon may execute (docs/security.md §3.10). Keep in sync.
export const ANON_ALLOWLIST = new Set([]);

// Schemas the app owns (API-exposed or private helpers).
export const APP_SCHEMAS = ['public', 'app'];

export async function connect() {
  const c = new pg.Client(DB);
  await c.connect();
  return c;
}

/** Run fn(client) inside BEGIN ... ROLLBACK. */
export async function tx(fn) {
  const c = await connect();
  try {
    await c.query('begin');
    return await fn(c);
  } finally {
    try { await c.query('rollback'); } catch {}
    await c.end();
  }
}

// Users who sign in with a second factor (platform admins, P6-1). Their tokens carry aal2.
export const MFA_USERS = new Set();

/**
 * Switch the current transaction to act as an authenticated user.
 * Tokens carry `aal` like Supabase Auth's: 'aal1' after SMS OTP, 'aal2' for MFA_USERS.
 * opts.aal overrides it; opts.aal = null sends a token WITHOUT the claim (not issued by Supabase Auth).
 */
export async function actAs(c, uid, role = 'authenticated', opts = {}) {
  const aal = 'aal' in opts ? opts.aal : (MFA_USERS.has(uid) ? 'aal2' : 'aal1');
  const claims = { role };
  if (uid) claims.sub = uid;
  if (uid && aal) claims.aal = aal;
  await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
  if (uid) await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [uid]);
  await c.query(`set local role ${role === 'anon' ? 'anon' : role}`);
}

/** Back to postgres (superuser) within the same transaction. */
export async function asAdmin(c) {
  await c.query('reset role');
  await c.query(`select set_config('request.jwt.claims', '', true)`);
}

/** Run a statement under a savepoint; return {ok, rows, error}. */
export async function attempt(c, sql, params = []) {
  await c.query('savepoint sp');
  try {
    const r = await c.query(sql, params);
    await c.query('release savepoint sp');
    return { ok: true, rows: r.rows, rowCount: r.rowCount };
  } catch (e) {
    await c.query('rollback to savepoint sp');
    return { ok: false, error: e.message, code: e.code };
  }
}

export async function dbReachable() {
  try {
    const c = await connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}

export async function tableExists(c, name, schema = 'public') {
  const r = await c.query(
    `select 1 from pg_class t join pg_namespace n on n.oid=t.relnamespace
     where n.nspname=$1 and t.relname=$2 and t.relkind in ('r','p')`, [schema, name]);
  return r.rowCount > 0;
}

export async function fnExists(c, name, schema = 'public') {
  const r = await c.query(
    `select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname=$1 and p.proname=$2`, [schema, name]);
  return r.rowCount > 0;
}

export async function appTables(c) {
  const r = await c.query(
    `select n.nspname as schema, t.relname as name, t.relrowsecurity as rls, t.relforcerowsecurity as force
       from pg_class t join pg_namespace n on n.oid=t.relnamespace
      where n.nspname = any($1) and t.relkind in ('r','p')
      order by 1,2`, [APP_SCHEMAS]);
  return r.rows;
}

export async function columns(c, table, schema = 'public') {
  const r = await c.query(
    `select column_name from information_schema.columns where table_schema=$1 and table_name=$2`,
    [schema, table]);
  return r.rows.map((x) => x.column_name);
}

export const uuid = () => crypto.randomUUID();
