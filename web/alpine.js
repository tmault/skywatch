// Swiss alpine scenery: faceted low-poly island terrain (pebble shores,
// meadows, craggy snow-capped peaks), lake shallows, fir forests, chalets,
// boulders, waving Swiss flags, and a ring of mountains around the lake.
//
// Everything is deterministic (seeded), and vegetation per island is merged
// into a single vertex-coloured mesh so the whole archipelago costs only a
// handful of draw calls.

import * as THREE from './vendor/three.module.js';
import { makeShoreMaterial } from './lake.js';

/* ------------------------------------------------------------ palette */

export const SWISS_RED = 0xda291c;

const C = {
  pebble: new THREE.Color(0xb9b2a2),
  pebbleDark: new THREE.Color(0x8f897d),
  meadow: new THREE.Color(0x789f4e),
  meadowLush: new THREE.Color(0x3f753f),
  meadowDry: new THREE.Color(0xb6af68),
  mown: new THREE.Color(0x769754),
  forestFloor: new THREE.Color(0x3d6040),
  rock: new THREE.Color(0x9a9286),
  rockDark: new THREE.Color(0x606870),
  snow: new THREE.Color(0xf3f6f9),
  drift: new THREE.Color(0xaebfd1),
  lakebed: new THREE.Color(0x56664f),
  fir: new THREE.Color(0x2b5634),
  firDark: new THREE.Color(0x1f4329),
  leaf: new THREE.Color(0x4f8f3a),
  palmLight: new THREE.Color(0x81aa46),
  terracotta: new THREE.Color(0xad5333),
  sand: new THREE.Color(0xe7cf9e),
  sandWet: new THREE.Color(0xb1a079),
  window: new THREE.Color(0x263a40),
  trim: new THREE.Color(0xd8b786),
  trunk: new THREE.Color(0x5e432b),
  plaster: new THREE.Color(0xf1ece0),
  wood: new THREE.Color(0x8a5630),
  roof: new THREE.Color(0x4a3426),
  shutter: new THREE.Color(SWISS_RED),
};

/* ---------------------------------------------------------- noise utils */

function mulberry32(seed) {
  let a = Math.floor(seed * 1e6) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(ix, iz, seed) {
  let h = Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(Math.floor(seed * 1000), 982451653);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function valueNoise(x, z, seed) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seed);
  const b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed);
  const d = hash2(ix + 1, iz + 1, seed);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x, z, seed, octaves = 4) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise(x * freq, z * freq, seed + i * 17.3) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / norm;
}

// Ridged noise for craggy mountain crests.
function ridged(x, z, seed, octaves = 4) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(valueNoise(x * freq, z * freq, seed + i * 11.1) * 2 - 1);
    sum += n * n * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.1;
  }
  return sum / norm;
}

const smoothstep = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

const lerp = (a, b, t) => a + (b - a) * t;

// Polynomial smooth max (k = blend width).
function smax(a, b, k) {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.max(a, b) + h * h * k * 0.25;
}

// Signed distance to an axis-aligned rectangle (negative inside).
function sdRect(px, pz, r) {
  const dx = Math.abs(px - r.x) - r.hw;
  const dz = Math.abs(pz - r.z) - r.hl;
  return Math.hypot(Math.max(dx, 0), Math.max(dz, 0)) + Math.min(Math.max(dx, dz), 0);
}

/* ------------------------------------------------------- island terrain */

const SHORE_WIDTH = 7; // units from waterline to the meadow lip
const SHORE_TOP = 1.7; // meadow lip height above the lake
const PAD_Y = 2.0; // airfield ground height (deck foundations sit on this)

/**
 * Build a field for one island, in the island group's local coordinates.
 *
 * spec = {
 *   seed, center: [x, z], radius,
 *   pads:  [{ x, z, hw, hl }]            flattened airfield footprints,
 *   peaks: [{ x, z, h, r, flat, crag }]  hills / mountains (flat top radius),
 *   hilliness, snowLine,
 *   keepClear: [{ x, z, r }]             no vegetation (towers, flags),
 * }
 */
