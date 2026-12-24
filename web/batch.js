// Merge rigid meshes into as few draw calls as possible without changing a pixel.
//
// Meshes that share a material become one geometry. Untextured lit materials that
// differ only in colour, roughness or metalness also share one "paint" material:
// each vertex carries an index into a small per-material palette, so a merged
// geometry can be reused by aircraft in any livery.
//
// Mark anything that moves `userData.dynamic`, and static parts that are switched or
// replaced as a unit `userData.keepSeparate`.

import * as THREE from './vendor/three.module.js';

const isPaint = (m) => m.isMeshStandardMaterial && m.side === THREE.FrontSide
  && !m.map && !m.normalMap && !m.transparent && !m.polygonOffset && !m.vertexColors;
const isLamp = (m) => m.isMeshBasicMaterial && m.side === THREE.FrontSide
  && !m.map && !m.transparent && !m.vertexColors && m.visible;

function kindOf(material, batch) {
  if (batch.separate.has(material)) return 'own';
  if (isPaint(material)) return 'paint';
  if (isLamp(material)) return 'lamp';
  return 'own';
}

/** What one merge produced: placeholders to swap for real materials, and the palette. */
export function createBatch({ separate = [] } = {}) {
  return {
    separate: new Set(separate), // materials recoloured on their own at runtime
    palette: [],
    paint: new THREE.MeshStandardMaterial(),
    lamp: new THREE.MeshBasicMaterial({ vertexColors: true }),
  };
}

/** Lit material that looks up colour, roughness and metalness per vertex in `palette`. */
export function paintMaterial(palette) {
  const material = new THREE.MeshStandardMaterial();
  const colors = palette.map((m) => m.color.clone());
  const finishes = palette.map((m) => new THREE.Vector2(m.roughness, m.metalness));
  const size = Math.max(1, palette.length);
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uPaint = { value: colors };
    shader.uniforms.uFinish = { value: finishes };
    shader.vertexShader = `attribute float finish;
uniform vec3 uPaint[${size}];
uniform vec2 uFinish[${size}];
varying vec3 vPaint;
varying vec2 vFinish;
${shader.vertexShader}`.replace('#include <begin_vertex>', `#include <begin_vertex>
  vPaint = uPaint[int(finish + 0.5)];
  vFinish = uFinish[int(finish + 0.5)];`);
    shader.fragmentShader = `varying vec3 vPaint;
varying vec2 vFinish;
${shader.fragmentShader}`
      .replace('#include <color_fragment>', '#include <color_fragment>\n  diffuseColor.rgb *= vPaint;')
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = vFinish.x;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = vFinish.y;');
  };
  material.customProgramCacheKey = () => `skywatch-paint-${size}`;
  return material;
}

/** Meshes below `node` that move rigidly with it, with their matrix relative to it. */
function collect(node, matrix, found, { detach, crossDynamic }) {
  for (const child of [...node.children]) {
    if ((child.userData.dynamic || child.userData.keepSeparate) && !crossDynamic) continue;
    child.updateMatrix();
    const local = new THREE.Matrix4().multiplyMatrices(matrix, child.matrix);
    collect(child, local, found, { detach, crossDynamic });
    const mergeable = child.isMesh && !child.isInstancedMesh && !Array.isArray(child.material);
    if (mergeable) found.push({ mesh: child, matrix: local });
    if (detach && child.children.length === 0 && (mergeable || child.type === 'Group')) node.remove(child);
  }
  return found;
}

function mergeGeometries(items, batch) {
  const kind = items[0].kind;
  const material = batch[kind] ?? items[0].mesh.material; // shared for paint and lamps
  const position = [], normal = [], uv = [], finish = [], color = [], index = [];
  const v = new THREE.Vector3();
  const normalMatrix = new THREE.Matrix3();
  for (const { mesh, matrix } of items) {
    let geo = mesh.geometry;
    if (kind === 'paint' && mesh.material.flatShading) { // bake the facets
      geo = geo.index ? geo.toNonIndexed() : geo.clone();
      geo.computeVertexNormals();
    }
    const { position: p, normal: n, uv: t } = geo.attributes;
    const base = position.length / 3;
    normalMatrix.getNormalMatrix(matrix);
    let slot = -1;
    if (kind === 'paint') {
      slot = batch.palette.indexOf(mesh.material);
      if (slot < 0) slot = batch.palette.push(mesh.material) - 1;
    }
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(matrix);
      position.push(v.x, v.y, v.z);
      v.fromBufferAttribute(n, i).applyMatrix3(normalMatrix).normalize();
      normal.push(v.x, v.y, v.z);
      if (kind === 'paint') finish.push(slot);
      else if (kind === 'lamp') color.push(...mesh.material.color.toArray());
      else if (t) uv.push(t.getX(i), t.getY(i));
      else uv.push(0, 0);
    }
    const count = geo.index ? geo.index.count : p.count;
    const at = (i) => base + (geo.index ? geo.index.getX(i) : i);
    const mirrored = matrix.determinant() < 0;
    for (let i = 0; i < count; i += 3) {
      if (mirrored) index.push(at(i), at(i + 2), at(i + 1));
      else index.push(at(i), at(i + 1), at(i + 2));
    }
  }
  const merged = new THREE.BufferGeometry();
  const set = (name, data, size) => data.length
    && merged.setAttribute(name, new THREE.Float32BufferAttribute(data, size));
  set('position', position, 3);
  set('normal', normal, 3);
  set('uv', uv, 2);
  set('finish', finish, 1);
  set('color', color, 3);
  merged.setIndex(index);
  const mesh = new THREE.Mesh(merged, material);
  mesh.name = items.find((i) => i.mesh.name)?.mesh.name ?? '';
  const first = items[0].mesh;
  mesh.castShadow = first.castShadow;
  mesh.receiveShadow = first.receiveShadow;
  mesh.renderOrder = first.renderOrder;
  return mesh;
}

/**
 * Merge everything that moves rigidly with `node`. By default the merged meshes
 * replace the originals; with `copy` the originals stay, dynamic parts are baked in
 * at their current pose, and the merged meshes are only returned.
 */
export function mergeRigid(node, batch, { copy = false } = {}) {
  const found = collect(node, new THREE.Matrix4(), [], { detach: !copy, crossDynamic: copy });
  const buckets = new Map();
  for (const item of found) {
    const { material: m, castShadow, receiveShadow, renderOrder } = item.mesh;
    item.kind = kindOf(m, batch);
    const key = [item.kind === 'own' ? m.uuid : item.kind, castShadow, receiveShadow, renderOrder].join();
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  const merged = [...buckets.values()].map((items) => mergeGeometries(items, batch));
  if (!copy && merged.length) node.add(...merged);
  return merged;
}

/** Merge one never-changing scene (an airport island) in place. */
export function batchStatic(root, separate) {
  const batch = createBatch({ separate });
  const meshes = mergeRigid(root, batch);
  if (!batch.palette.length) return;
  const paint = paintMaterial(batch.palette);
  for (const mesh of meshes) if (mesh.material === batch.paint) mesh.material = paint;
}
