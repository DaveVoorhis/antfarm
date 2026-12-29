import * as THREE from './vendor/three.module.js';
import { variantBaseRGB } from './textures.js';
import { applySoilMicroDetail } from './soil-detail.js';

const SOIL_AIR = 0;
const SOIL_GRAVEL = 4;
const SOIL_STONE = 5;

const WORLD_W = 320;
const WORLD_H = 210;
const HALF_W = WORLD_W * 0.5;
const HALF_H = WORLD_H * 0.5;

const CHUNK_W = 32;
const CHUNK_H = 30;

// 7-ring silky organic cavity depth profile (front tucked +5.44 -> back flared -5.64)
const Z_SLICES = [5.44, 4.1, 2.2, 0.0, -2.2, -4.1, -5.64];
const Z_DEPTH_AO = [0.96, 0.91, 0.85, 0.78, 0.70, 0.62, 0.54];
const Z_CONCAVITY = [-0.08, -0.05, -0.02, 0.0, -0.02, -0.05, -0.06];
const GAUSS_W = [1, 4, 6, 4, 1];

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function hash3(ix, iy, iz) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(iz | 0, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function smoothNoise3(x, y, z) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  let fx = x - ix;
  let fy = y - iy;
  let fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  fz = fz * fz * (3 - 2 * fz);
  const lerp = (a, b, t) => a + (b - a) * t;
  const c000 = hash3(ix, iy, iz);
  const c100 = hash3(ix + 1, iy, iz);
  const c010 = hash3(ix, iy + 1, iz);
  const c110 = hash3(ix + 1, iy + 1, iz);
  const c001 = hash3(ix, iy, iz + 1);
  const c101 = hash3(ix + 1, iy, iz + 1);
  const c011 = hash3(ix, iy + 1, iz + 1);
  const c111 = hash3(ix + 1, iy + 1, iz + 1);
  return lerp(
    lerp(lerp(c000, c100, fx), lerp(c010, c110, fx), fy),
    lerp(lerp(c001, c101, fx), lerp(c011, c111, fx), fy),
    fz
  );
}

// Marching Squares edge lookup table (corners: 0=TL, 1=TR, 2=BR, 3=BL; edges: 0=top, 1=right, 2=bottom, 3=left)
const MS_SEGMENTS = [
  [],                       // 0
  [[3, 0]],                 // 1: TL
  [[0, 1]],                 // 2: TR
  [[3, 1]],                 // 3: TL, TR
  [[1, 2]],                 // 4: BR
  [[3, 0], [1, 2]],         // 5: saddle TL, BR
  [[0, 2]],                 // 6: TR, BR
  [[3, 2]],                 // 7: TL, TR, BR
  [[2, 3]],                 // 8: BL
  [[2, 0]],                 // 9: TL, BL
  [[0, 1], [2, 3]],         // 10: saddle TR, BL
  [[2, 1]],                 // 11: TL, TR, BL
  [[1, 3]],                 // 12: BR, BL
  [[1, 0]],                 // 13: TL, BR, BL
  [[0, 3]],                 // 14: TR, BR, BL
  [],                       // 15: all solid
];

/**
 * Chunked 3D extruded Marching Squares tunnel-wall geometry replacing stacked flat depth slices.
 * Rebuilds only dirty chunks when ants excavate cells.
 */
