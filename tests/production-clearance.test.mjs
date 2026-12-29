import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {productionScene,pavementTriangles,onPavement,jumboContacts} from '../docs/evidence/rounded-taxiways/production-scene.js';
const scene=productionScene(readFileSync(new URL('../web/main.js',import.meta.url),'utf8'));
const satelliteScene=productionScene(readFileSync(new URL('../web/main.js',import.meta.url),'utf8'),true);
const triangles=pavementTriangles(scene),satelliteTriangles=pavementTriangles(satelliteScene);
const dir=mkdtempSync(join(tmpdir(),'skywatch-ground-'));
let traces;
try {
  const path=join(dir,'traces.json');
  execFileSync('cargo',['test','--manifest-path',new URL('../server/Cargo.toml',import.meta.url).pathname,'production_ground_trajectories'],{env:{...process.env,SKYWATCH_PRODUCTION_EVIDENCE:path},stdio:'pipe'});
  traces=JSON.parse(readFileSync(path));
  const committed=JSON.parse(readFileSync(new URL('../docs/evidence/rounded-taxiways/production-trajectories.json',import.meta.url)));
  // Not assert.deepEqual: its diff of two traces this size exhausts memory.
  assert.ok(isDeepStrictEqual(traces,committed), 'refresh committed evidence from current server');
} finally { rmSync(dir,{recursive:true,force:true}); }

test('all rotated 747 tyre contact patches stay on actual production pavement, both edges',()=>{
  const failures=[];
  for(const trace of traces.filter(t=>t.name.startsWith('747'))) for(let i=0;i<trace.frames.length;i++) {
    for(const p of jumboContacts(trace.frames[i])) if(!onPavement(p,trace.satellite?satelliteTriangles:triangles)) { failures.push({route:trace.name,frame:i,heading:trace.frames[i][2],contact:p});break; }
    if(failures.length>=10) break;
  }
  assert.deepEqual(failures,[]);
});
function ribbonSegments(root, expectedWidth) {
  const segments=[];
  const collect=m=>{
    const p=m.geometry?.attributes.position;
    if(!m.isMesh||m.geometry.type!=='BufferGeometry'||!p||p.count<4) return;
    const width=Math.hypot(p.getX(0)-p.getX(1),p.getZ(0)-p.getZ(1));
    if(Math.abs(width-expectedWidth)>.001) return;
    const points=[];
    for(let i=0;i<p.count;i+=2) points.push([(p.getX(i)+p.getX(i+1))/2,(p.getZ(i)+p.getZ(i+1))/2]);
    // One quad (six indices) per ribbon segment; separate runs are never joined.
    const index=m.geometry.index;
    for(let i=0;i<index.count;i+=6) {const k=Math.min(...[0,1,2,3,4,5].map(j=>index.getX(i+j)))/2;segments.push([points[k],points[k+1]]);}
  };
  root.traverse(collect);
  return segments;
}

test('taxi paint stays outside the runway and covers the main lanes',()=>{
  for (const [root, edge, lane] of [[scene,66,84],[satelliteScene,11.5,16]]) {
    const lines = ribbonSegments(root, .48);
    assert.ok(lines.length > 0);
    assert.ok(lines.flat().every(([x])=>x >= edge - .01));
    assert.ok(lines.some(([a,b])=>Math.abs(a[0]-lane)<.01 && a[1]<=0 && b[1]>=0));
  }
});

test('driven production routes follow pavement centerlines including reversals and exit lead-in',()=>{
  const home = ribbonSegments(scene,12);
  const satellite = ribbonSegments(satelliteScene,12);
  const distance=(p,a,b)=>{const dx=b[0]-a[0],dz=b[1]-a[1],t=Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dz)/(dx*dx+dz*dz||1)));return Math.hypot(p[0]-a[0]-t*dx,p[1]-a[1]-t*dz);};
  for(const trace of traces) for(let i=0;i<trace.frames.length;i+=8) {
    const segments=trace.satellite?satellite:home;
    const p=trace.frames[i];
    if(segments.some(([a,b])=>distance(p,a,b)<.03)) continue;
    assert.fail(`${trace.name} frame ${i} is ${Math.min(...segments.map(([a,b])=>distance(p,a,b)))} from pavement centerline`);
  }
});
test('contact check catches rotated nose gear across either edge',()=>{
  const strip=[[[0,-6],[20,-6],[20,6]],[[0,-6],[20,6],[0,6]]];
  assert.ok(jumboContacts([10,0,0]).every(p=>onPavement(p,strip)));
  for(const h of [-Math.PI/2,Math.PI/2]) assert.ok(jumboContacts([10,0,h]).some(p=>!onPavement(p,strip)));
});

test('taxi slabs meet the runway without coplanar overlap at the junctions', () => {
  const faces = [];
  scene.traverse(mesh => {
    if (!mesh.isMesh || mesh.material.polygonOffset) return;
    const p = mesh.geometry.attributes.position;
    const index = mesh.geometry.index;
    for (let i = 0; i < (index?.count ?? p.count); i += 3) {
      const vertices = [0, 1, 2].map(j => index ? index.getX(i + j) : i + j);
      if (vertices.every(j => Math.abs(p.getY(j) - 3.2) < 1e-5)) {
        faces.push(vertices.map(j => [p.getX(j), p.getZ(j)]));
      }
    }
  });
  for (const z of [-74, -65, -9, 47]) {
    const point = [64.3, z];
    assert.equal(faces.filter(face => onPavement(point, [face])).length, 1,
      `expected one runway surface at ${point}`);
  }
});