function makeField(spec) {
  const [cx, cz] = spec.center;
  const s = spec.seed;
  const hilliness = spec.hilliness ?? 4;

  // Distance inland from the coastline (negative = in the lake).
  const coastDist = (x, z) => {
    const dx = x - cx;
    const dz = z - cz;
    const a = Math.atan2(dz, dx);
    const wobble = 1
      + 0.09 * Math.sin(a * 3 + s * 1.9)
      + 0.05 * Math.sin(a * 5 + s * 3.1)
      + 0.03 * Math.sin(a * 9 + s * 0.7)
      + 0.16 * (fbm(x * 0.018, z * 0.018, s + 3) - 0.5);
    let c = spec.radius * wobble - Math.hypot(dx, dz);
    // Airfields are always surrounded by at least 16 units of dry land.
    for (const p of spec.pads) c = smax(c, 16 - sdRect(x, z, p), 14);
    return c;
  };

  const height = (x, z) => {
    const c = coastDist(x, z);
    let h;
    if (c < 0) {
      h = Math.max(-9, c * 0.45); // shelving lakebed
    } else if (c < SHORE_WIDTH) {
      const t = c / SHORE_WIDTH;
      h = SHORE_TOP * t * t * (3 - 2 * t);
    } else {
      const inland = smoothstep(SHORE_WIDTH, SHORE_WIDTH + 35, c);
      const roll = (fbm(x * 0.022, z * 0.022, s + 9) - 0.42) * hilliness * 2;
      h = SHORE_TOP + Math.max(0, roll) * inland;
    }

    // Peaks: flat-topped where a tower stands, craggy everywhere else.
    for (const p of spec.peaks) {
      const d = Math.hypot(x - p.x, z - p.z);
      if (d > p.r * 1.3) continue;
      const crag = p.crag ?? 0.35;
      const warp = 1 + (fbm(x * 0.06, z * 0.06, s + 21) - 0.5) * crag;
      const t = 1 - smoothstep(p.flat ?? 0, p.r * warp, d);
      const rough = (ridged(x * 0.05, z * 0.05, s + 33) - 0.5) * p.h * crag * 0.5;
      // Skirt starts 2.5 below the lake so peaks rise out of the water
      // cleanly instead of leaving a shallow, foamy apron.
      const ph = -2.5 + (p.h + 2.5) * t * t * (3 - 2 * t)
        + (d > (p.flat ?? 0) + 2 ? rough * t : 0);
      h = smax(h, ph, 3);
    }

    // Flatten airfield footprints (with a soft verge into the countryside).
    for (const p of spec.pads) {
      const w = 1 - smoothstep(4, 22, sdRect(x, z, p));
      if (w > 0) h = lerp(h, PAD_Y, w);
    }
    return h;
  };

  const padWeight = (x, z) => {
    let w = 0;
    for (const p of spec.pads) w = Math.max(w, 1 - smoothstep(0, 18, sdRect(x, z, p)));
    return w;
  };

  return { coastDist, height, padWeight, spec };
}

// Colour for a terrain face from its centroid height, slope and position.
function faceColor(field, x, z, h, normalY, out) {
  const { seed: s, theme, snowLine = Infinity } = field.spec;
  const n = fbm(x * 0.045, z * 0.045, s + 51);
  const fine = hash2(Math.floor(x * 0.7), Math.floor(z * 0.7), s + 7);
  const slope = 1 - normalY;
  const cliff = smoothstep(0.12, 0.48, slope);
  const stratum = 0.5 + 0.5 * Math.sin(h * 1.3 + x * 0.08 + z * 0.13 + n * 4);
  const rockShade = n * 0.62 + stratum * 0.26;
  const pad = field.padWeight(x, z);

  if (h < -0.15) {
    out.copy(C.lakebed);
  } else if (theme === 'winter') {
    out.copy(C.snow).lerp(C.drift, smoothstep(0.36, 0.65, n) * 0.34 + cliff * 0.2);
    out.lerp(C.rockDark, cliff * (0.38 + stratum * 0.2));
  } else if (theme === 'tropical') {
    const beach = (1 - smoothstep(1.0, 3.1 + n * 1.8, h)) * (1 - cliff);
    out.copy(C.leaf).lerp(C.forestFloor, smoothstep(0.38, 0.68, n) * 0.84);
    out.lerp(C.sand, Math.max(beach, pad * 0.92));
    out.lerp(C.sandWet, (1 - smoothstep(0.15, 1.2, h)) * 0.68);
    out.lerp(C.rock, cliff * 0.83).lerp(C.rockDark, cliff * rockShade * 0.52);
  } else {
    const beach = (1 - smoothstep(0.95, SHORE_TOP + n * 0.7, h)) * (1 - cliff);
    const dry = fbm(x * 0.02, z * 0.02, s + 77);
    const forest = fbm(x * 0.03, z * 0.03, s + 101);
    out.copy(C.meadow).lerp(C.meadowLush, smoothstep(0.35, 0.65, n));
    out.lerp(C.meadowDry, smoothstep(0.46, 0.76, dry) * 0.69);
    out.lerp(C.forestFloor, smoothstep(0.48, 0.73, forest) * 0.67);
    out.lerp(C.mown, pad * 0.9);
    out.lerp(C.pebble, beach * 0.93).lerp(C.pebbleDark, beach * (0.24 + fine * 0.25));
    const rock = Math.max(cliff, Number.isFinite(snowLine) ? smoothstep(snowLine - 9, snowLine + 1, h) * 0.72 : 0);
    out.lerp(C.rock, rock).lerp(C.rockDark, rock * rockShade * 0.74);
    const snowStart = snowLine + (n - 0.5) * 9 + cliff * 12;
    if (h > snowStart - 2) out.lerp(C.snow, smoothstep(snowStart - 2, snowStart + 4, h) * (1 - cliff * 0.58));
  }
  const jitter = 0.95 + fine * 0.1;
  out.r *= jitter;
  out.g *= jitter;
  out.b *= jitter;
  return out;
}

