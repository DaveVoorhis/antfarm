import * as THREE from './vendor/three.module.js';
import { VARIANT_RGB_LUT } from './textures.js';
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

// 7-ring silky organic cavity depth profile (front tucked +5.39 -> back flush -5.60)
const Z_SLICES = [5.39, 4.1, 2.2, 0.0, -2.2, -4.1, -5.60];
const Z_DEPTH_AO = [0.96, 0.91, 0.85, 0.78, 0.70, 0.62, 0.54];
const Z_SKY_AO = [0.98, 1.00, 1.01, 1.01, 1.00, 0.98, 0.95];
const Z_CONCAVITY = [-0.08, -0.05, -0.02, 0.0, -0.02, -0.05, -0.06];
const GAUSS_W = [1, 4, 6, 4, 1];

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep01(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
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
    if (gy < 0) return 0;
    if (gy >= this.gridH) return 1;
    const cx = gx < 0 ? 0 : gx >= this.gridW ? this.gridW - 1 : gx;
    return this.terrainMaps.soilType[gy * this.gridW + cx] !== SOIL_AIR ? 1 : 0;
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

  /**
   * Continuous distance-weighted vertex color sampling so adjacent cells and chunks
   * share identical vertex colors with zero 0.5mm banding.
   */
  _sampleColorAt(gxF, gyF, outRGB) {
    const w = this.gridW;
    const h = this.gridH;
    const soilType = this.terrainMaps.soilType;
    const soilVariant = this.terrainMaps.soilVariant;
    const y0 = Math.floor(gyF) - 1;
    const y1 = y0 + 3;
    const x0 = Math.floor(gxF) - 1;
    const x1 = x0 + 3;
    let sumR = 0, sumG = 0, sumB = 0, wSum = 0;

    for (let iy = y0; iy <= y1; iy++) {
      if (iy < 0 || iy >= h) continue;
      const row = iy * w;
      for (let ix = x0; ix <= x1; ix++) {
        if (ix < 0 || ix >= w) continue;
        const wt = Math.max(0, 1.65 - Math.hypot(ix - gxF, iy - gyF));
        if (wt <= 0) continue;
        const t = soilType[row + ix];
        if (t === SOIL_AIR) continue;
        const v = soilVariant[row + ix];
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
          const vo = v * 3;
          r = VARIANT_RGB_LUT[vo];
          g = VARIANT_RGB_LUT[vo + 1];
          b = VARIANT_RGB_LUT[vo + 2];
        }
        sumR += r * wt;
        sumG += g * wt;
        sumB += b * wt;
        wSum += wt;
      }
    }

    let r = 180, g = 145, b = 102;
    if (wSum > 0) {
      r = sumR / wSum;
      g = sumG / wSum;
      b = sumB / wSum;
    } else {
      // Fallback: nearest solid cell in a wider 5x5 neighborhood
      let bestD = Infinity;
      const fy0 = Math.max(0, Math.floor(gyF) - 2);
      const fy1 = Math.min(h - 1, Math.floor(gyF) + 3);
      const fx0 = Math.max(0, Math.floor(gxF) - 2);
      const fx1 = Math.min(w - 1, Math.floor(gxF) + 3);
      for (let iy = fy0; iy <= fy1; iy++) {
        const row = iy * w;
        for (let ix = fx0; ix <= fx1; ix++) {
          const t = soilType[row + ix];
          if (t === SOIL_AIR) continue;
          const d = Math.hypot(ix - gxF, iy - gyF);
          if (d < bestD) {
            bestD = d;
            const v = soilVariant[row + ix];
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
              const vo = v * 3;
              r = VARIANT_RGB_LUT[vo];
              g = VARIANT_RGB_LUT[vo + 1];
              b = VARIANT_RGB_LUT[vo + 2];
            }
          }
        }
      }
    }

    const fieldW = this.terrainMaps.fieldW;
    const fieldH = this.terrainMaps.fieldH;
    const moisture = this.terrainMaps.moisture;
    const ffx = Math.max(0, Math.min(fieldW - 1.001, gxF * 0.25 - 0.5));
    const ffy = Math.max(0, Math.min(fieldH - 1.001, gyF * 0.25 - 0.5));
    const fx0 = Math.floor(ffx);
    const fy0 = Math.floor(ffy);
    const fx1 = Math.min(fieldW - 1, fx0 + 1);
    const fy1 = Math.min(fieldH - 1, fy0 + 1);
    const tx = ffx - fx0;
    const ty = ffy - fy0;
    const m00 = moisture[fy0 * fieldW + fx0];
    const m10 = moisture[fy0 * fieldW + fx1];
    const m01 = moisture[fy1 * fieldW + fx0];
    const m11 = moisture[fy1 * fieldW + fx1];
    const m = ((m00 * (1 - tx) + m10 * tx) * (1 - ty) + (m01 * (1 - tx) + m11 * tx) * ty) / 255;
    const wetDark = 1.0 - clamp01((m - 0.1) * 0.54);

    outRGB[0] = clampByte(r * wetDark) / 255;
    outRGB[1] = clampByte(g * wetDark) / 255;
    outRGB[2] = clampByte(b * wetDark) / 255;
  }

  _buildChunk(cx, cy) {
    // Non-overlapping owned cell ranges covering gx ∈ [-1, gridW - 1], gy ∈ [0, gridH - 2]
    const gxStart = cx === 0 ? -1 : cx * CHUNK_W;
    const gxEnd = cx === this.chunksX - 1 ? this.gridW : (cx + 1) * CHUNK_W;
    const gyStart = cy * CHUNK_H;
    const gyEnd = Math.min(this.gridH - 1, (cy + 1) * CHUNK_H);

    // 1-cell halo around owned cells for seamless cross-chunk normal averaging
    const loopGx0 = gxStart - 1;
    const loopGx1 = gxEnd; // inclusive
    const loopGy0 = Math.max(0, gyStart - 1);
    const loopGy1 = Math.min(this.gridH - 2, gyEnd); // inclusive

    // Padded corner occupancy covering [loopGx0 - 1 .. loopGx1 + 2] x [loopGy0 - 1 .. loopGy1 + 2]
    const occX0 = loopGx0 - 1;
    const occX1 = loopGx1 + 2;
    const occY0 = loopGy0 - 1;
    const occY1 = loopGy1 + 2;
    const lw = occX1 - occX0 + 1;
    const lh = occY1 - occY0 + 1;

    // Fast uniform-solid / uniform-air skip including the 2-cell Gaussian filter apron
    const soilType = this.terrainMaps.soilType;
    const gW = this.gridW;
    const gH = this.gridH;
    const chkY0 = occY0 - 2;
    const chkY1 = occY1 + 2;
    const chkX0 = occX0 - 2;
    const chkX1 = occX1 + 2;
    const firstSolid = chkY0 < 0 ? 0 : chkY0 >= gH ? 1 : soilType[chkY0 * gW + Math.max(0, Math.min(gW - 1, chkX0))] !== SOIL_AIR ? 1 : 0;
    let uniform = true;
    for (let gy = chkY0; gy <= chkY1 && uniform; gy++) {
      if (gy < 0) {
        if (firstSolid !== 0) uniform = false;
        continue;
      }
      if (gy >= gH) {
        if (firstSolid !== 1) uniform = false;
        continue;
      }
      const row = gy * gW;
      for (let gx = chkX0; gx <= chkX1; gx++) {
        const cx = gx < 0 ? 0 : gx >= gW ? gW - 1 : gx;
        const s = soilType[row + cx] !== SOIL_AIR ? 1 : 0;
        if (s !== firstSolid) {
          uniform = false;
          break;
        }
      }
    }
    if (uniform) {
      const chunkIdx = cy * this.chunksX + cx;
      const existing = this.chunks[chunkIdx];
      if (existing) {
        this.group.remove(existing);
        existing.geometry.dispose();
        this.chunks[chunkIdx] = null;
      }
      return;
    }

    // Separable 2-pass 5x5 Gaussian smoothed occupancy
    const hRows = lh + 4;
    const horiz = new Float32Array(lw * hRows);
    for (let hy = 0; hy < hRows; hy++) {
      const gy = occY0 - 2 + hy;
      const hRow = hy * lw;
      if (gy < 0) {
        horiz.fill(0, hRow, hRow + lw);
      } else if (gy >= gH) {
        horiz.fill(16, hRow, hRow + lw);
      } else {
        const sRow = gy * gW;
        for (let lx = 0; lx < lw; lx++) {
          const gx = occX0 + lx;
          let sum = 0;
          for (let dx = -2; dx <= 2; dx++) {
            const nx = gx + dx;
            const cxN = nx < 0 ? 0 : nx >= gW ? gW - 1 : nx;
            if (soilType[sRow + cxN] !== SOIL_AIR) sum += GAUSS_W[dx + 2];
          }
          horiz[hRow + lx] = sum;
        }
      }
    }
    const occ = new Float32Array(lw * lh);
    for (let ly = 0; ly < lh; ly++) {
      const outRow = ly * lw;
      const r0 = ly * lw;
      const r1 = r0 + lw;
      const r2 = r1 + lw;
      const r3 = r2 + lw;
      const r4 = r3 + lw;
      for (let lx = 0; lx < lw; lx++) {
        occ[outRow + lx] = (
          horiz[r0 + lx] +
          horiz[r1 + lx] * 4 +
          horiz[r2 + lx] * 6 +
          horiz[r3 + lx] * 4 +
          horiz[r4 + lx]
        ) / 256;
      }
    }

    const occAt = (gx, gy) => occ[(gy - occY0) * lw + (gx - occX0)];
    const sampleOcc = (gxF, gyF) => {
      const cxF = Math.max(occX0, Math.min(occX1 - 0.0001, gxF));
      const cyF = Math.max(occY0, Math.min(occY1 - 0.0001, gyF));
      const ix = Math.floor(cxF);
      const iy = Math.floor(cyF);
      const tx = cxF - ix;
      const ty = cyF - iy;
      const lx = ix - occX0;
      const ly = iy - occY0;
      const row0 = ly * lw + lx;
      const row1 = row0 + lw;
      const top = occ[row0] * (1 - tx) + occ[row0 + 1] * tx;
      const bot = occ[row1] * (1 - tx) + occ[row1 + 1] * tx;
      return top * (1 - ty) + bot * ty;
    };

    const sampleVertexNormal2D = (gxF, gyF, outN) => {
      const eps = 0.5;
      const dOccX = sampleOcc(gxF + eps, gyF) - sampleOcc(gxF - eps, gyF);
      const dOccY = sampleOcc(gxF, gyF + eps) - sampleOcc(gxF, gyF - eps);
      const agx = -dOccX;
      const agy = dOccY; // world +Y is -gy
      const len = Math.hypot(agx, agy);
      if (len < 1e-6) {
        outN[0] = 0;
        outN[1] = 1;
      } else {
        outN[0] = agx / len;
        outN[1] = agy / len;
      }
    };

    const positions = [];
    const colors = [];
    const indices = [];
    const vertexKeys = [];
    const normalAccum = new Map();
    const rgb0 = [0, 0, 0];
    const rgb1 = [0, 0, 0];
    const n0 = [0, 1];
    const n1 = [0, 1];
    const tmpCol = this._tmpCol;
    const sliceCount = Z_SLICES.length;
    const iso = 0.5;
    const surfaceGy = this.terrainMaps.surfaceGy;
    const ring0 = new Float32Array(sliceCount * 3);
    const ring1 = new Float32Array(sliceCount * 3);

    const interp = (a, b) => {
      const d = b - a;
      if (Math.abs(d) < 1e-5) return 0.5;
      return clamp01((iso - a) / d);
    };

    const computeRingPositions = (gxF, gyF, nxW, nyW, outCoords) => {
      const wx0 = (gxF + 0.5) * 0.5 - HALF_W;
      const wy0 = HALF_H - (gyF + 0.5) * 0.5;
      for (let sIdx = 0; sIdx < sliceCount; sIdx++) {
        const wz = Z_SLICES[sIdx];
        const innerWeight = sIdx === 0 ? 0.0 : sIdx === sliceCount - 1 ? 0.35 : 1.0;
        const lump = (smoothNoise3(wx0 * 0.65, wy0 * 0.65, wz * 0.55) - 0.5) * 0.16 * innerWeight;
        const offset = Z_CONCAVITY[sIdx] + lump;
        const wx = Math.max(-HALF_W, Math.min(HALF_W, wx0 + nxW * offset));
        const wy = wy0 + nyW * offset;
        const o = sIdx * 3;
        outCoords[o] = wx;
        outCoords[o + 1] = wy;
        outCoords[o + 2] = wz;
      }
    };

    const keyOf = (x, y, z) =>
      (Math.round(x * 200) + 65536) * 536870912 +
      (Math.round(y * 200) + 65536) * 4096 +
      (Math.round(z * 200) + 2048);

    const addNormal = (key, nx, ny, nz) => {
      let acc = normalAccum.get(key);
      if (!acc) {
        acc = [0, 0, 0];
        normalAccum.set(key, acc);
      }
      acc[0] += nx;
      acc[1] += ny;
      acc[2] += nz;
    };

    const accumTri = (cA, iA, kA, cB, iB, kB, cC, iC, kC) => {
      const ax = cA[iA], ay = cA[iA + 1], az = cA[iA + 2];
      const e1x = cB[iB] - ax, e1y = cB[iB + 1] - ay, e1z = cB[iB + 2] - az;
      const e2x = cC[iC] - ax, e2y = cC[iC + 1] - ay, e2z = cC[iC + 2] - az;
      const fnx = e1y * e2z - e1z * e2y;
      const fny = e1z * e2x - e1x * e2z;
      const fnz = e1x * e2y - e1y * e2x;
      addNormal(kA, fnx, fny, fnz);
      addNormal(kB, fnx, fny, fnz);
      addNormal(kC, fnx, fny, fnz);
    };

    const sampleEndpointShade = (gxF, gyF, nyW, outShade) => {
      const sxF = Math.max(0, Math.min(this.gridW - 1, gxF));
      const s0 = Math.floor(sxF);
      const s1 = Math.min(this.gridW - 1, s0 + 1);
      const st = sxF - s0;
      const surfGyF = surfaceGy[s0] * (1 - st) + surfaceGy[s1] * st;
      const depthCells = (gyF + 0.5) - surfGyF;
      outShade[0] = (1.0 - smoothstep01(0.6, 5.0, depthCells)) * smoothstep01(-0.1, 0.45, nyW);
      outShade[1] = 0.78 + smoothstep01(-0.35, 0.45, nyW) * 0.26;
    };
    const sh0 = [0, 1];
    const sh1 = [0, 1];

    for (let gy = loopGy0; gy <= loopGy1; gy++) {
      for (let gx = loopGx0; gx <= loopGx1; gx++) {
        const v0 = occAt(gx, gy);         // TL
        const v1 = occAt(gx + 1, gy);     // TR
        const v2 = occAt(gx + 1, gy + 1); // BR
        const v3 = occAt(gx, gy + 1);     // BL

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

        const edgePt = (e) => {
          if (e === 0) return [gx + interp(v0, v1), gy];
          if (e === 1) return [gx + 1, gy + interp(v1, v2)];
          if (e === 2) return [gx + interp(v3, v2), gy + 1];
          return [gx, gy + interp(v0, v3)];
        };

        const owned = gx >= gxStart && gx < gxEnd && gy >= gyStart && gy < gyEnd;

        for (let s = 0; s < segs.length; s++) {
          let p0 = edgePt(segs[s][0]);
          let p1 = edgePt(segs[s][1]);

          // Guarantee outward winding into air cavity:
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

          sampleVertexNormal2D(p0[0], p0[1], n0);
          sampleVertexNormal2D(p1[0], p1[1], n1);
          computeRingPositions(p0[0], p0[1], n0[0], n0[1], ring0);
          computeRingPositions(p1[0], p1[1], n1[0], n1[1], ring1);

          const keys0 = new Array(sliceCount);
          const keys1 = new Array(sliceCount);
          for (let si = 0; si < sliceCount; si++) {
            const o = si * 3;
            keys0[si] = keyOf(ring0[o], ring0[o + 1], ring0[o + 2]);
            keys1[si] = keyOf(ring1[o], ring1[o + 1], ring1[o + 2]);
          }

          for (let si = 0; si < sliceCount - 1; si++) {
            const iA = si * 3;
            const iB = (si + 1) * 3;
            accumTri(ring0, iA, keys0[si], ring1, iA, keys1[si], ring0, iB, keys0[si + 1]);
            accumTri(ring1, iA, keys1[si], ring1, iB, keys1[si + 1], ring0, iB, keys0[si + 1]);
          }

          if (!owned) continue;

          this._sampleColorAt(p0[0], p0[1], rgb0);
          this._sampleColorAt(p1[0], p1[1], rgb1);
          sampleEndpointShade(p0[0], p0[1], n0[1], sh0);
          sampleEndpointShade(p1[0], p1[1], n1[1], sh1);

          const baseIdx = positions.length / 3;
          for (let si = 0; si < sliceCount; si++) {
            const o = si * 3;
            positions.push(ring0[o], ring0[o + 1], ring0[o + 2]);
            vertexKeys.push(keys0[si]);
            const sliceAO0 = Z_DEPTH_AO[si] + (Z_SKY_AO[si] - Z_DEPTH_AO[si]) * sh0[0];
            const ao0 = sliceAO0 * sh0[1];
            tmpCol.setRGB(
              clamp01(rgb0[0] * ao0),
              clamp01(rgb0[1] * ao0),
              clamp01(rgb0[2] * ao0),
              THREE.SRGBColorSpace
            );
            colors.push(tmpCol.r, tmpCol.g, tmpCol.b);

            positions.push(ring1[o], ring1[o + 1], ring1[o + 2]);
            vertexKeys.push(keys1[si]);
            const sliceAO1 = Z_DEPTH_AO[si] + (Z_SKY_AO[si] - Z_DEPTH_AO[si]) * sh1[0];
            const ao1 = sliceAO1 * sh1[1];
            tmpCol.setRGB(
              clamp01(rgb1[0] * ao1),
              clamp01(rgb1[1] * ao1),
              clamp01(rgb1[2] * ao1),
              THREE.SRGBColorSpace
            );
            colors.push(tmpCol.r, tmpCol.g, tmpCol.b);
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

    const vCount = vertexKeys.length;
    const normals = new Float32Array(vCount * 3);
    for (let i = 0; i < vCount; i++) {
      const acc = normalAccum.get(vertexKeys[i]);
      const o = i * 3;
      if (acc) {
        const len = Math.hypot(acc[0], acc[1], acc[2]) || 1;
        normals[o] = acc[0] / len;
        normals[o + 1] = acc[1] / len;
        normals[o + 2] = acc[2] / len;
      } else {
        normals[o + 1] = 1;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geo.setIndex(indices);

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

  rebuildAll() {
    for (let cy = 0; cy < this.chunksY; cy++) {
      for (let cx = 0; cx < this.chunksX; cx++) {
        this._buildChunk(cx, cy);
      }
    }
  }

  updateDirtyRange(dirtyRange) {
    if (!dirtyRange) return;
    const minGx = Math.max(-1, dirtyRange.gx0 - 3);
    const maxGx = Math.min(this.gridW - 1, dirtyRange.gx1 + 3);
    const minGy = Math.max(0, dirtyRange.gy0 - 3);
    const maxGy = Math.min(this.gridH - 2, dirtyRange.gy1 + 3);

    const cx0 = Math.max(0, Math.floor(minGx / CHUNK_W));
    const cx1 = Math.min(this.chunksX - 1, Math.floor(maxGx / CHUNK_W));
    const cy0 = Math.max(0, Math.floor(minGy / CHUNK_H));
    const cy1 = Math.min(this.chunksY - 1, Math.floor(maxGy / CHUNK_H));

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
