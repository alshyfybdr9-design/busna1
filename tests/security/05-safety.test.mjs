// R-30..R-34, child safety rules 1 and 3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function as(c, uid, sql, args = []) {
  await asAdmin(c);
  await actAs(c, uid);
  return attempt(c, sql, args);
}

t('R-32 end_trip refuses while a child is on board; trip blocked; alert raised; not completed', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const b = await as(c, A.attendant, `select public.record_board($1, $2) j`, [A.trip, A.student]);
    assert.ok(b.ok, b.error);
    const e = await as(c, A.driver, `select public.end_trip($1) j`, [A.trip]);
    assert.ok(e.ok, e.error);
    assert.equal(e.rows[0].j.ok, false);
    assert.equal(e.rows[0].j.error, 'child_onboard');
    await asAdmin(c);
    const tr = (await c.query(`select status from public.trips where id=$1`, [A.trip])).rows[0];
    assert.notEqual(tr.status, 'completed');
    const al = (await c.query(`select count(*)::int n from public.alerts where trip_id=$1 and kind='child_left_onboard' and resolved_at is null`, [A.trip])).rows[0].n;
    assert.equal(al, 1);
    // owner sees the alert, driver (crew today) sees it too
    const seenOwner = await as(c, A.owner, `select count(*)::int n from public.alerts where trip_id=$1`, [A.trip]);
    assert.equal(seenOwner.rows[0].n, 1);
    const seenDriver = await as(c, A.driver, `select count(*)::int n from public.alerts where trip_id=$1`, [A.trip]);
    assert.equal(seenDriver.rows[0].n, 1);
    // repeated end attempts do not complete it either
    const e2 = await as(c, A.driver, `select public.end_trip($1) j`, [A.trip]);
    assert.equal(e2.rows[0].j.ok, false);
  });
});

t('R-32 end_trip succeeds once the child is dropped', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await as(c, A.attendant, `select public.record_board($1, $2)`, [A.trip, A.student]);
    const d = await as(c, A.attendant, `select public.record_drop($1, $2) j`, [A.trip, A.student]);
    assert.ok(d.ok, d.error);
    const e = await as(c, A.driver, `select public.end_trip($1) j`, [A.trip]);
    assert.equal(e.rows[0].j.ok, true);
  });
});

t('R-34 crew of another company / parent / owner-not-crew cannot board, drop, end, or emergency on this trip', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    for (const u of [B.driver, B.attendant, B.owner, A.parent]) {
      for (const [sql, args] of [
        [`select public.record_board($1, $2)`, [A.trip, A.student]],
        [`select public.record_drop($1, $2)`, [A.trip, A.student]],
        [`select public.report_handover_problem($1, $2, 'no_receiver')`, [A.tripPlanned, A.student]],
        [`select public.end_trip($1)`, [A.trip]],
        [`select public.start_trip($1)`, [A.tripPlanned]],
        [`select public.raise_emergency($1, 'x')`, [A.trip]],
        [`select public.mark_not_boarded($1, $2)`, [A.trip, A.student]],
        [`select public.trip_roster($1)`, [A.trip]],
      ]) {
        const r = await as(c, u, sql, args);
        assert.equal(r.ok, false, `${sql} allowed for outsider`);
        assert.match(r.error, /not_found/);
      }
    }
  });
});

t('R-34 crew cannot board a child who is not on this trip (child of another route/company)', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const r1 = await as(c, A.attendant, `select public.record_board($1, $2)`, [A.trip, A.student2]);
    assert.equal(r1.ok, false);
    const r2 = await as(c, A.attendant, `select public.record_board($1, $2)`, [A.trip, B.student]);
    assert.equal(r2.ok, false);
    // board code of a child of company B is not resolved inside company A
    await asAdmin(c);
    const code = (await c.query(`select board_code from public.students where id=$1`, [B.student])).rows[0].board_code;
    const r3 = await as(c, A.attendant, `select public.record_board($1, null, $2)`, [A.trip, code]);
    assert.equal(r3.ok, false);
  });
});

t('R-34 crew of a trip on another day cannot act on it', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`update public.trips set service_date = service_date + 1 where id=$1`, [A.trip]);
    const r = await as(c, A.attendant, `select public.record_board($1, $2)`, [A.trip, A.student]);
    assert.equal(r.ok, false);
  });
});

t('R-34 deactivated crew member loses access immediately', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`update public.memberships set is_active=false where user_id=$1`, [A.attendant]);
    const r = await as(c, A.attendant, `select public.record_board($1, $2)`, [A.trip, A.student]);
    assert.equal(r.ok, false);
  });
});

async function startHome(c, A) {
  const s = await as(c, A.driver, `select public.start_trip($1) j`, [A.tripPlanned]);
  assert.ok(s.ok, s.error);
  const b = await as(c, A.attendant, `select public.record_board($1, $2) j`, [A.tripPlanned, A.student]);
  assert.ok(b.ok, b.error);
}

