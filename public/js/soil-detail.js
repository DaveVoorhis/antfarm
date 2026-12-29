import * as THREE from './vendor/three.module.js';
import { variantBaseRGB } from './textures.js';
import { displaceGeometryNoise } from './geo-utils.js';

const WORLD_W = 320;
const WORLD_H = 210;
const HALF_W = WORLD_W * 0.5;
const HALF_H = WORLD_H * 0.5;

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function hash2(ix, iy, seed) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Computes periodic jittered Worley grain dome height + cell ID in one pass.
 */
function samplePeriodicWorley(u, v, freq, seed) {
  const gx = u * freq;
  const gy = v * freq;
  const ix0 = Math.floor(gx);
  const iy0 = Math.floor(gy);
  let bestD = 99;
  let secondD = 99;
  let cellId = 0;

  for (let dy = -1; dy <= 1; dy++) {
    const wy = ((iy0 + dy) % freq + freq) % freq;
    for (let dx = -1; dx <= 1; dx++) {
      const wx = ((ix0 + dx) % freq + freq) % freq;
      const jx = hash2(wx, wy, seed) * 0.80 + 0.10;
      const jy = hash2(wx, wy, seed + 17) * 0.80 + 0.10;
      const cx = ix0 + dx + jx;
      const cy = iy0 + dy + jy;
      const dist = Math.hypot(gx - cx, gy - cy);
      if (dist < bestD) {
        secondD = bestD;
        bestD = dist;
        cellId = hash2(wx, wy, seed + 53);
      } else if (dist < secondD) {
        secondD = dist;
      }
    }
  }
  const edge = clamp01((secondD - bestD) * 2.2);
  const dome = clamp01(1.0 - bestD * 1.48);
  return { height: dome * 0.65 + edge * 0.35, edge, cellId };
}

let cachedMicro = null;

/**
 * Generates seamless tileable 512x512 procedural mineral-grain PBR maps (~32 px/mm at 16mm tile).
 * albedoTex uses NoColorSpace centered at 128 (0.5 linear) so multiplying by 2.0 preserves macro strata colors.
 */
export function getSoilMicroTextures(maxAnisotropy = 4) {
  if (cachedMicro) return cachedMicro;

  const size = 512;
  const height = new Float32Array(size * size);
  const albedo = new Uint8Array(size * size * 4);
  const normal = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);

  // Coarse 48x48 (~0.33 mm grains) + fine 96x96 (~0.16 mm silt/quartz sub-grains)
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const w1 = samplePeriodicWorley(u, v, 48, 131);
      const w2 = samplePeriodicWorley(u, v, 96, 521);
      const speckle = hash2(x, y, 991) - 0.5;

      height[row + x] = clamp01(w1.height * 0.62 + w2.height * 0.30 + speckle * 0.08);

      // Keep albedo centered tightly around 0.5 in LINEAR space (byte 128)
      const creviceDark = 0.72 + w1.edge * 0.28;
      const isQuartz = w1.cellId > 0.89 || w2.cellId > 0.94;
      const isMicaDark = w1.cellId < 0.08;
      const grainTone = (w1.cellId - 0.5) * 0.16 + (w2.cellId - 0.5) * 0.08;

      let luma = (0.50 + grainTone + speckle * 0.06) * creviceDark;
      let rC = luma;
      let gC = luma;
      let bC = luma;
      if (isQuartz) {
        rC += 0.12; gC += 0.11; bC += 0.10;
      } else if (isMicaDark) {
        rC -= 0.13; gC -= 0.13; bC -= 0.12;
      } else if (w1.cellId > 0.65 && w1.cellId < 0.78) {
        // subtle warm feldspar / iron grain
        rC += 0.045; gC += 0.015; bC -= 0.025;
      }

      const o = (row + x) * 4;
      albedo[o] = clampByte(rC * 255);
      albedo[o + 1] = clampByte(gC * 255);
      albedo[o + 2] = clampByte(bC * 255);
      albedo[o + 3] = 255;

      // Roughness: quartz crystalline facets ~0.22, matte clay/feldspar ~0.95
      const rVal = isQuartz ? 0.22 + (1 - w1.height) * 0.24 : isMicaDark ? 0.42 : 0.82 + (1 - w1.edge) * 0.14;
      const rb = clampByte(clamp01(rVal) * 255);
      rough[o] = rb; rough[o + 1] = rb; rough[o + 2] = rb; rough[o + 3] = 255;
    }
  }

  // Periodic central-difference normals
  const strength = 2.6;
  for (let y = 0; y < size; y++) {
    const yu = (y - 1 + size) % size;
    const yd = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xl = (x - 1 + size) % size;
      const xr = (x + 1) % size;
      const dx = (height[y * size + xr] - height[y * size + xl]) * strength;
      const dy = (height[yd * size + x] - height[yu * size + x]) * strength;
      const nx = -dx;
      const ny = -dy;
      const nz = 1.0;
      const inv = 1.0 / (Math.hypot(nx, ny, nz) || 1);
      const o = (y * size + x) * 4;
      normal[o] = clampByte((nx * inv * 0.5 + 0.5) * 255);
      normal[o + 1] = clampByte((ny * inv * 0.5 + 0.5) * 255);
      normal[o + 2] = clampByte((nz * inv * 0.5 + 0.5) * 255);
      normal[o + 3] = 255;
    }
  }

  const mkTex = (arr) => {
    const t = new THREE.DataTexture(arr, size, size, THREE.RGBAFormat);
    t.colorSpace = THREE.NoColorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.anisotropy = Math.min(8, maxAnisotropy || 4);
    t.needsUpdate = true;
    return t;
  };

  cachedMicro = {
    albedoTex: mkTex(albedo),
    normalTex: mkTex(normal),
    roughnessTex: mkTex(rough),
  };
  return cachedMicro;
}

