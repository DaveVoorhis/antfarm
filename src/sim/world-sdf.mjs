import { WORLD, SOIL } from '../config.mjs';

const { GRID_W, GRID_H, CELLS_PER_MM, CELL_MM, WIDTH_MM, HEIGHT_MM } = WORLD;
const CELL_COUNT = GRID_W * GRID_H;
const INF = 1e12;
const MAX_DIST_MM = 8.0;
const DIRTY_PAD_OUT = 14;
const DIRTY_PAD_EDT = 18;
const DIRTY_FULL_THRESHOLD = 80;

export const GLASS_STAND_Z = 4.4;
export const DEFAULT_FILLET_MM = 1.1;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function smin(a, b, k) {
  if (k <= 1e-6) return a < b ? a : b;
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

export function boxSignedDistance3D(x, y, z, box) {
  const cx = 0.5 * (box.minX + box.maxX);
  const hx = 0.5 * (box.maxX - box.minX);
  const cy = 0.5 * (box.minY + box.maxY);
  const hy = 0.5 * (box.maxY - box.minY);
  const cz = 0.5 * (box.minZ + box.maxZ);
  const hz = 0.5 * (box.maxZ - box.minZ);
  const qx = Math.abs(x - cx) - hx;
  const qy = Math.abs(y - cy) - hy;
  const qz = Math.abs(z - cz) - hz;
  const ox = qx > 0 ? qx : 0;
  const oy = qy > 0 ? qy : 0;
  const oz = qz > 0 ? qz : 0;
  const out = Math.sqrt(ox * ox + oy * oy + oz * oz);
  const inside = Math.min(Math.max(qx, qy, qz), 0);
  return out + inside;
}

export class WorldSDF {
  constructor(world) {
    this.world = world;
    this.soilSdf = new Float32Array(CELL_COUNT);
    const maxDim = Math.max(GRID_W, GRID_H) + 2;
    this._v = new Int32Array(maxDim);
    this._vVal = new Float64Array(maxDim);
    this._z = new Float32Array(maxDim + 1);
    this._f = new Float32Array(maxDim);
    this._d = new Float32Array(maxDim);
    this._rowOut = new Int32Array(GRID_W);
    this._rowIn = new Int32Array(GRID_W);
    this._distOut = new Float32Array(CELL_COUNT);
    this._distIn = new Float32Array(CELL_COUNT);
    this._builtSeq = -1;
    this._cachedDishBox = null;
    this._cachedDishX = -1;
    this._cachedDishW = -1;
    this._cachedDishH = -1;
    this._cachedDishSurf = -1;
  }

  _isSolidCell(gx, gy) {
    if (gx < 2 || gx >= GRID_W - 2 || gy >= GRID_H - 2) return true;
    if (gy < 0) return false;
    return this.world.soilType[gy * GRID_W + gx] !== SOIL.AIR;
  }

  _edt1d(f, d, n) {
    const v = this._v;
    const vVal = this._vVal;
    const z = this._z;
    let k = -1;
    for (let q = 0; q < n; q++) {
      const fq = f[q];
      if (fq >= INF) continue;
      const q2 = fq + q * q;
      if (k < 0) {
        k = 0;
        v[0] = q;
        vVal[0] = q2;
        z[0] = -INF;
        z[1] = INF;
        continue;
      }
      let s = (q2 - vVal[k]) / (2 * (q - v[k]));
      while (s <= z[k]) {
        k--;
        s = (q2 - vVal[k]) / (2 * (q - v[k]));
      }
      k++;
      v[k] = q;
      vVal[k] = q2;
      z[k] = s;
      z[k + 1] = INF;
    }
    if (k < 0) {
      d.fill(INF, 0, n);
      return;
    }
    let idx = 0;
    for (let q = 0; q < n; q++) {
      while (z[idx + 1] < q) idx++;
      const vi = v[idx];
      const dq = q - vi;
      d[q] = dq * dq + f[vi];
    }
  }

  _edt2dCols(grid, wMinX, wMinY, w, h) {
    const f = this._f;
    const d = this._d;
    const baseOff = wMinY * GRID_W + wMinX;
    for (let lx = 0; lx < w; lx++) {
      const colBase = baseOff + lx;
      let hasFinite = false;
      let hasNonZero = false;
      for (let ly = 0, p = colBase; ly < h; ly++, p += GRID_W) {
        const val = grid[p];
        f[ly] = val;
        if (val < INF) hasFinite = true;
        if (val !== 0) hasNonZero = true;
      }
      if (!hasFinite || !hasNonZero) continue;
      this._edt1d(f, d, h);
      for (let ly = 0, p = colBase; ly < h; ly++, p += GRID_W) {
        grid[p] = d[ly];
      }
    }
  }

  _computeRegion(outMinX, outMinY, outMaxX, outMaxY, padCells) {
    const cMinX = clamp(outMinX, 0, GRID_W - 1);
    const cMinY = clamp(outMinY, 0, GRID_H - 1);
    const cMaxX = clamp(outMaxX, 0, GRID_W - 1);
    const cMaxY = clamp(outMaxY, 0, GRID_H - 1);
    const wMinX = clamp(cMinX - padCells, 0, GRID_W - 1);
    const wMinY = clamp(cMinY - padCells, 0, GRID_H - 1);
    const wMaxX = clamp(cMaxX + padCells, 0, GRID_W - 1);
    const wMaxY = clamp(cMaxY + padCells, 0, GRID_H - 1);
    const w = wMaxX - wMinX + 1;
    const h = wMaxY - wMinY + 1;

    const soilType = this.world.soilType;
    const distOut = this._distOut;
    const distIn = this._distIn;
    const rowOut = this._rowOut;
    const rowIn = this._rowIn;
    const rightBound = GRID_W - 2;
    const botBound = GRID_H - 2;
    const INF_CELL = GRID_W + GRID_H + 10;

    for (let gy = wMinY; gy <= wMaxY; gy++) {
      const rowStart = gy * GRID_W + wMinX;
      if (gy >= botBound) {
        distOut.fill(0, rowStart, rowStart + w);
        distIn.fill(INF, rowStart, rowStart + w);
        continue;
      }
      let dOut = INF_CELL;
      let dIn = INF_CELL;
      let hasSolid = false;
      let hasAir = false;
      for (let lx = 0; lx < w; lx++) {
        const gx = wMinX + lx;
        const solid = gx < 2 || gx >= rightBound || soilType[rowStart + lx] !== SOIL.AIR;
        if (solid) {
          hasSolid = true;
          dOut = 0;
          dIn = dIn < INF_CELL ? dIn + 1 : INF_CELL;
        } else {
          hasAir = true;
          dIn = 0;
          dOut = dOut < INF_CELL ? dOut + 1 : INF_CELL;
        }
        rowOut[lx] = dOut;
        rowIn[lx] = dIn;
      }
      if (!hasAir) {
        distOut.fill(0, rowStart, rowStart + w);
        distIn.fill(INF, rowStart, rowStart + w);
        continue;
      }
      if (!hasSolid) {
        distOut.fill(INF, rowStart, rowStart + w);
        distIn.fill(0, rowStart, rowStart + w);
        continue;
      }
      let rOut = INF_CELL;
      let rIn = INF_CELL;
      for (let lx = w - 1; lx >= 0; lx--) {
        const idx = rowStart + lx;
        const lo = rowOut[lx];
        if (lo === 0) {
          rOut = 0;
          distOut[idx] = 0;
        } else {
          if (rOut < INF_CELL) rOut++;
          const m = lo < rOut ? lo : rOut;
          distOut[idx] = m >= INF_CELL ? INF : m * m;
        }
        const li = rowIn[lx];
        if (li === 0) {
          rIn = 0;
          distIn[idx] = 0;
        } else {
          if (rIn < INF_CELL) rIn++;
          const m = li < rIn ? li : rIn;
          distIn[idx] = m >= INF_CELL ? INF : m * m;
        }
      }
    }

    this._edt2dCols(distOut, wMinX, wMinY, w, h);
    this._edt2dCols(distIn, wMinX, wMinY, w, h);

    const soilSdf = this.soilSdf;
    const halfCell = 0.5 * CELL_MM;
    const maxDistCells = MAX_DIST_MM / CELL_MM + 0.5;
    const maxDistSq = maxDistCells * maxDistCells;
    for (let gy = cMinY; gy <= cMaxY; gy++) {
      const rowOff = gy * GRID_W;
      for (let gx = cMinX; gx <= cMaxX; gx++) {
        const idx = rowOff + gx;
        const dIn = distIn[idx];
        if (dIn > 0) {
          soilSdf[idx] = dIn >= maxDistSq ? -MAX_DIST_MM : -(Math.sqrt(dIn) * CELL_MM - halfCell);
        } else {
          const dOut = distOut[idx];
          soilSdf[idx] = dOut >= maxDistSq ? MAX_DIST_MM : Math.sqrt(dOut) * CELL_MM - halfCell;
        }
      }
    }
  }

  ensureFresh() {
    const world = this.world;
    if (this._builtSeq === world._sdfChangeSeq) return;
    const dW = world._sdfDirtyMaxX - world._sdfDirtyMinX;
    const dH = world._sdfDirtyMaxY - world._sdfDirtyMinY;
    if (
      this._builtSeq < 0 ||
      world._sdfFullRebuild ||
      world._sdfDirtyMaxX < world._sdfDirtyMinX ||
      dW > DIRTY_FULL_THRESHOLD ||
      dH > DIRTY_FULL_THRESHOLD
    ) {
      this._computeRegion(0, 0, GRID_W - 1, GRID_H - 1, 0);
    } else {
      this._computeRegion(
        world._sdfDirtyMinX - DIRTY_PAD_OUT,
        world._sdfDirtyMinY - DIRTY_PAD_OUT,
        world._sdfDirtyMaxX + DIRTY_PAD_OUT,
        world._sdfDirtyMaxY + DIRTY_PAD_OUT,
        DIRTY_PAD_EDT
      );
    }
    world._sdfFullRebuild = false;
    world._sdfDirtyMinX = GRID_W;
    world._sdfDirtyMinY = GRID_H;
    world._sdfDirtyMaxX = -1;
    world._sdfDirtyMaxY = -1;
    this._builtSeq = world._sdfChangeSeq;
  }

  _sampleSoilRaw(x, y) {
    let skyAdd = 0;
    let sy = y;
    if (sy < 0.25) {
      skyAdd = 0.25 - sy;
      sy = 0.25;
    }
    const maxFX = GRID_W - 1.001;
    const maxFY = GRID_H - 1.001;
    let fx = x * CELLS_PER_MM - 0.5;
    let fy = sy * CELLS_PER_MM - 0.5;
    if (fx < 0) fx = 0;
    else if (fx > maxFX) fx = maxFX;
    if (fy < 0) fy = 0;
    else if (fy > maxFY) fy = maxFY;

    const ix = fx | 0;
    const iy = fy | 0;
    const tx = fx - ix;
    const ty = fy - iy;
    const row0 = iy * GRID_W + ix;
    const row1 = row0 + GRID_W;
    const arr = this.soilSdf;
    const v00 = arr[row0];
    const v10 = arr[row0 + 1];
    const v01 = arr[row1];
    const v11 = arr[row1 + 1];
    const top = v00 + (v10 - v00) * tx;
    const bot = v01 + (v11 - v01) * tx;
    return top + (bot - top) * ty + skyAdd;
  }

  sampleSoil2D(x, y) {
    this.ensureFresh();
    return this._sampleSoilRaw(x, y);
  }

  _getDishBox() {
    const dish = this.world?.waterDish;
    if (!dish) return null;
    const surfY = this.world.getSurfaceYMM(dish.x);
    if (
      this._cachedDishBox &&
      this._cachedDishX === dish.x &&
      this._cachedDishW === dish.widthMM &&
      this._cachedDishH === dish.heightMM &&
      this._cachedDishSurf === surfY
    ) {
      return this._cachedDishBox;
    }
    const halfW = dish.widthMM * 0.5;
    const rimY = this.world.getWaterDishRimYMM();
    this._cachedDishX = dish.x;
    this._cachedDishW = dish.widthMM;
    this._cachedDishH = dish.heightMM;
    this._cachedDishSurf = surfY;
    this._cachedDishBox = {
      minX: dish.x - halfW + 0.12,
      maxX: dish.x + halfW - 0.12,
      minY: rimY + 0.08,
      maxY: surfY + 0.45,
      minZ: -3.7,
      maxZ: 3.7,
    };
    return this._cachedDishBox;
  }

  _evalRaw(x, y, z, clearance, dishBox, includeGlass, filletMM) {
    const dSoil = this._sampleSoilRaw(x, y);
    const dEnv = dishBox ? smin(dSoil, boxSignedDistance3D(x, y, z, dishBox), 0.30) : dSoil;
    if (!includeGlass) return dEnv;
    const dGlass = GLASS_STAND_Z + clearance - Math.abs(z);
    return smin(dEnv, dGlass, filletMM);
  }

  evalDist3D(x, y, z, clearance = 0.80, opts = null) {
    this.ensureFresh();
    const filletMM = opts?.filletMM ?? DEFAULT_FILLET_MM;
    const includeGlass = opts?.includeGlass !== false;
    const includeDish = opts?.includeDish !== false;
    const dishBox = includeDish ? this._getDishBox() : null;
    return this._evalRaw(x, y, z, clearance, dishBox, includeGlass, filletMM);
  }

  sample(x, y, z, clearance = 0.80, opts = null) {
    this.ensureFresh();
    const filletMM = opts?.filletMM ?? DEFAULT_FILLET_MM;
    const includeGlass = opts?.includeGlass !== false;
    const includeDish = opts?.includeDish !== false;
    const dishBox = includeDish ? this._getDishBox() : null;

    const soilDist = this._sampleSoilRaw(x, y);
    const dishDist = dishBox ? boxSignedDistance3D(x, y, z, dishBox) : Infinity;
    const envDist = dishBox ? smin(soilDist, dishDist, 0.30) : soilDist;
    const glassDist = includeGlass ? GLASS_STAND_Z + clearance - Math.abs(z) : Infinity;
    const dist = includeGlass ? smin(envDist, glassDist, filletMM) : envDist;

    const gradDishBox = dishBox && dishDist <= soilDist + 0.85 ? dishBox : null;
    const h = 0.25;
    const gx =
      this._evalRaw(x + h, y, z, clearance, gradDishBox, includeGlass, filletMM) -
      this._evalRaw(x - h, y, z, clearance, gradDishBox, includeGlass, filletMM);
    const gy =
      this._evalRaw(x, y + h, z, clearance, gradDishBox, includeGlass, filletMM) -
      this._evalRaw(x, y - h, z, clearance, gradDishBox, includeGlass, filletMM);
    const gz = includeGlass || gradDishBox
      ? this._evalRaw(x, y, z + h, clearance, gradDishBox, includeGlass, filletMM) -
        this._evalRaw(x, y, z - h, clearance, gradDishBox, includeGlass, filletMM)
      : 0;
    const gLen = Math.sqrt(gx * gx + gy * gy + gz * gz);
    let nx = 0;
    let ny = -1;
    let nz = 0;
    if (gLen > 1e-6) {
      const inv = 1 / gLen;
      nx = gx * inv;
      ny = gy * inv;
      nz = gz * inv;
    }

    return { dist, nx, ny, nz, soilDist, glassDist, dishDist };
  }

  projectToSurface(x, y, z, clearance = 0.80, opts = null) {
    this.ensureFresh();
    const iters = opts?.iterations ?? 4;
    const maxStep = opts?.maxStep ?? Infinity;
    const x0 = x;
    const y0 = y;
    const z0 = z;
    let px = clamp(x, 1.5, WIDTH_MM - 1.5);
    let py = clamp(y, 2.0, HEIGHT_MM - 2.0);
    let pz = clamp(z, -GLASS_STAND_Z, GLASS_STAND_Z);

    let s = this.sample(px, py, pz, clearance, opts);
    for (let i = 0; i < iters; i++) {
      const delta = clearance - s.dist;
      if (Math.abs(delta) < 1e-4) break;
      let tx = px + s.nx * delta;
      let ty = py + s.ny * delta;
      let tz = pz + s.nz * delta;
      if (Number.isFinite(maxStep)) {
        const dx = tx - x0;
        const dy = ty - y0;
        const dz = tz - z0;
        const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (len > maxStep && len > 1e-6) {
          const scale = maxStep / len;
          tx = x0 + dx * scale;
          ty = y0 + dy * scale;
          tz = z0 + dz * scale;
        }
      }
      px = clamp(tx, 1.5, WIDTH_MM - 1.5);
      py = clamp(ty, 2.0, HEIGHT_MM - 2.0);
      pz = clamp(tz, -GLASS_STAND_Z, GLASS_STAND_Z);
      s = this.sample(px, py, pz, clearance, opts);
    }

    return {
      x: px,
      y: py,
      z: pz,
      dist: s.dist,
      nx: s.nx,
      ny: s.ny,
      nz: s.nz,
      soilDist: s.soilDist,
      glassDist: s.glassDist,
      dishDist: s.dishDist,
    };
  }
}

export function getWorldSDF(world) {
  if (!world) return null;
  if (!world._sdf) {
    world._sdf = new WorldSDF(world);
  }
  return world._sdf;
}