// Triangulate the field on a jittered grid; flat-shaded, vertex-coloured.
function buildTerrainMesh(field, extent, cell, lakeTime) {
  const [cx, cz] = field.spec.center;
  const seg = Math.ceil((extent * 2) / cell);
  const s = field.spec.seed;
  const vx = new Float32Array((seg + 1) * (seg + 1));
  const vz = new Float32Array((seg + 1) * (seg + 1));
  const vy = new Float32Array((seg + 1) * (seg + 1));
  for (let j = 0; j <= seg; j++) {
    for (let i = 0; i <= seg; i++) {
      const k = j * (seg + 1) + i;
      const edge = i === 0 || j === 0 || i === seg || j === seg;
      const jx = edge ? 0 : (hash2(i, j, s + 1) - 0.5) * cell * 0.55;
      const jz = edge ? 0 : (hash2(i, j, s + 2) - 0.5) * cell * 0.55;
      const x = cx - extent + i * cell + jx;
      const z = cz - extent + j * cell + jz;
      vx[k] = x;
      vz[k] = z;
      vy[k] = field.height(x, z);
    }
  }

  const pos = [];
  const col = [];
  const shallow = [];
  const color = new THREE.Color();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const nrm = new THREE.Vector3();
  const edge = new THREE.Vector3();
  const tri = (k0, k1, k2) => {
    const y0 = vy[k0];
    const y1 = vy[k1];
    const y2 = vy[k2];
    const maxY = Math.max(y0, y1, y2);
    const mx = (vx[k0] + vx[k1] + vx[k2]) / 3;
    const mz = (vz[k0] + vz[k1] + vz[k2]) / 3;
    const my = (y0 + y1 + y2) / 3;
    // Shallows ribbon: lake triangles near the shore get a turquoise wash.
    if (maxY < 0.4 && my > -7) shallow.push(k0, k1, k2);
    if (maxY < -1.2) return; // hidden under the opaque lake: skip
    a.set(vx[k0], y0, vz[k0]);
    b.set(vx[k1], y1, vz[k1]);
    c.set(vx[k2], y2, vz[k2]);
    nrm.subVectors(c, b).cross(edge.subVectors(a, b)).normalize();
    faceColor(field, mx, mz, my, Math.abs(nrm.y), color);
    for (const v of [a, b, c]) {
      pos.push(v.x, v.y, v.z);
      col.push(color.r, color.g, color.b);
    }
  };
  for (let j = 0; j < seg; j++) {
    for (let i = 0; i < seg; i++) {
      const k00 = j * (seg + 1) + i;
      const k10 = k00 + 1;
      const k01 = k00 + seg + 1;
      const k11 = k01 + 1;
      if ((i + j) % 2 === 0) {
        tri(k00, k01, k10);
        tri(k10, k01, k11);
      } else {
        tri(k00, k01, k11);
        tri(k00, k11, k10);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.computeVertexNormals();
  const terrain = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    vertexColors: true, flatShading: true, roughness: 0.95, metalness: 0,
  }));
  terrain.name = 'terrain';
  terrain.castShadow = true; // peaks shade their own meadows
  terrain.receiveShadow = true;

  // Shallows + foam: translucent overlay floating just above the lake.
  const sp = [];
  const sc = [];
  const sd = [];
  const shallowCol = new THREE.Color(field.spec.theme === 'tropical' ? 0x73dfc0 : 0x41b5b2);
  const foamCol = new THREE.Color(0xeef8f6);
  const tmp = new THREE.Color();
  for (const k of shallow) {
    const depth = vy[k];
    sp.push(vx[k], 0.12, vz[k]);
    sd.push(depth);
    const foam = smoothstep(-0.55, -0.05, depth) * (1 - smoothstep(0.2, 0.4, depth));
    tmp.copy(shallowCol).lerp(foamCol, foam * 0.85);
    const alpha = Math.max(foam * 0.8, smoothstep(-7, -0.5, depth) * 0.62);
    sc.push(tmp.r, tmp.g, tmp.b, alpha);
  }
  const sgeo = new THREE.BufferGeometry();
  sgeo.setAttribute('position', new THREE.Float32BufferAttribute(sp, 3));
  sgeo.setAttribute('color', new THREE.Float32BufferAttribute(sc, 4));
  sgeo.setAttribute('shoreDepth', new THREE.Float32BufferAttribute(sd, 1));
  const shallows = new THREE.Mesh(sgeo, makeShoreMaterial(lakeTime));
  shallows.renderOrder = 1;
  shallows.name = 'shallows';

  return { terrain, shallows };
}

