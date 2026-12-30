import { WORLD, CASTE, BROOD_STAGE, FOOD_TYPE, ANT_STATE, CARRY } from '../config.mjs';
import { getFoodVisualVariant, getFoodMassScale, FOOD_REST_OFFSET_MM } from '../../public/js/food-visuals.js';
import { getWorldSDF, GLASS_STAND_Z } from './world-sdf.mjs';
import {
  hasValidSyncedFrame,
  getAntFrameReadOnly,
  orthonormalizeFrame,
  rotateVecFromTo,
  legacyPoseToFrame,
  stampFrameSync,
} from './frame3d.mjs';
import {
  getAntSensoryProfile,
  perceiveNearbyAnts,
  getDirectionalLaneSign,
} from './sensing.mjs';

const WORKER_FOOT_MM = 0.80;
const QUEEN_FOOT_MM = 0.95;
const QUEEN_Z_LIMIT = 3.0;
const WORKER_Z_LIMIT = 4.35;
const SOLID_EPS = 1e-4;
const FOOD_CONTACT_EPS = 0.012;
const X_BUCKET_MM = 4;
const X_BUCKET_COUNT = Math.ceil(WORLD.WIDTH_MM / X_BUCKET_MM);
const FOOD_COMPASS_16 = Array.from({ length: 16 }, (_, k) => {
  const a = (k / 16) * Math.PI * 2;
  return [Math.cos(a), Math.sin(a)];
});

export function createFoodXBuckets() {
  const buckets = new Array(X_BUCKET_COUNT);
  for (let i = 0; i < X_BUCKET_COUNT; i++) buckets[i] = [];
  return {
    buckets,
    items: [],
    stampArr: new Uint32Array(64),
    stamp: 0,
  };
}

export function insertFoodXBucket(index, item) {
  const slot = index.items.length;
  index.items.push(item);
  if (slot >= index.stampArr.length) {
    const next = new Uint32Array(Math.max(slot + 1, index.stampArr.length * 2));
    next.set(index.stampArr);
    index.stampArr = next;
  }
  const rx = item.rx || 0;
  let b0 = Math.floor((item.x - rx) / X_BUCKET_MM);
  let b1 = Math.floor((item.x + rx) / X_BUCKET_MM);
  if (b0 < 0) b0 = 0;
  else if (b0 >= X_BUCKET_COUNT) b0 = X_BUCKET_COUNT - 1;
  if (b1 < 0) b1 = 0;
  else if (b1 >= X_BUCKET_COUNT) b1 = X_BUCKET_COUNT - 1;
  const buckets = index.buckets;
  for (let b = b0; b <= b1; b++) {
    buckets[b].push(slot);
  }
}

export function queryFoodXBuckets(index, minX, maxX, out = []) {
  out.length = 0;
  let b0 = Math.floor(minX / X_BUCKET_MM);
  let b1 = Math.floor(maxX / X_BUCKET_MM);
  if (b0 < 0) b0 = 0;
  else if (b0 >= X_BUCKET_COUNT) b0 = X_BUCKET_COUNT - 1;
  if (b1 < 0) b1 = 0;
  else if (b1 >= X_BUCKET_COUNT) b1 = X_BUCKET_COUNT - 1;
  let stamp = index.stamp + 1;
  if (stamp >= 0xffffffff) {
    index.stampArr.fill(0);
    stamp = 1;
  }
  index.stamp = stamp;
  const stampArr = index.stampArr;
  const buckets = index.buckets;
  const items = index.items;
  for (let b = b0; b <= b1; b++) {
    const list = buckets[b];
    for (let i = 0; i < list.length; i++) {
      const slot = list[i];
      if (stampArr[slot] !== stamp) {
        stampArr[slot] = stamp;
        out.push(items[slot]);
      }
    }
  }
  return out;
}

