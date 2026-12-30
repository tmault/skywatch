// Aircraft instances that share merged geometry. The detailed builders in
// aircraft.js run once per airframe class; every aircraft after that is a handful
// of meshes over the same buffers, with its own livery materials and gear pose.

import * as THREE from './vendor/three.module.js';
import { createBatch, mergeRigid, paintMaterial } from './batch.js';
import { bindGear } from './aircraft.js';
import { enableShadows } from './alpine.js';
import { supportPoints } from './motion.js';

const templates = new Map(); // builder -> template

function buildTemplate(build, model) {
  const built = build(model);
  const { group } = built;
  const batch = createBatch({ separate: built.tintMaterials });
  const gear = group.getObjectByName('gear');
  const rig = gear?.userData.rig;
  const flames = group.getObjectsByProperty('name', 'afterburner');

  const moving = [built.hitProxy, gear, group.getObjectByName('prop'), ...flames,
    ...(rig ? [...rig.joints, ...rig.doors].map((j) => j.hinge) : []),
    ...(rig ? rig.braces.map((b) => b.mesh) : [])].filter(Boolean);
  for (const node of moving) node.userData.dynamic = true;

  // Gear spends nearly all its time locked down or stowed, so the deployed pose
  // is also baked whole; the hinged parts only draw while it travels.
  let travel = null;
  let deployed = null;
  if (gear) {
    gear.userData.setProgress(1);
    deployed = new THREE.Group();
    deployed.add(...mergeRigid(gear, batch, { copy: true }));
    travel = new THREE.Group();
    travel.add(...gear.children);
    gear.add(travel, deployed);
    gear.userData = { dynamic: true };
    travel.userData.dynamic = deployed.userData.dynamic = true;
  }

  // A lone moving mesh (a gear brace) takes the shared paint too.
  for (const node of moving) {
    if (!node.isMesh || node === built.hitProxy || flames.includes(node)) continue;
    const holder = new THREE.Group();
    holder.add(new THREE.Mesh(node.geometry, node.material));
    const [mesh] = mergeRigid(holder, batch);
    node.geometry = mesh.geometry;
    node.material = mesh.material;
  }
  mergeRigid(group, batch);
  for (const node of [...moving, travel]) if (node && !node.isMesh && node !== gear) mergeRigid(node, batch);

  group.traverse((o) => { if (o.geometry) o.geometry.userData.shared = true; });
  return { built, batch, travel, deployed, rig, support: supportPoints(built.contactPoints) };
}

/** One aircraft of the airframe `build` makes, painted for `model`. */
export function createAirframe(build, model) {
  if (!templates.has(build)) templates.set(build, buildTemplate(build, model));
  const { built, batch, travel, deployed, rig, support } = templates.get(build);

  // Fresh livery materials in the same order as the template's, then any extras.
  const source = built.disposeMaterials;
  const materials = built.repaint(model);
  for (const extra of source.slice(materials.length)) materials.push(extra.clone());
  const own = (m) => materials[source.indexOf(m)];
  const paint = paintMaterial(batch.palette.map(own));
  const lamp = batch.lamp.clone();

  const dress = (m) => {
    if (m === batch.paint) return paint;
    if (m === batch.lamp) return lamp;
    return own(m);
  };

  const copies = new Map();
  const copy = (node) => {
    const twin = node.clone(false);
    copies.set(node, twin);
    if (node.isMesh) twin.material = dress(node.material);
    for (const child of node.children) twin.add(copy(child));
    return twin;
  };
  const group = copy(built.group);
  enableShadows(group, { receive: false });

  const gear = group.getObjectByName('gear');
  if (gear) {
    // Template batching marked gear parts dynamic so they stayed separate from the
    // fuselage. On live instances, gear is cached with the airframe once the plane
    // settles stationary on the ground (propellers still remain dynamic).
    gear.traverse((o) => { delete o.userData.dynamic; });
    const twin = (o) => copies.get(o);
    bindGear(gear, {
      joints: rig.joints.map((j) => ({ ...j, hinge: twin(j.hinge) })),
      doors: rig.doors.map((d) => ({ ...d, hinge: twin(d.hinge) })),
      braces: rig.braces.map((b) => ({ ...b, hinge: twin(b.hinge), mesh: twin(b.mesh) })),
    }, { travel: twin(travel), deployed: twin(deployed) });
    gear.userData.setProgress(1);
  }

  return {
    ...built,
    group,
    gear,
    prop: group.getObjectByName('prop'),
    afterburners: group.getObjectsByProperty('name', 'afterburner'),
    hitProxy: copies.get(built.hitProxy),
    support,
    tintMaterials: built.tintMaterials.map(own),
    disposeMaterials: [...materials, paint, lamp],
  };
}