/* ---------------------------------------------------------- vegetation */

// Accumulates transformed, coloured, non-indexed geometry into one mesh.
class MergeBuffer {
  constructor() {
    this.pos = [];
    this.col = [];
  }

  add(geo, matrix, color, variance = 0, rng = Math.random) {
    const p = geo.attributes.position;
    const index = geo.index?.array;
    const count = index?.length ?? p.count;
    const v = new THREE.Vector3();
    const tint = new THREE.Color();
    for (let i = 0; i < count; i++) {
      if (i % 3 === 0) {
        const f = 1 + (rng() - 0.5) * variance;
        tint.setRGB(color.r * f, color.g * f, color.b * f);
      }
      v.fromBufferAttribute(p, index ? index[i] : i).applyMatrix4(matrix);
      this.pos.push(v.x, v.y, v.z);
      this.col.push(tint.r, tint.g, tint.b);
    }
  }

  build() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.computeVertexNormals();
    return new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
      vertexColors: true, flatShading: true, roughness: 0.85, metalness: 0,
    }));
  }
}

// Shared unit primitives (cloned into the merge buffers via matrices).
const PRIM = {
  trunk: new THREE.CylinderGeometry(0.28, 0.4, 1, 5),
  cone: new THREE.ConeGeometry(1, 1, 7),
  blob: new THREE.IcosahedronGeometry(1, 0),
  rock: new THREE.DodecahedronGeometry(1, 0),
  box: new THREE.BoxGeometry(1, 1, 1),
  frond: (() => {
    // An arched spine and two folded leaf edges, tapering to a point.
    const sections = [[0, 0, 0], [1.3, 0.8, 0.43], [2.65, 0.95, 0.66], [4, 0.5, 0.42], [4.9, -0.4, 0]];
    const vertices = [];
    for (let i = 0; i < sections.length - 1; i++) {
      const [z, y, w] = sections[i];
      const [nz, ny, nw] = sections[i + 1];
      for (const side of [-1, 1]) {
        const spine = [0, y, z];
        const edge = [w * side, y - w * 0.52, z];
        const nextSpine = [0, ny, nz];
        const nextEdge = [nw * side, ny - nw * 0.52, nz];
        if (w > 0) vertices.push(...(side > 0 ? [...spine, ...nextSpine, ...edge] : [...spine, ...edge, ...nextSpine]));
        if (nw > 0) vertices.push(...(side > 0 ? [...edge, ...nextSpine, ...nextEdge] : [...edge, ...nextEdge, ...nextSpine]));
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    return g;
  })(),
  roof: (() => {
    // Triangular prism along Z: a gable roof with overhanging eaves.
    const shape = new THREE.Shape();
    shape.moveTo(-0.5, 0);
    shape.lineTo(0.5, 0);
    shape.lineTo(0, 0.5);
    shape.closePath();
    const g = new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false });
    g.translate(0, 0, -0.5);
    return g;
  })(),
};

const M = new THREE.Matrix4();
const Q = new THREE.Quaternion();
const E = new THREE.Euler();
const P = new THREE.Vector3();
const S = new THREE.Vector3();

function place(x, y, z, sx, sy, sz, rx = 0, ry = 0, rz = 0) {
  E.set(rx, ry, rz);
  Q.setFromEuler(E);
  P.set(x, y, z);
  S.set(sx, sy, sz);
  return M.compose(P, Q, S);
}

function addFir(buf, x, y, z, size, rng, snowy) {
  const trunkH = 1.6 * size;
  buf.add(PRIM.trunk, place(x, y + trunkH / 2 - 0.3, z, size, trunkH, size), C.trunk, 0.1, rng);
  const tiers = 3;
  const green = rng() < 0.5 ? C.fir : C.firDark;
  for (let t = 0; t < tiers; t++) {
    const r = (2.3 - t * 0.55) * size;
    const h = (3.4 - t * 0.5) * size;
    const ty = y + trunkH + t * 1.9 * size + h / 2 - 0.4 * size;
    const spin = rng() * Math.PI * 2;
    // Keep the underside of each tier dark, even under snow.
    buf.add(PRIM.cone, place(x, ty, z, r, h, r, 0, spin), green, 0.18, rng);
    if (snowy && t > 0) {
      const cover = t === tiers - 1 ? 0.84 : 0.69;
      const capRadius = r * cover * 1.08;
      buf.add(PRIM.cone, place(x, ty + h * (1 - cover) / 2 + 0.07, z,
        capRadius, h * cover, capRadius, 0, spin), C.snow, 0.07, rng);
    }
  }
}

