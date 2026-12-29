// R-20..R-25, T2: live location only for the guardian of a child on that trip, only while running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function track(c, uid, student) {
  await asAdmin(c);
  await actAs(c, uid);
  return attempt(c, `select public.track_child($1) j`, [student]);
}

t('guardian tracks own child while the trip is running: latest point only, no trail', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await track(c, A.parent, A.student);
    assert.ok(r.ok, r.error);
    const j = r.rows[0].j;
    assert.equal(j.active, true);
    assert.ok(j.bus && typeof j.bus.lat === 'number');
    assert.equal(JSON.stringify(j).includes('trail'), false, 'trail returned to parent');
  });
});

t('another family in the same company cannot track my child (not_found, same as unknown id)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await track(c, A.parent2, A.student);
    assert.equal(r.ok, false);
    assert.match(r.error, /not_found/);
    const r2 = await track(c, A.parent2, crypto.randomUUID());
    assert.equal(r2.error, r.error, 'unknown id and foreign id must give the same error');
  });
});

t('parent of another company cannot track', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const r = await track(c, B.parent, A.student);
    assert.equal(r.ok, false);
    assert.match(r.error, /not_found/);
  });
});

t('crew / owner calling track_child for a child they are not guardian of is refused', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    for (const u of [A.driver, B.driver, B.owner]) {
      const r = await track(c, u, A.student);
      assert.equal(r.ok, false);
    }
  });
});

t('child not on a running trip -> inactive (planned trip only)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`update public.trips set status='planned', started_at=null where id=$1`, [A.trip]);
    const r = await track(c, A.parent, A.student);
    assert.ok(r.ok, r.error);
    assert.equal(r.rows[0].j.active, false);
    assert.equal(r.rows[0].j.bus, undefined);
  });
});

t('after the trip is completed -> inactive', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`update public.trips set status='completed', ended_at=now() where id=$1`, [A.trip]);
    const r = await track(c, A.parent, A.student);
    assert.equal(r.rows[0].j.active, false);
  });
});

t('after the child is dropped -> inactive even if the trip still runs', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`update public.trip_students set status='dropped', boarded_at=now()-interval '5 min', dropped_at=now() where trip_id=$1`, [A.trip]);
    const r = await track(c, A.parent, A.student);
    assert.equal(r.rows[0].j.active, false);
  });
});

t('a trip left in_progress from yesterday is not trackable', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`update public.trips set service_date = service_date - 1 where id=$1`, [A.trip]);
    const r = await track(c, A.parent, A.student);
    assert.equal(r.rows[0].j.active, false);
  });
});

t('child marked absent / no_show on the running trip -> inactive', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`update public.trip_students set status='absent' where trip_id=$1`, [A.trip]);
    const r = await track(c, A.parent, A.student);
    assert.equal(r.rows[0].j.active, false);
  });
});

t('parents can never read bus_positions or trips directly', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await actAs(c, A.parent);
    assert.equal((await c.query(`select count(*)::int n from public.bus_positions`)).rows[0].n, 0);
    assert.equal((await c.query(`select count(*)::int n from public.trips`)).rows[0].n, 0);
  });
});

t('withdrawn guardian link stops tracking immediately', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`delete from public.student_guardians where student_id=$1`, [A.student]);
    const r = await track(c, A.parent, A.student);
    assert.equal(r.ok, false);
  });
});

t('only crew of that trip can push positions; not crew of another company, not a parent', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    for (const u of [B.driver, A.parent, A.owner]) {
      await asAdmin(c);
      await actAs(c, u);
      const r = await attempt(c, `select public.push_position($1, 24.8, 46.8)`, [A.trip]);
      assert.equal(r.ok, false, `push_position allowed for ${u}`);
    }
    await asAdmin(c);
    await actAs(c, A.driver);
    await c.query(`select set_config('busna.dummy','1',true)`);
    // ensure throttle window passed in fixture
    await asAdmin(c);
    await c.query(`update public.bus_positions set updated_at = now() - interval '1 minute', recorded_at = now() - interval '1 minute' where trip_id=$1`, [A.trip]);
    await actAs(c, A.driver);
    const ok = await attempt(c, `select public.push_position($1, 24.8, 46.8) j`, [A.trip]);
    assert.ok(ok.ok, ok.error);
    const bad = await attempt(c, `select public.push_position($1, 95, 46.8) j`, [A.trip]);
    assert.equal(bad.ok, false, 'invalid latitude accepted');
    const future = await attempt(c, `select public.push_position($1, 24.8, 46.8, null, null, null, now() + interval '1 hour') j`, [A.trip]);
    assert.equal(future.ok, false, 'future timestamp accepted');
  });
});

t('positions cannot be pushed to a completed trip', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await asAdmin(c);
    await c.query(`update public.trips set status='completed', ended_at=now() where id=$1`, [A.trip]);
    await actAs(c, A.driver);
    const r = await attempt(c, `select public.push_position($1, 24.8, 46.8)`, [A.trip]);
    assert.equal(r.ok, false);
  });
});

t('R-23 retention: purge_positions removes positions of trips ended > 24h ago and old days', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await c.query(`update public.trips set status='completed', ended_at=now()-interval '25 hours' where id=$1`, [A.trip]);
    await c.query(`select app.purge_positions()`);
    const n = (await c.query(`select count(*)::int n from public.bus_positions where trip_id=$1`, [A.trip])).rows[0].n;
    assert.equal(n, 0);
  });
});

t('R-21 location_sharing consent withdrawn -> no tracking', async () => {
  // PDPL: tracking is a purpose the guardian consented to.
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await c.query(`update public.consents set withdrawn_at = now() where student_id=$1 and purpose='location_sharing'`, [A.student]);
    const r = await track(c, A.parent, A.student);
    assert.ok(!r.ok || r.rows[0].j.active === false,
      'track_child ignores consents (location_sharing withdrawn but bus position still returned)');
  });
});
