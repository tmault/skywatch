import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../web/vendor/three.module.js';
import { syncAircraftStaticShadow } from '../web/shadow-cache.js';

const canvasStub = new Proxy(function () {}, {
  get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : canvasStub),
  apply: () => canvasStub,
  set: () => true,
});
globalThis.document = { createElement: () => ({ getContext: () => canvasStub }) };
const { addRunwayLights } = await import('../web/runway-lights.js');

function makeEntry(state = 'parked') {
  const group = new THREE.Group();
  group.position.set(10, 3.2, -20);
  group.rotation.set(0, Math.PI / 2, 0);
  // Server snapshots report nominal cruise speed even when parked at a gate.
  return { group, state, speed: 14 };
}

test('settled ground aircraft join staticShadow after pose stabilizes and leave immediately on movement', () => {
  const entry = makeEntry('parked');
  // First frame records pose without marking static yet.
  assert.equal(syncAircraftStaticShadow(entry, true), false);
  assert.equal(Boolean(entry.group.userData.staticShadow), false);

  // Second unchanged frame settles into the cached shadow map.
  assert.equal(syncAircraftStaticShadow(entry, true), true);
  assert.equal(entry.group.userData.staticShadow, true);

  // Steady subsequent frames do not trigger extra invalidations.
  assert.equal(syncAircraftStaticShadow(entry, true), false);
  assert.equal(entry.group.userData.staticShadow, true);

  // Any movement immediately opts out so the shadow never lags.
  entry.group.position.x += 0.25;
  assert.equal(syncAircraftStaticShadow(entry, true), true);
  assert.equal(entry.group.userData.staticShadow, false);

  // Unsettled gear or non-ground state never caches.
  entry.state = 'ready';
  assert.equal(syncAircraftStaticShadow(entry, false), false);
  assert.equal(entry.group.userData.staticShadow, false);
  assert.equal(syncAircraftStaticShadow(entry, true), true);
  assert.equal(entry.group.userData.staticShadow, true);

  entry.state = 'takeoff';
  assert.equal(syncAircraftStaticShadow(entry, true), true);
  assert.equal(entry.group.userData.staticShadow, false);
});

test('runway lights batch all lamp housings and strobe posts into instanced meshes with one strobe glow', () => {
  const parent = new THREE.Group();
  const lights = addRunwayLights(parent, {
    x: 56, zMin: -76, zMax: 56, halfWidth: 10.6, y: 3.2, groundY: 1.8, spacing: 8, approachLength: 24,
  });
  const instanced = [];
  const points = [];
  lights.group.traverse((o) => {
    if (o.isInstancedMesh) instanced.push(o);
    else if (o.isPoints) points.push(o);
  });
  assert.equal(instanced.length, 2, 'one InstancedMesh for posts and one for all lamp housings');
  assert.equal(points.length, 4, 'three size-grouped steady glows plus one shared strobe glow');

  const strobeGlow = points.at(-1);
  // Strobe starts dark, lights one point at a time during the sweep, and hides between sweeps.
  lights.update(0.05);
  assert.equal(strobeGlow.visible, true);
  assert.equal(strobeGlow.geometry.drawRange.count, 1);
  lights.update(1.55);
  assert.equal(strobeGlow.visible, false);
  assert.equal(strobeGlow.geometry.drawRange.count, 0);

  lights.setOnline(false);
  for (const p of points) assert.equal(p.visible, false);
  lights.setOnline(true);
  for (const p of points.slice(0, 3)) assert.equal(p.visible, true);
});
