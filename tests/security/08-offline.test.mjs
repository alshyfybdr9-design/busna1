// R-80..R-85: offline sync is idempotent, re-validated per event, and cannot act on another trip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tx, actAs, asAdmin, attempt, dbReachable, uuid } from './helpers.mjs';
import { twoCompanies } from './fixtures.mjs';

const up = await dbReachable();
const t = (name, fn) => test(name, { skip: !up && 'database busna_schools not reachable' }, fn);

async function sync(c, uid, events) {
  await asAdmin(c);
  await actAs(c, uid);
  return attempt(c, `select public.sync_trip_events($1::jsonb) j`, [JSON.stringify(events)]);
}
const ev = (trip, kind, payload = {}, extra = {}) => ({ client_event_id: uuid(), trip_id: trip, kind, payload, client_ts: new Date().toISOString(), ...extra });

t('R-80 replaying the same event is idempotent (one trip_event, duplicate flag)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const e = ev(A.trip, 'board', { student_id: A.student });
    const r1 = await sync(c, A.attendant, [e]);
    assert.ok(r1.ok, r1.error);
    assert.equal(r1.rows[0].j[0].ok, true);
    const r2 = await sync(c, A.attendant, [e, e]);
    assert.ok(r2.rows[0].j.every((x) => x.duplicate === true));
    await asAdmin(c);
    const n = (await c.query(`select count(*)::int n from public.trip_events where client_event_id=$1`, [e.client_event_id])).rows[0].n;
    assert.equal(n, 1);
    const notif = (await c.query(`select count(*)::int n from public.notifications where trip_id=$1 and kind='boarded'`, [A.trip])).rows[0].n;
    assert.equal(notif, 1, 'duplicate parent notifications');
  });
});

t('R-80 a replayed client_event_id cannot be re-used for another trip or kind', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const e = ev(A.trip, 'board', { student_id: A.student });
    await sync(c, A.attendant, [e]);
    const r = await sync(c, A.attendant, [{ ...e, kind: 'drop' }]);
    assert.equal(r.rows[0].j[0].ok, false);
  });
});

t('R-81 events for a trip of another company are rejected and leave no trace', async () => {
  await tx(async (c) => {
    const { A, B } = await twoCompanies(c);
    const events = [
      ev(B.trip, 'board', { student_id: B.student }),
      ev(B.trip, 'end'),
      ev(B.trip, 'emergency', { note: 'x' }),
      { ...ev(B.trip, 'position', { lat: 24.1, lng: 46.1 }) },
    ];
    const r = await sync(c, A.driver, events);
    assert.ok(r.ok, r.error);
    assert.ok(r.rows[0].j.every((x) => x.ok === false), JSON.stringify(r.rows[0].j));
    await asAdmin(c);
    assert.equal((await c.query(`select count(*)::int n from public.trip_events where trip_id=$1`, [B.trip])).rows[0].n, 0);
    assert.equal((await c.query(`select count(*)::int n from public.alerts where trip_id=$1`, [B.trip])).rows[0].n, 0);
    const pos = (await c.query(`select lat from public.bus_positions where trip_id=$1`, [B.trip])).rows[0].lat;
    assert.notEqual(pos, 24.1);
  });
});

t('R-81 events for a child not on this trip are rejected (same company)', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await sync(c, A.attendant, [ev(A.trip, 'board', { student_id: A.student2 })]);
    assert.equal(r.rows[0].j[0].ok, false);
  });
});

t('R-82 future and too-old client timestamps are rejected', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const fut = ev(A.trip, 'board', { student_id: A.student }, { client_ts: new Date(Date.now() + 3600e3).toISOString() });
    const old = ev(A.trip, 'board', { student_id: A.student }, { client_ts: new Date(Date.now() - 48 * 3600e3).toISOString() });
    const r = await sync(c, A.attendant, [fut, old]);
    assert.deepEqual(r.rows[0].j.map((x) => x.error), ['invalid_time', 'invalid_time']);
  });
});

t('R-82 board timestamp before the trip started (minus 10 min) is rejected', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await c.query(`update public.trips set started_at = now() - interval '5 minutes' where id=$1`, [A.trip]);
    const e = ev(A.trip, 'board', { student_id: A.student }, { client_ts: new Date(Date.now() - 60 * 60e3).toISOString() });
    const r = await sync(c, A.attendant, [e]);
    assert.equal(r.rows[0].j[0].error, 'invalid_time');
  });
});

t('R-83 a late "drop" after the trip is completed is rejected', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    await c.query(`update public.trip_students set status='boarded', boarded_at=now() where trip_id=$1`, [A.trip]);
    await c.query(`update public.trips set status='completed', ended_at=now() where id=$1`, [A.trip]);
    const r = await sync(c, A.attendant, [ev(A.trip, 'drop', { student_id: A.student })]);
    assert.equal(r.rows[0].j[0].ok, false);
  });
});

t('R-83 offline "end" with a child on board is refused exactly like online', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await sync(c, A.driver, [ev(A.trip, 'board', { student_id: A.student }), ev(A.trip, 'end')]);
    assert.equal(r.rows[0].j[1].ok, false);
    assert.equal(r.rows[0].j[1].error, 'child_onboard');
    await asAdmin(c);
    assert.notEqual((await c.query(`select status from public.trips where id=$1`, [A.trip])).rows[0].status, 'completed');
  });
});

t('R-84 batch size limit', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const many = Array.from({ length: 201 }, () => ev(A.trip, 'emergency'));
    const r = await sync(c, A.driver, many);
    assert.equal(r.ok, false);
    assert.match(r.error, /batch_too_large/);
  });
});

t('R-81 malformed events do not abort the batch or leak internals', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await sync(c, A.attendant, [
      { client_event_id: 'not-a-uuid', trip_id: A.trip, kind: 'board', payload: { student_id: A.student } },
      { client_event_id: uuid(), trip_id: 'x', kind: 'board' },
      { client_event_id: uuid(), trip_id: A.trip, kind: 'drop_table' },
      ev(A.trip, 'board', { student_id: A.student }),
    ]);
    assert.ok(r.ok, r.error);
    const out = r.rows[0].j;
    assert.equal(out[3].ok, true);
    for (const x of out.slice(0, 3)) {
      assert.equal(x.ok, false);
      assert.ok(/^[a-z_]+$/.test(x.error), `raw error text leaked: ${x.error}`);
    }
  });
});

t('parent cannot use sync to act on the trip of their own child', async () => {
  await tx(async (c) => {
    const { A } = await twoCompanies(c);
    const r = await sync(c, A.parent, [ev(A.trip, 'board', { student_id: A.student }), ev(A.trip, 'emergency')]);
    assert.ok(r.rows[0].j.every((x) => x.ok === false));
  });
});
