// R-03, R-04, R-10, T1/T6: cross-company reads, parent sees only own children, anon sees nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable, appTables } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function tenantTables(c) {
  const rows = await appTables(c);
  const out = [];
  for (const r of rows) {
    if (r.schema !== 'public') continue;
    const has = await c.query(
      `select 1 from information_schema.columns where table_schema='public' and table_name=$1 and column_name='company_id'`, [r.name]);
    if (has.rowCount) out.push(r.name);
  }
  return out;
}

t('every role of company A sees zero rows of company B in every tenant table', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const tables = await tenantTables(c);
    assert.ok(tables.length >= 10);
    const leaks = [];
    for (const who of ['owner', 'driver', 'attendant', 'parent', 'parent2']) {
      await asAdmin(c);
      await actAs(c, A[who]);
      for (const tb of tables) {
        const r = await attempt(c, `select count(*)::int n from public.${tb} where company_id = $1`, [B.id]);
        if (r.ok && r.rows[0].n > 0) leaks.push(`${who}@A sees ${r.rows[0].n} row(s) of B in ${tb}`);
      }
    }
    await asAdmin(c);
    assert.deepEqual(leaks, [], leaks.join('\n'));
    // positive control: the owner really can read own-company rows (so the zero above is meaningful)
    await actAs(c, A.owner);
    const own = await c.query(`select (select count(*) from public.students where company_id=$1)::int s,
                                      (select count(*) from public.trips where company_id=$1)::int t`, [A.id]);
    assert.ok(own.rows[0].s >= 2 && own.rows[0].t >= 2, 'positive control failed: owner cannot read own rows');
  });
});

t('owner of A cannot see B in companies table', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    await actAs(c, A.owner);
    const r = await c.query(`select id from public.companies`);
    assert.deepEqual(r.rows.map((x) => x.id), [A.id]);
  });
});

t('parent sees only own child (students, trip_students, receivers, absences, invoices)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await actAs(c, A.parent);
    const s = await c.query(`select id from public.students`);
    assert.deepEqual(s.rows.map((x) => x.id), [A.student]);
    const ts = await c.query(`select distinct student_id from public.trip_students`);
    assert.deepEqual(ts.rows.map((x) => x.student_id), [A.student]);
    const ar = await c.query(`select distinct student_id from public.authorized_receivers`);
    assert.deepEqual(ar.rows.map((x) => x.student_id), [A.student]);
    const g = await c.query(`select id from public.guardians`);
    assert.deepEqual(g.rows.map((x) => x.id), [A.guardian]);
    const inv = await c.query(`select guardian_id from public.fee_invoices`);
    assert.ok(inv.rows.every((x) => x.guardian_id === A.guardian));
    const m = await c.query(`select conversation_id from public.messages`);
    assert.ok(m.rows.every((x) => x.conversation_id === A.conversation));
  });
});

t('parent cannot read trips, positions, route stops of others, trip_events, logs, memberships of others', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await actAs(c, A.parent);
    for (const tb of ['bus_positions', 'trip_events', 'route_stops', 'route_students', 'medical_access_log', 'audit_log', 'alerts']) {
      const r = await attempt(c, `select count(*)::int n from public.${tb}`);
      assert.ok(!r.ok || r.rows[0].n === 0, `parent can read ${tb}`);
    }
    const mem = await c.query(`select count(*)::int n from public.memberships`);
    assert.equal(mem.rows[0].n, 0, 'parent sees staff memberships (phones)');
  });
});

t('my_children returns only own children; parent2 does not get child 1', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await actAs(c, A.parent2);
    const r = await c.query(`select public.my_children() j`);
    const ids = r.rows[0].j.map((x) => x.id);
    assert.deepEqual(ids, [A.student2]);
    assert.ok(!JSON.stringify(r.rows[0].j).includes('ربو'), 'medical plaintext in my_children');
  });
});

