// R-40..R-44, child safety rule 5: medical notes encrypted, only crew of the child's trip + owner, every view logged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);
const NOTE = 'ربو - بخاخ';

async function view(c, uid, student) {
  await asAdmin(c);
  await actAs(c, uid);
  return attempt(c, `select public.student_medical($1) j`, [student]);
}
async function logCount(c, student, allowed) {
  await asAdmin(c);
  return (await c.query(`select count(*)::int n from public.medical_access_log where student_id=$1 and allowed=$2`, [student, allowed])).rows[0].n;
}

t('R-40 stored ciphertext is not plaintext and decrypts only with the vault key', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await c.query(`select medical_notes_enc from public.students where id=$1`, [A.student]);
    const buf = r.rows[0].medical_notes_enc;
    assert.ok(Buffer.isBuffer(buf) && buf.length > 0);
    assert.equal(buf.includes(Buffer.from('ربو')), false, 'plaintext visible in ciphertext column');
    const bad = await attempt(c, `select extensions.pgp_sym_decrypt($1, 'wrong-key-0000000000') x`, [buf]);
    assert.equal(bad.ok, false);
  });
});

t('R-42 attendant and driver of today\'s trip carrying the child can read; view is logged', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    for (const u of [A.attendant, A.driver]) {
      const r = await view(c, u, A.student);
      assert.ok(r.ok, r.error);
      assert.equal(r.rows[0].j.allowed, true);
      assert.equal(r.rows[0].j.notes, NOTE);
    }
    assert.equal(await logCount(c, A.student, true), 2);
  });
});

t('R-42 company owner can read own company child; owner of another company cannot', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const ok = await view(c, A.owner, A.student);
    assert.equal(ok.rows[0].j.allowed, true);
    const no = await view(c, B.owner, A.student);
    assert.ok(!no.ok || no.rows[0].j.allowed === false);
    assert.equal(no.ok && no.rows[0].j.notes, undefined);
  });
});

t('R-42/R-43 refused for parents (own or other child), other crews, crew of another route; refusals logged', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const cases = [
      [A.parent, A.student], [A.parent2, A.student], [B.parent, A.student],
      [B.driver, A.student], [B.attendant, A.student],
      [A.attendant, A.student2], // child 2 is not on any trip of this attendant
    ];
    for (const [u, s] of cases) {
      const r = await view(c, u, s);
      assert.ok(r.ok, r.error);
      assert.equal(r.rows[0].j.allowed, false);
      assert.equal(r.rows[0].j.notes, undefined);
      assert.equal(JSON.stringify(r.rows[0].j).includes('ربو'), false);
    }
    assert.ok(await logCount(c, A.student, false) >= 5);
  });
});

t('R-42 crew access ends when the trip day is over (yesterday\'s crew cannot read)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await c.query(`update public.trips set service_date = service_date - 1 where company_id=$1`, [A.id]);
    const r = await view(c, A.attendant, A.student);
    assert.equal(r.rows[0].j.allowed, false);
  });
});

t('Brief rule 5: "staff" role (not crew, not owner) must not read medical notes', async () => {
  // Brief: "Medical notes are visible only to the crew of that child's trip and to the company owner."
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const staff = crypto.randomUUID();
    await c.query(`insert into auth.users(id, phone) values ($1, '966511112222')`, [staff]);
    await c.query(`insert into public.memberships(company_id,user_id,role,full_name) values ($1,$2,'staff','موظف')`, [A.id, staff]);
    const r = await view(c, staff, A.student);
    assert.equal(r.rows[0].j.allowed, false, 'staff role can read medical notes');
  });
});

