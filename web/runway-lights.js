// Runway lighting for an airport island: white edge lights, green threshold
// bar, red end bar, a PAPI on the left of the touchdown zone, and a
// sequenced approach strobe ("the rabbit") leading in to the threshold.
//
// Lamp housings are instanced meshes; the glow is one additive point cloud
// per colour. When the airport goes offline every lamp goes dark and the
// glow is switched off.

import * as THREE from './vendor/three.module.js';

const LAMP_OFF = 0x34383c;
const STROBE_DIM = 0x9aa0a6;
const COLORS = {
  edge: 0xfff4d6,
  threshold: 0x3dff7a,
  end: 0xff3a2e,
  papiWhite: 0xffffff,
  papiRed: 0xff3a2e,
  approach: 0xffffff,
};

const _color = new THREE.Color();

let glowTexture = null;
function getGlowTexture() {
  if (glowTexture) return glowTexture;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.18, 'rgba(255,255,255,0.85)');
  g.addColorStop(0.45, 'rgba(255,255,255,0.25)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  glowTexture = new THREE.CanvasTexture(c);
  return glowTexture;
}

const lampGeo = new THREE.CylinderGeometry(0.28, 0.34, 0.35, 6);
const postGeo = new THREE.CylinderGeometry(0.12, 0.12, 1, 5);

