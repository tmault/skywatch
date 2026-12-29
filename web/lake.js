import * as THREE from './vendor/three.module.js';

// Generate one periodic field of slopes. Sampling it at different scales and
// angles gives the lake overlapping wave trains with mipmapped distant detail.
function makeRippleNormalMap(size = 128) {
  const heights = new Float32Array(size * size);
  function grid(x, y, period) {
    const i = (x % period) + period * (y % period);
    let hash = Math.imul(i + 1, 0x45d9f3b) ^ period;
    hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
    return ((hash ^ (hash >>> 16)) >>> 0) / 0xffffffff;
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let height = 0;
      for (let period = 8, amplitude = 1; period <= 64; period *= 2, amplitude *= 0.43) {
        const px = x * period / size;
        const py = y * period / size;
        const ix = Math.floor(px);
        const iy = Math.floor(py);
        const dx = px - ix;
        const dy = py - iy;
        const u = dx * dx * (3 - 2 * dx);
        const v = dy * dy * (3 - 2 * dy);
        const a = grid(ix, iy, period);
        const b = grid(ix + 1, iy, period);
        const c = grid(ix, iy + 1, period);
        const d = grid(ix + 1, iy + 1, period);
        height += (a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v) * amplitude;
      }
      heights[y * size + x] = height;
    }
  }
  const texels = new Uint8Array(size * size * 4);
  const heightAt = (x, y) => heights[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = heightAt(x - 1, y) - heightAt(x + 1, y);
      const dy = heightAt(x, y - 1) - heightAt(x, y + 1);
      const k = (y * size + x) * 4;
      texels[k] = Math.round(THREE.MathUtils.clamp(0.5 + dx * 0.5, 0, 1) * 255);
      texels[k + 1] = Math.round(THREE.MathUtils.clamp(0.5 + dy * 0.5, 0, 1) * 255);
      texels[k + 2] = 255;
      texels[k + 3] = 255;
    }
  }
  const texture = new THREE.DataTexture(texels, size, size, THREE.RGBAFormat);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 8;
  texture.needsUpdate = true;
  return texture;
}

