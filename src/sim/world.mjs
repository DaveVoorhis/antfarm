import { WORLD, SOIL } from '../config.mjs';
import { fbm2d } from './prng.mjs';

const { GRID_W, GRID_H, FIELD_W, FIELD_H, FIELD_SCALE, CELLS_PER_MM, WIDTH_MM, HEIGHT_MM } = WORLD;
const CELL_COUNT = GRID_W * GRID_H;
const FIELD_COUNT = FIELD_W * FIELD_H;

// Exponential decay rates per real second
const PHEROMONE_DECAY = Object.freeze({
  trail: Math.LN2 / 240, // ~4 min half-life (poison-gland recruitment trail, Hölldobler 1976)
  home: Math.LN2 / 2700, // ~45 min half-life
  brood: Math.LN2 / 600, // ~10 min half-life
  alarm: Math.LN2 / 15, // ~15 s half-life (~35 s active fade-out, Wilson & Bossert 1963; McGurk et al. 1966)
});

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export class World {
  constructor() {
    this.soilType = new Uint8Array(CELL_COUNT);
    this.soilVariant = new Uint8Array(CELL_COUNT);

    this.moisture = new Float32Array(FIELD_COUNT);
    this.pheromoneTrail = new Float32Array(FIELD_COUNT);
    this.pheromoneHome = new Float32Array(FIELD_COUNT);
    this.pheromoneBrood = new Float32Array(FIELD_COUNT);
    this.pheromoneAlarm = new Float32Array(FIELD_COUNT);
    this._scratchField = new Float32Array(FIELD_COUNT);

    this.surfaceY = new Float32Array(GRID_W);
    this.chambers = [];
    this.shaftNodes = [];
    this.entranceX = 160;
    this.middenX = 286;
    this.waterDish = { x: 34, widthMM: 16, heightMM: 4.0, level: 0.78, capacity: 1.0 };
    this.seed = 0x51a7f00d;

    this.dirtyCells = new Map();
    this._envAccumSec = 0;
    this._settleAccumSec = 0;
    this._airCellCount = 0;
    this._subterraneanOpenCells = 0;
    this._terrainChangeSeq = 0;
    this._lastGrainSettleSeq = -1;
    this._sdfChangeSeq = 1;
    this._sdfFullRebuild = true;
    this._sdfDirtyMinX = 0;
    this._sdfDirtyMinY = 0;
    this._sdfDirtyMaxX = GRID_W - 1;
    this._sdfDirtyMaxY = GRID_H - 1;
    this._natSurfLut = new Float64Array(GRID_W + 1);
    this._natSurfSeed = null;
    this._surfByFx = new Float32Array(FIELD_W);
    const makePheroMeta = () => ({ active: false, minFx: FIELD_W, maxFx: -1, minFy: FIELD_H, maxFy: -1 });
    this._pheroMeta = {
      trail: makePheroMeta(),
      home: makePheroMeta(),
      brood: makePheroMeta(),
      alarm: makePheroMeta(),
    };
    this._grainVisited = null;
    this._grainCompVisited = null;
    this._grainStack = null;
    this._grainStamp = 0;
  }

  cellIndex(gx, gy) {
    return gy * GRID_W + gx;
  }

  fieldIndex(fx, fy) {
    return fy * FIELD_W + fx;
  }

  mmToCellX(x) {
    return Math.floor(x * CELLS_PER_MM);
  }

  mmToCellY(y) {
    return Math.floor(y * CELLS_PER_MM);
  }

  mmToFieldX(x) {
    return clamp(Math.floor((x * CELLS_PER_MM) / FIELD_SCALE), 0, FIELD_W - 1);
  }

  mmToFieldY(y) {
    return clamp(Math.floor((y * CELLS_PER_MM) / FIELD_SCALE), 0, FIELD_H - 1);
  }

  _setCell(gx, gy, type, variant, recordDirty = false) {
    if (gx < 0 || gx >= GRID_W || gy < 0 || gy >= GRID_H) return;
    const idx = gy * GRID_W + gx;
    const prevType = this.soilType[idx];
    const prevVar = this.soilVariant[idx];
    if (prevType === type && prevVar === variant) return;
    this.soilType[idx] = type;
    this.soilVariant[idx] = variant;
    this._terrainChangeSeq++;
    if ((prevType === SOIL.AIR) !== (type === SOIL.AIR)) {
      this._sdfChangeSeq++;
      if (!this._sdfFullRebuild) {
        if (gx < this._sdfDirtyMinX) this._sdfDirtyMinX = gx;
        if (gy < this._sdfDirtyMinY) this._sdfDirtyMinY = gy;
        if (gx > this._sdfDirtyMaxX) this._sdfDirtyMaxX = gx;
        if (gy > this._sdfDirtyMaxY) this._sdfDirtyMaxY = gy;
      }
    }
    if (recordDirty) {
      this.dirtyCells.set(idx, [type, variant]);
    }
  }

  flushDirtyCells() {
    if (this.dirtyCells.size === 0) return null;
    const flat = new Array(this.dirtyCells.size * 3);
    let i = 0;
    for (const [idx, val] of this.dirtyCells) {
      flat[i++] = idx;
      flat[i++] = val[0];
      flat[i++] = val[1];
    }
    this.dirtyCells.clear();
    return flat;
  }

  getSoilMM(x, y) {
    const gx = this.mmToCellX(x);
    const gy = this.mmToCellY(y);
    if (gx < 0 || gx >= GRID_W || gy < 0 || gy >= GRID_H) return SOIL.STONE;
    return this.soilType[gy * GRID_W + gx];
  }

  isSolidMM(x, y) {
    if (x < 1 || x >= WIDTH_MM - 1 || y >= HEIGHT_MM - 1) return true;
    if (y < 0) return false;
    return this.getSoilMM(x, y) !== SOIL.AIR;
  }

  isDiggableCell(gx, gy) {
    if (gx < 6 || gx >= GRID_W - 6 || gy < 4 || gy >= GRID_H - 6) return false;
    const t = this.soilType[gy * GRID_W + gx];
    return t === SOIL.SAND || t === SOIL.LOAM || t === SOIL.CLAY || t === SOIL.SPOIL;
  }

  recomputeSurfaceColumn(gx) {
    if (gx < 0 || gx >= GRID_W) return;
    const xMM = gx / CELLS_PER_MM;
    const natY = this.getNaturalSurfaceYMM(xMM);
    let y = HEIGHT_MM;
    for (let gy = 0; gy < GRID_H; gy++) {
      if (this.soilType[gy * GRID_W + gx] !== SOIL.AIR) {
        y = gy / CELLS_PER_MM;
        break;
      }
    }
    // Keep narrow entrance shaft mouth bridged at natural surface horizon so surface
    // walkers cross smoothly and renderer draws recessed tunnel shadow inside the doorway.
    if (Math.abs(xMM - this.entranceX) < 10 && y > natY + 0.5) {
      y = natY;
    }
    this.surfaceY[gx] = y;
  }

  recomputeSurfaceProfile() {
    for (let gx = 0; gx < GRID_W; gx++) {
      this.recomputeSurfaceColumn(gx);
    }
  }

  recountOpenCells() {
    let air = 0;
    let sub = 0;
    for (let gx = 0; gx < GRID_W; gx++) {
      const surfGy = Math.floor(this.surfaceY[gx] * CELLS_PER_MM);
      for (let gy = 0; gy < GRID_H; gy++) {
        if (this.soilType[gy * GRID_W + gx] === SOIL.AIR) {
          air++;
          if (gy > surfGy + 2) sub++;
        }
      }
    }
    this._airCellCount = air;
    this._subterraneanOpenCells = sub;
  }

  getSubterraneanOpenCells() {
    return this._subterraneanOpenCells;
  }

  getSurfaceYMM(x) {
    const fx = clamp(x * CELLS_PER_MM, 0, GRID_W - 1);
    const i0 = Math.floor(fx);
    const i1 = Math.min(GRID_W - 1, i0 + 1);
    const t = fx - i0;
    return this.surfaceY[i0] * (1 - t) + this.surfaceY[i1] * t;
  }

  getWaterDishRimYMM() {
    const dish = this.waterDish;
    if (!dish) return null;
    return this.getSurfaceYMM(dish.x) + 0.45 - dish.heightMM;
  }

  getWalkSurfaceYMM(xMM) {
    const base = this.getSurfaceYMM(xMM);
    const dish = this.waterDish;
    if (!dish) return base;
    const halfW = dish.widthMM * 0.5;
    const d = Math.abs(xMM - dish.x);
    if (d > halfW + 1.2) return base;
    const rimY = this.getWaterDishRimYMM();
    const topY = Math.min(base, rimY);
    if (d <= halfW) return topY;
    const t = 1 - (d - halfW) / 1.2;
    return base + (topY - base) * t;
  }

  getSmoothWalkSurfaceYMM(xMM) {
    const raw = this.getWalkSurfaceYMM(xMM);
    if (this.waterDish && Math.abs(xMM - this.waterDish.x) <= this.waterDish.widthMM * 0.5) {
      return raw;
    }
    const offsets = [-1.4, -0.7, 0, 0.7, 1.4];
    const weights = [0.12, 0.22, 0.32, 0.22, 0.12];
    let sum = 0;
    for (let i = 0; i < offsets.length; i++) {
      sum += this.getWalkSurfaceYMM(clamp(xMM + offsets[i], 0, WIDTH_MM - 0.5)) * weights[i];
    }
    return Math.max(raw - 0.50, Math.min(raw, sum));
  }

  findFloorYMM(xMM, yMM, maxDropMM = 10) {
    const gx = clamp(this.mmToCellX(xMM), 1, GRID_W - 2);
    let startGy = clamp(this.mmToCellY(yMM), 0, GRID_H - 1);
    let stepped = 0;
    while (stepped < 3 && startGy > 0 && this.soilType[startGy * GRID_W + gx] !== SOIL.AIR) {
      startGy--;
      stepped++;
    }
    if (this.soilType[startGy * GRID_W + gx] !== SOIL.AIR) return null;
    const endGy = Math.min(GRID_H - 1, startGy + Math.ceil(maxDropMM * CELLS_PER_MM));
    for (let gy = startGy; gy <= endGy; gy++) {
      if (this.soilType[gy * GRID_W + gx] !== SOIL.AIR) {
        return gy / CELLS_PER_MM;
      }
    }
    return null;
  }

  findCeilingYMM(xMM, yMM, maxRiseMM = 10) {
    const gx = clamp(this.mmToCellX(xMM), 1, GRID_W - 2);
    let startGy = clamp(this.mmToCellY(yMM), 0, GRID_H - 1);
    let stepped = 0;
    while (stepped < 3 && startGy < GRID_H - 1 && this.soilType[startGy * GRID_W + gx] !== SOIL.AIR) {
      startGy++;
      stepped++;
    }
    if (this.soilType[startGy * GRID_W + gx] !== SOIL.AIR) return null;
    const endGy = Math.max(0, startGy - Math.ceil(maxRiseMM * CELLS_PER_MM));
    for (let gy = startGy; gy >= endGy; gy--) {
      if (this.soilType[gy * GRID_W + gx] !== SOIL.AIR) {
        return (gy + 1) / CELLS_PER_MM;
      }
    }
    return null;
  }

  findSideWallXMM(xMM, yMM, side, maxDistMM = 6.0) {
    const dir = side < 0 ? -1 : 1;
    let gx = clamp(this.mmToCellX(xMM), 1, GRID_W - 2);
    const gy = clamp(this.mmToCellY(yMM), 1, GRID_H - 2);
    let stepped = 0;
    while (stepped < 3 && gx > 1 && gx < GRID_W - 2 && this.soilType[gy * GRID_W + gx] !== SOIL.AIR) {
      gx -= dir;
      stepped++;
    }
    if (this.soilType[gy * GRID_W + gx] !== SOIL.AIR) return null;
    const maxSteps = Math.ceil(maxDistMM * CELLS_PER_MM);
    for (let step = 1; step <= maxSteps; step++) {
      const cx = gx + dir * step;
      if (cx < 2 || cx >= GRID_W - 2) {
        return dir < 0 ? (cx + 1) / CELLS_PER_MM : cx / CELLS_PER_MM;
      }
      if (this.soilType[gy * GRID_W + cx] !== SOIL.AIR) {
        return dir < 0 ? (cx + 1) / CELLS_PER_MM : cx / CELLS_PER_MM;
      }
    }
    return null;
  }

  getChamberFloorYMM(chamber, xMM = chamber.x) {
    const qx = clamp(xMM, chamber.x - chamber.rx * 0.8, chamber.x + chamber.rx * 0.8);
    const found = this.findFloorYMM(qx, chamber.y, chamber.ry + 4.5);
    if (found !== null && found >= chamber.y - 1 && found <= chamber.y + chamber.ry + 2.5) {
      return found;
    }
    return chamber.floorY;
  }

  isOpenShaftMouthAt(xMM) {
    if (Math.abs(xMM - this.entranceX) > 9.0) return false;
    const gx = clamp(this.mmToCellX(xMM), 1, GRID_W - 2);
    const natGy = clamp(this.mmToCellY(this.getNaturalSurfaceYMM(xMM)), 0, GRID_H - 4);
    return this.soilType[(natGy + 2) * GRID_W + gx] === SOIL.AIR;
  }

  getEntranceLipsMM() {
    const natEntY = this.getNaturalSurfaceYMM(this.entranceX);
    const probeY = natEntY + 1.5;
    const leftLipX = this.findSideWallXMM(this.entranceX, probeY, -1, 10);
    const rightLipX = this.findSideWallXMM(this.entranceX, probeY, 1, 10);
    return { leftLipX, rightLipX, natEntY };
  }

  hasSoilFootSupport(xMM, yMM, angle, facingLeft, clearance, sizeMM = 2.75) {
    if (this.waterDish) {
      const dish = this.waterDish;
      const halfW = dish.widthMM * 0.5;
      const rimY = this.getWaterDishRimYMM();
      const dxDish = Math.abs(xMM - dish.x);
      if (dxDish <= halfW + 1.1 && Math.abs(yMM - (rimY - clearance)) < 1.35) {
        return true;
      }
      if (
        dxDish >= halfW - 0.2 &&
        dxDish <= halfW + clearance + 1.9 &&
        yMM >= rimY - clearance - 0.6 &&
        yMM <= this.getSurfaceYMM(xMM) + 0.5
      ) {
        return true;
      }
    }
    const vSign = facingLeft ? -1 : 1;
    const vx = -Math.sin(angle) * vSign;
    const vy = Math.cos(angle) * vSign;
    const fx = Math.cos(angle);
    const fy = Math.sin(angle);
    for (const along of [-0.42 * sizeMM, 0, 0.42 * sizeMM]) {
      for (const d of [clearance + 0.30, clearance + 0.95]) {
        if (this.isSolidMM(xMM + fx * along + vx * d, yMM + fy * along + vy * d)) {
          return true;
        }
      }
    }
    return (
      !this.isOpenShaftMouthAt(xMM) &&
      Math.abs(yMM - (this.getSurfaceYMM(xMM) - clearance)) < 1.15 &&
      Math.abs(Math.sin(angle)) < 0.7
    );
  }

  hasClearLine(x0, y0, x1, y1, stepMM = 0.4) {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(len / stepMM));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const sx = x0 + (x1 - x0) * t;
      const sy = y0 + (y1 - y0) * t;
      if (this.isSolidMM(sx, sy)) return false;
    }
    return true;
  }

  /**
   * Body-width clearance ray check so ants never route razor-tight against tunnel bends or soil islands.
   */
  hasClearCorridor(x0, y0, x1, y1, clearanceMM = 1.0, stepMM = 0.6) {
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 0.2) return !this.isSolidMM(x1, y1);
    const px = -(y1 - y0) / len;
    const py = (x1 - x0) / len;
    const steps = Math.max(1, Math.ceil(len / stepMM));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const sx = x0 + (x1 - x0) * t;
      const sy = y0 + (y1 - y0) * t;
      if (this.isSolidMM(sx, sy)) return false;
      const dStart = len * t;
      const dEnd = len - dStart;
      if (dStart > 1.0 && dEnd > 1.0) {
        if (this.isSolidMM(sx + px * clearanceMM, sy + py * clearanceMM)) return false;
        if (this.isSolidMM(sx - px * clearanceMM, sy - py * clearanceMM)) return false;
      }
    }
    return true;
  }

  _isAllAirCoarse(cx, cy) {
    if (cx < 2 || cx >= WIDTH_MM - 2 || cy < 2 || cy >= HEIGHT_MM - 2) return false;
    const gx0 = cx * 2;
    const gy0 = cy * 2;
    return (
      this.soilType[gy0 * GRID_W + gx0] === SOIL.AIR &&
      this.soilType[gy0 * GRID_W + gx0 + 1] === SOIL.AIR &&
      this.soilType[(gy0 + 1) * GRID_W + gx0] === SOIL.AIR &&
      this.soilType[(gy0 + 1) * GRID_W + gx0 + 1] === SOIL.AIR
    );
  }

  _airCellClearance(cx, cy) {
    if (!this._isAllAirCoarse(cx, cy)) return 0;
    if (
      this._isAllAirCoarse(cx + 1, cy) &&
      this._isAllAirCoarse(cx - 1, cy) &&
      this._isAllAirCoarse(cx, cy + 1) &&
      this._isAllAirCoarse(cx, cy - 1)
    ) {
      return 2;
    }
    return 1;
  }

  _isCoarseAirCell(cx, cy) {
    if (cx < 2 || cx >= WIDTH_MM - 2 || cy < 2 || cy >= HEIGHT_MM - 2) return false;
    if (this.isSolidMM(cx + 0.5, cy + 0.5)) return false;
    const gx0 = cx * 2;
    const gy0 = cy * 2;
    let air = 0;
    if (this.soilType[gy0 * GRID_W + gx0] === SOIL.AIR) air++;
    if (this.soilType[gy0 * GRID_W + gx0 + 1] === SOIL.AIR) air++;
    if (this.soilType[(gy0 + 1) * GRID_W + gx0] === SOIL.AIR) air++;
    if (this.soilType[(gy0 + 1) * GRID_W + gx0 + 1] === SOIL.AIR) air++;
    return air >= 2;
  }

  _nearestWalkableCoarse(xMM, yMM, maxR = 4) {
    const bx = Math.floor(xMM);
    const by = Math.floor(yMM);
    if (this._isCoarseAirCell(bx, by)) return { cx: bx, cy: by };
    for (let r = 1; r <= maxR; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const cx = bx + dx;
          const cy = by + dy;
          if (this._isCoarseAirCell(cx, cy)) return { cx, cy };
        }
      }
    }
    return null;
  }

  _stringPullPath(startPt, rawPoints, clearanceMM = 0) {
    if (rawPoints.length <= 1) return rawPoints;
    const all = [startPt, ...rawPoints];
    const result = [];
    let cur = 0;
    while (cur < all.length - 1) {
      let furthest = cur + 1;
      for (let j = all.length - 1; j > cur + 1; j--) {
        const clear =
          clearanceMM > 0
            ? this.hasClearCorridor(all[cur].x, all[cur].y, all[j].x, all[j].y, clearanceMM)
            : this.hasClearLine(all[cur].x, all[cur].y, all[j].x, all[j].y);
        if (clear) {
          furthest = j;
          break;
        }
      }
      result.push(all[furthest]);
      cur = furthest;
    }
    return result;
  }

  findAirPath(x0, y0, x1, y1, maxMarginMM = 28, maxVisited = 4500, clearanceMM = 1.0) {
    const directClear =
      clearanceMM > 0
        ? this.hasClearCorridor(x0, y0, x1, y1, clearanceMM)
        : this.hasClearLine(x0, y0, x1, y1);
    if (directClear) {
      return [{ x: x1, y: y1 }];
    }
    const start = this._nearestWalkableCoarse(x0, y0, 4);
    const goal = this._nearestWalkableCoarse(x1, y1, 4);
    if (!start || !goal) return null;

    const minX = Math.max(2, Math.min(start.cx, goal.cx) - maxMarginMM);
    const maxX = Math.min(WIDTH_MM - 3, Math.max(start.cx, goal.cx) + maxMarginMM);
    const minY = Math.max(2, Math.min(start.cy, goal.cy) - maxMarginMM);
    const maxY = Math.min(HEIGHT_MM - 3, Math.max(start.cy, goal.cy) + maxMarginMM);

    const startKey = start.cy * WIDTH_MM + start.cx;
    const goalKey = goal.cy * WIDTH_MM + goal.cx;

    const gScore = new Map([[startKey, 0]]);
    const cameFrom = new Map();
    const closed = new Set();

    // Min-heap of { key, cx, cy, f }
    const heap = [{ key: startKey, cx: start.cx, cy: start.cy, f: Math.hypot(goal.cx - start.cx, goal.cy - start.cy) }];
    const pushHeap = (item) => {
      heap.push(item);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p].f <= heap[i].f) break;
        const tmp = heap[p]; heap[p] = heap[i]; heap[i] = tmp;
        i = p;
      }
    };
    const popHeap = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        while (true) {
          const l = i * 2 + 1;
          const r = l + 1;
          let smallest = i;
          if (l < heap.length && heap[l].f < heap[smallest].f) smallest = l;
          if (r < heap.length && heap[r].f < heap[smallest].f) smallest = r;
          if (smallest === i) break;
          const tmp = heap[i]; heap[i] = heap[smallest]; heap[smallest] = tmp;
          i = smallest;
        }
      }
      return top;
    };

    const dirs = [
      [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
      [1, 1, Math.SQRT2], [-1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, -1, Math.SQRT2],
    ];

    let visited = 0;
    while (heap.length > 0 && visited < maxVisited) {
      const cur = popHeap();
      if (closed.has(cur.key)) continue;
      closed.add(cur.key);
      visited++;

      if (cur.key === goalKey) {
        const raw = [];
        let k = goalKey;
        while (k !== startKey && k !== undefined) {
          const cx = k % WIDTH_MM;
          const cy = (k - cx) / WIDTH_MM;
          raw.push({ x: cx + 0.5, y: cy + 0.5 });
          k = cameFrom.get(k);
        }
        raw.reverse();
        if (!this.isSolidMM(x1, y1)) {
          raw.push({ x: x1, y: y1 });
        }
        const pulled = this._stringPullPath({ x: x0, y: y0 }, raw, clearanceMM);
        if (clearanceMM > 0) {
          let prev = { x: x0, y: y0 };
          let allLineClear = true;
          for (const pt of pulled) {
            if (!this.hasClearLine(prev.x, prev.y, pt.x, pt.y)) {
              allLineClear = false;
              break;
            }
            prev = pt;
          }
          if (!allLineClear) {
            return this._stringPullPath({ x: x0, y: y0 }, raw, 0);
          }
        }
        return pulled;
      }

      const curG = gScore.get(cur.key);
      for (const [dx, dy, cost] of dirs) {
        const nx = cur.cx + dx;
        const ny = cur.cy + dy;
        if (nx < minX || nx > maxX || ny < minY || ny > maxY) continue;
        if (!this._isCoarseAirCell(nx, ny)) continue;
        if (dx !== 0 && dy !== 0) {
          if (!this._isCoarseAirCell(cur.cx + dx, cur.cy) || !this._isCoarseAirCell(cur.cx, cur.cy + dy)) {
            continue;
          }
        }
        const nKey = ny * WIDTH_MM + nx;
        if (closed.has(nKey)) continue;
        const clr = this._airCellClearance(nx, ny);
        const wallPenalty = clr >= 2 ? 0 : clr === 1 ? 1.8 : 5.0;
        const nextG = curG + cost + wallPenalty;
        const prevG = gScore.get(nKey);
        if (prevG === undefined || nextG < prevG) {
          gScore.set(nKey, nextG);
          cameFrom.set(nKey, cur.key);
          pushHeap({ key: nKey, cx: nx, cy: ny, f: nextG + Math.hypot(goal.cx - nx, goal.cy - ny) });
        }
      }
    }
    return null;
  }

  findNearestAirConnectedNode(x0, y0, validNodes, maxVisited = 3500) {
    const nodes = Array.isArray(validNodes) ? validNodes : Array.from(validNodes || []);
    if (nodes.length === 0) return null;

    // Pass 1: closest node with direct open-air line of sight
    let bestDirect = null;
    let bestD = Infinity;
    for (const n of nodes) {
      const d = Math.hypot(n.x - x0, n.y - y0);
      if (d < bestD && this.hasClearLine(x0, y0, n.x, n.y)) {
        bestD = d;
        bestDirect = n;
      }
    }
    if (bestDirect) {
      return { node: bestDirect, detourPoints: null };
    }

    // Pass 2: coarse BFS through open air to first reachable node
    const start = this._nearestWalkableCoarse(x0, y0, 4);
    if (!start) return null;

    const nodeByCell = new Map();
    for (const n of nodes) {
      const cell = this._nearestWalkableCoarse(n.x, n.y, 2);
      if (!cell) continue;
      const key = cell.cy * WIDTH_MM + cell.cx;
      if (!nodeByCell.has(key)) nodeByCell.set(key, []);
      nodeByCell.get(key).push(n);
    }
    if (nodeByCell.size === 0) return null;

    const startKey = start.cy * WIDTH_MM + start.cx;
    const cameFrom = new Map([[startKey, null]]);
    const queue = [startKey];
    let head = 0;
    const dirs = [
      [1, 0], [-1, 0], [0, 1], [0, -1],
      [1, 1], [-1, 1], [1, -1], [-1, -1],
    ];

    while (head < queue.length && head < maxVisited) {
      const key = queue[head++];
      const hits = nodeByCell.get(key);
      if (hits) {
        let chosen = hits[0];
        let bestHitD = Math.hypot(chosen.x - x0, chosen.y - y0);
        for (let i = 1; i < hits.length; i++) {
          const hd = Math.hypot(hits[i].x - x0, hits[i].y - y0);
          if (hd < bestHitD) {
            bestHitD = hd;
            chosen = hits[i];
          }
        }
        const raw = [];
        let k = key;
        while (k !== null && k !== startKey) {
          const cx = k % WIDTH_MM;
          const cy = (k - cx) / WIDTH_MM;
          raw.push({ x: cx + 0.5, y: cy + 0.5 });
          k = cameFrom.get(k);
        }
        raw.reverse();
        raw.push({ x: chosen.x, y: chosen.y });
        return {
          node: chosen,
          detourPoints: this._stringPullPath({ x: x0, y: y0 }, raw),
        };
      }

      const cx = key % WIDTH_MM;
      const cy = (key - cx) / WIDTH_MM;
      for (const [dx, dy] of dirs) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (!this._isCoarseAirCell(nx, ny)) continue;
        if (dx !== 0 && dy !== 0) {
          if (!this._isCoarseAirCell(cx + dx, cy) || !this._isCoarseAirCell(cx, cy + dy)) {
            continue;
          }
        }
        const nKey = ny * WIDTH_MM + nx;
        if (cameFrom.has(nKey)) continue;
        cameFrom.set(nKey, key);
        queue.push(nKey);
      }
    }
    return null;
  }

  repairNavigationNodes() {
    let entry = this.shaftNodes.find((n) => n.id === 'surface_entry');
    if (!entry) {
      entry = {
        id: 'surface_entry',
        x: this.entranceX,
        y: this.getNaturalSurfaceYMM(this.entranceX) - 0.8,
        parentId: null,
      };
      this.shaftNodes.unshift(entry);
    }

    const kept = this.shaftNodes.filter((n) => n.id === 'surface_entry' || !this.isSolidMM(n.x, n.y));
    const byId = new Map(kept.map((n) => [n.id, n]));
    const idxById = new Map(kept.map((n, i) => [n.id, i]));

    // Determine nodes reachable from surface_entry via open-air edges (for clean parent preference)
    const adj = new Map();
    for (const n of kept) adj.set(n.id, []);
    for (let i = 0; i < kept.length; i++) {
      for (let j = i + 1; j < kept.length; j++) {
        const a = kept[i];
        const b = kept[j];
        if (a.parentId === b.id || b.parentId === a.id || Math.hypot(a.x - b.x, a.y - b.y) <= 22) {
          if (this.hasClearLine(a.x, a.y, b.x, b.y)) {
            adj.get(a.id).push(b.id);
            adj.get(b.id).push(a.id);
          }
        }
      }
    }
    const reachable = new Set(['surface_entry']);
    const bfs = ['surface_entry'];
    while (bfs.length > 0) {
      const cur = bfs.shift();
      for (const nxt of adj.get(cur) || []) {
        if (!reachable.has(nxt)) {
          reachable.add(nxt);
          bfs.push(nxt);
        }
      }
    }

    for (const n of kept) {
      if (n.id === 'surface_entry') {
        n.parentId = null;
        continue;
      }
      const parent = n.parentId ? byId.get(n.parentId) : null;
      if (parent && parent.id !== n.id && this.hasClearLine(n.x, n.y, parent.x, parent.y)) {
        continue;
      }
      let bestReach = null;
      let bestReachD = Infinity;
      let bestAny = null;
      let bestAnyD = Infinity;
      for (const cand of kept) {
        if (cand.id === n.id) continue;
        // Avoid trivial 2-cycles
        if (cand.parentId === n.id) continue;
        if (!this.hasClearLine(n.x, n.y, cand.x, cand.y)) continue;
        const d = Math.hypot(cand.x - n.x, cand.y - n.y);
        if (idxById.get(cand.id) < idxById.get(n.id) && d < bestAnyD) {
          bestAnyD = d;
          bestAny = cand;
        }
        if (reachable.has(cand.id) && d < bestReachD) {
          bestReachD = d;
          bestReach = cand;
        }
      }
      const chosen = bestReach || bestAny;
      n.parentId = chosen ? chosen.id : null;
    }

    this.shaftNodes = kept;
    this._terrainChangeSeq++;
  }

  isOverOpenShaft(gx) {
    if (gx < 0 || gx >= GRID_W) return false;
    const xMM = gx / CELLS_PER_MM;
    if (Math.abs(xMM - this.entranceX) < 6.5) return true;
    const natY = this.getNaturalSurfaceYMM(xMM);
    let y = HEIGHT_MM;
    for (let gy = 0; gy < GRID_H; gy++) {
      const t = this.soilType[gy * GRID_W + gx];
      if (t !== SOIL.AIR && t !== SOIL.SPOIL) {
        y = gy / CELLS_PER_MM;
        break;
      }
    }
    return y > natY + 3.0;
  }

  purgeUndergroundSpoil(recordDirty = false) {
    let removed = 0;
    for (let gy = 0; gy < GRID_H; gy++) {
      const yMM = gy / CELLS_PER_MM;
      const row = gy * GRID_W;
      for (let gx = 0; gx < GRID_W; gx++) {
        if (this.soilType[row + gx] !== SOIL.SPOIL) continue;
        const xMM = gx / CELLS_PER_MM;
        const natY = this.getNaturalSurfaceYMM(xMM);
        const underSurface = yMM > natY + 1.5;
        const inEntranceAir =
          Math.abs(xMM - this.entranceX) < 5.5 &&
          gy + 1 < GRID_H &&
          this.soilType[(gy + 1) * GRID_W + gx] === SOIL.AIR;
        if (underSurface || inEntranceAir) {
          this._setCell(gx, gy, SOIL.AIR, 0, recordDirty);
          removed++;
        }
      }
    }
    if (removed > 0) {
      this.recomputeSurfaceProfile();
      this.recountOpenCells();
    }
    return removed;
  }

  getNaturalSurfaceYMM(x) {
    if (this._natSurfSeed !== this.seed) {
      for (let gx = 0; gx <= GRID_W; gx++) {
        const xm = gx / CELLS_PER_MM;
        const n1 = fbm2d(xm * 0.018, 0.5, this.seed + 11, 3) - 0.5;
        const n2 = fbm2d(xm * 0.06, 2.3, this.seed + 29, 2) - 0.5;
        this._natSurfLut[gx] = WORLD.SURFACE_Y_MM + n1 * 5.2 + n2 * 1.6;
      }
      this._natSurfSeed = this.seed;
    }
    if (x >= 0 && x <= WIDTH_MM) {
      const fx = x * CELLS_PER_MM;
      const i0 = fx | 0;
      if (fx === i0) return this._natSurfLut[i0];
    }
    // Fallback outside tank bounds
    const n1 = fbm2d(x * 0.018, 0.5, this.seed + 11, 3) - 0.5;
    const n2 = fbm2d(x * 0.06, 2.3, this.seed + 29, 2) - 0.5;
    return WORLD.SURFACE_Y_MM + n1 * 5.2 + n2 * 1.6;
  }

  sampleField(field, x, y) {
    const fx = clamp((x * CELLS_PER_MM) / FIELD_SCALE - 0.5, 0, FIELD_W - 1.001);
    const fy = clamp((y * CELLS_PER_MM) / FIELD_SCALE - 0.5, 0, FIELD_H - 1.001);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(FIELD_W - 1, x0 + 1);
    const y1 = Math.min(FIELD_H - 1, y0 + 1);
    const tx = fx - x0;
    const ty = fy - y0;

    const v00 = field[y0 * FIELD_W + x0];
    const v10 = field[y0 * FIELD_W + x1];
    const v01 = field[y1 * FIELD_W + x0];
    const v11 = field[y1 * FIELD_W + x1];
    const a = v00 + (v10 - v00) * tx;
    const b = v01 + (v11 - v01) * tx;
    return a + (b - a) * ty;
  }

  _resetPheroMeta(meta) {
    meta.active = false;
    meta.minFx = FIELD_W;
    meta.maxFx = -1;
    meta.minFy = FIELD_H;
    meta.maxFy = -1;
  }

  _getPheroMetaForField(field) {
    if (field === this.pheromoneTrail) return this._pheroMeta.trail;
    if (field === this.pheromoneHome) return this._pheroMeta.home;
    if (field === this.pheromoneBrood) return this._pheroMeta.brood;
    if (field === this.pheromoneAlarm) return this._pheroMeta.alarm;
    return null;
  }

  _markPheroCell(meta, fx, fy) {
    if (!meta) return;
    meta.active = true;
    if (fx < meta.minFx) meta.minFx = fx;
    if (fx > meta.maxFx) meta.maxFx = fx;
    if (fy < meta.minFy) meta.minFy = fy;
    if (fy > meta.maxFy) meta.maxFy = fy;
  }

  _recomputePheroMeta(field, meta) {
    let minFx = FIELD_W, maxFx = -1, minFy = FIELD_H, maxFy = -1;
    for (let fy = 0; fy < FIELD_H; fy++) {
      const row = fy * FIELD_W;
      for (let fx = 0; fx < FIELD_W; fx++) {
        if (field[row + fx] > 0) {
          if (fx < minFx) minFx = fx;
          if (fx > maxFx) maxFx = fx;
          if (fy < minFy) minFy = fy;
          if (fy > maxFy) maxFy = fy;
        }
      }
    }
    meta.active = maxFx >= minFx;
    meta.minFx = minFx;
    meta.maxFx = maxFx;
    meta.minFy = minFy;
    meta.maxFy = maxFy;
  }

  addField(field, x, y, delta, maxVal = 1.0) {
    const fx = this.mmToFieldX(x);
    const fy = this.mmToFieldY(y);
    const idx = fy * FIELD_W + fx;
    const next = clamp(field[idx] + delta, 0, maxVal);
    field[idx] = next;
    if (next > 0) {
      this._markPheroCell(this._getPheroMetaForField(field), fx, fy);
    }
  }

  getMoistureMM(x, y) {
    return this.sampleField(this.moisture, x, y);
  }

  getPheromone(kind, x, y) {
    const field = this._getPheromoneField(kind);
    return field ? this.sampleField(field, x, y) : 0;
  }

  depositPheromone(kind, x, y, amount) {
    const field = this._getPheromoneField(kind);
    if (!field) return;
    this.addField(field, x, y, amount, 1.0);
  }

  _getPheromoneField(kind) {
    switch (kind) {
      case 'trail':
        return this.pheromoneTrail;
      case 'home':
        return this.pheromoneHome;
      case 'brood':
        return this.pheromoneBrood;
      case 'alarm':
        return this.pheromoneAlarm;
      default:
        return null;
    }
  }

  getPheromoneGradient(kind, x, y, sampleDistMM = 2.6) {
    const f = this._getPheromoneField(kind);
    if (!f) return { gx: 0, gy: 0 };
    const gx = this.sampleField(f, x + sampleDistMM, y) - this.sampleField(f, x - sampleDistMM, y);
    const gy = this.sampleField(f, x, y + sampleDistMM) - this.sampleField(f, x, y - sampleDistMM);
    return { gx, gy };
  }

  getAverageNestMoisture() {
    if (this.chambers.length === 0) {
      return this.getMoistureMM(this.entranceX, 95);
    }
    let sum = 0;
    for (const ch of this.chambers) {
      sum += this.getMoistureMM(ch.x, ch.y);
    }
    return sum / this.chambers.length;
  }

  generateInitialTerrain(rng) {
    this.seed = rng.getState() ^ 0x9e3779b9;
    this.soilType.fill(SOIL.AIR);
    this.soilVariant.fill(0);
    this.pheromoneTrail.fill(0);
    this.pheromoneHome.fill(0);
    this.pheromoneBrood.fill(0);
    this.pheromoneAlarm.fill(0);
    this._resetPheroMeta(this._pheroMeta.trail);
    this._resetPheroMeta(this._pheroMeta.home);
    this._resetPheroMeta(this._pheroMeta.brood);
    this._resetPheroMeta(this._pheroMeta.alarm);
    this.dirtyCells.clear();
    this.chambers = [];
    this.shaftNodes = [];
    this.entranceX = Math.round((160 + rng.range(-20, 20)) * 10) / 10;
    this.middenX = 286;
    this.waterDish = { x: 34, widthMM: 16, heightMM: 4.0, level: 0.78, capacity: 1.0 };

    // 1. Stratified soil column
    for (let gx = 0; gx < GRID_W; gx++) {
      const xMM = gx / CELLS_PER_MM;
      const surfY = this.getNaturalSurfaceYMM(xMM);
      const sandEnd = 82 + (fbm2d(xMM * 0.025, 10.2, this.seed + 101, 3) - 0.5) * 14;
      const loamEnd = 144 + (fbm2d(xMM * 0.022, 24.8, this.seed + 211, 3) - 0.5) * 16;
      const gravelStart = 196 + (fbm2d(xMM * 0.04, 41.3, this.seed + 307, 2) - 0.5) * 5;

      const surfGy = Math.round(surfY * CELLS_PER_MM);
      for (let gy = surfGy; gy < GRID_H; gy++) {
        const yMM = gy / CELLS_PER_MM;
        const nFine = fbm2d(xMM * 0.28, yMM * 0.36, this.seed + 419, 3);
        const strataRipple = Math.sin((yMM + fbm2d(xMM * 0.045, yMM * 0.05, this.seed + 503, 2) * 8) * 0.55) * 0.18;
        const t = clamp(nFine + strataRipple, 0, 0.999);

        const idx = gy * GRID_W + gx;
        if (yMM < sandEnd) {
          this.soilType[idx] = SOIL.SAND;
          this.soilVariant[idx] = Math.floor(t * 64); // 0..63
        } else if (yMM < loamEnd) {
          this.soilType[idx] = SOIL.LOAM;
          this.soilVariant[idx] = 64 + Math.floor(t * 64); // 64..127
        } else if (yMM < gravelStart) {
          this.soilType[idx] = SOIL.CLAY;
          this.soilVariant[idx] = 128 + Math.floor(t * 64); // 128..191
        } else {
          this.soilType[idx] = SOIL.GRAVEL;
          this.soilVariant[idx] = 192 + Math.floor(t * 64); // 192..255
        }
      }
    }

    // 2. Scatter 34 organic rounded stone inclusions (avoid starter nest footprint)
    const targetStones = rng.int(30, 40);
    let placed = 0;
    let attempts = 0;
    while (placed < targetStones && attempts < 400) {
      attempts++;
      const sx = rng.range(16, WIDTH_MM - 16);
      const sy = rng.range(this.getNaturalSurfaceYMM(sx) + 12, HEIGHT_MM - 18);
      const rx = rng.range(2.2, 6.2);
      const ry = rx * rng.range(0.58, 0.88);
      const rot = rng.range(-0.5, 0.5);

      // Keep a modest shallow clearance directly beneath the founding entrance spot
      if (Math.abs(sx - this.entranceX) < 12 && sy < this.getNaturalSurfaceYMM(sx) + 20) continue;

      const cosR = Math.cos(rot);
      const sinR = Math.sin(rot);
      const stoneShade = rng.int(0, 255);
      const minGx = Math.max(2, this.mmToCellX(sx - rx * 1.4));
      const maxGx = Math.min(GRID_W - 3, this.mmToCellX(sx + rx * 1.4));
      const minGy = Math.max(2, this.mmToCellY(sy - rx * 1.4));
      const maxGy = Math.min(GRID_H - 3, this.mmToCellY(sy + rx * 1.4));

      for (let gy = minGy; gy <= maxGy; gy++) {
        for (let gx = minGx; gx <= maxGx; gx++) {
          const dx = gx / CELLS_PER_MM - sx;
          const dy = gy / CELLS_PER_MM - sy;
          const lx = dx * cosR + dy * sinR;
          const ly = -dx * sinR + dy * cosR;
          const n = fbm2d(gx * 0.14, gy * 0.14, this.seed + placed * 31, 2) - 0.5;
          const d = (lx * lx) / (rx * rx) + (ly * ly) / (ry * ry) + n * 0.28;
          if (d <= 0.92) {
            const idx = gy * GRID_W + gx;
            if (this.soilType[idx] !== SOIL.AIR && this.soilType[idx] !== SOIL.GRAVEL) {
              this.soilType[idx] = SOIL.STONE;
              this.soilVariant[idx] = stoneShade;
            }
          }
        }
      }
      placed++;
    }

    // 3. Realistic vertical capillary moisture gradient
    for (let fy = 0; fy < FIELD_H; fy++) {
      const yMM = (fy + 0.5) * WORLD.FIELD_MM;
      for (let fx = 0; fx < FIELD_W; fx++) {
        const xMM = (fx + 0.5) * WORLD.FIELD_MM;
        const surf = this.getNaturalSurfaceYMM(xMM);
        const depth = Math.max(0, yMM - surf);
        let m = 0.0;
        if (yMM >= surf - 1.5) {
          if (depth < 38) {
            m = 0.18 + (depth / 38) * 0.24; // 0.18 -> 0.42
          } else if (depth < 98) {
            m = 0.42 + ((depth - 38) / 60) * 0.26; // 0.42 -> 0.68
          } else if (depth < 150) {
            m = 0.68 + ((depth - 98) / 52) * 0.12; // 0.68 -> 0.80
          } else {
            m = 0.80 + Math.min(0.08, ((depth - 150) / 20) * 0.06);
          }
          m += (fbm2d(xMM * 0.04, yMM * 0.04, this.seed + 777, 2) - 0.5) * 0.06;
          m = clamp(m, 0.12, 0.92);
        }
        this.moisture[fy * FIELD_W + fx] = m;
      }
    }

    // 4. Virgin unbroken soil — colonies start on top and excavate everything from scratch
    const entX = this.entranceX;
    const entY = this.getNaturalSurfaceYMM(entX);
    this.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    ];

    this.recomputeSurfaceProfile();
    this.recountOpenCells();
    this._sdfFullRebuild = true;
    this._sdfChangeSeq++;
    this._terrainChangeSeq++;
  }

  _buildInitialCraterMound(centerX, heightMM, halfWidthMM, baseVariant, rng) {
    const minGx = Math.max(4, this.mmToCellX(centerX - halfWidthMM));
    const maxGx = Math.min(GRID_W - 5, this.mmToCellX(centerX + halfWidthMM));
    for (let gx = minGx; gx <= maxGx; gx++) {
      const xMM = gx / CELLS_PER_MM;
      const dist = Math.abs(xMM - centerX) / halfWidthMM;
      if (dist >= 1) continue;
      // Gentle cosine bell ridge
      const moundH = heightMM * Math.pow(Math.cos(dist * Math.PI * 0.5), 1.4);
      const baseSurf = this.getNaturalSurfaceYMM(xMM);
      const topGy = Math.round((baseSurf - moundH) * CELLS_PER_MM);
      const botGy = Math.round((baseSurf + 0.5) * CELLS_PER_MM);
      for (let gy = Math.max(4, topGy); gy <= botGy; gy++) {
        if (this.soilType[gy * GRID_W + gx] === SOIL.AIR) {
          this.soilType[gy * GRID_W + gx] = SOIL.SPOIL;
          // Mix sand & deeper loam flecks for realistic excavated mound
          this.soilVariant[gy * GRID_W + gx] = rng.chance(0.32)
            ? rng.int(68, 118)
            : clamp(baseVariant + rng.int(-14, 24), 4, 63);
        }
      }
    }
  }

  _paintFieldDisk(field, cx, cy, radiusMM, val) {
    const minFx = this.mmToFieldX(cx - radiusMM);
    const maxFx = this.mmToFieldX(cx + radiusMM);
    const minFy = this.mmToFieldY(cy - radiusMM);
    const maxFy = this.mmToFieldY(cy + radiusMM);
    const meta = this._getPheroMetaForField(field);
    for (let fy = minFy; fy <= maxFy; fy++) {
      for (let fx = minFx; fx <= maxFx; fx++) {
        const dx = (fx + 0.5) * WORLD.FIELD_MM - cx;
        const dy = (fy + 0.5) * WORLD.FIELD_MM - cy;
        const d = Math.hypot(dx, dy);
        if (d < radiusMM) {
          const idx = fy * FIELD_W + fx;
          const v = val * (1 - d / radiusMM);
          if (v > field[idx]) {
            field[idx] = v;
            if (v > 0) this._markPheroCell(meta, fx, fy);
          }
        }
      }
    }
  }

  _carveTunnelSegment(x0, y0, x1, y1, radiusMM, rng, recordDirty = false) {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(len * 2));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const cx = x0 + (x1 - x0) * t;
      const cy = y0 + (y1 - y0) * t;
      const r = radiusMM * (0.94 + (rng ? rng.next() * 0.14 : 0.05));
      const minGx = Math.max(4, this.mmToCellX(cx - r));
      const maxGx = Math.min(GRID_W - 5, this.mmToCellX(cx + r));
      const minGy = Math.max(4, this.mmToCellY(cy - r));
      const maxGy = Math.min(GRID_H - 5, this.mmToCellY(cy + r));
      for (let gy = minGy; gy <= maxGy; gy++) {
        for (let gx = minGx; gx <= maxGx; gx++) {
          const dx = gx / CELLS_PER_MM - cx;
          const dy = gy / CELLS_PER_MM - cy;
          if (dx * dx + dy * dy <= r * r) {
            const type = this.soilType[gy * GRID_W + gx];
            if (type !== SOIL.STONE && type !== SOIL.GRAVEL) {
              this._setCell(gx, gy, SOIL.AIR, 0, recordDirty);
            }
          }
        }
      }
    }
  }

  carveChamber(type, cx, cy, rx, ry, recordDirty = true) {
    const minGx = Math.max(6, this.mmToCellX(cx - rx - 1));
    const maxGx = Math.min(GRID_W - 7, this.mmToCellX(cx + rx + 1));
    const minGy = Math.max(8, this.mmToCellY(cy - ry - 1));
    const maxGy = Math.min(GRID_H - 12, this.mmToCellY(cy + ry + 1));

    for (let gy = minGy; gy <= maxGy; gy++) {
      for (let gx = minGx; gx <= maxGx; gx++) {
        const dx = (gx / CELLS_PER_MM - cx) / rx;
        const dy = (gy / CELLS_PER_MM - cy) / ry;
        // Flat floor (bottom 45% gently flattened) + arched dome ceiling
        const flatFloor = dy > 0.36 ? Math.pow((dy - 0.36) / 0.3, 2) * 1.4 : 0;
        const d = dy <= 0.36 ? dx * dx + (dy * dy) * 0.92 : dx * dx + flatFloor;
        const ripple = (fbm2d(gx * 0.16, gy * 0.16, this.seed + Math.round(cx * 7), 2) - 0.5) * 0.14;
        if (d + ripple <= 1.0) {
          const cur = this.soilType[gy * GRID_W + gx];
          if (cur !== SOIL.STONE && cur !== SOIL.GRAVEL) {
            this._setCell(gx, gy, SOIL.AIR, 0, recordDirty);
          }
        }
      }
    }

    const id = `ch_${this.chambers.length + 1}`;
    const chamber = { id, type, x: cx, y: cy, rx, ry, floorY: cy + ry * 0.58 };
    this.chambers.push(chamber);
    if (recordDirty) {
      this._paintFieldDisk(this.pheromoneHome, cx, cy, rx + 2, 0.5);
      this.recountOpenCells();
    }
    return chamber;
  }

  /**
   * Excavate up to maxTake diggable cells near (xMM, yMM) across a full-width tunnel cross-section.
   * When (biteX, biteY) differs from (xMM, yMM), prioritizes exposed wall cells right at the mandibles.
   * Returns { count, variant, remaining } or null if nothing diggable remains.
   */
  excavatePellet(xMM, yMM, radiusCells = 8.0, maxTake = 2, biteX = xMM, biteY = yMM) {
    const cgx = this.mmToCellX(xMM);
    const cgy = this.mmToCellY(yMM);
    const bgx = this.mmToCellX(biteX);
    const bgy = this.mmToCellY(biteY);
    const useBite = biteX !== xMM || biteY !== yMM;
    const rCeil = Math.ceil(radiusCells);
    let dug = 0;
    let varSum = 0;

    // Collect candidates within the tunnel cross-section
    const cands = [];
    for (let gy = cgy - rCeil; gy <= cgy + rCeil; gy++) {
      for (let gx = cgx - rCeil; gx <= cgx + rCeil; gx++) {
        if (!this.isDiggableCell(gx, gy)) continue;
        const dist2 = (gx - cgx) * (gx - cgx) + (gy - cgy) * (gy - cgy);
        if (dist2 <= radiusCells * radiusCells) {
          const exposed =
            this.soilType[(gy - 1) * GRID_W + gx] === SOIL.AIR ||
            this.soilType[(gy + 1) * GRID_W + gx] === SOIL.AIR ||
            this.soilType[gy * GRID_W + (gx - 1)] === SOIL.AIR ||
            this.soilType[gy * GRID_W + (gx + 1)] === SOIL.AIR;
          const bDist2 = (gx - bgx) * (gx - bgx) + (gy - bgy) * (gy - bgy);
          cands.push({ gx, gy, dist2, bDist2, exposed });
        }
      }
    }
    if (cands.length === 0) return null;
    if (useBite) {
      cands.sort((a, b) => (a.exposed === b.exposed ? a.bDist2 - b.bDist2 : a.exposed ? -1 : 1));
    } else {
      cands.sort((a, b) => a.dist2 - b.dist2);
    }

    const take = Math.min(maxTake, cands.length);
    for (let i = 0; i < take; i++) {
      const { gx, gy } = cands[i];
      const idx = gy * GRID_W + gx;
      varSum += this.soilVariant[idx];
      this._setCell(gx, gy, SOIL.AIR, 0, true);
      dug++;
      if (gy <= Math.ceil(this.surfaceY[gx] * CELLS_PER_MM) + 1) {
        this.recomputeSurfaceColumn(gx);
      }
    }

    if (dug > 0) {
      this._subterraneanOpenCells += dug;
      this._airCellCount += dug;
      return {
        count: dug,
        variant: Math.round(varSum / dug),
        remaining: Math.max(0, cands.length - dug),
      };
    }
    return null;
  }

  /**
   * Excavate up to maxTake diggable cells grain-by-grain inside a domed flat-floored chamber.
   * When (biteX, biteY) differs from (cx, cy), prioritizes exposed wall cells right at the mandibles.
   * Returns { count, variant, remaining } or null if finished.
   */
  excavateChamberPellet(cx, cy, rx, ry, maxTake = 2, biteX = cx, biteY = cy) {
    const minGx = Math.max(6, this.mmToCellX(cx - rx - 1));
    const maxGx = Math.min(GRID_W - 7, this.mmToCellX(cx + rx + 1));
    const minGy = Math.max(8, this.mmToCellY(cy - ry - 1));
    const maxGy = Math.min(GRID_H - 12, this.mmToCellY(cy + ry + 1));
    const useBite = biteX !== cx || biteY !== cy;

    const cands = [];
    for (let gy = minGy; gy <= maxGy; gy++) {
      for (let gx = minGx; gx <= maxGx; gx++) {
        if (!this.isDiggableCell(gx, gy)) continue;
        const dxMM = gx / CELLS_PER_MM - cx;
        const dyMM = gy / CELLS_PER_MM - cy;
        const dx = dxMM / rx;
        const dy = dyMM / ry;
        const flatFloor = dy > 0.36 ? Math.pow((dy - 0.36) / 0.3, 2) * 1.4 : 0;
        const d = dy <= 0.36 ? dx * dx + (dy * dy) * 0.92 : dx * dx + flatFloor;
        const ripple = (fbm2d(gx * 0.16, gy * 0.16, this.seed + Math.round(cx * 7), 2) - 0.5) * 0.14;
        if (d + ripple <= 1.0) {
          const exposed =
            this.soilType[(gy - 1) * GRID_W + gx] === SOIL.AIR ||
            this.soilType[(gy + 1) * GRID_W + gx] === SOIL.AIR ||
            this.soilType[gy * GRID_W + (gx - 1)] === SOIL.AIR ||
            this.soilType[gy * GRID_W + (gx + 1)] === SOIL.AIR;
          const bdx = gx / CELLS_PER_MM - biteX;
          const bdy = gy / CELLS_PER_MM - biteY;
          cands.push({ gx, gy, dist2: dxMM * dxMM + dyMM * dyMM, bDist2: bdx * bdx + bdy * bdy, exposed });
        }
      }
    }
    if (cands.length === 0) return null;
    if (useBite) {
      cands.sort((a, b) => (a.exposed === b.exposed ? a.bDist2 - b.bDist2 : a.exposed ? -1 : 1));
    } else {
      cands.sort((a, b) => a.dist2 - b.dist2);
    }

    let dug = 0;
    let varSum = 0;
    const take = Math.min(maxTake, cands.length);
    for (let i = 0; i < take; i++) {
      const { gx, gy } = cands[i];
      const idx = gy * GRID_W + gx;
      varSum += this.soilVariant[idx];
      this._setCell(gx, gy, SOIL.AIR, 0, true);
      dug++;
    }

    if (dug > 0) {
      this._subterraneanOpenCells += dug;
      this._airCellCount += dug;
      return {
        count: dug,
        variant: Math.round(varSum / dug),
        remaining: Math.max(0, cands.length - dug),
      };
    }
    return null;
  }

  /**
   * Pick an exposed solid wall cell inside a digTip's region along with an open-air standing spot.
   * Returns { cellX, cellY, standX, standY } or null if no diggable cells remain.
   */
  findTipDigTarget(tip, antX, antY, rng) {
    const cands = [];
    if (tip.mode === 'chamber') {
      const cx = tip.x;
      const cy = tip.y;
      const rx = tip.chamberRx || 14;
      const ry = tip.chamberRy || 6;
      const minGx = Math.max(6, this.mmToCellX(cx - rx - 1));
      const maxGx = Math.min(GRID_W - 7, this.mmToCellX(cx + rx + 1));
      const minGy = Math.max(8, this.mmToCellY(cy - ry - 1));
      const maxGy = Math.min(GRID_H - 12, this.mmToCellY(cy + ry + 1));
      for (let gy = minGy; gy <= maxGy; gy++) {
        for (let gx = minGx; gx <= maxGx; gx++) {
          if (!this.isDiggableCell(gx, gy)) continue;
          const dxMM = gx / CELLS_PER_MM - cx;
          const dyMM = gy / CELLS_PER_MM - cy;
          const dx = dxMM / rx;
          const dy = dyMM / ry;
          const flatFloor = dy > 0.36 ? Math.pow((dy - 0.36) / 0.3, 2) * 1.4 : 0;
          const d = dy <= 0.36 ? dx * dx + (dy * dy) * 0.92 : dx * dx + flatFloor;
          const ripple = (fbm2d(gx * 0.16, gy * 0.16, this.seed + Math.round(cx * 7), 2) - 0.5) * 0.14;
          if (d + ripple <= 1.0) {
            cands.push({ gx, gy });
          }
        }
      }
    } else {
      const tx = tip.x + Math.cos(tip.angle) * 1.4;
      const ty = tip.y + Math.sin(tip.angle) * 1.4;
      const cgx = this.mmToCellX(tx);
      const cgy = this.mmToCellY(ty);
      const rCells = 8.0;
      const rCeil = Math.ceil(rCells);
      for (let gy = cgy - rCeil; gy <= cgy + rCeil; gy++) {
        for (let gx = cgx - rCeil; gx <= cgx + rCeil; gx++) {
          if (!this.isDiggableCell(gx, gy)) continue;
          const dist2 = (gx - cgx) * (gx - cgx) + (gy - cgy) * (gy - cgy);
          if (dist2 <= rCells * rCells) {
            cands.push({ gx, gy });
          }
        }
      }
    }

    if (cands.length === 0) return null;

    const scored = [];
    for (const { gx, gy } of cands) {
      let airCount = 0;
      let airDx = 0;
      let airDy = 0;
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oy === 0) continue;
          const nx = gx + ox;
          const ny = gy + oy;
          if (ny < 0 || (nx >= 0 && nx < GRID_W && ny < GRID_H && this.soilType[ny * GRID_W + nx] === SOIL.AIR)) {
            airCount++;
            airDx += ox;
            airDy += oy;
          }
        }
      }
      if (airCount === 0) continue;
      const cellX = gx / CELLS_PER_MM;
      const cellY = gy / CELLS_PER_MM;
      const normLen = Math.hypot(airDx, airDy) || 1;
      const nx = airDx / normLen;
      const ny = airDy / normLen;

      let standX = cellX + nx * 1.9;
      let standY = cellY + ny * 1.9;
      let found = false;
      for (const distMM of [1.9, 1.4, 2.3, 1.0, 0.6]) {
        const sx = clamp(cellX + nx * distMM, 3, WIDTH_MM - 3);
        const sy = clamp(cellY + ny * distMM, 2, HEIGHT_MM - 4);
        if (!this.isSolidMM(sx, sy)) {
          standX = sx;
          standY = sy;
          found = true;
          break;
        }
      }
      if (!found) {
        standX = cellX;
        standY = this.getSurfaceYMM(cellX) - 0.8;
      } else if (cellY <= this.getSurfaceYMM(cellX) + 1.5) {
        standY = this.getSurfaceYMM(standX) - 0.8;
      }
      if (this.isSolidMM(standX, standY)) continue;

      const losOk = this.hasClearLine(tip.x, tip.y, standX, standY) || this.hasClearLine(antX, antY, standX, standY);
      const dAnt = Math.hypot(cellX - antX, cellY - antY);
      const nubBonus = airCount >= 3 ? -3.0 : 0;
      const losPenalty = losOk ? 0 : 30.0;
      const score = dAnt + nubBonus - airCount * 0.35 + losPenalty;
      scored.push({ cellX, cellY, standX, standY, score });
    }

    if (scored.length === 0) return null;
    scored.sort((a, b) => a.score - b.score);

    const pickPool = scored.slice(0, Math.min(8, scored.length));
    const chosen = rng && pickPool.length > 1 ? pickPool[rng.int(0, pickPool.length - 1)] : pickPool[0];

    return {
      cellX: chosen.cellX,
      cellY: chosen.cellY,
      standX: chosen.standX,
      standY: chosen.standY,
    };
  }

  _spoilBandNoise(gx) {
    const b = Math.floor(gx / 8);
    let h = Math.imul(b * 374761393 + 668265263, 1274126177);
    h = (h ^ (h >>> 13)) >>> 0;
    return (h % 1000) / 1000;
  }

  _maxInnerCraterEnvelopeGy(gx) {
    const xMM = gx / CELLS_PER_MM;
    const dEnt = Math.abs(xMM - this.entranceX);
    const maxH = Math.max(0.0, (dEnt - 6.5) * 0.34);
    return Math.ceil((this.getNaturalSurfaceYMM(xMM) - maxH) * CELLS_PER_MM);
  }

  _topSolidGy(gx) {
    for (let gy = 4; gy < GRID_H - 4; gy++) {
      if (this.soilType[gy * GRID_W + gx] !== SOIL.AIR) return gy;
    }
    return GRID_H - 4;
  }

  _isValidSpoilCol(gx) {
    if (gx <= 8 || gx >= GRID_W - 9) return false;
    if (this.isOverOpenShaft(gx)) return false;
    const xMM = gx / CELLS_PER_MM;
    return !(this.waterDish && Math.abs(xMM - this.waterDish.x) < this.waterDish.widthMM * 0.62);
  }

  _evalSpoilSlideDir(curX, curY, dir, preferOutward, onSpoil) {
    const nx1 = curX + dir;
    if (!this._isValidSpoilCol(nx1)) return null;
    const t1 = this._topSolidGy(nx1);
    if (t1 <= curY) return null;

    if (t1 >= curY + 2) {
      return { nextX: nx1, nextY: t1 - 1, score: (t1 - curY) * 10 + (preferOutward ? 0.5 : 0) };
    }

    const ox = curX - dir;
    const tOther = this._isValidSpoilCol(ox) ? this._topSolidGy(ox) : curY + 2;
    const isCrest = tOther >= curY + 1;

    const nx2 = curX + dir * 2;
    if (this._isValidSpoilCol(nx2)) {
      const t2 = this._topSolidGy(nx2);
      if (t2 >= curY + 2) {
        return { nextX: nx2, nextY: t2 - 1, score: (t2 - curY) * 6 + (isCrest ? 2.0 : 0) + (preferOutward ? 0.4 : 0) };
      }
      if (onSpoil) {
        const nx3 = curX + dir * 3;
        if (t2 >= curY + 1 && this._isValidSpoilCol(nx3)) {
          const t3 = this._topSolidGy(nx3);
          if (t3 >= curY + 2 && (isCrest || t3 >= curY + 3 || this._spoilBandNoise(curX) < 0.82)) {
            return { nextX: nx3, nextY: t3 - 1, score: (t3 - curY) * 3 + (isCrest ? 2.0 : 0) + (preferOutward ? 0.3 : 0) };
          }
          const nx4 = curX + dir * 4;
          if (t3 >= curY + 1 && this._isValidSpoilCol(nx4)) {
            const t4 = this._topSolidGy(nx4);
            if (t4 >= curY + 2 && (isCrest || this._spoilBandNoise(curX + 17) < 0.35)) {
              return { nextX: nx4, nextY: t4 - 1, score: (t4 - curY) * 1.8 + (isCrest ? 1.5 : 0) + (preferOutward ? 0.2 : 0) };
            }
          }
        }
      }
    }
    return null;
  }

  _settleSingleSpoilGrain(startGx, clampedVar, seedStep, recordDirty) {
    let curX = clamp(startGx, 8, GRID_W - 9);
    const startOutDir = curX / CELLS_PER_MM >= this.entranceX ? 1 : -1;
    let pushSteps = 0;
    while (!this._isValidSpoilCol(curX) && pushSteps < 40) {
      curX += startOutDir;
      pushSteps++;
    }
    if (!this._isValidSpoilCol(curX)) return false;

    let curY = this._topSolidGy(curX) - 1;
    if (curY < 6) return false;

    for (let iter = 0; iter < 120; iter++) {
      while (curY + 1 < GRID_H - 4 && this.soilType[(curY + 1) * GRID_W + curX] === SOIL.AIR) {
        curY++;
      }
      const outDir = curX / CELLS_PER_MM >= this.entranceX ? 1 : -1;
      if (curY < this._maxInnerCraterEnvelopeGy(curX)) {
        const nextX = curX + outDir;
        if (this._isValidSpoilCol(nextX)) {
          curX = nextX;
          curY = this._topSolidGy(curX) - 1;
          continue;
        }
        break;
      }
      const onSpoil = curY + 1 < GRID_H && this.soilType[(curY + 1) * GRID_W + curX] === SOIL.SPOIL;
      const sL = this._evalSpoilSlideDir(curX, curY, -1, outDir === -1, onSpoil);
      const sR = this._evalSpoilSlideDir(curX, curY, 1, outDir === 1, onSpoil);
      const okL = sL && sL.nextY >= this._maxInnerCraterEnvelopeGy(sL.nextX) ? sL : null;
      const okR = sR && sR.nextY >= this._maxInnerCraterEnvelopeGy(sR.nextX) ? sR : null;

      if (okL && okR) {
        const pick =
          Math.abs(okL.score - okR.score) > 0.25
            ? okL.score > okR.score
              ? okL
              : okR
            : ((curX + curY + seedStep) & 1) === 0
              ? okL
              : okR;
        curX = pick.nextX;
        curY = pick.nextY;
      } else if (okL) {
        curX = okL.nextX;
        curY = okL.nextY;
      } else if (okR) {
        curX = okR.nextX;
        curY = okR.nextY;
      } else {
        break;
      }
    }

    const curXMM = curX / CELLS_PER_MM;
    const curYMM = curY / CELLS_PER_MM;
    if (
      curY >= 8 &&
      curY + 1 < GRID_H &&
      curYMM <= this.getNaturalSurfaceYMM(curXMM) + 1.5 &&
      this._isValidSpoilCol(curX) &&
      this.soilType[curY * GRID_W + curX] === SOIL.AIR &&
      this.soilType[(curY + 1) * GRID_W + curX] !== SOIL.AIR
    ) {
      this._setCell(curX, curY, SOIL.SPOIL, clampedVar, recordDirty);
      this.recomputeSurfaceColumn(curX);
      return true;
    }
    return false;
  }

  relaxSpoilSlopes(maxPasses = 24, recordDirty = true) {
    let totalMoved = 0;
    for (let pass = 0; pass < maxPasses; pass++) {
      let moved = 0;
      const sweepRight = (pass & 1) === 0;
      for (let i = 9; i < GRID_W - 9; i++) {
        const gx = sweepRight ? i : GRID_W - 1 - i;
        const gy = this._topSolidGy(gx);
        if (gy < 6 || gy >= GRID_H - 6) continue;
        if (this.soilType[gy * GRID_W + gx] !== SOIL.SPOIL) continue;
        const outDir = gx / CELLS_PER_MM >= this.entranceX ? 1 : -1;
        const invalidOrEnv = !this._isValidSpoilCol(gx) || gy < this._maxInnerCraterEnvelopeGy(gx);
        let shouldMove = invalidOrEnv;
        if (!shouldMove) {
          const onSpoil = gy + 1 < GRID_H && this.soilType[(gy + 1) * GRID_W + gx] === SOIL.SPOIL;
          const sL = this._evalSpoilSlideDir(gx, gy, -1, outDir === -1, onSpoil);
          const sR = this._evalSpoilSlideDir(gx, gy, 1, outDir === 1, onSpoil);
          const okL = sL && sL.nextY >= this._maxInnerCraterEnvelopeGy(sL.nextX);
          const okR = sR && sR.nextY >= this._maxInnerCraterEnvelopeGy(sR.nextX);
          shouldMove = Boolean(okL || okR);
        }
        if (shouldMove) {
          const variant = this.soilVariant[gy * GRID_W + gx];
          this._setCell(gx, gy, SOIL.AIR, 0, recordDirty);
          this.recomputeSurfaceColumn(gx);
          const startGx = invalidOrEnv ? gx + outDir : gx;
          if (!this._settleSingleSpoilGrain(startGx, variant, pass, recordDirty)) {
            if (!invalidOrEnv) {
              this._setCell(gx, gy, SOIL.SPOIL, variant, recordDirty);
              this.recomputeSurfaceColumn(gx);
            } else {
              this._airCellCount++;
            }
          } else {
            moved++;
            totalMoved++;
          }
        }
      }
      if (moved === 0) break;
    }
    return totalMoved;
  }

  /**
   * Drop a spoil grain near xMM on the surface and let it settle down slopes (~18-27 deg rounded sandy repose).
   * Never drops or slides grains into the open entrance shaft or water dish.
   */
  depositSpoilGrain(xMM, soilVariant = 24) {
    let safeX = xMM;
    if (Math.abs(safeX - this.entranceX) < 8.5) {
      const sign = safeX >= this.entranceX ? 1 : -1;
      const spread = ((Math.abs(Math.round(xMM * 10)) + Math.round(soilVariant)) % 9) * 0.5;
      safeX = this.entranceX + sign * (7.5 + spread);
    }
    if (this.waterDish && Math.abs(safeX - this.waterDish.x) < this.waterDish.widthMM * 0.65) {
      safeX = this.waterDish.x + this.waterDish.widthMM * 0.75;
    }
    const gx = clamp(this.mmToCellX(safeX), 8, GRID_W - 9);
    const clampedVar = clamp(Math.round(soilVariant), 0, 255);
    let placedCount = 0;
    const pellets = 2;

    for (let p = 0; p < pellets; p++) {
      const startGx = clamp(gx + (p === 0 ? 0 : safeX % 1 > 0.5 ? 1 : -1), 8, GRID_W - 9);
      if (this._settleSingleSpoilGrain(startGx, clampedVar, p, true)) {
        this._airCellCount = Math.max(0, this._airCellCount - 1);
        placedCount++;
      }
    }
    return placedCount;
  }

  addWater(xMM, amount = 0.85) {
    const cx = clamp(xMM, 4, WIDTH_MM - 4);
    const surfY = this.getSurfaceYMM(cx);
    const radiusMM = 18;
    const minFx = this.mmToFieldX(cx - radiusMM);
    const maxFx = this.mmToFieldX(cx + radiusMM);
    const minFy = this.mmToFieldY(surfY - 2);
    const maxFy = this.mmToFieldY(surfY + 26);

    for (let fy = minFy; fy <= maxFy; fy++) {
      const yMM = (fy + 0.5) * WORLD.FIELD_MM;
      for (let fx = minFx; fx <= maxFx; fx++) {
        const xF = (fx + 0.5) * WORLD.FIELD_MM;
        const localSurf = this.getSurfaceYMM(xF);
        if (yMM < localSurf - 1.5) continue;
        const dx = (xF - cx) / radiusMM;
        const dy = (yMM - localSurf) / 26;
        const falloff = Math.max(0, 1 - Math.hypot(dx, dy));
        if (falloff > 0) {
          const idx = fy * FIELD_W + fx;
          this.moisture[idx] = clamp(this.moisture[idx] + amount * falloff * 0.55, 0, 0.96);
        }
      }
    }
  }

  /**
   * Check whether a candidate point has enough solid soil clearance from existing tunnels & stones.
   * When approachAngle is provided, ignores the incoming tunnel's own face and corridor behind (xMM, yMM).
   */
  isAreaClearOfTunnels(xMM, yMM, checkRadiusMM = 7.0, ignoreX = null, ignoreY = null, approachAngle = null) {
    if (xMM < 18 || xMM > WIDTH_MM - 18) return false;
    const surf = this.getNaturalSurfaceYMM(xMM);
    if (yMM < surf + 16 || yMM > HEIGHT_MM - 20) return false;

    if (checkRadiusMM >= 9.0) {
      for (const ch of this.chambers) {
        if (
          Math.abs(xMM - ch.x) < ch.rx + Math.max(8.0, checkRadiusMM * 0.85) &&
          Math.abs(yMM - ch.y) < ch.ry + 6.5
        ) {
          return false;
        }
      }
    }

    const hasApproach = typeof approachAngle === 'number' && Number.isFinite(approachAngle);
    const ux = hasApproach ? Math.cos(approachAngle) : 0;
    const uy = hasApproach ? Math.sin(approachAngle) : 0;
    const hasIgnore = ignoreX !== null && ignoreY !== null;
    const segDx = hasIgnore ? xMM - ignoreX : 0;
    const segDy = hasIgnore ? yMM - ignoreY : 0;
    const segLen2 = segDx * segDx + segDy * segDy;

    const minGx = Math.max(4, this.mmToCellX(xMM - checkRadiusMM));
    const maxGx = Math.min(GRID_W - 5, this.mmToCellX(xMM + checkRadiusMM));
    const minGy = Math.max(4, this.mmToCellY(yMM - checkRadiusMM));
    const maxGy = Math.min(GRID_H - 5, this.mmToCellY(yMM + checkRadiusMM));
    let stoneHits = 0;
    let coreStoneHits = 0;

    for (let gy = minGy; gy <= maxGy; gy += 2) {
      for (let gx = minGx; gx <= maxGx; gx += 2) {
        const px = gx / CELLS_PER_MM;
        const py = gy / CELLS_PER_MM;
        const relX = px - xMM;
        const relY = py - yMM;
        const dCenter = Math.hypot(relX, relY);
        if (dCenter > checkRadiusMM) continue;

        let ignored = false;
        if (hasApproach) {
          const along = relX * ux + relY * uy;
          const perp = Math.abs(-relX * uy + relY * ux);
          if (dCenter <= 5.8 || (along <= 5.8 && along >= -checkRadiusMM - 2 && perp <= 6.2)) {
            ignored = true;
          } else if (hasIgnore) {
            const tProj =
              segLen2 > 1e-6
                ? clamp(((px - ignoreX) * segDx + (py - ignoreY) * segDy) / segLen2, 0, 1)
                : 0;
            const sx = ignoreX + segDx * tProj;
            const sy = ignoreY + segDy * tProj;
            if (Math.hypot(px - sx, py - sy) <= 5.5) ignored = true;
          }
        } else if (hasIgnore && Math.hypot(px - ignoreX, py - ignoreY) < 4.5) {
          ignored = true;
        }

        const t = this.soilType[gy * GRID_W + gx];
        if (!ignored && t === SOIL.AIR) return false;
        if (t === SOIL.STONE || t === SOIL.GRAVEL) {
          stoneHits++;
          if (dCenter <= 5.0) coreStoneHits++;
        }
      }
    }
    return stoneHits < 14 && coreStoneHits < 4;
  }

  /**
   * Relative excavation time multiplier for soil type and capillary moisture
   * (Gravish et al. 2013; Monaenkova et al. 2015).
   */
  getSoilDigFactor(xMM, yMM) {
    const soil = this.getSoilMM(xMM, yMM);
    const m = this.getMoistureMM(xMM, yMM);
    let base = 1.1;
    if (soil === SOIL.SPOIL) base = 0.9;
    else if (soil === SOIL.SAND) base = 1.0;
    else if (soil === SOIL.LOAM) base = 1.18;
    else if (soil === SOIL.CLAY) base = 1.55;

    let moistMod = 1.0;
    if (m >= 0.35 && m <= 0.7) moistMod = 0.92;
    else if (m < 0.2) moistMod = 1.25;
    else if (m > 0.85) moistMod = 1.15;

    return base * moistMod;
  }

  /**
   * Compare excavated crater rim height on left vs right of the entrance, avoiding the water dish.
   * Returns -1 if left rim is lower, 1 if right rim is lower, or 0 if balanced within 0.6 mm.
   */
  getCraterSideBias() {
    const dish = this.waterDish;
    const extra = clamp((this._subterraneanOpenCells - 6000) / 29000, 0, 1) * 24;
    const outer = 24 + extra;
    const meanRelHeight = (xStart, xEnd) => {
      let sum = 0;
      let count = 0;
      for (let x = xStart; x <= xEnd; x += 1.0) {
        if (x < 8 || x > WIDTH_MM - 8) continue;
        if (dish && Math.abs(x - dish.x) < dish.widthMM * 0.65) continue;
        if (Math.abs(x - this.middenX) < 16) continue;
        const gx = clamp(this.mmToCellX(x), 0, GRID_W - 1);
        sum += this.getNaturalSurfaceYMM(x) - this.surfaceY[gx];
        count++;
      }
      return count > 0 ? sum / count : null;
    };

    const leftH = meanRelHeight(this.entranceX - outer, this.entranceX - 12);
    const rightH = meanRelHeight(this.entranceX + 12, this.entranceX + outer);
    if (leftH === null && rightH === null) return 0;
    if (leftH === null) return 1;
    if (rightH === null) return -1;
    if (Math.abs(leftH - rightH) <= 0.6) return 0;
    return leftH < rightH ? -1 : 1;
  }

  stepEnvironment(dtSec, tempC = 21.5) {
    if (dtSec <= 0) return;

    // Pheromone diffusion + exponential decay (fast, accurate for any dtSec)
    this._envAccumSec += dtSec;
    if (this._envAccumSec >= 1.0) {
      const step = this._envAccumSec;
      this._envAccumSec = 0;
      this._stepPheromoneField(this.pheromoneTrail, PHEROMONE_DECAY.trail, 0.08, step, this._pheroMeta.trail);
      this._stepPheromoneField(this.pheromoneHome, PHEROMONE_DECAY.home, 0.03, step, this._pheroMeta.home);
      this._stepPheromoneField(this.pheromoneBrood, PHEROMONE_DECAY.brood, 0.06, step, this._pheroMeta.brood);
      this._stepPheromoneField(this.pheromoneAlarm, PHEROMONE_DECAY.alarm, 0.22, step, this._pheroMeta.alarm);
      this._stepMoistureField(step, tempC);
      if (this.waterDish) {
        const dishTemp = clamp((tempC - 12) / 10, 0.4, 1.9);
        this.waterDish.level = clamp(
          this.waterDish.level - (1.0 / (4.0 * 86400)) * dishTemp * step,
          0,
          this.waterDish.capacity
        );
      }
    }

    // Occasional gentle dry loose-sand settling & detached crumb gravity
    this._settleAccumSec += dtSec;
    if (this._settleAccumSec >= 4.0) {
      this._settleAccumSec = 0;
      this._stepLooseSpoilSettling();
      if (this._sdfChangeSeq !== this._lastGrainSettleSeq) {
        this.settleDetachedSoilGrains(true);
      }
    }
  }

  _stepPheromoneField(field, decayPerSec, diffuseRatePerSec, dtSec, meta = null) {
    if (meta && !meta.active) return;
    const decayFactor = Math.exp(-decayPerSec * dtSec);
    // Clamp diffusion alpha for numerical stability across large dt steps
    const alpha = Math.min(0.22, diffuseRatePerSec * dtSec);
    const out = this._scratchField;

    const x0 = meta ? Math.max(0, meta.minFx - 1) : 0;
    const x1 = meta ? Math.min(FIELD_W - 1, meta.maxFx + 1) : FIELD_W - 1;
    const y0 = meta ? Math.max(0, meta.minFy - 1) : 0;
    const y1 = meta ? Math.min(FIELD_H - 1, meta.maxFy + 1) : FIELD_H - 1;

    let nMinFx = FIELD_W, nMaxFx = -1, nMinFy = FIELD_H, nMaxFy = -1;
    for (let fy = y0; fy <= y1; fy++) {
      const row = fy * FIELD_W;
      const up = fy > 0 ? row - FIELD_W : row;
      const dn = fy < FIELD_H - 1 ? row + FIELD_W : row;
      for (let fx = x0; fx <= x1; fx++) {
        const idx = row + fx;
        const c = field[idx];
        const l = fx > 0 ? field[idx - 1] : c;
        const r = fx < FIELD_W - 1 ? field[idx + 1] : c;
        const u = field[up + fx];
        const d = field[dn + fx];
        const avg = (l + r + u + d) * 0.25;
        let next = (c + (avg - c) * alpha) * decayFactor;
        if (next < 1e-4) {
          next = 0;
        } else {
          if (fx < nMinFx) nMinFx = fx;
          if (fx > nMaxFx) nMaxFx = fx;
          if (fy < nMinFy) nMinFy = fy;
          if (fy > nMaxFy) nMaxFy = fy;
        }
        out[idx] = next;
      }
    }
    if (meta) {
      for (let fy = y0; fy <= y1; fy++) {
        const row = fy * FIELD_W;
        field.set(out.subarray(row + x0, row + x1 + 1), row + x0);
      }
      meta.active = nMaxFx >= nMinFx;
      meta.minFx = nMinFx;
      meta.maxFx = nMaxFx;
      meta.minFy = nMinFy;
      meta.maxFy = nMaxFy;
    } else {
      field.set(out);
    }
  }

  _stepMoistureField(dtSec, tempC) {
    // Evaporation increases gently with room temperature
    const tempFactor = clamp((tempC - 14) / 10, 0.4, 1.8);
    // Very slow realistic drying: damp nest lasts several days before needing misting
    const evapPerSec = (0.045 / 86400) * tempFactor;
    const diffAlpha = Math.min(0.18, 0.00055 * dtSec);
    const gravPerSec = Math.min(0.02, 0.000045 * dtSec);
    const out = this._scratchField;
    const surfByFx = this._surfByFx;
    let minSurf = HEIGHT_MM;
    for (let fx = 0; fx < FIELD_W; fx++) {
      const xMM = (fx + 0.5) * WORLD.FIELD_MM;
      const s = this.surfaceY[clamp(Math.floor(xMM * CELLS_PER_MM), 0, GRID_W - 1)];
      surfByFx[fx] = s;
      if (s < minSurf) minSurf = s;
    }
    const minSurfFy = Math.max(0, Math.floor((minSurf - 1.5) / WORLD.FIELD_MM));
    if (minSurfFy > 0) {
      out.fill(0, 0, minSurfFy * FIELD_W);
    }

    for (let fy = minSurfFy; fy < FIELD_H; fy++) {
      const yMM = (fy + 0.5) * WORLD.FIELD_MM;
      const row = fy * FIELD_W;
      for (let fx = 0; fx < FIELD_W; fx++) {
        const idx = row + fx;
        const surf = surfByFx[fx];
        if (yMM < surf - 1.5) {
          out[idx] = 0;
          continue;
        }
        const c = this.moisture[idx];
        const l = fx > 0 ? this.moisture[idx - 1] : c;
        const r = fx < FIELD_W - 1 ? this.moisture[idx + 1] : c;
        const u = fy > 0 ? this.moisture[idx - FIELD_W] : c;
        const d = fy < FIELD_H - 1 ? this.moisture[idx + FIELD_W] : c;

        const avg = (l + r + u + d) * 0.25;
        let next = c + (avg - c) * diffAlpha;
        // Gentle downward gravity percolation from wetter upper cells
        if (fy > 0 && u > c) {
          next += (u - c) * gravPerSec * 0.6;
        }
        if (fy < FIELD_H - 1 && c > d) {
          next -= (c - d) * gravPerSec * 0.6;
        }

        const depth = Math.max(0, yMM - surf);
        if (depth < 14) {
          next -= evapPerSec * (1 + (14 - depth) * 0.45) * dtSec;
        } else if (depth < 65) {
          next -= evapPerSec * 0.45 * dtSec;
        } else {
          next -= evapPerSec * 0.16 * dtSec;
        }

        // Bottom gravel retains faint residual baseline humidity
        const floorMin = depth > 142 ? 0.14 : 0.02;
        out[idx] = clamp(next, floorMin, 0.96);
      }
    }
    this.moisture.set(out);
  }

  _stepLooseSpoilSettling() {
    // Drop unsupported contiguous surface spoil stacks downward until resting on solid soil; remove if underground
    for (let gx = 8; gx < GRID_W - 8; gx++) {
      if (this.isOverOpenShaft(gx)) continue;
      let topGy = Math.floor(this.surfaceY[gx] * CELLS_PER_MM);
      if (topGy < 6 || topGy >= GRID_H - 8) continue;
      if (this.soilType[topGy * GRID_W + gx] !== SOIL.SPOIL) continue;
      let botGy = topGy;
      while (botGy + 1 < GRID_H - 6 && this.soilType[(botGy + 1) * GRID_W + gx] === SOIL.SPOIL) {
        botGy++;
      }
      if (this.soilType[(botGy + 1) * GRID_W + gx] !== SOIL.AIR) continue;

      const natY = this.getNaturalSurfaceYMM(gx / CELLS_PER_MM);
      const variants = [];
      for (let gy = botGy; gy >= topGy; gy--) {
        variants.push(this.soilVariant[gy * GRID_W + gx]);
        this._setCell(gx, gy, SOIL.AIR, 0, true);
      }
      let floorGy = botGy + 1;
      while (floorGy + 1 < GRID_H - 6 && this.soilType[(floorGy + 1) * GRID_W + gx] === SOIL.AIR) {
        floorGy++;
      }
      let curLandGy = floorGy;
      for (let i = 0; i < variants.length && curLandGy >= 6; i++) {
        if (curLandGy / CELLS_PER_MM <= natY + 1.5 && this.soilType[curLandGy * GRID_W + gx] === SOIL.AIR) {
          this._setCell(gx, curLandGy, SOIL.SPOIL, variants[i], true);
          curLandGy--;
        }
      }
      this.recomputeSurfaceColumn(gx);
    }
    this.relaxSpoilSlopes(2, true);
  }

  settleDetachedSoilGrains(recordDirty = true, maxGrainCells = 14) {
    if (!this._grainVisited) {
      this._grainVisited = new Uint16Array(CELL_COUNT);
      this._grainCompVisited = new Uint16Array(CELL_COUNT);
      this._grainStack = new Int32Array(CELL_COUNT);
      this._grainStamp = 0;
    }
    this._grainStamp++;
    if (this._grainStamp >= 65535) {
      this._grainVisited.fill(0);
      this._grainCompVisited.fill(0);
      this._grainStamp = 1;
    }
    const stamp = this._grainStamp;
    const visited = this._grainVisited;
    const compVisited = this._grainCompVisited;
    const stack = this._grainStack;
    let sp = 0;

    // Seed flood-fill from grounded tank boundaries (bottom, left, right)
    for (let gx = 0; gx < GRID_W; gx++) {
      const idx = (GRID_H - 1) * GRID_W + gx;
      if (this.soilType[idx] !== SOIL.AIR && visited[idx] !== stamp) {
        visited[idx] = stamp;
        stack[sp++] = idx;
      }
    }
    for (let gy = 0; gy < GRID_H; gy++) {
      const lIdx = gy * GRID_W;
      if (this.soilType[lIdx] !== SOIL.AIR && visited[lIdx] !== stamp) {
        visited[lIdx] = stamp;
        stack[sp++] = lIdx;
      }
      const rIdx = gy * GRID_W + (GRID_W - 1);
      if (this.soilType[rIdx] !== SOIL.AIR && visited[rIdx] !== stamp) {
        visited[rIdx] = stamp;
        stack[sp++] = rIdx;
      }
    }

    while (sp > 0) {
      const cur = stack[--sp];
      const gx = cur % GRID_W;
      const gy = (cur - gx) / GRID_W;
      if (gx > 0 && this.soilType[cur - 1] !== SOIL.AIR && visited[cur - 1] !== stamp) {
        visited[cur - 1] = stamp;
        stack[sp++] = cur - 1;
      }
      if (gx + 1 < GRID_W && this.soilType[cur + 1] !== SOIL.AIR && visited[cur + 1] !== stamp) {
        visited[cur + 1] = stamp;
        stack[sp++] = cur + 1;
      }
      if (gy > 0 && this.soilType[cur - GRID_W] !== SOIL.AIR && visited[cur - GRID_W] !== stamp) {
        visited[cur - GRID_W] = stamp;
        stack[sp++] = cur - GRID_W;
      }
      if (gy + 1 < GRID_H && this.soilType[cur + GRID_W] !== SOIL.AIR && visited[cur + GRID_W] !== stamp) {
        visited[cur + GRID_W] = stamp;
        stack[sp++] = cur + GRID_W;
      }
    }

    let minSurfGy = GRID_H;
    for (let gx = 0; gx < GRID_W; gx++) {
      const sg = Math.floor(this.surfaceY[gx] * CELLS_PER_MM);
      if (sg < minSurfGy) minSurfGy = sg;
    }
    const scanStartGy = Math.max(0, minSurfGy - 2);
    const affectedCols = new Set();
    let settled = 0;

    for (let gy = scanStartGy; gy < GRID_H - 1; gy++) {
      const row = gy * GRID_W;
      for (let gx = 1; gx < GRID_W - 1; gx++) {
        const start = row + gx;
        if (this.soilType[start] === SOIL.AIR || visited[start] === stamp || compVisited[start] === stamp) continue;

        const comp = [];
        let hasCohesiveRock = false;
        const q = [start];
        compVisited[start] = stamp;
        while (q.length > 0) {
          const cur = q.pop();
          const t = this.soilType[cur];
          if (t === SOIL.STONE || t === SOIL.GRAVEL) hasCohesiveRock = true;
          comp.push(cur);
          const cx = cur % GRID_W;
          const cy = (cur - cx) / GRID_W;
          if (cx > 0 && this.soilType[cur - 1] !== SOIL.AIR && visited[cur - 1] !== stamp && compVisited[cur - 1] !== stamp) {
            compVisited[cur - 1] = stamp;
            q.push(cur - 1);
          }
          if (cx + 1 < GRID_W && this.soilType[cur + 1] !== SOIL.AIR && visited[cur + 1] !== stamp && compVisited[cur + 1] !== stamp) {
            compVisited[cur + 1] = stamp;
            q.push(cur + 1);
          }
          if (cy > 0 && this.soilType[cur - GRID_W] !== SOIL.AIR && visited[cur - GRID_W] !== stamp && compVisited[cur - GRID_W] !== stamp) {
            compVisited[cur - GRID_W] = stamp;
            q.push(cur - GRID_W);
          }
          if (cy + 1 < GRID_H && this.soilType[cur + GRID_W] !== SOIL.AIR && visited[cur + GRID_W] !== stamp && compVisited[cur + GRID_W] !== stamp) {
            compVisited[cur + GRID_W] = stamp;
            q.push(cur + GRID_W);
          }
        }

        // Preserve cohesive soil sections, stone, and gravel
        if (hasCohesiveRock || comp.length > maxGrainCells) continue;

        const grains = comp.map((idx) => {
          const cx = idx % GRID_W;
          const cy = (idx - cx) / GRID_W;
          return { gx: cx, gy: cy, type: this.soilType[idx], variant: this.soilVariant[idx] };
        });
        grains.sort((a, b) => b.gy - a.gy || a.gx - b.gx);

        for (const g of grains) {
          this._setCell(g.gx, g.gy, SOIL.AIR, 0, recordDirty);
          affectedCols.add(g.gx);
        }

        for (const g of grains) {
          let landGx = g.gx;
          let landGy = g.gy;
          while (landGy + 1 < GRID_H - 6) {
            if (this.soilType[(landGy + 1) * GRID_W + landGx] === SOIL.AIR) {
              landGy++;
              continue;
            }
            const curYMM = landGy / CELLS_PER_MM;
            const underground = curYMM > this.getNaturalSurfaceYMM(landGx / CELLS_PER_MM) + 2.0;
            const leftX = landGx - 1;
            const rightX = landGx + 1;
            const canLeft =
              leftX > 6 &&
              (underground || !this.isOverOpenShaft(leftX)) &&
              this.soilType[(landGy + 1) * GRID_W + leftX] === SOIL.AIR;
            const canRight =
              rightX < GRID_W - 7 &&
              (underground || !this.isOverOpenShaft(rightX)) &&
              this.soilType[(landGy + 1) * GRID_W + rightX] === SOIL.AIR;
            if (canLeft && canRight) {
              landGx += ((landGx + landGy) & 1) === 0 ? -1 : 1;
              landGy++;
            } else if (canLeft) {
              landGx = leftX;
              landGy++;
            } else if (canRight) {
              landGx = rightX;
              landGy++;
            } else {
              break;
            }
          }
          const underground = landGy / CELLS_PER_MM > this.getNaturalSurfaceYMM(landGx / CELLS_PER_MM) + 1.5;
          const placeType = underground && g.type === SOIL.SPOIL ? SOIL.SAND : g.type;
          if (this.soilType[landGy * GRID_W + landGx] === SOIL.AIR) {
            const landIdx = landGy * GRID_W + landGx;
            this._setCell(landGx, landGy, placeType, g.variant, recordDirty);
            visited[landIdx] = stamp;
            compVisited[landIdx] = stamp;
            affectedCols.add(landGx);
          }
          settled++;
        }
      }
    }

    for (const gx of affectedCols) {
      this.recomputeSurfaceColumn(gx);
    }
    this._lastGrainSettleSeq = this._sdfChangeSeq;
    return settled;
  }

  getMetadata() {
    return {
      seed: this.seed,
      entranceX: this.entranceX,
      middenX: this.middenX,
      waterDish: this.waterDish,
      chambers: this.chambers,
      shaftNodes: this.shaftNodes,
      envAccumSec: this._envAccumSec,
      settleAccumSec: this._settleAccumSec,
    };
  }

  setMetadata(meta) {
    this.seed = meta.seed >>> 0;
    this.entranceX = meta.entranceX ?? 160;
    this.middenX = meta.middenX ?? 286;
    this.waterDish = meta.waterDish
      ? {
          x: meta.waterDish.x ?? 34,
          widthMM: meta.waterDish.widthMM ?? 16,
          heightMM: meta.waterDish.heightMM ?? 4.0,
          level: clamp(meta.waterDish.level ?? 0.78, 0, meta.waterDish.capacity ?? 1.0),
          capacity: meta.waterDish.capacity ?? 1.0,
        }
      : { x: 34, widthMM: 16, heightMM: 4.0, level: 0.78, capacity: 1.0 };
    this.chambers = Array.isArray(meta.chambers) ? meta.chambers : [];
    this.shaftNodes = Array.isArray(meta.shaftNodes) ? meta.shaftNodes : [];
    this._envAccumSec = meta.envAccumSec ?? 0;
    this._settleAccumSec = meta.settleAccumSec ?? 0;
    // Re-bridge entrance mouth whenever entranceX or seed is restored
    this.recomputeSurfaceProfile();
  }

  /**
   * Binary layout (exact byte lengths):
   * - soilType: CELL_COUNT bytes (Uint8)
   * - soilVariant: CELL_COUNT bytes (Uint8)
   * - moisture: FIELD_COUNT * 4 bytes (Float32LE)
   * - pheromoneTrail: FIELD_COUNT * 4 bytes (Float32LE)
   * - pheromoneHome: FIELD_COUNT * 4 bytes (Float32LE)
   * - pheromoneBrood: FIELD_COUNT * 4 bytes (Float32LE)
   * - pheromoneAlarm: FIELD_COUNT * 4 bytes (Float32LE)
   */
  serializeBinary() {
    const fBytes = FIELD_COUNT * 4;
    const total = CELL_COUNT * 2 + fBytes * 5;
    const buf = Buffer.allocUnsafe(total);
    let offset = 0;

    buf.set(this.soilType, offset);
    offset += CELL_COUNT;
    buf.set(this.soilVariant, offset);
    offset += CELL_COUNT;

    const writeF32 = (arr) => {
      Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).copy(buf, offset);
      offset += fBytes;
    };
    writeF32(this.moisture);
    writeF32(this.pheromoneTrail);
    writeF32(this.pheromoneHome);
    writeF32(this.pheromoneBrood);
    writeF32(this.pheromoneAlarm);

    return buf;
  }

  deserializeBinary(buf) {
    const fBytes = FIELD_COUNT * 4;
    const expected = CELL_COUNT * 2 + fBytes * 5;
    if (buf.length !== expected) {
      throw new Error(`Invalid world binary size: expected ${expected}, got ${buf.length}`);
    }
    let offset = 0;
    this.soilType.set(buf.subarray(offset, offset + CELL_COUNT));
    offset += CELL_COUNT;
    this.soilVariant.set(buf.subarray(offset, offset + CELL_COUNT));
    offset += CELL_COUNT;

    const readF32 = (target) => {
      const slice = buf.subarray(offset, offset + fBytes);
      Buffer.from(target.buffer, target.byteOffset, target.byteLength).set(slice);
      offset += fBytes;
    };
    readF32(this.moisture);
    readF32(this.pheromoneTrail);
    readF32(this.pheromoneHome);
    readF32(this.pheromoneBrood);
    readF32(this.pheromoneAlarm);

    this._recomputePheroMeta(this.pheromoneTrail, this._pheroMeta.trail);
    this._recomputePheroMeta(this.pheromoneHome, this._pheroMeta.home);
    this._recomputePheroMeta(this.pheromoneBrood, this._pheroMeta.brood);
    this._recomputePheroMeta(this.pheromoneAlarm, this._pheroMeta.alarm);

    this.dirtyCells.clear();
    this.recomputeSurfaceProfile();
    this.recountOpenCells();
    this._sdfFullRebuild = true;
    this._sdfChangeSeq++;
    this._terrainChangeSeq++;
  }

  /**
   * Compact binary payload sent to browser via GET /api/terrain
   * soilType (CELL_COUNT) + soilVariant (CELL_COUNT) + quantized moisture (FIELD_COUNT bytes, 0..255)
   */
  serializeClientTerrain() {
    const total = CELL_COUNT * 2 + FIELD_COUNT;
    const buf = Buffer.allocUnsafe(total);
    buf.set(this.soilType, 0);
    buf.set(this.soilVariant, CELL_COUNT);
    const mOff = CELL_COUNT * 2;
    for (let i = 0; i < FIELD_COUNT; i++) {
      buf[mOff + i] = clamp(Math.round(this.moisture[i] * 255), 0, 255);
    }
    return buf;
  }

  getQuantizedOverlays() {
    const trail = new Uint8Array(FIELD_COUNT);
    const moisture = new Uint8Array(FIELD_COUNT);
    for (let i = 0; i < FIELD_COUNT; i++) {
      trail[i] = clamp(Math.round(this.pheromoneTrail[i] * 255), 0, 255);
      moisture[i] = clamp(Math.round(this.moisture[i] * 255), 0, 255);
    }
    return {
      trail: Buffer.from(trail).toString('base64'),
      moisture: Buffer.from(moisture).toString('base64'),
    };
  }
}
