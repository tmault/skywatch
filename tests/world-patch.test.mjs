import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorldFeed } from '../web/world-patch.js';

const snapshot = () => ({ type: 'snapshot', snapshot: {
  sim_time: 1, omitted_jobs: 0, airports: [{ id: 'home' }],
  aircraft: [
    { id: 1, state: 'landing', hold_reason: 'why', landing_pitch: 0.1 },
    { id: 2, state: 'parked', hold_reason: null },
  ],
} });

test('patches change, clear, add, remove and reorder without touching earlier snapshots', () => {
  const next = createWorldFeed();
  const first = next(snapshot());
  const second = next({ type: 'patch', sim_time: 1.05, world: { omitted_jobs: 3 },
    aircraft: [
      { id: 1, set: { state: 'landed', hold_reason: null }, unset: ['landing_pitch'] },
      { id: 3, set: { id: 3, state: 'taxi' } },
    ],
    order: [3, 1] });
  assert.deepEqual(second, { sim_time: 1.05, omitted_jobs: 3, airports: [{ id: 'home' }],
    aircraft: [{ id: 3, state: 'taxi' }, { id: 1, state: 'landed', hold_reason: null }] });
  assert.deepEqual(first, snapshot().snapshot);
});

test('an unchanged world still yields a snapshot so the feed counts as live', () => {
  const next = createWorldFeed();
  const first = next(snapshot());
  assert.deepEqual(next({ type: 'patch', sim_time: 1.05 }), { ...first, sim_time: 1.05 });
});

test('a new snapshot replaces everything, and full frames from older servers work', () => {
  const next = createWorldFeed();
  assert.equal(next({ type: 'patch', sim_time: 9 }), null, 'nothing to patch yet');
  next(snapshot());
  const later = { sim_time: 0, aircraft: [], airports: [] };
  assert.equal(next({ type: 'snapshot', snapshot: later }), later);
  assert.equal(next({ type: 'delta', snapshot: later }), later);
  assert.equal(next({ type: 'command_result' }), null);
});