export class TunnelWallMesh {
  constructor(terrainMaps, microTextures) {
    this.terrainMaps = terrainMaps;
    this.group = new THREE.Group();
    this.gridW = terrainMaps.gridW;
    this.gridH = terrainMaps.gridH;
    this.chunksX = Math.ceil(this.gridW / CHUNK_W);
    this.chunksY = Math.ceil(this.gridH / CHUNK_H);
    this.chunks = new Array(this.chunksX * this.chunksY).fill(null);
    this._tmpCol = new THREE.Color();

    this.material = applySoilMicroDetail(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.94,
        metalness: 0.0,
      }),
      {
        microTextures,
        tileScale: 1 / 16,
        detailStrength: 0.56,
        normalStrength: 0.52,
        sparkleStrength: 0.36,
        cacheTag: 'tunnel_wall',
      }
    );
  }

  _isSolid(gx, gy) {
    if (gx < 0 || gx >= this.gridW || gy >= this.gridH) return 1;
    if (gy < 0) return 0;
    return this.terrainMaps.soilType[gy * this.gridW + gx] !== SOIL_AIR ? 1 : 0;
  }

  /**
   * 5x5 separable Gaussian smoothed occupancy matching 3-pass alpha blur in terrain-maps.js.
   * Produces silky C1-smooth carved tunnel curves while staying watertight across chunk seams.
   */
  _smoothedOcc(gx, gy) {
    let sum = 0;
    for (let dy = -2; dy <= 2; dy++) {
      const wy = GAUSS_W[dy + 2];
      for (let dx = -2; dx <= 2; dx++) {
        sum += this._isSolid(gx + dx, gy + dy) * GAUSS_W[dx + 2] * wy;
      }
    }
    return sum / 256;
  }

  _sampleNearestSolidColor(gx, gy, outRGB) {
    const w = this.gridW;
    const h = this.gridH;
    const soilType = this.terrainMaps.soilType;
    const soilVariant = this.terrainMaps.soilVariant;
    let sumR = 0, sumG = 0, sumB = 0, cnt = 0;

    for (let dy = -1; dy <= 1; dy++) {
      const sy = Math.max(0, Math.min(h - 1, gy + dy));
      for (let dx = -1; dx <= 1; dx++) {
        const sx = Math.max(0, Math.min(w - 1, gx + dx));
        const t = soilType[sy * w + sx];
        if (t === SOIL_AIR) continue;
        const v = soilVariant[sy * w + sx];
        let r, g, b;
        if (t === SOIL_GRAVEL) {
          const base = 92 + (v / 255) * 48;
          r = base * 1.02; g = base * 0.96; b = base * 0.89;
        } else if (t === SOIL_STONE) {
          const huePick = v % 3;
          const base = 92 + (v / 255) * 62;
          r = base * (huePick === 0 ? 1.10 : huePick === 1 ? 1.02 : 0.94);
          g = base * (huePick === 0 ? 0.98 : huePick === 1 ? 0.98 : 0.93);
          b = base * (huePick === 0 ? 0.85 : huePick === 1 ? 0.91 : 0.92);
        } else {
          [r, g, b] = variantBaseRGB(v);
        }
        sumR += r; sumG += g; sumB += b;
        cnt++;
      }
    }

    let r = 180, g = 145, b = 102;
    if (cnt > 0) {
      r = sumR / cnt;
      g = sumG / cnt;
      b = sumB / cnt;
    }

    const fx = Math.min(this.terrainMaps.fieldW - 1, Math.max(0, gx >> 2));
    const fy = Math.min(this.terrainMaps.fieldH - 1, Math.max(0, gy >> 2));
    const m = this.terrainMaps.moisture[fy * this.terrainMaps.fieldW + fx] / 255;
    const wetDark = 1.0 - clamp01((m - 0.1) * 0.54);

    outRGB[0] = clampByte(r * wetDark) / 255;
    outRGB[1] = clampByte(g * wetDark) / 255;
    outRGB[2] = clampByte(b * wetDark) / 255;
  }

  _buildChunk(cx, cy) {
    const gxStart = Math.max(1, cx * CHUNK_W);
    const gxEnd = Math.min(this.gridW - 2, (cx + 1) * CHUNK_W);
    const gyStart = Math.max(0, cy * CHUNK_H);
    const gyEnd = Math.min(this.gridH - 2, (cy + 1) * CHUNK_H);

    // Local padded corner occupancy array
    const lw = gxEnd - gxStart + 2;
    const lh = gyEnd - gyStart + 2;
    const occ = new Float32Array(lw * lh);
    for (let ly = 0; ly < lh; ly++) {
      const gy = gyStart + ly;
      for (let lx = 0; lx < lw; lx++) {
        occ[ly * lw + lx] = this._smoothedOcc(gxStart + lx, gy);
      }
    }

    const positions = [];
    const colors = [];
    const indices = [];
    const rgb = [0, 0, 0];
    const tmpCol = this._tmpCol;
    const sliceCount = Z_SLICES.length;
    const iso = 0.5;
    const surfaceGy = this.terrainMaps.surfaceGy;

    const interp = (a, b) => {
      const d = b - a;
      if (Math.abs(d) < 1e-5) return 0.5;
      return clamp01((iso - a) / d);
    };

    const emitVertex = (gxF, gyF, sIdx, nxW, nyW, baseRGB, shadeY) => {
      const wx0 = (gxF + 0.5) * 0.5 - HALF_W;
      const wy0 = HALF_H - (gyF + 0.5) * 0.5;
      const wz = Z_SLICES[sIdx];

      // Subtle mandibular concavity + softer deterministic 3D mineral lumpiness tapered cleanly at front slab
      const innerWeight = sIdx === 0 ? 0.0 : sIdx === sliceCount - 1 ? 0.35 : 1.0;
      const lump = (smoothNoise3(wx0 * 0.65, wy0 * 0.65, wz * 0.55) - 0.5) * 0.16 * innerWeight;
      const offset = Z_CONCAVITY[sIdx] + lump;
      const wx = wx0 + nxW * offset;
      const wy = wy0 + nyW * offset;

      positions.push(wx, wy, wz);
      const ao = Z_DEPTH_AO[sIdx] * shadeY;
      tmpCol.setRGB(
        clamp01(baseRGB[0] * ao),
        clamp01(baseRGB[1] * ao),
        clamp01(baseRGB[2] * ao),
        THREE.SRGBColorSpace
      );
      colors.push(tmpCol.r, tmpCol.g, tmpCol.b);
    };

    for (let ly = 0; ly < lh - 1; ly++) {
      const gy = gyStart + ly;
      for (let lx = 0; lx < lw - 1; lx++) {
        const gx = gxStart + lx;

        const v0 = occ[ly * lw + lx];         // TL
        const v1 = occ[ly * lw + lx + 1];     // TR
        const v2 = occ[(ly + 1) * lw + lx + 1]; // BR
        const v3 = occ[(ly + 1) * lw + lx];   // BL

        let mask = 0;
        if (v0 >= iso) mask |= 1;
        if (v1 >= iso) mask |= 2;
        if (v2 >= iso) mask |= 4;
        if (v3 >= iso) mask |= 8;
        if (mask === 0 || mask === 15) continue;

        let segs = MS_SEGMENTS[mask];
        if (mask === 5 || mask === 10) {
          const avg = (v0 + v1 + v2 + v3) * 0.25;
          if (mask === 5 && avg < iso) segs = [[3, 2], [0, 1]];
          else if (mask === 10 && avg < iso) segs = [[0, 3], [2, 1]];
        }

        // Grid-space solid->air gradient in world XY (+X right, +Y up since gy grows downward)
        const dOccX = (v1 + v2) - (v0 + v3);
        const dOccY = (v3 + v2) - (v0 + v1);
        const airGradX = -dOccX;
        const airGradY = dOccY; // world +Y is -gy
        const gLen = Math.hypot(airGradX, airGradY) || 1;
        const nxW = airGradX / gLen;
        const nyW = airGradY / gLen;

        const edgePt = (e) => {
          if (e === 0) return [gx + interp(v0, v1), gy];
          if (e === 1) return [gx + 1, gy + interp(v1, v2)];
          if (e === 2) return [gx + interp(v3, v2), gy + 1];
          return [gx, gy + interp(v0, v3)];
        };

        this._sampleNearestSolidColor(gx, gy, rgb);
        const shadeY = nyW < -0.15 ? 0.78 : nyW > 0.25 ? 1.04 : 0.94;

        for (let s = 0; s < segs.length; s++) {
          let p0 = edgePt(segs[s][0]);
          let p1 = edgePt(segs[s][1]);

          const midGx = Math.max(0, Math.min(this.gridW - 1, Math.round((p0[0] + p1[0]) * 0.5)));
          const midGy = (p0[1] + p1[1]) * 0.5;
          // Sky-cap exclusion: skip flat open-sky top ground edge, keep shaft throats & overhangs
          if (midGy <= surfaceGy[midGx] + 1.0 && nyW > 0.60) continue;

          // Guarantee outward winding into air cavity:
          // Vector along segment in world XY = (dx, dy) where dy = -(p1.y - p0.y).
          // Along depth sweep A0(front) -> B0(back): dZ = (0, 0, -1).
          // Cross((p1 - p0), (0, 0, -1)) = (-dy, +dx, 0).
          const dx = (p1[0] - p0[0]) * 0.5;
          const dy = -(p1[1] - p0[1]) * 0.5;
          if (dx * dx + dy * dy < 1e-6) continue;
          const outDot = (-dy) * airGradX + dx * airGradY;
          if (outDot < 0) {
            const tmp = p0;
            p0 = p1;
            p1 = tmp;
          }

          const baseIdx = positions.length / 3;
          for (let si = 0; si < sliceCount; si++) {
            emitVertex(p0[0], p0[1], si, nxW, nyW, rgb, shadeY);
            emitVertex(p1[0], p1[1], si, nxW, nyW, rgb, shadeY);
          }
          for (let si = 0; si < sliceCount - 1; si++) {
            const a0 = baseIdx + si * 2;
            const a1 = a0 + 1;
            const b0 = a0 + 2;
            const b1 = a0 + 3;
            indices.push(a0, a1, b0);
            indices.push(a1, b1, b0);
          }
        }
      }
    }

    const chunkIdx = cy * this.chunksX + cx;
    const existing = this.chunks[chunkIdx];
    if (positions.length === 0) {
      if (existing) {
        this.group.remove(existing);
        existing.geometry.dispose();
        this.chunks[chunkIdx] = null;
      }
      return;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    this._smoothSharedNormals(geo);

    if (existing) {
      existing.geometry.dispose();
      existing.geometry = geo;
    } else {
      const mesh = new THREE.Mesh(geo, this.material);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.group.add(mesh);
      this.chunks[chunkIdx] = mesh;
    }
  }

  /**
   * Averages normals across shared quantized (x,y,z) vertices so carved walls shade smoothly.
   */
  _smoothSharedNormals(geo) {
    const pos = geo.attributes.position;
    const norm = geo.attributes.normal;
    const accum = new Map();
    const count = pos.count;
    const keys = new Array(count);

    for (let i = 0; i < count; i++) {
      const key = `${Math.round(pos.getX(i) * 200)},${Math.round(pos.getY(i) * 200)},${Math.round(pos.getZ(i) * 200)}`;
      keys[i] = key;
      let acc = accum.get(key);
      if (!acc) {
        acc = [0, 0, 0];
        accum.set(key, acc);
      }
      acc[0] += norm.getX(i);
      acc[1] += norm.getY(i);
      acc[2] += norm.getZ(i);
    }

    for (let i = 0; i < count; i++) {
      const acc = accum.get(keys[i]);
      const len = Math.hypot(acc[0], acc[1], acc[2]) || 1;
      norm.setXYZ(i, acc[0] / len, acc[1] / len, acc[2] / len);
    }
    norm.needsUpdate = true;
  }

  rebuildAll() {
    for (let cy = 0; cy < this.chunksY; cy++) {
      for (let cx = 0; cx < this.chunksX; cx++) {
        this._buildChunk(cx, cy);
      }
    }
  }

  updateDirtyRange(dirtyRange) {
    if (!dirtyRange) return;
    const minGx = Math.max(0, dirtyRange.gx0 - 2);
    const maxGx = Math.min(this.gridW - 1, dirtyRange.gx1 + 2);
    const minGy = Math.max(0, dirtyRange.gy0 - 2);
    const maxGy = Math.min(this.gridH - 1, dirtyRange.gy1 + 2);

    const cx0 = Math.floor(minGx / CHUNK_W);
    const cx1 = Math.floor(maxGx / CHUNK_W);
    const cy0 = Math.floor(minGy / CHUNK_H);
    const cy1 = Math.floor(maxGy / CHUNK_H);

    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        this._buildChunk(cx, cy);
      }
    }
  }

  dispose() {
    for (let i = 0; i < this.chunks.length; i++) {
      const m = this.chunks[i];
      if (m) {
        this.group.remove(m);
        m.geometry.dispose();
        this.chunks[i] = null;
      }
    }
    this.material.dispose();
  }
}
