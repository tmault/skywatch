// Split a directional light's shadow map into scenery that never moves and
// everything else. The static depth is rendered once and copied back each frame,
// then moving casters are drawn over it with a normal depth test, so the result
// matches a full re-render at the same resolution.
//
// Roots opt in with `userData.staticShadow`; `userData.dynamic` opts a part out.

import * as THREE from './vendor/three.module.js';

const STATIC_LAYER = 1;

export function cacheStaticShadows(renderer, light) {
  // Copying depth needs WebGL 2; without it three.js redraws every shadow as usual.
  if (!renderer.capabilities.isWebGL2) return { invalidate() {} };
  const { shadowMap } = renderer;
  const drawAll = shadowMap.render;
  const gl = renderer.getContext();
  const staticOnly = new THREE.Camera();
  staticOnly.layers.set(STATIC_LAYER);
  let casters = [];
  let stored = null;
  let dirty = true;

  const mark = (node, inside) => {
    if (node.userData.dynamic) return;
    inside ||= Boolean(node.userData.staticShadow);
    if (inside && node.castShadow && !node.isLight) {
      node.layers.enable(STATIC_LAYER);
      casters.push(node);
    }
    for (const child of node.children) mark(child, inside);
  };

  const framebuffer = (target) => renderer.properties.get(target).__webglFramebuffer;
  function blit(from, to) {
    const { width, height } = from;
    renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer(from));
    renderer.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffer(to));
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height,
      gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  shadowMap.render = (lights, scene, camera) => {
    if (dirty) {
      for (const node of casters) node.layers.disable(STATIC_LAYER);
      casters = [];
      mark(scene, false);
      drawAll.call(shadowMap, lights, scene, staticOnly);
      const { map } = light.shadow;
      if (!map) return; // shadows are off
      if (!stored) {
        stored = new THREE.WebGLRenderTarget(map.width, map.height, {
          minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
        });
        const current = renderer.getRenderTarget();
        renderer.setRenderTarget(stored); // allocates its framebuffer
        renderer.setRenderTarget(current);
      }
      const current = renderer.getRenderTarget();
      blit(map, stored);
      renderer.setRenderTarget(null);
      renderer.setRenderTarget(current);
      dirty = false;
    }
    // Start the moving casters from the stored scenery instead of a cleared map.
    const { clear } = renderer;
    renderer.clear = () => blit(stored, light.shadow.map);
    for (const node of casters) node.castShadow = false;
    try {
      drawAll.call(shadowMap, lights, scene, camera);
    } finally {
      renderer.clear = clear;
      for (const node of casters) node.castShadow = true;
    }
  };

  return { invalidate() { dirty = true; } };
}