function addWorldPosition(shader) {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec2 vLakePosition;')
    .replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vLakePosition = (modelMatrix * vec4(transformed, 1.0)).xz;
    `);
}

const PANORAMA_RADIUS = 1000;

// Bake the distant terrain into an azimuth/elevation map once per scenery
// change. A depth buffer retains the nearest slope when ridges overlap.
function bakeMountainPanorama(texture, backdrop, palette) {
  const { data, width, height } = texture.image;
  const depth = new Float32Array(width * height).fill(Infinity);
  const haze = new THREE.Color(palette.fog);
  const rock = new THREE.Color();
  data.fill(0);
  backdrop.updateWorldMatrix(true, true);
  backdrop.traverse(mesh => {
    if (!mesh.isMesh) return;
    const { position, color } = mesh.geometry.attributes;
    if (!color) return;
    const indices = mesh.geometry.index;
    const count = indices?.count ?? position.count;
    const vertices = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const texX = [0, 0, 0], texY = [0, 0, 0], radius = [0, 0, 0];
    for (let i = 0; i < count; i += 3) {
      for (let j = 0; j < 3; j++) {
        const v = vertices[j].fromBufferAttribute(position, indices ? indices.getX(i + j) : i + j);
        v.applyMatrix4(mesh.matrixWorld);
        radius[j] = Math.hypot(v.x, v.z);
        texX[j] = (Math.atan2(v.z, v.x) / (2 * Math.PI) + 0.5) * width - 0.5;
        texY[j] = v.y / Math.max(1, radius[j]) * height - 0.5;
        if (j > 0) texX[j] -= Math.round((texX[j] - texX[0]) / width) * width;
      }
      const [ax, bx, cx] = texX;
      const [ay, by, cy] = texY;
      const area = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(area) < 1e-6) continue;
      const x0 = Math.ceil(Math.min(ax, bx, cx));
      const x1 = Math.floor(Math.max(ax, bx, cx));
      const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy)));
      const y1 = Math.min(height - 1, Math.floor(Math.max(ay, by, cy)));
      rock.fromBufferAttribute(color, indices ? indices.getX(i) : i);
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const a = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / area;
          const b = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / area;
          const c = 1 - a - b;
          if (Math.min(a, b, c) < -1e-6) continue;
          const distance = radius[0] * a + radius[1] * b + radius[2] * c;
          const pixel = y * width + ((x + width) % width);
          if (distance >= depth[pixel]) continue;
          depth[pixel] = distance;
          const fog = THREE.MathUtils.smoothstep(distance, 550, 1800) * 0.68;
          data[pixel * 4] = Math.round(255 * THREE.MathUtils.lerp(rock.r, haze.r, fog));
          data[pixel * 4 + 1] = Math.round(255 * THREE.MathUtils.lerp(rock.g, haze.g, fog));
          data[pixel * 4 + 2] = Math.round(255 * THREE.MathUtils.lerp(rock.b, haze.b, fog));
          data[pixel * 4 + 3] = 255;
        }
      }
    }
  });
  texture.needsUpdate = true;
}

export function makeLakeMaterial(time) {
  const horizon = { value: new THREE.Color() };
  const zenith = { value: new THREE.Color() };
  const waves = { value: 1 };
  const panorama = new THREE.DataTexture(new Uint8Array(512 * 128 * 4), 512, 128);
  panorama.wrapS = THREE.RepeatWrapping;
  panorama.magFilter = panorama.minFilter = THREE.LinearFilter;
  const material = new THREE.MeshStandardMaterial({
    roughness: 0.23,
    normalMap: makeRippleNormalMap(),
  });
  material.addEventListener('dispose', () => panorama.dispose());
  material.onBeforeCompile = shader => {
    shader.uniforms.lakePanorama = { value: panorama };
    Object.assign(shader.uniforms, { lakeTime: time, lakeHorizon: horizon, lakeZenith: zenith, lakeWaves: waves });
    addWorldPosition(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `
        #include <common>
        varying vec2 vLakePosition;
        uniform float lakeTime;
        uniform float lakeWaves;
        uniform vec3 lakeHorizon;
        uniform vec3 lakeZenith;
        uniform sampler2D lakePanorama;
      `)
      .replace('#include <color_fragment>', `
        #include <color_fragment>
        // Broad wind streaks run across the lake between the island shelves.
        float wind = sin(dot(vLakePosition, vec2(0.027, -0.017))
          + 0.75 * sin(dot(vLakePosition, vec2(0.008, 0.016)))
          - lakeTime * 0.09);
        diffuseColor.rgb *= 1.0 + wind * 0.105 * lakeWaves;
      `)
      .replace('#include <opaque_fragment>', `
        outgoingLight = mix(outgoingLight, landscape.rgb * 0.78,
          visible * fresnel * lakeWaves * 0.9);
        #include <opaque_fragment>
      `)
      .replace('#include <normal_fragment_maps>',  `
        mat2 crossWind = mat2(0.6, -0.8, 0.8, 0.6);
        vec2 swellUv = vLakePosition * vec2(0.018, 0.035) + lakeTime * vec2(-0.012, 0.009);
        vec2 rippleUv = crossWind * vLakePosition * vec2(0.066, 0.095) + lakeTime * vec2(0.019, 0.016);
        vec2 swell = texture2D(normalMap, swellUv).rg * 2.0 - 1.0;
        vec2 ripple = texture2D(normalMap, rippleUv).rg * 2.0 - 1.0;
        vec2 slope = (swell * 0.28 + ripple * crossWind * 0.14)
          * lakeWaves * (0.83 + 0.17 * wind);
        vec3 lakeNormal = normalize(vec3(slope.x, 1.0, slope.y));
        normal = mat3(viewMatrix) * lakeNormal;

        // Schlick reflection adds pale horizon light at grazing angles. The
        // standard material still supplies direct sun glints, shadows and fog.
        vec3 eye = normalize(vViewPosition);
        vec3 reflection = inverseTransformDirection(reflect(-eye, normal), viewMatrix);
        float fresnel = 0.025 + 0.48 * pow(1.0 - saturate(dot(eye, normal)), 5.0);
        vec3 sky = mix(lakeHorizon, lakeZenith, smoothstep(0.0, 0.76, reflection.y));
        // Intersect a cylinder at the average ridge distance for parallax.
        // Use gentler slopes than the specular normal to retain silhouettes.
        vec3 mirror = reflect(-inverseTransformDirection(eye, viewMatrix),
          normalize(vec3(slope.x * 0.24, 1.0, slope.y * 0.24)));
        vec2 ray = mirror.xz / max(0.001, length(mirror.xz));
        float b = dot(vLakePosition, ray);
        float rr = ${PANORAMA_RADIUS.toFixed(1)};
        float travel = -b + sqrt(max(0.0, b * b + rr * rr - dot(vLakePosition, vLakePosition)));
        vec2 hit = vLakePosition + travel * ray;
        vec2 uv = vec2(atan(hit.y, hit.x) / 6.2831853 + 0.5,
          max(0.0, mirror.y) * travel / max(0.001, length(mirror.xz) * rr));
        vec4 landscape = texture2D(lakePanorama, uv);
        float visible = landscape.a * (1.0 - smoothstep(rr * 0.8, rr, length(vLakePosition)));
        vec3 lakeReflectedLight = mix(sky, landscape.rgb * 0.78, visible);
        totalEmissiveRadiance += lakeReflectedLight * fresnel * lakeWaves;
      `);
  };
  return {
    material,
    setBackdrop(backdrop, palette) {
      bakeMountainPanorama(panorama, backdrop, palette);
    },
    setTheme(theme, palette) {
      const frozen = theme === 'winter';
      waves.value = frozen ? 0 : 1;
      material.color.setHex(palette.water);
      material.roughness = frozen ? 1 : theme === 'tropical' ? 0.27 : 0.23;
      horizon.value.setHex(palette.fog);
      zenith.value.setHex(palette.sky).multiplyScalar(0.64);
    },
  };
}

export function makeShoreMaterial(time) {
  const material = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    depthWrite: false,
  });
  material.onBeforeCompile = shader => {
    shader.uniforms.lakeTime = time;
    addWorldPosition(shader);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float shoreDepth;\nvarying float vShoreDepth;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvShoreDepth = shoreDepth;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `
        #include <common>
        uniform float lakeTime;
        varying vec2 vLakePosition;
        varying float vShoreDepth;
      `)
      .replace('#include <color_fragment>', `
        #include <color_fragment>
        // Two slow pulses follow the shape of the shelf. Derivatives soften
        // crests on distant coastlines and keep them from flickering.
        float phase = 2.9 * vShoreDepth + 0.62 * sin(dot(vLakePosition, vec2(0.17, 0.12)))
          - lakeTime * 0.96;
        float crest = 0.5 + 0.5 * sin(phase);
        float detail = 1.0;
        #if __VERSION__ >= 300
          detail = 1.0 - smoothstep(0.45, 2.0, fwidth(phase));
        #elif defined(USE_FOG)
          detail = 1.0 - smoothstep(70.0, 210.0, vFogDepth);
        #endif
        float shallow = smoothstep(-3.4, -0.25, vShoreDepth);
        float surf = smoothstep(0.76, 0.99, crest) * shallow * detail;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.62, 0.87, 0.86), surf * 0.42);
        diffuseColor.a *= 0.82 + surf * 0.18;
      `);
  };
  return material;
}