export function buildSolidObjectIndex(solidObjects) {
  if (!solidObjects) return null;
  const idx = createFoodXBuckets();
  for (let i = 0; i < solidObjects.length; i++) {
    insertFoodXBucket(idx, solidObjects[i]);
  }
  if (Object.prototype.hasOwnProperty.call(solidObjects, '_xIndex')) {
    solidObjects._xIndex = idx;
    solidObjects._xIndexDirty = false;
  } else {
    Object.defineProperty(solidObjects, '_xIndex', {
      value: idx,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    Object.defineProperty(solidObjects, '_xIndexDirty', {
      value: false,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  return idx;
}

export function invalidateSolidObjectIndex(solidObjects) {
  if (solidObjects && solidObjects._xIndex) {
    solidObjects._xIndexDirty = true;
  }
}

export function getSolidObjectsInXRange(solidObjects, minX, maxX, out = []) {
  if (!solidObjects || solidObjects.length === 0) {
    out.length = 0;
    return out;
  }
  if (solidObjects.length <= 16) return solidObjects;
  if (!solidObjects._xIndex || solidObjects._xIndexDirty) {
    buildSolidObjectIndex(solidObjects);
  }
  return queryFoodXBuckets(solidObjects._xIndex, minX, maxX, out);
}

function foodTypeCode(type) {
  if (type === FOOD_TYPE.SEEDS) return 1;
  if (type === FOOD_TYPE.PROTEIN) return 2;
  if (type === FOOD_TYPE.HONEY) return 3;
  if (type === FOOD_TYPE.BREAD) return 4;
  if (type === FOOD_TYPE.CHAFF) return 5;
  return 6;
}

export function captureFoodEquil(colony, world) {
  const food = colony?.food || [];
  let count = 0;
  for (let i = 0; i < food.length; i++) {
    const f = food[i];
    if (!f || (f.carriedBy !== null && f.carriedBy !== undefined)) continue;
    if (f.type === FOOD_TYPE.WATER || (f.mass ?? 0) <= 0.01) continue;
    if (f._falling || (f._noRiseTicks || 0) > 0 || Number.isFinite(f._noRiseCy)) return null;
    count++;
  }
  const ids = new Int32Array(count);
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const zs = new Float64Array(count);
  const masses = new Float64Array(count);
  const maxMasses = new Float64Array(count);
  const flags = new Uint8Array(count);
  let k = 0;
  for (let i = 0; i < food.length; i++) {
    const f = food[i];
    if (!f || (f.carriedBy !== null && f.carriedBy !== undefined)) continue;
    if (f.type === FOOD_TYPE.WATER || (f.mass ?? 0) <= 0.01) continue;
    ids[k] = f.id | 0;
    xs[k] = f.x;
    ys[k] = f.y;
    zs[k] = Number.isFinite(f.z) ? f.z : -999999;
    masses[k] = f.mass;
    maxMasses[k] = f.maxMass ?? 1;
    flags[k] = (f.stored ? 1 : 0) | (foodTypeCode(f.type) << 1);
    k++;
  }
  return {
    terrainSeq: world ? (world._terrainChangeSeq || 0) : -1,
    dishX: world?.waterDish ? world.waterDish.x : -1,
    dishW: world?.waterDish ? world.waterDish.widthMM : -1,
    count,
    ids,
    xs,
    ys,
    zs,
    masses,
    maxMasses,
    flags,
  };
}

export function matchesFoodEquil(colony, world, eq) {
  if (!eq) return false;
  if (eq.terrainSeq !== (world ? (world._terrainChangeSeq || 0) : -1)) return false;
  if (eq.dishX !== (world?.waterDish ? world.waterDish.x : -1)) return false;
  if (eq.dishW !== (world?.waterDish ? world.waterDish.widthMM : -1)) return false;
  const food = colony?.food || [];
  const count = eq.count;
  const ids = eq.ids;
  const xs = eq.xs;
  const ys = eq.ys;
  const zs = eq.zs;
  const masses = eq.masses;
  const maxMasses = eq.maxMasses;
  const flags = eq.flags;
  let k = 0;
  for (let i = 0; i < food.length; i++) {
    const f = food[i];
    if (!f || (f.carriedBy !== null && f.carriedBy !== undefined)) continue;
    if (f.type === FOOD_TYPE.WATER || (f.mass ?? 0) <= 0.01) continue;
    if (k >= count) return false;
    if (f._falling || (f._noRiseTicks || 0) > 0 || Number.isFinite(f._noRiseCy)) return false;
    if (ids[k] !== (f.id | 0)) return false;
    if (xs[k] !== f.x || ys[k] !== f.y) return false;
    const fz = Number.isFinite(f.z) ? f.z : -999999;
    if (zs[k] !== fz) return false;
    if (masses[k] !== f.mass || maxMasses[k] !== (f.maxMass ?? 1)) return false;
    const fl = (f.stored ? 1 : 0) | (foodTypeCode(f.type) << 1);
    if (flags[k] !== fl) return false;
    k++;
  }
  return k === count;
}

export function getFoodZLimits(f) {
  if (f?.type === FOOD_TYPE.HONEY) return { minZ: -1.4, maxZ: 1.4 };
  if (f?.stored) return { minZ: -2.4, maxZ: 2.6 };
  return { minZ: -2.8, maxZ: 2.8 };
}

function applyFoodPos(item, bounds, x, cy, z) {
  const dy = cy - bounds.y;
  item.x = x;
  item.y += dy;
  item.z = z;
  bounds.x = x;
  bounds.y = cy;
  bounds.z = z;
  bounds.topY = cy - bounds.ry;
  bounds.bottomY = cy + bounds.ry;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(a) {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function angleDiff(a, b) {
  return wrapAngle(b - a);
}

function lerpAngle(a, b, t) {
  return a + angleDiff(a, b) * t;
}

function turnEase(tp) {
  const c = clamp(tp, 0, 1);
  return 0.70 * c + 0.30 * (c * c * (3 - 2 * c));
}

export function getFoodZ(f) {
  if (f && Number.isFinite(f.z)) return f.z;
  const variant = getFoodVisualVariant(f?.type || FOOD_TYPE.SEEDS, f?.id ?? 0);
  return f?.stored ? variant.storedZOff : variant.zOff;
}

export function getBroodZ(b) {
  if (b && Number.isFinite(b.z)) return b.z;
  return ((((b?.id ?? 0) * 11) % 5) - 2) * 0.7;
}

export function getCorpseZ(c) {
  if (c && Number.isFinite(c.z)) return c.z;
  return -0.6;
}

export function getAntGasterGeometry(ant) {
  const isQueen = ant?.caste === CASTE.QUEEN;
  const s = isQueen ? 4.45 : 2.75;
  const cropFull = clamp((ant?.cropCarbs || 0) + (ant?.cropProtein || 0), 0, 1);
  const physo = 1.0 + cropFull * 0.26;
  if (!isQueen) {
    return {
      isQueen: false,
      s,
      physo,
      waistDist: 0.14 * s,
      centerOff: 0.46 * s,
      dorsalMM: 0.22,
      tipDist: (0.46 + 0.406 * physo) * s,
      rxMM: 0.39 * physo * s,
      ryMM: 0.25 * physo * s,
      rzMM: 0.27 * physo * s,
      mainOff: (0.46 - 0.04 * physo) * s,
      mainR: clamp(0.75 * physo, 0.75, 0.95),
      tipOff: (0.46 + 0.24 * physo) * s,
      tipDorsalMM: 0.22,
      tipR: clamp(0.54 * physo, 0.54, 0.68),
    };
  }
  return {
    isQueen: true,
    s,
    physo,
    waistDist: 0.14 * s,
    centerOff: 0.51 * s,
    dorsalMM: 1.15,
    tipDist: (0.51 + 0.562 * physo) * s,
    rxMM: 0.54 * physo * s,
    ryMM: 0.36 * physo * s,
    rzMM: 0.39 * physo * s,
    mainOff: (0.51 - 0.06 * physo) * s,
    mainR: clamp(1.62 * physo, 1.62, 2.04),
    tipOff: (0.51 + 0.335 * physo) * s,
    tipDorsalMM: 0.98,
    tipR: clamp(1.12 * physo, 1.12, 1.41),
  };
}

export function getAntBodyRadiusZ(ant) {
  return getAntGasterGeometry(ant).mainR;
}

const GASTER_PROBE_RINGS = Object.freeze([
  { x: 0.56, y: 0.055, ry: 0.94, rz: 0.95, fb: 0.15, diag: true },
  { x: 0.26, y: 0.055, ry: 1.02, rz: 1.02, fb: 0.16, diag: true },
  { x: -0.06, y: 0.04, ry: 1.01, rz: 1.01, fb: 0.16, diag: true },
  { x: -0.42, y: -0.01, ry: 0.88, rz: 0.88, fb: 0.13, diag: true },
  { x: -0.66, y: -0.048, ry: 0.71, rz: 0.71, fb: 0, diag: true },
  { x: -0.84, y: -0.078, ry: 0.49, rz: 0.49, fb: 0, diag: true },
]);

function rotYZMatrix(ay, az) {
  const cy = Math.cos(ay);
  const sy = Math.sin(ay);
  const cz = Math.cos(az);
  const sz = Math.sin(az);
  return [
    cy * cz, -cy * sz, sy,
    sz, cz, 0,
    -sy * cz, sy * sz, cy,
  ];
}

function mulMat3(a, b) {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function computeDefaultTurnGasterYaw(ant, isQueen, s) {
  const tp = clamp(ant.turnProgress, 0, 1);
  const u = turnEase(tp);
  const turnSign = ant.turnDir === 1 ? 1 : -1;
  const fromFl =
    typeof ant.turnFromFacingLeft === 'boolean'
      ? ant.turnFromFacingLeft
      : Boolean(ant.facingLeft);
  const yawStart = fromFl ? turnSign * Math.PI : 0;
  const yawEnd = fromFl ? 0 : turnSign * Math.PI;
  const turnYawDir = Math.sign(yawEnd - yawStart);
  const turnR = Math.max(
    0.55,
    ant.turnRadius ?? (isQueen ? 2.2 : 2.0) * clamp(ant.turnArcScale ?? 1.0, 0.35, 1.0)
  );
  const envGaster = Math.pow(Math.sin(clamp((u - 0.08) / 0.92, 0, 1) * Math.PI), 0.6);
  const gasterLag = Math.min(0.68, Math.atan2((isQueen ? 0.64 : 0.60) * s, turnR)) * envGaster;
  return -turnYawDir * gasterLag;
}

export function getAntGasterSoilProbes(
  ant,
  testAngle = undefined,
  testGasterAngle = undefined,
  overridePos = null,
  opts = null
) {
  const g = getAntGasterGeometry(ant);
  const isQueen = g.isQueen;
  const s = g.s;
  const physo = g.physo;
  const bx = overridePos ? overridePos.x : ant.x;
  const by = overridePos ? overridePos.y : ant.y;
  const ang = wrapAngle(testAngle ?? ant.angle ?? 0);
  const ga = wrapAngle(testGasterAngle ?? ant.gasterAngle ?? ang);
  const sf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
  const flip = ant.facingLeft ? -1 : 1;
  const isTurning = (ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1;

  let fr;
  let gPitch;
  let gYaw;
  if (opts?.frame) {
    fr = opts.frame;
    gPitch = clamp(opts.gasterPitch ?? ant.gasterPitch ?? 0, -0.78, 0.78);
    gYaw = clamp(opts.gasterYaw ?? ant.gasterYaw ?? 0, -0.70, 0.70);
  } else if (
    opts?.useLiveFrame ||
    (testAngle === undefined && testGasterAngle === undefined && hasValidSyncedFrame(ant))
  ) {
    fr = hasValidSyncedFrame(ant)
      ? orthonormalizeFrame(ant.nx, ant.ny, ant.nz, ant.fx, ant.fy, ant.fz)
      : legacyPoseToFrame(ant);
    if (isTurning) {
      const defYaw = computeDefaultTurnGasterYaw(ant, isQueen, s);
      gPitch = clamp(opts?.gasterPitch ?? ant.gasterPitch ?? 0, -0.78, 0.78);
      gYaw = clamp(opts?.gasterYaw ?? ant.gasterYaw ?? defYaw, -0.70, 0.70);
    } else {
      const defPitch = sf !== 0 ? 0 : clamp(angleDiff(ang, ga) * flip, -0.78, 0.78);
      const defYaw = sf !== 0 ? clamp(-sf * angleDiff(ang, ga), -0.70, 0.70) : 0;
      gPitch = clamp(opts?.gasterPitch ?? ant.gasterPitch ?? defPitch, -0.78, 0.78);
      gYaw = clamp(opts?.gasterYaw ?? ant.gasterYaw ?? defYaw, -0.70, 0.70);
    }
  } else if (isTurning) {
    fr = legacyPoseToFrame(ant);
    const defYaw = computeDefaultTurnGasterYaw(ant, isQueen, s);
    gPitch = clamp(opts?.gasterPitch ?? ant.gasterPitch ?? 0, -0.78, 0.78);
    gYaw = clamp(opts?.gasterYaw ?? ant.gasterYaw ?? defYaw, -0.70, 0.70);
  } else if (sf !== 0) {
    fr = orthonormalizeFrame(0, 0, sf, Math.cos(ang), Math.sin(ang), 0);
    gPitch = 0;
    gYaw = clamp(-sf * angleDiff(ang, ga), -0.70, 0.70);
  } else if (
    hasValidSyncedFrame(ant) &&
    Math.abs(ant.nz || 0) > 0.08 &&
    Math.abs(angleDiff(ang, ant.angle || 0)) < 1e-4
  ) {
    fr = orthonormalizeFrame(ant.nx, ant.ny, ant.nz, ant.fx, ant.fy, ant.fz);
    gPitch = clamp(angleDiff(ang, ga) * flip, -0.78, 0.78);
    gYaw = Number.isFinite(ant.gasterYaw) ? clamp(ant.gasterYaw, -0.70, 0.70) : 0;
  } else {
    fr = orthonormalizeFrame(Math.sin(ang) * flip, -Math.cos(ang) * flip, 0, Math.cos(ang), Math.sin(ang), 0);
    gPitch = clamp(angleDiff(ang, ga) * flip, -0.78, 0.78);
    gYaw = 0;
  }

  // Exact Three.js gaster hierarchy from public/js/ant-3d.js
  const thoraxY = isQueen ? 0.1265 : 0;
  const hX = isQueen ? -0.39 : -0.34;
  const hY = isQueen ? 0.08 : 0.02;
  const hRotZ = isQueen ? -0.15 : -0.11;
  const gRx = (isQueen ? 0.54 : 0.39) * physo;
  const gRy = (isQueen ? 0.36 : 0.25) * physo;
  const gRz = (isQueen ? 0.39 : 0.27) * physo;

  const rH = rotYZMatrix(0, hRotZ);
  const rP = rotYZMatrix(gYaw * 0.55, -gPitch * 0.55);
  const rW = rotYZMatrix(gYaw * 0.45, -gPitch * 0.45);
  const m = mulMat3(mulMat3(rW, rP), rH);

  // Origin O = R_w * (R_p * (hX, hY, 0) + (-0.12, 0, 0)) + (-0.14, 0.06 + thoraxY, 0)
  const rpHx = rP[0] * hX + rP[1] * hY - 0.12;
  const rpHy = rP[3] * hX + rP[4] * hY;
  const rpHz = rP[6] * hX + rP[7] * hY;
  const oX = rW[0] * rpHx + rW[1] * rpHy + rW[2] * rpHz - 0.14;
  const oY = rW[3] * rpHx + rW[4] * rpHy + rW[5] * rpHz + 0.06 + thoraxY;
  const oZ = rW[6] * rpHx + rW[7] * rpHy + rW[8] * rpHz;

  const fx = fr.fx;
  const fy = fr.fy;
  const nx = fr.nx;
  const ny = fr.ny;
  const rx = fr.rx;
  const ry = fr.ry;

  const emit = (vx, vy, vz) => {
    const lx = m[0] * vx + m[1] * vy + m[2] * vz + oX;
    const ly = m[3] * vx + m[4] * vy + m[5] * vz + oY;
    const lz = m[6] * vx + m[7] * vy + m[8] * vz + oZ;
    return {
      x: bx + s * (lx * fx + ly * nx + lz * rx),
      y: by + s * (lx * fy + ly * ny + lz * ry),
    };
  };

  const pad = 0.05 / s;
  const nXY = Math.hypot(nx, ny);
  const rXY = Math.hypot(rx, ry);
  const hasZProj = rXY > 0.05 || Math.abs(gYaw) > 1e-4;
  const diagC = 0.70710678;
  const tipX = -1.04 * gRx;
  const tipY = -0.12 * gRy;
  const tipRy = 0.04 * gRy;
  const tipRz = 0.04 * gRz;
  const probes = [
    // Index 0 MUST remain the posterior gaster tip for callers (e.g. egg placement)
    emit(tipX - pad, tipY, 0),
    emit(0, 0.04 * gRy, 0),
  ];
  if (pad > 0) {
    probes.push(emit(tipX, tipY, 0));
  }
  probes.push(emit(tipX, tipY + tipRy, 0));
  probes.push(emit(tipX, tipY - tipRy, 0));
  if (hasZProj) {
    probes.push(emit(tipX, tipY, tipRz));
    probes.push(emit(tipX, tipY, -tipRz));
    probes.push(emit(tipX, tipY + tipRy * diagC, tipRz * diagC));
    probes.push(emit(tipX, tipY + tipRy * diagC, -tipRz * diagC));
    probes.push(emit(tipX, tipY - tipRy * diagC, tipRz * diagC));
    probes.push(emit(tipX, tipY - tipRy * diagC, -tipRz * diagC));
  }
  if (pad > 0) {
    if (nXY > 0.05) {
      probes.push(emit(tipX, tipY + tipRy + pad, 0));
      probes.push(emit(tipX, tipY - tipRy - pad, 0));
    }
    if (rXY > 0.05) {
      probes.push(emit(tipX, tipY, tipRz + pad));
      probes.push(emit(tipX, tipY, -(tipRz + pad)));
    }
  }

  for (let i = 0; i < GASTER_PROBE_RINGS.length; i++) {
    const rg = GASTER_PROBE_RINGS[i];
    const px = rg.x * gRx;
    const pyMid = rg.y * gRy;
    const pyTop0 = (rg.y + rg.ry) * gRy;
    const pyBot0 = (rg.y - rg.ry * (1 - rg.fb)) * gRy;
    const pzMax0 = rg.rz * gRz;
    const pyD0 = rg.y * gRy + rg.ry * diagC * gRy;
    const pyDB0 = rg.y * gRy - rg.ry * diagC * (1 - rg.fb * diagC) * gRy;
    const pzD0 = rg.rz * diagC * gRz;

    if (hasZProj) {
      // Emit all 8 exact unpadded rendered mesh vertices matching public/js/ant-3d.js
      probes.push(emit(px, pyMid, pzMax0));
      probes.push(emit(px, pyD0, pzD0));
      probes.push(emit(px, pyTop0, 0));
      probes.push(emit(px, pyD0, -pzD0));
      probes.push(emit(px, pyMid, -pzMax0));
      probes.push(emit(px, pyDB0, -pzD0));
      probes.push(emit(px, pyBot0, 0));
      probes.push(emit(px, pyDB0, pzD0));
    } else {
      probes.push(emit(px, pyTop0, 0));
      probes.push(emit(px, pyD0, 0));
      probes.push(emit(px, pyMid, 0));
      probes.push(emit(px, pyDB0, 0));
      probes.push(emit(px, pyBot0, 0));
    }

    // Outer padded envelope points to absorb packed quantization
    if (pad > 0) {
      if (nXY > 0.05) {
        probes.push(emit(px, pyTop0 + pad, 0));
        probes.push(emit(px, pyBot0 - pad, 0));
      }
      if (rXY > 0.05) {
        probes.push(emit(px, pyMid, pzMax0 + pad));
        probes.push(emit(px, pyMid, -(pzMax0 + pad)));
      }
      if (rg.diag && nXY > 0.15 && rXY > 0.15) {
        const pyD = pyD0 + pad * diagC;
        const pyDB = pyDB0 - pad * diagC;
        const pzD = pzD0 + pad * diagC;
        probes.push(emit(px, pyD, pzD));
        probes.push(emit(px, pyD, -pzD));
        probes.push(emit(px, pyDB, pzD));
        probes.push(emit(px, pyDB, -pzD));
      } else if (rg.diag && rXY > 0.05 && nXY <= 0.15) {
        const pzD = pzD0 + pad * diagC;
        probes.push(emit(px, pyD0, pzD));
        probes.push(emit(px, pyD0, -pzD));
        probes.push(emit(px, pyDB0, pzD));
        probes.push(emit(px, pyDB0, -pzD));
      }
    }
  }
  return probes;
}

export function isAntGasterSoilBlocked(
  ant,
  world,
  testAngle = undefined,
  testGasterAngle = undefined,
  overridePos = null,
  opts = null
) {
  if (!world) return false;
  const isQueen = ant?.caste === CASTE.QUEEN;
  const s = isQueen ? 4.45 : 2.75;
  const cropFull = clamp((ant?.cropCarbs || 0) + (ant?.cropProtein || 0), 0, 1);
  const physo = 1.0 + cropFull * 0.26;
  const bx = overridePos ? overridePos.x : ant.x;
  const by = overridePos ? overridePos.y : ant.y;
  const ang = wrapAngle(testAngle ?? ant.angle ?? 0);
  const ga = wrapAngle(testGasterAngle ?? ant.gasterAngle ?? ang);
  const sf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
  const flip = ant.facingLeft ? -1 : 1;
  const isTurning = (ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1;

  let fr;
  let gPitch;
  let gYaw;
  if (opts?.frame) {
    fr = opts.frame;
    gPitch = clamp(opts.gasterPitch ?? ant.gasterPitch ?? 0, -0.78, 0.78);
    gYaw = clamp(opts.gasterYaw ?? ant.gasterYaw ?? 0, -0.70, 0.70);
  } else if (
    opts?.useLiveFrame ||
    (testAngle === undefined && testGasterAngle === undefined && hasValidSyncedFrame(ant))
  ) {
    fr = hasValidSyncedFrame(ant)
      ? orthonormalizeFrame(ant.nx, ant.ny, ant.nz, ant.fx, ant.fy, ant.fz)
      : legacyPoseToFrame(ant);
    if (isTurning) {
      const defYaw = computeDefaultTurnGasterYaw(ant, isQueen, s);
      gPitch = clamp(opts?.gasterPitch ?? ant.gasterPitch ?? 0, -0.78, 0.78);
      gYaw = clamp(opts?.gasterYaw ?? ant.gasterYaw ?? defYaw, -0.70, 0.70);
    } else {
      const defPitch = sf !== 0 ? 0 : clamp(angleDiff(ang, ga) * flip, -0.78, 0.78);
      const defYaw = sf !== 0 ? clamp(-sf * angleDiff(ang, ga), -0.70, 0.70) : 0;
      gPitch = clamp(opts?.gasterPitch ?? ant.gasterPitch ?? defPitch, -0.78, 0.78);
      gYaw = clamp(opts?.gasterYaw ?? ant.gasterYaw ?? defYaw, -0.70, 0.70);
    }
  } else if (isTurning) {
    fr = legacyPoseToFrame(ant);
    const defYaw = computeDefaultTurnGasterYaw(ant, isQueen, s);
    gPitch = clamp(opts?.gasterPitch ?? ant.gasterPitch ?? 0, -0.78, 0.78);
    gYaw = clamp(opts?.gasterYaw ?? ant.gasterYaw ?? defYaw, -0.70, 0.70);
  } else if (sf !== 0) {
    fr = orthonormalizeFrame(0, 0, sf, Math.cos(ang), Math.sin(ang), 0);
    gPitch = 0;
    gYaw = clamp(-sf * angleDiff(ang, ga), -0.70, 0.70);
  } else if (
    hasValidSyncedFrame(ant) &&
    Math.abs(ant.nz || 0) > 0.08 &&
    Math.abs(angleDiff(ang, ant.angle || 0)) < 1e-4
  ) {
    fr = orthonormalizeFrame(ant.nx, ant.ny, ant.nz, ant.fx, ant.fy, ant.fz);
    gPitch = clamp(angleDiff(ang, ga) * flip, -0.78, 0.78);
    gYaw = Number.isFinite(ant.gasterYaw) ? clamp(ant.gasterYaw, -0.70, 0.70) : 0;
  } else {
    fr = orthonormalizeFrame(Math.sin(ang) * flip, -Math.cos(ang) * flip, 0, Math.cos(ang), Math.sin(ang), 0);
    gPitch = clamp(angleDiff(ang, ga) * flip, -0.78, 0.78);
    gYaw = 0;
  }

  const thoraxY = isQueen ? 0.1265 : 0;
  const hX = isQueen ? -0.39 : -0.34;
  const hY = isQueen ? 0.08 : 0.02;
  const hRotZ = isQueen ? -0.15 : -0.11;
  const gRx = (isQueen ? 0.54 : 0.39) * physo;
  const gRy = (isQueen ? 0.36 : 0.25) * physo;
  const gRz = (isQueen ? 0.39 : 0.27) * physo;

  const ch = Math.cos(hRotZ);
  const sh = Math.sin(hRotZ);
  const cyp = Math.cos(gYaw * 0.55);
  const syp = Math.sin(gYaw * 0.55);
  const czp = Math.cos(-gPitch * 0.55);
  const szp = Math.sin(-gPitch * 0.55);
  const p00 = cyp * czp, p01 = -cyp * szp, p02 = syp;
  const p10 = szp, p11 = czp;
  const p20 = -syp * czp, p21 = syp * szp, p22 = cyp;

  const cyw = Math.cos(gYaw * 0.45);
  const syw = Math.sin(gYaw * 0.45);
  const czw = Math.cos(-gPitch * 0.45);
  const szw = Math.sin(-gPitch * 0.45);
  const w00 = cyw * czw, w01 = -cyw * szw, w02 = syw;
  const w10 = szw, w11 = czw;
  const w20 = -syw * czw, w21 = syw * szw, w22 = cyw;

  const wp00 = w00 * p00 + w01 * p10 + w02 * p20;
  const wp01 = w00 * p01 + w01 * p11 + w02 * p21;
  const wp02 = w00 * p02 + w02 * p22;
  const wp10 = w10 * p00 + w11 * p10;
  const wp11 = w10 * p01 + w11 * p11;
  const wp12 = w10 * p02;
  const wp20 = w20 * p00 + w21 * p10 + w22 * p20;
  const wp21 = w20 * p01 + w21 * p11 + w22 * p21;
  const wp22 = w20 * p02 + w22 * p22;

  const m00 = wp00 * ch + wp01 * sh;
  const m01 = -wp00 * sh + wp01 * ch;
  const m02 = wp02;
  const m10 = wp10 * ch + wp11 * sh;
  const m11 = -wp10 * sh + wp11 * ch;
  const m12 = wp12;
  const m20 = wp20 * ch + wp21 * sh;
  const m21 = -wp20 * sh + wp21 * ch;
  const m22 = wp22;

  const rpHx = p00 * hX + p01 * hY - 0.12;
  const rpHy = p10 * hX + p11 * hY;
  const rpHz = p20 * hX + p21 * hY;
  const oX = w00 * rpHx + w01 * rpHy + w02 * rpHz - 0.14;
  const oY = w10 * rpHx + w11 * rpHy + 0.06 + thoraxY;
  const oZ = w20 * rpHx + w21 * rpHy + w22 * rpHz;

  const fx = fr.fx, fy = fr.fy;
  const nx = fr.nx, ny = fr.ny;
  const rx = fr.rx, ry = fr.ry;

  const hit = (vx, vy, vz) => {
    const lx = m00 * vx + m01 * vy + m02 * vz + oX;
    const ly = m10 * vx + m11 * vy + m12 * vz + oY;
    const lz = m20 * vx + m21 * vy + m22 * vz + oZ;
    return world.isSolidMM(bx + s * (lx * fx + ly * nx + lz * rx), by + s * (lx * fy + ly * ny + lz * ry));
  };

  // Fresh-SDF conservative quick-reject around gaster center (0, 0.04 * gRy, 0)
  const sdf = world._sdf;
  const pad = 0.05 / s;
  if (sdf && !world._sdfFullRebuild && sdf._builtSeq === world._sdfChangeSeq) {
    const cVy = 0.04 * gRy;
    const clx = m01 * cVy + oX;
    const cly = m11 * cVy + oY;
    const clz = m21 * cVy + oZ;
    const cx = bx + s * (clx * fx + cly * nx + clz * rx);
    const cy = by + s * (clx * fy + cly * ny + clz * ry);
    const dxMax = 1.04 * gRx + pad;
    const dyMax = 1.18 * gRy + pad;
    const dzMax = 1.02 * gRz + pad;
    const gMaxBoundR = s * Math.sqrt(dxMax * dxMax + dyMax * dyMax + dzMax * dzMax);
    const thresh = gMaxBoundR + 0.65;
    if (thresh < 7.9 && sdf._sampleSoilRaw(cx, cy) > thresh) {
      return false;
    }
  }

  const nXY = Math.hypot(nx, ny);
  const rXY = Math.hypot(rx, ry);
  const hasZProj = rXY > 0.05 || Math.abs(gYaw) > 1e-4;
  const diagC = 0.70710678;
  const tipX = -1.04 * gRx;
  const tipY = -0.12 * gRy;
  const tipRy = 0.04 * gRy;
  const tipRz = 0.04 * gRz;

  if (hit(tipX - pad, tipY, 0)) return true;
  if (hit(0, 0.04 * gRy, 0)) return true;
  if (pad > 0 && hit(tipX, tipY, 0)) return true;
  if (hit(tipX, tipY + tipRy, 0)) return true;
  if (hit(tipX, tipY - tipRy, 0)) return true;
  if (hasZProj) {
    if (hit(tipX, tipY, tipRz)) return true;
    if (hit(tipX, tipY, -tipRz)) return true;
    if (hit(tipX, tipY + tipRy * diagC, tipRz * diagC)) return true;
    if (hit(tipX, tipY + tipRy * diagC, -tipRz * diagC)) return true;
    if (hit(tipX, tipY - tipRy * diagC, tipRz * diagC)) return true;
    if (hit(tipX, tipY - tipRy * diagC, -tipRz * diagC)) return true;
  }
  if (pad > 0) {
    if (nXY > 0.05) {
      if (hit(tipX, tipY + tipRy + pad, 0)) return true;
      if (hit(tipX, tipY - tipRy - pad, 0)) return true;
    }
    if (rXY > 0.05) {
      if (hit(tipX, tipY, tipRz + pad)) return true;
      if (hit(tipX, tipY, -(tipRz + pad))) return true;
    }
  }

  for (let i = 0; i < GASTER_PROBE_RINGS.length; i++) {
    const rg = GASTER_PROBE_RINGS[i];
    const px = rg.x * gRx;
    const pyMid = rg.y * gRy;
    const pyTop0 = (rg.y + rg.ry) * gRy;
    const pyBot0 = (rg.y - rg.ry * (1 - rg.fb)) * gRy;
    const pzMax0 = rg.rz * gRz;
    const pyD0 = rg.y * gRy + rg.ry * diagC * gRy;
    const pyDB0 = rg.y * gRy - rg.ry * diagC * (1 - rg.fb * diagC) * gRy;
    const pzD0 = rg.rz * diagC * gRz;

    if (hasZProj) {
      if (hit(px, pyMid, pzMax0)) return true;
      if (hit(px, pyD0, pzD0)) return true;
      if (hit(px, pyTop0, 0)) return true;
      if (hit(px, pyD0, -pzD0)) return true;
      if (hit(px, pyMid, -pzMax0)) return true;
      if (hit(px, pyDB0, -pzD0)) return true;
      if (hit(px, pyBot0, 0)) return true;
      if (hit(px, pyDB0, pzD0)) return true;
    } else {
      if (hit(px, pyTop0, 0)) return true;
      if (hit(px, pyD0, 0)) return true;
      if (hit(px, pyMid, 0)) return true;
      if (hit(px, pyDB0, 0)) return true;
      if (hit(px, pyBot0, 0)) return true;
    }

    if (pad > 0) {
      if (nXY > 0.05) {
        if (hit(px, pyTop0 + pad, 0)) return true;
        if (hit(px, pyBot0 - pad, 0)) return true;
      }
      if (rXY > 0.05) {
        if (hit(px, pyMid, pzMax0 + pad)) return true;
        if (hit(px, pyMid, -(pzMax0 + pad))) return true;
      }
      if (rg.diag && nXY > 0.15 && rXY > 0.15) {
        const pyD = pyD0 + pad * diagC;
        const pyDB = pyDB0 - pad * diagC;
        const pzD = pzD0 + pad * diagC;
        if (hit(px, pyD, pzD)) return true;
        if (hit(px, pyD, -pzD)) return true;
        if (hit(px, pyDB, pzD)) return true;
        if (hit(px, pyDB, -pzD)) return true;
      } else if (rg.diag && rXY > 0.05 && nXY <= 0.15) {
        const pzD = pzD0 + pad * diagC;
        if (hit(px, pyD0, pzD)) return true;
        if (hit(px, pyD0, -pzD)) return true;
        if (hit(px, pyDB0, pzD)) return true;
        if (hit(px, pyDB0, -pzD)) return true;
      }
    }
  }
  return false;
}

export function computeGasterSoilPushInfo(
  ant,
  world,
  testAngle = undefined,
  testGasterAngle = undefined,
  overridePos = null,
  opts = null
) {
  if (!world) return null;
  const probes = getAntGasterSoilProbes(ant, testAngle, testGasterAngle, overridePos, opts);
  const bx = overridePos ? overridePos.x : ant.x;
  const by = overridePos ? overridePos.y : ant.y;
  let hitCount = 0;
  let sumNx = 0;
  let sumNy = 0;
  let maxDepth = 0;
  let sdf = null;

  for (let i = 0; i < probes.length; i++) {
    const p = probes[i];
    if (!world.isSolidMM(p.x, p.y)) continue;
    hitCount++;
    if (!sdf) sdf = getWorldSDF(world);
    const sd = sdf.sample(p.x, p.y, 0, 0, { includeGlass: false, includeDish: false });
    const depth = Math.max(0, -sd.soilDist);
    if (depth > maxDepth) maxDepth = depth;
    const gLen = Math.hypot(sd.nx, sd.ny);
    if (gLen > 1e-4) {
      sumNx += sd.nx / gLen;
      sumNy += sd.ny / gLen;
    } else {
      const fx = bx - p.x;
      const fy = by - p.y;
      const fLen = Math.hypot(fx, fy);
      if (fLen > 1e-4) {
        sumNx += fx / fLen;
        sumNy += fy / fLen;
      }
    }
  }
  if (hitCount === 0) return null;
  const nLen = Math.hypot(sumNx, sumNy);
  let avgNx;
  let avgNy;
  if (nLen > 1e-4) {
    avgNx = sumNx / nLen;
    avgNy = sumNy / nLen;
  } else {
    avgNx = 0;
    avgNy = -1;
  }
  return { hitCount, avgNx, avgNy, maxDepth };
}

function isAntZLocked(ant, lockSurfacePlaneZ) {
  return Boolean(
    lockSurfacePlaneZ &&
      ant?._needsGlassZLock &&
      (ant?.surfacePlane === 1 || ant?.surfacePlane === -1)
  );
}

function getAntZBounds(ant, lockSurfacePlaneZ = false, allowSurfacePlane = false) {
  if (isAntZLocked(ant, lockSurfacePlaneZ)) {
    if (ant?.surfacePlane === 1) return { minZ: -4.4, maxZ: -4.4 };
    if (ant?.surfacePlane === -1) return { minZ: 4.4, maxZ: 4.4 };
  }
  const isQueen = ant?.caste === CASTE.QUEEN;
  const onGlass = allowSurfacePlane || (ant?.surfacePlane || 0) !== 0;
  const lim = isQueen ? (onGlass ? 4.4 : QUEEN_Z_LIMIT) : (onGlass ? 4.4 : WORKER_Z_LIMIT);
  return { minZ: -lim, maxZ: lim };
}

function saveAntZState(ant) {
  return {
    z: ant.z ?? 0,
    turnStartZ: ant.turnStartZ,
    turnEndZ: ant.turnEndZ,
  };
}

function restoreAntZState(ant, saved) {
  ant.z = saved.z;
  ant.turnStartZ = saved.turnStartZ;
  ant.turnEndZ = saved.turnEndZ;
}

function shiftAntZ(ant, dz, lockSurfacePlaneZ = false, allowSurfacePlane = false) {
  if (!dz || !Number.isFinite(dz)) return 0;
  const { minZ, maxZ } = getAntZBounds(ant, lockSurfacePlaneZ, allowSurfacePlane);
  const oldZ = ant.z ?? 0;
  // Never clamp oldZ backward against the intended dz direction
  const effMin = Math.min(minZ, oldZ);
  const effMax = Math.max(maxZ, oldZ);
  const newZ = clamp(oldZ + dz, effMin, effMax);
  const actualDz = newZ - oldZ;
  if (Math.abs(actualDz) < 1e-6) return 0;
  ant.z = newZ;
  if (
    (ant.surfacePlane === 1 || ant.surfacePlane === -1) &&
    !ant._needsGlassZLock &&
    Math.abs(newZ) < 4.35
  ) {
    ant.surfacePlane = 0;
    ant.surfaceHoldTimer = 0;
  }
  if (ant.turnProgress >= 0 && ant.turnProgress <= 1) {
    if (Number.isFinite(ant.turnStartZ)) {
      ant.turnStartZ = clamp(ant.turnStartZ + actualDz, effMin, effMax);
    }
    if (Number.isFinite(ant.turnEndZ)) {
      ant.turnEndZ = clamp(ant.turnEndZ + actualDz, effMin, effMax);
    }
  }
  return actualDz;
}

/**
 * Projects a live ant's 3D orthonormal surface frame onto the local SDF manifold
 * after a collision push or surface-plane change, keeping body spheres and quaternion
 * rendering coherent with zero stale fillet banking.
 * Returns true if the surface plane or any frame/bend value changed meaningfully.
 */
export function syncAntFrameOnManifold(ant, world, solidObjects = null) {
  if (!ant || ant.state === ANT_STATE.DEAD) return false;
  const oldNx = ant.nx;
  const oldNy = ant.ny;
  const oldNz = ant.nz;
  const oldFx = ant.fx;
  const oldFy = ant.fy;
  const oldFz = ant.fz;
  const oldHP = ant.headPitch;
  const oldGP = ant.gasterPitch;
  const oldHY = ant.headYaw;
  const oldGY = ant.gasterYaw;
  const oldSf = ant._frameSync?.surfacePlane;
  const curSf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
  const changed = (next, prev) => Math.abs(next - (Number.isFinite(prev) ? prev : 0)) > 1e-3;

  if ((ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1) {
    const turnFr = legacyPoseToFrame(ant);
    ant.nx = turnFr.nx;
    ant.ny = turnFr.ny;
    ant.nz = turnFr.nz;
    ant.fx = turnFr.fx;
    ant.fy = turnFr.fy;
    ant.fz = turnFr.fz;
    stampFrameSync(ant);
    return (
      oldSf !== curSf ||
      changed(ant.nx, oldNx) ||
      changed(ant.ny, oldNy) ||
      changed(ant.nz, oldNz) ||
      changed(ant.fx, oldFx) ||
      changed(ant.fy, oldFy) ||
      changed(ant.fz, oldFz)
    );
  }

  const curZ = clamp(ant.z ?? 0, -4.4, 4.4);
  const isQueen = ant.caste === CASTE.QUEEN;
  const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
  const legFr = legacyPoseToFrame(ant);

  let tNx = legFr.nx;
  let tNy = legFr.ny;
  let tNz = 0;
  if (curSf !== 0) {
    tNx = 0;
    tNy = 0;
    tNz = curSf;
  } else if (world && Math.abs(curZ) > 3.25) {
    const onTopSurf = ant.y <= world.getSurfaceYMM(ant.x) + 1.5;
    const transitioningGlass =
      !onTopSurf || Math.abs(ant.targetZ || 0) >= 4.35 || Boolean(ant._needsGlassZLock);
    if (transitioningGlass) {
      const sd = getWorldSDF(world).sample(ant.x, ant.y, curZ, clearance, { filletMM: 1.1 });
      const wantsGlass = Boolean(ant._needsGlassZLock) || Math.abs(ant.targetZ || 0) >= 4.35;
      const hasObjSup = Boolean(
        !wantsGlass &&
        Math.abs(curZ) <= 3.65 &&
        solidObjects &&
        solidObjects.length > 0 &&
        hasSolidObjectFootSupport(ant, solidObjects, clearance)
      );
      if (hasObjSup && sd.soilDist > clearance + 0.25) {
        const k = 1.1;
        const a = clearance;
        const b = GLASS_STAND_Z + clearance - Math.abs(curZ);
        if (b - a < k) {
          const wGlass = clamp(0.5 + (a - b) / (2 * k), 0, 1);
          const wGround = 1 - wGlass;
          const len = Math.hypot(wGround, wGlass) || 1;
          const clampedNz = -Math.sign(curZ) * (wGlass / len);
          const soilScale = wGround / len;
          tNx = legFr.nx * soilScale;
          tNy = legFr.ny * soilScale;
          tNz = clampedNz;
        }
      } else if (sd.dist <= clearance + 1.8 && Math.abs(sd.nz) > 1e-4) {
        const clampedNz = clamp(sd.nz, -1, 1);
        const soilScale = Math.sqrt(Math.max(0, 1 - clampedNz * clampedNz));
        tNx = legFr.nx * soilScale;
        tNy = legFr.ny * soilScale;
        tNz = clampedNz;
      }
    }
  }

  const ang = wrapAngle(ant.angle || 0);
  const desX = Math.cos(ang);
  const desY = Math.sin(ang);
  const rawDesZ =
    !isQueen &&
    curSf === 0 &&
    Math.abs(tNz) < 0.20 &&
    Math.abs(curZ) < 3.15 &&
    Number.isFinite(ant._travelDirZ) &&
    Math.abs(ant._travelDirZ) > 0.01
      ? clamp(ant._travelDirZ, -0.55, 0.55)
      : 0;
  const computeFrame = (desZ) => {
    if (Number.isFinite(oldNx) && Number.isFinite(oldFx) && oldSf === curSf) {
      const pt = rotateVecFromTo(oldFx, oldFy, oldFz, oldNx, oldNy, oldNz, tNx, tNy, tNz);
      const gn = desX * tNx + desY * tNy + desZ * tNz;
      const tanLen = Math.hypot(desX - tNx * gn, desY - tNy * gn, desZ - tNz * gn);
      return tanLen >= 0.15
        ? orthonormalizeFrame(tNx, tNy, tNz, desX, desY, desZ)
        : orthonormalizeFrame(tNx, tNy, tNz, pt.x, pt.y, pt.z);
    }
    return orthonormalizeFrame(tNx, tNy, tNz, desX, desY, desZ);
  };
  let fr = computeFrame(rawDesZ);
  if (
    rawDesZ !== 0 &&
    world &&
    isAntGasterSoilBlocked(ant, world, undefined, undefined, null, {
      frame: fr,
      gasterPitch: Number.isFinite(ant.gasterPitch) ? ant.gasterPitch : 0,
      gasterYaw: 0,
    })
  ) {
    fr = computeFrame(0);
  }

  ant.nx = fr.nx;
  ant.ny = fr.ny;
  ant.nz = fr.nz;
  ant.fx = fr.fx;
  ant.fy = fr.fy;
  ant.fz = fr.fz;

  const ha = wrapAngle(ant.headAngle ?? ang);
  const ga = wrapAngle(ant.gasterAngle ?? ang);
  if (curSf !== 0) {
    ant.headYaw = clamp(-curSf * angleDiff(ang, ha), -0.58, 0.58);
    ant.gasterYaw = clamp(-curSf * angleDiff(ang, ga), -0.70, 0.70);
    ant.headPitch = 0;
    ant.gasterPitch = 0;
  } else {
    const wantHY =
      Math.abs(ant.nz || 0) < 0.25 && Number.isFinite(ant._senseHeadYaw)
        ? clamp(ant._senseHeadYaw, -0.32, 0.32)
        : 0;
    ant.headYaw = wantHY;
    ant.gasterYaw = 0;
    const flip = ant.facingLeft ? -1 : 1;
    const soilW = Math.max(0, 1 - Math.abs(ant.nz));
    ant.headPitch = clamp(angleDiff(ang, ha) * flip, -0.58, 0.58) * soilW;
    ant.gasterPitch = clamp(angleDiff(ang, ga) * flip, -0.72, 0.72) * soilW;
    if (wantHY !== 0 && world) {
      stampFrameSync(ant);
      const hSp = getAntBodySpheres(ant)[0];
      if (world.isSolidMM(hSp.x, hSp.y)) {
        ant.headYaw = 0;
      }
    }
  }
  if (world && isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { frame: fr, gasterPitch: ant.gasterPitch, gasterYaw: ant.gasterYaw })) {
    const flip = ant.facingLeft ? -1 : 1;
    if (curSf === 0) {
      const unattPitch = clamp(angleDiff(ang, ga) * flip, -0.72, 0.72);
      if (!isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { frame: fr, gasterPitch: unattPitch, gasterYaw: 0 })) {
        ant.gasterPitch = unattPitch;
      }
    }
    if (isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { frame: fr, gasterPitch: ant.gasterPitch, gasterYaw: ant.gasterYaw })) {
      const info = computeGasterSoilPushInfo(ant, world, undefined, undefined, null, { frame: fr, gasterPitch: ant.gasterPitch, gasterYaw: ant.gasterYaw });
      const prefPitchSign = info && (info.avgNx * fr.nx + info.avgNy * fr.ny) >= 0 ? 1 : -1;
      const prefYawSign = info && (info.avgNx * fr.rx + info.avgNy * fr.ry) >= 0 ? 1 : -1;
      const canPitch = Math.hypot(fr.nx, fr.ny) > 0.10;
      const canYaw = Math.hypot(fr.rx, fr.ry) > 0.10;
      const baseP = ant.gasterPitch;
      const baseY = ant.gasterYaw;
      let solved = false;
      for (const mag of [0.08, 0.16, 0.25, 0.36, 0.48, 0.60, 0.72]) {
        if (canPitch) {
          for (const cp of [clamp(baseP + prefPitchSign * mag, -0.74, 0.74), clamp(baseP - prefPitchSign * mag, -0.74, 0.74), clamp(prefPitchSign * mag, -0.74, 0.74)]) {
            if (!isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { frame: fr, gasterPitch: cp, gasterYaw: baseY })) {
              ant.gasterPitch = cp;
              solved = true;
              break;
            }
          }
          if (solved) break;
        }
        if (canYaw) {
          for (const cy of [clamp(baseY + prefYawSign * mag, -0.70, 0.70), clamp(baseY - prefYawSign * mag, -0.70, 0.70), clamp(prefYawSign * mag, -0.70, 0.70)]) {
            if (!isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { frame: fr, gasterPitch: baseP, gasterYaw: cy })) {
              ant.gasterYaw = cy;
              solved = true;
              break;
            }
          }
          if (solved) break;
        }
      }
      if (!solved && canPitch && canYaw) {
        outerFlex: for (const pm of [0.18, 0.38, 0.58, 0.72]) {
          const cp = clamp(prefPitchSign * pm, -0.74, 0.74);
          for (const ym of [0.18, 0.38, 0.58, 0.72]) {
            const cy = clamp(prefYawSign * ym, -0.70, 0.70);
            if (!isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { frame: fr, gasterPitch: cp, gasterYaw: cy })) {
              ant.gasterPitch = cp;
              ant.gasterYaw = cy;
              break outerFlex;
            }
          }
        }
      }
    }
  }
  stampFrameSync(ant);

  return (
    oldSf !== curSf ||
    changed(ant.nx, oldNx) ||
    changed(ant.ny, oldNy) ||
    changed(ant.nz, oldNz) ||
    changed(ant.fx, oldFx) ||
    changed(ant.fy, oldFy) ||
    changed(ant.fz, oldFz) ||
    changed(ant.headPitch, oldHP) ||
    changed(ant.gasterPitch, oldGP) ||
    changed(ant.headYaw, oldHY) ||
    changed(ant.gasterYaw, oldGY)
  );
}

/**
 * Returns 4 articulated 3D body spheres { part, x, y, z, r } matching public/js/ant-3d.js
 * via exact Rz(-simRoll) * Rx(surfRollX) * Ry(yaw) transform (sim Y-down coordinates).
 */
export function getAntBodySpheres(ant, overridePos = null) {
  const isQueen = ant.caste === CASTE.QUEEN;
  const s = isQueen ? 4.45 : 2.75;
  const baseX = overridePos ? overridePos.x : ant.x;
  const baseY = overridePos ? overridePos.y : ant.y;
  const baseZ = overridePos ? overridePos.z : (ant.z ?? 0);
  const angle = wrapAngle(ant.angle || 0);
  const ha = wrapAngle(ant.headAngle ?? angle);
  const ga = wrapAngle(ant.gasterAngle ?? angle);
  const isTurning = (ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1;
  const sf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;

  const cropFull = clamp((ant?.cropCarbs || 0) + (ant?.cropProtein || 0), 0, 1);
  const physo = 1.0 + cropFull * 0.26;
  const headR = isQueen ? 1.02 : 0.58;
  const thoraxR = isQueen ? 0.90 : 0.44;
  const gasterR = isQueen ? clamp(1.62 * physo, 1.62, 2.04) : clamp(0.75 * physo, 0.75, 0.95);
  const gTipR = isQueen ? clamp(1.12 * physo, 1.12, 1.41) : clamp(0.54 * physo, 0.54, 0.68);
  const headDorsalMM = isQueen ? 1.00 : 0.22;
  const thoraxDorsalMM = isQueen ? 1.05 : 0.28;
  const gDorsalMM = isQueen ? 1.15 : 0.22;
  const gTipDorsalMM = isQueen ? 0.98 : 0.22;

  const neckDist = 0.34 * s;
  const headOff = (isQueen ? 0.18 : 0.15) * s;
  const thoraxOff = 0.08 * s;
  const waistDist = 0.14 * s;
  const gasterOff = isQueen ? (0.51 - 0.06 * physo) * s : (0.46 - 0.04 * physo) * s;
  const gTipOff = isQueen ? (0.51 + 0.335 * physo) * s : (0.46 + 0.24 * physo) * s;

  if (hasValidSyncedFrame(ant)) {
    let nx = ant.nx;
    let ny = ant.ny;
    let nz = ant.nz;
    let fx = ant.fx;
    let fy = ant.fy;
    let fz = ant.fz;
    let rx;
    let ry;
    let rz;
    const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (nLen < 1e-6) {
      const fr = orthonormalizeFrame(nx, ny, nz, fx, fy, fz);
      nx = fr.nx; ny = fr.ny; nz = fr.nz;
      fx = fr.fx; fy = fr.fy; fz = fr.fz;
      rx = fr.rx; ry = fr.ry; rz = fr.rz;
    } else {
      const invN = 1 / nLen;
      nx *= invN; ny *= invN; nz *= invN;
      const fn = fx * nx + fy * ny + fz * nz;
      fx -= nx * fn; fy -= ny * fn; fz -= nz * fn;
      const fLen = Math.sqrt(fx * fx + fy * fy + fz * fz);
      if (fLen < 1e-6) {
        const fr = orthonormalizeFrame(ant.nx, ant.ny, ant.nz, ant.fx, ant.fy, ant.fz);
        nx = fr.nx; ny = fr.ny; nz = fr.nz;
        fx = fr.fx; fy = fr.fy; fz = fr.fz;
        rx = fr.rx; ry = fr.ry; rz = fr.rz;
      } else {
        const invF = 1 / fLen;
        fx *= invF; fy *= invF; fz *= invF;
        rx = ny * fz - nz * fy;
        ry = nz * fx - nx * fz;
        rz = nx * fy - ny * fx;
      }
    }
    const fl = Boolean(ant.facingLeft);
    const flip = fl ? -1 : 1;
    const headBend = Number.isFinite(ant.headPitch)
      ? clamp(ant.headPitch, -0.62, 0.62)
      : isTurning
      ? 0
      : clamp(angleDiff(angle, ha) * flip, -0.62, 0.62);
    const gasterBend = Number.isFinite(ant.gasterPitch)
      ? clamp(ant.gasterPitch, -0.78, 0.78)
      : isTurning
      ? 0
      : clamp(angleDiff(angle, ga) * flip, -0.78, 0.78);
    const headYaw = Number.isFinite(ant.headYaw) ? clamp(ant.headYaw, -0.58, 0.58) : 0;
    const gasterYaw = Number.isFinite(ant.gasterYaw) ? clamp(ant.gasterYaw, -0.70, 0.70) : 0;
    const oz = clamp(baseZ, -4.4, 4.4);

    const cosHY = Math.cos(headYaw);
    const sinHY = Math.sin(headYaw);
    const hx0 = headOff * Math.cos(headBend);
    const hlx = neckDist + hx0 * cosHY;
    const hly = headDorsalMM - headOff * Math.sin(headBend);
    const hlz = -hx0 * sinHY;

    const cosGY = Math.cos(gasterYaw);
    const sinGY = Math.sin(gasterYaw);
    const cosGB = Math.cos(gasterBend);
    const sinGB = Math.sin(gasterBend);
    const gx0 = -gasterOff * cosGB;
    const glx = -waistDist + gx0 * cosGY;
    const gly = gDorsalMM + gasterOff * sinGB;
    const glz = -gx0 * sinGY;

    const tx0 = -gTipOff * cosGB;
    const tlx = -waistDist + tx0 * cosGY;
    const tly = gTipDorsalMM + gTipOff * sinGB;
    const tlz = -tx0 * sinGY;

    return [
      {
        part: 'head',
        x: baseX + hlx * fx + hly * nx + hlz * rx,
        y: baseY + hlx * fy + hly * ny + hlz * ry,
        z: oz + hlx * fz + hly * nz + hlz * rz,
        r: headR,
      },
      {
        part: 'thorax',
        x: baseX + thoraxOff * fx + thoraxDorsalMM * nx,
        y: baseY + thoraxOff * fy + thoraxDorsalMM * ny,
        z: oz + thoraxOff * fz + thoraxDorsalMM * nz,
        r: thoraxR,
      },
      {
        part: 'gaster',
        x: baseX + glx * fx + gly * nx + glz * rx,
        y: baseY + glx * fy + gly * ny + glz * ry,
        z: oz + glx * fz + gly * nz + glz * rz,
        r: gasterR,
      },
      {
        part: 'gasterTip',
        x: baseX + tlx * fx + tly * nx + tlz * rx,
        y: baseY + tlx * fy + tly * ny + tlz * ry,
        z: oz + tlx * fz + tly * nz + tlz * rz,
        r: gTipR,
      },
    ];
  }

  if (isTurning) {
    const tp = clamp(ant.turnProgress, 0, 1);
    const fromA = wrapAngle(ant.turnFromAngle ?? angle);
    const toA = wrapAngle(ant.turnToAngle ?? wrapAngle(fromA + Math.PI));
    const turnSign = ant.turnDir === 1 ? 1 : -1;
    const fromFl =
      typeof ant.turnFromFacingLeft === 'boolean'
        ? ant.turnFromFacingLeft
        : Boolean(ant.facingLeft);
    const toFl = !fromFl;
    const fromRoll = fromFl ? wrapAngle(fromA - Math.PI) : fromA;
    const toRoll = toFl ? wrapAngle(toA - Math.PI) : toA;

    const u = turnEase(tp);
    const simRoll = lerpAngle(fromRoll, toRoll, u);

    const yawStart = fromFl ? turnSign * Math.PI : 0;
    const yawEnd = fromFl ? 0 : turnSign * Math.PI;
    const yawThorax = yawStart + (yawEnd - yawStart) * u;
    const turnYawDir = Math.sign(yawEnd - yawStart);
    const turnR = Math.max(0.55, ant.turnRadius ?? (isQueen ? 2.2 : 2.0) * clamp(ant.turnArcScale ?? 1.0, 0.35, 1.0));
    const dHead = (isQueen ? 0.51 : 0.48) * s;
    const dGaster = (isQueen ? 0.64 : 0.60) * s;
    const envHead = Math.pow(Math.sin(clamp(u * 1.12, 0, 1) * Math.PI), 0.6);
    const envGaster = Math.pow(Math.sin(clamp((u - 0.08) / 0.92, 0, 1) * Math.PI), 0.6);
    const headLead = Math.min(0.55, Math.atan2(dHead, turnR)) * envHead;
    const gasterLag = Math.min(0.68, Math.atan2(dGaster, turnR)) * envGaster;
    const yawHead = yawThorax + turnYawDir * headLead;
    const yawGaster = yawThorax - turnYawDir * gasterLag;

    const ox = baseX;
    const oy = baseY;
    const oz = clamp(baseZ, -4.4, 4.4);

    const cosR = Math.cos(simRoll);
    const sinR = Math.sin(simRoll);
    const cx = sf === 0 ? 1 : 0;
    const sx = sf;
    const toSim = (lx, ly, lz) => {
      const y2 = ly * cx - lz * sx;
      const z2 = ly * sx + lz * cx;
      return {
        x: ox + lx * cosR + y2 * sinR,
        y: oy + lx * sinR - y2 * cosR,
        z: oz + z2,
      };
    };

    const thP = toSim(Math.cos(yawThorax) * thoraxOff, thoraxDorsalMM, -Math.sin(yawThorax) * thoraxOff);
    const nkLX = Math.cos(yawThorax) * neckDist;
    const nkLZ = -Math.sin(yawThorax) * neckDist;
    const hdP = toSim(
      nkLX + Math.cos(yawHead) * headOff,
      headDorsalMM,
      nkLZ - Math.sin(yawHead) * headOff
    );
    const wsLX = -Math.cos(yawThorax) * waistDist;
    const wsLZ = Math.sin(yawThorax) * waistDist;
    const gsP = toSim(
      wsLX - Math.cos(yawGaster) * gasterOff,
      gDorsalMM,
      wsLZ + Math.sin(yawGaster) * gasterOff
    );
    const gtP = toSim(
      wsLX - Math.cos(yawGaster) * gTipOff,
      gTipDorsalMM,
      wsLZ + Math.sin(yawGaster) * gTipOff
    );

    return [
      { part: 'head', x: hdP.x, y: hdP.y, z: hdP.z, r: headR },
      { part: 'thorax', x: thP.x, y: thP.y, z: thP.z, r: thoraxR },
      { part: 'gaster', x: gsP.x, y: gsP.y, z: gsP.z, r: gasterR },
      { part: 'gasterTip', x: gtP.x, y: gtP.y, z: gtP.z, r: gTipR },
    ];
  }

  // Non-turning articulated pose
  const fl = Boolean(ant.facingLeft);
  const upSign = fl ? -1 : 1;
  const upX = sf === 0 ? Math.sin(angle) * upSign : 0;
  const upY = sf === 0 ? -Math.cos(angle) * upSign : 0;
  const gUpX = sf === 0 ? Math.sin(ga) * upSign : 0;
  const gUpY = sf === 0 ? -Math.cos(ga) * upSign : 0;

  const thX = baseX + Math.cos(angle) * thoraxOff + upX * thoraxDorsalMM;
  const thY = baseY + Math.sin(angle) * thoraxOff + upY * thoraxDorsalMM;

  const neckX = baseX + Math.cos(angle) * neckDist;
  const neckY = baseY + Math.sin(angle) * neckDist;
  const headX = neckX + Math.cos(ha) * headOff + upX * headDorsalMM;
  const headY = neckY + Math.sin(ha) * headOff + upY * headDorsalMM;

  const waistX = baseX - Math.cos(angle) * waistDist;
  const waistY = baseY - Math.sin(angle) * waistDist;
  const gasterX = waistX - Math.cos(ga) * gasterOff + gUpX * gDorsalMM;
  const gasterY = waistY - Math.sin(ga) * gasterOff + gUpY * gDorsalMM;
  const gtX = waistX - Math.cos(ga) * gTipOff + gUpX * gTipDorsalMM;
  const gtY = waistY - Math.sin(ga) * gTipOff + gUpY * gTipDorsalMM;

  return [
    { part: 'head', x: headX, y: headY, z: baseZ + sf * headDorsalMM, r: headR },
    { part: 'thorax', x: thX, y: thY, z: baseZ + sf * thoraxDorsalMM, r: thoraxR },
    { part: 'gaster', x: gasterX, y: gasterY, z: baseZ + sf * gDorsalMM, r: gasterR },
    { part: 'gasterTip', x: gtX, y: gtY, z: baseZ + sf * gTipDorsalMM, r: gTipR },
  ];
}

export function getAntMouthPos(ant, opts = null) {
  const isQueen = ant?.caste === CASTE.QUEEN;
  const s = isQueen ? 4.45 : 2.75;
  const fr = opts?.frame || getAntFrameReadOnly(ant);
  const thoraxY = isQueen ? 0.1265 : 0;
  const hX0 = isQueen ? 0.18 : 0.15;
  const hY0 = isQueen ? 0.03 : 0.01;
  const hRx = isQueen ? 0.225 : 0.21;
  const hRy = isQueen ? 0.228 : 0.205;
  const cranTilt = isQueen ? -0.40 : -0.34;
  const cLocalX = hRx * 1.24;
  const cLocalY = -hRy * 0.56;
  const cosT = Math.cos(cranTilt);
  const sinT = Math.sin(cranTilt);
  const px = hX0 + cLocalX * cosT - cLocalY * sinT;
  const py = hY0 + cLocalX * sinT + cLocalY * cosT;
  const angle = wrapAngle(ant?.angle || 0);
  const ha = wrapAngle(ant?.headAngle ?? angle);
  const flip = ant?.facingLeft ? -1 : 1;
  const headBend = clamp(
    opts?.headPitch ??
      (Number.isFinite(ant?.headPitch)
        ? ant.headPitch
        : (ant?.surfacePlane || 0) !== 0
        ? 0
        : angleDiff(angle, ha) * flip),
    -0.62,
    0.62
  );
  const headYaw = clamp(
    opts?.headYaw ?? (Number.isFinite(ant?.headYaw) ? ant.headYaw : 0),
    -0.58,
    0.58
  );
  const cosB = Math.cos(-headBend);
  const sinB = Math.sin(-headBend);
  const rx0 = px * cosB - py * sinB;
  const ry0 = px * sinB + py * cosB;
  const cosY = Math.cos(headYaw);
  const sinY = Math.sin(headYaw);
  const lx = s * (0.34 + rx0 * cosY);
  const ly = s * (0.07 + thoraxY + ry0);
  const lz = s * (-rx0 * sinY);
  const bx = opts?.x ?? ant.x;
  const by = opts?.y ?? ant.y;
  const bz = opts?.z ?? (ant.z ?? 0);
  return {
    x: bx + lx * fr.fx + ly * fr.nx + lz * fr.rx,
    y: by + lx * fr.fy + ly * fr.ny + lz * fr.ry,
    z: bz + lx * fr.fz + ly * fr.nz + lz * fr.rz,
  };
}

export function getFoodBounds(f) {
  if (!f || f.type === FOOD_TYPE.WATER || (f.mass ?? 0) <= 0.01) return null;
  if (f.type === FOOD_TYPE.HONEY) {
    const rawFrac = clamp((f.mass ?? 1) / Math.max(0.01, f.maxMass ?? 1), 0, 1);
    const s = 0.55 + Math.max(0.35, rawFrac) * 0.45;
    const rx = 3.0 * s;
    const rz = 2.72 * s;
    const height = 2.7 * s;
    const bottomY = f.y + 0.80;
    const topY = bottomY - height;
    const ry = height * 0.5;
    return {
      kind: 'honey',
      climbable: false,
      x: f.x,
      y: bottomY - ry,
      z: getFoodZ(f),
      rx,
      ry,
      rz,
      topY,
      bottomY,
      ref: f,
    };
  }
  if (
    f.type === FOOD_TYPE.SEEDS ||
    f.type === FOOD_TYPE.PROTEIN ||
    f.type === FOOD_TYPE.BREAD ||
    f.type === FOOD_TYPE.CHAFF
  ) {
    const variant = getFoodVisualVariant(f.type, f.id);
    const massScale = getFoodMassScale(f.mass, f.maxMass);
    const rx = variant.baseRx * massScale;
    const ry = variant.baseRy * massScale;
    const rz = variant.baseRz * massScale;
    const restOff = FOOD_REST_OFFSET_MM[f.type] ?? 0.56;
    const seatShift = (f.stored ? ry + 0.08 : ry - 0.04) - restOff;
    const cy = f.y - seatShift;
    return {
      kind: f.type,
      climbable: true,
      x: f.x,
      y: cy,
      z: Number.isFinite(f.z) ? f.z : (f.stored ? variant.storedZOff : variant.zOff),
      rx,
      ry,
      rz,
      topY: cy - ry,
      bottomY: cy + ry,
      ref: f,
    };
  }
  return null;
}

export function getBroodBounds(b) {
  if (!b) return null;
  let rx;
  let ry;
  let rz;
  if (b.stage === BROOD_STAGE.EGG) {
    rx = 0.78;
    ry = 0.46;
    rz = 0.46;
  } else if (b.stage === BROOD_STAGE.LARVA) {
    const sc = 0.85 + 0.45 * clamp(b.progress ?? 0, 0, 1);
    rx = 0.78 * sc;
    ry = 0.54 * sc;
    rz = 0.42 * sc;
  } else {
    rx = 1.30;
    ry = 0.54;
    rz = 0.52;
  }
  return {
    kind: 'brood',
    climbable: true,
    x: b.x,
    y: b.y,
    z: getBroodZ(b),
    rx,
    ry,
    rz,
    topY: b.y - ry,
    bottomY: b.y + ry,
    ref: b,
  };
}

export function getCorpseBounds(c) {
  if (!c) return null;
  const isQueen = c.caste === CASTE.QUEEN;
  const rx = isQueen ? 2.10 : 1.30;
  const ry = isQueen ? 0.82 : 0.50;
  const rz = isQueen ? 0.90 : 0.55;
  return {
    kind: 'corpse',
    climbable: true,
    x: c.x,
    y: c.y,
    z: getCorpseZ(c),
    rx,
    ry,
    rz,
    topY: c.y - ry,
    bottomY: c.y + ry,
    ref: c,
  };
}

export function getWaterDishBox(world) {
  const dish = world?.waterDish;
  if (!dish) return null;
  const halfW = dish.widthMM * 0.5;
  const surfY = world.getSurfaceYMM(dish.x);
  const rimY = world.getWaterDishRimYMM();
  return {
    kind: 'dish',
    minX: dish.x - halfW + 0.12,
    maxX: dish.x + halfW - 0.12,
    minY: rimY + 0.08,
    maxY: surfY + 0.45,
    minZ: -3.7,
    maxZ: 3.7,
  };
}

export function getWaterDishClimbProfile(world, isQueen = false) {
  const dish = world?.waterDish;
  if (!dish) return null;
  const halfW = dish.widthMM * 0.5;
  const dishL = dish.x - halfW;
  const dishR = dish.x + halfW;
  const rimY = world.getWaterDishRimYMM();
  const R = isQueen ? 1.24 : 0.82;
  const rTop = R;
  const rBotDes = isQueen ? 2.50 : 1.65;
  const sampleBaseY = (x0, x1) => {
    const a = clamp(x0, 2, WORLD.WIDTH_MM - 2);
    const b = clamp(x1, 2, WORLD.WIDTH_MM - 2);
    return Math.min(
      world.getSurfaceYMM(a),
      world.getSurfaceYMM((a + b) * 0.5),
      world.getSurfaceYMM(b)
    );
  };
  const baseL = sampleBaseY(dishL - R - rBotDes, dishL - R);
  const baseR = sampleBaseY(dishR + R, dishR + R + rBotDes);
  if ((baseL - R) - rimY < 0.5 && (baseR - R) - rimY < 0.5) return null;
  const wallDropL = Math.max(0.4, (baseL - R) - rimY);
  const rBotL = Math.min(rBotDes, wallDropL);
  const yBotL = baseL - R - rBotL;
  const wallDropR = Math.max(0.4, (baseR - R) - rimY);
  const rBotR = Math.min(rBotDes, wallDropR);
  const yBotR = baseR - R - rBotR;
  const L1 = rBotL * Math.PI * 0.5;
  const L2 = Math.max(0, yBotL - rimY);
  const L3 = rTop * Math.PI * 0.5;
  const L4 = dishR - dishL;
  const L5 = rTop * Math.PI * 0.5;
  const L6 = Math.max(0, yBotR - rimY);
  const L7 = rBotR * Math.PI * 0.5;
  return {
    dishL,
    dishR,
    rimY,
    R,
    rTop,
    rBotL,
    rBotR,
    baseL,
    baseR,
    yBotL,
    yBotR,
    minX: dishL - R - rBotL,
    maxX: dishR + R + rBotR,
    L1,
    L2,
    L3,
    L4,
    L5,
    L6,
    L7,
    total: L1 + L2 + L3 + L4 + L5 + L6 + L7,
  };
}

export function sampleWaterDishProfile(p, s, dir = 1) {
  const u = clamp(s, 0, p.total);
  const s2 = p.L1 + p.L2;
  const s3 = s2 + p.L3;
  const s4 = s3 + p.L4;
  const s5 = s4 + p.L5;
  const s6 = s5 + p.L6;
  let x;
  let y;
  let aFwd;
  let seg;
  if (u <= p.L1) {
    const phi = p.rBotL > 1e-6 ? u / p.rBotL : 0;
    x = p.minX + p.rBotL * Math.sin(phi);
    y = p.yBotL + p.rBotL * Math.cos(phi);
    aFwd = -phi;
    seg = 1;
  } else if (u <= s2) {
    const t = u - p.L1;
    x = p.dishL - p.R;
    y = p.yBotL - t;
    aFwd = -Math.PI * 0.5;
    seg = 2;
  } else if (u <= s3) {
    const th = (u - s2) / p.rTop;
    x = p.dishL - p.rTop * Math.cos(th);
    y = p.rimY - p.rTop * Math.sin(th);
    aFwd = -Math.PI * 0.5 + th;
    seg = 3;
  } else if (u <= s4) {
    const t = u - s3;
    x = p.dishL + t;
    y = p.rimY - p.R;
    aFwd = 0;
    seg = 4;
  } else if (u <= s5) {
    const th = (u - s4) / p.rTop;
    x = p.dishR + p.rTop * Math.sin(th);
    y = p.rimY - p.rTop * Math.cos(th);
    aFwd = th;
    seg = 5;
  } else if (u <= s6) {
    const t = u - s5;
    x = p.dishR + p.R;
    y = p.rimY + t;
    aFwd = Math.PI * 0.5;
    seg = 6;
  } else {
    const phi = p.rBotR > 1e-6 ? (u - s6) / p.rBotR : 0;
    x = p.maxX - p.rBotR * Math.cos(phi);
    y = p.yBotR + p.rBotR * Math.sin(phi);
    aFwd = Math.PI * 0.5 - phi;
    seg = 7;
  }
  return {
    x,
    y,
    ang: wrapAngle(dir >= 0 ? aFwd : aFwd + Math.PI),
    seg,
    s: u,
  };
}

export function projectOntoWaterDishProfile(p, x, y) {
  const s1 = p.L1;
  const s2 = s1 + p.L2;
  const s3 = s2 + p.L3;
  const s4 = s3 + p.L4;
  const s5 = s4 + p.L5;
  const s6 = s5 + p.L6;
  const candidates = [
    clamp(Math.atan2(x - p.minX, y - p.yBotL), 0, Math.PI * 0.5) * p.rBotL,
    s1 + clamp(p.yBotL - y, 0, p.L2),
    s2 + clamp(Math.atan2(p.rimY - y, p.dishL - x), 0, Math.PI * 0.5) * p.rTop,
    s3 + clamp(x - p.dishL, 0, p.L4),
    s4 + clamp(Math.atan2(x - p.dishR, p.rimY - y), 0, Math.PI * 0.5) * p.rTop,
    s5 + clamp(y - p.rimY, 0, p.L6),
    s6 + clamp(Math.atan2(y - p.yBotR, p.maxX - x), 0, Math.PI * 0.5) * p.rBotR,
  ];
  let best = null;
  for (const candS of candidates) {
    const pt = sampleWaterDishProfile(p, candS, 1);
    const d = Math.hypot(x - pt.x, y - pt.y);
    if (!best || d < best.dist) {
      best = { s: pt.s, x: pt.x, y: pt.y, seg: pt.seg, dist: d };
    }
  }
  return best;
}

export function collectSolidObjects(colony) {
  const objs = [];
  for (const f of colony.food || []) {
    if (f.carriedBy !== null && f.carriedBy !== undefined) continue;
    const b = getFoodBounds(f);
    if (b) objs.push(b);
  }
  for (const br of colony.brood || []) {
    if (br.carriedBy !== null && br.carriedBy !== undefined) continue;
    const b = getBroodBounds(br);
    if (b) objs.push(b);
  }
  for (const c of colony.corpses || []) {
    if (c.carriedBy !== null && c.carriedBy !== undefined) continue;
    const b = getCorpseBounds(c);
    if (b) objs.push(b);
  }
  if (objs.length > 16) {
    buildSolidObjectIndex(objs);
  }
  return objs;
}

export function sphereSphereOverlap(a, b, margin = 0) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  const minD = a.r + b.r + margin;
  const dist2 = dx * dx + dy * dy + dz * dz;
  if (dist2 >= minD * minD) return null;
  const d = Math.sqrt(dist2);
  if (d < 1e-6) {
    return { pen: minD, nx: 0, ny: 0, nz: 1, dx, dy, dz, d: 0 };
  }
  return { pen: minD - d, nx: dx / d, ny: dy / d, nz: dz / d, dx, dy, dz, d };
}

/**
 * Exact Minkowski-inflated ellipsoid overlap check for sphere vs ellipsoid.
 * Returns penetration depth, outward normal, and closed-form single-axis clearances.
 */
export function sphereEllipsoidOverlap(sphere, obj, margin = 0) {
  const ax = obj.rx + sphere.r + margin;
  const dx = sphere.x - obj.x;
  if (dx >= ax || dx <= -ax) return null;
  const ay = obj.ry + sphere.r + margin;
  const dy = sphere.y - obj.y;
  if (dy >= ay || dy <= -ay) return null;
  const az = obj.rz + sphere.r + margin;
  const dz = sphere.z - obj.z;
  if (dz >= az || dz <= -az) return null;

  const ux = dx / ax;
  const uy = dy / ay;
  const uz = dz / az;
  const q = ux * ux + uy * uy + uz * uz;
  if (q >= 1.0 - SOLID_EPS) return null;

  const sqrtQ = Math.sqrt(q);
  // Outward gradient of implicit surface
  let gx = dx / (ax * ax);
  let gy = dy / (ay * ay);
  let gz = dz / (az * az);
  const gLen = Math.hypot(gx, gy, gz);
  if (gLen < 1e-7) {
    gx = 0;
    gy = 0;
    gz = 1;
  } else {
    gx /= gLen;
    gy /= gLen;
    gz /= gLen;
  }

  // Distance along outward unit normal to reach Minkowski boundary
  const aN = (gx * gx) / (ax * ax) + (gy * gy) / (ay * ay) + (gz * gz) / (az * az);
  const bN = (dx * gx) / (ax * ax) + (dy * gy) / (ay * ay) + (dz * gz) / (az * az);
  const cN = q - 1.0;
  const disc = Math.max(0, bN * bN - aN * cN);
  const pen = aN > 1e-9 ? (-bN + Math.sqrt(disc)) / aN : (1 - sqrtQ) * Math.min(ax, ay, az);

  // Single-axis exact clearances (positive magnitudes to move out of boundary)
  const remXZ = Math.max(0, 1 - ux * ux - uz * uz);
  const remXY = Math.max(0, 1 - ux * ux - uy * uy);
  const remYZ = Math.max(0, 1 - uy * uy - uz * uz);

  const yTopTarget = obj.y - ay * Math.sqrt(remXZ);
  const yClearUp = Math.max(0, sphere.y - yTopTarget);
  const zHalfAtXY = az * Math.sqrt(remXY);
  const zClearPos = Math.max(0, obj.z + zHalfAtXY - sphere.z);
  const zClearNeg = Math.max(0, sphere.z - (obj.z - zHalfAtXY));
  const xHalfAtYZ = ax * Math.sqrt(remYZ);
  const xClearPos = Math.max(0, obj.x + xHalfAtYZ - sphere.x);
  const xClearNeg = Math.max(0, sphere.x - (obj.x - xHalfAtYZ));

  return {
    pen,
    q,
    nx: gx,
    ny: gy,
    nz: gz,
    dx,
    dy,
    dz,
    yClearUp,
    zClearPos,
    zClearNeg,
    xClearPos,
    xClearNeg,
  };
}

export function sphereBoxOverlap(sphere, box, margin = 0) {
  const cx = clamp(sphere.x, box.minX, box.maxX);
  const cy = clamp(sphere.y, box.minY, box.maxY);
  const cz = clamp(sphere.z, box.minZ, box.maxZ);
  const dx = sphere.x - cx;
  const dy = sphere.y - cy;
  const dz = sphere.z - cz;
  const r = sphere.r + margin;
  const dist2 = dx * dx + dy * dy + dz * dz;
  if (dist2 >= r * r - SOLID_EPS) return null;
  const d = Math.sqrt(dist2);
  if (d > 1e-6) {
    return { pen: r - d, nx: dx / d, ny: dy / d, nz: dz / d, inside: false };
  }
  // Center is inside box: find nearest face
  const dLeft = sphere.x - box.minX;
  const dRight = box.maxX - sphere.x;
  const dTop = sphere.y - box.minY;
  const dBot = box.maxY - sphere.y;
  const dBack = sphere.z - box.minZ;
  const dFront = box.maxZ - sphere.z;
  const minFace = Math.min(dLeft, dRight, dTop, dBot, dBack, dFront);
  let nx = 0;
  let ny = 0;
  let nz = 0;
  if (minFace === dTop) ny = -1;
  else if (minFace === dLeft) nx = -1;
  else if (minFace === dRight) nx = 1;
  else if (minFace === dBack) nz = -1;
  else if (minFace === dFront) nz = 1;
  else ny = 1;
  return { pen: minFace + r, nx, ny, nz, inside: true };
}

export function ellipsoidEllipsoidOverlap(a, b, margin = 0) {
  const ax = a.rx + b.rx + margin;
  const dx = a.x - b.x;
  if (dx >= ax || dx <= -ax) return null;
  const ay = a.ry + b.ry + margin;
  const dy = a.y - b.y;
  if (dy >= ay || dy <= -ay) return null;
  const az = a.rz + b.rz + margin;
  const dz = a.z - b.z;
  if (dz >= az || dz <= -az) return null;

  const ux = dx / ax;
  const uy = dy / ay;
  const uz = dz / az;
  const q = ux * ux + uy * uy + uz * uz;
  if (q >= 1.0 - SOLID_EPS) return null;

  const sqrtQ = Math.sqrt(q);
  let gx = dx / (ax * ax);
  let gy = dy / (ay * ay);
  let gz = dz / (az * az);
  const gLen = Math.hypot(gx, gy, gz);
  if (gLen < 1e-7) {
    gx = 0;
    gy = -1;
    gz = 0;
  } else {
    gx /= gLen;
    gy /= gLen;
    gz /= gLen;
  }

  const aN = (gx * gx) / (ax * ax) + (gy * gy) / (ay * ay) + (gz * gz) / (az * az);
  const bN = (dx * gx) / (ax * ax) + (dy * gy) / (ay * ay) + (dz * gz) / (az * az);
  const cN = q - 1.0;
  const disc = Math.max(0, bN * bN - aN * cN);
  const pen = aN > 1e-9 ? (-bN + Math.sqrt(disc)) / aN : (1 - sqrtQ) * Math.min(ax, ay, az);

  const remXZ = Math.max(0, 1 - ux * ux - uz * uz);
  const remXY = Math.max(0, 1 - ux * ux - uy * uy);
  const remYZ = Math.max(0, 1 - uy * uy - uz * uz);

  const yTopTarget = b.y - ay * Math.sqrt(remXZ);
  const yClearUp = Math.max(0, a.y - yTopTarget);
  const zHalfAtXY = az * Math.sqrt(remXY);
  const zClearPos = Math.max(0, b.z + zHalfAtXY - a.z);
  const zClearNeg = Math.max(0, a.z - (b.z - zHalfAtXY));
  const xHalfAtYZ = ax * Math.sqrt(remYZ);
  const xClearPos = Math.max(0, b.x + xHalfAtYZ - a.x);
  const xClearNeg = Math.max(0, a.x - (b.x - xHalfAtYZ));

  return {
    pen,
    q,
    nx: gx,
    ny: gy,
    nz: gz,
    dx,
    dy,
    dz,
    yClearUp,
    zClearPos,
    zClearNeg,
    xClearPos,
    xClearNeg,
  };
}

export function foodPiecesOverlap(foodA, foodB, margin = 0) {
  if (!foodA || !foodB || foodA.id === foodB.id) return false;
  if (foodA.carriedBy !== null && foodA.carriedBy !== undefined) return false;
  if (foodB.carriedBy !== null && foodB.carriedBy !== undefined) return false;
  const bA = getFoodBounds(foodA);
  const bB = getFoodBounds(foodB);
  if (!bA || !bB) return false;
  return Boolean(ellipsoidEllipsoidOverlap(bA, bB, margin));
}

export function computeFoodSupportAt(
  item,
  itemBounds,
  x,
  z,
  refY,
  ceilY,
  supportingBounds,
  world,
  dishBox,
  opts = {}
) {
  if (x < WORLD.WALL_MARGIN_MM + 2 || x > WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2) {
    return null;
  }
  const { minZ, maxZ } = getFoodZLimits(item);
  if (z < minZ || z > maxZ) return null;

  let groundY;
  if (world) {
    const surfY = world.getSurfaceYMM(x);
    const useClosedSurface =
      opts.forceSurfaceFloor ||
      (!item.stored && !world.isOpenShaftMouthAt(x) && refY <= surfY + 2.5);
    groundY = useClosedSurface
      ? surfY
      : world.findFloorYMM(x, Math.min(refY, WORLD.HEIGHT_MM - 2), WORLD.HEIGHT_MM);
    if (groundY === null) return null;
    if (
      dishBox &&
      world.waterDish &&
      groundY <= surfY + 2.5 &&
      Math.abs(x - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + itemBounds.rx + 1.2
    ) {
      return null;
    }
  } else {
    groundY = itemBounds.bottomY;
  }

  const restOff = FOOD_REST_OFFSET_MM[item.type] ?? 0.56;
  const centerOffY = itemBounds.y - item.y;
  const floorSimY = groundY - restOff;
  const floorCy = floorSimY + centerOffY;
  let supportCy = floorCy;
  let supportedBy = null;
  let supportedByFalling = false;

  for (const b of supportingBounds || []) {
    if (b.ref?.id === item.id) continue;
    if (ceilY !== null && b.bottomY < ceilY + 0.05) continue;
    if (b.topY > groundY + 1.5) continue;

    const ax = itemBounds.rx + b.rx + FOOD_CONTACT_EPS;
    const dx = x - b.x;
    if (Math.abs(dx) >= ax) continue;
    const az = itemBounds.rz + b.rz + FOOD_CONTACT_EPS;
    const dz = z - b.z;
    if (Math.abs(dz) >= az) continue;
    const ux = dx / ax;
    const uz = dz / az;
    const r2 = ux * ux + uz * uz;
    if (r2 >= 1.0) continue;

    const ay = itemBounds.ry + b.ry + FOOD_CONTACT_EPS;
    const candCy = b.y - ay * Math.sqrt(1.0 - r2);
    if (candCy < supportCy) {
      supportCy = candCy;
      supportedBy = b;
      supportedByFalling = Boolean(b.ref?._falling);
    }
  }

  const topY = supportCy - itemBounds.ry;
  if (topY < 3.0) return null;
  if (ceilY !== null && topY < ceilY + 0.12) return null;
  if (world) {
    if (world.isSolidMM(x, supportCy) || world.isSolidMM(x, topY)) return null;
    if (
      supportedBy !== null &&
      (world.isSolidMM(x - itemBounds.rx * 0.5, supportCy) ||
        world.isSolidMM(x + itemBounds.rx * 0.5, supportCy))
    ) {
      return null;
    }
  }

  return {
    x,
    z,
    cy: supportCy,
    simY: supportCy - centerOffY,
    floorCy,
    floorSimY,
    supportedBy,
    supportedByFalling,
  };
}

function getFoodSupportContacts(item, itemBounds, x, cy, z, supportingBounds, world, contactTol = 0.08) {
  const lowerGrains = [];
  const lateralGrains = [];
  const walls = [];
  const testB = { ...itemBounds, x, y: cy, z };

  for (const b of supportingBounds || []) {
    if (b.ref?.id === item.id || b.kind === 'honey' || b.ref?._falling) continue;
    let isLower = false;
    if (b.y > cy + 0.02) {
      const ax = itemBounds.rx + b.rx + FOOD_CONTACT_EPS;
      const dx = x - b.x;
      const az = itemBounds.rz + b.rz + FOOD_CONTACT_EPS;
      const dz = z - b.z;
      if (Math.abs(dx) < ax && Math.abs(dz) < az) {
        const ux = dx / ax;
        const uz = dz / az;
        const r2 = ux * ux + uz * uz;
        if (r2 < 1.0) {
          const ay = itemBounds.ry + b.ry + FOOD_CONTACT_EPS;
          const s = Math.sqrt(Math.max(1e-8, 1.0 - r2));
          const yb = b.y - ay * s;
          if (yb <= cy + contactTol) {
            const invS = ay / s;
            const gx = (dx / (ax * ax)) * invS;
            const gz = (dz / (az * az)) * invS;
            lowerGrains.push({ b, dx, dz, yb, gx, gz });
            isLower = true;
          }
        }
      }
    }
    if (!isLower) {
      if (
        Math.abs(b.x - x) <= itemBounds.rx + b.rx + contactTol + 0.05 &&
        Math.abs(b.y - cy) <= itemBounds.ry + b.ry + contactTol + 0.05 &&
        Math.abs(b.z - z) <= itemBounds.rz + b.rz + contactTol + 0.05 &&
        ellipsoidEllipsoidOverlap(testB, b, contactTol)
      ) {
        const vx = b.x - x;
        const vz = b.z - z;
        const len = Math.hypot(vx, vz);
        if (len > 1e-3) {
          lateralGrains.push({ b, bx: vx / len, bz: vz / len });
        }
      }
    }
  }

  lowerGrains.sort((a, b) => a.yb - b.yb);
  const { minZ, maxZ } = getFoodZLimits(item);
  if (z >= maxZ - 0.10) walls.push([0, 1]);
  if (z <= minZ + 0.10) walls.push([0, -1]);
  if (x <= WORLD.WALL_MARGIN_MM + 2.15 || (world && world.isSolidMM(x - itemBounds.rx - 0.25, cy))) {
    walls.push([-1, 0]);
  }
  if (
    x >= WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2.15 ||
    (world && world.isSolidMM(x + itemBounds.rx + 0.25, cy))
  ) {
    walls.push([1, 0]);
  }
  return { lowerGrains, lateralGrains, walls };
}

export function evaluateFoodStability(item, itemBounds, supportState, supportingBounds, world, contactTol = 0.08) {
  if (!supportState || supportState.supportedBy === null) {
    return { stable: true, escapeDirs: [], lowerCount: 0, grainCount: 0, wallCount: 0 };
  }
  if (supportState.supportedByFalling) {
    return { stable: false, escapeDirs: [], lowerCount: 0, grainCount: 0, wallCount: 0 };
  }
  if (supportState.supportedBy.kind === 'honey') {
    const dx = supportState.x - supportState.supportedBy.x;
    const dz = supportState.z - supportState.supportedBy.z;
    const len = Math.hypot(dx, dz);
    const escapeDirs = [];
    if (len > 0.04) escapeDirs.push([dx / len, dz / len]);
    escapeDirs.push([dx >= 0 ? 1 : -1, 0], [dx >= 0 ? -1 : 1, 0]);
    return { stable: false, escapeDirs, lowerCount: 0, grainCount: 0, wallCount: 0 };
  }

  const { lowerGrains, lateralGrains, walls } = getFoodSupportContacts(
    item,
    itemBounds,
    supportState.x,
    supportState.cy,
    supportState.z,
    supportingBounds,
    world,
    contactTol
  );
  const grainCount = lowerGrains.length + lateralGrains.length;

  // Hard anti-column rule: a grain resting on fewer than 2 grains (or no lower grain) is never stable
  if (lowerGrains.length < 1 || grainCount < 2) {
    const escapeDirs = [];
    if (lowerGrains.length >= 1) {
      const len = Math.hypot(lowerGrains[0].gx, lowerGrains[0].gz);
      if (len > 0.02) escapeDirs.push([lowerGrains[0].gx / len, lowerGrains[0].gz / len]);
    }
    const detAng = (Math.abs(item.id | 0) * 2.399963) % (Math.PI * 2);
    escapeDirs.push([Math.cos(detAng), Math.sin(detAng)], [0, 1], [0, -1], [1, 0], [-1, 0]);
    return { stable: false, escapeDirs, lowerCount: lowerGrains.length, grainCount, wallCount: walls.length };
  }

  const addSeamTangents = (g0, g1, out) => {
    const dgx = g0.gx - g1.gx;
    const dgz = g0.gz - g1.gz;
    const len = Math.hypot(dgx, dgz);
    if (len > 1e-6) {
      const baseAng = Math.atan2(dgx / len, -dgz / len);
      for (const delta of [0, Math.PI, 0.14, -0.14, Math.PI + 0.14, Math.PI - 0.14]) {
        out.push([Math.cos(baseAng + delta), Math.sin(baseAng + delta)]);
      }
    }
  };

  const blockAngles = [];
  for (const g of lowerGrains) {
    if (Math.hypot(g.gx, g.gz) > 1e-3) {
      blockAngles.push(Math.atan2(-g.gz, -g.gx));
    }
  }
  for (const lg of lateralGrains) {
    blockAngles.push(Math.atan2(lg.bz, lg.bx));
  }
  for (const [wx, wz] of walls) {
    blockAngles.push(Math.atan2(wz, wx));
  }

  if (blockAngles.length < 3) {
    const escapeDirs = [];
    if (lowerGrains.length >= 2) addSeamTangents(lowerGrains[0], lowerGrains[1], escapeDirs);
    return { stable: false, escapeDirs, lowerCount: lowerGrains.length, grainCount, wallCount: walls.length };
  }

  blockAngles.sort((a, b) => a - b);
  let maxGap = 0;
  let gapMid = 0;
  for (let i = 0; i < blockAngles.length; i++) {
    const a = blockAngles[i];
    const b = i + 1 < blockAngles.length ? blockAngles[i + 1] : blockAngles[0] + Math.PI * 2;
    const gap = b - a;
    if (gap > maxGap) {
      maxGap = gap;
      gapMid = a + gap * 0.5;
    }
  }

  if (maxGap < Math.PI - 0.04) {
    return { stable: true, escapeDirs: [], lowerCount: lowerGrains.length, grainCount, wallCount: walls.length, maxGap };
  }

  const escapeDirs = [
    [Math.cos(gapMid), Math.sin(gapMid)],
    [Math.cos(gapMid + 0.14), Math.sin(gapMid + 0.14)],
    [Math.cos(gapMid - 0.14), Math.sin(gapMid - 0.14)],
  ];
  if (lowerGrains.length >= 2) addSeamTangents(lowerGrains[0], lowerGrains[1], escapeDirs);
  return { stable: false, escapeDirs, lowerCount: lowerGrains.length, grainCount, wallCount: walls.length, maxGap };
}

export function isFoodSupportStable(item, itemBounds, supportState, supportingBounds, world, contactTol = 0.08) {
  return Boolean(evaluateFoodStability(item, itemBounds, supportState, supportingBounds, world, contactTol).stable);
}

export function settleFoodGrainOnPile(
  item,
  itemBounds,
  refY,
  ceilY,
  supportingBounds,
  world,
  dishBox,
  opts = {}
) {
  const { minZ, maxZ } = getFoodZLimits(item);
  const startX = item.x;
  const startZ = clamp(itemBounds.z, minZ, maxZ);
  const maxDrift = opts.maxHorizontalDrift;
  const maxZDrift = opts.maxZDrift;
  const withinDrift = (x, z) =>
    (!Number.isFinite(maxDrift) || Math.hypot(x - startX, z - startZ) <= maxDrift) &&
    (!Number.isFinite(maxZDrift) || Math.abs(z - startZ) <= maxZDrift);

  let filterCenterX = startX;
  const supBuckets = opts.supportingXBuckets || null;
  const localSupScratch = supBuckets ? [] : null;
  let localSup = supBuckets
    ? queryFoodXBuckets(supBuckets, filterCenterX - 8.5, filterCenterX + 8.5, localSupScratch)
    : (supportingBounds || []).filter(
        (b) => b.ref?.id !== item.id && Math.abs(b.x - filterCenterX) <= 8.5
      );

  const maxRollSteps = opts.maxRollSteps ?? 48;
  const maxRiseCy = Number.isFinite(opts.maxRiseCy) ? opts.maxRiseCy : null;
  let cur = computeFoodSupportAt(item, itemBounds, startX, startZ, refY, ceilY, localSup, world, dishBox, opts);
  if (!cur || (maxRiseCy !== null && cur.cy < maxRiseCy)) {
    const ringSup = supBuckets
      ? queryFoodXBuckets(supBuckets, startX - 10.5, startX + 10.5, [])
      : supportingBounds;
    let best = null;
    let bestDist = Infinity;
    for (const dr of [0.6, 1.2, 1.8, 2.5, 3.5, 5.0, 7.0]) {
      for (let k = 0; k < 12; k++) {
        const ang = (k / 12) * Math.PI * 2;
        const cx = startX + Math.cos(ang) * dr;
        const cz = clamp(startZ + Math.sin(ang) * dr, minZ, maxZ);
        if (!withinDrift(cx, cz)) continue;
        const cand = computeFoodSupportAt(
          item,
          itemBounds,
          cx,
          cz,
          refY,
          ceilY,
          ringSup,
          world,
          dishBox,
          opts
        );
        if (!cand) continue;
        if (maxRiseCy !== null && cand.cy < maxRiseCy) continue;
        const d = Math.hypot(cx - startX, cz - startZ);
        if (!best || cand.cy > best.cy + 1e-4 || (Math.abs(cand.cy - best.cy) <= 1e-4 && d < bestDist)) {
          best = cand;
          bestDist = d;
        }
      }
      if (best) break;
    }
    if (!best) return null;
    cur = best;
    filterCenterX = cur.x;
    localSup = supBuckets
      ? queryFoodXBuckets(supBuckets, filterCenterX - 8.5, filterCenterX + 8.5, localSupScratch)
      : (supportingBounds || []).filter(
          (b) => b.ref?.id !== item.id && Math.abs(b.x - filterCenterX) <= 8.5
        );
  }

  const maxSeatSteps = 6;
  if (cur.supportedBy === null || cur.supportedByFalling || maxRollSteps === 0) {
    return cur;
  }

  let rollSteps = 0;
  let seatSteps = 0;

  for (let iter = 0; iter < maxRollSteps + maxSeatSteps + 4; iter++) {
    const stab = evaluateFoodStability(item, itemBounds, cur, localSup, world, 0.08);
    if (stab.stable) {
      if (seatSteps >= maxSeatSteps) break;
    } else if (rollSteps >= maxRollSteps) {
      break;
    }

    const isHoney = cur.supportedBy.kind === 'honey';
    const dirs = stab.escapeDirs.length > 0 ? [...stab.escapeDirs, ...FOOD_COMPASS_16] : FOOD_COMPASS_16;
    const stepSizes = stab.stable
      ? [0.06, 0.025, 0.008]
      : isHoney
      ? [0.55, 0.25, 0.10, 0.03]
      : [0.22, 0.10, 0.035, 0.012];
    const barrierSlack = stab.stable ? 0.005 : 0.015;

    let bestNext = null;
    let bestCy = cur.cy + 1e-4;
    for (const d of stepSizes) {
      let foundAtScale = false;
      for (const [ux, uz] of dirs) {
        const nx = cur.x + ux * d;
        const nz = clamp(cur.z + uz * d, minZ, maxZ);
        if (Math.hypot(nx - cur.x, nz - cur.z) < 1e-4 || !withinDrift(nx, nz)) continue;
        const cand = computeFoodSupportAt(item, itemBounds, nx, nz, refY, ceilY, localSup, world, dishBox, opts);
        if (!cand || cand.cy <= bestCy) continue;
        const mx = (cur.x + nx) * 0.5;
        const mz = (cur.z + nz) * 0.5;
        const mid = computeFoodSupportAt(item, itemBounds, mx, mz, refY, ceilY, localSup, world, dishBox, opts);
        if (mid !== null && mid.cy >= cur.cy - barrierSlack) {
          bestCy = cand.cy;
          bestNext = cand;
          foundAtScale = true;
        }
      }
      if (foundAtScale && d >= 0.10) break;
    }

    if (!bestNext) break;
    cur = bestNext;
    if (stab.stable) seatSteps++;
    else rollSteps++;
    if (cur.supportedBy === null || cur.supportedByFalling) break;
    if (Math.abs(cur.x - filterCenterX) > 2.5) {
      filterCenterX = cur.x;
      localSup = supBuckets
        ? queryFoodXBuckets(supBuckets, filterCenterX - 8.5, filterCenterX + 8.5, localSupScratch)
        : (supportingBounds || []).filter(
            (b) => b.ref?.id !== item.id && Math.abs(b.x - filterCenterX) <= 8.5
          );
    }
  }

  return cur;
}

export function resolveFoodCollisions(colony, world, opts = {}) {
  const settleIds = opts.settleIds || null;
  const noSettleIds = !settleIds || settleIds.size === 0;
  if (noSettleIds && matchesFoodEquil(colony, world, colony?._foodCollisionEquil)) {
    return false;
  }

  const entries = [];
  for (const f of colony?.food || []) {
    if (f.carriedBy !== null && f.carriedBy !== undefined) continue;
    if (f.type === FOOD_TYPE.WATER || (f.mass ?? 0) <= 0.01) continue;
    const b = getFoodBounds(f);
    if (b) entries.push({ item: f, bounds: b });
  }
  if (entries.length <= 1) {
    if (noSettleIds && colony) colony._foodCollisionEquil = captureFoodEquil(colony, world);
    return false;
  }

  if (noSettleIds) {
    const byMinX = entries.slice().sort((u, v) => (u.bounds.x - u.bounds.rx) - (v.bounds.x - v.bounds.rx));
    let anyPairOverlap = false;
    for (let i = 0; i < byMinX.length && !anyPairOverlap; i++) {
      const a = byMinX[i].bounds;
      const aMaxX = a.x + a.rx;
      for (let j = i + 1; j < byMinX.length; j++) {
        const b = byMinX[j].bounds;
        if (b.x - b.rx >= aMaxX) break;
        if (Math.abs(a.y - b.y) >= a.ry + b.ry) continue;
        if (Math.abs(a.z - b.z) >= a.rz + b.rz) continue;
        if (ellipsoidEllipsoidOverlap(a, b, 0)) {
          anyPairOverlap = true;
          break;
        }
      }
    }
    if (!anyPairOverlap) {
      if (colony) colony._foodCollisionEquil = captureFoodEquil(colony, world);
      return false;
    }
  }

  const dishBox = world ? getWaterDishBox(world) : null;
  const honeyEntries = [];
  const solidEntries = [];
  for (const e of entries) {
    if (e.item.type === FOOD_TYPE.HONEY) honeyEntries.push(e);
    else solidEntries.push(e);
  }
  honeyEntries.sort((a, b) => a.item.id - b.item.id);

  let anyMoved = false;
  const settledBounds = [];
  const settledBuckets = createFoodXBuckets();
  const localScratch = [];

  // Pass 1: Honey vs Honey (side-by-side on ground, never stacked vertically)
  const honeyZOpts = [0, -0.8, 0.8, -1.2, 1.2];
  for (const e of honeyEntries) {
    const nearHoney = queryFoodXBuckets(settledBuckets, e.bounds.x - e.bounds.rx, e.bounds.x + e.bounds.rx, localScratch);
    const overlapsExisting = nearHoney.some((o) => ellipsoidEllipsoidOverlap(e.bounds, o, 0));
    if (overlapsExisting) {
      const origX = e.item.x;
      const origZ = e.bounds.z;
      const zList = [origZ, ...honeyZOpts.filter((zv) => Math.abs(zv - origZ) > 0.05)];
      let placed = false;
      for (let absDx = 0; absDx <= 36 && !placed; absDx++) {
        const dxList = absDx === 0 ? [0] : [absDx, -absDx];
        for (const dx of dxList) {
          const cx = origX + dx;
          if (cx < WORLD.WALL_MARGIN_MM + 2 || cx > WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2) continue;
          if (
            dishBox &&
            world?.waterDish &&
            Math.abs(cx - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + e.bounds.rx + 1.2
          ) {
            continue;
          }
          const cySim = world
            ? world.getSurfaceYMM(cx) - FOOD_REST_OFFSET_MM.honey
            : e.item.y;
          const cyCenter = cySim + (e.bounds.y - e.item.y);
          if (world && world.isSolidMM(cx, cyCenter)) continue;
          const nearCand = queryFoodXBuckets(settledBuckets, cx - e.bounds.rx, cx + e.bounds.rx, localScratch);
          for (const cz of zList) {
            const testB = { ...e.bounds, x: cx, y: cyCenter, z: cz };
            if (!nearCand.some((o) => ellipsoidEllipsoidOverlap(testB, o, 0))) {
              applyFoodPos(e.item, e.bounds, cx, cyCenter, cz);
              anyMoved = true;
              placed = true;
              break;
            }
          }
          if (placed) break;
        }
      }
    }
    settledBounds.push(e.bounds);
    insertFoodXBucket(settledBuckets, e.bounds);
  }

  // Pass 2: Solid Food (existing anchored before newly dropped, then bottom-to-top)
  solidEntries.sort((a, b) => {
    const aSettle = settleIds && settleIds.has(a.item.id) ? 1 : 0;
    const bSettle = settleIds && settleIds.has(b.item.id) ? 1 : 0;
    if (aSettle !== bSettle) return aSettle - bSettle;
    if (Math.abs(a.bounds.y - b.bounds.y) > 0.05) {
      return b.bounds.y - a.bounds.y;
    }
    return a.item.id - b.item.id;
  });

  const maxRollSteps = opts.maxRollSteps ?? 48;
  const movedXs = [];
  for (const e of solidEntries) {
    const nearSettled = queryFoodXBuckets(settledBuckets, e.bounds.x - e.bounds.rx, e.bounds.x + e.bounds.rx, localScratch);
    const overlapsAny = nearSettled.some((o) => ellipsoidEllipsoidOverlap(e.bounds, o, 0));
    const isAirborneFalling = Boolean(e.item._falling) && !(settleIds && settleIds.has(e.item.id));
    const mustSettle =
      overlapsAny ||
      Boolean(settleIds && settleIds.has(e.item.id)) ||
      (!isAirborneFalling && movedXs.some((mx) => Math.abs(e.bounds.x - mx) <= 5.0));
    if (mustSettle) {
      const onClosedSurface = world
        ? !e.item.stored && !world.isOpenShaftMouthAt(e.item.x) && e.bounds.bottomY <= world.getSurfaceYMM(e.item.x) + 2.5
        : false;
      const ceilY =
        !world || onClosedSurface
          ? null
          : world.findCeilingYMM(e.item.x, Math.min(WORLD.HEIGHT_MM - 2, e.bounds.bottomY), 24);

      const prevX = e.item.x;
      const prevY = e.item.y;
      const prevZ = e.bounds.z;
      const applyDriftBounds = !settleIds || settleIds.has(e.item.id);
      const itemMaxRiseCy =
        Number.isFinite(opts.maxRiseCy) && (!settleIds || settleIds.has(e.item.id))
          ? opts.maxRiseCy
          : Number.isFinite(e.item._noRiseCy)
          ? e.item._noRiseCy
          : isAirborneFalling
          ? e.bounds.y - 0.15
          : undefined;
      const res = settleFoodGrainOnPile(
        e.item,
        e.bounds,
        e.bounds.bottomY,
        ceilY,
        settledBounds,
        world,
        dishBox,
        {
          maxRollSteps,
          forceSurfaceFloor: onClosedSurface,
          maxHorizontalDrift: applyDriftBounds ? opts.maxHorizontalDrift : undefined,
          maxZDrift: applyDriftBounds ? opts.maxZDrift : undefined,
          maxRiseCy: itemMaxRiseCy,
          supportingXBuckets: settledBuckets,
        }
      );
      let itemMoved = false;
      if (res) {
        applyFoodPos(e.item, e.bounds, res.x, res.cy, res.z);
        if (
          Math.abs(e.item.x - prevX) > 1e-4 ||
          Math.abs(e.item.y - prevY) > 1e-4 ||
          Math.abs(e.bounds.z - prevZ) > 1e-4
        ) {
          anyMoved = true;
          itemMoved = true;
        }
      }

      // Strict verification fallback: guarantee zero residual ellipsoid-ellipsoid overlap
      const zLimits = getFoodZLimits(e.item);
      for (let sepIter = 0; sepIter < 16; sepIter++) {
        const nearSep = queryFoodXBuckets(settledBuckets, e.bounds.x - e.bounds.rx, e.bounds.x + e.bounds.rx, localScratch);
        let hit = null;
        for (const o of nearSep) {
          const h = ellipsoidEllipsoidOverlap(e.bounds, o, 0);
          if (h && (!hit || h.pen > hit.pen)) hit = h;
        }
        if (!hit) break;

        const eps = FOOD_CONTACT_EPS + 0.01;
        const candidates = [];
        const czPos = e.bounds.z + hit.zClearPos + eps;
        const czNeg = e.bounds.z - hit.zClearNeg - eps;
        if (czPos <= zLimits.maxZ) candidates.push({ x: e.bounds.x, cy: e.bounds.y, z: czPos, cost: hit.zClearPos });
        if (czNeg >= zLimits.minZ) candidates.push({ x: e.bounds.x, cy: e.bounds.y, z: czNeg, cost: hit.zClearNeg });
        candidates.push({ x: e.bounds.x + hit.xClearPos + eps, cy: e.bounds.y, z: e.bounds.z, cost: hit.xClearPos });
        candidates.push({ x: e.bounds.x - hit.xClearNeg - eps, cy: e.bounds.y, z: e.bounds.z, cost: hit.xClearNeg });
        const upCy = e.bounds.y - (hit.yClearUp + eps);
        const upPenalty = Number.isFinite(itemMaxRiseCy) && upCy < itemMaxRiseCy ? 100 : 2.5;
        candidates.push({ x: e.bounds.x, cy: upCy, z: e.bounds.z, cost: hit.yClearUp + upPenalty });
        candidates.sort((u, v) => u.cost - v.cost);

        let movedSep = false;
        for (const c of candidates) {
          if (c.x < WORLD.WALL_MARGIN_MM + 2 || c.x > WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2) continue;
          if (c.z < zLimits.minZ || c.z > zLimits.maxZ) continue;
          const topY = c.cy - e.bounds.ry;
          if (topY < 3.0) continue;
          if (ceilY !== null && topY < ceilY + 0.12) continue;
          if (
            world &&
            dishBox &&
            world.waterDish &&
            c.cy <= world.getSurfaceYMM(c.x) + 2.5 &&
            Math.abs(c.x - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + e.bounds.rx + 1.2
          ) {
            continue;
          }
          if (world && (world.isSolidMM(c.x, c.cy) || world.isSolidMM(c.x, topY))) continue;
          applyFoodPos(e.item, e.bounds, c.x, c.cy, c.z);
          anyMoved = true;
          itemMoved = true;
          movedSep = true;
          break;
        }
        if (!movedSep) {
          const pushX = clamp(
            e.bounds.x + hit.nx * (hit.pen + eps),
            WORLD.WALL_MARGIN_MM + 2,
            WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2
          );
          const rawPushCy = e.bounds.y + Math.min(0, hit.ny) * (hit.pen + eps);
          const pushCy = Math.max(
            3.0 + e.bounds.ry,
            Number.isFinite(itemMaxRiseCy) && Math.hypot(hit.nx, hit.nz) > 0.15
              ? Math.max(itemMaxRiseCy, rawPushCy)
              : rawPushCy
          );
          const pushZ = clamp(e.bounds.z + hit.nz * (hit.pen + eps), zLimits.minZ, zLimits.maxZ);
          applyFoodPos(e.item, e.bounds, pushX, pushCy, pushZ);
          anyMoved = true;
          itemMoved = true;
        }
      }
      if (itemMoved) {
        movedXs.push(prevX);
        if (Math.abs(e.item.x - prevX) > 1e-4) movedXs.push(e.item.x);
      }
    }
    settledBounds.push(e.bounds);
    insertFoodXBucket(settledBuckets, e.bounds);
  }

  if (colony) {
    if (anyMoved) {
      colony._foodCollisionEquil = null;
      colony._foodGravityEquil = null;
    } else if (noSettleIds) {
      colony._foodCollisionEquil = captureFoodEquil(colony, world);
    }
  }
  return anyMoved;
}

function sphereSphereIntersects(a, b, margin = 0) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  const minD = a.r + b.r + margin;
  return !(dx * dx + dy * dy + dz * dz >= minD * minD);
}

function sphereEllipsoidIntersects(sphere, obj, margin = 0) {
  const ax = obj.rx + sphere.r + margin;
  const dx = sphere.x - obj.x;
  if (dx >= ax || dx <= -ax) return false;
  const ay = obj.ry + sphere.r + margin;
  const dy = sphere.y - obj.y;
  if (dy >= ay || dy <= -ay) return false;
  const az = obj.rz + sphere.r + margin;
  const dz = sphere.z - obj.z;
  if (dz >= az || dz <= -az) return false;
  const ux = dx / ax;
  const uy = dy / ay;
  const uz = dz / az;
  return !(ux * ux + uy * uy + uz * uz >= 1.0 - SOLID_EPS);
}

function sphereBoxIntersects(sphere, box, margin = 0) {
  const cx = clamp(sphere.x, box.minX, box.maxX);
  const cy = clamp(sphere.y, box.minY, box.maxY);
  const cz = clamp(sphere.z, box.minZ, box.maxZ);
  const dx = sphere.x - cx;
  const dy = sphere.y - cy;
  const dz = sphere.z - cz;
  const r = sphere.r + margin;
  return !(dx * dx + dy * dy + dz * dz >= r * r - SOLID_EPS);
}

export function antOverlapsObject(ant, obj, margin = 0) {
  if (!ant || !obj || ant.state === ANT_STATE.DEAD) return false;
  if (obj.ref && obj.ref.carriedBy === ant.id) return false;
  const spheres = getAntBodySpheres(ant);
  for (let i = 0; i < spheres.length; i++) {
    if (sphereEllipsoidIntersects(spheres[i], obj, margin)) return true;
  }
  return false;
}

export function antsOverlap(antA, antB, margin = 0) {
  if (!antA || !antB || antA.id === antB.id) return false;
  if (antA.state === ANT_STATE.DEAD || antB.state === ANT_STATE.DEAD) return false;
  const sA = getAntBodySpheres(antA);
  const sB = getAntBodySpheres(antB);
  for (let i = 0; i < sA.length; i++) {
    const a = sA[i];
    for (let j = 0; j < sB.length; j++) {
      if (sphereSphereIntersects(a, sB[j], margin)) return true;
    }
  }
  return false;
}

export function antOverlapsWaterDish(ant, dishBox, margin = 0) {
  if (!ant || !dishBox || ant.state === ANT_STATE.DEAD) return false;
  const spheres = getAntBodySpheres(ant);
  for (let i = 0; i < spheres.length; i++) {
    if (sphereBoxIntersects(spheres[i], dishBox, margin)) return true;
  }
  return false;
}

/**
 * Walkable raised top Y over any climbable solid object (seeds/protein/brood/corpse, NEVER honey)
 * overlapping (x, z) so ants step cleanly over food piles instead of clipping inside them.
 */
export function getClimbableSurfaceYAt(x, z, baseGroundY, solidObjects, excludeCarrierId = null, antRadZ = 0.64, world = null) {
  let topY = baseGroundY;
  if (!solidObjects || solidObjects.length === 0) return topY;
  let minBottomY;
  if (world) {
    const ceilY = world.findCeilingYMM(x, baseGroundY - 0.6, 24);
    minBottomY = ceilY !== null ? ceilY : 4.0;
  } else {
    minBottomY = baseGroundY - 12.0;
  }
  const nearObjs = getSolidObjectsInXRange(solidObjects, x - 0.6, x + 0.6);
  for (const obj of nearObjs) {
    if (!obj.climbable) continue;
    if (excludeCarrierId !== null && obj.ref?.carriedBy === excludeCarrierId) continue;
    // Ignore objects in upper chambers or deep below the ground line
    if (obj.bottomY < minBottomY || obj.topY > baseGroundY + 1.0) continue;
    const dx = x - obj.x;
    const effRx = obj.rx + 0.55;
    if (Math.abs(dx) >= effRx) continue;
    const dz = z - obj.z;
    const effRz = obj.rz + antRadZ * 0.85;
    if (Math.abs(dz) >= effRz) continue;
    const ux = dx / effRx;
    const uz = dz / effRz;
    const inside = 1 - ux * ux - uz * uz;
    if (inside <= 0) continue;
    const objSurfY = obj.y - (obj.ry + 0.14) * Math.sqrt(inside);
    if (objSurfY < topY) {
      topY = objSurfY;
    }
  }
  return topY;
}

/**
 * Exact minimum stand Y clearing all climbable solid objects across all body spheres.
 * Queens do not climb onto food piles unless explicitly requested (preserving Z/X resolution).
 */
export function getAntClimbableStandY(ant, x, z, baseGroundY, solidObjects, world = null, opts = {}) {
  const isQueen = ant.caste === CASTE.QUEEN;
  const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
  const baseStandY = baseGroundY - clearance;
  if (!solidObjects || solidObjects.length === 0 || (isQueen && !opts.allowQueenClimb)) {
    return baseStandY;
  }
  const ceilY = world ? world.findCeilingYMM(x, baseGroundY - 0.6, 24) : null;
  const minBottomY = ceilY !== null ? ceilY : world ? 4.0 : baseGroundY - 12.0;
  const minAllowedY = ceilY !== null ? ceilY + clearance : 2.5;
  const spheres = getAntBodySpheres(ant, { x, y: baseStandY, z });
  let bestY = baseStandY;
  const nearObjs = getSolidObjectsInXRange(solidObjects, x - 4.6, x + 4.6);
  for (const obj of nearObjs) {
    if (!obj.climbable) continue;
    if (obj.ref?.carriedBy === ant.id) continue;
    if (obj.bottomY < minBottomY || obj.topY > baseGroundY + 1.0) continue;
    if (Math.abs(x - obj.x) > obj.rx + 4.5) continue;
    if (Math.abs(z - obj.z) > obj.rz + 3.0) continue;
    for (const sp of spheres) {
      const ax = obj.rx + sp.r + 0.02;
      const ay = obj.ry + sp.r + 0.02;
      const az = obj.rz + sp.r + 0.02;
      const dx = sp.x - obj.x;
      const dz = sp.z - obj.z;
      if (Math.abs(dx) >= ax || Math.abs(dz) >= az) continue;
      const r2 = (dx / ax) * (dx / ax) + (dz / az) * (dz / az);
      if (r2 >= 1.0) continue;
      const spClearY = obj.y - ay * Math.sqrt(1.0 - r2) - 0.02;
      const candAntY = spClearY - (sp.y - baseStandY);
      if (candAntY < bestY) {
        bestY = candAntY;
      }
    }
  }
  return Math.max(minAllowedY, Math.min(baseStandY, bestY));
}

export function wouldAntOverlapAt(ant, tx, ty, tz, solidObjects, ants, dishBox = null, ignoreAntId = null) {
  const spheres = getAntBodySpheres(ant, { x: tx, y: ty, z: tz });
  if (dishBox) {
    for (let i = 0; i < spheres.length; i++) {
      if (sphereBoxIntersects(spheres[i], dishBox, 0.0)) return true;
    }
  }
  if (solidObjects && solidObjects.length > 0) {
    const nearObjs = getSolidObjectsInXRange(solidObjects, tx - 6.9, tx + 6.9);
    for (let i = 0; i < nearObjs.length; i++) {
      const obj = nearObjs[i];
      if (obj.ref?.carriedBy === ant.id) continue;
      if (Math.abs(tx - obj.x) > obj.rx + 6.8 || Math.abs(ty - obj.y) > obj.ry + 6.5) continue;
      for (let j = 0; j < spheres.length; j++) {
        if (sphereEllipsoidIntersects(spheres[j], obj, 0.0)) return true;
      }
    }
  }
  if (ants) {
    for (let i = 0; i < ants.length; i++) {
      const other = ants[i];
      if (other.id === ant.id || other.id === ignoreAntId || other.state === ANT_STATE.DEAD) continue;
      if (Math.abs(other.x - tx) > 11.5 || Math.abs(other.y - ty) > 9.5) continue;
      const oSpheres = getAntBodySpheres(other);
      for (let j = 0; j < spheres.length; j++) {
        const sp = spheres[j];
        for (let k = 0; k < oSpheres.length; k++) {
          if (sphereSphereIntersects(sp, oSpheres[k], 0.0)) return true;
        }
      }
    }
  }
  return false;
}

export function getMinNonOverlappingZGap(antA, antB, margin = 0.08) {
  const sA = getAntBodySpheres(antA);
  const sB = getAntBodySpheres(antB);
  let maxGap = 0;
  for (const sa of sA) {
    for (const sb of sB) {
      const dx = sa.x - sb.x;
      const dy = sa.y - sb.y;
      const minD = sa.r + sb.r + margin;
      const xy2 = dx * dx + dy * dy;
      if (xy2 < minD * minD) {
        const need = Math.sqrt(minD * minD - xy2);
        if (need > maxGap) maxGap = need;
      }
    }
  }
  return maxGap;
}

/**
 * True if the ant's feet rest on top of a climbable solid object (food/brood/corpse).
 */
export function hasSolidObjectFootSupport(ant, solidObjects, clearance) {
  if (!solidObjects || solidObjects.length === 0) return false;
  const footY = ant.y + clearance;
  const antZ = ant.z ?? 0;
  const antRadZ = getAntBodyRadiusZ(ant);
  const xPad = ant.caste === CASTE.QUEEN ? 2.2 : 1.85;
  const nearObjs = getSolidObjectsInXRange(solidObjects, ant.x - xPad, ant.x + xPad);
  for (const obj of nearObjs) {
    if (!obj.climbable) continue;
    if (obj.ref?.carriedBy === ant.id) continue;
    if (Math.abs(ant.x - obj.x) > obj.rx + xPad) continue;
    if (Math.abs(antZ - obj.z) > obj.rz + antRadZ + 0.4) continue;
    if (footY >= obj.topY - 0.95 && footY <= obj.bottomY + 0.35) {
      return true;
    }
  }
  return false;
}

function getActiveTargetRef(ant, colony) {
  if (!ant) return null;
  if (ant.state === ANT_STATE.HARVEST && ant._avoidFoodId !== null) {
    // Target food is matched by proximity below; return ref if already known
  }
  if (ant.carryingId !== null && ant.carrying !== CARRY.NONE) {
    return null;
  }
  if (colony && (ant.state === ANT_STATE.HARVEST || ant.state === ANT_STATE.NECROPHORESIS)) {
    let best = null;
    let bestD = 3.6;
    if (ant.state === ANT_STATE.HARVEST) {
      for (const f of colony.food || []) {
        if (f.carriedBy !== null || f.spoiled || f.type === FOOD_TYPE.WATER || f.type === FOOD_TYPE.CHAFF) continue;
        const d = Math.hypot(f.x - ant.targetX, f.y - ant.targetY);
        if (d < bestD) {
          bestD = d;
          best = f;
        }
      }
    } else {
      for (const c of colony.corpses || []) {
        if (c.carriedBy !== null || c.onMidden) continue;
        const d = Math.hypot(c.x - ant.targetX, c.y - ant.targetY);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      for (const f of colony.food || []) {
        if (f.carriedBy !== null || !f.portable || f.onMidden) continue;
        if (!(f.spoiled || f.type === FOOD_TYPE.CHAFF)) continue;
        const d = Math.hypot(f.x - ant.targetX, f.y - ant.targetY);
        if (d < bestD) {
          bestD = d;
          best = f;
        }
      }
    }
    return best;
  }
  return null;
}

/**
 * Lookahead Z-lane avoidance steering around honey, food piles, brood, corpses, and perceived ants.
 * Returns { avoidZ, urgency, holdOnly, blockedForward, feelerActive, closestAnt, allZBlocked }
 * or null if path ahead is clear.
 */
export function computeObstacleAvoidanceZ(
  ant,
  dirX,
  dirY,
  solidObjects,
  ants,
  world,
  targetObjRef = null,
  opts = null
) {
  if ((ant.surfacePlane || 0) !== 0) return null;
  const profile =
    opts?.profile ||
    getAntSensoryProfile(ant, world, opts?.env || null, opts?.lightMode || 'auto');
  const isQueen = ant.caste === CASTE.QUEEN;
  const zLim = isQueen ? QUEEN_Z_LIMIT : profile.onSurface ? 4.15 : 3.8;
  const curZ = ant.z ?? 0;
  const antRadZ = getAntBodyRadiusZ(ant);
  const antRadXY = antRadZ;
  const lookAhead = isQueen ? 7.5 : 9.0;
  const dLen = Math.hypot(dirX, dirY) || 1;
  const nx = dirX / dLen;
  const ny = dirY / dLen;
  const px = -ny;
  const py = nx;

  const allBlockers = [];
  const targetFwd = targetObjRef ? (targetObjRef.x - ant.x) * nx + (targetObjRef.y - ant.y) * ny : -1;
  const objQueryPad = lookAhead + 2.5;
  const nearAvoidObjs = getSolidObjectsInXRange(solidObjects, ant.x - objQueryPad, ant.x + objQueryPad);

  for (const obj of nearAvoidObjs) {
    if (obj.ref?.carriedBy === ant.id) continue;
    if (obj.climbable && ant.caste !== CASTE.QUEEN) continue;
    if (targetObjRef && obj.ref === targetObjRef && obj.climbable) continue;
    const dx = obj.x - ant.x;
    const dy = obj.y - ant.y;
    const fwd = dx * nx + dy * ny;
    if (fwd < -(obj.rx + 1.0) || fwd > lookAhead + obj.rx) continue;
    if (obj.climbable && targetFwd > 0 && fwd > targetFwd + 0.5) continue;
    const lat = Math.abs(dx * px + dy * py);
    const latClear = obj.kind === 'honey' ? Math.max(obj.rx, obj.ry) + antRadXY + 0.55 : obj.ry + antRadXY + 0.35;
    if (lat > latClear) continue;
    allBlockers.push({
      zMin: obj.z - (obj.rz + antRadZ + 0.30),
      zMax: obj.z + (obj.rz + antRadZ + 0.30),
      weight: obj.kind === 'honey' ? 3.0 : obj.ref === targetObjRef ? 1.8 : 1.4,
      fwd: Math.max(0, fwd),
      rawFwd: fwd,
      climbable: Boolean(obj.climbable),
      isAnt: false,
      oz: obj.z,
      prefSign: 0,
      oncoming: false,
      oLen: 0,
    });
  }

  const antCarriesRefuse =
    ant.carrying === CARRY.SOIL || ant.carrying === CARRY.CORPSE || ant.carrying === CARRY.CHAFF;
  const perceived = perceiveNearbyAnts(ant, nx, ny, ants, world, profile);
  const sightDenom = Math.max(8, profile.sightRangeMM);
  let feelerActive = false;
  let closestAnt = null;
  let closestRank = Infinity;
  const feelerBlockers = [];

  for (const p of perceived) {
    if (opts?.ignoreAntId != null && p.other.id === opts.ignoreAntId) continue;
    if (Math.abs(p.lat) > antRadXY + p.oRad + 0.55) continue;
    const relevant =
      p.oncoming ||
      p.crossing ||
      p.stationary ||
      p.turning ||
      p.oIsQueen ||
      p.sameDirSlower ||
      (p.byFeelers && p.fwd > -(p.oLen + 0.5));
    if (!relevant) continue;

    if (p.byFeelers && p.fwd > -0.5 && p.fwd < profile.feelerRangeMM) {
      feelerActive = true;
    }

    const other = p.other;
    const otherCarriesRefuse =
      other.carrying === CARRY.SOIL || other.carrying === CARRY.CORPSE || other.carrying === CARRY.CHAFF;
    let prefSign;
    if (antCarriesRefuse && !otherCarriesRefuse) prefSign = -1;
    else if (!antCarriesRefuse && otherCarriesRefuse) prefSign = 1;
    else prefSign = ant.id > other.id ? 1 : -1;

    const baseW = p.oIsQueen
      ? 3.0
      : p.oncoming
      ? 2.5
      : p.stationary
      ? 2.1
      : p.sameDirSlower
      ? 1.8
      : 1.5;
    const prox = clamp(1.25 - Math.max(0, p.fwd) / sightDenom, 0.55, 1.25);
    const zPad = antRadZ + p.oRad + 0.32;
    const usePred = p.ttc < 0.9 && p.fwd > 0;
    const zMinEnv = (usePred ? Math.min(p.oBodyZ, p.predOz) : p.oBodyZ) - zPad;
    const zMaxEnv = (usePred ? Math.max(p.oBodyZ, p.predOz) : p.oBodyZ) + zPad;

    if (p.fwd > -0.6) {
      const overlapsCurZ = curZ > zMinEnv - 0.35 && curZ < zMaxEnv + 0.35;
      const d3 = Math.hypot(p.dx, p.dy, p.dz);
      const rank =
        (p.byFeelers && overlapsCurZ ? 0 : p.byFeelers ? 20 : overlapsCurZ ? 40 : 80) + d3;
      if (rank < closestRank) {
        closestRank = rank;
        closestAnt = p;
      }
      if (
        p.byFeelers &&
        p.fwd > -0.4 &&
        p.fwd < 4.8 &&
        p.stationary &&
        Math.abs(p.dz) <= zPad + 0.6
      ) {
        feelerBlockers.push(p);
      }
    }

    allBlockers.push({
      zMin: zMinEnv,
      zMax: zMaxEnv,
      weight: baseW * prox,
      fwd: Math.max(0, p.fwd),
      rawFwd: p.fwd,
      climbable: false,
      isAnt: true,
      oz: p.oBodyZ,
      prefSign,
      oncoming: p.oncoming,
      oLen: p.oLen,
    });
  }

  if (allBlockers.length === 0) return null;

  const coveringCur = allBlockers.filter((bl) => curZ > bl.zMin + 0.10 && curZ < bl.zMax - 0.10);
  const blockedForward = coveringCur.some(
    (bl) => bl.rawFwd > -Math.max(0.5, (bl.oLen || 0) * 0.45) && bl.rawFwd < profile.feelerRangeMM
  );

  if (coveringCur.length === 0) {
    const tgtZ = ant.targetZ;
    let driftsIntoBlocker = false;
    if (Number.isFinite(tgtZ) && Math.abs(tgtZ - curZ) > 0.08) {
      const zLo = Math.min(curZ, tgtZ);
      const zHi = Math.max(curZ, tgtZ);
      driftsIntoBlocker = allBlockers.some(
        (bl) =>
          (tgtZ > bl.zMin && tgtZ < bl.zMax) ||
          (bl.fwd < 5.0 && bl.oz > zLo && bl.oz < zHi)
      );
    }
    if (driftsIntoBlocker || feelerActive) {
      return {
        avoidZ: curZ,
        urgency: 0.85,
        holdOnly: true,
        blockedForward: false,
        feelerActive,
        closestAnt,
        feelerBlockers,
        allZBlocked: false,
      };
    }
    return null;
  }

  const candidates = [];
  for (let z = -zLim; z <= zLim + 0.001; z += 0.25) {
    candidates.push(clamp(z, -zLim, zLim));
  }
  candidates.push(-zLim, zLim, clamp(curZ, -zLim, zLim), clamp(ant.targetZ ?? curZ, -zLim, zLim));

  const evalPenalty = (z) => {
    let penalty = 0;
    for (const bl of allBlockers) {
      if (z > bl.zMin && z < bl.zMax) {
        const dIn = Math.min(z - bl.zMin, bl.zMax - z);
        penalty += (10 + dIn * 8) * bl.weight;
      }
    }
    return penalty;
  };

  let closestOncoming = null;
  for (const bl of allBlockers) {
    if (bl.oncoming && (!closestOncoming || bl.fwd < closestOncoming.fwd)) {
      closestOncoming = bl;
    }
  }

  const laneSign = getDirectionalLaneSign(ant, nx, ny);
  const curPenalty = evalPenalty(curZ);
  const lockActive = (ant._avoidZLockTimer || 0) > 0;
  let bestZ = curZ;
  let bestScore = Infinity;

  for (const z of candidates) {
    const pen = evalPenalty(z);
    let crossPen = 0;
    const zLo = Math.min(curZ, z);
    const zHi = Math.max(curZ, z);
    for (const bl of allBlockers) {
      const crossLim = Math.max(3.8, (bl.oLen || 0) * 0.95);
      if (!bl.climbable && bl.fwd < crossLim && bl.oz > zLo && bl.oz < zHi) {
        crossPen += 28;
      }
    }
    const moveCost = Math.abs(z - curZ);
    let hystPen = 0;
    if (lockActive) {
      if (Number.isFinite(ant._avoidLockedZ)) {
        hystPen += Math.abs(z - ant._avoidLockedZ) * 0.70;
      }
      if ((ant._avoidDir || 0) !== 0 && (z - curZ) * ant._avoidDir < -0.15) {
        hystPen += 2.6;
      }
    }
    const refZ = closestOncoming ? closestOncoming.oz : curZ;
    const tieBreak =
      -0.24 * laneSign * Math.sign(z - refZ) - 0.12 * laneSign * (z / Math.max(1, zLim));
    const score = pen + crossPen + moveCost + hystPen + tieBreak;
    if (score < bestScore) {
      bestScore = score;
      bestZ = z;
    }
  }

  const bestPen = evalPenalty(bestZ);
  if (coveringCur.every((bl) => bl.climbable) && bestPen >= curPenalty - 1.5) {
    return {
      avoidZ: curZ,
      urgency: 0.7,
      holdOnly: true,
      blockedForward: false,
      feelerActive,
      closestAnt,
      feelerBlockers,
      allZBlocked: false,
    };
  }

  if (Math.abs(bestZ - curZ) > 0.12) {
    ant._avoidDir = Math.sign(bestZ - curZ);
  }
  ant._avoidLockedZ = bestZ;
  ant._avoidZLockTimer = 0.85;

  const maxWeight = Math.max(...allBlockers.map((b) => b.weight));
  return {
    avoidZ: bestZ,
    urgency: clamp(maxWeight / 2.2, 0.7, 1.5),
    holdOnly: false,
    blockedForward,
    feelerActive,
    closestAnt,
    feelerBlockers,
    allZBlocked: blockedForward && bestPen >= 10,
  };
}

/**
 * Anti-tunneling sub-step check: prevents fast ants on large moveDt (> 0.65 mm/tick)
 * from teleporting straight through honey, the water dish, soil, or other ants.
 */
export function clampStepAgainstObstacles(
  ant,
  prevX,
  prevY,
  prevZ,
  nextX,
  nextY,
  nextZ,
  solidObjects,
  ants,
  world,
  ignoreObjRef = null
) {
  const dx = nextX - prevX;
  const dy = nextY - prevY;
  const dz = nextZ - prevZ;
  const dist = Math.hypot(dx, dy, dz);
  if (dist <= 1e-4) {
    return { x: nextX, y: nextY, z: nextZ, blocked: false };
  }
  const steps = dist <= 0.44 ? 1 : Math.min(16, Math.ceil(dist / 0.44));
  const dishBox = world ? getWaterDishBox(world) : null;
  let lastGoodX = prevX;
  let lastGoodY = prevY;
  let lastGoodZ = prevZ;
  let allowZ = true;
  let zBlocked = false;

  // Pre-filter nearby obstacles and pre-compute ant spheres once for all sub-steps
  const startSpheres = getAntBodySpheres(ant, { x: prevX, y: prevY, z: prevZ });
  const minX = Math.min(prevX, nextX);
  const maxX = Math.max(prevX, nextX);
  const minY = Math.min(prevY, nextY);
  const maxY = Math.max(prevY, nextY);
  const nearObjs = [];
  if (solidObjects && solidObjects.length > 0) {
    const xQueryObjs = getSolidObjectsInXRange(solidObjects, minX - 6.8, maxX + 6.8);
    for (const obj of xQueryObjs) {
      if (obj.climbable) continue; // Climbable food uses floor contour elevation
      if (obj.ref?.carriedBy === ant.id) continue;
      if (ignoreObjRef && obj.ref === ignoreObjRef) continue;
      if (maxX + 6.8 < obj.x - obj.rx || minX - 6.8 > obj.x + obj.rx) continue;
      if (maxY + 6.5 < obj.y - obj.ry || minY - 6.5 > obj.y + obj.ry) continue;
      nearObjs.push(obj);
    }
  }
  const nearAnts = [];
  if (ants) {
    for (const other of ants) {
      if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
      if (maxX + 11.5 < other.x || minX - 11.5 > other.x) continue;
      if (maxY + 9.5 < other.y || minY - 9.5 > other.y) continue;
      const oSpheres = getAntBodySpheres(other);
      let startPen = 0;
      for (const sp of startSpheres) {
        for (const osp of oSpheres) {
          const h = sphereSphereOverlap(sp, osp, 0);
          if (h && h.pen > startPen) startPen = h.pen;
        }
      }
      nearAnts.push({
        other,
        spheres: oSpheres,
        startPen,
        zCut: ant.caste === CASTE.QUEEN || other.caste === CASTE.QUEEN ? 5.6 : 3.8,
      });
    }
  }

  let baseDishPen = 0;
  if (dishBox) {
    for (const sp of startSpheres) {
      const h = sphereBoxOverlap(sp, dishBox, 0);
      if (h && h.pen > baseDishPen) baseDishPen = h.pen;
    }
  }
  const baseObjPen = new Map();
  for (const obj of nearObjs) {
    let maxP = 0;
    for (const sp of startSpheres) {
      const h = sphereEllipsoidOverlap(sp, obj, 0);
      if (h && h.pen > maxP) maxP = h.pen;
    }
    if (maxP > 0) baseObjPen.set(obj, maxP);
  }

  const hitsAnyObstacle = (tx, ty, tz) => {
    const testSpheres = getAntBodySpheres(ant, { x: tx, y: ty, z: tz });
    if (world && world.isSolidMM(tx, ty)) return true;
    if (dishBox) {
      let maxP = 0;
      const m = baseDishPen > 0 ? 0 : -0.02;
      for (const sp of testSpheres) {
        const h = sphereBoxOverlap(sp, dishBox, m);
        if (h && h.pen > maxP) maxP = h.pen;
      }
      if (maxP > 0 && (baseDishPen === 0 || maxP > baseDishPen + 0.01)) return true;
    }
    for (const obj of nearObjs) {
      const bp = baseObjPen.get(obj) || 0;
      const m = bp > 0 ? 0 : -0.02;
      let maxP = 0;
      for (const sp of testSpheres) {
        const h = sphereEllipsoidOverlap(sp, obj, m);
        if (h && h.pen > maxP) maxP = h.pen;
      }
      if (maxP > 0 && (bp === 0 || maxP > bp + 0.01)) return true;
    }
    const antTurning = (ant.turnProgress ?? -1) >= 0;
    for (const entry of nearAnts) {
      const other = entry.other;
      if (Math.abs(other.x - tx) > 11.5 || Math.abs(other.y - ty) > 9.5) continue;
      if (!antTurning && (other.turnProgress ?? -1) < 0 && Math.abs((other.z ?? 0) - tz) > entry.zCut) {
        continue;
      }
      let maxP = 0;
      for (const sp of testSpheres) {
        for (const osp of entry.spheres) {
          const h = sphereSphereOverlap(sp, osp, 0.01);
          if (h && h.pen > maxP) maxP = h.pen;
        }
      }
      if (maxP > 0 && maxP > entry.startPen + 0.01) return true;
    }
    return false;
  };

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const tx = prevX + dx * t;
    const ty = prevY + dy * t;
    const tz = allowZ ? prevZ + dz * t : lastGoodZ;

    if (hitsAnyObstacle(tx, ty, tz)) {
      if (allowZ && Math.abs(tz - lastGoodZ) > 1e-4 && !hitsAnyObstacle(tx, ty, lastGoodZ)) {
        allowZ = false;
        zBlocked = true;
        lastGoodX = tx;
        lastGoodY = ty;
        continue;
      }
      if (Math.abs(dy) >= Math.abs(dx) && Math.abs(ty - lastGoodY) > 1e-4) {
        if (!hitsAnyObstacle(lastGoodX, ty, lastGoodZ)) {
          allowZ = false;
          lastGoodY = ty;
          continue;
        }
        if (Math.abs(dy) >= Math.abs(dx) * 1.5) {
          const sideX = Math.min(0.25, Math.abs(ty - lastGoodY) * 0.35);
          if (sideX > 1e-3) {
            let slid = false;
            const sideOrder = ant.id % 2 === 0 ? [-sideX, sideX] : [sideX, -sideX];
            for (const sx of sideOrder) {
              const cx = clamp(lastGoodX + sx, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
              if (!hitsAnyObstacle(cx, ty, lastGoodZ)) {
                allowZ = false;
                lastGoodX = cx;
                lastGoodY = ty;
                slid = true;
                break;
              }
            }
            if (slid) continue;
          }
        }
        if (Math.abs(tx - lastGoodX) > 1e-4 && !hitsAnyObstacle(tx, lastGoodY, lastGoodZ)) {
          allowZ = false;
          lastGoodX = tx;
          continue;
        }
      }
      if (Math.abs(dx) > Math.abs(dy) && Math.abs(tx - lastGoodX) > 1e-4) {
        if (!hitsAnyObstacle(tx, lastGoodY, lastGoodZ)) {
          allowZ = false;
          lastGoodX = tx;
          continue;
        }
        if ((ant.surfacePlane || 0) !== 0 && Math.abs(dx) >= Math.abs(dy) * 1.5) {
          const sideY = Math.min(0.25, Math.abs(tx - lastGoodX) * 0.35);
          if (sideY > 1e-3) {
            let slid = false;
            for (const sy of [sideY, -sideY]) {
              const cy = clamp(lastGoodY + sy, 2, WORLD.HEIGHT_MM - 4);
              if (!hitsAnyObstacle(tx, cy, lastGoodZ)) {
                allowZ = false;
                lastGoodX = tx;
                lastGoodY = cy;
                slid = true;
                break;
              }
            }
            if (slid) continue;
          }
        }
        if (Math.abs(ty - lastGoodY) > 1e-4 && !hitsAnyObstacle(lastGoodX, ty, lastGoodZ)) {
          allowZ = false;
          lastGoodY = ty;
          continue;
        }
      }
      if (steps === 1) {
        const hx = prevX + dx * 0.5;
        const hy = prevY + dy * 0.5;
        const hz = allowZ ? prevZ + dz * 0.5 : lastGoodZ;
        if (!hitsAnyObstacle(hx, hy, hz)) {
          return { x: hx, y: hy, z: hz, blocked: true };
        }
        if (allowZ && Math.abs(hz - lastGoodZ) > 1e-4 && !hitsAnyObstacle(hx, hy, lastGoodZ)) {
          return { x: hx, y: hy, z: lastGoodZ, blocked: true };
        }
      }
      if (allowZ && Math.abs(nextZ - lastGoodZ) > 1e-4) {
        const diagX = lastGoodX + (tx - lastGoodX) * 0.35;
        const diagY = lastGoodY + (ty - lastGoodY) * 0.35;
        if (!hitsAnyObstacle(diagX, diagY, tz)) {
          return { x: diagX, y: diagY, z: tz, blocked: true };
        }
        const zSpan = Math.min(Math.abs(nextZ - lastGoodZ), 0.34);
        const zSign = Math.sign(nextZ - lastGoodZ);
        const zSteps = Math.max(1, Math.ceil(zSpan / 0.085));
        let bestZ = lastGoodZ;
        for (let zi = 1; zi <= zSteps; zi++) {
          const candZ = lastGoodZ + zSign * (zSpan * (zi / zSteps));
          if (hitsAnyObstacle(lastGoodX, lastGoodY, candZ)) break;
          bestZ = candZ;
        }
        if (Math.abs(bestZ - lastGoodZ) > 1e-4) {
          return { x: lastGoodX, y: lastGoodY, z: bestZ, blocked: true };
        }
        if ((ant.surfacePlane || 0) === 0 && (ant.speed || 0) < 0.8 && Math.abs(dx) > 1e-4) {
          const backX = clamp(
            lastGoodX - Math.sign(dx) * 0.14,
            WORLD.WALL_MARGIN_MM,
            WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM
          );
          const backZ = lastGoodZ + zSign * Math.min(Math.abs(nextZ - lastGoodZ), 0.18);
          if (!hitsAnyObstacle(backX, lastGoodY, backZ)) {
            return { x: backX, y: lastGoodY, z: backZ, blocked: true };
          }
        }
      }
      return { x: lastGoodX, y: lastGoodY, z: lastGoodZ, blocked: true };
    }
    lastGoodX = tx;
    lastGoodY = ty;
    lastGoodZ = tz;
  }
  return { x: lastGoodX, y: lastGoodY, z: lastGoodZ, blocked: zBlocked };
}

export function isStepPoseBlocked(
  ant,
  prevX,
  prevY,
  prevZ,
  tx,
  ty,
  tz,
  solidObjects,
  ants,
  world,
  ignoreObjRef = null
) {
  if (world && world.isSolidMM(tx, ty)) return true;
  const startSpheres = getAntBodySpheres(ant, { x: prevX, y: prevY, z: prevZ });
  const testSpheres = getAntBodySpheres(ant, { x: tx, y: ty, z: tz });
  const dishBox = world ? getWaterDishBox(world) : null;
  if (dishBox) {
    let baseDishPen = 0;
    for (const sp of startSpheres) {
      const h = sphereBoxOverlap(sp, dishBox, 0);
      if (h && h.pen > baseDishPen) baseDishPen = h.pen;
    }
    let maxP = 0;
    const m = baseDishPen > 0 ? 0 : -0.02;
    for (const sp of testSpheres) {
      const h = sphereBoxOverlap(sp, dishBox, m);
      if (h && h.pen > maxP) maxP = h.pen;
    }
    if (maxP > 0 && (baseDishPen === 0 || maxP > baseDishPen + 0.01)) return true;
  }
  if (solidObjects) {
    for (const obj of solidObjects) {
      if (obj.climbable) continue;
      if (obj.ref?.carriedBy === ant.id) continue;
      if (ignoreObjRef && obj.ref === ignoreObjRef) continue;
      let bp = 0;
      for (const sp of startSpheres) {
        const h = sphereEllipsoidOverlap(sp, obj, 0);
        if (h && h.pen > bp) bp = h.pen;
      }
      let maxP = 0;
      const m = bp > 0 ? 0 : -0.02;
      for (const sp of testSpheres) {
        const h = sphereEllipsoidOverlap(sp, obj, m);
        if (h && h.pen > maxP) maxP = h.pen;
      }
      if (maxP > 0 && (bp === 0 || maxP > bp + 0.01)) return true;
    }
  }
  if (ants) {
    for (const other of ants) {
      if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
      if (Math.abs(other.x - tx) > 11.5 || Math.abs(other.y - ty) > 9.5) continue;
      const zCut = ant.caste === CASTE.QUEEN || other.caste === CASTE.QUEEN ? 5.6 : 3.8;
      if (
        (ant.turnProgress ?? -1) < 0 &&
        (other.turnProgress ?? -1) < 0 &&
        Math.abs((other.z ?? 0) - tz) > zCut
      ) {
        continue;
      }
      const oSpheres = getAntBodySpheres(other);
      let startPen = 0;
      for (const sp of startSpheres) {
        for (const osp of oSpheres) {
          const h = sphereSphereOverlap(sp, osp, 0);
          if (h && h.pen > startPen) startPen = h.pen;
        }
      }
      let maxP = 0;
      for (const sp of testSpheres) {
        for (const osp of oSpheres) {
          const h = sphereSphereOverlap(sp, osp, -0.04);
          if (h && h.pen > maxP) maxP = h.pen;
        }
      }
      if (maxP > 0 && maxP > startPen + 0.01) return true;
    }
  }
  return false;
}

/**
 * Prevent falling food, brood, or corpses from passing straight through living ants underneath.
 * Deflects the falling item in Z or X into open air, or rests it on top if boxed in.
 */
export function resolveFallingObjectAgainstAnts(item, bounds, colony, world) {
  if (!item || !bounds || !colony?.ants) return null;
  let adjusted = false;
  let supportY = null;

  for (const ant of colony.ants) {
    if (ant.state === ANT_STATE.DEAD) continue;
    if (item.carriedBy === ant.id) continue;
    if (Math.abs(ant.x - bounds.x) > bounds.rx + 6.8) continue;
    if (Math.abs(ant.y - bounds.y) > bounds.ry + 6.5) continue;
    const spheres = getAntBodySpheres(ant);
    for (const sp of spheres) {
      const hit = sphereEllipsoidOverlap(sp, bounds, 0.02);
      if (!hit) continue;

      const curZ = bounds.z;
      const tryZPos = curZ + hit.zClearNeg + 0.06;
      const tryZNeg = curZ - (hit.zClearPos + 0.06);
      const canZPos = tryZPos <= 3.2;
      const canZNeg = tryZNeg >= -3.2;
      if (canZPos || canZNeg) {
        let nextZ;
        if (canZPos && canZNeg) {
          nextZ = curZ >= sp.z ? tryZPos : tryZNeg;
        } else {
          nextZ = canZPos ? tryZPos : tryZNeg;
        }
        item.z = nextZ;
        bounds.z = nextZ;
        adjusted = true;
        continue;
      }

      // Otherwise deflect in X into open soil-free air
      const dirX = bounds.x >= sp.x ? 1 : -1;
      for (const s of [dirX, -dirX]) {
        const pushX = (s > 0 ? hit.xClearNeg : hit.xClearPos) + 0.08;
        const candX = clamp(item.x + s * pushX, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
        if (!world || !world.isSolidMM(candX, item.y)) {
          item.x = candX;
          bounds.x = candX;
          adjusted = true;
          break;
        }
      }
      if (!adjusted) {
        // Boxed in on both X and Z: rest cleanly above the ant's dorsal sphere
        const restAboveY = sp.y - sp.r - (bounds.bottomY - item.y) - 0.04;
        if (supportY === null || restAboveY < supportY) {
          supportY = restAboveY;
        }
      }
    }
  }
  return { adjusted, supportY };
}

function getAntWeight(ant) {
  if (ant.caste === CASTE.QUEEN) {
    if (
      ant.speed < 0.25 ||
      ant.state === ANT_STATE.TROPHALLAXIS ||
      (ant.pauseTimer || 0) > 0 ||
      (ant.turnProgress ?? -1) >= 0
    ) {
      return 0.0;
    }
    return 0.08;
  }
  if (
    ant.state === ANT_STATE.EXCAVATE_DIG ||
    ant.state === ANT_STATE.TROPHALLAXIS ||
    ant.pauseKind === 4 ||
    ant.pauseKind === 5 ||
    ant.pauseKind === 6 ||
    ant.pauseKind === 7
  ) {
    return 0.15;
  }
  if (ant.carrying !== CARRY.NONE) return 0.30;
  return 0.50;
}

function isAntOnSurface(ant, world) {
  if (!world) return false;
  const surfY = world.getSurfaceYMM(ant.x);
  const natY = world.getNaturalSurfaceYMM(ant.x);
  const inMouth = Math.abs(ant.x - world.entranceX) <= 2.6 && ant.y > natY + 0.5;
  return !inMouth && ant.y <= surfY + 2.2;
}

function hasSegmentPointsClearOfSoil(ant, world, x, y, z = ant.z ?? 0) {
  if (!world) return true;
  if (world.isSolidMM(x, y)) return false;
  const isQueen = ant.caste === CASTE.QUEEN;
  const s = isQueen ? 4.45 : 2.75;
  const angle = wrapAngle(ant.angle || 0);
  const ha = wrapAngle(ant.headAngle ?? angle);
  const proj =
    ant.turnProgress >= 0 && ant.turnProgress <= 1
      ? Math.max(0.22, Math.abs(Math.cos(ant.turnProgress * Math.PI)))
      : 1;
  const neckX = x + Math.cos(angle) * (0.34 * s * proj);
  const neckY = y + Math.sin(angle) * (0.34 * s * proj);
  const headX = neckX + Math.cos(ha) * (0.36 * s * proj);
  const headY = neckY + Math.sin(ha) * (0.36 * s * proj);
  if (world.isSolidMM(headX, headY)) return false;
  return !isAntGasterSoilBlocked(ant, world, undefined, undefined, { x, y, z }, {
    useLiveFrame: hasValidSyncedFrame(ant),
  });
}

export function hasAllSpheresClearOfSoil(ant, world, x, y, z) {
  if (!hasSegmentPointsClearOfSoil(ant, world, x, y, z)) return false;
  const spheres = getAntBodySpheres(ant, { x, y, z });
  for (const sp of spheres) {
    if (world.isSolidMM(sp.x, sp.y)) return false;
  }
  return true;
}

function canLiftAntY(ant, world, targetY) {
  if (!world) return true;
  if (targetY < 2 || targetY > WORLD.HEIGHT_MM - 4) return false;
  return hasAllSpheresClearOfSoil(ant, world, ant.x, targetY, ant.z ?? 0);
}

function moveAntXYIfClear(ant, world, dx, dy, keepSoilSupport = false) {
  if (!dx && !dy) return false;
  const nx = clamp(ant.x + dx, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
  const ny = clamp(ant.y + dy, 2, WORLD.HEIGHT_MM - 4);
  if (!world) {
    ant.x = nx;
    ant.y = ny;
    return true;
  }
  const isQueen = ant.caste === CASTE.QUEEN;
  const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
  const s = isQueen ? 4.45 : 2.75;
  const accept = () => {
    if (
      ant._needsGlassZLock &&
      (ant.surfacePlane || 0) === 0 &&
      world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s)
    ) {
      ant._needsGlassZLock = false;
    }
    return true;
  };
  const supportOk = (x, y) =>
    !keepSoilSupport || world.hasSoilFootSupport(x, y, ant.angle, ant.facingLeft, clearance, s);
  if (hasAllSpheresClearOfSoil(ant, world, nx, ny, ant.z ?? 0) && supportOk(nx, ny)) {
    ant.x = nx;
    ant.y = ny;
    return accept();
  }
  if (!world.isSolidMM(nx, ny) && supportOk(nx, ny)) {
    // Allow if only non-center moved closer out of an obstacle (caller re-checks soil)
    const curHit =
      world.isSolidMM(ant.x, ant.y);
    if (curHit) {
      ant.x = nx;
      ant.y = ny;
      return accept();
    }
    if (!hasAllSpheresClearOfSoil(ant, world, ant.x, ant.y, ant.z ?? 0)) {
      const gClear = !isAntGasterSoilBlocked(
        ant,
        world,
        undefined,
        undefined,
        { x: nx, y: ny },
        { useLiveFrame: hasValidSyncedFrame(ant) }
      );
      if (gClear) {
        let curHits = 0;
        for (const sp of getAntBodySpheres(ant, { x: ant.x, y: ant.y, z: ant.z ?? 0 })) {
          if (world.isSolidMM(sp.x, sp.y)) curHits++;
        }
        let nextHits = 0;
        for (const sp of getAntBodySpheres(ant, { x: nx, y: ny, z: ant.z ?? 0 })) {
          if (world.isSolidMM(sp.x, sp.y)) nextHits++;
        }
        if (nextHits <= curHits) {
          ant.x = nx;
          ant.y = ny;
          return accept();
        }
      }
    }
  }
  if (Math.abs(dx) > 1e-4 && !world.isSolidMM(nx, ant.y) && hasAllSpheresClearOfSoil(ant, world, nx, ant.y, ant.z ?? 0) && supportOk(nx, ant.y)) {
    ant.x = nx;
    return accept();
  }
  if (Math.abs(dx) > 1e-4 && dy === 0 && isAntOnSurface(ant, world)) {
    for (const lift of [0.14, 0.28]) {
      const ly = clamp(ant.y - lift, 2, WORLD.HEIGHT_MM - 4);
      if (!world.isSolidMM(nx, ly) && hasAllSpheresClearOfSoil(ant, world, nx, ly, ant.z ?? 0) && supportOk(nx, ly)) {
        ant.x = nx;
        ant.y = ly;
        return accept();
      }
    }
  }
  if (Math.abs(dy) > 1e-4 && !world.isSolidMM(ant.x, ny) && hasAllSpheresClearOfSoil(ant, world, ant.x, ny, ant.z ?? 0) && supportOk(ant.x, ny)) {
    ant.y = ny;
    return accept();
  }
  return false;
}

function reseatSurfaceAntY(ant, world, solidObjects, dishBox, ants) {
  if (!world || !isAntOnSurface(ant, world)) return;
  if (world.waterDish) {
    const dxDish = Math.abs(ant.x - world.waterDish.x);
    const halfW = world.waterDish.widthMM * 0.5;
    if (dxDish > halfW && dxDish <= halfW + 3.2) return;
  }
  const baseGround = world.getSmoothWalkSurfaceYMM(ant.x);
  // Never snap an ant still inside or emerging from the shaft mouth upward onto the horizon
  if (ant.y > baseGround + 0.15) return;
  const isQueen = ant.caste === CASTE.QUEEN;
  const targetY = getAntClimbableStandY(ant, ant.x, ant.z ?? 0, baseGround, solidObjects, world);
  const dy = clamp(targetY - ant.y, -0.35, 0.35);
  let nextY = ant.y + dy;
  if (ant._stepStart) {
    nextY = clamp(nextY, ant._stepStart.y - 1.05, ant._stepStart.y + 1.05);
  }
  if (Math.abs(nextY - ant.y) <= 1e-4) return;
  if (!hasSegmentPointsClearOfSoil(ant, world, ant.x, nextY)) return;
  // Never move an ant vertically (up or down) into the dish, any solid object, or another ant
  const testSpheres = getAntBodySpheres(ant, { x: ant.x, y: nextY, z: ant.z ?? 0 });
  if (dishBox) {
    for (const sp of testSpheres) {
      if (sphereBoxOverlap(sp, dishBox, 0.0)) return;
    }
  }
  if (solidObjects && solidObjects.length > 0) {
    const maxReachX = isQueen ? 6.8 : 4.5;
    const maxReachY = isQueen ? 6.5 : 3.5;
    for (const obj of solidObjects) {
      if (obj.ref?.carriedBy === ant.id) continue;
      if (Math.abs(ant.x - obj.x) > obj.rx + maxReachX || Math.abs(nextY - obj.y) > obj.ry + maxReachY) continue;
      for (const sp of testSpheres) {
        if (sphereEllipsoidOverlap(sp, obj, 0.0)) return;
      }
    }
  }
  if (ants && ants.length > 0) {
    for (const other of ants) {
      if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
      if (Math.abs(other.x - ant.x) > 11.5 || Math.abs(other.y - nextY) > 9.5) continue;
      const oSpheres = getAntBodySpheres(other);
      for (const sp of testSpheres) {
        for (const osp of oSpheres) {
          if (sphereSphereOverlap(sp, osp, 0.0)) return;
        }
      }
    }
  }
  ant.y = nextY;
}

function getBoundsForRef(obj) {
  if (
    obj.kind === 'honey' ||
    obj.kind === FOOD_TYPE.SEEDS ||
    obj.kind === FOOD_TYPE.PROTEIN ||
    obj.kind === FOOD_TYPE.BREAD ||
    obj.kind === FOOD_TYPE.CHAFF
  ) {
    return getFoodBounds(obj.ref);
  }
  if (obj.kind === 'brood') return getBroodBounds(obj.ref);
  if (obj.kind === 'corpse') return getCorpseBounds(obj.ref);
  return null;
}

function updateObjectBoundsFromRef(obj) {
  const nb = getBoundsForRef(obj);
  if (!nb) return false;
  obj.x = nb.x;
  obj.y = nb.y;
  obj.z = nb.z;
  obj.topY = nb.topY;
  obj.bottomY = nb.bottomY;
  return true;
}

/**
 * Swept continuous Z-path clearance check sampling every <= 0.40 mm along fromZ -> toZ.
 * Rejects any move that phase-shifts through another ant, the water dish, or non-climbable solid objects.
 */
export function isZPathClear(ant, fromZ, toZ, world, ants, solidObjects, dishBox = null, opts = {}) {
  const {
    testX = ant.x,
    testY = ant.y,
    fromX = testX,
    fromY = testY,
    testSf: rawTestSf,
    includeEnd: rawIncludeEnd,
    ignoreAntId = null,
    ignoreDestPlane: rawIgnoreDestPlane,
    margin = 0.01,
    strictEnd = false,
  } = opts;
  const curSf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
  const testSf = rawTestSf !== undefined ? (rawTestSf === 1 || rawTestSf === -1 ? rawTestSf : 0) : curSf;
  const includeEnd = rawIncludeEnd !== false;
  const ignoreDestPlane = rawIgnoreDestPlane ?? (!includeEnd && testSf !== 0 ? testSf : 0);
  const destSign = ignoreDestPlane === 1 ? -1 : 1;

  const span = Math.hypot(testX - fromX, testY - fromY, toZ - fromZ);
  if (span < 1e-6 && (!includeEnd || testSf === curSf)) return true;
  const n = span < 1e-6 ? 1 : Math.min(24, Math.max(2, Math.ceil(span / 0.40)));
  const endK = includeEnd ? n : n - 1;
  if (endK < 1) return true;

  const midX = 0.5 * (fromX + testX);
  const midY = 0.5 * (fromY + testY);
  const padX = 0.5 * Math.abs(testX - fromX);
  const padY = 0.5 * Math.abs(testY - fromY);

  const probeAnt = { ...ant, surfacePlane: curSf };
  const baseSpheres = getAntBodySpheres(probeAnt, { x: fromX, y: fromY, z: fromZ });
  let baseDishPen = 0;
  if (dishBox) {
    for (const sp of baseSpheres) {
      const h = sphereBoxOverlap(sp, dishBox, 0);
      if (h && h.pen > baseDishPen) baseDishPen = h.pen;
    }
  }
  const baseObjPen = new Map();
  const nearObjs = [];
  if (solidObjects && solidObjects.length > 0) {
    for (const obj of solidObjects) {
      if (obj.climbable) continue;
      if (obj.ref?.carriedBy === ant.id) continue;
      if (Math.abs(midX - obj.x) > obj.rx + 6.8 + padX || Math.abs(midY - obj.y) > obj.ry + 6.5 + padY) continue;
      nearObjs.push(obj);
      let maxP = 0;
      for (const sp of baseSpheres) {
        const h = sphereEllipsoidOverlap(sp, obj, 0);
        if (h && h.pen > maxP) maxP = h.pen;
      }
      if (maxP > 0) baseObjPen.set(obj, maxP);
    }
  }
  const baseAntPen = new Map();
  const nearAnts = [];
  if (ants && ants.length > 0) {
    for (const other of ants) {
      if (other.id === ant.id || other.id === ignoreAntId || other.state === ANT_STATE.DEAD) continue;
      if (
        ignoreDestPlane !== 0 &&
        (other.surfacePlane === ignoreDestPlane ||
          Boolean(other._needsGlassZLock && (other.surfacePlane || 0) === 0))
      ) {
        continue;
      }
      if (Math.abs(other.x - midX) > 11.5 + padX || Math.abs(other.y - midY) > 9.5 + padY) continue;
      const oSpheres = getAntBodySpheres(other);
      nearAnts.push({ id: other.id, spheres: oSpheres });
      let maxP = 0;
      for (const sp of baseSpheres) {
        for (const osp of oSpheres) {
          const h = sphereSphereOverlap(sp, osp, 0);
          if (h && h.pen > maxP) maxP = h.pen;
        }
      }
      if (maxP > 0) baseAntPen.set(other.id, maxP);
    }
  }

  for (let k = 1; k <= endK; k++) {
    const t = k / n;
    const xk = fromX + (testX - fromX) * t;
    const yk = fromY + (testY - fromY) * t;
    const zk = fromZ + (toZ - fromZ) * t;
    if (ignoreDestPlane !== 0 && zk * destSign > 3.55) continue;
    probeAnt.surfacePlane = testSf !== curSf ? (k < n ? curSf : testSf) : curSf;
    const spheres = getAntBodySpheres(probeAnt, { x: xk, y: yk, z: zk });
    const isFinalStrict = strictEnd && includeEnd && k === n;
    if (dishBox) {
      for (const sp of spheres) {
        const h = sphereBoxOverlap(sp, dishBox, isFinalStrict || baseDishPen === 0 ? margin : 0);
        if (h && (isFinalStrict || baseDishPen === 0 || h.pen > baseDishPen + 0.02)) return false;
      }
    }
    for (const obj of nearObjs) {
      const bp = baseObjPen.get(obj) || 0;
      for (const sp of spheres) {
        const h = sphereEllipsoidOverlap(sp, obj, isFinalStrict || bp === 0 ? margin : 0);
        if (h && (isFinalStrict || bp === 0 || h.pen > bp + 0.02)) return false;
      }
    }
    for (const other of nearAnts) {
      const bp = baseAntPen.get(other.id) || 0;
      for (let si = 0; si < spheres.length; si++) {
        const sp = spheres[si];
        const bsp = baseSpheres[si];
        for (const osp of other.spheres) {
          const h = sphereSphereOverlap(sp, osp, isFinalStrict || bp === 0 ? margin : 0);
          if (h && (isFinalStrict || bp === 0 || h.pen > bp + 0.02)) return false;
          if (
            strictEnd &&
            bp > 0 &&
            Math.abs(bsp.z - osp.z) > 0.08 &&
            (bsp.z - osp.z) * (sp.z - osp.z) <= 0 &&
            Math.hypot(sp.x - osp.x, sp.y - osp.y) < sp.r + osp.r + 0.02
          ) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

function findClearZSlotForAnt(
  ant,
  world,
  ants,
  solidObjects,
  dishBox,
  lockSurfacePlaneZ,
  allowFlipGlassPane,
  allowMicroX = allowFlipGlassPane,
  allowTeleportRepair = false
) {
  if (!ant || ant.state === ANT_STATE.DEAD) return false;
  const isQueen = ant.caste === CASTE.QUEEN;
  const locked = isAntZLocked(ant, lockSurfacePlaneZ);
  if (locked && !allowTeleportRepair && !allowMicroX) return false;
  const curZ = ant.z ?? 0;
  const curSf = ant.surfacePlane || 0;
  const savedX = ant.x;
  const savedY = ant.y;
  const savedZ = saveAntZState(ant);
  const savedSf = ant.surfacePlane;
  const isTurning = (ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1;
  const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
  const s = isQueen ? 4.45 : 2.75;
  const fwd = Math.cos(ant.angle || 0) >= 0 ? 1 : -1;
  const dxList = [0];
  if (allowMicroX && !isQueen && !isTurning) {
    dxList.push(fwd * 0.35, -fwd * 0.35);
  }

  const nearObjs = [];
  if (solidObjects && solidObjects.length > 0) {
    for (const obj of solidObjects) {
      if (obj.ref?.carriedBy === ant.id) continue;
      if (Math.abs(savedX - obj.x) > obj.rx + 8.0 || Math.abs(savedY - obj.y) > obj.ry + 8.0) continue;
      nearObjs.push(obj);
    }
  }
  const nearAnts = [];
  if (ants && ants.length > 0) {
    for (const other of ants) {
      if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
      if (Math.abs(other.x - savedX) > 12.5 || Math.abs(other.y - savedY) > 10.5) continue;
      nearAnts.push({ id: other.id, z: other.z ?? 0, spheres: getAntBodySpheres(other) });
    }
  }

  const onSurfSelf = world ? isAntOnSurface(ant, world) : false;
  if (!locked && !allowTeleportRepair) {
    const { minZ, maxZ } = getAntZBounds(ant, lockSurfacePlaneZ, false);
    const rawMaxSpan = Math.max(maxZ - savedZ.z, savedZ.z - minZ);
    const maxSpan = !onSurfSelf && !isQueen ? Math.min(rawMaxSpan, 2.2) : rawMaxSpan;
    const checkPos = (nx, ny, z, baseDishPen, baseObjPen, baseAntPen, checkPath, baseSpheres = null) => {
      const dz = z - savedZ.z;
      ant.x = nx;
      ant.y = ny;
      ant.z = z;
      ant.surfacePlane = savedSf;
      if (isTurning) {
        if (Number.isFinite(savedZ.turnStartZ)) ant.turnStartZ = clamp(savedZ.turnStartZ + dz, -4.4, 4.4);
        if (Number.isFinite(savedZ.turnEndZ)) ant.turnEndZ = clamp(savedZ.turnEndZ + dz, -4.4, 4.4);
      }
      const testSpheres = getAntBodySpheres(ant);
      let endpointClear = true;
      if (dishBox) {
        for (const sp of testSpheres) {
          if (checkPath) {
            const h0 = sphereBoxOverlap(sp, dishBox, 0);
            if (h0 && h0.pen > (baseDishPen > 0 ? baseDishPen + 0.02 : 0.02)) return 'blocked';
          }
          if (endpointClear && sphereBoxOverlap(sp, dishBox, 0.01)) {
            endpointClear = false;
            if (!checkPath) break;
          }
        }
      }
      for (const obj of nearObjs) {
        if (Math.abs(nx - obj.x) > obj.rx + 6.8 || Math.abs(ny - obj.y) > obj.ry + 6.5) continue;
        const isSolid = !obj.climbable || (!onSurfSelf && !isQueen);
        const bp = isSolid ? baseObjPen.get(obj) || 0 : 0;
        for (const sp of testSpheres) {
          if (checkPath && isSolid) {
            const h0 = sphereEllipsoidOverlap(sp, obj, 0);
            if (h0 && h0.pen > (bp > 0 ? bp + 0.02 : 0.02)) return 'blocked';
          }
          if (endpointClear && sphereEllipsoidOverlap(sp, obj, 0.01)) {
            endpointClear = false;
            if (!checkPath || !isSolid) break;
          }
        }
      }
      for (const other of nearAnts) {
        const bp = baseAntPen.get(other.id) || 0;
        const dzOther = savedZ.z - other.z;
        const crossesOtherZ =
          checkPath &&
          ((Math.abs(dzOther) > 0.15 && dzOther * (z - other.z) <= 0) ||
            (Math.abs(dzOther) > 0.005 && dzOther * (z - other.z) <= 0 && Math.abs(z - savedZ.z) > 0.45));
        for (let si = 0; si < testSpheres.length; si++) {
          const sp = testSpheres[si];
          const bsp = baseSpheres ? baseSpheres[si] : null;
          for (let oi = 0; oi < other.spheres.length; oi++) {
            const osp = other.spheres[oi];
            const xyOverlap = Math.hypot(sp.x - osp.x, sp.y - osp.y) < sp.r + osp.r + 0.02;
            const isProtrudingLimb =
              !onSurfSelf &&
              (Math.abs(osp.z - other.z) > 0.45 ||
                (bsp !== null && Math.abs(bsp.z - savedZ.z) > 0.45));
            const crossesSpZ =
              checkPath &&
              isProtrudingLimb &&
              bsp &&
              Math.abs(bsp.z - osp.z) > 0.08 &&
              (bsp.z - osp.z) * (sp.z - osp.z) <= 0;
            if ((crossesOtherZ || crossesSpZ) && xyOverlap) {
              return 'blocked';
            }
            if (checkPath && !isQueen && !onSurfSelf && bp > 0.15 && xyOverlap && Math.abs(z - savedZ.z) > 1.15) {
              return 'blocked';
            }
            if (checkPath) {
              const h0 = sphereSphereOverlap(sp, osp, 0);
              if (h0 && h0.pen > (bp > 0 ? bp + 0.02 : 0.02)) return 'blocked';
            }
            if (endpointClear && sphereSphereOverlap(sp, osp, 0.01)) {
              endpointClear = false;
              if (!checkPath) break;
            }
          }
          if (!endpointClear && !checkPath) break;
        }
      }
      if (!endpointClear) return 'retry';
      if (nx !== savedX && world) {
        if (!hasAllSpheresClearOfSoil(ant, world, nx, ny, z)) return 'retry';
        if (Math.abs(z) < 3.25 && !world.hasSoilFootSupport(nx, ny, ant.angle, ant.facingLeft, clearance, s)) {
          return 'retry';
        }
      }
      if ((savedSf === 1 || savedSf === -1) && Math.abs(z) < 4.35) {
        ant.surfacePlane = 0;
        ant.surfaceHoldTimer = 0;
      }
      return 'accept';
    };

    for (const dx of dxList) {
      const nx = dx === 0 ? savedX : clamp(savedX + dx, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
      if (dx !== 0 && ant._stepStart) {
        const backFromStart = (nx - ant._stepStart.x) * (-fwd);
        if (backFromStart > 0.38) continue;
        if (onSurfSelf && (ant.turnProgress ?? -1) < 0) {
          const prevDx = ant._prevStepDx || 0;
          if (Math.abs(prevDx) > 0.35 && (nx - ant._stepStart.x) * Math.sign(prevDx) < -0.42) continue;
        }
      }
      let ny = savedY;
      if (dx !== 0 && world) {
        if (world.isSolidMM(nx, ny) || !hasSegmentPointsClearOfSoil(ant, world, nx, ny)) {
          ny = clamp(savedY - 0.14, 2, WORLD.HEIGHT_MM - 4);
        }
        if (world.isSolidMM(nx, ny) || !hasSegmentPointsClearOfSoil(ant, world, nx, ny)) {
          continue;
        }
      }
      const baseSpheres = getAntBodySpheres(
        { ...ant, surfacePlane: savedSf, turnStartZ: savedZ.turnStartZ, turnEndZ: savedZ.turnEndZ },
        { x: nx, y: ny, z: savedZ.z }
      );
      let baseDishPen = 0;
      if (dishBox) {
        for (const sp of baseSpheres) {
          const h = sphereBoxOverlap(sp, dishBox, 0);
          if (h && h.pen > baseDishPen) baseDishPen = h.pen;
        }
      }
      const baseObjPen = new Map();
      for (const obj of nearObjs) {
        if (obj.climbable && (onSurfSelf || isQueen)) continue;
        if (Math.abs(nx - obj.x) > obj.rx + 6.8 || Math.abs(ny - obj.y) > obj.ry + 6.5) continue;
        let maxP = 0;
        for (const sp of baseSpheres) {
          const h = sphereEllipsoidOverlap(sp, obj, 0);
          if (h && h.pen > maxP) maxP = h.pen;
        }
        if (maxP > 0) baseObjPen.set(obj, maxP);
      }
      const baseAntPen = new Map();
      for (const other of nearAnts) {
        let maxP = 0;
        for (const sp of baseSpheres) {
          for (const osp of other.spheres) {
            const h = sphereSphereOverlap(sp, osp, 0);
            if (h && h.pen > maxP) maxP = h.pen;
          }
        }
        if (maxP > 0) baseAntPen.set(other.id, maxP);
      }

      if (dx !== 0 && checkPos(nx, ny, savedZ.z, baseDishPen, baseObjPen, baseAntPen, false, baseSpheres) === 'accept') {
        return true;
      }

      let blockedPos = savedZ.z >= maxZ - 1e-4;
      let blockedNeg = savedZ.z <= minZ + 1e-4;
      for (let off = 0.22; off <= maxSpan + 0.22 && (!blockedPos || !blockedNeg); off += 0.22) {
        if (!blockedPos) {
          const zp = Math.min(maxZ, savedZ.z + off);
          const r = checkPos(nx, ny, zp, baseDishPen, baseObjPen, baseAntPen, true, baseSpheres);
          if (r === 'accept') return true;
          if (r === 'blocked' || zp >= maxZ - 1e-4) blockedPos = true;
        }
        if (!blockedNeg) {
          const zn = Math.max(minZ, savedZ.z - off);
          const r = checkPos(nx, ny, zn, baseDishPen, baseObjPen, baseAntPen, true, baseSpheres);
          if (r === 'accept') return true;
          if (r === 'blocked' || zn <= minZ + 1e-4) blockedNeg = true;
        }
      }
    }

    ant.x = savedX;
    ant.y = savedY;
    restoreAntZState(ant, savedZ);
    ant.surfacePlane = savedSf;
    return false;
  }

  const slots = [];
  if (!locked) {
    const { minZ, maxZ } = getAntZBounds(ant, lockSurfacePlaneZ, false);
    const seen = new Set();
    const pushSlot = (rawZ) => {
      const z = clamp(rawZ, minZ, maxZ);
      const key = Math.round(z * 1000);
      if (seen.has(key)) return;
      seen.add(key);
      slots.push({ z, sf: curSf, dist: Math.abs(z - curZ) });
    };
    const offsets = [0.18, 0.36, 0.60, 0.90, 1.25, 1.65, 2.10, 2.70, 3.40, 4.20, 5.20, 6.40, 7.80];
    for (const off of offsets) {
      pushSlot(curZ + off);
      pushSlot(curZ - off);
    }
    pushSlot(minZ);
    pushSlot(maxZ);
    slots.sort((u, v) => u.dist - v.dist);
  } else {
    const sameVals = [curSf === 1 ? -4.4 : 4.4];
    for (const z of sameVals) {
      slots.push({ z, sf: curSf, dist: Math.abs(z - curZ) });
    }
    slots.sort((u, v) => u.dist - v.dist);
    if (allowFlipGlassPane && allowTeleportRepair && !isQueen && (curSf === 1 || curSf === -1)) {
      const oppSf = -curSf;
      const oppVals = [oppSf === 1 ? -4.4 : 4.4];
      for (const z of oppVals) {
        slots.push({ z, sf: oppSf, dist: 10 + Math.abs(z) });
      }
    }
  }

  for (const dx of dxList) {
    const nx = dx === 0 ? savedX : clamp(savedX + dx, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
    if (dx !== 0 && ant._stepStart) {
      const backFromStart = (nx - ant._stepStart.x) * (-fwd);
      if (backFromStart > 0.38) continue;
      if (onSurfSelf && (ant.turnProgress ?? -1) < 0) {
        const prevDx = ant._prevStepDx || 0;
        if (Math.abs(prevDx) > 0.35 && (nx - ant._stepStart.x) * Math.sign(prevDx) < -0.42) continue;
      }
    }
    let ny = savedY;
    if (dx !== 0 && world) {
      if (world.isSolidMM(nx, ny) || !hasSegmentPointsClearOfSoil(ant, world, nx, ny)) {
        ny = clamp(savedY - 0.14, 2, WORLD.HEIGHT_MM - 4);
      }
      if (world.isSolidMM(nx, ny) || !hasSegmentPointsClearOfSoil(ant, world, nx, ny)) {
        continue;
      }
    }

    for (const slot of slots) {
      const dz = slot.z - savedZ.z;
      ant.x = nx;
      ant.y = ny;
      ant.z = slot.z;
      ant.surfacePlane = slot.sf;
      if (isTurning) {
        if (Number.isFinite(savedZ.turnStartZ)) ant.turnStartZ = clamp(savedZ.turnStartZ + dz, -4.4, 4.4);
        if (Number.isFinite(savedZ.turnEndZ)) ant.turnEndZ = clamp(savedZ.turnEndZ + dz, -4.4, 4.4);
      }

      if (dx !== 0 && world) {
        if (!hasAllSpheresClearOfSoil(ant, world, nx, ny, slot.z)) continue;
        if (
          !locked &&
          Math.abs(slot.z) < 3.25 &&
          !world.hasSoilFootSupport(nx, ny, ant.angle, ant.facingLeft, clearance, s)
        ) {
          continue;
        }
      }

      let clear = true;
      if (dishBox && antOverlapsWaterDish(ant, dishBox, 0.01)) {
        clear = false;
      }
      if (clear && solidObjects) {
        for (const obj of solidObjects) {
          if (obj.ref?.carriedBy === ant.id) continue;
          if (Math.abs(ant.x - obj.x) > obj.rx + 6.8 || Math.abs(ant.y - obj.y) > obj.ry + 6.5) continue;
          if (antOverlapsObject(ant, obj, 0.01)) {
            clear = false;
            break;
          }
        }
      }
      if (clear && ants) {
        for (const other of ants) {
          if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
          if (Math.abs(other.x - ant.x) > 11.5 || Math.abs(other.y - ant.y) > 9.5) continue;
          if (antsOverlap(ant, other, 0.01)) {
            clear = false;
            break;
          }
        }
      }

      if (clear && !allowTeleportRepair) {
        const probeAnt = {
          ...ant,
          x: savedX,
          y: savedY,
          z: savedZ.z,
          surfacePlane: savedSf,
          turnStartZ: savedZ.turnStartZ,
          turnEndZ: savedZ.turnEndZ,
        };
        if (
          !isZPathClear(probeAnt, savedZ.z, slot.z, world, ants, solidObjects, dishBox, {
            testX: nx,
            testY: ny,
            testSf: slot.sf,
            includeEnd: true,
          })
        ) {
          clear = false;
        }
      }

      if (clear) {
        if (slot.sf !== savedSf && (slot.sf === 1 || slot.sf === -1)) {
          ant.targetZ = slot.sf === 1 ? -4.4 : 4.4;
        }
        return true;
      }
    }
  }

  ant.x = savedX;
  ant.y = savedY;
  restoreAntZState(ant, savedZ);
  ant.surfacePlane = savedSf;
  return false;
}

/**
 * Iterative Gauss-Seidel 3D rigid-body non-penetration solver for:
 *  - Ant vs Water Dish
 *  - Ant vs Solid Objects (seeds, protein, honeydew, brood, corpses)
 *  - Ant vs Ant
 * Preserves soil non-penetration and never snaps turning ants backward.
 */
export function resolvePhysicalCollisions(colony, world, moveDt = 0.05, opts = {}) {
  const solidObjects = opts.solidObjects || collectSolidObjects(colony);
  const syncFoodBoundsInSolidObjects = () => {
    for (const obj of solidObjects) {
      if (obj.kind !== 'brood' && obj.kind !== 'corpse') {
        updateObjectBoundsFromRef(obj);
      }
    }
    invalidateSolidObjectIndex(solidObjects);
  };
  if (resolveFoodCollisions(colony, world, { maxRollSteps: 28 })) {
    syncFoodBoundsInSolidObjects();
  }
  const ants = (colony.ants || []).filter((a) => a.state !== ANT_STATE.DEAD);
  if (ants.length === 0) return;
  const iterations = opts.iterations ?? 56;
  const lockSurfacePlaneZ = Boolean(opts.lockSurfacePlaneZ);
  const allowTeleportRepair = Boolean(opts.allowTeleportRepair);
  const dishBox = world ? getWaterDishBox(world) : null;
  const movedXY = new Set();
  const initZById = new Map(ants.map((a) => [a.id, a.z ?? 0]));

  const targetRefByAntId = new Map();
  for (const ant of ants) {
    const tr = getActiveTargetRef(ant, colony);
    if (tr) targetRefByAntId.set(ant.id, tr);
  }

  // CCD doorway stop pre-pass: if a surface worker walked into the open mouth and landed inside a crowd,
  // stop her cleanly along her own tick trajectory instead of rebounding backward behind her start pose.
  if (lockSurfacePlaneZ && world) {
    for (const ant of ants) {
      if (ant.caste === CASTE.QUEEN) continue;
      if ((!ant._needsGlassZLock && !isAntZLocked(ant, lockSurfacePlaneZ)) || !ant._stepStart) continue;
      if ((ant.turnProgress ?? -1) >= 0) continue;
      if (!isAntOnSurface(ant, world)) continue;
      const start = ant._stepStart;
      if (Math.abs(ant.x - start.x) <= 0.25 && Math.abs(ant.y - start.y) <= 0.25 && ant.surfacePlane === start.surfacePlane) continue;

      let hitsAnt = false;
      for (const other of ants) {
        if (other.id === ant.id) continue;
        if (Math.abs(other.x - ant.x) > 11.5 || Math.abs(other.y - ant.y) > 9.5) continue;
        if (antsOverlap(ant, other, 0)) {
          hitsAnt = true;
          break;
        }
      }
      if (!hitsAnt) continue;

      const curX = ant.x;
      const curY = ant.y;
      const curZ = ant.z ?? 0;
      const curSf = ant.surfacePlane;
      const curLock = ant._needsGlassZLock;
      let curAntPen = 0;
      const curSpheres = getAntBodySpheres(ant);
      for (const other of ants) {
        if (other.id === ant.id) continue;
        if (Math.abs(other.x - curX) > 11.5 || Math.abs(other.y - curY) > 9.5) continue;
        const oSpheres = getAntBodySpheres(other);
        for (const sp of curSpheres) {
          for (const osp of oSpheres) {
            const h = sphereSphereOverlap(sp, osp, 0);
            if (h && h.pen > curAntPen) curAntPen = h.pen;
          }
        }
      }
      let stopped = false;

      for (const t of [0.5, 0.25, 0.0]) {
        const nx = start.x + (curX - start.x) * t;
        const ny = start.y + (curY - start.y) * t;
        const hasSoil = world.hasSoilFootSupport(nx, ny, ant.angle, ant.facingLeft, WORKER_FOOT_MM, 2.75);
        const testZ = hasSoil ? start.z : curZ;
        const testSf = hasSoil ? start.surfacePlane : curSf;
        const testLock = !hasSoil;

        ant.x = nx;
        ant.y = ny;
        ant.z = testZ;
        ant.surfacePlane = testSf;
        ant._needsGlassZLock = testLock;

        if (!hasAllSpheresClearOfSoil(ant, world, nx, ny, testZ)) continue;
        if (dishBox && antOverlapsWaterDish(ant, dishBox, 0.01)) continue;
        let blocked = false;
        for (const obj of solidObjects) {
          if (obj.ref?.carriedBy === ant.id) continue;
          if (Math.abs(nx - obj.x) > obj.rx + 6.8 || Math.abs(ny - obj.y) > obj.ry + 6.5) continue;
          if (antOverlapsObject(ant, obj, 0.01)) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;
        for (const other of ants) {
          if (other.id === ant.id) continue;
          if (Math.abs(other.x - nx) > 11.5 || Math.abs(other.y - ny) > 9.5) continue;
          if (antsOverlap(ant, other, 0.01)) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;

        ant.speed = Math.min(ant.speed || 0, Math.hypot(nx - start.x, ny - start.y) / Math.max(moveDt, 0.01));
        stopped = true;
        break;
      }

      if (!stopped && start.surfacePlane === curSf) {
        const startHasSoil = world.hasSoilFootSupport(start.x, start.y, ant.angle, ant.facingLeft, WORKER_FOOT_MM, 2.75);
        ant.x = start.x;
        ant.y = start.y;
        ant.z = start.z;
        ant.surfacePlane = start.surfacePlane;
        ant._needsGlassZLock = !startHasSoil;
        let startClear = hasAllSpheresClearOfSoil(ant, world, start.x, start.y, start.z);
        if (startClear && dishBox && antOverlapsWaterDish(ant, dishBox, 0.01)) startClear = false;
        if (startClear) {
          for (const obj of solidObjects) {
            if (obj.ref?.carriedBy === ant.id) continue;
            if (Math.abs(start.x - obj.x) > obj.rx + 6.8 || Math.abs(start.y - obj.y) > obj.ry + 6.5) continue;
            if (antOverlapsObject(ant, obj, 0.01)) {
              startClear = false;
              break;
            }
          }
        }
        if (startClear) {
          let startAntPen = 0;
          const stSpheres = getAntBodySpheres(ant);
          for (const other of ants) {
            if (other.id === ant.id) continue;
            if (Math.abs(other.x - start.x) > 11.5 || Math.abs(other.y - start.y) > 9.5) continue;
            const oSpheres = getAntBodySpheres(other);
            for (const sp of stSpheres) {
              for (const osp of oSpheres) {
                const h = sphereSphereOverlap(sp, osp, 0);
                if (h && h.pen > startAntPen) startAntPen = h.pen;
              }
            }
          }
          if (startAntPen < curAntPen) {
            ant.speed = 0;
            stopped = true;
          }
        }
      }

      if (!stopped) {
        ant.x = curX;
        ant.y = curY;
        ant.z = curZ;
        ant.surfacePlane = curSf;
        ant._needsGlassZLock = curLock;
      }
    }
  }

  const startZByIdx = ants.map((a) =>
    world &&
    !isAntOnSurface(a, world) &&
    (a.surfacePlane || 0) === 0 &&
    a._stepStart &&
    (a._stepStart.surfacePlane || 0) === 0
      ? (a._stepStart.z ?? a.z ?? 0)
      : (a.z ?? 0)
  );
  const initialDeepOverlap = new Set();
  if (!allowTeleportRepair && world) {
    const initSpheres = ants.map((a) => getAntBodySpheres(a));
    for (let i = 0; i < ants.length; i++) {
      if (isAntOnSurface(ants[i], world)) continue;
      for (let j = i + 1; j < ants.length; j++) {
        if (Math.abs(ants[i].x - ants[j].x) > 12 || Math.abs(ants[i].y - ants[j].y) > 10) continue;
        let maxP = 0;
        for (const sa of initSpheres[i]) {
          for (const sb of initSpheres[j]) {
            const h = sphereSphereOverlap(sa, sb, 0);
            if (h && h.pen > maxP) maxP = h.pen;
          }
        }
        if (maxP > 0.70) {
          initialDeepOverlap.add(i);
          initialDeepOverlap.add(j);
        }
      }
    }
  }
  const safeShiftAntZ = (selfIdx, otherIdx, ant, wantDz, getSpheresFn) => {
    if (allowTeleportRepair || (world && isAntOnSurface(ant, world))) {
      return shiftAntZ(ant, wantDz, lockSurfacePlaneZ, false);
    }
    const curZ = ant.z ?? 0;
    const startZ = startZByIdx[selfIdx];
    const deepOverlap = initialDeepOverlap.has(selfIdx) || initialDeepOverlap.has(otherIdx);
    if (!deepOverlap) {
      wantDz = clamp(curZ + wantDz, startZ - 1.12, startZ + 1.12) - curZ;
      if (Math.abs(wantDz) < 1e-4) return 0;
    }
    if (Math.abs(wantDz) < 0.04) {
      return shiftAntZ(ant, wantDz, lockSurfacePlaneZ, false);
    }
    const curSpheres = getSpheresFn(selfIdx);
    const crossesThirdAnt = (dz) => {
      if (Math.abs(dz) < 0.04) return false;
      for (let k = 0; k < ants.length; k++) {
        if (k === selfIdx || k === otherIdx) continue;
        const o = ants[k];
        if (Math.abs(o.x - ant.x) > 12.5 || Math.abs(o.y - ant.y) > 10.5) continue;
        const oCur = getSpheresFn(k);
        const startPairCenterDz = startZ - startZByIdx[k];
        const crossesCenter =
          !deepOverlap &&
          Math.abs(startPairCenterDz) > 0.15 &&
          startPairCenterDz * ((curZ + dz) - (o.z ?? 0)) <= 0;
        for (let si = 0; si < curSpheres.length; si++) {
          const sp = curSpheres[si];
          for (let oi = 0; oi < oCur.length; oi++) {
            const osp = oCur[oi];
            if (deepOverlap && Math.abs(osp.z - (o.z ?? 0)) <= 0.45) continue;
            const dx = sp.x - osp.x;
            const dy = sp.y - osp.y;
            const rSum = sp.r + osp.r + 0.02;
            const d2 = dx * dx + dy * dy;
            if (crossesCenter) {
              const rCenter = sp.r + osp.r + 0.35;
              if (d2 < rCenter * rCenter) return true;
            }
            if (d2 >= rSum * rSum) continue;
            const curPairDz = sp.z - osp.z;
            const nextPairDz = curPairDz + dz;
            if (Math.abs(curPairDz) > 0.08 && curPairDz * nextPairDz <= 0) {
              return true;
            }
          }
        }
      }
      return false;
    };
    if (!crossesThirdAnt(wantDz)) return shiftAntZ(ant, wantDz, lockSurfacePlaneZ, false);
    const halfDz = wantDz * 0.5;
    if (!crossesThirdAnt(halfDz)) return shiftAntZ(ant, halfDz, lockSurfacePlaneZ, false);
    const quarterDz = wantDz * 0.25;
    if (!crossesThirdAnt(quarterDz)) return shiftAntZ(ant, quarterDz, lockSurfacePlaneZ, false);
    return 0;
  };

  const spheresByIdx = new Array(ants.length);
  const getSpheres = (idx) => {
    let s = spheresByIdx[idx];
    if (!s) {
      s = getAntBodySpheres(ants[idx]);
      spheresByIdx[idx] = s;
    }
    return s;
  };
  let active = new Uint8Array(ants.length);
  active.fill(1);
  let nextActive = new Uint8Array(ants.length);
  let objNudgedPrevIter = false;
  const solidQueryScratch = [];
  const ANT_BUCKET_MM = 12;
  const ANT_BUCKET_COUNT = Math.ceil(WORLD.WIDTH_MM / ANT_BUCKET_MM);
  const useAntBuckets = ants.length >= 16;
  const antBuckets = useAntBuckets ? new Array(ANT_BUCKET_COUNT) : null;
  const antBucketOf = useAntBuckets ? new Int16Array(ants.length) : null;
  const antBucketStamp = useAntBuckets ? new Uint32Array(ants.length) : null;
  let antStampCounter = 0;
  const antCandScratch = useAntBuckets ? [] : null;
  if (useAntBuckets) {
    for (let b = 0; b < ANT_BUCKET_COUNT; b++) antBuckets[b] = [];
  }
  const getAntBucket = (x) => {
    let b = Math.floor(x / ANT_BUCKET_MM);
    if (b < 0) b = 0;
    else if (b >= ANT_BUCKET_COUNT) b = ANT_BUCKET_COUNT - 1;
    return b;
  };
  const syncAntBucket = (idx) => {
    if (!useAntBuckets) return;
    const nb = getAntBucket(ants[idx].x);
    const ob = antBucketOf[idx];
    if (nb === ob) return;
    const oldList = antBuckets[ob];
    const pos = oldList.indexOf(idx);
    if (pos !== -1) {
      oldList[pos] = oldList[oldList.length - 1];
      oldList.pop();
    }
    antBuckets[nb].push(idx);
    antBucketOf[idx] = nb;
  };

  for (let iter = 0; iter < iterations; iter++) {
    let anyOverlap = false;
    nextActive.fill(0);
    const checkAllObj = objNudgedPrevIter;
    objNudgedPrevIter = false;

    // 1. Ant vs Water Dish
    if (dishBox) {
      for (let antIdx = 0; antIdx < ants.length; antIdx++) {
        if (!active[antIdx]) continue;
        const ant = ants[antIdx];
        const maxReach = ant.caste === CASTE.QUEEN ? 6.8 : 4.0;
        if (
          ant.x < dishBox.minX - maxReach ||
          ant.x > dishBox.maxX + maxReach ||
          ant.y < dishBox.minY - maxReach ||
          ant.y > dishBox.maxY + maxReach
        ) {
          continue;
        }
        const spheres = getSpheres(antIdx);
        let deepest = null;
        let deepSp = null;
        for (const sp of spheres) {
          const hit = sphereBoxOverlap(sp, dishBox, 0.01);
          if (hit && (!deepest || hit.pen > deepest.pen)) {
            deepest = hit;
            deepSp = sp;
          }
        }
        if (!deepest) continue;
        anyOverlap = true;
        nextActive[antIdx] = 1;
        spheresByIdx[antIdx] = null;

        const dishRimY = world.getWaterDishRimYMM();
        const isQueen = ant.caste === CASTE.QUEEN;
        const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
        const topEscapeY = dishBox.minY - (deepSp.r + 0.02);
        const nearRim = ant.y <= dishRimY + 0.8;
        const targetLiftY = Math.min(ant.y + (topEscapeY - deepSp.y), dishRimY - clearance + 0.12);
        const liftDy = targetLiftY - ant.y;
        const onRimLift = ant.y <= dishRimY - 0.1 && Math.abs(liftDy) <= 0.70;
        if ((onRimLift || (nearRim && Math.abs(liftDy) <= 0.45)) && liftDy < 0 && canLiftAntY(ant, world, targetLiftY)) {
          ant.y = targetLiftY;
          movedXY.add(ant);
        } else {
          const { minZ, maxZ } = getAntZBounds(ant, lockSurfacePlaneZ, true);
          const dBack = deepSp.z - (dishBox.minZ - deepSp.r - 0.02);
          const dFront = (dishBox.maxZ + deepSp.r + 0.02) - deepSp.z;
          const dLeft = deepSp.x - (dishBox.minX - deepSp.r - 0.02);
          const dRight = (dishBox.maxX + deepSp.r + 0.02) - deepSp.x;
          const canZNeg = (ant.z ?? 0) - dBack >= minZ;
          const canZPos = (ant.z ?? 0) + dFront <= maxZ;

          const choices = [];
          if (liftDy < 0 && canLiftAntY(ant, world, targetLiftY)) {
            choices.push({ axis: 'y', delta: liftDy, cost: Math.abs(liftDy) * 1.6 });
          }
          if (canZNeg && dBack >= 0) choices.push({ axis: 'z', delta: -dBack, cost: dBack });
          if (canZPos && dFront >= 0) choices.push({ axis: 'z', delta: dFront, cost: dFront });
          if (dLeft >= 0) choices.push({ axis: 'x', delta: -dLeft, cost: dLeft });
          if (dRight >= 0) choices.push({ axis: 'x', delta: dRight, cost: dRight });
          choices.sort((a, b) => a.cost - b.cost);

          for (const ch of choices) {
            if (ch.axis === 'z') {
              const saved = saveAntZState(ant);
              if (Math.abs(shiftAntZ(ant, ch.delta, lockSurfacePlaneZ, true)) > 1e-4 && !antOverlapsWaterDish(ant, dishBox, 0)) {
                break;
              }
              if (antOverlapsWaterDish(ant, dishBox, 0)) {
                restoreAntZState(ant, saved);
              }
            } else if (ch.axis === 'y') {
              ant.y = clamp(ant.y + ch.delta, 2, WORLD.HEIGHT_MM - 4);
              movedXY.add(ant);
              if (!antOverlapsWaterDish(ant, dishBox, 0)) break;
            } else if (moveAntXYIfClear(ant, world, ch.delta, 0)) {
              movedXY.add(ant);
              if (!antOverlapsWaterDish(ant, dishBox, 0)) break;
            }
          }
        }
      }
    }

    // 2. Ant vs Solid Objects (seeds, protein, honeydew, brood, corpses)
    let foodNudged = false;
    let anyObjNudged = false;
    for (let antIdx = 0; antIdx < ants.length; antIdx++) {
      if (solidObjects.length === 0) break;
      if (!active[antIdx] && !nextActive[antIdx] && !checkAllObj && !anyObjNudged) continue;
      const ant = ants[antIdx];
      const isQueen = ant.caste === CASTE.QUEEN;
      const { minZ, maxZ } = getAntZBounds(ant, lockSurfacePlaneZ, false);
      const targetRef = targetRefByAntId.get(ant.id) || null;
      const maxReach = isQueen ? 6.8 : 4.0;
      const nearObjs = getSolidObjectsInXRange(
        solidObjects,
        ant.x - maxReach,
        ant.x + maxReach,
        solidQueryScratch
      );

      for (let oi = 0; oi < nearObjs.length; oi++) {
        const obj = nearObjs[oi];
        if (obj.ref?.carriedBy === ant.id) continue;
        if (Math.abs(ant.x - obj.x) > obj.rx + maxReach) continue;
        if (Math.abs(ant.y - obj.y) > obj.ry + maxReach) continue;
        if (Math.abs((ant.z ?? 0) - obj.z) > obj.rz + maxReach) continue;

        const spheres = getSpheres(antIdx);
        let deepest = null;
        let deepSp = null;
        for (const sp of spheres) {
          const hit = sphereEllipsoidOverlap(sp, obj, 0.01);
          if (hit && (!deepest || hit.pen > deepest.pen)) {
            deepest = hit;
            deepSp = sp;
          }
        }
        if (!deepest) continue;
        anyOverlap = true;
        nextActive[antIdx] = 1;
        spheresByIdx[antIdx] = null;

        const antZ = ant.z ?? 0;
        const eps = 0.03;

        if (!obj.climbable) {
          // Honeydew: NEVER climb on top! Strictly resolve in Z or X, and steer targetZ away.
          const zNegDelta = -(deepest.zClearNeg + eps);
          const zPosDelta = deepest.zClearPos + eps;
          const xNegDelta = -(deepest.xClearNeg + eps);
          const xPosDelta = deepest.xClearPos + eps;

          const optsList = [];
          if (antZ + zPosDelta <= maxZ) optsList.push({ axis: 'z', delta: zPosDelta, cost: Math.abs(zPosDelta) });
          if (antZ + zNegDelta >= minZ) optsList.push({ axis: 'z', delta: zNegDelta, cost: Math.abs(zNegDelta) });
          optsList.sort((a, b) => a.cost - b.cost);
          const xOpts = [
            { axis: 'x', delta: xPosDelta, cost: Math.abs(xPosDelta) },
            { axis: 'x', delta: xNegDelta, cost: Math.abs(xNegDelta) },
          ].sort((a, b) => a.cost - b.cost);

          const isSipping = ant.state === ANT_STATE.HARVEST && Math.abs(ant.targetX - obj.x) <= obj.rx + 1.5;
          const ordered = isSipping ? [...xOpts, ...optsList] : [...optsList, ...xOpts];

          let resolved = false;
          for (const opt of ordered) {
            if (opt.axis === 'z') {
              const saved = saveAntZState(ant);
              const movedZ = shiftAntZ(ant, opt.delta, lockSurfacePlaneZ, false);
              if (Math.abs(movedZ) >= Math.abs(opt.delta) - 0.02 && !antOverlapsObject(ant, obj, 0)) {
                if (!isSipping) {
                  ant.targetZ = clamp(ant.z + Math.sign(movedZ) * 0.6, minZ, maxZ);
                }
                resolved = true;
                break;
              }
              if (antOverlapsObject(ant, obj, 0)) {
                restoreAntZState(ant, saved);
              }
            } else if (moveAntXYIfClear(ant, world, opt.delta, 0)) {
              movedXY.add(ant);
              if (!antOverlapsObject(ant, obj, 0)) {
                resolved = true;
                break;
              }
            }
          }
          if (!resolved && (ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1) {
            ant.turnArcScale = Math.max(0.35, (ant.turnArcScale ?? 1.0) * 0.75);
            if (!antOverlapsObject(ant, obj, 0)) {
              resolved = true;
            } else {
              for (const opt of xOpts) {
                if (moveAntXYIfClear(ant, world, opt.delta, 0)) {
                  movedXY.add(ant);
                  if (!antOverlapsObject(ant, obj, 0)) {
                    resolved = true;
                    break;
                  }
                }
              }
            }
          }
          if (!resolved) {
            const xBest = xOpts[0];
            moveAntXYIfClear(ant, world, xBest.delta, 0);
            movedXY.add(ant);
          }
          continue;
        }

        // Climbable objects (seeds, protein, brood, corpses)
        const isTargetItem = targetRef !== null && obj.ref === targetRef;
        const zPosDelta = deepest.zClearPos + eps;
        const zNegDelta = -(deepest.zClearNeg + eps);
        const xPosDelta = deepest.xClearPos + eps;
        const xNegDelta = -(deepest.xClearNeg + eps);
        const yUpDelta = -(deepest.yClearUp + eps);

        let resolved = false;
        if (isTargetItem) {
          const xOrder = [xPosDelta, xNegDelta].sort((a, b) => Math.abs(a) - Math.abs(b));
          for (const dx of xOrder) {
            if (moveAntXYIfClear(ant, world, dx, 0)) {
              movedXY.add(ant);
              if (!antOverlapsObject(ant, obj, 0)) {
                resolved = true;
                break;
              }
            }
          }
        }

        if (!resolved) {
          const zChoices = [];
          if (antZ + zPosDelta <= maxZ) zChoices.push(zPosDelta);
          if (antZ + zNegDelta >= minZ) zChoices.push(zNegDelta);
          zChoices.sort((a, b) => Math.abs(a) - Math.abs(b));

          const isQueenVsFood =
            isQueen &&
            (obj.kind === FOOD_TYPE.SEEDS ||
              obj.kind === FOOD_TYPE.PROTEIN ||
              obj.kind === FOOD_TYPE.BREAD ||
              obj.kind === FOOD_TYPE.CHAFF);
          const onSurf = isAntOnSurface(ant, world);
          const minZCost = zChoices.length > 0 ? Math.abs(zChoices[0]) : Infinity;
          const canLift = !world || canLiftAntY(ant, world, ant.y + yUpDelta);

          if (isQueenVsFood && iter < 8) {
            for (const dz of zChoices) {
              if (Math.abs(dz) > 4.0) continue;
              const saved = saveAntZState(ant);
              if (
                Math.abs(shiftAntZ(ant, dz, lockSurfacePlaneZ, false)) >= Math.abs(dz) - 0.02 &&
                !antOverlapsObject(ant, obj, 0)
              ) {
                resolved = true;
                break;
              }
              if (antOverlapsObject(ant, obj, 0)) {
                restoreAntZState(ant, saved);
              }
            }
            if (!resolved) {
              const xOrder = [xPosDelta, xNegDelta].sort((a, b) => Math.abs(a) - Math.abs(b));
              for (const dx of xOrder) {
                if (moveAntXYIfClear(ant, world, dx, 0)) {
                  movedXY.add(ant);
                  if (!antOverlapsObject(ant, obj, 0)) {
                    resolved = true;
                    break;
                  }
                }
              }
            }
            if (!resolved && canLift) {
              ant.y = clamp(ant.y + yUpDelta, 2, WORLD.HEIGHT_MM - 4);
              movedXY.add(ant);
              if (!antOverlapsObject(ant, obj, 0)) resolved = true;
            }
          } else {
            const glassRolledUg = !onSurf && Math.abs(antZ) > 3.25 && Math.abs(ant.nz || 0) > 0.55;
            const glassZDelta = glassRolledUg
              ? zChoices.find((d) => Math.sign(d) === Math.sign(antZ) && Math.abs(d) <= 1.2)
              : undefined;
            const glassTowardZ = glassZDelta !== undefined;
            const liftPreferred =
              iter >= 4 ||
              (onSurf
                ? Math.abs(yUpDelta) < Math.min(minZCost, 1.35)
                : !glassTowardZ && Math.abs(yUpDelta) <= 1.25);

            if (canLift && liftPreferred) {
              ant.y = clamp(ant.y + yUpDelta, 2, WORLD.HEIGHT_MM - 4);
              movedXY.add(ant);
              if (!antOverlapsObject(ant, obj, 0)) resolved = true;
            } else if (zChoices.length > 0 && (glassTowardZ || Math.abs(zChoices[0]) <= 2.4)) {
              const dz = glassTowardZ ? glassZDelta : zChoices[0];
              const largeUgZ = !allowTeleportRepair && !onSurf && !glassTowardZ && iter < 6 && Math.abs(dz) > 0.45;
              const zPathBlocked =
                largeUgZ &&
                !isZPathClear(ant, antZ, antZ + dz, world, ants, null, dishBox, { includeEnd: true });
              if (largeUgZ) {
                const xOrderTry = [xPosDelta, xNegDelta].sort((a, b) => Math.abs(a) - Math.abs(b));
                for (const dx of xOrderTry) {
                  if (Math.abs(dx) <= 1.2 && moveAntXYIfClear(ant, world, dx, 0)) {
                    movedXY.add(ant);
                    if (!antOverlapsObject(ant, obj, 0)) {
                      resolved = true;
                      break;
                    }
                  }
                }
                if (!resolved && canLift && Math.abs(yUpDelta) <= 1.25) {
                  ant.y = clamp(ant.y + yUpDelta, 2, WORLD.HEIGHT_MM - 4);
                  movedXY.add(ant);
                  if (!antOverlapsObject(ant, obj, 0)) resolved = true;
                }
              }
              if (!resolved && (!zPathBlocked || iter >= 4)) {
                const saved = saveAntZState(ant);
                if (
                  Math.abs(shiftAntZ(ant, dz, lockSurfacePlaneZ, false)) >= Math.abs(dz) - 0.02 &&
                  !antOverlapsObject(ant, obj, 0)
                ) {
                  resolved = true;
                } else if (antOverlapsObject(ant, obj, 0)) {
                  restoreAntZState(ant, saved);
                }
              }
            }
            if (!resolved && canLift) {
              ant.y = clamp(ant.y + yUpDelta, 2, WORLD.HEIGHT_MM - 4);
              movedXY.add(ant);
              if (!antOverlapsObject(ant, obj, 0)) resolved = true;
            }
          }
        }

        if (!resolved) {
          const xOrder = [xPosDelta, xNegDelta].sort((a, b) => Math.abs(a) - Math.abs(b));
          for (const dx of xOrder) {
            if (moveAntXYIfClear(ant, world, dx, 0)) {
              movedXY.add(ant);
              if (!antOverlapsObject(ant, obj, 0)) {
                resolved = true;
                break;
              }
            }
          }
        }

        if (!resolved && (ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1) {
          ant.turnArcScale = Math.max(0.35, (ant.turnArcScale ?? 1.0) * 0.75);
          if (!antOverlapsObject(ant, obj, 0)) {
            resolved = true;
          } else {
            const xOrder = [xPosDelta, xNegDelta].sort((a, b) => Math.abs(a) - Math.abs(b));
            for (const dx of xOrder) {
              if (moveAntXYIfClear(ant, world, dx, 0)) {
                movedXY.add(ant);
                if (!antOverlapsObject(ant, obj, 0)) {
                  resolved = true;
                  break;
                }
              }
            }
          }
        }

        // "Or vice versa": if ant is still pinned against walls, nudge the loose uncarried object out into open air
        if (!resolved && obj.ref && obj.ref.carriedBy === null) {
          const pushDirX = obj.x >= deepSp.x ? 1 : -1;
          const pushX = (pushDirX > 0 ? deepest.xClearNeg : deepest.xClearPos) + eps;
          const candX = clamp(obj.ref.x + pushDirX * pushX, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
          if (!world || !world.isSolidMM(candX, obj.ref.y)) {
            obj.ref.x = candX;
            updateObjectBoundsFromRef(obj);
            invalidateSolidObjectIndex(solidObjects);
          } else {
            const pushDirZ = obj.z >= deepSp.z ? 1 : -1;
            const pushZ = (pushDirZ > 0 ? deepest.zClearNeg : deepest.zClearPos) + eps;
            obj.ref.z = clamp((obj.ref.z ?? obj.z) + pushDirZ * pushZ, -3.2, 3.2);
            updateObjectBoundsFromRef(obj);
            invalidateSolidObjectIndex(solidObjects);
          }
          anyObjNudged = true;
          if (obj.kind !== 'brood' && obj.kind !== 'corpse') {
            foodNudged = true;
          }
        }
        spheresByIdx[antIdx] = null;
      }
    }
    if (foodNudged) {
      resolveFoodCollisions(colony, world, { maxRollSteps: 12 });
      syncFoodBoundsInSolidObjects();
      anyOverlap = true;
    }
    if (anyObjNudged) {
      nextActive.fill(1);
      objNudgedPrevIter = true;
    }

    // 3. Ant vs Ant (all sphere pairs; deepest overlap resolved)
    if (useAntBuckets) {
      for (let b = 0; b < ANT_BUCKET_COUNT; b++) antBuckets[b].length = 0;
      for (let k = 0; k < ants.length; k++) {
        const bk = getAntBucket(ants[k].x);
        antBucketOf[k] = bk;
        antBuckets[bk].push(k);
      }
    }
    for (let i = 0; i < ants.length; i++) {
      const a = ants[i];
      let candLen = ants.length - (i + 1);
      if (useAntBuckets) {
        antCandScratch.length = 0;
        const bx = antBucketOf[i];
        const b0 = bx > 0 ? bx - 1 : 0;
        const b1 = bx < ANT_BUCKET_COUNT - 1 ? bx + 1 : ANT_BUCKET_COUNT - 1;
        antStampCounter++;
        if (antStampCounter >= 0xffffffff) {
          antBucketStamp.fill(0);
          antStampCounter = 1;
        }
        for (let b = b0; b <= b1; b++) {
          const list = antBuckets[b];
          for (let li = 0; li < list.length; li++) {
            const j = list[li];
            if (j <= i) continue;
            if (antBucketStamp[j] === antStampCounter) continue;
            antBucketStamp[j] = antStampCounter;
            antCandScratch.push(j);
          }
        }
        if (antCandScratch.length === 0) continue;
        antCandScratch.sort((u, v) => u - v);
        candLen = antCandScratch.length;
      }
      for (let ci = 0; ci < candLen; ci++) {
        const j = useAntBuckets ? antCandScratch[ci] : i + 1 + ci;
        if (!active[i] && !nextActive[i] && !active[j] && !nextActive[j]) continue;
        const b = ants[j];
        if (Math.abs(a.x - b.x) > 11.5 || Math.abs(a.y - b.y) > 9.5) continue;

        const sA = getSpheres(i);
        const sB = getSpheres(j);
        let deepest = null;
        let deepSa = null;
        let deepSb = null;
        for (const sa of sA) {
          for (const sb of sB) {
            const hit = sphereSphereOverlap(sa, sb, 0.01);
            if (hit && (!deepest || hit.pen > deepest.pen)) {
              deepest = hit;
              deepSa = sa;
              deepSb = sb;
            }
          }
        }
        if (!deepest) continue;
        anyOverlap = true;
        nextActive[i] = 1;
        nextActive[j] = 1;

        let wa = getAntWeight(a);
        let wb = getAntWeight(b);
        if (iter >= 24) {
          if (wa === 0) wa = 0.20;
          if (wb === 0) wb = 0.20;
        }
        const wSum = wa + wb;
        if (wSum < 1e-6) {
          wa = 0.5;
          wb = 0.5;
        } else {
          wa /= wSum;
          wb /= wSum;
        }

        const onSurfA = isAntOnSurface(a, world);
        const onSurfB = isAntOnSurface(b, world);
        const bothSurface = onSurfA && onSurfB;
        const boundsA = getAntZBounds(a, lockSurfacePlaneZ, false);
        const boundsB = getAntZBounds(b, lockSurfacePlaneZ, false);

        const lockedA = isAntZLocked(a, lockSurfacePlaneZ);
        const lockedB = isAntZLocked(b, lockSurfacePlaneZ);
        const samePaneLocked = lockedA && lockedB && a.surfacePlane === b.surfacePlane;
        const skipZForXY =
          samePaneLocked ||
          (iter >= 14 && (lockedA || lockedB)) ||
          (iter >= 20 && iter < 36) ||
          (iter >= 44 && iter < 54) ||
          (iter >= 60 && iter < 72);

        // Z-first resolution with 100% wall-clamped remainder transfer to partner
        const xy2 = deepest.dx * deepest.dx + deepest.dy * deepest.dy;
        const minD = deepSa.r + deepSb.r + 0.03;
        const roomPos = Math.max(0, boundsA.maxZ - (a.z ?? 0)) + Math.max(0, (b.z ?? 0) - boundsB.minZ);
        const roomNeg = Math.max(0, (a.z ?? 0) - boundsA.minZ) + Math.max(0, boundsB.maxZ - (b.z ?? 0));
        let zSign;
        let moveNeed = 0;
        if (skipZForXY) {
          zSign = a.id > b.id ? 1 : -1;
        } else if (xy2 < minD * minD) {
          const baseNeed = Math.max(0, Math.sqrt(minD * minD - xy2) - Math.abs(deepest.dz));
          const oppNeedFull = Math.sqrt(minD * minD - xy2) + Math.abs(deepest.dz) + 0.02;
          const startDz = startZByIdx[i] - startZByIdx[j];
          const curCenterDz = (a.z ?? 0) - (b.z ?? 0);
          if (lockedA && !lockedB) {
            zSign = a.surfacePlane === 1 ? -1 : 1;
            const wrongSide = Math.abs(deepest.dz) > 0.04 && Math.sign(deepest.dz) !== zSign;
            if (
              !allowTeleportRepair &&
              !bothSurface &&
              iter < 14 &&
              Math.abs(deepest.dz) < 0.35 &&
              deepest.pen < 0.35 &&
              baseNeed > deepest.pen * 2.5
            ) {
              moveNeed = 0;
            } else {
              moveNeed = wrongSide ? Math.min(oppNeedFull, 0.85) : baseNeed;
            }
          } else if (lockedB && !lockedA) {
            zSign = b.surfacePlane === 1 ? 1 : -1;
            const wrongSide = Math.abs(deepest.dz) > 0.04 && Math.sign(deepest.dz) !== zSign;
            if (
              !allowTeleportRepair &&
              !bothSurface &&
              iter < 14 &&
              Math.abs(deepest.dz) < 0.35 &&
              deepest.pen < 0.35 &&
              baseNeed > deepest.pen * 2.5
            ) {
              moveNeed = 0;
            } else {
              moveNeed = wrongSide ? Math.min(oppNeedFull, 0.85) : baseNeed;
            }
          } else if (!allowTeleportRepair && Math.abs(startDz) > 0.25 && startDz * curCenterDz <= 0) {
            // Earlier iteration already pushed centers across each other; stop Z push here so XY separates instead of tunneling
            zSign = Math.sign(startDz);
            moveNeed = 0;
          } else if (Math.abs(deepest.dz) > 0.04) {
            const natSign = Math.sign(deepest.dz);
            const natRoom = natSign > 0 ? roomPos : roomNeg;
            const oppRoom = natSign > 0 ? roomNeg : roomPos;
            if (!allowTeleportRepair && Math.abs(startDz) > 0.25 && natSign !== Math.sign(startDz)) {
              // Sphere limb swung to opposite side of pre-tick order; don't push across in Z
              zSign = Math.sign(startDz);
              moveNeed = 0;
            } else if (natRoom >= baseNeed - 0.02) {
              zSign = natSign;
              moveNeed = baseNeed;
            } else if (allowTeleportRepair && oppRoom >= oppNeedFull) {
              zSign = -natSign;
              moveNeed = oppNeedFull;
            } else if (allowTeleportRepair && oppRoom > natRoom) {
              zSign = -natSign;
              moveNeed = oppNeedFull;
            } else {
              zSign = natSign;
              moveNeed = baseNeed;
            }
          } else {
            zSign = Math.abs(roomPos - roomNeg) > 0.1 ? (roomPos >= roomNeg ? 1 : -1) : (a.id > b.id ? 1 : -1);
            moveNeed = baseNeed;
          }
          if (moveNeed > 1e-4) {
            // During late Z-polish (iter >= 36), never shift a stationary queen in Z (prevents Queen stability Z ping-pong)
            let waZ = wa;
            let wbZ = wb;
            if (iter >= 6 && iter < 14) {
              if (lockedA && !lockedB && wbZ === 0) wbZ = 1;
              else if (lockedB && !lockedA && waZ === 0) waZ = 1;
            }
            if (a.caste === CASTE.QUEEN && getAntWeight(a) === 0 && b.caste !== CASTE.QUEEN && (!lockedB || iter >= 36)) {
              waZ = 0;
              wbZ = 1;
            } else if (b.caste === CASTE.QUEEN && getAntWeight(b) === 0 && a.caste !== CASTE.QUEEN && (!lockedA || iter >= 36)) {
              waZ = 1;
              wbZ = 0;
            }
            const zOmega = iter >= 54 ? 0.65 : iter >= 2 && iter < 36 && !lockedA && !lockedB ? 1.2 : 1.0;
            const zCap = allowTeleportRepair ? Infinity : iter >= 54 ? 0.10 : iter >= 36 ? 0.25 : iter >= 16 ? 0.80 : 0.55;
            const wantA = clamp(zSign * moveNeed * zOmega * waZ, -zCap, zCap);
            const wantB = clamp(-zSign * moveNeed * zOmega * wbZ, -zCap, zCap);
            const mA = safeShiftAntZ(i, j, a, wantA, getSpheres);
            const mB = safeShiftAntZ(j, i, b, wantB, getSpheres);
            const remA = wantA - mA;
            const remB = wantB - mB;
            if (Math.abs(remA) > 1e-4 && wbZ > 0) safeShiftAntZ(j, i, b, clamp(-remA, -zCap, zCap), getSpheres);
            if (Math.abs(remB) > 1e-4 && waZ > 0) safeShiftAntZ(i, j, a, clamp(-remB, -zCap, zCap), getSpheres);
            spheresByIdx[i] = null;
            spheresByIdx[j] = null;
          }
        } else {
          zSign = Math.abs(deepest.dz) > 0.04 ? Math.sign(deepest.dz) : (a.id > b.id ? 1 : -1);
        }

        // Re-check all sphere pairs after Z separation
        const findDeepest = () => {
          const csA = getSpheres(i);
          const csB = getSpheres(j);
          let best = null;
          let bSa = null;
          let bSb = null;
          for (const sa of csA) {
            for (const sb of csB) {
              const h = sphereSphereOverlap(sa, sb, 0.0);
              if (h && (!best || h.pen > best.pen)) {
                best = h;
                bSa = sa;
                bSb = sb;
              }
            }
          }
          return best ? { hit: best, sa: bSa, sb: bSb } : null;
        };

        let rem = findDeepest();
        const immA = iter < 24 && a.caste === CASTE.QUEEN && getAntWeight(a) === 0;
        const immB = iter < 24 && b.caste === CASTE.QUEEN && getAntWeight(b) === 0;
        const freeA = !isAntZLocked(a, lockSurfacePlaneZ) && !immA;
        const freeB = !isAntZLocked(b, lockSurfacePlaneZ) && !immB;
        if (allowTeleportRepair && rem && !skipZForXY && iter >= 6 && (freeA || freeB)) {
          const candidates = [];
          if (freeA && freeB) {
            if (wa >= wb) candidates.push({ ant: a, dir: -zSign }, { ant: b, dir: zSign });
            else candidates.push({ ant: b, dir: zSign }, { ant: a, dir: -zSign });
          } else if (freeA) {
            candidates.push({ ant: a, dir: -zSign });
          } else {
            candidates.push({ ant: b, dir: zSign });
          }
          for (const cand of candidates) {
            if (!rem) break;
            const oppXy2 = rem.hit.dx * rem.hit.dx + rem.hit.dy * rem.hit.dy;
            const oppMinD = rem.sa.r + rem.sb.r + 0.02;
            if (oppXy2 >= oppMinD * oppMinD) break;
            const oppNeed = Math.sqrt(oppMinD * oppMinD - oppXy2) + Math.abs(rem.hit.dz) + 0.02;
            const saved = saveAntZState(cand.ant);
            shiftAntZ(cand.ant, cand.dir * oppNeed, lockSurfacePlaneZ, false);
            const candIdx = cand.ant === a ? i : j;
            spheresByIdx[candIdx] = null;
            const otherAnt = cand.ant === a ? b : a;
            const test = findDeepest();
            const hitsThird =
              iter < 12 &&
              wouldAntOverlapAt(cand.ant, cand.ant.x, cand.ant.y, cand.ant.z, solidObjects, ants, dishBox, otherAnt.id);
            if (hitsThird || (test && test.hit.pen >= rem.hit.pen)) {
              restoreAntZState(cand.ant, saved);
              spheresByIdx[candIdx] = null;
            } else {
              rem = test;
            }
          }
        }

        const allowSlotFlip =
          allowTeleportRepair &&
          (bothSurface || (samePaneLocked && iter >= 14) || ((lockedA || lockedB) && iter >= 24));
        if (rem && iter >= 8 && (iter <= 14 || iter % 2 === 0) && (!skipZForXY || bothSurface || !lockedA || !lockedB || (samePaneLocked && iter >= 14))) {
          const slotOrder =
            a.caste === CASTE.QUEEN && b.caste !== CASTE.QUEEN
              ? [b, a]
              : b.caste === CASTE.QUEEN && a.caste !== CASTE.QUEEN
              ? [a, b]
              : wa >= wb
              ? [a, b]
              : [b, a];
          for (const cand of slotOrder) {
            if (iter < 24 && cand.caste === CASTE.QUEEN && getAntWeight(cand) === 0) continue;
            const otherCand = cand === a ? b : a;
            if (
              iter < 16 &&
              cand.caste === CASTE.QUEEN &&
              otherCand.caste !== CASTE.QUEEN &&
              !isAntZLocked(otherCand, lockSurfacePlaneZ)
            ) {
              continue;
            }
            const prevCx = cand.x;
            const prevCy = cand.y;
            if (findClearZSlotForAnt(cand, world, ants, solidObjects, dishBox, lockSurfacePlaneZ, allowSlotFlip, bothSurface, allowTeleportRepair)) {
              if (cand.x !== prevCx || cand.y !== prevCy) movedXY.add(cand);
              spheresByIdx[cand === a ? i : j] = null;
              rem = findDeepest();
              if (!rem) break;
            }
          }
        }

        if (rem) {
          let tightened = false;
          if ((a.turnProgress ?? -1) >= 0 && a.turnProgress <= 1) {
            const nextScale = Math.max(0.35, (a.turnArcScale ?? 1.0) * 0.75);
            if (nextScale < (a.turnArcScale ?? 1.0)) {
              a.turnArcScale = nextScale;
              tightened = true;
            }
          }
          if ((b.turnProgress ?? -1) >= 0 && b.turnProgress <= 1) {
            const nextScale = Math.max(0.35, (b.turnArcScale ?? 1.0) * 0.75);
            if (nextScale < (b.turnArcScale ?? 1.0)) {
              b.turnArcScale = nextScale;
              tightened = true;
            }
          }
          if (tightened) {
            spheresByIdx[i] = null;
            spheresByIdx[j] = null;
            rem = findDeepest();
          }
        }

        // Only if spheres STILL overlap after Z resolution, apply remaining X (and underground Y) push
        if (rem) {
          const hit = rem.hit;
          const xyScale = !bothSurface && iter >= 16 ? 1.25 : 1.0;
          let pen = (hit.pen + 0.02) * xyScale;
          if (bothSurface && iter >= 20 && Math.abs(hit.dz) > 0.5 && hit.pen < 0.25) {
            const minD = rem.sa.r + rem.sb.r + 0.02;
            const yz2 = hit.dy * hit.dy + hit.dz * hit.dz;
            if (yz2 < minD * minD) {
              const xNeed = Math.sqrt(minD * minD - yz2) - Math.abs(hit.dx) + 0.02;
              if (xNeed > pen) pen = Math.min(0.40, xNeed);
            }
          }
          let sepNx = hit.nx;
          let sepNy = bothSurface ? 0 : hit.ny;
          const centerDx = a.x - b.x;
          const centerDy = a.y - b.y;
          if (bothSurface) {
            if (Math.abs(centerDx) > 0.15) {
              sepNx = Math.sign(centerDx);
            } else {
              sepNx = Math.abs(hit.nx) > 1e-4 ? Math.sign(hit.nx) : (a.id > b.id ? 1 : -1);
            }
            sepNy = 0;
          } else {
            const nLen = Math.hypot(sepNx, sepNy);
            if (nLen < 1e-4) {
              sepNx = a.id > b.id ? 1 : -1;
              sepNy = 0;
            } else {
              sepNx /= nLen;
              sepNy /= nLen;
            }
            if (centerDx * sepNx + centerDy * sepNy < -0.15) {
              const cLen = Math.hypot(centerDx, centerDy);
              if (cLen > 1e-4) {
                sepNx = centerDx / cLen;
                sepNy = centerDy / cLen;
              }
            }
            if (samePaneLocked && Math.abs(sepNx) < 0.25 && Math.abs(centerDx) < 0.45 && iter >= 1) {
              sepNx = (a.id > b.id ? 1 : -1) * 0.65;
              const rLen = Math.hypot(sepNx, sepNy) || 1;
              sepNx /= rLen;
              sepNy /= rLen;
            }
          }

          const prevClampEnd = Math.min(72, Math.max(0, iterations - 4));
          let waX = wa;
          let wbX = wb;
          if (bothSurface) {
            const activeA = (a.turnProgress ?? -1) < 0;
            const activeB = (b.turnProgress ?? -1) < 0;
            const revA = activeA && Math.abs(a._prevStepDx || 0) > 0.35 && sepNx * (a._prevStepDx || 0) < 0;
            const revB = activeB && Math.abs(b._prevStepDx || 0) > 0.35 && (-sepNx) * (b._prevStepDx || 0) < 0;
            if (revA && !revB && iter < prevClampEnd && (b.caste !== CASTE.QUEEN || iter >= 24)) {
              waX = 0;
              wbX = 1;
            } else if (revB && !revA && iter < prevClampEnd && (a.caste !== CASTE.QUEEN || iter >= 24)) {
              waX = 1;
              wbX = 0;
            } else if (iter < 42 && a.caste !== CASTE.QUEEN && b.caste !== CASTE.QUEEN) {
              const oppA = activeA && Math.cos(a.angle || 0) * sepNx < -0.3;
              const oppB = activeB && Math.cos(b.angle || 0) * (-sepNx) < -0.3;
              if (oppA && !oppB && wb > 0) {
                waX = 0.15;
                wbX = 0.85;
              } else if (oppB && !oppA && wa > 0) {
                waX = 0.85;
                wbX = 0.15;
              }
            }
          }
          let dxa = sepNx * pen * waX;
          let dxb = -sepNx * pen * wbX;
          if (bothSurface && iter < 20) {
            const cap = 0.35;
            if (Math.abs(dxa) > cap) dxa = Math.sign(dxa) * cap;
            if (Math.abs(dxb) > cap) dxb = Math.sign(dxb) * cap;
          }
          const clampBack = (ant, dx) => {
            if (!ant._stepStart) return dx;
            const prevDx = ant._prevStepDx || 0;
            if ((ant.turnProgress ?? -1) < 0 && Math.abs(prevDx) > 0.35 && dx * prevDx < 0 && iter < prevClampEnd) {
              const allowedX = ant._stepStart.x - Math.sign(prevDx) * 0.42;
              if (prevDx > 0) return Math.max(dx, Math.min(0, allowedX - ant.x));
              return Math.min(dx, Math.max(0, allowedX - ant.x));
            }
            if (ant.caste === CASTE.QUEEN || iter >= 34) return dx;
            if ((ant.turnProgress ?? -1) >= 0) {
              const lim = iter < 18 ? 0.42 : iter < 26 ? 1.25 : 2.0;
              const lo = ant._stepStart.x - lim;
              const hi = ant._stepStart.x + lim;
              return clamp(ant.x + dx, lo, hi) - ant.x;
            }
            const fwd = Math.cos(ant.angle || 0) >= 0 ? 1 : -1;
            if (dx * fwd >= 0) return dx;
            const allowedX = ant._stepStart.x - fwd * 0.42;
            if (fwd > 0) return Math.max(dx, Math.min(0, allowedX - ant.x));
            return Math.min(dx, Math.max(0, allowedX - ant.x));
          };
          if ((onSurfA || onSurfB) && iter < prevClampEnd) {
            const origDxa = dxa;
            const origDxb = dxb;
            if (onSurfA) dxa = clampBack(a, dxa);
            if (onSurfB) dxb = clampBack(b, dxb);
            const cutA = origDxa - dxa;
            const cutB = origDxb - dxb;
            if (Math.abs(cutA) > 1e-4) dxb = onSurfB ? clampBack(b, dxb - cutA) : dxb - cutA;
            if (Math.abs(cutB) > 1e-4) dxa = onSurfA ? clampBack(a, dxa - cutB) : dxa - cutB;
          }
          let dya = bothSurface ? 0 : sepNy * pen * wa;
          let dyb = bothSurface ? 0 : -sepNy * pen * wb;
          const maxNearSurfDy = Math.max(0.95, 5.2 * moveDt);
          const maxDeepDy = Math.max(1.85, 9.0 * moveDt);
          const clampNearSurfY = (ant, dy) => {
            if (!world || !ant._stepStart || Math.abs(dy) < 1e-5) return dy;
            const surfY = world.getSurfaceYMM(ant.x);
            const nearSurf = ant.y <= surfY + 4.5 || ant.y + dy <= surfY + 2.2;
            const lim = nearSurf ? maxNearSurfDy : maxDeepDy;
            const lo = ant._stepStart.y - lim;
            const hi = ant._stepStart.y + lim;
            return clamp(ant.y + dy, lo, hi) - ant.y;
          };
          if (!bothSurface && world && iter < 26) {
            const origDya = dya;
            const origDyb = dyb;
            dya = clampNearSurfY(a, dya);
            dyb = clampNearSurfY(b, dyb);
            const cutYa = origDya - dya;
            const cutYb = origDyb - dyb;
            if (Math.abs(cutYa) > 1e-4) dyb = clampNearSurfY(b, dyb - cutYa);
            if (Math.abs(cutYb) > 1e-4) dya = clampNearSurfY(a, dya - cutYb);
          }
          const groundedQueenA = a.caste === CASTE.QUEEN && !a._needsGlassZLock;
          const groundedQueenB = b.caste === CASTE.QUEEN && !b._needsGlassZLock;
          if (groundedQueenA && !bothSurface && dya < 0) dya = 0;
          if (groundedQueenB && !bothSurface && dyb < 0) dyb = 0;
          const keepSoilA =
            !lockedA &&
            (groundedQueenA || (lockSurfacePlaneZ && !a._needsGlassZLock && Math.abs(a.z ?? 0) < 3.25 && iter < 22));
          const keepSoilB =
            !lockedB &&
            (groundedQueenB || (lockSurfacePlaneZ && !b._needsGlassZLock && Math.abs(b.z ?? 0) < 3.25 && iter < 22));
          const prevAx = a.x;
          const prevAy = a.y;
          const prevBx = b.x;
          const prevBy = b.y;
          if (moveAntXYIfClear(a, world, dxa, dya, keepSoilA)) movedXY.add(a);
          if (moveAntXYIfClear(b, world, dxb, dyb, keepSoilB)) movedXY.add(b);
          // Transfer 100% of any soil-blocked XY remainder to the other ant
          const remAx = dxa - (a.x - prevAx);
          const remAy = dya - (a.y - prevAy);
          const remBx = dxb - (b.x - prevBx);
          const remBy = dyb - (b.y - prevBy);
          if (Math.hypot(remAx, remAy) > 1e-4 && (wb > 0 || iter >= 28)) {
            const pushBx = onSurfB && iter < prevClampEnd ? clampBack(b, -remAx) : -remAx;
            let pushBy = bothSurface ? 0 : (world && iter < 26 ? clampNearSurfY(b, -remAy) : -remAy);
            if (groundedQueenB && !bothSurface && pushBy < 0) pushBy = 0;
            if (Math.hypot(pushBx, pushBy) > 1e-4 && moveAntXYIfClear(b, world, pushBx, pushBy, keepSoilB)) {
              movedXY.add(b);
            }
          }
          if (Math.hypot(remBx, remBy) > 1e-4 && (wa > 0 || iter >= 28)) {
            const pushAx = onSurfA && iter < prevClampEnd ? clampBack(a, -remBx) : -remBx;
            let pushAy = bothSurface ? 0 : (world && iter < 26 ? clampNearSurfY(a, -remBy) : -remBy);
            if (groundedQueenA && !bothSurface && pushAy < 0) pushAy = 0;
            if (Math.hypot(pushAx, pushAy) > 1e-4 && moveAntXYIfClear(a, world, pushAx, pushAy, keepSoilA)) {
              movedXY.add(a);
            }
          }
          spheresByIdx[i] = null;
          spheresByIdx[j] = null;
          if (!bothSurface && (samePaneLocked ? iter >= 16 : iter >= 36)) {
            const remPinch = findDeepest();
            if (remPinch) {
              const baseStep = Math.min(0.45, Math.max(0.18, remPinch.hit.pen + 0.08));
              const escOrder =
                a.caste === CASTE.QUEEN && b.caste !== CASTE.QUEEN
                  ? [[b, j, keepSoilB], [a, i, keepSoilA]]
                  : [[a, i, keepSoilA], [b, j, keepSoilB]];
              outerEsc: for (const step of [baseStep, Math.min(0.85, baseStep * 2.0)]) {
                const escDirs = [
                  [0, -step], [0, step], [-step, 0], [step, 0],
                  [-step * 0.75, -step * 0.75], [step * 0.75, -step * 0.75],
                  [-step * 0.75, step * 0.75], [step * 0.75, step * 0.75],
                ];
                for (const [cand, cIdx, keepSoilC] of escOrder) {
                  const groundedQueenC = cand.caste === CASTE.QUEEN && !cand._needsGlassZLock;
                  const savedCx = cand.x;
                  const savedCy = cand.y;
                  for (const [ex, ey] of escDirs) {
                    if (groundedQueenC && ey < 0) continue;
                    if (!moveAntXYIfClear(cand, world, ex, ey, keepSoilC)) continue;
                    spheresByIdx[cIdx] = null;
                    const after = findDeepest();
                    if (!after || after.hit.pen < remPinch.hit.pen - 0.02) {
                      movedXY.add(cand);
                      break outerEsc;
                    }
                    cand.x = savedCx;
                    cand.y = savedCy;
                    spheresByIdx[cIdx] = null;
                  }
                }
              }
            }
          }
          const actualDxA = Math.abs(a.x - prevAx);
          const actualDxB = Math.abs(b.x - prevBx);
          if (bothSurface && iter >= 18 && iter < 68 && (actualDxA < 1e-4 || actualDxB < 1e-4)) {
            const climbCap = Math.max(0.82, 4.5 * moveDt);
            const climbOrder = actualDxA < 1e-4 ? [a, b] : [b, a];
            for (const cand of climbOrder) {
              if (!cand._needsGlassZLock || cand.caste === CASTE.QUEEN) continue;
              const other = cand === a ? b : a;
              if (other.y < cand.y - 0.15) continue;
              let dy = -Math.min(pen, 0.25);
              if (cand._stepStart) {
                const minY = cand._stepStart.y - climbCap;
                if (cand.y + dy < minY) dy = minY - cand.y;
              }
              if (dy < -1e-4 && moveAntXYIfClear(cand, world, 0, dy)) {
                movedXY.add(cand);
                spheresByIdx[cand === a ? i : j] = null;
                break;
              }
            }
          }
        }
        syncAntBucket(i);
        syncAntBucket(j);
      }
    }

    if (world) {
      for (let idx = 0; idx < ants.length; idx++) {
        if (!active[idx] && !nextActive[idx]) continue;
        const ant = ants[idx];
        const sync = ant._frameSync;
        if (!sync) continue;
        const curSf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
        if (sync.surfacePlane !== curSf) continue;
        const zMoved = Math.abs((ant.z ?? 0) - sync.z);
        const movedDist = Math.hypot(ant.x - sync.x, ant.y - sync.y, (ant.z ?? 0) - sync.z);
        const curZ = clamp(ant.z ?? 0, -4.4, 4.4);
        const pushedOutOfFillet =
          curSf === 0 &&
          (ant.turnProgress ?? -1) < 0 &&
          zMoved > 0.8 &&
          Math.abs(ant.nz || 0) > 0.15 &&
          Math.abs(curZ) < 3.25;
        if (movedDist > 2.2 || pushedOutOfFillet) {
          const synced = syncAntFrameOnManifold(ant, world, solidObjects);
          spheresByIdx[idx] = null;
          if (synced) {
            nextActive[idx] = 1;
            if (iter < iterations - 1) anyOverlap = true;
          }
        }
      }
    }

    if (!anyOverlap) break;
    const tmpActive = active;
    active = nextActive;
    nextActive = tmpActive;
  }

  // Smoothly reseat any surface ants whose X moved during collision resolution
  if (world) {
    for (const ant of movedXY) {
      reseatSurfaceAntY(ant, world, solidObjects, dishBox, ants);
      // Re-verify center soil clearance
      if (world.isSolidMM(ant.x, ant.y) && colony._nudgeToNearestAir) {
        colony._nudgeToNearestAir(ant, world);
      }
    }
  }

  for (const ant of ants) {
    if ((ant.surfacePlane || 0) !== 0 || isAntZLocked(ant, lockSurfacePlaneZ)) {
      continue;
    }
    const isQueen = ant.caste === CASTE.QUEEN;
    const isStationary =
      (ant.speed || 0) < 0.25 ||
      ant.state === ANT_STATE.REST ||
      ant.state === ANT_STATE.TROPHALLAXIS ||
      (ant.pauseTimer || 0) > 0;
    if (!isStationary) continue;
    const initZ = initZById.get(ant.id);
    const zThresh = isQueen ? 0.015 : 0.08;
    if (initZ !== undefined && Math.abs((ant.z ?? 0) - initZ) > zThresh) {
      if (!Number.isFinite(ant.targetZ) || (ant.targetZ - ant.z) * (ant.z - initZ) < 0) {
        ant.targetZ = ant.z;
        if (!isQueen) {
          ant._avoidZLockTimer = Math.max(ant._avoidZLockTimer || 0, 0.65);
        }
      }
    }
  }
}
