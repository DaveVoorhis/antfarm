import { TEX_W, TEX_H, generateMineralTextures, VARIANT_RGB_LUT } from './textures.js';

const SOIL = {
  AIR: 0,
  SAND: 1,
  LOAM: 2,
  CLAY: 3,
  GRAVEL: 4,
  STONE: 5,
  SPOIL: 6,
};

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// 5x5 Gaussian weights for silky smooth back-wall AO (eliminates discrete 0.5mm stripes)
const AO_W = [1, 4, 6, 4, 1];

function smoothstep01(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function writeNormalPixel(data, o, nx, ny, nz) {
  const len = Math.hypot(nx, ny, nz) || 1;
  data[o] = clampByte(((nx / len) * 0.5 + 0.5) * 255);
  data[o + 1] = clampByte(((ny / len) * 0.5 + 0.5) * 255);
  data[o + 2] = clampByte(((nz / len) * 0.5 + 0.5) * 255);
  data[o + 3] = 255;
}

/**
 * Maintains 5 synchronized 1280 x 840 PBR canvases updated incrementally per dirty rect:
 *   - frontAlbedoCanvas     (RGBA cutout: alpha=0 in sky AND carved tunnels/chambers)
 *   - frontNormalCanvas     (RGB tangent-space mineral, stone dome, pebble & beveled rim normals)
 *   - frontRoughnessCanvas  (grayscale G channel: dry matte sand ~0.93, wet sand ~0.34, stone ~0.61)
 *   - backAlbedoCanvas      (RGBA cutout: alpha=0 in sky, rich recessed wall + concave AO below surface)
 *   - backNormalCanvas      (RGB tangent-space recessed wall roughness normal map)
 */
export class TerrainMaps {
  constructor(gridW, gridH, fieldW, fieldH) {
    this.gridW = gridW;
    this.gridH = gridH;
    this.fieldW = fieldW;
    this.fieldH = fieldH;
    this.scaleX = TEX_W / gridW; // 2
    this.scaleY = TEX_H / gridH; // 2
    this.entranceX = 160;
    this.version = 0;

    this.soilType = new Uint8Array(gridW * gridH);
    this.soilVariant = new Uint8Array(gridW * gridH);
    this.moisture = new Uint8Array(fieldW * fieldH);
    this.rawSurfaceGy = new Int16Array(gridW);
    this.surfaceGy = new Int16Array(gridW);
    this.openMouthDip = new Float32Array(gridW);

    this.textures = generateMineralTextures();

    const makeCanvas = () => {
      const c = document.createElement('canvas');
      c.width = TEX_W;
      c.height = TEX_H;
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(TEX_W, TEX_H);
      return { canvas: c, ctx, img };
    };

    const fa = makeCanvas();
    const fn = makeCanvas();
    const fr = makeCanvas();
    const ba = makeCanvas();
    const bn = makeCanvas();

    this.frontAlbedoCanvas = fa.canvas;
    this._faCtx = fa.ctx;
    this._faImg = fa.img;

    this.frontNormalCanvas = fn.canvas;
    this._fnCtx = fn.ctx;
    this._fnImg = fn.img;

    this.frontRoughnessCanvas = fr.canvas;
    this._frCtx = fr.ctx;
    this._frImg = fr.img;

    this.backAlbedoCanvas = ba.canvas;
    this._baCtx = ba.ctx;
    this._baImg = ba.img;

    this.backNormalCanvas = bn.canvas;
    this._bnCtx = bn.ctx;
    this._bnImg = bn.img;
    this._alphaSrc = new Uint8Array(TEX_W * TEX_H);
    this._alphaDst = new Uint8Array(TEX_W * TEX_H);
    this._aoHoriz = new Float32Array((gridW + 2) * (gridH + 6));
    this._aoGrid = new Float32Array((gridW + 2) * (gridH + 2));
  }

  setEntranceX(entranceX) {
    if (Number.isFinite(entranceX)) {
      this.entranceX = entranceX;
    }
  }

  getSurfaceYMM(xMM) {
    const fx = Math.max(0, Math.min(this.gridW - 1, xMM * 2));
    const i0 = Math.floor(fx);
    const i1 = Math.min(this.gridW - 1, i0 + 1);
    const t = fx - i0;
    return (this.surfaceGy[i0] * (1 - t) + this.surfaceGy[i1] * t) / 2;
  }

  loadBinary(buffer) {
    const u8 = new Uint8Array(buffer);
    const cellCount = this.gridW * this.gridH;
    const fieldCount = this.fieldW * this.fieldH;
    if (u8.length < cellCount * 2 + fieldCount) {
      throw new Error(`Unexpected terrain buffer size: ${u8.length}`);
    }
    this.soilType.set(u8.subarray(0, cellCount));
    this.soilVariant.set(u8.subarray(cellCount, cellCount * 2));
    this.moisture.set(u8.subarray(cellCount * 2, cellCount * 2 + fieldCount));
    this._recomputeSurfaceProfile();
    this.fullRender();
  }

  updateOverlays(_trailBytes, moistureBytes) {
    if (!moistureBytes) return false;
    let deltaSum = 0;
    for (let i = 0; i < moistureBytes.length; i += 8) {
      deltaSum += Math.abs(moistureBytes[i] - this.moisture[i]);
    }
    this.moisture.set(moistureBytes);
    if (deltaSum > 30) {
      this.fullRender();
      return true;
    }
    return false;
  }

  _recomputeSurfaceColumn(gx) {
    const w = this.gridW;
    let gy = 0;
    for (; gy < this.gridH; gy++) {
      if (this.soilType[gy * w + gx] !== SOIL.AIR) break;
    }
    this.rawSurfaceGy[gx] = gy;
    this.surfaceGy[gx] = gy;
  }

  _findNaturalSurfaceGy(gx) {
    const w = this.gridW;
    const cx = Math.max(0, Math.min(w - 1, gx));
    for (let gy = 0; gy < this.gridH; gy++) {
      const t = this.soilType[gy * w + cx];
      if (t !== SOIL.AIR && t !== SOIL.SPOIL) return gy;
    }
    return this.gridH;
  }

  _bridgeEntranceMouth() {
    const entGx = Math.round(this.entranceX * 2);
    const scanStart = Math.max(2, entGx - 28);
    const scanEnd = Math.min(this.gridW - 3, entGx + 28);
    const prevLen = scanEnd - scanStart + 1;
    const prevSurf = new Int16Array(prevLen);
    const prevDip = new Float32Array(prevLen);
    for (let gx = scanStart; gx <= scanEnd; gx++) {
      const i = gx - scanStart;
      prevSurf[i] = this.surfaceGy[gx];
      prevDip[i] = this.openMouthDip[gx];
      this.surfaceGy[gx] = this.rawSurfaceGy[gx];
      this.openMouthDip[gx] = 0;
    }

    const medianOf = (arr) => {
      arr.sort((a, b) => a - b);
      const mid = arr.length >> 1;
      return arr.length % 2 === 1 ? arr[mid] : Math.round((arr[mid - 1] + arr[mid]) * 0.5);
    };
    const leftSamples = [];
    for (let gx = Math.max(0, entGx - 26); gx <= Math.max(0, entGx - 12); gx++) {
      const ny = this._findNaturalSurfaceGy(gx);
      if (ny < this.gridH - 2) leftSamples.push(ny);
    }
    const rightSamples = [];
    for (let gx = Math.min(this.gridW - 1, entGx + 12); gx <= Math.min(this.gridW - 1, entGx + 26); gx++) {
      const ny = this._findNaturalSurfaceGy(gx);
      if (ny < this.gridH - 2) rightSamples.push(ny);
    }
    const leftRef = Math.max(0, entGx - 19);
    const rightRef = Math.min(this.gridW - 1, entGx + 19);
    const leftNat = leftSamples.length > 0 ? medianOf(leftSamples) : this.rawSurfaceGy[leftRef];
    const rightNat = rightSamples.length > 0 ? medianOf(rightSamples) : this.rawSurfaceGy[rightRef];
    const baseLineGy = (gx) => {
      const t = (gx - leftRef) / Math.max(1, rightRef - leftRef);
      return leftNat + (rightNat - leftNat) * Math.max(0, Math.min(1, t));
    };

    let gx = scanStart;
    while (gx <= scanEnd) {
      if (this.rawSurfaceGy[gx] > Math.round(baseLineGy(gx)) + 1) {
        const runL = gx;
        while (gx <= scanEnd && this.rawSurfaceGy[gx] > Math.round(baseLineGy(gx)) + 1) {
          gx++;
        }
        const runR = gx - 1;
        const lipL = Math.max(0, runL - 1);
        const lipR = Math.min(this.gridW - 1, runR + 1);
        const natL = this._findNaturalSurfaceGy(lipL);
        const natR = this._findNaturalSurfaceGy(lipR);
        const leftLipGy = Math.max(this.rawSurfaceGy[lipL], natL < this.gridH ? natL : Math.round(baseLineGy(lipL)));
        const rightLipGy = Math.max(this.rawSurfaceGy[lipR], natR < this.gridH ? natR : Math.round(baseLineGy(lipR)));

        for (let x = runL; x <= runR; x++) {
          const u = (x - lipL) / Math.max(1, lipR - lipL);
          const bridgeGy = Math.round(leftLipGy + (rightLipGy - leftLipGy) * u);
          if (this.rawSurfaceGy[x] > bridgeGy + 1) {
            this.surfaceGy[x] = bridgeGy;
            const depthFactor = Math.min(1, (this.rawSurfaceGy[x] - bridgeGy) / 4);
            this.openMouthDip[x] = Math.sin(u * Math.PI) * 0.75 * depthFactor;
          }
        }
      } else {
        gx++;
      }
    }

    let chMinGx = this.gridW;
    let chMaxGx = -1;
    let chMinGy = this.gridH;
    let chMaxGy = -1;
    for (let x = scanStart; x <= scanEnd; x++) {
      const i = x - scanStart;
      if (this.surfaceGy[x] !== prevSurf[i] || Math.abs(this.openMouthDip[x] - prevDip[i]) > 1e-4) {
        if (x < chMinGx) chMinGx = x;
        if (x > chMaxGx) chMaxGx = x;
        const lo = Math.min(this.surfaceGy[x], prevSurf[i]) - 2;
        const hi = Math.max(this.surfaceGy[x], prevSurf[i]) + 4;
        if (lo < chMinGy) chMinGy = lo;
        if (hi > chMaxGy) chMaxGy = hi;
      }
    }
    if (chMaxGx >= chMinGx) {
      return {
        gx0: chMinGx,
        gx1: chMaxGx,
        gy0: Math.max(0, chMinGy),
        gy1: Math.min(this.gridH - 1, chMaxGy),
      };
    }
    return null;
  }

  isOpenShaftAt(xMM) {
    const gx = Math.max(0, Math.min(this.gridW - 1, Math.round(xMM * 2)));
    const checkGy = Math.min(this.gridH - 1, this.surfaceGy[gx] + 2);
    return this.soilType[checkGy * this.gridW + gx] === SOIL.AIR;
  }

  _recomputeSurfaceProfile() {
    for (let gx = 0; gx < this.gridW; gx++) {
      this._recomputeSurfaceColumn(gx);
    }
    this._bridgeEntranceMouth();
  }

  updateDirtyCells(flatDiffs) {
    if (!flatDiffs || flatDiffs.length === 0) return null;
    let minGx = this.gridW;
    let maxGx = 0;
    let minGy = this.gridH;
    let maxGy = 0;

    for (let i = 0; i < flatDiffs.length; i += 3) {
      const idx = flatDiffs[i];
      const type = flatDiffs[i + 1];
      const variant = flatDiffs[i + 2];
      this.soilType[idx] = type;
      this.soilVariant[idx] = variant;

      const gx = idx % this.gridW;
      const gy = (idx - gx) / this.gridW;
      this._recomputeSurfaceColumn(gx);
      if (gx < minGx) minGx = gx;
      if (gx > maxGx) maxGx = gx;
      if (gy < minGy) minGy = gy;
      if (gy > maxGy) maxGy = gy;
    }
    const bridgeRange = this._bridgeEntranceMouth();
    if (bridgeRange) {
      if (bridgeRange.gx0 < minGx) minGx = bridgeRange.gx0;
      if (bridgeRange.gx1 > maxGx) maxGx = bridgeRange.gx1;
      if (bridgeRange.gy0 < minGy) minGy = bridgeRange.gy0;
      if (bridgeRange.gy1 > maxGy) maxGy = bridgeRange.gy1;
    }

    const pad = 6;
    const x0 = Math.max(0, minGx - pad);
    const y0 = Math.max(0, minGy - pad);
    const x1 = Math.min(this.gridW - 1, maxGx + pad);
    const y1 = Math.min(this.gridH - 1, maxGy + pad);
    this._renderRegion(x0, y0, x1, y1);
    this._smoothCutoutAlpha(x0, y0, x1, y1);

    const px = x0 * this.scaleX;
    const py = y0 * this.scaleY;
    const pw = (x1 - x0 + 1) * this.scaleX;
    const ph = (y1 - y0 + 1) * this.scaleY;
    this._faCtx.putImageData(this._faImg, 0, 0, px, py, pw, ph);
    this._fnCtx.putImageData(this._fnImg, 0, 0, px, py, pw, ph);
    this._frCtx.putImageData(this._frImg, 0, 0, px, py, pw, ph);
    this._baCtx.putImageData(this._baImg, 0, 0, px, py, pw, ph);
    this._bnCtx.putImageData(this._bnImg, 0, 0, px, py, pw, ph);
    this.version++;
    return { gx0: x0, gx1: x1, gy0: y0, gy1: y1 };
  }

  fullRender() {
    this._renderRegion(0, 0, this.gridW - 1, this.gridH - 1);
    this._smoothCutoutAlpha(0, 0, this.gridW - 1, this.gridH - 1);
    this._faCtx.putImageData(this._faImg, 0, 0);
    this._fnCtx.putImageData(this._fnImg, 0, 0);
    this._frCtx.putImageData(this._frImg, 0, 0);
    this._baCtx.putImageData(this._baImg, 0, 0);
    this._bnCtx.putImageData(this._bnImg, 0, 0);
    this.version++;
  }

  _smoothCutoutAlpha(gx0, gy0, gx1, gy1) {
    // 3 passes of edge-only 3x3 binomial alpha smoothing + granular boundary modulation
    // Rounds 0.5mm voxel sawtooths into silky organic sand curves matching TunnelWallMesh.
    const fa = this._faImg.data;
    const { microGrain } = this.textures;
    const px0 = Math.max(1, gx0 * this.scaleX);
    const py0 = Math.max(1, gy0 * this.scaleY);
    const px1 = Math.min(TEX_W - 2, gx1 * this.scaleX + 1);
    const py1 = Math.min(TEX_H - 2, gy1 * this.scaleY + 1);
    const w = px1 - px0 + 1;
    const h = py1 - py0 + 1;
    const size = w * h;
    if (!this._alphaSrc || this._alphaSrc.length < size) {
      this._alphaSrc = new Uint8Array(size);
      this._alphaDst = new Uint8Array(size);
    }
    let src = this._alphaSrc;
    let dst = this._alphaDst;

    for (let y = 0; y < h; y++) {
      const row = (py0 + y) * TEX_W;
      for (let x = 0; x < w; x++) {
        src[y * w + x] = fa[(row + px0 + x) * 4 + 3];
      }
    }

    for (let pass = 0; pass < 3; pass++) {
      dst.set(src);
      for (let y = 1; y < h - 1; y++) {
        const row = (py0 + y) * TEX_W;
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          const c = src[i];
          const l = src[i - 1];
          const r = src[i + 1];
          const u = src[i - w];
          const d = src[i + w];
          const nw = src[i - w - 1];
          const ne = src[i - w + 1];
          const sw = src[i + w - 1];
          const se = src[i + w + 1];
          if (c === l && c === r && c === u && c === d && c === nw && c === ne && c === sw && c === se) continue;
          const sum = c * 4 + (l + r + u + d) * 2 + nw + ne + sw + se;
          const avg = (sum / 16) | 0;
          dst[i] = avg;

          const o = (row + px0 + x) * 4;
          // Fill RGB of softened edge pixels from nearest solid neighbor (incl. diagonals)
          if (c === 0 && avg > 0) {
            let nb = -1;
            if (l > 0) nb = o - 4;
            else if (r > 0) nb = o + 4;
            else if (u > 0) nb = o - TEX_W * 4;
            else if (d > 0) nb = o + TEX_W * 4;
            else if (nw > 0) nb = o - TEX_W * 4 - 4;
            else if (ne > 0) nb = o - TEX_W * 4 + 4;
            else if (sw > 0) nb = o + TEX_W * 4 - 4;
            else if (se > 0) nb = o + TEX_W * 4 + 4;
            if (nb >= 0) {
              fa[o] = fa[nb];
              fa[o + 1] = fa[nb + 1];
              fa[o + 2] = fa[nb + 2];
            }
          }
        }
      }
      const tmp = src;
      src = dst;
      dst = tmp;
    }

    for (let y = 1; y < h - 1; y++) {
      const row = (py0 + y) * TEX_W;
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        let alpha = src[i];
        const pIdx = row + px0 + x;
        // Subtle deterministic sand-grain modulation along semi-transparent boundary pixels
        if (alpha > 32 && alpha < 224) {
          const jitter = Math.max(-16, Math.min(16, microGrain[pIdx] * 0.42));
          alpha = clampByte(alpha + jitter);
        }
        fa[pIdx * 4 + 3] = alpha;
      }
    }
  }

  _sampleBackAO(gx, gy) {
    let sum = 0;
    for (let dy = -2; dy <= 2; dy++) {
      const wy = AO_W[dy + 2];
      // Slight upward bias so tunnel ceilings stay shaded naturally
      const dirBias = dy < 0 ? 1.32 : dy > 0 ? 0.62 : 1.0;
      for (let dx = -2; dx <= 2; dx++) {
        const wx = AO_W[dx + 2];
        if (this._isSolid(gx + dx, gy + dy)) {
          sum += wx * wy * dirBias;
        }
      }
    }
    const occ = sum / 256;
    const type = gx >= 0 && gx < this.gridW && gy >= 0 && gy < this.gridH ? this.soilType[gy * this.gridW + gx] : SOIL.SAND;
    const nearFloor =
      type === SOIL.AIR && this._isSolid(gx, gy + 1)
        ? 0.14
        : type === SOIL.AIR && this._isSolid(gx, gy + 2)
        ? 0.08
        : 0;
    return Math.max(0.42, Math.min(1.08, 0.90 - occ * 0.46 + nearFloor));
  }

  _findAdjacentStoneVariant(gx, gy) {
    const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]];
    for (let i = 0; i < offsets.length; i++) {
      const sx = gx + offsets[i][0];
      const sy = gy + offsets[i][1];
      if (this._isSolidStone(sx, sy)) {
        return this.soilVariant[sy * this.gridW + sx];
      }
    }
    return -1;
  }

  _sampleStoneCornerPresence(gx, gy) {
    const c00 = this._isSolidStone(gx - 1, gy - 1) ? 1 : 0;
    const c10 = this._isSolidStone(gx, gy - 1) ? 1 : 0;
    const c01 = this._isSolidStone(gx - 1, gy) ? 1 : 0;
    const c11 = this._isSolidStone(gx, gy) ? 1 : 0;
    return (c00 + c10 + c01 + c11) * 0.25;
  }

  _sampleMoisture(gx, gy) {
    const fx = Math.min(this.fieldW - 1, Math.max(0, gx >> 2));
    const fy = Math.min(this.fieldH - 1, Math.max(0, gy >> 2));
    return this.moisture[fy * this.fieldW + fx] / 255;
  }

  _isSolid(gx, gy) {
    if (gx < 0 || gx >= this.gridW || gy >= this.gridH) return true;
    if (gy < 0) return false;
    return this.soilType[gy * this.gridW + gx] !== SOIL.AIR;
  }

  _isSolidStone(gx, gy) {
    if (gx < 0 || gx >= this.gridW || gy < 0 || gy >= this.gridH) return false;
    return this.soilType[gy * this.gridW + gx] === SOIL.STONE;
  }

  _renderRegion(gx0, gy0, gx1, gy1) {
    const fa = this._faImg.data;
    const fn = this._fnImg.data;
    const fr = this._frImg.data;
    const ba = this._baImg.data;
    const bn = this._bnImg.data;
    const { microGrain, warmShift, pebbles, pebbleStartY, backNoise } = this.textures;
    const w = this.gridW;

    // Precompute smoothed back-wall top horizon tucked 0.175mm (0.35 cell) beneath top sand surface
    const btStart = Math.max(0, gx0 - 1);
    const btEnd = Math.min(w - 1, gx1 + 1);
    const backTopGy = new Float32Array(btEnd - btStart + 1);
    for (let gx = btStart; gx <= btEnd; gx++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) {
        const sx = Math.max(0, Math.min(w - 1, gx + k));
        sum += this.surfaceGy[sx] * AO_W[k + 2];
      }
      backTopGy[gx - btStart] = sum / 16 + 0.35 + this.openMouthDip[gx];
    }

    // Separable 2-pass 5x5 Gaussian back-wall AO over [gx0..gx1+1] x [gy0..gy1+1]
    const aoW = gx1 - gx0 + 2;
    const aoH = gy1 - gy0 + 2;
    const aoHorizH = aoH + 4;
    if (this._aoHoriz.length < aoW * aoHorizH) {
      this._aoHoriz = new Float32Array(aoW * aoHorizH);
    }
    if (this._aoGrid.length < aoW * aoH) {
      this._aoGrid = new Float32Array(aoW * aoH);
    }
    const aoHoriz = this._aoHoriz;
    const aoGrid = this._aoGrid;
    const soilType = this.soilType;
    const gridH = this.gridH;
    for (let hy = 0; hy < aoHorizH; hy++) {
      const sgy = gy0 - 2 + hy;
      const hRow = hy * aoW;
      if (sgy < 0) {
        aoHoriz.fill(0, hRow, hRow + aoW);
      } else if (sgy >= gridH) {
        aoHoriz.fill(16, hRow, hRow + aoW);
      } else {
        const sRow = sgy * w;
        for (let hx = 0; hx < aoW; hx++) {
          const sgx = gx0 + hx;
          let sum = 0;
          for (let dx = -2; dx <= 2; dx++) {
            const nx = sgx + dx;
            const solid = nx < 0 || nx >= w || soilType[sRow + nx] !== SOIL.AIR;
            if (solid) sum += AO_W[dx + 2];
          }
          aoHoriz[hRow + hx] = sum;
        }
      }
    }
    for (let ly = 0; ly < aoH; ly++) {
      const gyA = gy0 + ly;
      const outRow = ly * aoW;
      const r0 = ly * aoW;
      const r1 = r0 + aoW;
      const r2 = r1 + aoW;
      const r3 = r2 + aoW;
      const r4 = r3 + aoW;
      const inBoundsY = gyA >= 0 && gyA < gridH;
      const sRow = inBoundsY ? gyA * w : 0;
      const sRow1 = gyA + 1 < gridH ? (gyA + 1) * w : -1;
      const sRow2 = gyA + 2 < gridH ? (gyA + 2) * w : -1;
      for (let lx = 0; lx < aoW; lx++) {
        const gxA = gx0 + lx;
        const occ = (
          aoHoriz[r0 + lx] * 1.32 +
          aoHoriz[r1 + lx] * 5.28 +
          aoHoriz[r2 + lx] * 6.0 +
          aoHoriz[r3 + lx] * 2.48 +
          aoHoriz[r4 + lx] * 0.62
        ) / 256;
        let nearFloor = 0;
        if (inBoundsY && gxA >= 0 && gxA < w && soilType[sRow + gxA] === SOIL.AIR) {
          if (sRow1 < 0 || soilType[sRow1 + gxA] !== SOIL.AIR) nearFloor = 0.14;
          else if (sRow2 < 0 || soilType[sRow2 + gxA] !== SOIL.AIR) nearFloor = 0.08;
        }
        const v = 0.90 - occ * 0.46 + nearFloor;
        aoGrid[outRow + lx] = v < 0.42 ? 0.42 : v > 1.08 ? 1.08 : v;
      }
    }

    for (let gy = gy0; gy <= gy1; gy++) {
      const pyBase = gy * 2;
      const depthBelowRef = gy * 0.5;
      // Smooth continuous strata transitions (eliminates hard horizontal line at y=82mm / y=144mm)
      const tLoam = smoothstep01(66, 98, depthBelowRef);
      const tClay = smoothstep01(128, 160, depthBelowRef);
      let brBase = 140 + (116 - 140) * tLoam;
      let bgBase = 110 + (81 - 110) * tLoam;
      let bbBase = 76 + (55 - 76) * tLoam;
      brBase = brBase + (98 - brBase) * tClay;
      bgBase = bgBase + (64 - bgBase) * tClay;
      bbBase = bbBase + (46 - bbBase) * tClay;

      for (let gx = gx0; gx <= gx1; gx++) {
        const cIdx = gy * w + gx;
        const type = this.soilType[cIdx];
        const pxBase = gx * 2;

        // 1. Back wall maps (smooth sub-pixel anti-aliased horizon tucked behind top sand surface)
        const btC = backTopGy[gx - btStart];
        const btL = backTopGy[Math.max(0, gx - 1) - btStart];
        const btR = backTopGy[Math.min(w - 1, gx + 1) - btStart];
        const topLeft = 0.75 * btC + 0.25 * btL;
        const topRight = 0.75 * btC + 0.25 * btR;
        if (pyBase + 1.5 - Math.min(topLeft, topRight) * 2.0 <= -1.1) {
          for (let sy = 0; sy < 2; sy++) {
            const rowOff = ((pyBase + sy) * TEX_W + pxBase) * 4;
            ba[rowOff + 3] = 0;
            ba[rowOff + 7] = 0;
            writeNormalPixel(bn, rowOff, 0, 0, 1);
            writeNormalPixel(bn, rowOff + 4, 0, 0, 1);
          }
        } else {
          const m = this._sampleMoisture(gx, gy);
          const wetBack = 1.0 - m * 0.30;
          const aoIdx = (gy - gy0) * aoW + (gx - gx0);
          const aoC = aoGrid[aoIdx];
          const aoR = aoGrid[aoIdx + 1];
          const aoD = aoGrid[aoIdx + aoW];
          const aoRD = aoGrid[aoIdx + aoW + 1];

          for (let sy = 0; sy < 2; sy++) {
            const py = pyBase + sy;
            const pyUp = Math.max(0, py - 1);
            const pyDn = Math.min(TEX_H - 1, py + 1);
            const vy = sy === 0 ? 0.25 : 0.75;
            for (let sx = 0; sx < 2; sx++) {
              const px = pxBase + sx;
              const pxL = Math.max(0, px - 1);
              const pxR = Math.min(TEX_W - 1, px + 1);
              const ux = sx === 0 ? 0.25 : 0.75;
              const pIdx = py * TEX_W + px;
              const o = pIdx * 4;
              const topPy = (sx === 0 ? topLeft : topRight) * 2.0;
              const dPy = py + 0.5 - topPy + microGrain[pIdx] * 0.008;
              if (dPy <= -0.75) {
                ba[o + 3] = 0;
                writeNormalPixel(bn, o, 0, 0, 1);
                continue;
              }
              const aoFactor =
                (aoC * (1 - ux) + aoR * ux) * (1 - vy) +
                (aoD * (1 - ux) + aoRD * ux) * vy;

              const bNoise = backNoise[pIdx] * 0.65;
              ba[o] = clampByte((brBase + bNoise) * aoFactor * wetBack);
              ba[o + 1] = clampByte((bgBase + bNoise * 0.85) * aoFactor * wetBack);
              ba[o + 2] = clampByte((bbBase + bNoise * 0.72) * aoFactor * wetBack);
              ba[o + 3] = dPy >= 0.75 ? 255 : clampByte(smoothstep01(-0.75, 0.75, dPy) * 255);

              const dx = (backNoise[py * TEX_W + pxR] - backNoise[py * TEX_W + pxL]) * 0.018;
              const dy = (backNoise[pyUp * TEX_W + px] - backNoise[pyDn * TEX_W + px]) * 0.018;
              writeNormalPixel(bn, o, -dx, -dy, 1.0);
            }
          }
        }

        // 2. Front solid soil slab (alpha = 0 in BOTH sky AND carved tunnels/chambers!)
        if (type === SOIL.AIR) {
          for (let sy = 0; sy < 2; sy++) {
            const rowOff = ((pyBase + sy) * TEX_W + pxBase) * 4;
            fa[rowOff + 3] = 0;
            fa[rowOff + 7] = 0;
            writeNormalPixel(fn, rowOff, 0, 0, 1);
            writeNormalPixel(fn, rowOff + 4, 0, 0, 1);
            fr[rowOff] = 238; fr[rowOff + 1] = 238; fr[rowOff + 2] = 238; fr[rowOff + 3] = 255;
            fr[rowOff + 4] = 238; fr[rowOff + 5] = 238; fr[rowOff + 6] = 238; fr[rowOff + 7] = 255;
          }
          continue;
        }

        const variant = this.soilVariant[cIdx];
        const m = this._sampleMoisture(gx, gy);
        const wetDark = 1.0 - clamp01((m - 0.1) * 0.54);
        const wetT = clamp01((m - 0.35) / 0.52);

        const airAbove = gy > 0 && this.soilType[(gy - 1) * w + gx] === SOIL.AIR;
        const airBelow = gy < this.gridH - 1 && this.soilType[(gy + 1) * w + gx] === SOIL.AIR;
        const airLeft = gx > 0 && this.soilType[gy * w + (gx - 1)] === SOIL.AIR;
        const airRight = gx < w - 1 && this.soilType[gy * w + (gx + 1)] === SOIL.AIR;

        // Curved edge bevel normal leaning into adjacent open tunnel/sky cells
        let edgeNx = 0;
        let edgeNy = 0;
        if (airLeft) edgeNx -= 0.55;
        if (airRight) edgeNx += 0.55;
        if (airAbove) edgeNy += 0.55; // tangent +Y points upward toward gy-1
        if (airBelow) edgeNy -= 0.55;

        let bevel = 1.0;
        const isSurfaceCrest = airAbove && gy === this.surfaceGy[gx];
        if (isSurfaceCrest) {
          bevel = 1.12;
        } else if (airAbove || airLeft) {
          bevel = 0.85;
        } else if (airBelow) {
          bevel = 0.78;
        } else if (airRight) {
          bevel = 0.90;
        } else {
          const nearTunnel =
            (gy > 1 && this.soilType[(gy - 2) * w + gx] === SOIL.AIR) ||
            (gy < this.gridH - 2 && this.soilType[(gy + 2) * w + gx] === SOIL.AIR) ||
            (gx > 1 && this.soilType[gy * w + (gx - 2)] === SOIL.AIR) ||
            (gx < w - 2 && this.soilType[gy * w + (gx + 2)] === SOIL.AIR);
          if (nearTunnel) bevel = 0.94;
        }

        if (type === SOIL.GRAVEL) {
          const roughByte = clampByte(155 * (1 - wetT * 0.42));
          for (let sy = 0; sy < 2; sy++) {
            const py = Math.min(TEX_H - 1, pyBase + sy);
            const pRow = Math.max(pebbleStartY, py);
            const pUp = Math.max(pebbleStartY, py - 1);
            const pDn = Math.min(TEX_H - 1, py + 1);
            for (let sx = 0; sx < 2; sx++) {
              const px = pxBase + sx;
              const pxL = Math.max(0, px - 1);
              const pxR = Math.min(TEX_W - 1, px + 1);
              const po = (pRow * TEX_W + px) * 3;
              const o = (py * TEX_W + px) * 4;
              fa[o] = clampByte(pebbles[po] * wetDark * bevel);
              fa[o + 1] = clampByte(pebbles[po + 1] * wetDark * bevel);
              fa[o + 2] = clampByte(pebbles[po + 2] * wetDark * bevel);
              fa[o + 3] = 255;

              const lL = pebbles[(pRow * TEX_W + pxL) * 3];
              const lR = pebbles[(pRow * TEX_W + pxR) * 3];
              const lU = pebbles[(pUp * TEX_W + px) * 3];
              const lD = pebbles[(pDn * TEX_W + px) * 3];
              writeNormalPixel(fn, o, (lL - lR) * 0.025 + edgeNx, (lD - lU) * 0.025 + edgeNy, 1.0);
              fr[o] = roughByte; fr[o + 1] = roughByte; fr[o + 2] = roughByte; fr[o + 3] = 255;
            }
          }
          continue;
        }

        // Check if this cell borders a stone (or is a stone border) for sub-pixel smooth rounding
        const adjStoneVar = type === SOIL.STONE ? variant : this._findAdjacentStoneVariant(gx, gy);

        if (type === SOIL.STONE) {
          const huePick = variant % 3;
          const base = 94 + (variant / 255) * 66;
          const coolR = base * (huePick === 0 ? 1.12 : huePick === 1 ? 1.03 : 0.94);
          const coolG = base * (huePick === 0 ? 0.98 : huePick === 1 ? 0.98 : 0.93);
          const coolB = base * (huePick === 0 ? 0.84 : huePick === 1 ? 0.91 : 0.92);

          let dUp = 0; while (dUp < 4 && this._isSolidStone(gx, gy - dUp - 1)) dUp++;
          let dDown = 0; while (dDown < 4 && this._isSolidStone(gx, gy + dDown + 1)) dDown++;
          let dLeft = 0; while (dLeft < 4 && this._isSolidStone(gx - dLeft - 1, gy)) dLeft++;
          let dRight = 0; while (dRight < 4 && this._isSolidStone(gx + dRight + 1, gy)) dRight++;

          const snx = (dRight - dLeft) / 4;
          const sny = (dUp - dDown) / 4;
          const edgeDist = Math.min(dUp, dDown, dLeft, dRight);
          const dome = Math.min(1, edgeDist / 2.6);
          const rimCrevice = edgeDist === 0 ? 0.64 : 0.78 + dome * 0.28;
          const stoneRoughByte = clampByte(155 * (1 - wetT * 0.42));

          // Nearest surrounding soil color for smooth stone perimeter rounding
          let soilFallbackVar = Math.min(190, Math.max(20, Math.round((gy * 0.5 - 40) * 1.1)));
          if (edgeDist === 0) {
            const nbOff = [[0, -1], [0, 1], [-1, 0], [1, 0]];
            for (const [ox, oy] of nbOff) {
              const nxC = gx + ox, nyC = gy + oy;
              if (nxC >= 0 && nxC < w && nyC >= 0 && nyC < this.gridH) {
                const nt = this.soilType[nyC * w + nxC];
                if (nt !== SOIL.STONE && nt !== SOIL.AIR) {
                  soilFallbackVar = this.soilVariant[nyC * w + nxC];
                  break;
                }
              }
            }
          }
          const sfo = soilFallbackVar * 3;
          const sbr = VARIANT_RGB_LUT[sfo];
          const sbg = VARIANT_RGB_LUT[sfo + 1];
          const sbb = VARIANT_RGB_LUT[sfo + 2];
          const soilRoughByte = clampByte(238 * (1 - wetT) + 86 * wetT);
          const sp00 = this._sampleStoneCornerPresence(gx, gy);
          const sp10 = this._sampleStoneCornerPresence(gx + 1, gy);
          const sp01 = this._sampleStoneCornerPresence(gx, gy + 1);
          const sp11 = this._sampleStoneCornerPresence(gx + 1, gy + 1);

          for (let sy = 0; sy < 2; sy++) {
            const py = pyBase + sy;
            const pyUp = Math.max(0, py - 1);
            const pyDn = Math.min(TEX_H - 1, py + 1);
            const vy = sy === 0 ? 0.25 : 0.75;
            for (let sx = 0; sx < 2; sx++) {
              const px = pxBase + sx;
              const pxL = Math.max(0, px - 1);
              const pxR = Math.min(TEX_W - 1, px + 1);
              const ux = sx === 0 ? 0.25 : 0.75;
              const pIdx = py * TEX_W + px;
              const g = microGrain[pIdx] * 0.55;
              const ws = warmShift[pIdx];
              const o = pIdx * 4;

              let tStone = 1.0;
              if (edgeDist === 0) {
                const pres = (sp00 * (1 - ux) + sp10 * ux) * (1 - vy) + (sp01 * (1 - ux) + sp11 * ux) * vy + g * 0.004;
                tStone = smoothstep01(0.36, 0.64, pres);
              }
              const stR = (coolR + g) * rimCrevice * wetDark * bevel;
              const stG = (coolG + g * 0.92) * rimCrevice * wetDark * bevel;
              const stB = (coolB + g * 0.85) * rimCrevice * wetDark * bevel;
              const soR = (sbr + g + ws * 0.45) * wetDark * bevel * 0.82;
              const soG = (sbg + g * 0.88 + ws * 0.1) * wetDark * bevel * 0.82;
              const soB = (sbb + g * 0.72 - ws * 0.25) * wetDark * bevel * 0.82;

              fa[o] = clampByte(soR + (stR - soR) * tStone);
              fa[o + 1] = clampByte(soG + (stG - soG) * tStone);
              fa[o + 2] = clampByte(soB + (stB - soB) * tStone);
              fa[o + 3] = 255;

              const gxD = (microGrain[py * TEX_W + pxR] - microGrain[py * TEX_W + pxL]) * 0.015;
              const gyD = (microGrain[pyUp * TEX_W + px] - microGrain[pyDn * TEX_W + px]) * 0.015;
              writeNormalPixel(fn, o, -snx * 0.85 * tStone - gxD + edgeNx, sny * 0.85 * tStone - gyD + edgeNy, 0.90);
              const rb = clampByte(soilRoughByte + (stoneRoughByte - soilRoughByte) * tStone);
              fr[o] = rb; fr[o + 1] = rb; fr[o + 2] = rb; fr[o + 3] = 255;
            }
          }
          continue;
        }

        // Solid SAND / LOAM / CLAY / SPOIL with organic horizontal strata blending & smooth stone borders
        const vo = variant * 3;
        let br = VARIANT_RGB_LUT[vo];
        let bg = VARIANT_RGB_LUT[vo + 1];
        let bb = VARIANT_RGB_LUT[vo + 2];
        if (type === SOIL.SAND || type === SOIL.LOAM || type === SOIL.CLAY) {
          const checkAbove = gy > 2 ? this.soilType[(gy - 3) * w + gx] : type;
          const checkBelow = gy < this.gridH - 4 ? this.soilType[(gy + 3) * w + gx] : type;
          let blendT = 0;
          let nbVar = variant;
          if (checkAbove !== type && (checkAbove === SOIL.SAND || checkAbove === SOIL.LOAM || checkAbove === SOIL.CLAY)) {
            blendT = 0.28;
            nbVar = this.soilVariant[(gy - 3) * w + gx];
          } else if (checkBelow !== type && (checkBelow === SOIL.SAND || checkBelow === SOIL.LOAM || checkBelow === SOIL.CLAY)) {
            blendT = 0.28;
            nbVar = this.soilVariant[(gy + 3) * w + gx];
          }
          if (blendT > 0) {
            const no = nbVar * 3;
            br = br * (1 - blendT) + VARIANT_RGB_LUT[no] * blendT;
            bg = bg * (1 - blendT) + VARIANT_RGB_LUT[no + 1] * blendT;
            bb = bb * (1 - blendT) + VARIANT_RGB_LUT[no + 2] * blendT;
          }
          if (gy > 0 && this.soilType[(gy - 1) * w + gx] === SOIL.STONE) {
            bevel *= 0.72;
          } else if (gy > 1 && this.soilType[(gy - 2) * w + gx] === SOIL.STONE) {
            bevel *= 0.86;
          }
        }
        const spoilBoost = type === SOIL.SPOIL ? 1.04 : 1.0;
        const dryRough = type === SOIL.SPOIL ? 242 : 238;
        const roughByte = clampByte(dryRough * (1 - wetT) + 86 * wetT);
        const stoneRoughByte2 = clampByte(155 * (1 - wetT * 0.42));
        const grainScale = type === SOIL.CLAY ? 0.65 : type === SOIL.SPOIL ? 1.18 : 1.0;
        const nStr = type === SOIL.CLAY ? 0.014 : type === SOIL.SPOIL ? 0.032 : 0.024;
        const hasAdjStone = adjStoneVar >= 0;
        let sp00 = 0, sp10 = 0, sp01 = 0, sp11 = 0, aStR = 0, aStG = 0, aStB = 0;
        if (hasAdjStone) {
          sp00 = this._sampleStoneCornerPresence(gx, gy);
          sp10 = this._sampleStoneCornerPresence(gx + 1, gy);
          sp01 = this._sampleStoneCornerPresence(gx, gy + 1);
          sp11 = this._sampleStoneCornerPresence(gx + 1, gy + 1);
          const hp = adjStoneVar % 3;
          const bSt = 94 + (adjStoneVar / 255) * 66;
          aStR = bSt * (hp === 0 ? 1.12 : hp === 1 ? 1.03 : 0.94) * 0.66;
          aStG = bSt * (hp === 0 ? 0.98 : hp === 1 ? 0.98 : 0.93) * 0.66;
          aStB = bSt * (hp === 0 ? 0.84 : hp === 1 ? 0.91 : 0.92) * 0.66;
        }

        for (let sy = 0; sy < 2; sy++) {
          const py = pyBase + sy;
          const pyUp = Math.max(0, py - 1);
          const pyDn = Math.min(TEX_H - 1, py + 1);
          const vy = sy === 0 ? 0.25 : 0.75;
          for (let sx = 0; sx < 2; sx++) {
            const px = pxBase + sx;
            const pxL = Math.max(0, px - 1);
            const pxR = Math.min(TEX_W - 1, px + 1);
            const ux = sx === 0 ? 0.25 : 0.75;
            const pIdx = py * TEX_W + px;
            const g = microGrain[pIdx];
            const ws = warmShift[pIdx];
            const o = pIdx * 4;
            let rr = (br + (g + ws * 0.45) * grainScale) * wetDark * bevel * spoilBoost;
            let gg = (bg + (g * 0.88 + ws * 0.1) * grainScale) * wetDark * bevel * spoilBoost;
            let bbC = (bb + (g * 0.72 - ws * 0.25) * grainScale) * wetDark * bevel * spoilBoost;
            let rb = roughByte;

            if (hasAdjStone) {
              const pres = (sp00 * (1 - ux) + sp10 * ux) * (1 - vy) + (sp01 * (1 - ux) + sp11 * ux) * vy + g * 0.004;
              const tStone = smoothstep01(0.36, 0.64, pres);
              if (tStone > 0.01) {
                rr += ((aStR + g * 0.5) * wetDark * bevel - rr) * tStone;
                gg += ((aStG + g * 0.46) * wetDark * bevel - gg) * tStone;
                bbC += ((aStB + g * 0.42) * wetDark * bevel - bbC) * tStone;
                rb = clampByte(roughByte + (stoneRoughByte2 - roughByte) * tStone);
              }
            }

            fa[o] = clampByte(rr);
            fa[o + 1] = clampByte(gg);
            fa[o + 2] = clampByte(bbC);
            fa[o + 3] = 255;

            const hX = (microGrain[py * TEX_W + pxR] - microGrain[py * TEX_W + pxL]) * nStr;
            const hY = (microGrain[pyUp * TEX_W + px] - microGrain[pyDn * TEX_W + px]) * nStr;
            writeNormalPixel(fn, o, -hX + edgeNx, -hY + edgeNy, 1.0);
            fr[o] = rb; fr[o + 1] = rb; fr[o + 2] = rb; fr[o + 3] = 255;
          }
        }
      }
    }
  }
}