function addPalm(buf, x, y, z, size, rng) {
  const h = 8.6 * size;
  const lean = (rng() - 0.5) * 0.34;
  const topX = x - Math.sin(lean) * h;
  const topY = y + Math.cos(lean) * h;
  const phase = rng() * Math.PI * 2;
  buf.add(PRIM.trunk, place((x + topX) / 2, (y + topY) / 2 - 0.3, z,
    size * 1.48, h + 0.6, size * 1.48, 0, 0, lean), C.trunk, 0.18, rng);
  for (let i = 0; i < 9; i++) {
    const a = phase + i * Math.PI * 2 / 9;
    const length = size * (0.8 + rng() * 0.32);
    buf.add(PRIM.frond, place(topX, topY, z, size, size, length, i % 2 ? -0.18 : 0.07, a),
      i % 2 ? C.palmLight : C.leaf, 0.2, rng);
  }
}

function addLeafTree(buf, x, y, z, size, rng) {
  const trunkH = 2.2 * size;
  buf.add(PRIM.trunk, place(x, y + trunkH / 2 - 0.3, z, size * 1.1, trunkH, size * 1.1), C.trunk, 0.1, rng);
  buf.add(PRIM.blob, place(x, y + trunkH + 1.6 * size, z, 2.2 * size, 2.0 * size, 2.2 * size, rng(), rng(), rng()), C.leaf, 0.18, rng);
  buf.add(PRIM.blob, place(x + 0.9 * size, y + trunkH + 1.0 * size, z + 0.5 * size, 1.4 * size, 1.3 * size, 1.4 * size, rng(), rng(), 0), C.leaf, 0.18, rng);
}

function addRock(buf, x, y, z, size, rng) {
  buf.add(PRIM.rock, place(x, y + size * 0.15, z, size * (0.8 + rng() * 0.5), size * (0.5 + rng() * 0.4), size * (0.8 + rng() * 0.5), rng() * 3, rng() * 3, rng() * 3), rng() < 0.5 ? C.rock : C.pebbleDark, 0.15, rng);
}

// A small Swiss chalet: stone/plaster ground floor, timber upper storey,
// deep overhanging gable roof and red shutters.
function addChalet(buf, x, y, z, size, rot, rng, theme = 'alpine') {
  const w = 5.5 * size;
  const l = 7 * size;
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const at = (lx, lz) => [x + lx * cos + lz * sin, z - lx * sin + lz * cos];
  const tropical = theme === 'tropical';
  buf.add(PRIM.box, place(x, y + 1.0 * size - 0.6, z, w, 2.0 * size + 1.2, l, 0, rot), C.plaster, 0.04, rng);
  buf.add(PRIM.box, place(x, y + 3.1 * size, z, w * 0.98, 2.2 * size, l * 0.98, 0, rot), tropical ? C.plaster : C.wood, 0.08, rng);
  buf.add(PRIM.box, place(x, y + 4.16 * size, z, w * 1.44, 0.18 * size, l * 1.24, 0, rot), C.roof, 0.06, rng);
  buf.add(PRIM.roof, place(x, y + 4.2 * size, z, w * 1.45, 3.0 * size, l * 1.25, 0, rot),
    theme === 'winter' ? C.snow : tropical ? C.terracotta : C.roof, 0.06, rng);
  const [chimneyX, chimneyZ] = at(w * 0.19, l * 0.26);
  buf.add(PRIM.box, place(chimneyX, y + 5.56 * size, chimneyZ, size * 0.75, size * 1.65, size * 0.74, 0, rot), C.rock, 0.09, rng);
  buf.add(PRIM.box, place(chimneyX, y + 6.4 * size, chimneyZ, size, size * 0.22, size * 0.96, 0, rot), C.roof, 0.06, rng);
  const [doorX, doorZ] = at(0, l * 0.503);
  buf.add(PRIM.box, place(doorX, y + size * 0.96, doorZ, size * 1.05, size * 1.92, size * 0.12, 0, rot), C.wood, 0.04, rng);
  for (const side of [-1, 1]) {
    for (const lz of [-l * 0.22, l * 0.22]) {
      const [sx, sz] = at(side * (w / 2 + 0.06), lz);
      buf.add(PRIM.box, place(sx, y + 3.2 * size, sz, 0.15, 1.16 * size, 1.8 * size, 0, rot), tropical ? C.trim : C.shutter, 0.05, rng);
      const [wx, wz] = at(side * (w / 2 + 0.16), lz);
      buf.add(PRIM.box, place(wx, y + 3.22 * size, wz, 0.12, 0.84 * size, 0.84 * size, 0, rot), C.window, 0.06, rng);
    }
  }
}

/* --------------------------------------------------------- Swiss flags */

let flagTexture = null;
function swissFlagTexture() {
  if (flagTexture) return flagTexture;
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#da291c';
  ctx.fillRect(0, 0, 128, 128);
  // Official proportions on a 32-unit square: arms 6 wide, 20 tip to tip.
  ctx.fillStyle = '#ffffff';
  const t = 128 * (6 / 32);
  const len = 128 * (20 / 32);
  ctx.fillRect(64 - t / 2, 64 - len / 2, t, len);
  ctx.fillRect(64 - len / 2, 64 - t / 2, len, t);
  flagTexture = new THREE.CanvasTexture(c);
  flagTexture.colorSpace = THREE.SRGBColorSpace;
  flagTexture.anisotropy = 4;
  return flagTexture;
}