function makeGlowPoints(parent, coloredPoints, glowSize) {
  const positions = new Float32Array(coloredPoints.length * 3);
  const colors = new Float32Array(coloredPoints.length * 3);
  for (let i = 0; i < coloredPoints.length; i++) {
    const { x, y, z, color } = coloredPoints[i];
    positions[i * 3] = x;
    positions[i * 3 + 1] = y + 0.3;
    positions[i * 3 + 2] = z;
    _color.setHex(color);
    colors[i * 3] = _color.r;
    colors[i * 3 + 1] = _color.g;
    colors[i * 3 + 2] = _color.b;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const glowMat = new THREE.PointsMaterial({
    color: 0xffffff,
    vertexColors: true,
    map: getGlowTexture(),
    size: glowSize,
    sizeAttenuation: true,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const glow = new THREE.Points(geo, glowMat);
  glow.renderOrder = 2;
  parent.add(glow);
  return { glow, glowMat, baseSize: glowSize };
}

/**
 * Light a north–south runway (aircraft land rolling towards -Z, so the
 * approach end is at +Z).
 *
 * opts = { x, zMin, zMax, halfWidth, y, groundY, spacing, approachLength }
 */
export function addRunwayLights(parent, opts) {
  const {
    x, zMin, zMax, halfWidth, y, groundY = 2.0,
    spacing = 8, approachLength = 24,
  } = opts;
  const lampY = y + 0.15;
  // Everything lives in one group so callers can tag or hide it as a unit.
  const group = new THREE.Group();
  group.name = 'runway-lights';
  group.userData.keepSeparate = true; // lamps are switched per colour
  parent.add(group);
  parent = group;

  // Edge lights down both sides.
  const edge = [];
  const n = Math.max(2, Math.round((zMax - zMin) / spacing));
  for (let i = 0; i <= n; i++) {
    const z = zMin + ((zMax - zMin) * i) / n;
    edge.push(
      { x: x - halfWidth, y: lampY, z, color: COLORS.edge },
      { x: x + halfWidth, y: lampY, z, color: COLORS.edge },
    );
  }

  // Threshold (green, approach end) and runway end (red, far end) bars.
  const barLights = [];
  const barCount = 7;
  for (let i = 0; i < barCount; i++) {
    const bx = x - halfWidth + (2 * halfWidth * i) / (barCount - 1);
    barLights.push(
      { x: bx, y: lampY, z: zMax + 0.9, color: COLORS.threshold },
      { x: bx, y: lampY, z: zMin - 0.9, color: COLORS.end },
    );
  }

  // PAPI: four boxes left of the touchdown zone — two white over two red
  // reads as "on glidepath".
  const papiZ = zMax - (zMax - zMin) * 0.2;
  const papiLights = [];
  for (let i = 0; i < 4; i++) {
    papiLights.push({
      x: x - halfWidth - 2.4 - i * 1.6,
      y: lampY,
      z: papiZ,
      color: i < 2 ? COLORS.papiWhite : COLORS.papiRed,
    });
  }

  // Approach strobes on posts beyond the threshold, flashed in sequence.
  const strobeCount = 5;
  const strobePoints = [];
  const postMat = new THREE.MeshStandardMaterial({ color: 0x7a7f86, roughness: 0.6 });
  const posts = new THREE.InstancedMesh(postGeo, postMat, strobeCount);
  posts.castShadow = true;
  posts.receiveShadow = true;
  const m = new THREE.Matrix4();
  const sVec = new THREE.Vector3();
  const qIdentity = new THREE.Quaternion();
  const pVec = new THREE.Vector3();
  for (let i = 0; i < strobeCount; i++) {
    const z = zMax + 5 + (approachLength * (strobeCount - 1 - i)) / (strobeCount - 1);
    const postH = lampY - groundY + 0.4;
    pVec.set(x, groundY + postH / 2, z);
    sVec.set(1, postH, 1);
    m.compose(pVec, qIdentity, sVec);
    posts.setMatrixAt(i, m);
    strobePoints.push({ x, y: groundY + postH, z, color: COLORS.approach });
  }
  posts.instanceMatrix.needsUpdate = true;
  posts.computeBoundingSphere();
  parent.add(posts);

  // Merge every steady and strobe lamp housing into one instanced mesh.
  const steadyPoints = [...edge, ...barLights, ...papiLights];
  const strobeOffset = steadyPoints.length;
  const allLamps = [...steadyPoints, ...strobePoints];
  const lampMat = new THREE.MeshBasicMaterial();
  const lamps = new THREE.InstancedMesh(lampGeo, lampMat, allLamps.length);
  for (let i = 0; i < allLamps.length; i++) {
    const p = allLamps[i];
    m.makeTranslation(p.x, p.y, p.z);
    lamps.setMatrixAt(i, m);
    lamps.setColorAt(i, _color.setHex(p.color));
  }
  lamps.instanceMatrix.needsUpdate = true;
  lamps.instanceColor.needsUpdate = true;
  lamps.computeBoundingSphere();
  parent.add(lamps);

  // Group steady glows by point size (edge=4.2, bars=5.2, PAPI=4.6).
  const steadyGlows = [
    makeGlowPoints(parent, edge, 4.2),
    makeGlowPoints(parent, barLights, 5.2),
    makeGlowPoints(parent, papiLights, 4.6),
  ];

  // One shared Points geometry for the sequenced approach strobes; at most one
  // strobe is lit at a time (0 < phase < 0.9 with integer spacing), so drawRange
  // selects the active strobe without per-frame buffer uploads.
  const strobeGlowGeo = new THREE.BufferGeometry();
  strobeGlowGeo.setAttribute('position', new THREE.Float32BufferAttribute(
    strobePoints.flatMap((p) => [p.x, p.y + 0.3, p.z]), 3,
  ));
  strobeGlowGeo.setDrawRange(0, 0);
  const strobeGlowMat = new THREE.PointsMaterial({
    color: COLORS.approach,
    map: getGlowTexture(),
    size: 9,
    sizeAttenuation: true,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const strobeGlow = new THREE.Points(strobeGlowGeo, strobeGlowMat);
  strobeGlow.visible = false;
  strobeGlow.renderOrder = 2;
  parent.add(strobeGlow);

  let online = true;
  let activeStrobe = -1;
  const setOnline = (on) => {
    online = on;
    activeStrobe = -1;
    for (let i = 0; i < steadyPoints.length; i++) {
      lamps.setColorAt(i, _color.setHex(on ? steadyPoints[i].color : LAMP_OFF));
    }
    const strobeColor = on ? STROBE_DIM : LAMP_OFF;
    for (let i = 0; i < strobeCount; i++) {
      lamps.setColorAt(strobeOffset + i, _color.setHex(strobeColor));
    }
    lamps.instanceColor.needsUpdate = true;
    for (const g of steadyGlows) g.glow.visible = on;
    strobeGlow.visible = false;
    strobeGlowGeo.setDrawRange(0, 0);
  };

  // Sequenced flash: each strobe fires in turn towards the threshold.
  const update = (now) => {
    if (!online) return;
    const cycle = boost > 0.05 ? 0.7 : 1.6; // the rabbit runs faster for traffic
    const t = (now % cycle) / cycle;
    const span = t * (strobeCount + 3);
    const idx = Math.floor(span);
    const nextStrobe = idx >= 0 && idx < strobeCount && (span - idx) > 0 && (span - idx) < 0.9 ? idx : -1;
    if (nextStrobe !== activeStrobe) {
      if (activeStrobe >= 0) {
        lamps.setColorAt(strobeOffset + activeStrobe, _color.setHex(STROBE_DIM));
      }
      if (nextStrobe >= 0) {
        lamps.setColorAt(strobeOffset + nextStrobe, _color.setHex(COLORS.approach));
        strobeGlowGeo.setDrawRange(nextStrobe, 1);
        strobeGlow.visible = true;
      } else {
        strobeGlowGeo.setDrawRange(0, 0);
        strobeGlow.visible = false;
      }
      lamps.instanceColor.needsUpdate = true;
      activeStrobe = nextStrobe;
    }
    // Gentle shimmer on the steady lights.
    const shimmer = 0.92 + 0.08 * Math.sin(now * 7.3);
    const opacity = Math.min(1, shimmer + 0.3 * boost);
    for (const g of steadyGlows) g.glowMat.opacity = opacity;
  };

  // Runway in use (takeoff / landing): steady lights swell and brighten.
  let boost = 0;
  const setBoost = (b) => {
    if (b === boost) return;
    boost = b;
    for (const g of steadyGlows) g.glowMat.size = g.baseSize * (1 + 0.9 * boost);
  };

  setOnline(true);
  return { group, setOnline, update, setBoost };
}