/**
 * Enhances a MeshStandardMaterial with world-space triplanar micro-grain sand crystal detail
 * that smoothly resolves on zoom without UV stretching or distance aliasing.
 */
export function applySoilMicroDetail(material, {
  microTextures,
  tileScale = 1 / 16,
  detailStrength = 0.55,
  normalStrength = 0.52,
  sparkleStrength = 0.42,
  cacheTag = 'soil',
} = {}) {
  material.customProgramCacheKey = () => `soil_micro_${cacheTag}_v1`;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uMicroAlbedo = { value: microTextures.albedoTex };
    shader.uniforms.uMicroNormal = { value: microTextures.normalTex };
    shader.uniforms.uMicroRough = { value: microTextures.roughnessTex };
    shader.uniforms.uMicroScale = { value: tileScale };
    shader.uniforms.uDetailStr = { value: detailStrength };
    shader.uniforms.uNormalStr = { value: normalStrength };
    shader.uniforms.uSparkleStr = { value: sparkleStrength };

    shader.vertexShader = shader.vertexShader.replace(
      '#include <common>',
      `#include <common>
varying vec3 vMicroWorldPos;
varying vec3 vMicroWorldNormal;`
    );
    shader.vertexShader = shader.vertexShader.replace(
      '#include <worldpos_vertex>',
      `#include <worldpos_vertex>
vMicroWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
vMicroWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );`
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>
uniform sampler2D uMicroAlbedo;
uniform sampler2D uMicroNormal;
uniform sampler2D uMicroRough;
uniform float uMicroScale;
uniform float uDetailStr;
uniform float uNormalStr;
uniform float uSparkleStr;
varying vec3 vMicroWorldPos;
varying vec3 vMicroWorldNormal;`
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      `#include <map_fragment>
vec3 _mW = pow( abs( normalize( vMicroWorldNormal ) ), vec3( 4.0 ) );
_mW /= max( 0.0001, _mW.x + _mW.y + _mW.z );
float _mDist = length( vViewPosition );
float _mFade = smoothstep( 360.0, 52.0, _mDist );
vec2 _mUvX = vMicroWorldPos.zy * uMicroScale;
vec2 _mUvY = vMicroWorldPos.xz * uMicroScale;
vec2 _mUvZ = vMicroWorldPos.xy * uMicroScale;
vec3 _mAlb =
  texture2D( uMicroAlbedo, _mUvX ).rgb * _mW.x +
  texture2D( uMicroAlbedo, _mUvY ).rgb * _mW.y +
  texture2D( uMicroAlbedo, _mUvZ ).rgb * _mW.z;
diffuseColor.rgb *= mix( vec3( 1.0 ), clamp( _mAlb * 2.0, 0.35, 1.65 ), uDetailStr * _mFade );`
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <roughnessmap_fragment>',
      `#include <roughnessmap_fragment>
float _mRough =
  texture2D( uMicroRough, _mUvX ).g * _mW.x +
  texture2D( uMicroRough, _mUvY ).g * _mW.y +
  texture2D( uMicroRough, _mUvZ ).g * _mW.z;
roughnessFactor = clamp( mix( roughnessFactor, roughnessFactor * ( 0.62 + _mRough * 0.56 ), uSparkleStr * _mFade ), 0.14, 1.0 );`
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <normal_fragment_maps>',
      `#include <normal_fragment_maps>
if ( _mFade > 0.01 ) {
  vec2 _nX = texture2D( uMicroNormal, _mUvX ).xy * 2.0 - 1.0;
  vec2 _nY = texture2D( uMicroNormal, _mUvY ).xy * 2.0 - 1.0;
  vec2 _nZ = texture2D( uMicroNormal, _mUvZ ).xy * 2.0 - 1.0;
  vec3 _wDelta =
    vec3( 0.0, _nX.y, _nX.x ) * _mW.x +
    vec3( _nY.x, 0.0, _nY.y ) * _mW.y +
    vec3( _nZ.x, _nZ.y, 0.0 ) * _mW.z;
  vec3 _vDelta = mat3( viewMatrix ) * _wDelta;
  normal = normalize( normal + _vDelta * ( uNormalStr * _mFade ) );
}`
    );
  };
  return material;
}

const SOIL_AIR = 0;
const SOIL_STONE = 5;
const SOIL_GRAVEL = 4;

/**
 * 3-draw-call instanced 3D mineral detritus: surface crater granules,
 * subterranean floor crumbs, and protruding embedded tunnel wall cobbles.
 */
export class SoilDetritusLayer {
  constructor(microTextures) {
    this.group = new THREE.Group();

    const granuleGeo = displaceGeometryNoise(new THREE.IcosahedronGeometry(0.5, 1), 0.14, 3.2, 7);
    const crumbGeo = displaceGeometryNoise(new THREE.IcosahedronGeometry(0.5, 1), 0.16, 2.8, 23);
    const cobbleGeo = displaceGeometryNoise(new THREE.IcosahedronGeometry(0.75, 2), 0.16, 2.1, 41);

    this._geos = [granuleGeo, crumbGeo, cobbleGeo];

    const granuleMat = applySoilMicroDetail(
      new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.90, metalness: 0.0 }),
      { microTextures, tileScale: 1 / 12, detailStrength: 0.35, normalStrength: 0.35, sparkleStrength: 0.5, cacheTag: 'detritus' }
    );
    const cobbleMat = applySoilMicroDetail(
      new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.68, metalness: 0.02 }),
      { microTextures, tileScale: 1 / 14, detailStrength: 0.42, normalStrength: 0.42, sparkleStrength: 0.3, cacheTag: 'cobble' }
    );
    this._mats = [granuleMat, cobbleMat];

    this.maxSurface = 380;
    this.maxCrumbs = 260;
    this.maxCobbles = 80;

    this.surfaceMesh = new THREE.InstancedMesh(granuleGeo, granuleMat, this.maxSurface);
    this.surfaceMesh.castShadow = true;
    this.surfaceMesh.receiveShadow = true;
    this.surfaceMesh.count = 0;

    this.crumbMesh = new THREE.InstancedMesh(crumbGeo, granuleMat, this.maxCrumbs);
    this.crumbMesh.castShadow = true;
    this.crumbMesh.receiveShadow = true;
    this.crumbMesh.count = 0;

    this.cobbleMesh = new THREE.InstancedMesh(cobbleGeo, cobbleMat, this.maxCobbles);
    this.cobbleMesh.castShadow = true;
    this.cobbleMesh.receiveShadow = true;
    this.cobbleMesh.count = 0;

    this.group.add(this.surfaceMesh, this.crumbMesh, this.cobbleMesh);

    this._dummy = new THREE.Object3D();
    this._color = new THREE.Color();
  }

  rebuild(terrainMaps) {
    const w = terrainMaps.gridW;
    const h = terrainMaps.gridH;
    const soilType = terrainMaps.soilType;
    const soilVariant = terrainMaps.soilVariant;
    const surfaceGy = terrainMaps.surfaceGy;
    const fieldW = terrainMaps.fieldW;
    const fieldH = terrainMaps.fieldH;
    const moisture = terrainMaps.moisture;
    const sampleM = (gx, gy) => {
      const fx = Math.min(fieldW - 1, Math.max(0, gx >> 2));
      const fy = Math.min(fieldH - 1, Math.max(0, gy >> 2));
      return moisture[fy * fieldW + fx] / 255;
    };

    const dummy = this._dummy;
    const color = this._color;

    // 1. Surface & crater-rim sand granules / tiny pebbles
    let sCount = 0;
    for (let i = 0; i < this.maxSurface; i++) {
      const r0 = hash2(i, 1, 4111);
      const r1 = hash2(i, 2, 4111);
      const r2 = hash2(i, 3, 4111);
      const r3 = hash2(i, 4, 4111);
      const xMM = 2 + r0 * (WORLD_W - 4);
      const gx = Math.min(w - 1, Math.max(0, Math.round(xMM * 2)));
      if (terrainMaps.isOpenShaftAt(xMM) || terrainMaps.isOpenShaftAt(xMM - 0.8) || terrainMaps.isOpenShaftAt(xMM + 0.8)) continue;
      const gy = Math.min(h - 1, surfaceGy[gx]);
      const surfMM = terrainMaps.getSurfaceYMM(xMM);
      const wx = xMM - HALF_W;
      const wy = HALF_H - surfMM;
      const wz = -4.6 + r1 * 9.2;

      const sz = 0.28 + r2 * r2 * 0.85;
      dummy.position.set(wx, wy + sz * 0.14, wz);
      dummy.rotation.set(r1 * Math.PI, r2 * Math.PI, r3 * Math.PI);
      dummy.scale.set(sz * (0.9 + r3 * 0.5), sz * (0.48 + r1 * 0.35), sz * (0.85 + r2 * 0.4));
      dummy.updateMatrix();
      this.surfaceMesh.setMatrixAt(sCount, dummy.matrix);

      const v = soilVariant[gy * w + gx];
      const [br, bg, bb] = variantBaseRGB(v);
      const m = sampleM(gx, gy);
      const wet = 1.0 - clamp01((m - 0.1) * 0.52);
      const tint = 0.84 + r3 * 0.32;
      color.setRGB(
        clamp01((br / 255) * wet * tint),
        clamp01((bg / 255) * wet * tint),
        clamp01((bb / 255) * wet * tint),
        THREE.SRGBColorSpace
      );
      this.surfaceMesh.setColorAt(sCount, color);
      sCount++;
    }
    this.surfaceMesh.count = sCount;
    this.surfaceMesh.instanceMatrix.needsUpdate = true;
    if (this.surfaceMesh.instanceColor) this.surfaceMesh.instanceColor.needsUpdate = true;

    // 2. Subterranean tunnel-floor crumbs & 3. Protruding wall cobbles
    let cCount = 0;
    let bCount = 0;
    for (let gy = 2; gy < h - 3; gy += 2) {
      const row = gy * w;
      for (let gx = 4; gx < w - 4; gx += 2) {
        const idx = row + gx;
        const t = soilType[idx];
        const below = soilType[(gy + 1) * w + gx];

        if (cCount < this.maxCrumbs && t === SOIL_AIR && below !== SOIL_AIR && gy >= surfaceGy[gx] + 2) {
          const pick = hash2(gx, gy, 7207);
          if (pick > 0.72) {
            const r1 = hash2(gx, gy, 7219);
            const r2 = hash2(gx, gy, 7237);
            const wx = (gx + 0.5) * 0.5 - HALF_W;
            const wy = HALF_H - (gy + 0.9) * 0.5;
            const wz = -4.3 + r1 * 8.4;
            const sz = 0.28 + r2 * 0.52;
            dummy.position.set(wx, wy + sz * 0.16, wz);
            dummy.rotation.set(r1 * 3.1, r2 * 3.1, pick * 3.1);
            dummy.scale.set(sz * (0.9 + r1 * 0.5), sz * 0.52, sz * (0.85 + r2 * 0.35));
            dummy.updateMatrix();
            this.crumbMesh.setMatrixAt(cCount, dummy.matrix);

            const v = soilVariant[(gy + 1) * w + gx];
            const [br, bg, bb] = variantBaseRGB(below === SOIL_GRAVEL ? 210 : v);
            const wet = 1.0 - clamp01((sampleM(gx, gy) - 0.1) * 0.48);
            const tint = (0.76 + r2 * 0.28) * wet;
            color.setRGB(
              clamp01((br / 255) * tint),
              clamp01((bg / 255) * tint),
              clamp01((bb / 255) * tint),
              THREE.SRGBColorSpace
            );
            this.crumbMesh.setColorAt(cCount, color);
            cCount++;
          }
        } else if (bCount < this.maxCobbles && t === SOIL_STONE && gy > surfaceGy[gx] + 2) {
          const airL = soilType[idx - 1] === SOIL_AIR;
          const airR = soilType[idx + 1] === SOIL_AIR;
          const airU = soilType[idx - w] === SOIL_AIR;
          const airD = soilType[idx + w] === SOIL_AIR;
          if ((airL || airR || airU || airD) && hash2(gx, gy, 8821) > 0.64) {
            const r1 = hash2(gx, gy, 8831);
            const r2 = hash2(gx, gy, 8849);
            const airX = (airR ? 1 : 0) - (airL ? 1 : 0);
            const airY = (airD ? 1 : 0) - (airU ? 1 : 0);
            const nLen = Math.hypot(airX, airY) || 1;
            const nx = airX / nLen;
            const ny = airY / nLen;
            const wx = (gx + 0.5) * 0.5 - HALF_W - nx * 0.36;
            const wy = HALF_H - (gy + 0.5) * 0.5 + ny * 0.36;
            const wz = -4.2 + r1 * 7.8;
            const sx = 0.44 + r1 * 0.28;
            const sy = 0.40 + r2 * 0.26;
            const sz = 0.46 + r1 * 0.28;
            dummy.position.set(wx, wy, wz);
            dummy.rotation.set(r1 * Math.PI, r2 * Math.PI, (r1 + r2) * Math.PI);
            dummy.scale.set(sx, sy, sz);
            dummy.updateMatrix();
            this.cobbleMesh.setMatrixAt(bCount, dummy.matrix);

            const v = soilVariant[idx];
            const huePick = v % 3;
            const base = (92 + (v / 255) * 62) / 255;
            const wet = 1.0 - clamp01((sampleM(gx, gy) - 0.1) * 0.45);
            color.setRGB(
              clamp01(base * (huePick === 0 ? 1.1 : huePick === 1 ? 1.03 : 0.94) * wet),
              clamp01(base * (huePick === 0 ? 0.98 : huePick === 1 ? 0.98 : 0.93) * wet),
              clamp01(base * (huePick === 0 ? 0.86 : huePick === 1 ? 0.91 : 0.92) * wet),
              THREE.SRGBColorSpace
            );
            this.cobbleMesh.setColorAt(bCount, color);
            bCount++;
          }
        }
      }
    }
    this.crumbMesh.count = cCount;
    this.crumbMesh.instanceMatrix.needsUpdate = true;
    if (this.crumbMesh.instanceColor) this.crumbMesh.instanceColor.needsUpdate = true;

    this.cobbleMesh.count = bCount;
    this.cobbleMesh.instanceMatrix.needsUpdate = true;
    if (this.cobbleMesh.instanceColor) this.cobbleMesh.instanceColor.needsUpdate = true;
  }

  dispose() {
    for (const g of this._geos) g.dispose();
    for (const m of this._mats) m.dispose();
  }
}