const flags = [];

export function makeSwissFlag(size = 6, poleHeight = 14) {
  const group = new THREE.Group();
  const pole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.24, poleHeight, 6),
    new THREE.MeshStandardMaterial({ color: 0xf2f2f2, roughness: 0.4, metalness: 0.4 }),
  );
  pole.position.y = poleHeight / 2;
  pole.castShadow = true;
  group.add(pole);
  const knob = new THREE.Mesh(
    new THREE.SphereGeometry(0.35, 8, 6),
    new THREE.MeshStandardMaterial({ color: 0xd9b45a, roughness: 0.3, metalness: 0.8 }),
  );
  knob.position.y = poleHeight + 0.2;
  group.add(knob);

  const geo = new THREE.PlaneGeometry(size, size, 10, 4);
  geo.translate(size / 2, 0, 0);
  const cloth = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    map: swissFlagTexture(), side: THREE.DoubleSide, roughness: 0.8,
  }));
  cloth.position.set(0.2, poleHeight - size / 2 - 0.2, 0);
  cloth.castShadow = true;
  cloth.userData.dynamic = true; // waves every frame
  group.add(cloth);
  flags.push({ cloth, base: Float32Array.from(geo.attributes.position.array), size, phase: flags.length * 1.7 });
  return group;
}

/** Wave every Swiss flag; call once per frame. */
export function updateAlpine(now) {
  for (const f of flags) {
    const pos = f.cloth.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const bx = f.base[i * 3];
      const by = f.base[i * 3 + 1];
      const along = bx / f.size;
      const wave = Math.sin(now * 5 + f.phase - bx * 0.9) * along * 0.55
        + Math.sin(now * 3.1 + f.phase + by * 0.6) * along * 0.2;
      pos.setZ(i, wave);
      pos.setY(i, by - along * along * 0.25);
    }
    pos.needsUpdate = true;
    f.cloth.geometry.computeVertexNormals();
  }
}

/* ----------------------------------------------------------- the island */

/**
 * Build an alpine island in local coordinates and add it to `group`.
 * Returns { heightAt(x, z) } so callers can seat buildings on the terrain.
 */
export function buildAlpineIsland(group, spec, lakeTime = { value: 0 }) {
  const field = makeField(spec);
  const extent = spec.radius * 1.32 + 24;
  const cell = spec.cell ?? (spec.radius > 100 ? 3.2 : 2.6);
  const { terrain, shallows } = buildTerrainMesh(field, extent, cell, lakeTime);
  group.add(terrain, shallows);
  shallows.visible = spec.theme !== 'winter';

  // ---- vegetation, rocks and chalets (one merged mesh) ----
  const rng = mulberry32(spec.seed * 0.137 + 0.5);
  const buf = new MergeBuffer();
  const [cx, cz] = spec.center;
  const clear = spec.keepClear ?? [];
  const clearRects = [...spec.pads, ...(spec.sceneryClear ?? [])];
  const occupied = [];
  const free = (x, z, r) => {
    for (const k of clear) if (Math.hypot(x - k.x, z - k.z) < k.r + r) return false;
    for (const p of clearRects) if (sdRect(x, z, p) < 9 + r) return false;
    for (const o of occupied) if (Math.hypot(x - o[0], z - o[1]) < o[2] + r) return false;
    return true;
  };
  const slopeAt = (x, z) => {
    const hx = field.height(x + 1.5, z) - field.height(x - 1.5, z);
    const hz = field.height(x, z + 1.5) - field.height(x, z - 1.5);
    return Math.hypot(hx, hz) / 3;
  };
  const sample = () => {
    const a = rng() * Math.PI * 2;
    const r = Math.sqrt(rng()) * spec.radius * 1.2;
    return [cx + Math.cos(a) * r, cz + Math.sin(a) * r];
  };
  const snowLine = spec.snowLine ?? Infinity;

  // Chalets first, on gentle meadow ground.
  let chalets = 0;
  for (let tries = 0; tries < 600 && chalets < (spec.chalets ?? 2); tries++) {
    const [x, z] = sample();
    const h = field.height(x, z);
    if (h < SHORE_TOP + 0.1 || h > snowLine - 6 || slopeAt(x, z) > 0.2) continue;
    if (!free(x, z, 8)) continue;
    const size = 0.85 + rng() * 0.3;
    const ground = Math.min(
      field.height(x - 3, z - 3), field.height(x + 3, z - 3),
      field.height(x - 3, z + 3), field.height(x + 3, z + 3),
    );
    addChalet(buf, x, ground, z, size, rng() * Math.PI, rng, spec.theme);
    occupied.push([x, z, 7]);
    chalets++;
  }

  // Fir forests cluster where a low-frequency forest mask is high.
  const treeTarget = spec.trees ?? 120;
  let trees = 0;
  for (let tries = 0; tries < treeTarget * 14 && trees < treeTarget; tries++) {
    const [x, z] = sample();
    const h = field.height(x, z);
    if (h < SHORE_TOP + 0.05 || h > snowLine - 1 || slopeAt(x, z) > 0.75) continue;
    const mask = fbm(x * 0.03, z * 0.03, spec.seed + 101);
    if (rng() > smoothstep(0.38, 0.62, mask) + 0.06) continue;
    if (!free(x, z, 1.6)) continue;
    const treeline = Number.isFinite(snowLine) ? smoothstep(snowLine - 14, snowLine, h) : 0;
    const size = 0.68 + rng() ** 1.25 * 0.82 - treeline * 0.23;
    if (spec.theme === 'tropical') addPalm(buf, x, h, z, size, rng);
    else if (spec.theme === 'winter' || rng() < 0.82) addFir(buf, x, h, z, size, rng, spec.theme === 'winter' || h > snowLine - 7);
    else addLeafTree(buf, x, h, z, size * 0.9, rng);
    occupied.push([x, z, 1.4 * size]);
    trees++;
  }

  // Boulders: along the pebble shore and scattered on steep ground.
  for (let i = 0, placed = 0; i < 900 && placed < (spec.rocks ?? 40); i++) {
    const [x, z] = sample();
    const h = field.height(x, z);
    const onShore = h > -0.4 && h < SHORE_TOP;
    const onCrag = slopeAt(x, z) > 0.5 && h < snowLine;
    if (!onShore && !onCrag) continue;
    if (!free(x, z, 1)) continue;
    addRock(buf, x, h, z, 0.8 + rng() * (onShore ? 1.6 : 2.4), rng);
    placed++;
  }

  const scenery = buf.build();
  scenery.name = 'scenery';
  scenery.castShadow = true;
  scenery.receiveShadow = true;
  group.add(scenery);

  return { heightAt: field.height };
}

