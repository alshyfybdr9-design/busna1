// DEV ONLY (e2e harness): brings up the full local stack for tests/e2e.
//   1. resets the LOCAL database (scripts/db-reset.sh --seed) and applies scripts/e2e/seed-e2e.sql
//   2. PostgREST (pinned release, scripts/e2e/postgrest.mjs) on that database, with a per-run JWT secret
//   3. the gateway (scripts/e2e/gateway.mjs): https://127.0.0.1:8443 for the browser, plus an
//      internal http port for the edge handlers and the mock Tap
// Refuses anything but a local Postgres. Nothing here is deployed or shipped.
// Run directly (`node scripts/e2e/stack.mjs`) to keep the stack up for manual testing.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { BIN_DIR, ensurePostgrest } from './postgrest.mjs';
import { startGateway } from './gateway.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// its own database, so the e2e reset never collides with tests/db or tests/security runs
const DB = process.env.BUSNA_E2E_DB || 'busna_e2e';
const HOST = process.env.PGHOST || '127.0.0.1';
const PG_PORT = Number(process.env.PGPORT || 5432);
const PG_USER = process.env.PGUSER || 'postgres';
const AUTH_ROLE = 'busna_e2e_authenticator';

if (!['127.0.0.1', 'localhost', '::1'].includes(HOST)) throw new Error(`e2e stack only runs against a local Postgres (got ${HOST})`);

function ensureCert() {
  const cert = join(BIN_DIR, 'localhost-cert.pem');
  const key = join(BIN_DIR, 'localhost-key.pem');
  if (!existsSync(cert) || !existsSync(key)) {
    mkdirSync(BIN_DIR, { recursive: true });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  }
  return { cert, key };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// universityUrl: a made-up https address on the reserved .test domain; browser tests stub it (never a real site)
export async function startStack({ port = 8443, internalPort = 8444, pgrstPort = 3301, reset = true, verbose = !!process.env.E2E_VERBOSE,
  universityUrl = 'https://uni.example.test/app' } = {}) {
  const log = verbose ? (m) => console.error(`[e2e] ${m}`) : () => {};
  if (reset) {
    execFileSync('bash', [join(ROOT, 'scripts/db-reset.sh'), '--seed'], { stdio: verbose ? 'inherit' : 'ignore', env: { ...process.env, BUSNA_DB: DB } });
    execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', HOST, '-p', String(PG_PORT), '-U', PG_USER, '-d', DB,
      '--single-transaction', '-f', join(ROOT, 'scripts/e2e/seed-e2e.sql')], { stdio: verbose ? 'inherit' : ['ignore', 'ignore', 'inherit'] });
  }
  const dbConfig = { host: HOST, port: PG_PORT, user: PG_USER, database: DB };

  // PostgREST's login role: no privileges of its own, switches to anon/authenticated/service_role per JWT
  const pass = randomBytes(16).toString('hex');
  const admin = new pg.Client(dbConfig);
  await admin.connect();
  await admin.query(`do $$ begin
      if not exists (select 1 from pg_roles where rolname = '${AUTH_ROLE}') then create role ${AUTH_ROLE} login noinherit; end if;
    end $$`);
  await admin.query(`alter role ${AUTH_ROLE} with login noinherit password '${pass}'`);
  await admin.query(`grant anon, authenticated, service_role to ${AUTH_ROLE}`);
  await admin.end();

  const bin = await ensurePostgrest();
  const jwtSecret = randomBytes(32).toString('hex');
  const pgrst = spawn(bin, [], {
    env: {
      PGRST_DB_URI: `postgres://${AUTH_ROLE}:${pass}@${HOST}:${PG_PORT}/${DB}`,
      PGRST_DB_SCHEMAS: 'public',
      PGRST_DB_ANON_ROLE: 'anon',
      PGRST_JWT_SECRET: jwtSecret,
      PGRST_SERVER_HOST: '127.0.0.1',
      PGRST_SERVER_PORT: String(pgrstPort),
      PGRST_DB_POOL: '10',
      PGRST_LOG_LEVEL: verbose ? 'info' : 'crit',
    },
    stdio: ['ignore', verbose ? 'inherit' : 'ignore', verbose ? 'inherit' : 'pipe'],
  });
  const killOnExit = () => { try { pgrst.kill(); } catch {} };
  process.once('exit', killOnExit);
  let pgrstErr = '';
  pgrst.stderr?.on('data', (d) => { pgrstErr = (pgrstErr + d).slice(-2000); });
  const postgrestUrl = `http://127.0.0.1:${pgrstPort}`;
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    await sleep(100);
    if (pgrst.exitCode !== null) throw new Error(`PostgREST exited (${pgrst.exitCode}): ${pgrstErr}`);
    ready = await fetch(`${postgrestUrl}/`).then((r) => r.status < 500).catch(() => false);
  }
  if (!ready) { pgrst.kill(); throw new Error(`PostgREST did not start: ${pgrstErr}`); }

  const { cert, key } = ensureCert();
  const gw = await startGateway({
    webDir: join(ROOT, 'web'), postgrestUrl, jwtSecret, dbConfig, httpsPort: port, httpPort: internalPort,
    cert: await readFile(cert), key: await readFile(key), universityUrl, log,
  });

  const query = async (sql, params) => {
    const c = new pg.Client(dbConfig);
    await c.connect();
    try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
  };

  // raw REST as a given JWT, like any client holding that token would
  async function rpc(jwt, fn, args = {}) {
    const r = await fetch(`${gw.internalUrl}/rest/v1/rpc/${fn}`, {
      method: 'POST', headers: { apikey: gw.anonKey, Authorization: `Bearer ${jwt || gw.anonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: r.status, data };
  }
  async function tap(path, body) {
    const r = await fetch(`${gw.internalUrl}/__tap/${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return r.json();
  }

  return {
    base: gw.publicUrl, internal: gw.internalUrl, anonKey: gw.anonKey, serviceKey: gw.serviceKey,
    tokenFor: gw.tokenFor, totpSecret: gw.totpSecret, rpc, query, tap,
    async stop() {
      await gw.close();
      pgrst.kill();
      await new Promise((r) => (pgrst.exitCode !== null ? r() : pgrst.once('exit', r)));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await startStack({ verbose: true });
  console.log(`e2e stack up: ${s.base}  (sign in with any seeded phone, code 123456; Ctrl+C to stop)`);
  process.on('SIGINT', async () => { await s.stop(); process.exit(0); });
}