t('R-43 medical_access_log readable only by the company owner, never writable by clients', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await view(c, A.attendant, A.student);
    for (const u of [A.attendant, A.driver, A.parent]) {
      await asAdmin(c);
      await actAs(c, u);
      assert.equal((await c.query(`select count(*)::int n from public.medical_access_log`)).rows[0].n, 0);
      const w = await attempt(c, `insert into public.medical_access_log(company_id, student_id, allowed) values ($1,$2,true)`, [A.id, A.student]);
      assert.equal(w.ok, false);
    }
    await asAdmin(c);
    await actAs(c, A.owner);
    assert.ok((await c.query(`select count(*)::int n from public.medical_access_log`)).rows[0].n >= 1);
  });
});

t('R-44 rosters, my_children, notifications never contain medical text', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const roster = await (async () => { await actAs(c, A.attendant); return c.query(`select public.trip_roster($1)::text j`, [A.trip]); })();
    assert.equal(roster.rows[0].j.includes('ربو'), false);
    assert.match(roster.rows[0].j, /has_medical_note/);
    await asAdmin(c);
    await actAs(c, A.parent);
    const mine = await c.query(`select public.my_children()::text j`);
    assert.equal(mine.rows[0].j.includes('ربو'), false);
  });
});

t('R-41 the medical key and decrypt helpers are not executable by API roles', async () => {
  await tx(async (c) => {
    for (const role of ['anon', 'authenticated']) {
      for (const f of ['app.medical_key()', 'app.decrypt_medical(bytea)', 'app.encrypt_medical(text)']) {
        const r = await c.query(`select has_function_privilege($1, $2, 'EXECUTE') x`, [role, f]);
        assert.equal(r.rows[0].x, false, `${role} can execute ${f}`);
      }
      const v = await c.query(`select has_schema_privilege($1, 'vault', 'USAGE') x`, [role]);
      assert.equal(v.rows[0].x, false, `${role} has USAGE on vault`);
    }
  });
});

t('R-40 only the company manager writes the note, only with medical consent; text never in audit_log', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    for (const u of [A.parent, A.driver, A.attendant, B.owner]) {
      await asAdmin(c); await actAs(c, u);
      const r = await attempt(c, `select public.set_student_medical_note($1, 'x')`, [A.student]);
      assert.equal(r.ok, false, `set_student_medical_note allowed for ${u}`);
    }
    await asAdmin(c);
    await c.query(`update public.consents set withdrawn_at = now() where student_id=$1 and purpose='medical_note'`, [A.student]);
    await actAs(c, A.owner);
    const noConsent = await attempt(c, `select public.set_student_medical_note($1, 'حساسية فول سوداني')`, [A.student]);
    assert.equal(noConsent.ok, false, 'note stored without medical_note consent');
    assert.match(noConsent.error, /consent_required/);
    await asAdmin(c);
    await c.query(`insert into public.consents(company_id, student_id, guardian_id, purpose, policy_version) values ($1,$2,$3,'medical_note','v1')`, [A.id, A.student, A.guardian]);
    await actAs(c, A.owner);
    await c.query(`select public.set_student_medical_note($1, 'حساسية فول سوداني')`, [A.student]);
    await asAdmin(c);
    const audit = (await c.query(`select coalesce(string_agg(data::text, ' '), '') d from public.audit_log where entity_id=$1`, [A.student])).rows[0].d;
    assert.equal(audit.includes('حساسية'), false, 'medical text written into audit_log');
  });
});

t('P-02 withdrawing medical consent deletes the stored note', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await actAs(c, A.parent);
    await c.query(`select public.set_medical_consent($1, false)`, [A.student]);
    await asAdmin(c);
    const r = await c.query(`select medical_notes_enc is null gone from public.students where id=$1`, [A.student]);
    assert.equal(r.rows[0].gone, true);
  });
});

t('a parent cannot withdraw medical consent / delete the note of someone else\'s child', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await actAs(c, A.parent2);
    const r = await attempt(c, `select public.set_medical_consent($1, false)`, [A.student]);
    assert.equal(r.ok, false);
    await asAdmin(c);
    assert.equal((await c.query(`select medical_notes_enc is not null x from public.students where id=$1`, [A.student])).rows[0].x, true);
  });
});