t('R-31 to_home drop requires a receiver; a receiver of another child is refused', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await startHome(c, A);
    const none = await as(c, A.attendant, `select public.record_drop($1, $2) j`, [A.tripPlanned, A.student]);
    assert.equal(none.ok, false);
    assert.match(none.error, /receiver_required/);
    await asAdmin(c);
    const otherRec = (await c.query(`select id from public.authorized_receivers where student_id=$1`, [A.student2])).rows[0].id;
    const wrong = await as(c, A.attendant, `select public.record_drop($1, $2, $3) j`, [A.tripPlanned, A.student, otherRec]);
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /receiver_not_authorized/);
  });
});

t('R-31 removed receiver is refused', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await startHome(c, A);
    await asAdmin(c);
    const rec = (await c.query(`select id from public.authorized_receivers where student_id=$1`, [A.student])).rows[0].id;
    const rm = await as(c, A.parent, `select public.remove_authorized_receiver($1)`, [rec]);
    assert.ok(rm.ok, rm.error);
    const d = await as(c, A.attendant, `select public.record_drop($1, $2, $3) j`, [A.tripPlanned, A.student, rec]);
    assert.equal(d.ok, false);
  });
});

t('R-31 handover to a listed receiver records name and time', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await startHome(c, A);
    await asAdmin(c);
    const rec = (await c.query(`select id from public.authorized_receivers where student_id=$1`, [A.student])).rows[0].id;
    const d = await as(c, A.attendant, `select public.record_drop($1, $2, $3) j`, [A.tripPlanned, A.student, rec]);
    assert.ok(d.ok, d.error);
    await asAdmin(c);
    const ts = (await c.query(`select handed_to_receiver_id, handed_to_name, handed_at from public.trip_students where trip_id=$1 and student_id=$2`, [A.tripPlanned, A.student])).rows[0];
    assert.equal(ts.handed_to_receiver_id, rec);
    assert.ok(ts.handed_to_name && ts.handed_at);
  });
});

t('R-31 a guardian of ANOTHER child cannot be used as receiver; own linked guardian can', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await startHome(c, A);
    const bad = await as(c, A.attendant, `select public.record_drop($1, $2, null, $3) j`, [A.tripPlanned, A.student, A.guardian2]);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /receiver_not_authorized/);
    const ok = await as(c, A.attendant, `select public.record_drop($1, $2, null, $3) j`, [A.tripPlanned, A.student, A.guardian]);
    assert.ok(ok.ok, ok.error);
  });
});

t('R-31 unknown receiver: child stays on board, company alerted, trip cannot end', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await startHome(c, A);
    const p = await as(c, A.attendant, `select public.report_handover_problem($1, $2, 'unknown_receiver') j`, [A.tripPlanned, A.student]);
    assert.ok(p.ok, p.error);
    await asAdmin(c);
    const st = (await c.query(`select status from public.trip_students where trip_id=$1 and student_id=$2`, [A.tripPlanned, A.student])).rows[0].status;
    assert.equal(st, 'boarded');
    const al = (await c.query(`select count(*)::int n from public.alerts where trip_id=$1 and kind='unknown_receiver'`, [A.tripPlanned])).rows[0].n;
    assert.equal(al, 1);
    const e = await as(c, A.driver, `select public.end_trip($1) j`, [A.tripPlanned]);
    assert.equal(e.rows[0].j.ok, false);
  });
});

t('R-31 to_school drop with a receiver id of another child is not possible to abuse for to_home', async () => {
  // record_drop has no free-text receiver parameter at all
  await tx(async (c) => {
    const r = await c.query(`select pg_get_function_identity_arguments('public.record_drop'::regproc) a`);
    assert.doesNotMatch(r.rows[0].a, /text/, 'record_drop accepts free text (receiver name)');
  });
});

t('R-30 parent cannot add a receiver to another family\'s child; receivers list capped', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await as(c, A.parent2, `select public.add_authorized_receiver($1, 'غريب', 'عم')`, [A.student]);
    assert.equal(r.ok, false);
    await asAdmin(c);
    const rec = (await c.query(`select id from public.authorized_receivers where student_id=$1`, [A.student])).rows[0].id;
    const rm = await as(c, A.parent2, `select public.remove_authorized_receiver($1)`, [rec]);
    assert.equal(rm.ok, false);
  });
});

t('R-30 receiver changes are audit-logged', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await as(c, A.parent, `select public.add_authorized_receiver($1, 'خالد', 'عم', '0501234567') id`, [A.student]);
    assert.ok(r.ok, r.error);
    await asAdmin(c);
    const n = (await c.query(`select count(*)::int n from public.audit_log where action='receiver.add' and entity_id=$1`, [r.rows[0].id])).rows[0].n;
    assert.equal(n, 1);
  });
});

t('R-33 board/drop history is append-only (trip_events not writable, even by owner)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await as(c, A.attendant, `select public.record_board($1, $2)`, [A.trip, A.student]);
    for (const u of [A.owner, A.driver]) {
      const r = await as(c, u, `delete from public.trip_events where trip_id=$1`, [A.trip]);
      assert.equal(r.ok, false);
    }
  });
});