t('parent-facing RPCs refuse another family\'s child (same company and other company)', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    await actAs(c, A.parent);
    const calls = [
      [`select public.child_history($1)`, (s) => [s]],
      [`select public.add_authorized_receiver($1, 'غريب', 'عم')`, (s) => [s]],
      [`select public.report_absence($1, (now() at time zone 'Asia/Riyadh')::date)`, (s) => [s]],
      [`select public.set_medical_consent($1, true)`, (s) => [s]],
      [`select public.track_child($1)`, (s) => [s]],
    ];
    for (const victim of [A.student2, B.student]) {
      for (const [sql, args] of calls) {
        const r = await attempt(c, sql, args(victim));
        assert.equal(r.ok, false, `${sql} succeeded for victim ${victim}`);
        assert.match(r.error, /not_found/, `${sql}: error should be not_found (no oracle), got ${r.error}`);
      }
    }
  });
});

t('company owner RPCs do not leak another company (generic probe of every public function taking a uuid)', async () => {
  // Calls every public function whose arguments are all uuid with B's ids while acting as A's owner.
  // Any call that returns non-empty data mentioning B's ids is a leak.
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const fns = await c.query(`
      select p.proname, p.pronargs, p.oid::regprocedure::text sig,
             (select array_agg(format_type(t,null)) from unnest(p.proargtypes) t) types
        from pg_proc p join pg_namespace n on n.oid=p.pronamespace
       where n.nspname='public' and p.pronargs between 1 and 1 and p.prokind='f'
         and has_function_privilege('authenticated', p.oid, 'EXECUTE')`);
    const bIds = [B.id, B.student, B.trip, B.route, B.bus, B.school, B.invoice, B.conversation];
    const leaks = [];
    for (const who of ['owner', 'driver', 'attendant', 'parent']) {
      for (const f of fns.rows) {
        if (f.types[0] !== 'uuid') continue;
        for (const id of bIds) {
          await asAdmin(c);
          await actAs(c, A[who]);
          const r = await attempt(c, `select to_jsonb(public.${f.proname}($1::uuid))::text j`, [id]);
          if (r.ok && r.rows[0].j && bIds.some((x) => x !== id && r.rows[0].j.includes(x))) {
            leaks.push(`${who}@A ${f.sig}(${id}) -> ${r.rows[0].j.slice(0, 120)}`);
          }
          if (r.ok && r.rows[0].j && /ربو/.test(r.rows[0].j)) leaks.push(`${who}@A ${f.sig} returned B medical note`);
        }
      }
    }
    await asAdmin(c);
    assert.deepEqual(leaks, [], leaks.join('\n'));
  });
});

t('anon: no table readable, no sensitive function executable', async () => {
  await tx(async (c) => {
    await twoCompanies(c);
    await actAs(c, null, 'anon');
    const tables = (await c.query(`select tablename from pg_tables where schemaname='public'`)).rows.map((x) => x.tablename);
    const readable = [];
    for (const tb of tables) {
      const r = await attempt(c, `select count(*)::int n from public.${tb}`);
      if (r.ok && r.rows[0].n > 0) readable.push(tb);
    }
    assert.deepEqual(readable, [], `anon can read rows of: ${readable.join(', ')}`);
    for (const sql of [`select public.my_children()`, `select public.my_session()`, `select public.preview_invite('12345678')`,
                       `select public.claim_invite('12345678','father')`]) {
      const r = await attempt(c, sql);
      assert.equal(r.ok, false, `anon executed: ${sql}`);
    }
  });
});

t('authenticated user with no role (fresh sign-up) sees nothing', async () => {
  await tx(async (c) => {
    await twoCompanies(c);
    const u = crypto.randomUUID();
    await c.query(`insert into auth.users(id, phone) values ($1, '966599999990')`, [u]);
    await actAs(c, u);
    const tables = (await c.query(`select tablename from pg_tables where schemaname='public' and tablename <> 'plans'`)).rows.map((x) => x.tablename);
    const readable = [];
    for (const tb of tables) {
      const r = await attempt(c, `select count(*)::int n from public.${tb}`);
      if (r.ok && r.rows[0].n > 0) readable.push(tb);
    }
    assert.deepEqual(readable, []);
  });
});

t('students.medical_notes_enc (ciphertext) not selectable by any client', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    for (const who of ['owner', 'parent', 'driver']) {
      await asAdmin(c);
      await actAs(c, A[who]);
      const r = await attempt(c, `select medical_notes_enc from public.students limit 1`);
      assert.equal(r.ok, false, `${who} can select medical_notes_enc`);
    }
  });
});