/* -------------------------------------------------- mountain backdrop */

/**
 * Build one continuous height field with lakeside foothills in front of a
 * serrated range. Shared vertices keep large slopes smooth while finer
 * erosion and snow channels give the rock faces definition.
 */
export function buildAlpineBackdrop(scene, inner = 600, outer = 1500, theme = 'alpine') {
  const seed = 4.2;
  const random = mulberry32(seed);
  const tropical = theme === 'tropical';
  const winter = theme === 'winter';
  const radial = 62;
  const around = 400;
  const span = outer - inner;
  const peaks = Array.from({ length: 17 }, (_, i) => {
    const angle = i / 17 * Math.PI * 2 + (random() - 0.5) * 0.21;
    return {
      angle,
      radius: inner + span * (0.46 + random() * 0.30),
      height: 235 + random() ** 1.45 * 275,
      width: 135 + random() * 95,
      length: 190 + random() * 175,
      lean: (random() - 0.5) * 1.3,
    };
  });
  // Two high summits frame the usual view north from the airport.
  peaks.push(
    { angle: -1.72, radius: inner + span * 0.50, height: 549, width: 218, length: 265, lean: -0.33 },
    { angle: -1.29, radius: inner + span * 0.56, height: 462, width: 245, length: 324, lean: 0.48 },
  );
  for (const peak of peaks) {
    peak.cos = Math.cos(peak.angle);
    peak.sin = Math.sin(peak.angle);
  }

  const positions = [];
  const indices = [];
  for (let i = 0; i <= radial; i++) {
    const t = i / radial;
    for (let j = 0; j < around; j++) {
      const angle = (j + (i % 2) * 0.5) / around * Math.PI * 2;
      const shore = inner + 48 * Math.sin(5 * angle + 1) + 16 * Math.sin(11 * angle);
      const r = lerp(shore, outer, t);
      const x = r * Math.cos(angle);
      const z = r * Math.sin(angle);
      const foothill = fbm(x * 0.009, z * 0.009, seed + 26, 4);
      const ridges = ridged(x * 0.014, z * 0.015, seed + 7, 5);
      const warpedX = x + 48 * (fbm(x * 0.007, z * 0.007, seed + 13, 3) - 0.5);
      const warpedZ = z + 48 * (fbm(x * 0.007, z * 0.007, seed + 14, 3) - 0.5);
      let summit = 0;
      for (const peak of peaks) {
        const front = warpedX * peak.cos + warpedZ * peak.sin - peak.radius;
        const side = warpedZ * peak.cos - warpedX * peak.sin - front * peak.lean;
        const u = Math.abs(side) / peak.width;
        const v = Math.abs(front) / (front < 0 ? peak.length : peak.length * 1.26);
        const ridge = Math.max(0, 1 - (u ** 1.45 + v ** 1.45) ** (1 / 1.45));
        summit = smax(summit, peak.height * ridge ** 1.12, 16);
      }
      const inland = smoothstep(0.01, 0.24, t);
      const rolling = (22 + foothill * 84) * smoothstep(0.01, 0.22, t);
      const erosion = (ridges - 0.60) * 81 * smoothstep(35, 170, summit);
      const height = rolling + inland * (summit + erosion);
      positions.push(x, height * (tropical ? 0.34 : 1) - 5, z);
    }
  }

  for (let i = 0; i < radial; i++) {
    for (let j = 0; j < around; j++) {
      const next = (j + 1) % around;
      const innerLeft = i * around + j;
      const innerRight = i * around + next;
      const outerLeft = innerLeft + around;
      const outerRight = innerRight + around;
      if (i % 2) indices.push(innerLeft, innerRight, outerRight, innerLeft, outerRight, outerLeft);
      else indices.push(innerLeft, innerRight, outerLeft, innerRight, outerRight, outerLeft);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();

  const normals = geometry.getAttribute('normal');
  const colors = [];
  const color = new THREE.Color();
  const forest = new THREE.Color(tropical ? 0x255f58 : 0x2b504c);
  const meadow = new THREE.Color(tropical ? 0x608658 : 0x66836d);
  const rock = new THREE.Color(0x565f73);
  const scree = new THREE.Color(0xb09f95);
  const glacier = new THREE.Color(0xaac6dc);
  const snow = new THREE.Color(0xf3f3ef);
  const distant = new THREE.Color(tropical ? 0x5a98a2 : 0x7192b0);
  for (let i = 0; i < normals.count; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const r = Math.hypot(x, z);
    const slope = 1 - normals.getY(i);
    const texture = fbm(x * 0.027, z * 0.027, seed + 42, 4);
    const channels = ridged(x * 0.024 + y * 0.012, z * 0.025 - y * 0.018, seed + 25, 4);
    const strata = 0.5 + 0.5 * Math.sin(y * 0.17 + x * 0.023 - z * 0.015 + texture * 7);
    const exposure = smoothstep(0.15, 0.56, slope + (texture - 0.5) * 0.22);
    const rockiness = Math.max(exposure * 0.81, smoothstep(116, 230, y));
    color.copy(forest).lerp(meadow, texture * 0.58 + smoothstep(10, 135, y) * 0.28);
    color.lerp(rock, rockiness).lerp(scree, rockiness * (0.11 + 0.22 * strata));
    if (!tropical) {
      const freezingLevel = (winter ? 18 : 190) + (texture - 0.5) * 89;
      const snowLine = freezingLevel + exposure * 155 - channels * 62;
      const frost = smoothstep(snowLine - 18, snowLine + 24, y);
      const faceSnow = smoothstep(0.33, 0.76, channels) * smoothstep(121, 274, y) * 0.85;
      const coverage = Math.max(frost * (1 - exposure * 0.75), faceSnow);
      color.lerp(glacier, coverage * 0.9).lerp(snow, coverage * (1 - exposure * 0.70));
    }
    color.multiplyScalar(0.88 + texture * 0.24);
    // Cool the distant ranges before applying the scene's view-dependent fog.
    color.lerp(distant, smoothstep(inner + span * 0.15, outer, r) * 0.26);
    colors.push(color.r, color.g, color.b);
  }
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 1, metalness: 0,
  }));
  mesh.name = 'alps';
  scene.add(mesh);
  return mesh;
}

