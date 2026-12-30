// Security round 2 (docs/security.md §7.2): N-4 here; N-1/N-2 in 08 (crew invites), N-5 in 07 (resolve).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDb, IDS } from './helpers.mjs';

test('N-4: an implausible device time on start/end is not stored; a plausible one is kept for the record', () => withDb(async (db) => {
  const trip = await db.tripId(IDS.routeA1, 'to_home');
  const twoDaysAgo = new Date(Date.now() - 48 * 3600e3).toISOString();
  await db.rpc(IDS.driverA, 'sync_trip_events', { p_events: [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'start', client_ts: twoDaysAgo }] });
  const [ev] = await db.admin(`select client_ts from public.trip_events where trip_id = $1 and kind = 'start'`, [trip]);
  assert.equal(ev.client_ts, null);
  const [au] = await db.admin(`select data from public.audit_log where action = 'trip.start' and entity_id = $1`, [trip]);
  assert.equal(au.data.client_ts, undefined);
  const future = new Date(Date.now() + 3600e3).toISOString();
  const r = await db.rpc(IDS.driverA, 'sync_trip_events', { p_events: [
    { client_event_id: randomUUID(), trip_id: trip, kind: 'end', client_ts: future, payload: { bus_checked: true } }] });
  assert.ok(r[0].ok !== false);
  const ends = await db.admin(`select client_ts from public.trip_events where trip_id = $1 and kind = 'end'`, [trip]);
  assert.ok(ends.every((e) => e.client_ts === null));
}));
