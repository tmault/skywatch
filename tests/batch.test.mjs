import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../web/vendor/three.module.js';
import { lowestPoint } from '../web/motion.js';
import { roundedRoute, routeRibbons } from '../web/ground-route.js';

const canvasStub = new Proxy(function () {}, {
  get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : canvasStub),
  apply: () => canvasStub,
  set: () => true,
});
globalThis.document = { createElement: () => ({ getContext: () => canvasStub }) };
const aircraft = await import('../web/aircraft.js');
const { createAirframe } = await import('../web/airframe.js');
const { batchStatic } = await import('../web/batch.js');

const BUILDERS = ['makeAgentMesh', 'makeJetMesh', 'makeJumboMesh', 'makeFighterMesh', 'makeDroneMesh', 'makeTankerMesh'];
const visibleMeshes = (root) => {
  const meshes = [];
  root.updateMatrixWorld(true);
  root.traverseVisible((o) => { if (o.isMesh && o.material.visible) meshes.push(o); });
  return meshes;
};
// Every visible triangle corner, rounded and sorted, so draw order is irrelevant.
const corners = (root) => visibleMeshes(root).flatMap((m) => {
  const { index, attributes: { position } } = m.geometry;
  return Array.from({ length: index?.count ?? position.count }, (_, i) => new THREE.Vector3()
    .fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(m.matrixWorld));
}).map((v) => v.toArray());
const axisSorted = (points, axis) => Float64Array.from(points, (p) => p[axis]).sort();

for (const name of BUILDERS) {
  test(`${name}: batched airframe draws the same triangles in far fewer calls`, () => {
    const original = aircraft[name]('claude-opus-5-5');
    const batched = createAirframe(aircraft[name], 'claude-opus-5-5');
    const gear = original.group.getObjectByName('gear');
    for (const progress of gear ? [1, 0.6, 0.2, 0] : [1]) {
      gear?.userData.setProgress(progress);
      batched.gear?.userData.setProgress(progress);
      const [a, b] = [corners(original.group), corners(batched.group)];
      assert.equal(b.length, a.length, `triangles at gear ${progress}`);
      for (const axis of [0, 1, 2]) {
        const [sa, sb] = [axisSorted(a, axis), axisSorted(b, axis)];
        for (let i = 0; i < sa.length; i++) assert.ok(Math.abs(sa[i] - sb[i]) < 1e-3, `axis ${axis} at gear ${progress}`);
      }
    }
    assert.ok(visibleMeshes(batched.group).length <= 12, `${visibleMeshes(batched.group).length} draw calls`);
  });

  test(`${name}: reduced support points give the exact lowest point at any attitude`, () => {
    const built = createAirframe(aircraft[name], 'claude-opus-5-5');
    assert.ok(built.support.length * 3 < built.contactPoints.length);
    for (let pitch = -0.9; pitch <= 0.9; pitch += 0.075) {
      for (let roll = -3; roll <= 3; roll += 0.1) {
        const full = lowestPoint({ ...built, support: built.contactPoints }, pitch, roll);
        assert.equal(lowestPoint(built, pitch, roll), full);
      }
    }
  });
}

test('aircraft share geometry but never materials or gear pose', () => {
  const a = createAirframe(aircraft.makeJetMesh, 'claude-opus-5-5');
  const b = createAirframe(aircraft.makeJetMesh, 'gpt-6.1-sol');
  const geometry = (built) => new Set(visibleMeshes(built.group).map((m) => m.geometry));
  const materials = (built) => new Set(visibleMeshes(built.group).map((m) => m.material));
  assert.deepEqual(geometry(a), geometry(b));
  for (const g of geometry(a)) assert.ok(g.userData.shared, 'shared geometry must survive one aircraft leaving');
  for (const m of materials(a)) {
    assert.ok(!materials(b).has(m));
    assert.ok(a.disposeMaterials.includes(m), 'owned material is dimmed and disposed with its aircraft');
  }
  a.gear.userData.setProgress(0);
  assert.equal(a.gear.visible, false);
  assert.equal(b.gear.visible, true);
});

test('static batching keeps dynamic, separate and swappable parts apart', () => {
  const root = new THREE.Group();
  const box = () => new THREE.BoxGeometry(1, 2, 3);
  const glass = new THREE.MeshStandardMaterial({ color: 0x7fd4f0 });
  const nested = new THREE.Group();
  nested.position.set(5, 0, 0);
  nested.scale.x = -1; // mirrored parts must keep facing outward
  nested.add(new THREE.Mesh(box(), new THREE.MeshStandardMaterial({ color: 0xff0000 })));
  const spinner = new THREE.Mesh(box(), new THREE.MeshStandardMaterial());
  spinner.userData.dynamic = true;
  const scenery = new THREE.Group();
  scenery.userData.keepSeparate = true;
  scenery.add(new THREE.Mesh(box(), new THREE.MeshStandardMaterial()));
  root.add(nested, new THREE.Mesh(box(), new THREE.MeshStandardMaterial({ color: 0x00ff00 })), new THREE.Mesh(box(), glass), spinner, scenery);
  batchStatic(root, [glass]);
  assert.equal(root.children.length, 4); // paint, glass, spinner, scenery
  assert.ok(root.children.includes(spinner) && root.children.includes(scenery));
  assert.equal(root.children.filter((c) => c.material === glass).length, 1);
  const paint = root.children.find((c) => c.geometry?.attributes.finish);
  const { position, normal } = paint.geometry.attributes;
  const [a, b, c, n] = Array.from({ length: 4 }, () => new THREE.Vector3());
  for (let i = 0; i < paint.geometry.index.count; i += 3) {
    const [x, y, z] = [0, 1, 2].map((k) => paint.geometry.index.getX(i + k));
    a.fromBufferAttribute(position, x); b.fromBufferAttribute(position, y); c.fromBufferAttribute(position, z);
    const facing = b.sub(a).cross(c.sub(a));
    assert.ok(facing.dot(n.fromBufferAttribute(normal, x)) > 0, `triangle ${i / 3} faces inward`);
  }
});

test('ribbons merge every run into one mesh and thin only straight stretches', () => {
  const route = roundedRoute([[0, 0], [0, 100], [100, 100]]);
  const mesh = routeRibbons(THREE, [route, [[200, 0], [200, 50]]], 12, 3, new THREE.MeshBasicMaterial());
  const p = mesh.geometry.attributes.position;
  const centre = Array.from({ length: p.count / 2 }, (_, i) => [
    (p.getX(i * 2) + p.getX(i * 2 + 1)) / 2, (p.getZ(i * 2) + p.getZ(i * 2 + 1)) / 2]);
  assert.ok(centre.length * 5 < route.length, `${centre.length} of ${route.length} points kept`);
  const quads = [];
  for (let i = 0; i < mesh.geometry.index.count; i += 6) {
    const k = Math.min(...[0, 1, 2, 3, 4, 5].map((j) => mesh.geometry.index.getX(i + j))) / 2;
    quads.push([centre[k], centre[k + 1]]);
  }
  assert.ok(quads.every(([a, b]) => Math.max(a[0], b[0]) <= 100.01 || Math.min(a[0], b[0]) >= 199), 'runs are not joined');
  for (const q of route) {
    const d = Math.min(...quads.map(([a, b]) => {
      const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
      const t = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dz) / (dx * dx + dz * dz || 1)));
      return Math.hypot(q[0] - a[0] - t * dx, q[1] - a[1] - t * dz);
    }));
    assert.ok(d < 0.02, `centreline moved by ${d}`);
  }
});