/** Opt every lit, opaque mesh under `root` into casting and receiving shadows. */
export function enableShadows(root, { receive = true } = {}) {
  root.traverse((o) => {
    if (!o.isMesh || o.isInstancedMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const lit = mats.every((m) => m && !m.isMeshBasicMaterial && !m.transparent);
    if (!lit) return;
    // Painted decals (polygon-offset markings) only receive: casting from a
    // plane hovering 0.08 above the deck would just add acne.
    o.castShadow = !mats.some((m) => m.polygonOffset);
    o.receiveShadow = receive;
  });
}

/** Small farm clusters on the snow plain, outside all five airport envelopes. */
export function buildWinterCountryside(group) {
  const buf = new MergeBuffer();
  const rng = mulberry32(91.7);
  for (const [cx, cz] of [[-190, 0], [190, -140], [-170, 180], [170, 140]]) {
    for (let i = 0; i < 3; i++) {
      const x = cx + (i - 1) * 18, z = cz + (rng() - 0.5) * 22;
      addChalet(buf, x, 0, z, 0.8 + rng() * 0.2, rng() * 0.4, rng, 'winter');
      for (let j = 0; j < 5; j++) addFir(buf, x + (rng() - 0.5) * 16, 0, z + 14 + rng() * 12, 0.7 + rng() * 0.3, rng, true);
    }
  }
  const mesh = buf.build();
  mesh.castShadow = mesh.receiveShadow = true;
  group.add(mesh);
}
