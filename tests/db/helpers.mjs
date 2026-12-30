// Test helpers: every test runs in one transaction that is always rolled back, and acts as
// a given user exactly like Supabase/PostgREST does: request.jwt.claims + SET ROLE authenticated.
// Needs the local DB from `npm run db:reset` (seeded with scripts/seed-demo.sql).
import pg from 'pg';

export const IDS = {
  companyA: 'a0000000-0000-4000-8000-000000000001',
  companyB: 'b0000000-0000-4000-8000-000000000001',
  platformAdmin: 'f0000000-0000-4000-8000-000000000001',
  ownerA: 'a1000000-0000-4000-8000-000000000001',
  driverA: 'a2000000-0000-4000-8000-000000000001',
  driverA2: 'a2000000-0000-4000-8000-000000000002',
  attendantA: 'a3000000-0000-4000-8000-000000000001',
  parentA1: 'a4000000-0000-4000-8000-000000000001', // سارة + عمر
  parentA2: 'a4000000-0000-4000-8000-000000000002', // لينا
  ownerB: 'b1000000-0000-4000-8000-000000000001',
  driverB: 'b2000000-0000-4000-8000-000000000001',
  attendantB: 'b3000000-0000-4000-8000-000000000001',
  parentB1: 'b4000000-0000-4000-8000-000000000001', // يوسف
  sara: 'a5000000-0000-4000-8000-000000000001',
  // stage 4 seed: fee plan for everyone in A; invoices (Dec: سارة paid, عمر overdue; Jan: سارة, عمر, لينا due)
  planA: 'ac000000-0000-4000-8000-000000000001',
  planA2: 'ac000000-0000-4000-8000-000000000002',
  invSaraDec: 'ad000000-0000-4000-8000-000000000001',
  invOmarDec: 'ad000000-0000-4000-8000-000000000002',
  invSaraJan: 'ad000000-0000-4000-8000-000000000003',
  invOmarJan: 'ad000000-0000-4000-8000-000000000004',
  invLinaJan: 'ad000000-0000-4000-8000-000000000005',
  invYousefJan: 'bd000000-0000-4000-8000-000000000001',
  omar: 'a5000000-0000-4000-8000-000000000002',
  lina: 'a5000000-0000-4000-8000-000000000003',
  yousef: 'b5000000-0000-4000-8000-000000000001',
  routeA1: 'aa000000-0000-4000-8000-000000000001',
  routeA2: 'aa000000-0000-4000-8000-000000000002',
  routeB1: 'ba000000-0000-4000-8000-000000000001',
  stopA1: 'ab000000-0000-4000-8000-000000000001',
  schoolA: 'a7000000-0000-4000-8000-000000000001',
  khaledReceiver: 'a8000000-0000-4000-8000-000000000001', // authorized for سارة
  convA1: 'ae000000-0000-4000-8000-000000000001', // stage 5 seed: أبو سارة ↔ company A (last company message unread)
};

const config = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  database: process.env.BUSNA_DB || 'busna_schools',
};

class Db {
  constructor(client) {
    this.client = client;
    this.n = 0;
    this.extraClaims = {}; // e.g. { aal: 'aal1' }; by default the platform admin is aal2 (TOTP done), everyone else aal1
  }

  /** Run SQL as the DB owner (superuser), e.g. for fixtures and assertions on raw tables. */
  async admin(sql, params = []) {
    return (await this.client.query(sql, params)).rows;
  }

  /** Run SQL as a signed-in user (role authenticated), as anon (uid = null) or as 'service_role'. */
  async as(uid, sql, params = []) {
    const sp = `sp_${++this.n}`;
    const c = this.client;
    await c.query(`savepoint ${sp}`);
    try {
      const service = uid === 'service_role';
      const claims = service ? { role: 'service_role' } : uid ? { sub: uid, role: 'authenticated', aal: uid === IDS.platformAdmin ? 'aal2' : 'aal1', ...this.extraClaims } : { role: 'anon' };
      await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
      await c.query(service ? 'set local role service_role' : uid ? 'set local role authenticated' : 'set local role anon');
      const res = await c.query(sql, params);
      await c.query('reset role');
      await c.query(`select set_config('request.jwt.claims', '', true)`);
      await c.query(`release savepoint ${sp}`);
      return res.rows;
    } catch (err) {
      await c.query(`rollback to savepoint ${sp}`);
      await c.query('reset role');
      throw err;
    }
  }

  /** Call public.<fn>(named args) as a user; returns the single result value. */
  async rpc(uid, fn, args = {}) {
    if (!/^[a-z_]+$/.test(fn)) throw new Error('bad function name');
    const keys = Object.keys(args);
    keys.forEach((k) => { if (!/^p_[a-z_]+$/.test(k)) throw new Error('bad arg ' + k); });
    const call = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
    const values = keys.map((k) => {
      const v = args[k];
      // objects and arrays of objects go as JSON (jsonb params); arrays of scalars as Postgres arrays
      const isJson = v !== null && typeof v === 'object'
        && (!Array.isArray(v) || v.some((x) => x !== null && typeof x === 'object'));
      return isJson ? JSON.stringify(v) : v;
    });
    const rows = await this.as(uid, `select public.${fn}(${call}) as r`, values);
    return rows[0].r;
  }

  /** Call public.<fn>(named args) as service_role (what the edge functions do with the service key). */
  async service(fn, args = {}) {
    return this.rpc('service_role', fn, args);
  }

  /** Today's trip id for a route + direction (creates today's trips if the seed was from another day). */
  async tripId(routeId, direction) {
    const rows = await this.admin(
      `select t.id from public.trips t where t.route_id = $1 and t.direction = $2 and t.service_date = app.today_riyadh()`,
      [routeId, direction],
    );
    return rows[0]?.id;
  }

  /**
   * Parents' notifications for crew records are held for the 10-second undo window
   * (notifications.deliver_after). now() is fixed inside a test transaction, so tests
   * "let the window pass" by moving held rows into the past.
   */
  async releaseHeld() {
    await this.admin(`update public.notifications set deliver_after = now() - interval '1 second' where deliver_after > now()`);
  }
}

/** Run fn(db) inside a transaction that is always rolled back. */
export async function withDb(fn) {
  const client = new pg.Client(config);
  await client.connect();
  try {
    await client.query('begin');
    const db = new Db(client);
    // make sure today's (Riyadh) trips exist even if the seed ran on an earlier day
    await db.admin(`select app.generate_trips($1, app.today_riyadh(), true), app.generate_trips($2, app.today_riyadh(), true)`,
      [IDS.companyA, IDS.companyB]);
    await fn(db);
  } finally {
    await client.query('rollback').catch(() => {});
    await client.end();
  }
}

/** Matches a Postgres error by our short error code (message) or by SQLSTATE. */
export function pgError(codeOrMessage) {
  return (err) => err && (err.message === codeOrMessage || err.code === codeOrMessage
    || String(err.message).includes(codeOrMessage));
}