async function invite(c, A, phoneDigits) {
  // company owner creates an invite for child 1 bound to a phone; returns the one-time code
  await asAdmin(c);
  await actAs(c, A.owner);
  const r = await c.query(`select public.create_invite($1, $2) j`, [A.student, phoneDigits]);
  await asAdmin(c);
  return r.rows[0].j;
}
async function newParent(c, phone) {
  const u = crypto.randomUUID();
  await c.query(`insert into auth.users(id, phone) values ($1, $2)`, [u, phone]);
  await actAs(c, u);
  await c.query(`select public.set_my_profile('أب جديد')`);
  await c.query(`select public.accept_policy(array['transport','location_sharing'], 'v1')`);
  await asAdmin(c);
  return u;
}

t('invite: only the phone it was issued to can claim it; wrong/other-phone/used/revoked codes all look the same', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invite(c, A, '0551234567');
    const right = await newParent(c, '966551234567');
    const wrongPhone = await newParent(c, '966551234568');
    // other phone with the right code
    await actAs(c, wrongPhone);
    const r1 = await c.query(`select public.claim_invite($1,'father') j`, [inv.code]);
    assert.deepEqual(r1.rows[0].j, { ok: false, error: 'code_invalid' });
    const p1 = await c.query(`select public.preview_invite($1) j`, [inv.code]);
    assert.deepEqual(p1.rows[0].j, { ok: false, error: 'code_invalid' }, 'preview leaks child name to another phone');
    // right phone, wrong code
    await asAdmin(c); await actAs(c, right);
    const r2 = await c.query(`select public.claim_invite('00000000','father') j`);
    assert.deepEqual(r2.rows[0].j, { ok: false, error: 'code_invalid' });
    // right phone, right code (Arabic-Indic digits accepted)
    const arabic = inv.code.replace(/[0-9]/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]);
    const r3 = await c.query(`select public.claim_invite($1,'father') j`, [arabic]);
    assert.equal(r3.rows[0].j.ok, true, JSON.stringify(r3.rows[0].j));
    // the new guardian now sees the child, and only that child
    const kids = await c.query(`select public.my_children() j`);
    assert.deepEqual(kids.rows[0].j.map((x) => x.id), [A.student]);
    // single use
    await asAdmin(c);
    const again = await newParent(c, '966551234569');
    await actAs(c, again);
    const r4 = await c.query(`select public.claim_invite($1,'father') j`, [inv.code]);
    assert.equal(r4.rows[0].j.ok, false);
  });
});

t('invite: revoked and expired codes are refused; hash never readable by clients', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const inv = await invite(c, A, '0551230000');
    const u = await newParent(c, '966551230000');
    await actAs(c, A.owner);
    await c.query(`select public.revoke_invite($1)`, [inv.invite_id]);
    const h = await attempt(c, `select code_hash from public.student_invites`);
    assert.equal(h.ok, false, 'owner can read invite code_hash');
    await asAdmin(c); await actAs(c, u);
    assert.equal((await c.query(`select public.claim_invite($1,'mother') j`, [inv.code])).rows[0].j.ok, false);
    const inv2 = await invite(c, A, '0551230000');
    await c.query(`update public.student_invites set expires_at = now() - interval '1 second' where id=$1`, [inv2.invite_id]);
    await actAs(c, u);
    assert.equal((await c.query(`select public.claim_invite($1,'mother') j`, [inv2.code])).rows[0].j.ok, false);
  });
});

t('invite: brute force is rate limited (10 tries/hour) and the counter survives failures', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const u = await newParent(c, '966551239999');
    await actAs(c, u);
    let limited = false;
    for (let i = 0; i < 12; i++) {
      const r = await attempt(c, `select public.claim_invite($1,'father') j`, [String(10000000 + i)]);
      if (!r.ok && /rate_limited/.test(r.error)) { limited = true; break; }
    }
    assert.ok(limited, 'no rate limit on invite codes');
  });
});

t('invite: owner of company B cannot create an invite for a child of company A (would hijack the child)', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    await actAs(c, B.owner);
    const r = await attempt(c, `select public.create_invite($1, '0551111111')`, [A.student]);
    assert.equal(r.ok, false);
    assert.match(r.error, /not_found/);
    await asAdmin(c); await actAs(c, A.driver);
    const r2 = await attempt(c, `select public.create_invite($1, '0551111111')`, [A.student]);
    assert.equal(r2.ok, false, 'driver can create guardian invites');
  });
});
