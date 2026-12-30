import { WORLD, SOIL, CASTE, BROOD_STAGE, FOOD_TYPE, ANT_STATE, CARRY, SIM_DEFAULTS } from '../config.mjs';
import { BIO, FOOD_PRESETS, DAY_SEC, thermalScale } from './biology.mjs';
import { getFoodDimensionsMM } from '../../public/js/food-visuals.js';
import {
  getFoodZ as getSharedFoodZ,
  getFoodZLimits,
  getBroodZ,
  getCorpseZ,
  getAntBodyRadiusZ,
  getAntBodySpheres,
  getAntMouthPos,
  getAntGasterSoilProbes,
  isAntGasterSoilBlocked,
  computeGasterSoilPushInfo,
  syncAntFrameOnManifold,
  getFoodBounds,
  getCorpseBounds,
  getWaterDishBox,
  getWaterDishClimbProfile,
  sampleWaterDishProfile,
  projectOntoWaterDishProfile,
  collectSolidObjects,
  getClimbableSurfaceYAt,
  getAntClimbableStandY,
  wouldAntOverlapAt,
  getMinNonOverlappingZGap,
  hasSolidObjectFootSupport,
  computeObstacleAvoidanceZ,
  clampStepAgainstObstacles,
  isStepPoseBlocked,
  isZPathClear,
  foodPiecesOverlap,
  hasAllSpheresClearOfSoil,
  antOverlapsObject,
  antsOverlap,
  antOverlapsWaterDish,
  sphereSphereOverlap,
  sphereEllipsoidOverlap,
  ellipsoidEllipsoidOverlap,
  computeFoodSupportAt,
  evaluateFoodStability,
  settleFoodGrainOnPile,
  resolveFoodCollisions,
  resolveFallingObjectAgainstAnts,
  resolvePhysicalCollisions,
  createFoodXBuckets,
  insertFoodXBucket,
  queryFoodXBuckets,
  getSolidObjectsInXRange,
  captureFoodEquil,
  matchesFoodEquil,
} from './collision.mjs';
import { getWorldSDF, GLASS_STAND_Z } from './world-sdf.mjs';
import {
  orthonormalizeFrame,
  rotateVecFromTo,
  steerForwardToward,
  legacyPoseToFrame,
  ensureAntFrame,
  getAntFrameReadOnly,
  hasValidSyncedFrame,
  stampFrameSync,
} from './frame3d.mjs';
import {
  getAntSensoryProfile,
  perceiveNearbyAnts,
  computeGlassPlaneAvoidance,
  chooseBestGlassPane,
  computeSensoryYieldCue,
} from './sensing.mjs';

const WORKER_FOOT_MM = 0.80;
const QUEEN_FOOT_MM = 0.95;
const QUEEN_FORWARD_Z = 2.45;
const QUEEN_Z_LIMIT = 3.0;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function turnEase(tp) {
  const c = clamp(tp, 0, 1);
  return 0.70 * c + 0.30 * (c * c * (3 - 2 * c));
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

function dist(x0, y0, x1, y1) {
  return Math.hypot(x1 - x0, y1 - y0);
}

export class Colony {
  constructor() {
    this.ants = [];
    this.brood = [];
    this.food = [];
    this.corpses = [];
    this.digTips = [];
    this.events = [];
    this.stats = {
      totalEggsLaid: 0,
      totalWorkersHatched: 0,
      totalDeaths: 0,
      starvationDeaths: 0,
      dehydrationDeaths: 0,
      oldAgeDeaths: 0,
      lastFedWallMs: null,
      lastWateredWallMs: null,
      pelletsExcavated: 0,
      seedsStored: 0,
      breadMilled: 0,
      chaffCleared: 0,
      trophallaxisCount: 0,
      corpsesMoved: 0,
      refuseCleared: 0,
      broodRelocated: 0,
      cannibalizedBrood: 0,
      antennationCount: 0,
      allogroomCount: 0,
      queenTendCount: 0,
      broodGroomCount: 0,
      trailRecruits: 0,
    };

    this._nextAntId = 1;
    this._nextBroodId = 1;
    this._nextFoodId = 1;
    this._nextCorpseId = 1;
    this._nextTipId = 1;
    this._nextEventId = 1;
    this._queenEggTimer = 0;
    this._colonyCheckAccum = 0;
    this._starveLogCooldown = 0;
    this._lastLightMode = 'auto';
    this._lastPatrolReturnAgeSec = 0;
    this._lastLightExposeAgeSec = 9999;
    this._simClockSec = 0;
    this._lastNavRepairSimSec = -100;
    this._foodSettleSig = new Map();
  }

  logEvent(category, message, wallMs = Date.now()) {
    this.events.push({
      id: this._nextEventId++,
      wallMs,
      category,
      message,
    });
    if (this.events.length > SIM_DEFAULTS.EVENT_LOG_MAX) {
      this.events.shift();
    }
  }

  initStarterColony(world, rng, wallMs = Date.now()) {
    this._lastWorld = world;
    this.ants = [];
    this.brood = [];
    this.food = [];
    this.corpses = [];
    this.digTips = [];
    this.events = [];
    this._nextAntId = 1;
    this._nextBroodId = 1;
    this._nextFoodId = 1;
    this._nextCorpseId = 1;
    this._nextTipId = 1;
    this._nextEventId = 1;
    this._queenEggTimer = BIO.QUEEN_EGG_INTERVAL_SEC * 0.5;
    this._lastPatrolReturnAgeSec = 0;
    this._lastLightExposeAgeSec = 9999;
    this._foodSettleSig = new Map();
    this.stats = {
      totalEggsLaid: 0,
      totalWorkersHatched: 14,
      totalDeaths: 0,
      starvationDeaths: 0,
      dehydrationDeaths: 0,
      oldAgeDeaths: 0,
      lastFedWallMs: wallMs,
      lastWateredWallMs: wallMs,
      pelletsExcavated: 0,
      seedsStored: 0,
      breadMilled: 0,
      chaffCleared: 0,
      trophallaxisCount: 0,
      corpsesMoved: 0,
      refuseCleared: 0,
      broodRelocated: 0,
      cannibalizedBrood: 0,
      antennationCount: 0,
      allogroomCount: 0,
      queenTendCount: 0,
      broodGroomCount: 0,
      trailRecruits: 0,
    };

    this._ensureNodeLinks(world);

    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);

    // 1. Founding Queen introduced on the top surface near the founding spot
    const qx = clamp(entX + rng.range(-12, 12), WORLD.WALL_MARGIN_MM + 10, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 10);
    this.ants.push(
      this._createAnt(
        CASTE.QUEEN,
        qx,
        world.getSurfaceYMM(qx) - QUEEN_FOOT_MM,
        rng.chance(0.5) ? 0 : Math.PI,
        rng.range(160 * DAY_SEC, 320 * DAY_SEC),
        rng,
        {
          energy: 0.92,
          cropCarbs: 0.6,
          cropProtein: 0.72,
          hydration: 0.88,
          state: ANT_STATE.REST,
          homeChamberId: null,
        }
      )
    );

    // 2. 14 founding Workers placed on top surface sand: 4 excavators, 6 resting, 1 queen attendant, 3 foragers
    for (let i = 0; i < 14; i++) {
      const isAttendant = i === 10;
      const isExcavator = i < 4;
      const isResting = i >= 4 && i < 10;
      const fx = isAttendant
        ? clamp(qx + rng.range(-3.6, 3.6), WORLD.WALL_MARGIN_MM + 6, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 6)
        : clamp(
            entX + rng.range(-36, 36),
            WORLD.WALL_MARGIN_MM + 6,
            WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 6
          );
      const fy = world.getSurfaceYMM(fx) - WORKER_FOOT_MM;
      const worker = this._createAnt(
        CASTE.WORKER,
        fx,
        fy,
        rng.chance(0.5) ? 0 : Math.PI,
        isAttendant ? rng.range(8 * DAY_SEC, 20 * DAY_SEC) : rng.range(20 * DAY_SEC, 72 * DAY_SEC),
        rng,
        {
          energy: rng.range(0.8, 0.92),
          cropCarbs: rng.range(0.42, 0.65),
          cropProtein: rng.range(0.25, 0.48),
          hydration: rng.range(0.8, 0.92),
          state: isAttendant
            ? ANT_STATE.NURSE
            : isExcavator
            ? ANT_STATE.EXCAVATE_SEEK
            : isResting
            ? ANT_STATE.REST
            : ANT_STATE.FORAGE,
          homeChamberId: null,
        }
      );
      this.ants.push(worker);
    }

    // 3. Single initial surface founding digTip breaking ground downward
    this.digTips = [
      {
        id: this._nextTipId++,
        mode: 'tunnel',
        isEntranceShaft: true,
        x: entX,
        y: entY + 0.6,
        angle: Math.PI * 0.5 + rng.range(-0.16, 0.16),
        dugSteps: 0,
        branchLenMM: 0,
        targetLenMM: rng.range(48, 62),
        chamberType: 'royal',
        chamberRx: 15.0,
        chamberRy: 6.2,
        makeChamber: true,
        chamberDone: false,
        sideGranarySpawned: false,
        parentNodeId: 'surface_entry',
        lastNodeX: entX,
        lastNodeY: entY - 0.8,
      },
    ];

    this.logEvent(
      'colony',
      'A queen and 14 founding Pogonomyrmex barbatus workers have been introduced onto fresh soil and are breaking ground.',
      wallMs
    );
    resolvePhysicalCollisions(this, world, 0.1, { iterations: 12, allowTeleportRepair: true });
  }

  _ensureNodeLinks(world) {
    if (!world.shaftNodes || world.shaftNodes.length === 0) return;
    // Assign sequential parentId links for starter shaft if absent
    for (let i = 0; i < world.shaftNodes.length; i++) {
      const n = world.shaftNodes[i];
      if (n.parentId === undefined) {
        if (i === 0) n.parentId = null;
        else if (n.id === 'spur_base') n.parentId = 'junction_deep';
        else n.parentId = world.shaftNodes[i - 1].id;
      }
    }
    // Also ensure each chamber has a node attached
    for (const ch of world.chambers) {
      const nodeId = `node_${ch.id}`;
      if (!world.shaftNodes.find((n) => n.id === nodeId)) {
        const nearest = this._nearestNode(world, ch.x, ch.y, (n) => n.id !== 'surface_entry');
        world.shaftNodes.push({
          id: nodeId,
          x: ch.x,
          y: ch.y + ch.ry * 0.2,
          parentId: nearest ? nearest.id : 'surface_entry',
        });
      }
    }
  }

  _createAnt(caste, x, y, angle, ageSec, rng, opts = {}) {
    const isQueen = caste === CASTE.QUEEN;
    const id = this._nextAntId++;
    return {
      id,
      caste,
      x,
      y,
      angle: wrapAngle(angle),
      headAngle: wrapAngle(angle),
      gasterAngle: wrapAngle(angle),
      speed: 0,
      legPhase: rng.range(0, Math.PI * 2),
      ageSec,
      maxAgeSec: isQueen
        ? rng.range(BIO.QUEEN_MIN_LIFESPAN_SEC, BIO.QUEEN_MAX_LIFESPAN_SEC)
        : rng.range(BIO.WORKER_MIN_LIFESPAN_SEC, BIO.WORKER_MAX_LIFESPAN_SEC),
      energy: opts.energy ?? 0.85,
      cropCarbs: opts.cropCarbs ?? 0.3,
      cropProtein: opts.cropProtein ?? 0.2,
      hydration: opts.hydration ?? 0.85,
      state: opts.state ?? ANT_STATE.REST,
      stateTimer: rng.range(2, 12),
      targetX: x,
      targetY: y,
      carrying: CARRY.NONE,
      carryingMeta: 0,
      carryingId: null,
      partnerId: null,
      stuckTimer: 0,
      lastX: x,
      lastY: y,
      digBranchId: null,
      digTargetX: null,
      digTargetY: null,
      homeChamberId: opts.homeChamberId ?? null,
      waypointIds: null,
      detourPoints: null,
      facingLeft: Math.cos(wrapAngle(angle)) < 0,
      lastPheromoneTime: 0,
      turnProgress: -1,
      turnDuration: isQueen ? 1.55 : 0.92,
      turnFromAngle: wrapAngle(angle),
      turnToAngle: wrapAngle(angle),
      turnFromFacingLeft: Math.cos(wrapAngle(angle)) < 0,
      turnToFacingLeft: Math.cos(wrapAngle(angle)) < 0,
      turnArcScale: 1.0,
      turnRadius: isQueen ? 2.2 : 2.0,
      turnFwdRadius: isQueen ? 2.2 : 2.0,
      turnOnSurface: false,
      turnSurfacePlane: 0,
      turnStartZ: 0,
      turnEndZ: 0,
      turnFlipped: false,
      turnDir: -1,
      speedJitter: isQueen ? 1.0 : rng.range(0.90, 1.12),
      paceFactor: 1.0,
      paceTarget: isQueen ? 1.0 : rng.range(0.60, 1.24),
      paceTimer: rng.range(1.2, 3.0),
      pacePhase: rng.range(0, Math.PI * 2),
      burstTimer: rng.range(1.4, 3.2),
      pauseTimer: 0,
      pauseKind: 0,
      groomCooldown: rng.range(8, 22),
      greetCooldown: 0,
      facingFlipCooldown: 0,
      surfacePlane: 0,
      surfaceHoldTimer: 0,
      preferredWall: id % 3 === 0 ? -1 : 1,
      z: isQueen ? rng.range(1.8, 2.8) : rng.range(-2.2, 2.2),
      targetZ: isQueen ? QUEEN_FORWARD_Z : 0,
      alarmTimer: 0,
      digAffinity: isQueen ? 0 : Math.pow(rng.next(), 2.2),
      forageAffinity: isQueen ? 0 : rng.range(0.25, 1.0),
      forageStimulus: 0,
      memoryFoodX: null,
      memoryFoodStrength: 0,
      broodTargetChamberId: null,
      patrolPhase: 0,
      queenContactAgeSec: isQueen ? 0 : rng.range(60, 300),
      allogroomCooldown: rng.range(10, 26),
      queenTendCooldown: rng.range(4, 12),
      _trophRole: 0,
      _trophDuration: 0,
      _trophProgress: 0,
      _trophRemCarbs: 0,
      _trophRemProtein: 0,
      _trophRemWater: 0,
      _trophKind: 1,
      _trophCooldown: 0,
      _approachQueenFeed: false,
      _approachQueenZ: null,
      _trailFollowDir: 0,
      _trailSearchTimer: 0,
      _trailEndSearchX: null,
      _layFoodTrail: false,
      _relocateFoodId: null,
      _millSeedId: null,
      _millProgress: 0,
    };
  }

  _keepClearOfWaterDishX(x, world, padMM = 2.4) {
    const dish = world?.waterDish;
    if (dish && Math.abs(x - dish.x) <= dish.widthMM * 0.5 + padMM) {
      const margin = WORLD.WALL_MARGIN_MM + 4;
      const clearance = dish.widthMM * 0.5 + padMM + 0.4;
      let side = x < dish.x ? -1 : 1;
      if (dish.x - clearance < margin) side = 1;
      else if (dish.x + clearance > WORLD.WIDTH_MM - margin) side = -1;
      return clamp(dish.x + side * clearance, margin, WORLD.WIDTH_MM - margin);
    }
    return clamp(x, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
  }

  _isSolidFoodType(type) {
    return (
      type === FOOD_TYPE.SEEDS ||
      type === FOOD_TYPE.PROTEIN ||
      type === FOOD_TYPE.BREAD ||
      type === FOOD_TYPE.CHAFF
    );
  }

  _isEdibleFoodType(type) {
    return (
      type === FOOD_TYPE.SEEDS ||
      type === FOOD_TYPE.PROTEIN ||
      type === FOOD_TYPE.HONEY ||
      type === FOOD_TYPE.BREAD
    );
  }

  _isFoodCarry(carry) {
    return (
      carry === CARRY.SEED ||
      carry === CARRY.PROTEIN ||
      carry === CARRY.BREAD ||
      carry === CARRY.CHAFF
    );
  }

  _isEdibleFoodCarry(carry) {
    return carry === CARRY.SEED || carry === CARRY.PROTEIN || carry === CARRY.BREAD;
  }

  _foodTypeToCarry(type) {
    if (type === FOOD_TYPE.SEEDS) return CARRY.SEED;
    if (type === FOOD_TYPE.PROTEIN) return CARRY.PROTEIN;
    if (type === FOOD_TYPE.BREAD) return CARRY.BREAD;
    if (type === FOOD_TYPE.CHAFF) return CARRY.CHAFF;
    return CARRY.NONE;
  }

  _carryToFoodType(carry) {
    if (carry === CARRY.SEED) return FOOD_TYPE.SEEDS;
    if (carry === CARRY.PROTEIN) return FOOD_TYPE.PROTEIN;
    if (carry === CARRY.BREAD) return FOOD_TYPE.BREAD;
    if (carry === CARRY.CHAFF) return FOOD_TYPE.CHAFF;
    return null;
  }

  _foodCarryMeta(type) {
    if (type === FOOD_TYPE.SEEDS) return 1;
    if (type === FOOD_TYPE.PROTEIN) return 2;
    if (type === FOOD_TYPE.BREAD) return 3;
    if (type === FOOD_TYPE.CHAFF) return 4;
    return 0;
  }

  _isRefuseFood(f) {
    return Boolean(
      f &&
        f.portable &&
        !f.onMidden &&
        (f.spoiled || f.type === FOOD_TYPE.CHAFF)
    );
  }

  _foodRestOffsetMM(type) {
    if (type === FOOD_TYPE.SEEDS) return 0.56;
    if (type === FOOD_TYPE.PROTEIN) return 0.60;
    if (type === FOOD_TYPE.BREAD) return 0.48;
    if (type === FOOD_TYPE.CHAFF) return 0.24;
    return 0.80;
  }

  _getFoodZ(f) {
    return getSharedFoodZ(f);
  }

  _getMandibleDropX(ant, world, minX, maxX, avoidDish = false) {
    const cosA = Math.cos(ant.angle || 0);
    const reachList = [2.70, 2.35, 1.95, 1.45, 0.90];
    for (const r of reachList) {
      const rawX = clamp(ant.x + cosA * r, minX, maxX);
      const candX = avoidDish && world ? this._keepClearOfWaterDishX(rawX, world, 2.2) : rawX;
      if (!world || !world.isSolidMM(candX, ant.y)) {
        return candX;
      }
    }
    const fb = clamp(ant.x, minX, maxX);
    return avoidDish && world ? this._keepClearOfWaterDishX(fb, world, 2.2) : fb;
  }

  _getFoodReleasePose(ant, food, world = this._lastWorld) {
    const isQueen = ant?.caste === CASTE.QUEEN;
    const s = isQueen ? 4.45 : 2.75;
    const fr = getAntFrameReadOnly(ant);
    const dims = getFoodDimensionsMM(food?.type || FOOD_TYPE.SEEDS, food?.id ?? 0, food?.mass ?? 1, food?.maxMass ?? 1);
    const thoraxY = isQueen ? 0.1265 : 0;
    const hX0 = isQueen ? 0.18 : 0.15;
    const hY0 = isQueen ? 0.03 : 0.01;
    const hRx = isQueen ? 0.225 : 0.21;
    const hRy = isQueen ? 0.228 : 0.205;
    const cranTilt = isQueen ? -0.40 : -0.34;
    const cLocalX = Math.max(hRx * 1.24, hRx * 0.98 + (dims.rx / s) * 0.92);
    const cLocalY = -hRy * 0.56;
    const cosT = Math.cos(cranTilt);
    const sinT = Math.sin(cranTilt);
    const px = hX0 + cLocalX * cosT - cLocalY * sinT;
    const py = hY0 + cLocalX * sinT + cLocalY * cosT;
    const carryBend = clamp((Number.isFinite(ant?.headPitch) ? ant.headPitch : 0) - 0.24, -0.62, 0.62);
    const cosB = Math.cos(-carryBend);
    const sinB = Math.sin(-carryBend);
    const lx = s * (0.34 + px * cosB - py * sinB);
    const ly = s * (0.07 + thoraxY + px * sinB + py * cosB);
    const restOff = this._foodRestOffsetMM(food?.type);
    const storedSeatShift = dims.ry + 0.08 - restOff;
    const unstoredSeatShift = dims.ry - 0.04 - restOff;
    const x = ant.x + lx * fr.fx + ly * fr.nx;
    let cy = ant.y + lx * fr.fy + ly * fr.ny;
    const z = (ant.z ?? 0) + lx * fr.fz + ly * fr.nz;
    if (world) {
      const surfY = world.getSurfaceYMM(x);
      const undergroundRelease = ant.y > surfY + 2.5;
      const useClosedSurface = !food?.stored && !world.isOpenShaftMouthAt(x) && !undergroundRelease;
      const floorY = useClosedSurface
        ? surfY
        : world.findFloorYMM(x, ant.y, 12.0) ?? world.findFloorYMM(ant.x, ant.y, 12.0);
      if (floorY !== null) {
        const activeSeatShift = food?.stored || undergroundRelease ? storedSeatShift : unstoredSeatShift;
        const floorCy = floorY - restOff - activeSeatShift;
        if (cy > floorCy) cy = floorCy;
      }
    }
    return {
      x,
      cy,
      z,
      dims,
      restOff,
      storedSimY: cy + storedSeatShift,
      unstoredSimY: cy + unstoredSeatShift,
    };
  }

  _collectLocalFoodBounds(excludeFoodId, centerX, radiusMM = 5.5) {
    const out = [];
    for (const o of this.food) {
      if (
        o.id === excludeFoodId ||
        o.carriedBy !== null ||
        o.type === FOOD_TYPE.WATER ||
        (o.mass ?? 0) <= 0.01 ||
        Math.abs(o.x - centerX) > radiusMM
      ) {
        continue;
      }
      const ob = getFoodBounds(o);
      if (ob) out.push(ob);
    }
    return out;
  }

  _applyGravityRelease(ant, f, releasePose, placeX, placeZ, targetSup, world, opts = {}) {
    const maxHorizDrift = opts.maxHorizontalDrift ?? 2.0;
    const maxZDrift = opts.maxZDrift ?? 0.25;
    const minAllowedCy = releasePose.cy - 0.18;
    const seatShift = f.stored
      ? releasePose.dims.ry + 0.08 - releasePose.restOff
      : releasePose.dims.ry - 0.04 - releasePose.restOff;

    f.carriedBy = null;
    f.x = placeX;
    f.z = placeZ;
    f._noRiseCy = minAllowedCy;
    f._noRiseTicks = 6;

    if (!targetSup) {
      const releaseSimY = f.stored ? releasePose.storedSimY : releasePose.unstoredSimY;
      const floorY = world ? world.findFloorYMM(placeX, ant.y, 12.0) : null;
      f.y = floorY !== null ? Math.min(releaseSimY, floorY - releasePose.restOff) : releaseSimY;
      f._falling = undefined;
      f._vy = undefined;
      return;
    }

    const dropDistMM = targetSup.cy - releasePose.cy;
    if (dropDistMM > 0.45) {
      const headSp = getAntBodySpheres(ant)[0];
      let startCy = releasePose.cy;
      const maxStepCy = Math.min(targetSup.cy, releasePose.cy + 0.55);
      while (startCy < maxStepCy - 1e-4) {
        const hit = sphereEllipsoidOverlap(
          headSp,
          {
            x: placeX,
            y: startCy,
            z: placeZ,
            rx: releasePose.dims.rx,
            ry: releasePose.dims.ry,
            rz: releasePose.dims.rz,
          },
          0.02
        );
        if (!hit) break;
        startCy = Math.min(maxStepCy, startCy + 0.15);
      }
      const startSimY = startCy + seatShift;
      const testItem = { ...f, x: placeX, y: startSimY, z: placeZ, carriedBy: null };
      const overlapsFood = this.food.some(
        (o) =>
          o.id !== f.id &&
          o.carriedBy === null &&
          o.type !== FOOD_TYPE.WATER &&
          (o.mass ?? 0) > 0.01 &&
          foodPiecesOverlap(testItem, o, 0.01)
      );
      if (world && !world.isSolidMM(placeX, startSimY) && startSimY < targetSup.simY - 0.04 && !overlapsFood) {
        f.y = startSimY;
        f._falling = true;
        f._vy = 0;
        return;
      }
    }

    f.y = targetSup.simY;
    f._falling = undefined;
    f._vy = undefined;
    const needsSettle =
      targetSup.supportedBy !== null ||
      this.food.some(
        (o) =>
          o.id !== f.id &&
          o.carriedBy === null &&
          o.type !== FOOD_TYPE.WATER &&
          (o.mass ?? 0) > 0.01 &&
          foodPiecesOverlap(f, o, 0.01)
      );
    if (needsSettle) {
      resolveFoodCollisions(this, world, {
        settleIds: new Set([f.id]),
        maxRollSteps: 8,
        maxHorizontalDrift: maxHorizDrift,
        maxZDrift,
        maxRiseCy: minAllowedCy,
      });
    }
  }

  _placeReleasedFood(ant, f, world, opts = {}) {
    const onSurface = Boolean(opts.onSurface);
    const minX = WORLD.WALL_MARGIN_MM + 2;
    const maxX = WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2;
    const rawDropX = opts.dropX ?? this._getMandibleDropX(ant, world, minX, maxX, onSurface);
    const dropX = clamp(rawDropX, minX, maxX);
    const releasePose = this._getFoodReleasePose(ant, f, world);
    const zLim = getFoodZLimits(f);
    const dropZ = clamp(ant.z ?? releasePose.z, zLim.minZ, zLim.maxZ);
    const minAllowedCy = releasePose.cy - 0.18;
    const dishBox = world ? getWaterDishBox(world) : null;
    const localExisting = this._collectLocalFoodBounds(f.id, (dropX + ant.x) * 0.5, 7.5);

    const zCands = [];
    for (const off of [0, -0.25, 0.25, -0.5, 0.5, -1.0, 1.0, -1.5, 1.5]) {
      const cz = clamp(dropZ + off, zLim.minZ, zLim.maxZ);
      if (!zCands.some((v) => Math.abs(v - cz) < 0.05)) zCands.push(cz);
    }

    const toAnt = Math.sign(ant.x - dropX) || 1;
    const rawXCands = [
      dropX,
      dropX + 0.5 * toAnt,
      dropX - 0.5 * toAnt,
      dropX + 1.0 * toAnt,
      dropX - 1.0 * toAnt,
      dropX + 1.5 * toAnt,
      dropX - 1.5 * toAnt,
      dropX + 2.0 * toAnt,
      dropX + 2.5 * toAnt,
      ant.x,
      ant.x + 0.5 * toAnt,
      ant.x - 0.5 * toAnt,
      ant.x + 1.0 * toAnt,
    ];
    const xCands = [];
    for (const rx of rawXCands) {
      const clampedX = clamp(rx, minX, maxX);
      if (Math.abs(clampedX - ant.x) > 3.0) continue;
      const cx = onSurface && world ? this._keepClearOfWaterDishX(clampedX, world, 2.2) : clampedX;
      if (!xCands.some((v) => Math.abs(v - cx) < 0.15)) xCands.push(cx);
    }

    let chosenX = dropX;
    let chosenZ = dropZ;
    let chosenSup = null;
    for (const cx of xCands) {
      const forceSurf = onSurface && (!world || !world.isOpenShaftMouthAt(cx));
      const refY = forceSurf ? world.getSurfaceYMM(cx) : ant.y;
      const ceilY = !world || forceSurf ? null : world.findCeilingYMM(cx, ant.y, 12);
      for (const cz of zCands) {
        const probe = { ...f, x: cx, y: refY - releasePose.restOff, z: cz, carriedBy: null };
        const pBounds = getFoodBounds(probe);
        if (!pBounds) continue;
        const sup = computeFoodSupportAt(
          probe,
          pBounds,
          cx,
          cz,
          refY,
          ceilY,
          localExisting,
          world,
          dishBox,
          { forceSurfaceFloor: forceSurf }
        );
        if (sup && sup.cy >= minAllowedCy) {
          chosenX = cx;
          chosenZ = cz;
          chosenSup = sup;
          break;
        }
      }
      if (chosenSup) break;
    }

    if (chosenSup) {
      this._applyGravityRelease(ant, f, releasePose, chosenX, chosenZ, chosenSup, world, {
        maxHorizontalDrift: opts.maxHorizontalDrift ?? 2.0,
        maxZDrift: opts.maxZDrift ?? 0.25,
      });
      return;
    }

    const releaseSimY = f.stored ? releasePose.storedSimY : releasePose.unstoredSimY;
    const fbFloorY = onSurface && world
      ? world.getSurfaceYMM(dropX)
      : world
      ? world.findFloorYMM(dropX, ant.y, 12)
      : null;
    f.carriedBy = null;
    f.x = dropX;
    f.z = dropZ;
    f._noRiseCy = minAllowedCy;
    f._noRiseTicks = 6;
    f.y = fbFloorY !== null ? Math.min(releaseSimY, fbFloorY - releasePose.restOff) : releaseSimY;
    if (world && world.isSolidMM(f.x, f.y)) {
      f.x = ant.x;
      const antFloorY = world.findFloorYMM(ant.x, ant.y, 12);
      f.y =
        antFloorY !== null && !world.isSolidMM(ant.x, antFloorY - releasePose.restOff)
          ? Math.min(releaseSimY, antFloorY - releasePose.restOff)
          : ant.y;
    }
    f._falling = undefined;
    f._vy = undefined;
  }

  _standXForSpot(world, spotX, floorY, chamber) {
    const dirToCenter = Math.sign(chamber.x - spotX) || 1;
    const minX = chamber.x - chamber.rx * 0.72;
    const maxX = chamber.x + chamber.rx * 0.72;
    const yCheck = floorY - WORKER_FOOT_MM;
    for (const off of [2.2, 1.8, 1.2]) {
      for (const s of [dirToCenter, -dirToCenter]) {
        const cand = clamp(spotX + s * off, minX, maxX);
        if (!world.isSolidMM(cand, yCheck) && Math.abs(cand - spotX) >= 0.8) {
          return cand;
        }
      }
    }
    return clamp(spotX, minX, maxX);
  }

  _getChamberStandPoseForSpot(ant, world, spot, chamber, solidObjects = null) {
    const solids = solidObjects || this._stepSolidObjects || collectSolidObjects(this);
    const standZ = Number.isFinite(spot.z) ? spot.z : clamp(ant?.z ?? 1.75, -2.4, 2.6);
    const minX = chamber.x - chamber.rx * 0.72;
    const maxX = chamber.x + chamber.rx * 0.72;
    const dirToCenter = Math.sign(chamber.x - spot.x) || 1;

    const evalCand = (candX) => {
      const candFloorY = world.getChamberFloorYMM(chamber, candX);
      const candCeilY = world.findCeilingYMM(candX, candFloorY - 0.6, 14) ?? (chamber.y - chamber.ry);
      const candStandY = ant
        ? getAntClimbableStandY(ant, candX, standZ, candFloorY, solids, world)
        : candFloorY - WORKER_FOOT_MM;
      if (world.isSolidMM(candX, candStandY) || candStandY < candCeilY + WORKER_FOOT_MM) {
        return null;
      }
      return { x: candX, y: candStandY, z: standZ };
    };

    const candidates = [];
    for (const off of [2.2, 1.8, 1.4, 1.0, 0.5]) {
      for (const s of [dirToCenter, -dirToCenter]) {
        const candX = clamp(spot.x + s * off, minX, maxX);
        const res = evalCand(candX);
        if (res) candidates.push(res);
      }
    }
    const selfRes = evalCand(clamp(spot.x, minX, maxX));
    if (selfRes) candidates.push(selfRes);

    // Prefer standing >= 0.85 mm away on top of the pile at or above spot.y
    const preferred = candidates.find((c) => Math.abs(c.x - spot.x) >= 0.85 && c.y <= spot.y + 0.08);
    if (preferred) return preferred;
    // Fallback 1: any clear spot at or above spot.y (e.g. directly atop the mound)
    const elevated = candidates.find((c) => c.y <= spot.y + 0.08);
    if (elevated) return elevated;
    // Fallback 2: highest clear candidate
    if (candidates.length > 0) {
      let best = candidates[0];
      for (let i = 1; i < candidates.length; i++) {
        if (candidates[i].y < best.y) best = candidates[i];
      }
      return best;
    }
    return {
      x: this._standXForSpot(world, spot.x, spot.floorY, chamber),
      y: spot.floorY - WORKER_FOOT_MM,
      z: standZ,
    };
  }

  _isClearChamberFloorSpot(world, x, y) {
    return (
      !world.isSolidMM(x, y) &&
      !world.isSolidMM(x, y - 1.2) &&
      !world.isSolidMM(x, y - 2.4) &&
      !world.isSolidMM(x - 1.2, y - 0.4) &&
      !world.isSolidMM(x + 1.2, y - 0.4)
    );
  }

  _getQueenHorizontalSpan(queen) {
    if (!queen) return null;
    const pts = this.getAntSegmentPoints(queen);
    let minX = Math.min(queen.x - 1.5, pts.headX - 1.1, pts.gasterX - 1.8);
    let maxX = Math.max(queen.x + 1.5, pts.headX + 1.1, pts.gasterX + 1.8);
    for (const p of pts.gasterProbes || []) {
      minX = Math.min(minX, p.x - 1.0);
      maxX = Math.max(maxX, p.x + 1.0);
    }
    return { minX, maxX };
  }

  _findChamberStorageSpot(world, chamber, type, rng = null, excludeFoodId = null, preferX = null) {
    const restOff = this._foodRestOffsetMM(type);
    const minX = chamber.x - chamber.rx * 0.68;
    const maxX = chamber.x + chamber.rx * 0.68;
    const queen = this.getQueen();
    const queenInChamber =
      queen && dist(queen.x, queen.y, chamber.x, chamber.y) <= chamber.rx + 2;
    const qSpan = queenInChamber ? this._getQueenHorizontalSpan(queen) : null;
    const dishBox = getWaterDishBox(world);
    const probeItem = {
      id: excludeFoodId ?? -1,
      type,
      mass: FOOD_PRESETS[type]?.mass ?? 1.0,
      maxMass: FOOD_PRESETS[type]?.mass ?? 1.0,
      stored: true,
    };
    const existingBounds = [];
    for (const f of this.food) {
      if (
        f.id !== excludeFoodId &&
        f.carriedBy === null &&
        f.type !== FOOD_TYPE.WATER &&
        (f.mass ?? 0) > 0.01 &&
        dist(f.x, f.y, chamber.x, chamber.y) <= chamber.rx + 4.0
      ) {
        const b = getFoodBounds(f);
        if (b) existingBounds.push(b);
      }
    }
    const zSlots = [1.75, 1.15, 2.30, 0.45, -0.35, -1.20, -2.05];
    let best = null;
    let bestScore = Infinity;

    for (let cx = minX; cx <= maxX + 0.001; cx += 1.0) {
      const floorY = world.getChamberFloorYMM(chamber, cx);
      const baseY = floorY - restOff;
      if (!this._isClearChamberFloorSpot(world, cx, baseY)) continue;
      const ceilFound = world.findCeilingYMM(cx, baseY, 12);
      const ceilY = ceilFound !== null ? ceilFound : chamber.y - chamber.ry;
      if (floorY - ceilY < 4.0) continue;

      let localCount = 0;
      for (const f of this.food) {
        if (
          f.id !== excludeFoodId &&
          f.stored &&
          f.carriedBy === null &&
          f.type !== FOOD_TYPE.WATER &&
          Math.abs(f.x - cx) < 1.35 &&
          Math.abs(f.y - baseY) < 4.5
        ) {
          localCount++;
        }
      }

      let chosenZ = 1.75;
      let fy = baseY;
      let foundOpen = false;
      let foundStableSup = false;
      let bestStableSupY = -Infinity;
      let bestStableSupZ = 1.75;
      let bestSupY = -Infinity;
      let bestSupZ = 1.75;
      for (const cz of zSlots) {
        const probe = { ...probeItem, x: cx, y: baseY, z: cz };
        const pBounds = getFoodBounds(probe);
        if (!pBounds) continue;
        const sup = computeFoodSupportAt(probe, pBounds, cx, cz, floorY, ceilY, existingBounds, world, dishBox);
        if (!sup) continue;
        if (sup.cy - pBounds.ry < ceilY + 1.8) continue;
        if (sup.supportedBy === null) {
          fy = sup.simY;
          chosenZ = cz;
          foundOpen = true;
          break;
        }
        const stab = evaluateFoodStability(probe, pBounds, sup, existingBounds, world, 0.10);
        if (stab.stable) {
          if (sup.simY > bestStableSupY) {
            bestStableSupY = sup.simY;
            bestStableSupZ = cz;
            foundStableSup = true;
          }
        } else if (sup.simY > bestSupY) {
          bestSupY = sup.simY;
          bestSupZ = cz;
        }
      }
      if (!foundOpen && foundStableSup) {
        fy = bestStableSupY;
        chosenZ = bestStableSupZ;
        foundOpen = true;
      } else if (!foundOpen && bestSupY > -Infinity) {
        fy = bestSupY;
        chosenZ = bestSupZ;
        foundOpen = true;
      }
      if (world.isSolidMM(cx, fy)) fy = baseY;
      if (!foundOpen && localCount === 0) fy = baseY;

      let queenPenalty = 0;
      if (queenInChamber) {
        if (qSpan && cx >= qSpan.minX - 1.8 && cx <= qSpan.maxX + 1.8) {
          const overlap = Math.min(cx - (qSpan.minX - 1.8), (qSpan.maxX + 1.8) - cx);
          queenPenalty += 45.0 + Math.max(0, overlap) * 12.0;
        }
        if (Math.abs(cx - queen.x) < 5.0) {
          queenPenalty += (5.0 - Math.abs(cx - queen.x)) * 5.0;
        }
      }
      const ledgePenalty = floorY < chamber.floorY - 1.2 ? (chamber.floorY - floorY) * 8.0 : 0;
      const narrowFootPenalty =
        world.isSolidMM(cx - 1.4, floorY - WORKER_FOOT_MM) ||
        world.isSolidMM(cx + 1.4, floorY - WORKER_FOOT_MM)
          ? 12.0
          : 0;
      const unstablePenalty = !foundOpen && !foundStableSup ? 18.0 : 0;
      const layerPenalty = Math.max(0, baseY - fy) * 1.4;
      const score =
        localCount * 3.0 +
        layerPenalty +
        unstablePenalty +
        Math.abs(cx - chamber.x) * 0.06 +
        queenPenalty +
        ledgePenalty +
        narrowFootPenalty +
        (preferX !== null ? Math.abs(cx - preferX) * 0.12 : 0) +
        (rng ? rng.range(0, 0.9) : 0);
      if (score < bestScore) {
        bestScore = score;
        best = { x: cx, y: fy, z: chosenZ, floorY };
      }
    }

    if (best) {
      if (rng) {
        const jx = clamp(best.x + rng.range(-0.25, 0.25), minX, maxX);
        if (this._isClearChamberFloorSpot(world, jx, best.y)) {
          const probe = { ...probeItem, x: jx, y: best.y, z: best.z };
          const pBounds = getFoodBounds(probe);
          const jFloorY = world.getChamberFloorYMM(chamber, jx);
          const jCeil = world.findCeilingYMM(jx, jFloorY - restOff, 12) ?? (chamber.y - chamber.ry);
          const jSup = pBounds
            ? computeFoodSupportAt(probe, pBounds, jx, best.z, jFloorY, jCeil, existingBounds, world, dishBox)
            : null;
          if (jSup && Math.abs(jSup.simY - best.y) <= 0.15) {
            best.x = jx;
            best.y = jSup.simY;
          }
        }
      }
      return best;
    }

    // Fallback for tiny/unfinished chambers: closest non-solid floor point to chamber center
    const fbMin = chamber.x - chamber.rx * 0.5;
    const fbMax = chamber.x + chamber.rx * 0.5;
    let fbBest = null;
    let fbDist = Infinity;
    for (let cx = fbMin; cx <= fbMax + 0.001; cx += 0.5) {
      const floorY = world.getChamberFloorYMM(chamber, cx);
      const baseY = floorY - restOff;
      if (world.isSolidMM(cx, baseY)) continue;
      const d = Math.abs(cx - chamber.x);
      if (d < fbDist) {
        fbDist = d;
        fbBest = { x: cx, y: baseY, floorY };
      }
    }
    if (fbBest) return fbBest;

    const floorY = world.getChamberFloorYMM(chamber, chamber.x);
    return { x: chamber.x, y: floorY - restOff, floorY };
  }

  _selectFoodStorageChamber(world, carryType) {
    const chambers = world.chambers || [];
    if (chambers.length === 0) return null;
    if (chambers.length === 1) return chambers[0];

    const countStoredIn = (ch, onlyType = null) => {
      let n = 0;
      for (const f of this.food) {
        if (
          !f.stored ||
          f.carriedBy !== null ||
          f.type === FOOD_TYPE.WATER ||
          f.type === FOOD_TYPE.CHAFF
        ) {
          continue;
        }
        if (onlyType && f.type !== onlyType) continue;
        if (dist(f.x, f.y, ch.x, ch.y) <= ch.rx + 3.0) n++;
      }
      return n;
    };
    const leastCrowded = (list) => {
      let best = list[0];
      let bestN = countStoredIn(best);
      for (let i = 1; i < list.length; i++) {
        const n = countStoredIn(list[i]);
        if (n < bestN) {
          bestN = n;
          best = list[i];
        }
      }
      return best;
    };

    const granaries = chambers.filter((c) => c.type === 'granary');
    const nurseries = chambers.filter((c) => c.type === 'nursery');
    const livings = chambers.filter((c) => c.type === 'living');
    const royals = chambers.filter((c) => c.type === 'royal');

    if (carryType === CARRY.SEED) {
      if (granaries.length > 0) return leastCrowded(granaries);
      if (livings.length > 0) return leastCrowded(livings);
      if (nurseries.length > 0) return leastCrowded(nurseries);
      return royals[0] || chambers[0];
    }

    if (carryType === CARRY.BREAD) {
      const hasLarvae = this.brood.some((b) => b.stage === BROOD_STAGE.LARVA);
      if (hasLarvae && nurseries.length > 0) {
        let bestNursery = nurseries[0];
        let bestBread = countStoredIn(bestNursery, FOOD_TYPE.BREAD);
        for (let i = 1; i < nurseries.length; i++) {
          const b = countStoredIn(nurseries[i], FOOD_TYPE.BREAD);
          if (b < bestBread) {
            bestBread = b;
            bestNursery = nurseries[i];
          }
        }
        if (bestBread < 6) return bestNursery;
      }
      if (granaries.length > 0) return leastCrowded(granaries);
      if (nurseries.length > 0) return leastCrowded(nurseries);
      if (livings.length > 0) return leastCrowded(livings);
      return royals[0] || chambers[0];
    }

    // Protein: keep a small working supply (< 6 pieces) in a nursery when larvae are present;
    // cache surplus protein in granaries rather than crowding the queen's chamber.
    const hasLarvae = this.brood.some((b) => b.stage === BROOD_STAGE.LARVA);
    if (hasLarvae && nurseries.length > 0) {
      let bestNursery = nurseries[0];
      let bestProt = countStoredIn(bestNursery, FOOD_TYPE.PROTEIN);
      for (let i = 1; i < nurseries.length; i++) {
        const p = countStoredIn(nurseries[i], FOOD_TYPE.PROTEIN);
        if (p < bestProt) {
          bestProt = p;
          bestNursery = nurseries[i];
        }
      }
      if (bestProt < 6) return bestNursery;
    }
    if (granaries.length > 0) return leastCrowded(granaries);
    if (nurseries.length > 0) return leastCrowded(nurseries);
    if (livings.length > 0) return leastCrowded(livings);
    return royals[0] || chambers[0];
  }

  _routeReturnFoodToChamber(ant, world, destChamber, rng, queen) {
    ant.state = ANT_STATE.RETURN_FOOD;
    ant._retargetDropCount = 0;
    if (ant.carrying === CARRY.NONE) {
      // Liquid crop (honeydew or water): deliver straight to the queen or royal/nursery chamber
      ant._depositSpotX = null;
      ant._depositSpotZ = null;
      const queenNeeds =
        queen &&
        (queen.energy < 0.82 ||
          queen.cropProtein < 0.72 ||
          (queen.hydration < 0.78 && ant.hydration > queen.hydration + 0.10));
      const royalCh =
        world.chambers.find((c) => c.type === 'royal') ||
        world.chambers.find((c) => c.type === 'nursery') ||
        world.chambers[0] ||
        null;
      if (queen && (queenNeeds || !royalCh)) {
        const feedStatus = this._routeWorkerToFeedQueen(ant, queen, world, rng);
        if (feedStatus !== 'unreachable') {
          ant.stateTimer = 120;
          return;
        }
      }
      ant._approachQueenFeed = false;
      ant._approachQueenZ = null;
      if (royalCh) {
        this._setDestination(ant, royalCh.x, world.getChamberFloorYMM(royalCh, royalCh.x) - WORKER_FOOT_MM, world);
      } else {
        const deepest = this._deepestNode(world);
        if (deepest && deepest.y > world.getNaturalSurfaceYMM(deepest.x) + 10) {
          this._setDestination(ant, deepest.x, deepest.y - 0.8, world);
        } else {
          this._setDestination(ant, world.entranceX, world.getSurfaceYMM(world.entranceX) - 0.8, world);
        }
      }
      ant.stateTimer = 120;
      return;
    }
    ant._approachQueenFeed = false;
    ant._approachQueenZ = null;
    if (destChamber) {
      const foodType = this._carryToFoodType(ant.carrying) || FOOD_TYPE.PROTEIN;
      const spot = this._findChamberStorageSpot(world, destChamber, foodType, rng, ant.carryingId);
      const standPose = this._getChamberStandPoseForSpot(ant, world, spot, destChamber);
      ant._depositSpotX = spot.x;
      ant._depositSpotZ = standPose.z;
      ant._returnChamberId = destChamber.id;
      this._setDestination(ant, standPose.x, standPose.y, world);
      if (ant._pathUnreachable && (world.chambers?.length || 0) > 1) {
        const rank = (c) =>
          c.type === 'granary' ? 0 : c.type === 'living' ? 1 : c.type === 'nursery' ? 2 : 3;
        const fallbacks = world.chambers
          .filter((c) => c.id !== destChamber.id)
          .sort((a, b) => rank(a) - rank(b));
        let foundReachable = false;
        for (const altCh of fallbacks) {
          const altSpot = this._findChamberStorageSpot(world, altCh, foodType, rng, ant.carryingId);
          const altPose = this._getChamberStandPoseForSpot(ant, world, altSpot, altCh);
          this._setDestination(ant, altPose.x, altPose.y, world);
          if (!ant._pathUnreachable) {
            ant._depositSpotX = altSpot.x;
            ant._depositSpotZ = altPose.z;
            ant._returnChamberId = altCh.id;
            foundReachable = true;
            break;
          }
        }
        if (!foundReachable) {
          ant._depositSpotX = spot.x;
          ant._depositSpotZ = standPose.z;
          ant._returnChamberId = destChamber.id;
          this._setDestination(ant, standPose.x, standPose.y, world);
        }
      }
    } else {
      ant._depositSpotX = null;
      ant._depositSpotZ = null;
      ant._returnChamberId = null;
      const deepest = this._deepestNode(world);
      if (deepest && deepest.y > world.getNaturalSurfaceYMM(deepest.x) + 10) {
        this._setDestination(ant, deepest.x, deepest.y - 0.8, world);
      } else if (queen) {
        this._setDestination(ant, queen.x, queen.y, world);
      } else {
        this._setDestination(ant, world.entranceX, world.getSurfaceYMM(world.entranceX) - 0.8, world);
      }
    }
    ant.stateTimer = 120;
  }

  _findRoyalStrayFood(ant, world) {
    const royal = world.chambers.find((c) => c.type === 'royal') || null;
    if (!royal || world.chambers.length <= 1) return null;

    const claimedIds = new Set();
    for (const o of this.ants) {
      if (
        o.id !== ant.id &&
        o.state === ANT_STATE.HARVEST &&
        o._relocateFoodId !== null &&
        o._relocateFoodId !== undefined
      ) {
        claimedIds.add(o._relocateFoodId);
      }
    }
    if (claimedIds.size >= 3) return null;

    const queen = this.getQueen();
    let best = null;
    let bestDest = null;
    let bestScore = Infinity;

    for (const f of this.food) {
      if (f.spoiled || !f.portable || f.carriedBy !== null || f.mass <= 0.05) continue;
      if (
        f.type !== FOOD_TYPE.SEEDS &&
        f.type !== FOOD_TYPE.PROTEIN &&
        f.type !== FOOD_TYPE.BREAD
      ) {
        continue;
      }
      if (claimedIds.has(f.id)) continue;
      if (f.id === ant._avoidFoodId && (ant._avoidFoodTimer || 0) > 0) continue;
      if (dist(f.x, f.y, royal.x, royal.y) > royal.rx + 2) continue;

      const carryType = this._foodTypeToCarry(f.type);
      const dest = this._selectFoodStorageChamber(world, carryType);
      if (!dest || dest.id === royal.id) continue;

      const score =
        (queen ? dist(f.x, f.y, queen.x, queen.y) * 1.5 : 0) +
        dist(f.x, f.y, ant.x, ant.y) * 0.35;
      if (score < bestScore) {
        bestScore = score;
        best = f;
        bestDest = dest;
      }
    }

    return best ? { food: best, destChamber: bestDest, royal } : null;
  }

  _assignRoyalFoodRelocation(ant, strayInfo, world, rng, queen) {
    const { food: f, destChamber, royal } = strayInfo;
    const carryType = this._foodTypeToCarry(f.type);
    const fBounds = getFoodBounds(f);
    const reachR = Math.max(2.6, fBounds ? fBounds.rx + 1.82 : 2.6);
    if (dist(ant.x, ant.y, f.x, f.y) < reachR) {
      f.carriedBy = ant.id;
      f.stored = false;
      ant.carrying = carryType;
      ant.carryingId = f.id;
      ant.carryingMeta = this._foodCarryMeta(f.type);
      ant._relocateFoodId = null;
      ant._layFoodTrail = false;
      ant._lastPatchRich = false;
      ant._approachFoodZ = null;
      ant.pauseKind = 4;
      ant.pauseTimer = 0.40;
      ant.speed = 0;
      this._routeReturnFoodToChamber(ant, world, destChamber, rng, queen);
      return;
    }
    const standY = world.getChamberFloorYMM(royal, f.x) - WORKER_FOOT_MM;
    ant.state = ANT_STATE.HARVEST;
    ant._relocateFoodId = f.id;
    ant._layFoodTrail = false;
    ant._lastPatchRich = false;
    ant._approachFoodZ = this._getFoodZ(f);
    this._setDestination(ant, f.x, standY, world);
    ant.stateTimer = Math.max(40, dist(ant.x, ant.y, f.x, f.y) / 2.2 + 24);
  }

  _getTargetBreadCount(queen) {
    let livingWorkers = 0;
    for (const a of this.ants) {
      if (a.state !== ANT_STATE.DEAD && a.caste === CASTE.WORKER) livingWorkers++;
    }
    let larvae = 0;
    let hungryLarvae = false;
    for (const b of this.brood) {
      if (b.stage === BROOD_STAGE.LARVA) {
        larvae++;
        if (b.nutrition < 0.72) hungryLarvae = true;
      }
    }
    const queenNeedsFood = Boolean(queen && (queen.cropProtein < 0.62 || queen.energy < 0.72));
    return clamp(
      Math.ceil((livingWorkers + larvae * 2) / 10) + (hungryLarvae ? 1 : 0) + (queenNeedsFood ? 1 : 0),
      1,
      6
    );
  }

  _needsAntBread(world, queen) {
    if (!world.chambers || world.chambers.length === 0) return false;
    const hasSeed = this.food.some(
      (f) => f.stored && !f.spoiled && f.type === FOOD_TYPE.SEEDS && f.mass > 0.05 && f.carriedBy === null
    );
    if (!hasSeed) return false;
    let existingBread = 0;
    for (const f of this.food) {
      if (f.type === FOOD_TYPE.BREAD && !f.spoiled && !f.onMidden && f.mass > 0.05) {
        existingBread++;
      }
    }
    let activeMillers = 0;
    for (const o of this.ants) {
      if (
        o.state === ANT_STATE.HARVEST &&
        o._millSeedId !== null &&
        o._millSeedId !== undefined
      ) {
        activeMillers++;
      }
    }
    const targetBread = this._getTargetBreadCount(queen);
    const deficit = targetBread - existingBread;
    if (deficit <= 0) return false;
    return activeMillers < Math.min(2, deficit);
  }

  _findMillableSeed(ant, world) {
    const claimedIds = new Set();
    for (const o of this.ants) {
      if (
        o.id !== ant.id &&
        o.state === ANT_STATE.HARVEST &&
        o._millSeedId !== null &&
        o._millSeedId !== undefined
      ) {
        claimedIds.add(o._millSeedId);
      }
      if (
        o.id !== ant.id &&
        o.state === ANT_STATE.HARVEST &&
        o._relocateFoodId !== null &&
        o._relocateFoodId !== undefined
      ) {
        claimedIds.add(o._relocateFoodId);
      }
    }
    const granaries = world.chambers.filter((c) => c.type === 'granary');
    const royal = granaries.length > 0 ? world.chambers.find((c) => c.type === 'royal') || null : null;
    let best = null;
    let bestScore = Infinity;
    for (const f of this.food) {
      if (!f.stored || f.spoiled || f.type !== FOOD_TYPE.SEEDS || f.carriedBy !== null || f.mass <= 0.05) continue;
      if (claimedIds.has(f.id)) continue;
      if (f.id === ant._avoidFoodId && (ant._avoidFoodTimer || 0) > 0) continue;
      if (royal && dist(f.x, f.y, royal.x, royal.y) <= royal.rx + 2) continue;
      const inGranary = granaries.some((g) => dist(f.x, f.y, g.x, g.y) <= g.rx + 3.0);
      const score = dist(ant.x, ant.y, f.x, f.y) + (inGranary ? 0 : 40);
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }
    return best;
  }

  _assignSeedMilling(ant, seed, world) {
    const ch = world.chambers.find((c) => dist(seed.x, seed.y, c.x, c.y) <= c.rx + 3.0) || null;
    const standY = ch ? world.getChamberFloorYMM(ch, seed.x) - WORKER_FOOT_MM : seed.y;
    ant.state = ANT_STATE.HARVEST;
    ant._millSeedId = seed.id;
    ant._millProgress = 0;
    ant._relocateFoodId = null;
    ant._layFoodTrail = false;
    ant._lastPatchRich = false;
    ant._approachFoodZ = this._getFoodZ(seed);
    this._setDestination(ant, seed.x, standY, world);
    ant.stateTimer = Math.max(40, dist(ant.x, ant.y, seed.x, seed.y) / 2.2 + 24);
  }

  _findChaffDropSpot(world, seedX, seedY, seedZ, seedRemoved, seedId = null) {
    const restOff = this._foodRestOffsetMM(FOOD_TYPE.CHAFF);
    const ch = world.chambers.find((c) => dist(seedX, seedY, c.x, c.y) <= c.rx + 3.0) || null;
    const minX = ch ? ch.x - ch.rx * 0.72 : WORLD.WALL_MARGIN_MM + 3;
    const maxX = ch ? ch.x + ch.rx * 0.72 : WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 3;
    const floorAt = (x) =>
      ch ? world.getChamberFloorYMM(ch, x) : (world.findFloorYMM(x, seedY, 12) ?? seedY + restOff);

    if (seedRemoved) {
      const fx = clamp(seedX, minX, maxX);
      const fy = floorAt(fx) - restOff;
      if (!world.isSolidMM(fx, fy)) {
        return { x: fx, y: fy, z: clamp(seedZ, -2.8, 2.8) };
      }
    }

    const dxs = [1.8, -1.8, 2.5, -2.5, 3.2, -3.2, 0];
    const dzs = [0, 1.3, -1.3];
    for (const dx of dxs) {
      const cx = clamp(seedX + dx, minX, maxX);
      const fy = floorAt(cx) - restOff;
      if (world.isSolidMM(cx, fy)) continue;
      for (const dz of dzs) {
        const cz = clamp(seedZ + dz, -2.8, 2.8);
        const cand = {
          id: this._nextFoodId,
          type: FOOD_TYPE.CHAFF,
          x: cx,
          y: fy,
          z: cz,
          mass: FOOD_PRESETS[FOOD_TYPE.CHAFF].mass,
          maxMass: FOOD_PRESETS[FOOD_TYPE.CHAFF].mass,
          stored: false,
        };
        const cBounds = getFoodBounds(cand);
        if (!cBounds) continue;
        let blocked = false;
        for (const q of this.ants) {
          if (q.caste === CASTE.QUEEN && q.state !== ANT_STATE.DEAD) {
            if (Math.abs(cx - q.x) < 3.6 && Math.abs(fy - q.y) < 3.5) {
              blocked = true;
              break;
            }
          }
        }
        if (blocked) continue;
        for (const f of this.food) {
          if (seedRemoved && f.id === seedId) continue;
          if (f.carriedBy !== null || f.type === FOOD_TYPE.WATER) continue;
          const fb = getFoodBounds(f);
          if (!fb) continue;
          const ox = Math.abs(cBounds.x - fb.x) < cBounds.rx + fb.rx + 0.08;
          const oy = Math.abs(cBounds.y - fb.y) < cBounds.ry + fb.ry + 0.04;
          const oz = Math.abs(cBounds.z - fb.z) < cBounds.rz + fb.rz + 0.08;
          if (ox && oy && oz) {
            blocked = true;
            break;
          }
        }
        if (!blocked) {
          return { x: cx, y: fy, z: cz };
        }
      }
    }
    const fx = clamp(seedX + 2.0, minX, maxX);
    return { x: fx, y: floorAt(fx) - restOff, z: clamp(seedZ, -2.8, 2.8) };
  }

  _pruneMiddenChaff() {
    const middenChaff = this.food
      .filter((f) => f.type === FOOD_TYPE.CHAFF && f.onMidden && f.carriedBy === null)
      .sort((a, b) => (b.middenAgeSec || 0) - (a.middenAgeSec || 0) || b.ageSec - a.ageSec);
    if (middenChaff.length <= BIO.MAX_MIDDEN_CHAFF) return;
    const dropIds = new Set(
      middenChaff.slice(0, middenChaff.length - BIO.MAX_MIDDEN_CHAFF).map((f) => f.id)
    );
    this.food = this.food.filter((f) => !dropIds.has(f.id));
  }

  _completeSeedMilling(ant, seed, world, rng, queen, wallMs) {
    const breadPreset = FOOD_PRESETS[FOOD_TYPE.BREAD];
    const chaffPreset = FOOD_PRESETS[FOOD_TYPE.CHAFF];
    const seedX = seed.x;
    const seedY = seed.y;
    const seedZ = this._getFoodZ(seed);
    const seedId = seed.id;
    const wasUnhusked = !seed.husked;

    ant.hydration = Math.max(0.05, ant.hydration - BIO.MILL_HYDRATION_COST);
    const chunk = Math.min(seed.mass, BIO.MILL_SEED_CHUNK);
    seed.mass -= chunk;
    seed.husked = true;
    const seedRemoved = seed.mass <= 0.05;
    if (seedRemoved) {
      this.food = this.food.filter((f) => f.id !== seedId);
    }

    if (wasUnhusked) {
      const unmiddenChaff = this.food.filter(
        (f) => f.type === FOOD_TYPE.CHAFF && !f.onMidden
      ).length;
      if (unmiddenChaff < 12) {
        const spot = this._findChaffDropSpot(world, seedX, seedY, seedZ, seedRemoved, seedId);
        this.food.push({
          id: this._nextFoodId++,
          type: FOOD_TYPE.CHAFF,
          x: spot.x,
          y: spot.y,
          z: spot.z,
          mass: chaffPreset.mass,
          maxMass: chaffPreset.mass,
          carbs: chaffPreset.carbs,
          protein: chaffPreset.protein,
          water: chaffPreset.water,
          ageSec: 0,
          spoilSec: null,
          evapSec: null,
          spoiled: false,
          stored: false,
          onMidden: false,
          middenAgeSec: 0,
          portable: true,
          carriedBy: null,
        });
      }
    }

    const breadMass = breadPreset.mass * clamp(chunk / BIO.MILL_SEED_CHUNK, 0.4, 1.0);
    const bread = {
      id: this._nextFoodId++,
      type: FOOD_TYPE.BREAD,
      x: seedX,
      y: seedY,
      z: clamp(ant.z ?? seedZ, -3.2, 3.2),
      mass: breadMass,
      maxMass: breadPreset.mass,
      carbs: breadPreset.carbs,
      protein: breadPreset.protein,
      water: breadPreset.water,
      ageSec: 0,
      spoilSec: breadPreset.spoilSec,
      evapSec: null,
      spoiled: false,
      stored: false,
      onMidden: false,
      middenAgeSec: 0,
      portable: true,
      carriedBy: ant.id,
    };
    this.food.push(bread);

    ant.carrying = CARRY.BREAD;
    ant.carryingId = bread.id;
    ant.carryingMeta = this._foodCarryMeta(FOOD_TYPE.BREAD);
    ant._millSeedId = null;
    ant._millProgress = 0;
    ant._layFoodTrail = false;
    ant._lastPatchRich = false;
    ant._approachFoodZ = null;
    ant.pauseKind = 4;
    ant.pauseTimer = 0.36;
    ant.speed = 0;

    this.stats.breadMilled = (this.stats.breadMilled || 0) + 1;
    if (this.stats.breadMilled === 1) {
      this.logEvent('colony', 'Workers husked a stored seed and kneaded fresh ant bread.', wallMs);
    }

    const destChamber = this._selectFoodStorageChamber(world, CARRY.BREAD);
    this._routeReturnFoodToChamber(ant, world, destChamber, rng, queen);
  }

  addFood(world, type, xMM, rng, wallMs = Date.now()) {
    const preset = FOOD_PRESETS[type];
    if (!preset) {
      throw new Error(`Unknown food type: ${type}`);
    }
    let clampedX = clamp(Number(xMM), WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
    if (
      type === FOOD_TYPE.WATER &&
      world.waterDish &&
      Math.abs(clampedX - world.waterDish.x) <= world.waterDish.widthMM * 0.8
    ) {
      const prevLevel = world.waterDish.level;
      world.waterDish.level = world.waterDish.capacity;
      if (prevLevel > 0.85) {
        world.addWater(world.waterDish.x, 0.2);
      }
      this.stats.lastWateredWallMs = wallMs;
      this.logEvent('care', 'Refilled the surface water dish with fresh water.', wallMs);
      return [];
    }
    if (
      type !== FOOD_TYPE.WATER &&
      world.waterDish &&
      Math.abs(clampedX - world.waterDish.x) < world.waterDish.widthMM * 0.6
    ) {
      clampedX = clamp(
        world.waterDish.x + world.waterDish.widthMM * 0.72,
        WORLD.WALL_MARGIN_MM + 4,
        WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4
      );
    }
    const created = [];
    const existingFoodBounds = [];
    if (type === FOOD_TYPE.HONEY) {
      for (const f of this.food) {
        if (f.carriedBy !== null && f.carriedBy !== undefined) continue;
        if (f.type === FOOD_TYPE.WATER || (f.mass ?? 0) <= 0.01) continue;
        const b = getFoodBounds(f);
        if (b) existingFoodBounds.push(b);
      }
    }

    for (let i = 0; i < preset.count; i++) {
      const offsetX =
        preset.spreadMM > 0
          ? (i - (preset.count - 1) / 2) * (preset.spreadMM / Math.max(1, preset.count - 1)) * 1.35 +
            rng.range(-0.9, 0.9)
          : 0;
      const rawX = clampedX + offsetX;
      let fx =
        type !== FOOD_TYPE.WATER
          ? this._keepClearOfWaterDishX(rawX, world, 2.2)
          : clamp(rawX, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
      if (
        type !== FOOD_TYPE.WATER &&
        world.waterDish &&
        fx !== clamp(rawX, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2)
      ) {
        const pushDir = fx >= world.waterDish.x ? 1 : -1;
        fx = clamp(
          fx + (i % 4) * 0.5 * pushDir,
          WORLD.WALL_MARGIN_MM + 2,
          WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2
        );
      }
      let fy = world.getSurfaceYMM(fx) - this._foodRestOffsetMM(type);
      let zVal =
        type === FOOD_TYPE.HONEY
          ? Number(rng.range(-0.8, 0.8).toFixed(2))
          : preset.count > 1
          ? Number(clamp((((i % 3) - 1) * 1.45) + rng.range(-0.35, 0.35), -2.2, 2.2).toFixed(2))
          : Number(rng.range(-1.2, 2.0).toFixed(2));
      const item = {
        id: this._nextFoodId++,
        type,
        x: fx,
        y: fy,
        z: zVal,
        mass: preset.mass,
        maxMass: preset.mass,
        carbs: preset.carbs,
        protein: preset.protein,
        water: preset.water,
        ageSec: 0,
        spoilSec: preset.spoilSec,
        evapSec: preset.evapSec,
        spoiled: false,
        stored: false,
        onMidden: false,
        portable: preset.portable,
        carriedBy: null,
      };
      if (type === FOOD_TYPE.HONEY && existingFoodBounds.length > 0) {
        const initB = getFoodBounds(item);
        if (initB && existingFoodBounds.some((o) => ellipsoidEllipsoidOverlap(initB, o, 0))) {
          const zOpts = [zVal, 0, -0.8, 0.8, -1.2, 1.2];
          let foundClear = false;
          for (let absDx = 0; absDx <= 12 && !foundClear; absDx++) {
            const dxList = absDx === 0 ? [0] : [absDx, -absDx];
            for (const dx of dxList) {
              const cx = clamp(fx + dx, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
              if (world.waterDish && Math.abs(cx - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + 4.2) {
                continue;
              }
              const cy = world.getSurfaceYMM(cx) - this._foodRestOffsetMM(type);
              if (world.isSolidMM(cx, cy)) continue;
              for (const cz of zOpts) {
                const probe = { ...item, x: cx, y: cy, z: cz };
                const pb = getFoodBounds(probe);
                if (pb && !existingFoodBounds.some((o) => ellipsoidEllipsoidOverlap(pb, o, 0))) {
                  item.x = cx;
                  item.y = cy;
                  item.z = cz;
                  foundClear = true;
                  break;
                }
              }
              if (foundClear) break;
            }
          }
        }
      }
      this.food.push(item);
      created.push(item);
    }

    if (type !== FOOD_TYPE.WATER) {
      resolveFoodCollisions(this, world, {
        settleIds: new Set(created.map((c) => c.id)),
        maxRollSteps: 48,
      });
      const loadSolidObjects = collectSolidObjects(this);
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      const isQueen = ant.caste === CASTE.QUEEN;
      const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
      const s = isQueen ? 4.45 : 2.75;
      const hasSoilSup = world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s);
      const hasObjSup = hasSolidObjectFootSupport(ant, loadSolidObjects, clearance);
      if ((ant.surfacePlane || 0) === 0 && !hasSoilSup && !hasObjSup) {
        ant.surfacePlane = (ant.z ?? 0) >= 0 ? -1 : 1;
      }
      if (ant.surfacePlane === 1 || ant.surfacePlane === -1) {
        ant.z = ant.surfacePlane === 1 ? -4.4 : 4.4;
        ant.targetZ = ant.z;
      }
      ant._needsGlassZLock = !hasSoilSup;
    }
    resolvePhysicalCollisions(this, world, 0.1, {
      iterations: 24,
      lockSurfacePlaneZ: true,
      allowTeleportRepair: true,
    });
    }

    if (type === FOOD_TYPE.WATER) {
      world.addWater(clampedX, 0.35);
      this.stats.lastWateredWallMs = wallMs;
      this.logEvent('care', `Added ${preset.label} at ${clampedX.toFixed(0)} mm; moisture soaking into soil.`, wallMs);
    } else {
      this.stats.lastFedWallMs = wallMs;
      this.logEvent('care', `Dropped ${preset.label} at ${clampedX.toFixed(0)} mm.`, wallMs);
    }

    // Nearby idle surface foragers get a subtle wake-up chance via odor plume
    const odorRange = type === FOOD_TYPE.SEEDS ? 10 : (preset.odorRangeMM ?? 20);
    for (const ant of this.ants) {
      if (ant.caste === CASTE.WORKER && ant.state === ANT_STATE.FORAGE && Math.abs(ant.x - clampedX) < odorRange) {
        if (ant.y <= world.getSurfaceYMM(ant.x) + 4) {
          ant.targetX = clampedX;
          ant.targetY = world.getSurfaceYMM(clampedX) - 0.8;
        }
      }
    }

    return created;
  }

  getQueen() {
    return this.ants.find((a) => a.caste === CASTE.QUEEN && a.state !== ANT_STATE.DEAD) || null;
  }

  getSummary(world) {
    let workers = 0;
    let energySum = 0;
    let hydSum = 0;
    let living = 0;
    let callows = 0;
    let eggs = 0;
    let larvae = 0;
    let pupae = 0;
    let storedFood = 0;
    let surfaceFood = 0;

    for (const a of this.ants) {
      if (a.state === ANT_STATE.DEAD) continue;
      living++;
      energySum += a.energy;
      hydSum += a.hydration;
      if (a.caste === CASTE.WORKER) {
        workers++;
        if (a.ageSec < BIO.CALLOW_HARDEN_SEC) callows++;
      }
    }
    for (const b of this.brood) {
      if (b.stage === BROOD_STAGE.EGG) eggs++;
      else if (b.stage === BROOD_STAGE.LARVA) larvae++;
      else pupae++;
    }
    for (const f of this.food) {
      if (f.type === FOOD_TYPE.WATER || f.type === FOOD_TYPE.CHAFF || f.spoiled) continue;
      if (f.stored) storedFood++;
      else surfaceFood++;
    }

    const queen = this.getQueen();
    return {
      queenAlive: Boolean(queen),
      queenEnergy: queen ? Number(queen.energy.toFixed(3)) : 0,
      queenHydration: queen ? Number(queen.hydration.toFixed(3)) : 0,
      queenProtein: queen ? Number(queen.cropProtein.toFixed(3)) : 0,
      workers,
      callows,
      living,
      eggs,
      larvae,
      pupae,
      corpses: this.corpses.length,
      storedFood,
      surfaceFood,
      avgEnergy: living > 0 ? Number((energySum / living).toFixed(3)) : 0,
      avgHydration: living > 0 ? Number((hydSum / living).toFixed(3)) : 0,
      nestMoisture: Number(world.getAverageNestMoisture().toFixed(3)),
      extinct: living === 0,
      stats: { ...this.stats },
    };
  }

  _nearestNode(world, x, y, filter = null) {
    let best = null;
    let bestD = Infinity;
    for (const n of world.shaftNodes) {
      if (filter && !filter(n)) continue;
      const d = dist(x, y, n.x, n.y);
      if (d < bestD) {
        bestD = d;
        best = n;
      }
    }
    return best;
  }

  _buildNodeGraph(world) {
    const nodes = world.shaftNodes || [];
    const cacheKey = `${world._terrainChangeSeq || 0}:${nodes.length}:${nodes
      .map((n) => `${n.id}@${Math.round(n.x * 10)},${Math.round(n.y * 10)},${n.parentId || ''}`)
      .join('|')}`;
    if (world._navGraphCache && world._navGraphCache.key === cacheKey) {
      return world._navGraphCache.graph;
    }

    const valid = nodes.filter((n) => n.id === 'surface_entry' || !world.isSolidMM(n.x, n.y));
    const adj = new Map();
    const byId = new Map();
    for (const n of valid) {
      adj.set(n.id, []);
      byId.set(n.id, n);
    }
    for (let i = 0; i < valid.length; i++) {
      const a = valid[i];
      for (let j = i + 1; j < valid.length; j++) {
        const b = valid[j];
        const d = dist(a.x, a.y, b.x, b.y);
        const linked = a.parentId === b.id || b.parentId === a.id || d <= 18.0;
        if (linked && world.hasClearLine(a.x, a.y, b.x, b.y)) {
          const wide = world.hasClearCorridor(a.x, a.y, b.x, b.y, 0.9);
          const w = wide ? d : d * 2.5;
          adj.get(a.id).push({ id: b.id, w });
          adj.get(b.id).push({ id: a.id, w });
        }
      }
    }
    const graph = { adj, byId };
    world._navGraphCache = { key: cacheKey, graph };
    return graph;
  }

  _findNodePath(world, startId, goalId) {
    if (!startId || !goalId) return null;
    if (startId === goalId) return [goalId];
    const { adj } = this._buildNodeGraph(world);
    if (!adj.has(startId) || !adj.has(goalId)) return null;

    const bestDist = new Map([[startId, 0]]);
    const prev = new Map([[startId, null]]);
    const visited = new Set();
    const open = [{ id: startId, d: 0 }];

    while (open.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < open.length; i++) {
        if (open[i].d < open[bestIdx].d) bestIdx = i;
      }
      const cur = open.splice(bestIdx, 1)[0];
      if (visited.has(cur.id)) continue;
      visited.add(cur.id);
      if (cur.id === goalId) break;
      for (const edge of adj.get(cur.id) || []) {
        if (visited.has(edge.id)) continue;
        const nd = cur.d + edge.w;
        const prevD = bestDist.get(edge.id);
        if (prevD === undefined || nd < prevD) {
          bestDist.set(edge.id, nd);
          prev.set(edge.id, cur.id);
          open.push({ id: edge.id, d: nd });
        }
      }
    }
    if (!prev.has(goalId)) return null;
    const path = [];
    for (let cur = goalId; cur !== null; cur = prev.get(cur)) {
      path.push(cur);
    }
    path.reverse();
    return path;
  }

  _setDestination(ant, tx, ty, world, forceAirGrid = false) {
    ant.targetX = tx;
    ant.targetY = ty;
    ant.detourPoints = null;
    ant._pathUnreachable = false;
    const antSurface = ant.y <= world.getSurfaceYMM(ant.x) + 1.8;
    const tgtSurface = ty <= world.getSurfaceYMM(tx) + 2.2;
    const bodyClr = ant.caste === CASTE.QUEEN ? 1.3 : 1.0;

    if (antSurface && tgtSurface) {
      ant.waypointIds = null;
      return;
    }

    if (
      !forceAirGrid &&
      !antSurface &&
      !tgtSurface &&
      dist(ant.x, ant.y, tx, ty) < 28 &&
      world.hasClearCorridor(ant.x, ant.y, tx, ty, bodyClr)
    ) {
      ant.waypointIds = null;
      return;
    }

    if (forceAirGrid) {
      if (!antSurface && !tgtSurface) {
        const airPts = world.findAirPath(ant.x, ant.y, tx, ty, 36, 6000, bodyClr);
        if (airPts) {
          ant.detourPoints = airPts;
          ant.waypointIds = null;
          return;
        }
      } else if (!antSurface && tgtSurface) {
        const entX = world.entranceX;
        const entY = world.getNaturalSurfaceYMM(entX) - 0.8;
        const airPts =
          world.findAirPath(ant.x, ant.y, entX, entY, 42, 6500, bodyClr) ||
          world.findAirPath(ant.x, ant.y, entX, entY, 42, 6500, 0);
        if (airPts) {
          ant.detourPoints = airPts;
          ant.waypointIds = ['surface_entry'];
          return;
        }
      }
    }

    const { byId } = this._buildNodeGraph(world);
    const validNodes = Array.from(byId.values());
    const surfaceNode = byId.get('surface_entry') || validNodes[0] || null;

    const startInfo = antSurface
      ? surfaceNode
        ? { node: surfaceNode, detourPoints: null }
        : null
      : world.findNearestAirConnectedNode(ant.x, ant.y, validNodes);
    const goalInfo = tgtSurface
      ? surfaceNode
        ? { node: surfaceNode, detourPoints: null }
        : null
      : world.findNearestAirConnectedNode(tx, ty, validNodes);

    if (startInfo && goalInfo) {
      const path = this._findNodePath(world, startInfo.node.id, goalInfo.node.id);
      if (path) {
        ant.detourPoints = startInfo.detourPoints ? [...startInfo.detourPoints] : null;
        ant.waypointIds = path;
        return;
      }
    }

    if (antSurface && !tgtSurface) {
      const entX = world.entranceX;
      const natEntY = world.getNaturalSurfaceYMM(entX);
      const airPts =
        world.findAirPath(entX, natEntY + 1.5, tx, ty, 42, 6500, bodyClr) ||
        world.findAirPath(entX, natEntY + 1.5, tx, ty, 42, 6500, 0);
      if (airPts) {
        ant.detourPoints = [{ x: entX, y: natEntY - 0.8 }, ...airPts];
        ant.waypointIds = null;
        return;
      }
      ant.waypointIds = null;
      ant._pathUnreachable = true;
      return;
    }

    if (!antSurface && tgtSurface) {
      const entX = world.entranceX;
      const natEntY = world.getNaturalSurfaceYMM(entX);
      const airPts =
        world.findAirPath(ant.x, ant.y, entX, natEntY - 0.8, 42, 6500, bodyClr) ||
        world.findAirPath(ant.x, ant.y, entX, natEntY - 0.8, 42, 6500, 0);
      if (airPts) {
        ant.detourPoints = airPts;
        ant.waypointIds = ['surface_entry'];
        return;
      }
      ant.waypointIds = null;
      ant._pathUnreachable = true;
      return;
    }

    const fallbackPts =
      world.findAirPath(ant.x, ant.y, tx, ty, 36, 5500, bodyClr) ||
      world.findAirPath(ant.x, ant.y, tx, ty, 36, 5500, 0);
    if (fallbackPts) {
      ant.detourPoints = fallbackPts;
      ant.waypointIds = null;
    } else {
      ant.waypointIds = null;
      ant._pathUnreachable = true;
    }
  }

  step(world, dtSec, rng, env, wallMs = Date.now()) {
    if (dtSec <= 0) return;
    this._lastWorld = world;
    this._lastEffectiveLight = this._getEffectiveLight(env);

    const moveDt = Math.min(dtSec, 0.5); // Keep physical positions stable during fast-forward tests
    this._ensureNodeLinks(world);
    this._starveLogCooldown = Math.max(0, this._starveLogCooldown - dtSec);
    this._simClockSec = (this._simClockSec || 0) + dtSec;
    this._lastPatrolReturnAgeSec = (this._lastPatrolReturnAgeSec ?? 0) + dtSec;
    this._lastLightExposeAgeSec = (this._lastLightExposeAgeSec ?? 9999) + dtSec;

    // 1. Update food spoilage & water soaking/evaporation
    this._stepFood(dtSec, world, rng, wallMs);

    // 2. Update corpses (necromone onset & slow decay)
    this._stepCorpses(world, dtSec);

    // 3. Update brood development
    this._stepBrood(world, dtSec, rng, env, wallMs);

    // 4. Update all living ants (metabolism, tasks, navigation, trophallaxis)
    const toRemove = new Set();
    const queen = this.getQueen();
    const avgEnergy = this._computeAvgEnergy();
    const hasEdibleFood = this.food.some(
      (f) => f.type !== FOOD_TYPE.WATER && f.type !== FOOD_TYPE.CHAFF && !f.spoiled && f.mass > 0.05
    );
    const solidObjects = collectSolidObjects(this);
    this._stepSolidObjects = solidObjects;

    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) {
        toRemove.add(ant.id);
        continue;
      }

      // Aging
      ant.ageSec += dtSec;
      ant.alarmTimer = Math.max(0, (ant.alarmTimer || 0) - dtSec);
      ant.allogroomCooldown = Math.max(0, (ant.allogroomCooldown || 0) - dtSec);
      ant.queenTendCooldown = Math.max(0, (ant.queenTendCooldown || 0) - dtSec);
      ant._trophCooldown = Math.max(0, (ant._trophCooldown || 0) - dtSec);
      if (ant.caste === CASTE.QUEEN) {
        ant.queenContactAgeSec = 0;
      } else {
        ant.queenContactAgeSec = Math.min(86400, (ant.queenContactAgeSec ?? 0) + dtSec);
      }

      // Metabolism
      const diedReason = this._stepMetabolism(ant, world, dtSec, env);
      if (diedReason) {
        this._killAnt(ant, world, diedReason, wallMs);
        toRemove.add(ant.id);
        continue;
      }

      // Queen egg laying
      if (ant.caste === CASTE.QUEEN) {
        this._stepQueen(ant, world, dtSec, rng, wallMs, moveDt, env, avgEnergy);
      } else {
        this._stepWorkerBehavior(ant, world, dtSec, moveDt, rng, queen, avgEnergy, hasEdibleFood, env, wallMs);
      }

      // Movement & physics
      ant._prevStepDx = ant._stepStart ? ant.x - ant._stepStart.x : 0;
      if (
        (ant.turnProgress ?? -1) < 0 &&
        ant.y <= world.getSurfaceYMM(ant.x) + 1.5 &&
        Math.abs(ant._prevStepDx) > 0.45 &&
        ant._prevStepDx * (ant.facingLeft ? -1 : 1) < 0
      ) {
        ant.speed = 0;
        ant.pauseTimer = Math.max(ant.pauseTimer || 0, Math.min(0.18, moveDt));
      }
      ant._stepStart = {
        x: ant.x,
        y: ant.y,
        z: ant.z ?? 0,
        surfacePlane: ant.surfacePlane || 0,
        angle: ant.angle,
        legPhase: ant.legPhase,
      };
      ant._preFrame = ensureAntFrame(ant);
      ant._preFramePos = { x: ant.x, y: ant.y, z: ant.z ?? 0 };
      this._moveAnt(ant, moveDt, world, rng, env, solidObjects);

      // Strict multi-point body clearance & joint limit enforcement (every tick, even resting/digging)
      this._constrainBodyInOpenAir(ant, world, moveDt);
    }
    this._stepSolidObjects = null;

    if (toRemove.size > 0) {
      this.ants = this.ants.filter((a) => !toRemove.has(a.id));
    }

    // Apply physical gravity to uncarried food, brood, and corpses
    this._stepEntityGravity(world, moveDt);
    resolveFoodCollisions(this, world, { maxRollSteps: 4 });

    // Update soil/glass-plane attachment, then enforce 3D rigid-body non-penetration in one coherent pass
    const postSolidObjects = collectSolidObjects(this);
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      const isQueen = ant.caste === CASTE.QUEEN;
      const s = isQueen ? 4.45 : 2.75;
      const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
      const hasSoilSupport = world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s);
      let queenLanding = false;
      if (isQueen && !hasSoilSupport && ant.y > world.getSurfaceYMM(ant.x) + 1.5 && Math.abs(Math.sin(ant.angle)) < 0.35 && (ant.turnProgress ?? -1) < 0) {
        const landFloorY = world.findFloorYMM(ant.x, ant.y, 2.8);
        if (landFloorY !== null && landFloorY - ant.y <= 2.8 && this._isQueenHorizontalPoseClear(ant, world, ant.x, landFloorY - QUEEN_FOOT_MM, ant.facingLeft)) {
          queenLanding = true;
        }
      }
      ant._needsGlassZLock = !hasSoilSupport && !queenLanding;
    }
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      ant._approachingGlass = false;
      const prevSf = ant.surfacePlane || 0;
      this._updateSurfaceAttachment(ant, world, moveDt, postSolidObjects);
      if ((ant.surfacePlane || 0) !== prevSf) {
        this._constrainBodyInOpenAir(ant, world, 0);
      }
      this._updateAntFrame3D(ant, world, moveDt, ant._preFramePos, false, postSolidObjects);
    }
    resolvePhysicalCollisions(this, world, moveDt, {
      solidObjects: postSolidObjects,
      iterations: 80,
      lockSurfacePlaneZ: true,
      allowTeleportRepair: false,
    });

    // Post-collision unsupported-floating guard: if collision push nudged an ant off soil/object lip,
    // first try reverting to a soil-supported clear _stepStart; otherwise route through _updateSurfaceAttachment.
    const postDishBox = getWaterDishBox(world);
    const reattachedAnts = [];
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD || (ant.surfacePlane || 0) !== 0 || ant._approachingGlass) continue;
      const isQueen = ant.caste === CASTE.QUEEN;
      const s = isQueen ? 4.45 : 2.75;
      const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
      if (world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s)) continue;
      if (hasSolidObjectFootSupport(ant, postSolidObjects, clearance)) continue;
      if (isQueen && ant.y > world.getSurfaceYMM(ant.x) + 1.5 && Math.abs(Math.sin(ant.angle)) < 0.35 && (ant.turnProgress ?? -1) < 0) {
        const landFloorY = world.findFloorYMM(ant.x, ant.y, 2.8);
        if (landFloorY !== null && landFloorY - ant.y <= 2.8 && this._isQueenHorizontalPoseClear(ant, world, ant.x, landFloorY - QUEEN_FOOT_MM, ant.facingLeft)) {
          continue;
        }
      }
      if (ant._stepStart) {
        const st = ant._stepStart;
        const stSoil =
          !world.isSolidMM(st.x, st.y) &&
          (world.hasSoilFootSupport(st.x, st.y, ant.angle, ant.facingLeft, clearance, s) ||
            (ant.y > world.getSurfaceYMM(ant.x) + 1.5 &&
              hasSolidObjectFootSupport(
                { ...ant, x: st.x, y: st.y, z: st.z },
                postSolidObjects,
                clearance
              )));
        if (stSoil) {
          const saved = {
            x: ant.x,
            y: ant.y,
            z: ant.z,
            sf: ant.surfacePlane,
            lock: ant._needsGlassZLock,
            nx: ant.nx,
            ny: ant.ny,
            nz: ant.nz,
            fx: ant.fx,
            fy: ant.fy,
            fz: ant.fz,
            headPitch: ant.headPitch,
            gasterPitch: ant.gasterPitch,
            headYaw: ant.headYaw,
            gasterYaw: ant.gasterYaw,
            frameSync: ant._frameSync ? { ...ant._frameSync } : undefined,
          };
          ant.x = st.x;
          ant.y = st.y;
          ant.z = st.z;
          ant.surfacePlane = st.surfacePlane;
          ant._needsGlassZLock = false;
          if (ant._preFrame) {
            ant.nx = ant._preFrame.nx;
            ant.ny = ant._preFrame.ny;
            ant.nz = ant._preFrame.nz;
            ant.fx = ant._preFrame.fx;
            ant.fy = ant._preFrame.fy;
            ant.fz = ant._preFrame.fz;
            stampFrameSync(ant);
          }
          let stClear = hasAllSpheresClearOfSoil(ant, world, st.x, st.y, st.z);
          if (stClear && postDishBox && antOverlapsWaterDish(ant, postDishBox, 0.01)) stClear = false;
          if (stClear) {
            const nearPostObjs = getSolidObjectsInXRange(postSolidObjects, st.x - 6.9, st.x + 6.9);
            for (const obj of nearPostObjs) {
              if (obj.ref?.carriedBy === ant.id) continue;
              if (Math.abs(st.x - obj.x) > obj.rx + 6.8 || Math.abs(st.y - obj.y) > obj.ry + 6.5) continue;
              if (antOverlapsObject(ant, obj, 0.01)) {
                stClear = false;
                break;
              }
            }
          }
          if (stClear) {
            for (const other of this.ants) {
              if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
              if (Math.abs(other.x - st.x) > 12.5 || Math.abs(other.y - st.y) > 10.5) continue;
              if (antsOverlap(ant, other, 0.01)) {
                stClear = false;
                break;
              }
            }
          }
          if (stClear) continue;
          ant.x = saved.x;
          ant.y = saved.y;
          ant.z = saved.z;
          ant.surfacePlane = saved.sf;
          ant._needsGlassZLock = saved.lock;
          ant.nx = saved.nx;
          ant.ny = saved.ny;
          ant.nz = saved.nz;
          ant.fx = saved.fx;
          ant.fy = saved.fy;
          ant.fz = saved.fz;
          ant.headPitch = saved.headPitch;
          ant.gasterPitch = saved.gasterPitch;
          ant.headYaw = saved.headYaw;
          ant.gasterYaw = saved.gasterYaw;
          if (saved.frameSync === undefined) ant._frameSync = undefined;
          else ant._frameSync = saved.frameSync;
        }
      }
      this._updateSurfaceAttachment(ant, world, moveDt, postSolidObjects, false);
      this._constrainBodyInOpenAir(ant, world, 0);
      this._updateAntFrame3D(ant, world, moveDt, ant._preFramePos, true, postSolidObjects);
      reattachedAnts.push(ant);
    }
    const postMutatedAnts = new Set();
    if (reattachedAnts.length > 0) {
      resolvePhysicalCollisions(this, world, moveDt, {
        solidObjects: postSolidObjects,
        iterations: 80,
        lockSurfacePlaneZ: true,
        allowTeleportRepair: false,
      });
      for (const ant of reattachedAnts) {
        this._constrainBodyInOpenAir(ant, world, 0);
        const synced = syncAntFrameOnManifold(ant, world, postSolidObjects);
        const gOpts = {
          allowShift: true,
          maxShiftMM: ant.caste === CASTE.QUEEN ? 1.5 : 1.0,
          solidObjects: postSolidObjects,
          checkOverlaps: true,
          needsCollisionRecheck: false,
        };
        const enforced = this._enforceGasterClearOfSoil3D(ant, world, gOpts);
        postMutatedAnts.add(ant);
        if (synced || enforced || gOpts.needsCollisionRecheck) {
          postMutatedAnts.add(ant);
        }
      }
    }
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      const pts = this.getAntSegmentPoints(ant);
      if (
        world.isSolidMM(ant.x, ant.y) ||
        world.isSolidMM(pts.headX, pts.headY) ||
        this._isGasterSolid(pts, world) ||
        isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { useLiveFrame: true })
      ) {
        this._constrainBodyInOpenAir(ant, world, 0);
        syncAntFrameOnManifold(ant, world, postSolidObjects);
        const gOpts = {
          allowShift: true,
          maxShiftMM: ant.caste === CASTE.QUEEN ? 1.5 : 1.0,
          solidObjects: postSolidObjects,
          checkOverlaps: true,
          needsCollisionRecheck: false,
        };
        this._enforceGasterClearOfSoil3D(ant, world, gOpts);
        postMutatedAnts.add(ant);
      }
    }
    const stillFloating = [];
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD || (ant.surfacePlane || 0) !== 0 || ant._approachingGlass) continue;
      const isQueen = ant.caste === CASTE.QUEEN;
      const s = isQueen ? 4.45 : 2.75;
      const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
      if (world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s)) continue;
      if (hasSolidObjectFootSupport(ant, postSolidObjects, clearance)) continue;
      if (isQueen && ant.y > world.getSurfaceYMM(ant.x) + 1.5 && Math.abs(Math.sin(ant.angle)) < 0.35 && (ant.turnProgress ?? -1) < 0) {
        const landFloorY = world.findFloorYMM(ant.x, ant.y, 2.8);
        if (landFloorY !== null && landFloorY - ant.y <= 2.8 && this._isQueenHorizontalPoseClear(ant, world, ant.x, landFloorY - QUEEN_FOOT_MM, ant.facingLeft)) {
          continue;
        }
      }
      this._updateSurfaceAttachment(ant, world, moveDt, postSolidObjects, false);
      this._constrainBodyInOpenAir(ant, world, 0);
      this._updateAntFrame3D(ant, world, moveDt, ant._preFramePos, true, postSolidObjects);
      stillFloating.push(ant);
    }
    if (stillFloating.length > 0) {
      resolvePhysicalCollisions(this, world, moveDt, {
        solidObjects: postSolidObjects,
        iterations: 80,
        lockSurfacePlaneZ: true,
        allowTeleportRepair: false,
      });
      for (const ant of stillFloating) {
        this._constrainBodyInOpenAir(ant, world, 0);
        syncAntFrameOnManifold(ant, world, postSolidObjects);
        const gOpts = {
          allowShift: true,
          maxShiftMM: ant.caste === CASTE.QUEEN ? 1.5 : 1.0,
          solidObjects: postSolidObjects,
          checkOverlaps: true,
          needsCollisionRecheck: false,
        };
        this._enforceGasterClearOfSoil3D(ant, world, gOpts);
        postMutatedAnts.add(ant);
      }
      let snappedFinal = false;
      for (const ant of this.ants) {
        if (ant.state === ANT_STATE.DEAD) continue;
        const pts = this.getAntSegmentPoints(ant);
        if (
          world.isSolidMM(ant.x, ant.y) ||
          world.isSolidMM(pts.headX, pts.headY) ||
          this._isGasterSolid(pts, world) ||
          isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { useLiveFrame: true })
        ) {
          this._constrainBodyInOpenAir(ant, world, 0);
          syncAntFrameOnManifold(ant, world, postSolidObjects);
          const gOpts = {
            allowShift: true,
            maxShiftMM: ant.caste === CASTE.QUEEN ? 1.5 : 1.0,
            solidObjects: postSolidObjects,
            checkOverlaps: true,
            needsCollisionRecheck: false,
          };
          this._enforceGasterClearOfSoil3D(ant, world, gOpts);
          postMutatedAnts.add(ant);
        }
        if ((ant.surfacePlane || 0) === 0 && !ant._approachingGlass) {
          const isQueen = ant.caste === CASTE.QUEEN;
          const s = isQueen ? 4.45 : 2.75;
          const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
          if (
            !world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s) &&
            !hasSolidObjectFootSupport(ant, postSolidObjects, clearance)
          ) {
            if (isQueen && ant.y > world.getSurfaceYMM(ant.x) + 1.5 && Math.abs(Math.sin(ant.angle)) < 0.35 && (ant.turnProgress ?? -1) < 0) {
              const landFloorY = world.findFloorYMM(ant.x, ant.y, 2.8);
              if (landFloorY !== null && landFloorY - ant.y <= 2.8 && this._isQueenHorizontalPoseClear(ant, world, ant.x, landFloorY - QUEEN_FOOT_MM, ant.facingLeft)) {
                continue;
              }
            }
            ant.surfacePlane = isQueen ? 1 : ((ant.z ?? 0) >= 0 ? -1 : 1);
            ant.surfaceHoldTimer = Math.max(ant.surfaceHoldTimer || 0, 0.45);
            ant.targetZ = ant.surfacePlane === 1 ? -4.4 : 4.4;
            ant.z = ant.targetZ;
            ant._needsGlassZLock = true;
            this._updateAntFrame3D(ant, world, moveDt, ant._preFramePos, true, postSolidObjects);
            snappedFinal = true;
          }
        }
      }
      if (snappedFinal) {
        resolvePhysicalCollisions(this, world, moveDt, {
          solidObjects: postSolidObjects,
          iterations: 80,
          lockSurfacePlaneZ: true,
          allowTeleportRepair: false,
        });
      }
    }

    // Align 3D yaw of underground food-pile workers to their actual post-collision travel vector
    // (only committing the updated frame if strictly clear of soil, dish, solid objects, and other ants).
    const syncDishBox = getWaterDishBox(world);
    for (const ant of this.ants) {
      if (
        ant.state === ANT_STATE.DEAD ||
        ant.caste === CASTE.QUEEN ||
        ant.state === ANT_STATE.NURSE ||
        (ant.surfacePlane || 0) !== 0 ||
        (ant.turnProgress ?? -1) >= 0 ||
        (ant._pileStepOffTimer || 0) <= 0 ||
        Math.abs(ant.z ?? 0) >= 3.15 ||
        !ant._stepStart
      ) {
        continue;
      }
      const totDx = ant.x - ant._stepStart.x;
      const totDy = ant.y - ant._stepStart.y;
      const totDz = (ant.z ?? 0) - ant._stepStart.z;
      const totFwd = totDx * Math.cos(ant.angle || 0) + totDy * Math.sin(ant.angle || 0);
      if (totFwd > 0.03 || (totFwd >= -0.02 && Math.abs(totDz) > 0.04)) {
        const trueDirZ = clamp(totDz / Math.max(0.06, Math.abs(totFwd)), -0.55, 0.55);
        ant._travelDirZ = (ant._travelDirZ || 0) + (trueDirZ - (ant._travelDirZ || 0)) * Math.min(1, moveDt * 18.0);
      } else if (ant._travelDirZ) {
        ant._travelDirZ *= Math.max(0, 1 - moveDt * 10.0);
        if (Math.abs(ant._travelDirZ) < 0.005) ant._travelDirZ = 0;
      }
      if (!ant._travelDirZ && Math.abs(ant.fz || 0) <= 0.02) continue;
      const savedFr = {
        nx: ant.nx,
        ny: ant.ny,
        nz: ant.nz,
        fx: ant.fx,
        fy: ant.fy,
        fz: ant.fz,
        frameSync: ant._frameSync ? { ...ant._frameSync } : undefined,
      };
      syncAntFrameOnManifold(ant, world, postSolidObjects);
      let ok = hasAllSpheresClearOfSoil(ant, world, ant.x, ant.y, ant.z ?? 0);
      if (ok && syncDishBox && antOverlapsWaterDish(ant, syncDishBox, 0)) ok = false;
      if (ok) {
        const nearPostObjs = getSolidObjectsInXRange(postSolidObjects, ant.x - 4.6, ant.x + 4.6);
        for (const obj of nearPostObjs) {
          if (obj.ref?.carriedBy === ant.id) continue;
          if (Math.abs(ant.x - obj.x) > obj.rx + 4.5 || Math.abs(ant.y - obj.y) > obj.ry + 4.5) continue;
          if (antOverlapsObject(ant, obj, 0)) {
            ok = false;
            break;
          }
        }
      }
      if (ok) {
        for (const other of this.ants) {
          if (other === ant || other.state === ANT_STATE.DEAD) continue;
          if (Math.abs(ant.x - other.x) > 9.0 || Math.abs(ant.y - other.y) > 9.0) continue;
          if (antsOverlap(ant, other, 0)) {
            ok = false;
            break;
          }
        }
      }
      if (!ok) {
        ant.nx = savedFr.nx;
        ant.ny = savedFr.ny;
        ant.nz = savedFr.nz;
        ant.fx = savedFr.fx;
        ant.fy = savedFr.fy;
        ant.fz = savedFr.fz;
        if (savedFr.frameSync === undefined) ant._frameSync = undefined;
        else ant._frameSync = savedFr.frameSync;
      }
    }

    // Stamp 3D surface frames to final resolved positions without rotating spheres post-collision;
    // if collision resolution changed surfacePlane/angle/facingLeft/turnProgress (converging on legacyPoseToFrame),
    // rebuild the frame from that exact converged legacy pose.
    const rebuiltAnts = [];
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      if (hasValidSyncedFrame(ant)) {
        stampFrameSync(ant);
      } else {
        ant._frameSync = undefined;
        ensureAntFrame(ant);
        rebuiltAnts.push(ant);
      }
      ant._preFrame = null;
    }
    for (const ant of rebuiltAnts) {
      postMutatedAnts.add(ant);
    }
    let needsRebuiltCollisionPass = false;
    if (postMutatedAnts.size > 0) {
      const rebuiltDishBox = getWaterDishBox(world);
      outerRebuilt: for (const ant of postMutatedAnts) {
        for (const other of this.ants) {
          if (other === ant || other.state === ANT_STATE.DEAD) continue;
          if (antsOverlap(ant, other, 0)) {
            needsRebuiltCollisionPass = true;
            break outerRebuilt;
          }
        }
        const nearRebuiltObjs = getSolidObjectsInXRange(postSolidObjects, ant.x - 6.9, ant.x + 6.9);
        for (const obj of nearRebuiltObjs) {
          if (antOverlapsObject(ant, obj, 0)) {
            needsRebuiltCollisionPass = true;
            break outerRebuilt;
          }
        }
        if (rebuiltDishBox && antOverlapsWaterDish(ant, rebuiltDishBox, 0)) {
          needsRebuiltCollisionPass = true;
          break;
        }
      }
    }
    if (needsRebuiltCollisionPass) {
      resolvePhysicalCollisions(this, world, moveDt, {
        solidObjects: postSolidObjects,
        iterations: 80,
        lockSurfacePlaneZ: true,
        allowTeleportRepair: false,
      });
      for (const ant of this.ants) {
        if (ant.state === ANT_STATE.DEAD) continue;
        if (hasValidSyncedFrame(ant)) {
          stampFrameSync(ant);
        } else {
          ant._frameSync = undefined;
          ensureAntFrame(ant);
        }
      }
    }

    // Final 3D gaster soil/rock clearance guard before legPhase reconciliation
    for (let pass = 0; pass < 3; pass++) {
      let needsGasterRecheck = false;
      for (const ant of this.ants) {
        if (ant.state === ANT_STATE.DEAD) continue;
        if (isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { useLiveFrame: true })) {
          const gOpts = {
            allowShift: true,
            maxShiftMM: ant.caste === CASTE.QUEEN ? 1.5 : 1.0,
            solidObjects: postSolidObjects,
            checkOverlaps: true,
            needsCollisionRecheck: false,
          };
          this._enforceGasterClearOfSoil3D(ant, world, gOpts);
          if (gOpts.needsCollisionRecheck) needsGasterRecheck = true;
        }
      }
      if (!needsGasterRecheck) break;
      resolvePhysicalCollisions(this, world, moveDt, {
        solidObjects: postSolidObjects,
        iterations: 80,
        lockSurfacePlaneZ: true,
        allowTeleportRepair: false,
      });
      for (const ant of this.ants) {
        if (ant.state === ANT_STATE.DEAD) continue;
        if (hasValidSyncedFrame(ant)) stampFrameSync(ant);
      }
    }

    // Final unsupported-floating guard in case late collision/gaster passes nudged an ant off a shaft lip
    let snappedPostFloat = false;
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD || (ant.surfacePlane || 0) !== 0 || ant._approachingGlass) continue;
      const isQueen = ant.caste === CASTE.QUEEN;
      const s = isQueen ? 4.45 : 2.75;
      const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
      if (world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s)) continue;
      if (hasSolidObjectFootSupport(ant, postSolidObjects, clearance)) continue;
      if (isQueen && ant.y > world.getSurfaceYMM(ant.x) + 1.5 && Math.abs(Math.sin(ant.angle)) < 0.35 && (ant.turnProgress ?? -1) < 0) {
        const landFloorY = world.findFloorYMM(ant.x, ant.y, 2.8);
        if (landFloorY !== null && landFloorY - ant.y <= 2.8 && this._isQueenHorizontalPoseClear(ant, world, ant.x, landFloorY - QUEEN_FOOT_MM, ant.facingLeft)) {
          continue;
        }
      }
      let recovered = false;
      if (ant._stepStart) {
        const st = ant._stepStart;
        for (const frac of [0.5, 1.0]) {
          const cx = ant.x + (st.x - ant.x) * frac;
          const cy = ant.y + (st.y - ant.y) * frac;
          if (world.isSolidMM(cx, cy)) continue;
          if (!world.hasSoilFootSupport(cx, cy, ant.angle, ant.facingLeft, clearance, s)) continue;
          if (!hasAllSpheresClearOfSoil(ant, world, cx, cy, ant.z ?? 0)) continue;
          if (wouldAntOverlapAt(ant, cx, cy, ant.z ?? 0, postSolidObjects, this.ants, postDishBox)) continue;
          ant.x = cx;
          ant.y = cy;
          if (hasValidSyncedFrame(ant)) stampFrameSync(ant);
          recovered = true;
          break;
        }
      }
      if (!recovered) {
        ant.surfacePlane = isQueen ? 1 : ((ant.z ?? 0) >= 0 ? -1 : 1);
        ant.surfaceHoldTimer = Math.max(ant.surfaceHoldTimer || 0, 0.45);
        ant.targetZ = ant.surfacePlane === 1 ? -4.4 : 4.4;
        ant.z = ant.targetZ;
        ant._needsGlassZLock = true;
        this._updateAntFrame3D(ant, world, moveDt, ant._preFramePos, true, postSolidObjects);
        snappedPostFloat = true;
      }
    }
    if (snappedPostFloat) {
      resolvePhysicalCollisions(this, world, moveDt, {
        solidObjects: postSolidObjects,
        iterations: 60,
        lockSurfacePlaneZ: true,
        allowTeleportRepair: false,
      });
      for (const ant of this.ants) {
        if (ant.state === ANT_STATE.DEAD) continue;
        if (hasValidSyncedFrame(ant)) stampFrameSync(ant);
        if (isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { useLiveFrame: true })) {
          this._enforceGasterClearOfSoil3D(ant, world, {
            allowShift: true,
            maxShiftMM: ant.caste === CASTE.QUEEN ? 1.5 : 1.0,
            solidObjects: postSolidObjects,
            checkOverlaps: true,
          });
        }
      }
    }

    // Cancel EXCAVATE_DIG if collision separation pushed the worker away from her soil wall
    for (const ant of this.ants) {
      if (
        ant.state === ANT_STATE.EXCAVATE_DIG &&
        ant.digTargetX !== null &&
        ant.digTargetY !== null &&
        (!world.isSolidMM(ant.digTargetX, ant.digTargetY) ||
          dist(ant.x, ant.y, ant.digTargetX, ant.digTargetY) > 3.65)
      ) {
        ant.state = ANT_STATE.EXCAVATE_SEEK;
        ant.stateTimer = Math.min(ant.stateTimer || 4, 4);
      }
    }

    // Cancel TROPHALLAXIS cleanly if collision separation broke mandible-to-mandible contact or pairing
    for (const ant of this.ants) {
      if (ant.state !== ANT_STATE.TROPHALLAXIS) continue;
      if (ant._trophRole === 1) {
        const partner =
          ant.partnerId != null
            ? this.ants.find(
                (o) =>
                  o.id === ant.partnerId &&
                  o.state === ANT_STATE.TROPHALLAXIS &&
                  o.partnerId === ant.id
              )
            : null;
        if (!partner || !this._canEngageTrophallaxis(ant, partner, world, { maintain: true })) {
          this._endTrophallaxisPair(ant, partner, rng, world, env, avgEnergy);
        }
      } else if (ant._trophRole === 2) {
        const giver =
          ant.partnerId != null
            ? this.ants.find(
                (o) =>
                  o.id === ant.partnerId &&
                  o.state === ANT_STATE.TROPHALLAXIS &&
                  o._trophRole === 1 &&
                  o.partnerId === ant.id
              )
            : null;
        if (!giver) {
          this._endTrophallaxisPair(null, ant, rng, world, env, avgEnergy);
        }
      } else {
        this._endTrophallaxisPair(null, ant, rng, world, env, avgEnergy);
      }
    }

    // Reconcile legPhase and _visSpeed against final post-collision 3D displacement & rotation
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD || !ant._stepStart) continue;
      const isQueen = ant.caste === CASTE.QUEEN;
      const st = ant._stepStart;
      const netMoved = Math.hypot(ant.x - st.x, ant.y - st.y, (ant.z ?? 0) - st.z);
      const dAng = Math.abs(angleDiff(st.angle ?? ant.angle, ant.angle));
      const rotArc = dAng * (isQueen ? 1.45 : 0.90);
      const effectiveArc = Math.max(netMoved, rotArc);
      const legRate = isQueen ? 3.0 : 4.8;
      const dLp = ant.legPhase - (st.legPhase ?? ant.legPhase);
      const maxVisSpeed = isQueen ? 5.5 : 9.0;
      const maxDlpStep = isQueen ? 1.2 : 2.0;
      const needDlp = Math.min(effectiveArc * legRate, maxDlpStep);
      const isTurning = (ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1;

      if (effectiveArc > 0.008) {
        if (dLp < needDlp) {
          ant.legPhase += needDlp - dLp;
        }
        ant._visSpeed = Math.min(maxVisSpeed, Math.max(ant.speed || 0, effectiveArc / Math.max(moveDt, 0.001)));
      } else if (isTurning) {
        ant._visSpeed = Math.min(maxVisSpeed, Math.max(ant.speed || 0, 0.5));
      } else {
        ant._visSpeed = dLp > 0.004 ? Math.min(maxVisSpeed, ant.speed || 0) : 0;
      }
    }

    // Sync carried-object mandible poses after final resolved positions
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      this._syncCarriedObject(ant);
    }

    // 5. Periodic colony-wide checks (e.g. starvation journal notice, digTip health)
    this._colonyCheckAccum += dtSec;
    if (this._colonyCheckAccum >= 60) {
      this._colonyCheckAccum = 0;
      if (this.ants.length > 0 && avgEnergy < 0.28 && !hasEdibleFood && this._starveLogCooldown <= 0) {
        this.logEvent(
          'warning',
          'Food reserves are critically depleted! Workers are conserving energy and prioritizing the queen.',
          wallMs
        );
        this._starveLogCooldown = 12 * 3600;
      }
      this._maintainDigTips(world, rng);
    }
  }

  _computeAvgEnergy() {
    if (this.ants.length === 0) return 0;
    let sum = 0;
    let n = 0;
    for (const a of this.ants) {
      if (a.state !== ANT_STATE.DEAD) {
        sum += a.energy;
        n++;
      }
    }
    return n > 0 ? sum / n : 0;
  }

  _stepEntityGravity(world, moveDt) {
    if (!world || moveDt <= 0) return false;
    const G = 260;
    const MAX_VY = 90;
    let anyMoved = false;

    const skipFood = matchesFoodEquil(this, world, this._foodGravityEquil);
    if (!skipFood) {
      const uncarriedFood = [];
      for (const f of this.food) {
        if (f.carriedBy !== null && f.carriedBy !== undefined) {
          if (f._noRiseCy !== undefined) f._noRiseCy = undefined;
          if (f._noRiseTicks !== undefined) f._noRiseTicks = undefined;
          continue;
        }
        if (f.type === FOOD_TYPE.WATER) continue;
        const b = getFoodBounds(f);
        if (b) uncarriedFood.push({ f, bounds: b });
      }
      uncarriedFood.sort((a, b) => b.bounds.y - a.bounds.y || a.f.id - b.f.id);

      if (!this._foodSettleSig) this._foodSettleSig = new Map();
      const liveIds = new Set();
      const allBuckets = createFoodXBuckets();
      for (let i = 0; i < uncarriedFood.length; i++) {
        const e = uncarriedFood[i];
        liveIds.add(e.f.id);
        insertFoodXBucket(allBuckets, e.bounds);
      }
      for (const k of this._foodSettleSig.keys()) {
        if (!liveIds.has(k)) this._foodSettleSig.delete(k);
      }

      const dishBox = getWaterDishBox(world);
      const processedBuckets = createFoodXBuckets();
      const processedIds = new Set();
      const localSupScratch = [];
      const allNearScratch = [];
      const restSupScratch = [];
      const restLocalScratch = [];
      let anyFallingOrNoRise = false;

      for (const entry of uncarriedFood) {
        const f = entry.f;
        let bounds = entry.bounds;
        let movedThisItem = false;
        const restOff = this._foodRestOffsetMM(f.type);
        const surfY = world.getSurfaceYMM(f.x);
        const buriedInSurfaceSpoil =
          !f.stored &&
          !world.isOpenShaftMouthAt(f.x) &&
          world.isSolidMM(f.x, f.y) &&
          (world.getSoilMM(f.x, f.y) === SOIL.SPOIL || f.y <= world.getNaturalSurfaceYMM(f.x) + 2.5);
        const onClosedSurface =
          !f.stored && !world.isOpenShaftMouthAt(f.x) && (f.y <= surfY + 2.5 || buriedInSurfaceSpoil);
        const solidFloorY = onClosedSurface
          ? surfY
          : world.findFloorYMM(f.x, f.y, WORLD.HEIGHT_MM);
        if (solidFloorY === null) {
          if (f._vy !== undefined) f._vy = undefined;
          if (f._falling !== undefined) f._falling = undefined;
          insertFoodXBucket(processedBuckets, bounds);
          processedIds.add(f.id);
          continue;
        }

        if (this._isSolidFoodType(f.type)) {
          const ceilY = onClosedSurface
            ? null
            : world.findCeilingYMM(f.x, Math.min(solidFloorY - 0.5, f.y), 24);
          const localSup = queryFoodXBuckets(processedBuckets, f.x - 7.0, f.x + 7.0, localSupScratch);
          const sup = computeFoodSupportAt(f, bounds, f.x, bounds.z, f.y, ceilY, localSup, world, dishBox, {
            forceSurfaceFloor: onClosedSurface,
          });
          let supportY = sup ? sup.simY : solidFloorY - restOff;

          if (f.y < supportY - 0.04) {
            // Case 1: Airborne
            f._falling = true;
            f._vy = Math.min(MAX_VY, (f._vy || 0) + G * moveDt);
            const prevY = f.y;
            f.y = Math.min(f.y + f._vy * moveDt, supportY);
            bounds = getFoodBounds(f);
            if (bounds) {
              const preX = f.x;
              const preZ = bounds.z;
              const antHit = resolveFallingObjectAgainstAnts(f, bounds, this, world);
              if (antHit?.adjusted) {
                const adjSupList = queryFoodXBuckets(processedBuckets, f.x - 8.5, f.x + 8.5, restSupScratch);
                let sup2 = computeFoodSupportAt(
                  f,
                  bounds,
                  f.x,
                  bounds.z,
                  f.y,
                  ceilY,
                  adjSupList,
                  world,
                  dishBox,
                  { forceSurfaceFloor: onClosedSurface }
                );
                if (sup2 && sup2.simY < prevY - 0.15) {
                  const { minZ, maxZ } = getFoodZLimits(f);
                  const oppZ = clamp(2 * preZ - bounds.z, minZ, maxZ);
                  if (Math.abs(oppZ - bounds.z) > 0.05) {
                    const oppSupList = queryFoodXBuckets(processedBuckets, preX - 8.5, preX + 8.5, restLocalScratch);
                    const supOpp = computeFoodSupportAt(
                      f,
                      bounds,
                      preX,
                      oppZ,
                      f.y,
                      ceilY,
                      oppSupList,
                      world,
                      dishBox,
                      { forceSurfaceFloor: onClosedSurface }
                    );
                    if (supOpp && supOpp.simY >= prevY - 0.15) {
                      f.x = preX;
                      f.z = oppZ;
                      bounds.x = preX;
                      bounds.z = oppZ;
                      sup2 = supOpp;
                    }
                  }
                }
                if (sup2) {
                  supportY = sup2.simY < prevY - 0.15 ? Math.max(prevY, sup2.simY) : sup2.simY;
                  if (f.y > supportY) f.y = supportY;
                }
              }
              if (antHit && antHit.supportY !== null && antHit.supportY < supportY) {
                supportY = Math.max(prevY, antHit.supportY);
                if (f.y >= supportY) f.y = supportY;
              }
            }
            if (f.y >= supportY - 1e-4) {
              f.y = supportY;
              bounds = getFoodBounds(f);
              if (sup?.supportedByFalling) {
                f._vy = Math.min(f._vy, sup.supportedBy.ref._vy || 0);
              } else {
                f._vy = undefined;
                f._falling = undefined;
                this._foodSettleSig.delete(f.id);
                if (bounds && sup?.supportedBy !== null) {
                  const settled = settleFoodGrainOnPile(
                    f,
                    bounds,
                    bounds.bottomY,
                    ceilY,
                    null,
                    world,
                    dishBox,
                    {
                      maxRollSteps: Math.max(4, Math.round(moveDt * 48)),
                      forceSurfaceFloor: onClosedSurface,
                      maxRiseCy: Number.isFinite(f._noRiseCy) ? f._noRiseCy : undefined,
                      supportingXBuckets: processedBuckets,
                    }
                  );
                  if (settled) {
                    f.x = settled.x;
                    f.y = settled.simY;
                    f.z = settled.z;
                  }
                }
              }
            }
            movedThisItem = true;
            anyMoved = true;
          } else if (f.y > supportY + 0.02) {
            // Case 2: Embedded below support
            f._vy = undefined;
            f._falling = undefined;
            const settled = settleFoodGrainOnPile(
              f,
              bounds,
              bounds.bottomY,
              ceilY,
              null,
              world,
              dishBox,
              {
                maxRollSteps: 12,
                forceSurfaceFloor: onClosedSurface,
                maxRiseCy: Number.isFinite(f._noRiseCy) ? f._noRiseCy : undefined,
                supportingXBuckets: processedBuckets,
              }
            );
            if (settled) {
              f.x = settled.x;
              f.y = settled.simY;
              f.z = settled.z;
            } else if (!(Number.isFinite(f._noRiseCy) && sup && sup.cy < f._noRiseCy)) {
              f.y = supportY;
            }
            this._foodSettleSig.delete(f.id);
            movedThisItem = true;
            anyMoved = true;
          } else {
            // Case 3: Resting
            if (f._vy !== undefined) f._vy = undefined;
            if (f._falling !== undefined) f._falling = undefined;
            if (sup && sup.supportedBy !== null && !sup.supportedByFalling) {
              queryFoodXBuckets(processedBuckets, f.x - 10.5, f.x + 10.5, restSupScratch);
              queryFoodXBuckets(allBuckets, f.x - 8.5, f.x + 8.5, allNearScratch);
              for (let i = 0; i < allNearScratch.length; i++) {
                const ob = allNearScratch[i];
                if (processedIds.has(ob.ref.id) || ob.ref.id === f.id || ob.ref?._falling) continue;
                if (Math.abs(ob.x - f.x) > 8.5) continue;
                if (ob.bottomY < bounds.topY - 0.08) continue;
                const ax = bounds.rx + ob.rx + 0.012;
                const az = bounds.rz + ob.rz + 0.012;
                const ux = (f.x - ob.x) / ax;
                const uz = (bounds.z - ob.z) / az;
                if (ux * ux + uz * uz >= 1.0) {
                  restSupScratch.push(ob);
                }
              }
              restLocalScratch.length = 0;
              let sum = 0;
              for (let i = 0; i < restSupScratch.length; i++) {
                const b = restSupScratch[i];
                if (Math.abs(b.x - f.x) <= 7.0) {
                  restLocalScratch.push(b);
                  sum += b.x + b.y + b.z + b.rx + b.ry + b.rz;
                }
              }
              const sig = `${Math.round(f.x * 100)},${Math.round(f.y * 100)},${Math.round(bounds.z * 100)}|${restLocalScratch.length}|${Math.round(sum * 100)}`;
              if (this._foodSettleSig.get(f.id) !== sig) {
                const settled = settleFoodGrainOnPile(
                  f,
                  bounds,
                  bounds.bottomY,
                  ceilY,
                  restSupScratch,
                  world,
                  dishBox,
                  {
                    maxRollSteps: Math.max(4, Math.round(moveDt * 48)),
                    forceSurfaceFloor: onClosedSurface,
                    maxRiseCy: Number.isFinite(f._noRiseCy) ? f._noRiseCy : undefined,
                  }
                );
                if (
                  settled &&
                  (Math.abs(settled.x - f.x) > 1e-4 ||
                    Math.abs(settled.simY - f.y) > 1e-4 ||
                    Math.abs(settled.z - bounds.z) > 1e-4)
                ) {
                  f.x = settled.x;
                  f.y = settled.simY;
                  f.z = settled.z;
                  this._foodSettleSig.delete(f.id);
                  movedThisItem = true;
                  anyMoved = true;
                } else {
                  this._foodSettleSig.set(f.id, sig);
                }
              }
            }
          }
        } else {
          // Honeydew droplet: simple floor gravity drop
          let supportY = solidFloorY - restOff;
          if (f.y < supportY - 0.08) {
            f._falling = true;
            f._vy = Math.min(MAX_VY, (f._vy || 0) + G * moveDt);
            const nextY = f.y + f._vy * moveDt;
            const prevY = f.y;
            f.y = Math.min(nextY, supportY);
            const fBounds = getFoodBounds(f);
            if (fBounds) {
              const antHit = resolveFallingObjectAgainstAnts(f, fBounds, this, world);
              if (antHit && antHit.supportY !== null && antHit.supportY < supportY) {
                supportY = Math.max(prevY, antHit.supportY);
                if (f.y >= supportY) f.y = supportY;
              }
            }
            if (f.y >= supportY) {
              f.y = supportY;
              f._vy = undefined;
              f._falling = undefined;
            }
            movedThisItem = true;
            anyMoved = true;
          } else if (f.y > supportY + 0.08 && (onClosedSurface || world.isSolidMM(f.x, f.y))) {
            f.y = supportY;
            f._vy = undefined;
            f._falling = undefined;
            movedThisItem = true;
            anyMoved = true;
          } else {
            if (f._vy !== undefined) f._vy = undefined;
            if (f._falling !== undefined) f._falling = undefined;
          }
        }

        if (!f._falling && f._noRiseTicks > 0) {
          f._noRiseTicks -= 1;
          if (f._noRiseTicks <= 0) {
            f._noRiseTicks = undefined;
            f._noRiseCy = undefined;
          }
        }
        if (f._falling || (f._noRiseTicks || 0) > 0 || Number.isFinite(f._noRiseCy)) {
          anyFallingOrNoRise = true;
        }

        const finalBounds = movedThisItem ? getFoodBounds(f) : bounds;
        if (finalBounds) {
          insertFoodXBucket(processedBuckets, finalBounds);
          processedIds.add(f.id);
        }
      }

      if (anyMoved) {
        this._foodGravityEquil = null;
        this._foodCollisionEquil = null;
      } else if (!anyFallingOrNoRise) {
        this._foodGravityEquil = captureFoodEquil(this, world);
      } else {
        this._foodGravityEquil = null;
      }
    }

    const terrainSeq = world._terrainChangeSeq || 0;
    const eqBC = this._broodCorpseEquil;
    let skipBroodCorpse = false;
    if (eqBC && eqBC.terrainSeq === terrainSeq) {
      let bk = 0;
      let ck = 0;
      let match = true;
      for (let i = 0; i < this.brood.length; i++) {
        const b = this.brood[i];
        if (b.carriedBy !== null && b.carriedBy !== undefined) continue;
        if (b._falling || bk >= eqBC.bCount || eqBC.bIds[bk] !== (b.id | 0) || eqBC.bXs[bk] !== b.x || eqBC.bYs[bk] !== b.y || eqBC.bZs[bk] !== (Number.isFinite(b.z) ? b.z : -999999) || eqBC.bStages[bk] !== b.stage) {
          match = false;
          break;
        }
        bk++;
      }
      if (match && bk === eqBC.bCount) {
        for (let i = 0; i < this.corpses.length; i++) {
          const c = this.corpses[i];
          if (c.carriedBy !== null && c.carriedBy !== undefined) continue;
          if (c._falling || ck >= eqBC.cCount || eqBC.cIds[ck] !== (c.id | 0) || eqBC.cXs[ck] !== c.x || eqBC.cYs[ck] !== c.y || eqBC.cZs[ck] !== (Number.isFinite(c.z) ? c.z : -999999)) {
            match = false;
            break;
          }
          ck++;
        }
        if (match && ck === eqBC.cCount) skipBroodCorpse = true;
      }
    }

    if (!skipBroodCorpse) {
      let bcMoved = false;
      let bcFalling = false;
      const stepSimpleGravity = (list, restOff, isCorpse = false) => {
        for (const item of list) {
          if (item.carriedBy !== null && item.carriedBy !== undefined) continue;
          if (
            !world.isOpenShaftMouthAt(item.x) &&
            world.isSolidMM(item.x, item.y) &&
            (world.getSoilMM(item.x, item.y) === SOIL.SPOIL ||
              item.y <= world.getNaturalSurfaceYMM(item.x) + 2.5)
          ) {
            item.y = world.getSurfaceYMM(item.x) - restOff;
            item._vy = undefined;
            item._falling = undefined;
            anyMoved = true;
            bcMoved = true;
            continue;
          }
          const solidFloorY = world.findFloorYMM(item.x, item.y, WORLD.HEIGHT_MM);
          if (solidFloorY === null) {
            if (item._vy !== undefined) item._vy = undefined;
            if (item._falling !== undefined) item._falling = undefined;
            continue;
          }
          let supportY = solidFloorY - restOff;
          if (item.y < supportY - 0.08) {
            item._falling = true;
            item._vy = Math.min(MAX_VY, (item._vy || 0) + G * moveDt);
            const nextY = item.y + item._vy * moveDt;
            const prevY = item.y;
            item.y = Math.min(nextY, supportY);
            const b = isCorpse ? getCorpseBounds(item) : {
              kind: 'brood',
              climbable: true,
              x: item.x,
              y: item.y,
              z: getBroodZ(item),
              rx: item.stage === BROOD_STAGE.PUPA ? 1.30 : 0.78,
              ry: item.stage === BROOD_STAGE.EGG ? 0.46 : 0.54,
              rz: item.stage === BROOD_STAGE.PUPA ? 0.52 : 0.46,
              topY: item.y - (item.stage === BROOD_STAGE.EGG ? 0.46 : 0.54),
              bottomY: item.y + (item.stage === BROOD_STAGE.EGG ? 0.46 : 0.54),
              ref: item,
            };
            if (b) {
              const antHit = resolveFallingObjectAgainstAnts(item, b, this, world);
              if (antHit && antHit.supportY !== null && antHit.supportY < supportY) {
                supportY = Math.max(prevY, antHit.supportY);
                if (item.y >= supportY) item.y = supportY;
              }
            }
            if (item.y >= supportY) {
              item.y = supportY;
              item._vy = undefined;
              item._falling = undefined;
            } else {
              bcFalling = true;
            }
            anyMoved = true;
            bcMoved = true;
          } else {
            if (item._vy !== undefined) item._vy = undefined;
            if (item._falling !== undefined) item._falling = undefined;
          }
        }
      };

      stepSimpleGravity(this.brood, 0.55, false);
      stepSimpleGravity(this.corpses, 0.60, true);
      if (bcMoved || bcFalling) {
        this._broodCorpseEquil = null;
      } else {
        const bIds = [], bXs = [], bYs = [], bZs = [], bStages = [];
        for (const b of this.brood) {
          if (b.carriedBy !== null && b.carriedBy !== undefined) continue;
          bIds.push(b.id | 0); bXs.push(b.x); bYs.push(b.y); bZs.push(Number.isFinite(b.z) ? b.z : -999999); bStages.push(b.stage);
        }
        const cIds = [], cXs = [], cYs = [], cZs = [];
        for (const c of this.corpses) {
          if (c.carriedBy !== null && c.carriedBy !== undefined) continue;
          cIds.push(c.id | 0); cXs.push(c.x); cYs.push(c.y); cZs.push(Number.isFinite(c.z) ? c.z : -999999);
        }
        this._broodCorpseEquil = {
          terrainSeq,
          bCount: bIds.length, bIds, bXs, bYs, bZs, bStages,
          cCount: cIds.length, cIds, cXs, cYs, cZs,
        };
      }
    }

    return anyMoved;
  }

  _stepFood(dtSec, world, rng, wallMs) {
    const clearCarrier = (f) => {
      if (f.carriedBy === null || f.carriedBy === undefined) return;
      const carrier = this.ants.find((a) => a.id === f.carriedBy);
      if (carrier && carrier.carryingId === f.id) {
        carrier.carrying = CARRY.NONE;
        carrier.carryingId = null;
        carrier.carryingMeta = 0;
      }
      f.carriedBy = null;
    };
    const keep = [];
    for (const f of this.food) {
      if (f.mass <= 0.01) {
        clearCarrier(f);
        continue;
      }
      f.ageSec += dtSec;

      if (f.type === FOOD_TYPE.WATER) {
        const evap = Math.max(1, f.evapSec || 28);
        if (f.ageSec >= evap) {
          clearCarrier(f);
          continue;
        }
        const soakFrac = Math.min(1, dtSec / evap);
        f.mass = Math.max(0, f.maxMass * (1 - f.ageSec / evap));
        if (world) world.addWater(f.x, soakFrac * 0.65);
        if (f.mass <= 0.01) {
          clearCarrier(f);
          continue;
        }
        keep.push(f);
        continue;
      }

      if (f.type === FOOD_TYPE.CHAFF) {
        if (f.onMidden) {
          f.middenAgeSec = (f.middenAgeSec || 0) + dtSec;
          if (f.middenAgeSec >= BIO.CHAFF_MIDDEN_DECAY_SEC) {
            clearCarrier(f);
            continue;
          }
        } else if (f.carriedBy === null && f.ageSec >= 10 * DAY_SEC) {
          clearCarrier(f);
          continue;
        }
        keep.push(f);
        continue;
      }

      if (!f.spoiled && f.spoilSec && f.ageSec >= f.spoilSec) {
        // Stored dry seeds last longer inside granary
        if (!(f.stored && f.type === FOOD_TYPE.SEEDS && f.ageSec < f.spoilSec * 2.2)) {
          f.spoiled = true;
          if (f.type !== FOOD_TYPE.SEEDS) {
            this.logEvent('colony', `Uneaten ${f.type} has spoiled and workers will clear it to the midden.`, wallMs);
          }
        }
      }
      if (f.spoiled && !f.portable && f.ageSec >= (f.spoilSec || 0) + 3 * DAY_SEC) {
        clearCarrier(f);
        continue;
      }
      if (f.spoiled && f.onMidden) {
        f.middenAgeSec = (f.middenAgeSec || 0) + dtSec;
        if (f.middenAgeSec >= BIO.SPOILED_FOOD_DECAY_SEC) {
          clearCarrier(f);
          continue;
        }
      }
      keep.push(f);
    }
    this.food = keep;
  }

  _stepCorpses(world, dtSec) {
    const keep = [];
    for (const c of this.corpses) {
      c.deadSec += dtSec;
      if (c.deadSec >= BIO.CORPSE_DECAY_SEC) continue;
      // Corpses do not emit mandibular alarm pheromone (4-methyl-3-heptanone);
      // low-volatility oleic/linoleic acids accumulate locally after necromone onset (Wilson et al. 1958).
      keep.push(c);
    }
    this.corpses = keep;
  }

  _stepBrood(world, dtSec, rng, env, wallMs) {
    const broodTempScale = thermalScale(env?.tempC ?? BIO.REF_TEMP_C, BIO.BROOD_Q10);
    const keep = [];
    for (const b of this.brood) {
      const m = world.getMoistureMM(b.x, b.y);
      const pref = BIO.BROOD_MOISTURE[b.stage] || BIO.BROOD_MOISTURE[BROOD_STAGE.LARVA];
      if (m < pref.min) {
        b.drySec += dtSec;
      } else {
        b.drySec = Math.max(0, b.drySec - dtSec * 2);
      }

      // Stage-specific desiccation tolerance
      if (b.drySec > pref.maxDrySec) {
        continue;
      }

      // Emit gentle brood pheromone in nursery
      if (b.carriedBy === null && dtSec >= 0.05) {
        world.depositPheromone('brood', b.x, b.y, Math.min(0.15, dtSec * 0.002));
      }

      if (b.stage === BROOD_STAGE.EGG) {
        b.progress += (dtSec / BIO.EGG_DURATION_SEC) * broodTempScale;
        if (b.progress >= 1.0) {
          b.stage = BROOD_STAGE.LARVA;
          b.progress = 0;
          b.nutrition = 0.72;
        }
      } else if (b.stage === BROOD_STAGE.LARVA) {
        b.nutrition = Math.max(0, b.nutrition - BIO.LARVA_HUNGER_PER_SEC * dtSec);
        if (b.nutrition > 0.12) {
          const growthScale = 0.4 + b.nutrition * 0.6;
          b.progress += (dtSec / BIO.LARVA_DURATION_SEC) * growthScale * broodTempScale;
          if (b.progress >= 1.0) {
            b.stage = BROOD_STAGE.PUPA;
            b.progress = 0;
          }
        } else if (b.nutrition <= 0 && b.drySec > 120) {
          // Starved larva dies
          continue;
        }
      } else if (b.stage === BROOD_STAGE.PUPA) {
        const wetPenalty = m > 0.85 ? 0.75 : 1.0;
        b.progress += (dtSec / BIO.PUPA_DURATION_SEC) * broodTempScale * wetPenalty;
        if (b.progress >= 1.0) {
          // Hatch callow worker!
          const royal = world.chambers.find((c) => c.type === 'royal') || world.chambers[0];
          const callow = this._createAnt(
            CASTE.WORKER,
            b.x,
            b.y,
            rng.range(0, Math.PI * 2),
            0, // ageSec = 0 (callow!)
            rng,
            {
              energy: 0.78,
              cropCarbs: 0.25,
              cropProtein: 0.15,
              hydration: 0.85,
              state: ANT_STATE.NURSE,
              homeChamberId: royal ? royal.id : null,
            }
          );
          this.ants.push(callow);
          this.stats.totalWorkersHatched++;
          this.logEvent('colony', 'A pale callow worker has eclosed from her pupa in the nursery.', wallMs);
          continue;
        }
      }
      keep.push(b);
    }
    this.brood = keep;
  }

  _stepMetabolism(ant, world, dtSec, env) {
    const isQueen = ant.caste === CASTE.QUEEN;
    let mult = BIO.MULT_NURSE;
    if (ant.state === ANT_STATE.REST) mult = BIO.MULT_REST;
    else if (
      ant.state === ANT_STATE.PATROL ||
      ant.state === ANT_STATE.FORAGE ||
      ant.state === ANT_STATE.EXCAVATE_DIG ||
      ant.state === ANT_STATE.CARRY_SPOIL ||
      ant.state === ANT_STATE.RETURN_FOOD ||
      ant.state === ANT_STATE.NECROPHORESIS
    ) {
      mult = BIO.MULT_ACTIVE;
    }
    if (ant.energy < 0.3) mult *= BIO.MULT_STARVING;

    // Exponential Q10 thermal scaling relative to 21.5°C (Lighton 1993, 1994)
    const tempScale = thermalScale(env?.tempC ?? BIO.REF_TEMP_C, BIO.METABOLIC_Q10);
    const burnRate = isQueen ? BIO.QUEEN_ENERGY_PER_SEC : BIO.WORKER_BASAL_ENERGY_PER_SEC;
    ant.energy = Math.max(0, ant.energy - burnRate * mult * tempScale * dtSec);

    // Digest crop carbs (yielding endogenous metabolic water) and protein if very hungry
    if (ant.energy < 0.85 && ant.cropCarbs > 0.001) {
      const digest = Math.min(ant.cropCarbs, BIO.DIGEST_CARBS_PER_SEC * dtSec);
      ant.cropCarbs -= digest;
      ant.energy = Math.min(1.0, ant.energy + digest * 1.15);
      ant.hydration = Math.min(1.0, ant.hydration + digest * BIO.METABOLIC_WATER_PER_CARB);
    }
    if (ant.energy < 0.4 && ant.cropProtein > 0.001) {
      const digestP = Math.min(ant.cropProtein, BIO.DIGEST_PROTEIN_PER_SEC * dtSec);
      ant.cropProtein -= digestP;
      ant.energy = Math.min(1.0, ant.energy + digestP * 0.9);
    }

    // Hydration loss (slower inside humid chambers, scaled by metabolic activity)
    const m = world.getMoistureMM(ant.x, ant.y);
    const isSurface = ant.y <= world.getSurfaceYMM(ant.x) + 2;
    const humFactor = !isSurface && m >= BIO.HYDRATION_HUMID_THRESHOLD ? BIO.HYDRATION_HUMID_FACTOR : 1.0;
    const actHydMult =
      ant.state === ANT_STATE.REST
        ? BIO.HYDRATION_REST_MULT
        : mult >= BIO.MULT_ACTIVE
        ? BIO.HYDRATION_ACTIVE_MULT
        : 1.0;
    ant.hydration = Math.max(
      0,
      ant.hydration - BIO.HYDRATION_LOSS_DRY_PER_SEC * humFactor * actHydMult * tempScale * dtSec
    );

    // Workers drinking slightly from damp sand floor inside nest
    if (!isSurface && m >= 0.65 && ant.hydration < 0.65) {
      ant.hydration = Math.min(0.68, ant.hydration + 0.00008 * dtSec);
    }

    if (ant.energy <= 0) return 'starvation';
    if (ant.hydration <= 0) return 'dehydration';
    if (ant.ageSec >= ant.maxAgeSec) return 'old_age';
    return null;
  }

  _killAnt(ant, world, reason, wallMs) {
    // Release any carried item safely onto the floor
    this._dropCarriedObject(ant, world);
    ant.state = ANT_STATE.DEAD;
    this.stats.totalDeaths++;
    if (reason === 'starvation') this.stats.starvationDeaths++;
    else if (reason === 'dehydration') this.stats.dehydrationDeaths++;
    else this.stats.oldAgeDeaths++;

    const onMidden = Math.abs(ant.x - world.middenX) < 16 && ant.y <= world.getSurfaceYMM(ant.x) + 3;
    this.corpses.push({
      id: this._nextCorpseId++,
      caste: ant.caste,
      x: ant.x,
      y: ant.y,
      z: clamp(ant.z ?? -0.6, -3.2, 3.2),
      angle: ant.angle,
      deadSec: 0,
      onMidden,
      carriedBy: null,
    });

    if (ant.caste === CASTE.QUEEN) {
      this.logEvent('critical', `The colony queen has died (${reason.replace('_', ' ')}).`, wallMs);
    } else if (reason === 'starvation' && this.stats.starvationDeaths % 5 === 1) {
      this.logEvent(
        'warning',
        `A worker died of starvation (${this.stats.starvationDeaths} starvation losses total).`,
        wallMs
      );
    } else if (reason === 'dehydration' && this.stats.dehydrationDeaths % 5 === 1) {
      this.logEvent('warning', 'A worker died from dehydration. Add water to moisten the nest.', wallMs);
    }
  }

  _dropCarriedObject(ant, world) {
    if (ant.carrying === CARRY.NONE) return;
    const onSurface = world && ant.y <= world.getSurfaceYMM(ant.x) + 3.0;
    if (this._isFoodCarry(ant.carrying)) {
      const f = this.food.find((it) => it.id === ant.carryingId);
      if (f) {
        this._placeReleasedFood(ant, f, world, {
          onSurface,
          maxHorizontalDrift: 2.0,
          maxZDrift: 0.25,
        });
      }
    } else if (ant.carrying === CARRY.EGG || ant.carrying === CARRY.LARVA || ant.carrying === CARRY.PUPA) {
      const b = this.brood.find((it) => it.id === ant.carryingId);
      if (b) {
        b.carriedBy = null;
        b.x = ant.x;
        b.y = ant.y;
        b.z = clamp(ant.z ?? getBroodZ(b), -3.2, 3.2);
      }
    } else if (ant.carrying === CARRY.CORPSE) {
      const c = this.corpses.find((it) => it.id === ant.carryingId);
      if (c) {
        c.carriedBy = null;
        c.z = clamp(ant.z ?? getCorpseZ(c), -3.2, 3.2);
        if (onSurface) {
          c.x = this._keepClearOfWaterDishX(ant.x, world, 2.2);
          c.y = world.getSurfaceYMM(c.x) - 0.6;
        } else {
          c.x = ant.x;
          c.y = ant.y;
        }
      }
    }
    ant.carrying = CARRY.NONE;
    ant.carryingId = null;
    ant.carryingMeta = 0;
    ant._refuseFoodId = null;
    ant._relocateFoodId = null;
    ant._millSeedId = null;
    ant._millProgress = 0;
  }

  _getEffectiveLight(env) {
    if (this._lastLightMode === 'on') return 0.95;
    if (this._lastLightMode === 'off' || this._lastLightMode === 'red') return 0.08;
    return env?.light ?? 0.85;
  }

  _sampleSurfaceTrailSide(world, side) {
    const offsets = [4, 10, 16, 24];
    const weights = [0.35, 0.30, 0.20, 0.15];
    let sum = 0;
    for (let i = 0; i < offsets.length; i++) {
      const sx = clamp(
        world.entranceX + side * offsets[i],
        WORLD.WALL_MARGIN_MM + 2,
        WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2
      );
      sum += world.getPheromone('trail', sx, world.getSurfaceYMM(sx)) * weights[i];
    }
    return sum;
  }

  _chooseTrailDirectionFromEntrance(world, rng) {
    const tL = this._sampleSurfaceTrailSide(world, -1);
    const tR = this._sampleSurfaceTrailSide(world, 1);
    if (Math.max(tL, tR) < 0.025) return 0;
    const wL = Math.pow(BIO.TRAIL_CHOICE_K + tL, BIO.TRAIL_CHOICE_ALPHA);
    const wR = Math.pow(BIO.TRAIL_CHOICE_K + tR, BIO.TRAIL_CHOICE_ALPHA);
    return rng.chance(wR / (wL + wR)) ? 1 : -1;
  }

  _sampleSurfaceHomeDir(world, x) {
    const lx = clamp(x - 8, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
    const rx = clamp(x + 8, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
    const hL = world.getPheromone('home', lx, world.getSurfaceYMM(lx));
    const hR = world.getPheromone('home', rx, world.getSurfaceYMM(rx));
    if (Math.abs(hR - hL) < 0.015) return 0;
    return hR > hL ? 1 : -1;
  }

  _desiredRetinueSize(world) {
    if (world.chambers.length === 0) return 1;
    let workerCount = 0;
    for (const a of this.ants) {
      if (a.caste === CASTE.WORKER && a.state !== ANT_STATE.DEAD) workerCount++;
    }
    return Math.min(4, Math.max(2, Math.floor(workerCount * 0.20)));
  }

  _countQueenRetinue(queen, radiusMM = 16) {
    if (!queen) return 0;
    let count = 0;
    for (const a of this.ants) {
      if (a.caste !== CASTE.WORKER || a.state !== ANT_STATE.NURSE) continue;
      if (dist(a.x, a.y, queen.x, queen.y) <= radiusMM || dist(a.targetX, a.targetY, queen.x, queen.y) <= 8) {
        count++;
      }
    }
    return count;
  }

  _workerQueenTargetZ(worker, queen, fallbackZ = 0) {
    if (!queen) return clamp(fallbackZ, -3.2, 3.2);
    const qz = queen.z ?? QUEEN_FORWARD_Z;
    if (Math.abs(worker.x - queen.x) < 3.8) {
      return clamp(qz - 2.2, -3.2, 3.2);
    }
    return clamp(qz + (worker.id % 2 === 0 ? 0.35 : -0.35), -3.2, 3.2);
  }

  _computeSafeInteractZ(antA, antB) {
    const zA0 = antA.z ?? 0;
    const zB0 = antB.z ?? 0;
    const midZ = clamp((zA0 + zB0) * 0.5, -3.2, 3.2);
    const minDz = getMinNonOverlappingZGap(antA, antB, 0.08);
    if (antB.caste === CASTE.QUEEN) {
      const zB = antB.z ?? QUEEN_FORWARD_Z;
      if (minDz <= 0) {
        return { zA: this._workerQueenTargetZ(antA, antB, midZ), zB };
      }
      let side = zA0 >= zB ? 1 : -1;
      let zA = clamp(zB + side * minDz, -3.2, 3.2);
      if (Math.abs(zA - zB) < minDz - 1e-4) {
        side = -side;
        zA = clamp(zB + side * minDz, -3.2, 3.2);
      }
      return { zA, zB };
    }
    if (minDz <= 0) {
      return { zA: midZ, zB: midZ };
    }
    const side = zA0 >= zB0 ? 1 : -1;
    let zA = clamp(midZ + side * minDz * 0.5, -3.2, 3.2);
    let zB = clamp(midZ - side * minDz * 0.5, -3.2, 3.2);
    if (Math.abs(zA - zB) < minDz) {
      if (zA >= 3.2 - 1e-4) zB = clamp(zA - minDz, -3.2, 3.2);
      else if (zB <= -3.2 + 1e-4) zA = clamp(zB + minDz, -3.2, 3.2);
      else if (zB >= 3.2 - 1e-4) zA = clamp(zB - minDz, -3.2, 3.2);
      else if (zA <= -3.2 + 1e-4) zB = clamp(zA + minDz, -3.2, 3.2);
    }
    return { zA, zB };
  }

  _aimHeadToward(ant, tx, ty, world, maxFlex = 0.52) {
    const angTo = Math.atan2(ty - ant.y, tx - ant.x);
    const rawDiff = angleDiff(ant.angle, angTo);
    // Never slam head into floor/ceiling when target is behind the ant
    if (Math.abs(rawDiff) > 1.25) {
      const relax = wrapAngle((ant.headAngle ?? ant.angle) + angleDiff(ant.headAngle ?? ant.angle, ant.angle) * 0.35);
      const pts = this.getAntHeadPoint(ant, ant.angle, relax);
      if (!world || !world.isSolidMM(pts.headX, pts.headY)) {
        ant.headAngle = relax;
      }
      return;
    }
    const nearHoriz = Math.abs(Math.sin(ant.angle)) < 0.55;
    const effFlex = nearHoriz ? Math.min(maxFlex, 0.34) : maxFlex;
    const targetHead = wrapAngle(ant.angle + clamp(rawDiff, -effFlex, effFlex));
    const candHead = wrapAngle(
      (ant.headAngle ?? ant.angle) + clamp(angleDiff(ant.headAngle ?? ant.angle, targetHead), -0.22, 0.22)
    );
    const pts = this.getAntHeadPoint(ant, ant.angle, candHead);
    if (!world || !world.isSolidMM(pts.headX, pts.headY)) {
      ant.headAngle = candHead;
    }
  }

  _tryAllogrooming(ant, world, rng) {
    if (
      ant.caste !== CASTE.WORKER ||
      ant.carrying !== CARRY.NONE ||
      (ant.alarmTimer || 0) > 0.05 ||
      (ant.allogroomCooldown || 0) > 0 ||
      (ant.pauseTimer || 0) > 0 ||
      ant.turnProgress >= 0 ||
      ant.speed >= 0.35
    ) {
      return false;
    }
    const az = ant.z ?? 0;
    let chosen = null;
    let chosenCallow = false;
    for (const other of this.ants) {
      if (other.id === ant.id || other.caste !== CASTE.WORKER || other.state === ANT_STATE.DEAD) continue;
      if (other.state === ANT_STATE.EXCAVATE_DIG || other.state === ANT_STATE.TROPHALLAXIS) continue;
      if (
        other.carrying === CARRY.SOIL ||
        other.carrying === CARRY.CORPSE ||
        other.carrying === CARRY.CHAFF
      ) {
        continue;
      }
      if ((other.pauseTimer || 0) > 0 || other.turnProgress >= 0 || other.speed >= 0.4) continue;
      if ((other.alarmTimer || 0) > 0.1) continue;
      if (Math.abs(az - (other.z ?? 0)) > 3.2) continue;
      const dxO = other.x - ant.x;
      if (Math.abs(dxO) >= 0.8 && dxO * (ant.facingLeft ? -1 : 1) < -0.3) continue;
      if (dist(ant.x, ant.y, other.x, other.y) > BIO.ALLOGROOM_DIST_MM) continue;
      if (!world.hasClearLine(ant.x, ant.y, other.x, other.y)) continue;
      const isCallow = other.ageSec < BIO.CALLOW_HARDEN_SEC;
      if (isCallow) {
        chosen = other;
        chosenCallow = true;
        break;
      }
      if (!chosen) chosen = other;
    }
    if (!chosen) return false;
    if (!rng.chance(chosenCallow ? 0.45 : 0.12)) {
      ant.allogroomCooldown = rng.range(6, 12);
      return false;
    }
    const dur = rng.range(2.0, 3.4);
    const safeZ = this._computeSafeInteractZ(ant, chosen);
    ant.pauseKind = 6;
    ant.pauseTimer = dur;
    ant._greetPartnerId = chosen.id;
    ant.allogroomCooldown = rng.range(18, 36);
    ant.targetZ = safeZ.zA;
    ant.speed = 0;
    this._aimHeadToward(ant, chosen.x, chosen.y, world, 0.42);

    chosen.pauseKind = 7;
    chosen.pauseTimer = dur;
    chosen._greetPartnerId = ant.id;
    chosen.targetZ = safeZ.zB;
    chosen.allogroomCooldown = rng.range(14, 28);
    chosen.speed = 0;
    if ((ant.queenContactAgeSec ?? 9999) < 300) {
      chosen.queenContactAgeSec = Math.min(
        chosen.queenContactAgeSec ?? 9999,
        (ant.queenContactAgeSec ?? 0) + 180
      );
    }
    this.stats.allogroomCount++;
    return true;
  }

  _tryAntennationEncounter(ant, world, rng, queen) {
    if (
      ant.caste !== CASTE.WORKER ||
      ant.carrying === CARRY.SOIL ||
      ant.carrying === CARRY.CORPSE ||
      ant.carrying === CARRY.CHAFF ||
      ant.turnProgress >= 0 ||
      (ant.pauseTimer || 0) > 0
    ) {
      return false;
    }
    const atSurfaceMouth = (a) =>
      a.y <= world.getNaturalSurfaceYMM(a.x) + 2.5 && world.isOpenShaftMouthAt(a.x);
    const az = ant.z ?? 0;

    // 1. Tactile alarm propagation on passing contact (no pause, does not interrupt flight)
    if ((ant.alarmTimer || 0) > 0.6) {
      for (const other of this.ants) {
        if (other.id === ant.id || other.caste !== CASTE.WORKER || other.state === ANT_STATE.DEAD) continue;
        if ((other.alarmTimer || 0) >= 0.5) continue;
        if (Math.abs(az - (other.z ?? 0)) > 3.6) continue;
        if (dist(ant.x, ant.y, other.x, other.y) > BIO.ANTENNATION_DIST_MM) continue;
        if (!world.hasClearLine(ant.x, ant.y, other.x, other.y)) continue;
        other.alarmTimer = Math.max(other.alarmTimer || 0, rng.range(1.6, 3.0));
        if (other.state === ANT_STATE.REST) {
          other.stateTimer = Math.min(other.stateTimer, rng.range(0.5, 2.0));
        }
      }
      return false;
    }

    if (
      (ant.surfacePlane || 0) !== 0 ||
      atSurfaceMouth(ant) ||
      (ant.greetCooldown || 0) > 0 ||
      Math.abs(Math.sin(ant.angle)) >= 0.72
    ) {
      return false;
    }

    const antHasFood =
      ant.state === ANT_STATE.RETURN_FOOD ||
      ant.carrying === CARRY.SEED ||
      ant.carrying === CARRY.PROTEIN ||
      ant.cropCarbs > 0.55;
    const antReturningPatrol = ant.state === ANT_STATE.PATROL && (ant.patrolPhase || 0) >= 1;
    const antCd = antHasFood || antReturningPatrol ? rng.range(4, 8) : rng.range(8, 15);

    // 2. Worker-to-Queen tactile antennation (resets queenContactAgeSec; never turns queen.angle)
    if (
      !ant._approachQueenFeed &&
      queen &&
      queen.state !== ANT_STATE.TROPHALLAXIS &&
      queen.turnProgress < 0 &&
      Math.abs(az - (queen.z ?? 0)) <= 3.6 &&
      dist(ant.x, ant.y, queen.x, queen.y) <= BIO.QUEEN_ANTENNATION_DIST_MM &&
      world.hasClearLine(ant.x, ant.y, queen.x, queen.y)
    ) {
      if (rng.chance(0.55)) {
        const dur = rng.range(0.55, 1.05);
        ant.pauseTimer = dur;
        ant.pauseKind = 2;
        ant.greetCooldown = rng.range(8, 14);
        ant._greetPartnerId = queen.id;
        ant.targetZ = this._workerQueenTargetZ(ant, queen, az);
        ant.queenContactAgeSec = 0;
        this._aimHeadToward(ant, queen.x, queen.y, world, 0.52);
        const inFrontOfQueen = (ant.x - queen.x) * (queen.facingLeft ? -1 : 1) > 0.5;
        if (queen.speed < 0.25 && (queen.pauseTimer || 0) <= 0 && (queen.greetCooldown || 0) <= 0 && inFrontOfQueen) {
          queen.pauseTimer = dur;
          queen.pauseKind = 2;
          queen.greetCooldown = rng.range(4.5, 9.0);
          queen._greetPartnerId = ant.id;
          this._aimHeadToward(queen, ant.x, ant.y, world, 0.45);
        }
        this.stats.antennationCount++;
        return true;
      }
      ant.greetCooldown = rng.range(4, 8);
    }

    // 3. Worker-to-worker antennation (head-on passing OR returning worker touching resting nestmate)
    const ax = Math.cos(ant.angle);
    const ay = Math.sin(ant.angle);
    for (const other of this.ants) {
      if (other.id === ant.id || other.caste !== CASTE.WORKER || other.state === ANT_STATE.DEAD) continue;
      if (other.state === ANT_STATE.EXCAVATE_DIG || other.state === ANT_STATE.TROPHALLAXIS) continue;
      if (
        other.carrying === CARRY.SOIL ||
        other.carrying === CARRY.CORPSE ||
        other.carrying === CARRY.CHAFF
      ) {
        continue;
      }
      if ((other.greetCooldown || 0) > 0 || other.turnProgress >= 0 || (other.pauseTimer || 0) > 0) continue;
      if ((other.surfacePlane || 0) !== 0 || atSurfaceMouth(other)) continue;
      if (Math.abs(Math.sin(other.angle)) >= 0.72) continue;
      if (Math.abs(az - (other.z ?? 0)) > 3.6) continue;
      if (dist(ant.x, ant.y, other.x, other.y) > BIO.ANTENNATION_DIST_MM) continue;
      if (!world.hasClearLine(ant.x, ant.y, other.x, other.y)) continue;

      const otherResting = other.state === ANT_STATE.REST || other.speed < 0.4;
      const headOn = ax * Math.cos(other.angle) + ay * Math.sin(other.angle) < -0.35;
      if (!headOn && !(otherResting && (antHasFood || antReturningPatrol))) continue;

      if (rng.chance(antHasFood || antReturningPatrol ? 0.65 : 0.42)) {
        const otherHasFood =
          other.state === ANT_STATE.RETURN_FOOD ||
          other.carrying === CARRY.SEED ||
          other.carrying === CARRY.PROTEIN ||
          other.cropCarbs > 0.55;
        const otherReturningPatrol = other.state === ANT_STATE.PATROL && (other.patrolPhase || 0) >= 1;
        if (antHasFood) other.forageStimulus = Math.min(1.5, (other.forageStimulus || 0) + 0.55);
        if (otherHasFood) ant.forageStimulus = Math.min(1.5, (ant.forageStimulus || 0) + 0.55);
        if (antReturningPatrol) other.forageStimulus = Math.min(1.5, (other.forageStimulus || 0) + 0.42);
        if (otherReturningPatrol) ant.forageStimulus = Math.min(1.5, (ant.forageStimulus || 0) + 0.42);

        // Relay queen cuticular hydrocarbon scent between nestmates
        const qAgeA = ant.queenContactAgeSec ?? 9999;
        const qAgeB = other.queenContactAgeSec ?? 9999;
        if (qAgeA < 300) other.queenContactAgeSec = Math.min(qAgeB, qAgeA + 180);
        if (qAgeB < 300) ant.queenContactAgeSec = Math.min(qAgeA, qAgeB + 180);

        const dur = rng.range(0.55, 1.05);
        const safeZ = this._computeSafeInteractZ(ant, other);
        ant.pauseTimer = dur;
        ant.pauseKind = 2;
        ant.greetCooldown = antCd;
        ant._greetPartnerId = other.id;
        ant.targetZ = safeZ.zA;
        this._aimHeadToward(ant, other.x, other.y, world, 0.52);

        other.pauseTimer = dur;
        other.pauseKind = 2;
        other.greetCooldown = otherHasFood || otherReturningPatrol ? rng.range(4, 8) : rng.range(8, 15);
        other._greetPartnerId = ant.id;
        other.targetZ = safeZ.zB;
        this._aimHeadToward(other, ant.x, ant.y, world, 0.52);
        this.stats.antennationCount++;
        return true;
      }
      ant.greetCooldown = rng.range(3, 6);
      break;
    }
    return false;
  }

  _stimulateForagingNeighbors(giver, world, boost) {
    for (const other of this.ants) {
      if (other.id === giver.id || other.caste !== CASTE.WORKER || other.state === ANT_STATE.DEAD) continue;
      if (
        other.state !== ANT_STATE.REST &&
        other.state !== ANT_STATE.EXCAVATE_SEEK &&
        other.state !== ANT_STATE.NURSE
      ) {
        continue;
      }
      if (dist(giver.x, giver.y, other.x, other.y) <= 4.5 && world.hasClearLine(giver.x, giver.y, other.x, other.y)) {
        const nearEntrance = other.y <= world.getNaturalSurfaceYMM(other.x) + 18;
        if (other.state === ANT_STATE.REST || nearEntrance) {
          other.forageStimulus = Math.min(1.5, (other.forageStimulus || 0) + boost);
        }
      }
    }
  }

  _scoreChamberForBrood(world, ch, stage) {
    const m = world.getMoistureMM(ch.x, ch.y);
    const pref = BIO.BROOD_MOISTURE[stage] || BIO.BROOD_MOISTURE[BROOD_STAGE.LARVA];
    let score = 1.0;
    if (m < pref.optMin) score -= (pref.optMin - m) * 2.2;
    else if (m > pref.optMax) score -= (m - pref.optMax) * 2.2;
    if (ch.type === 'granary') score -= 0.45;
    else if (ch.type === 'nursery') score += 0.25;
    else if (ch.type === 'royal' && stage !== BROOD_STAGE.PUPA) score += 0.15;
    return score;
  }

  _getBroodStageChamberAndSpot(world, stage, isLightRescue, rng) {
    if (!world.chambers || world.chambers.length === 0) return null;
    let chosen = world.chambers[0];
    if (isLightRescue) {
      for (const ch of world.chambers) {
        if (ch.y > chosen.y) chosen = ch;
      }
    } else {
      let bestScore = -Infinity;
      for (const ch of world.chambers) {
        const s = this._scoreChamberForBrood(world, ch, stage);
        if (s > bestScore) {
          bestScore = s;
          chosen = ch;
        }
      }
    }
    const xFrac = stage === BROOD_STAGE.EGG ? -0.30 : stage === BROOD_STAGE.PUPA ? 0.32 : 0.0;
    const jitter = rng ? rng.range(-1.5, 1.5) : 0;
    const sx = clamp(
      chosen.x + chosen.rx * xFrac + jitter,
      chosen.x - chosen.rx * 0.68,
      chosen.x + chosen.rx * 0.68
    );
    const sy = world.getChamberFloorYMM(chosen, sx) - 0.55;
    return { chamber: chosen, x: sx, y: sy };
  }

  _chooseChamberType(world, x, y, rng) {
    if (!world.chambers || world.chambers.length === 0) return 'royal';
    const depth = y - world.getNaturalSurfaceYMM(x);
    const m = world.getMoistureMM(x, y);
    let granaries = 0;
    let nurseries = 0;
    for (const ch of world.chambers) {
      if (ch.type === 'granary') granaries++;
      else if (ch.type === 'nursery') nurseries++;
    }
    if (depth < 58 || m < 0.46) {
      const maxGranaries = Math.max(2, Math.ceil((world.chambers.length + 1) * 0.34));
      return granaries < maxGranaries ? 'granary' : 'living';
    }
    if (nurseries <= granaries) return 'nursery';
    return rng && rng.chance(0.6) ? 'nursery' : 'living';
  }

  _reconcileChamberRoles(world) {
    const chambers = world.chambers;
    if (!chambers || chambers.length === 0) return;
    if (chambers.length === 1) {
      chambers[0].type = 'royal';
      return;
    }
    const royals = chambers.filter((c) => c.type === 'royal');
    let curRoyal = null;
    if (royals.length === 0) {
      const candidates = chambers.filter((c) => c.type !== 'granary');
      const pool = candidates.length > 0 ? candidates : chambers;
      let deepest = pool[0];
      for (let i = 1; i < pool.length; i++) {
        if (pool[i].y > deepest.y) deepest = pool[i];
      }
      deepest.type = 'royal';
      curRoyal = deepest;
    } else if (royals.length > 1) {
      royals.sort((a, b) => b.y - a.y);
      let hasGranary = chambers.some((c) => c.type === 'granary');
      for (let i = 1; i < royals.length; i++) {
        const ch = royals[i];
        const depth = ch.y - world.getNaturalSurfaceYMM(ch.x);
        if (!hasGranary || depth < 58) {
          ch.type = 'granary';
          hasGranary = true;
        } else {
          ch.type = 'living';
        }
      }
      return;
    } else {
      curRoyal = royals[0];
    }
    // Single royal chamber: if no granary exists yet, swap with deeper chamber or promote shallowest non-royal
    if (curRoyal && !chambers.some((c) => c.type === 'granary')) {
      const royalDepth = curRoyal.y - world.getNaturalSurfaceYMM(curRoyal.x);
      let deepest = curRoyal;
      for (const ch of chambers) {
        if (ch.y > deepest.y) deepest = ch;
      }
      if (royalDepth < 48 && deepest.id !== curRoyal.id && deepest.y >= curRoyal.y + 12) {
        deepest.type = 'royal';
        curRoyal.type = 'granary';
      } else {
        let shallowest = null;
        let shallowestDepth = Infinity;
        for (const ch of chambers) {
          if (ch.type === 'royal') continue;
          const d = ch.y - world.getNaturalSurfaceYMM(ch.x);
          if (d < 58 && d < shallowestDepth) {
            shallowestDepth = d;
            shallowest = ch;
          }
        }
        if (shallowest) {
          shallowest.type = 'granary';
        }
      }
    }
  }

  _selectRestChamber(ant, world, rng = null, excludeChamberId = null) {
    const chambers = world?.chambers || [];
    if (chambers.length === 0) return null;
    const nonGranary = chambers.filter((c) => c.type !== 'granary' && c.id !== excludeChamberId);
    const nonExcluded = chambers.filter((c) => c.id !== excludeChamberId);
    const pool = nonGranary.length > 0 ? nonGranary : nonExcluded.length > 0 ? nonExcluded : chambers;
    if (pool.length === 1) {
      if (excludeChamberId === null || ant.homeChamberId === null) {
        ant.homeChamberId = pool[0].id;
      }
      return pool[0];
    }

    const counts = new Map();
    for (const o of this.ants) {
      if (o.state === ANT_STATE.DEAD || o.caste !== CASTE.WORKER || o.id === ant.id) continue;
      if (o.homeChamberId) {
        counts.set(o.homeChamberId, (counts.get(o.homeChamberId) || 0) + 1);
      } else if (o.state === ANT_STATE.REST) {
        const inside = chambers.find((c) => dist(o.x, o.y, c.x, c.y) <= c.rx + 2);
        if (inside) counts.set(inside.id, (counts.get(inside.id) || 0) + 1);
      }
    }
    const density = (ch) => (counts.get(ch.id) || 0) / Math.max(8, ch.rx);

    const isNurse = ant.ageSec < BIO.NURSE_MAX_AGE_SEC;
    const homeCh = ant.homeChamberId ? pool.find((c) => c.id === ant.homeChamberId) : null;
    if (homeCh) {
      const hasLiving = pool.some((o) => o.type === 'living');
      const overcrowdedRoyal =
        homeCh.type === 'royal' &&
        ((!isNurse &&
          (hasLiving ||
            pool.some((o) => o.type === 'nursery' && density(homeCh) > density(o) + 0.15))) ||
          pool.some(
            (o) =>
              (o.type === 'living' || o.type === 'nursery') &&
              density(homeCh) > density(o) + 0.35
          ));
      if (!overcrowdedRoyal) return homeCh;
    }

    let chosen = pool[0];
    let bestScore = Infinity;
    for (const ch of pool) {
      let roleBias = 0;
      if (isNurse) {
        if (ch.type === 'nursery') roleBias = -0.25;
        else if (ch.type === 'royal') roleBias = -0.12;
      } else {
        if (ch.type === 'living') roleBias = -0.40;
        else if (ch.type === 'nursery') roleBias = -0.12;
        else if (ch.type === 'royal') roleBias = 0.45;
      }
      const score = density(ch) + roleBias + (rng ? rng.range(0, 0.15) : 0);
      if (score < bestScore) {
        bestScore = score;
        chosen = ch;
      }
    }
    if (excludeChamberId === null || ant.homeChamberId === null) {
      ant.homeChamberId = chosen.id;
    }
    return chosen;
  }

  _pickChamberRestSpot(ant, ch, world, rng, queen) {
    const isNurse = ant.ageSec < BIO.NURSE_MAX_AGE_SEC;
    const hasQueenHere = Boolean(queen && dist(queen.x, queen.y, ch.x, ch.y) <= ch.rx + 2);
    const minRestX = ch.x - ch.rx * 0.76;
    const maxRestX = ch.x + ch.rx * 0.76;
    const restMate = !hasQueenHere
      ? this.ants.find(
          (o) =>
            o.id !== ant.id &&
            o.state === ANT_STATE.REST &&
            dist(o.x, o.y, ch.x, ch.y) < ch.rx
        )
      : null;

    let bestX = ch.x;
    let bestY = world.getChamberFloorYMM(ch, ch.x) - WORKER_FOOT_MM;
    let bestScore = Infinity;
    for (let k = 0; k < 8; k++) {
      let tx;
      if (restMate && k < 3) {
        const off = rng ? rng.range(-ch.rx * 0.45, ch.rx * 0.45) : 0;
        tx = clamp(restMate.x + off, minRestX, maxRestX);
      } else {
        const off = rng ? rng.range(-ch.rx * 0.76, ch.rx * 0.76) : 0;
        tx = clamp(ch.x + off, minRestX, maxRestX);
      }
      const ty = world.getChamberFloorYMM(ch, tx) - WORKER_FOOT_MM;
      let score = 0;
      if (world.isSolidMM(tx, ty)) score += 30;
      if (hasQueenHere) {
        const dq = Math.abs(tx - queen.x);
        if (dq < 3.8) score += 12;
        else if (!isNurse && dq < 5.8) score += 4.5;
      }
      for (const f of this.food) {
        if (!f.stored || f.carriedBy !== null || f.type === FOOD_TYPE.WATER) continue;
        if (dist(f.x, f.y, tx, ty) < 2.6) score += 6;
      }
      let crowd = 0;
      for (const o of this.ants) {
        if (o.id === ant.id || o.state === ANT_STATE.DEAD) continue;
        if (Math.abs(o.x - tx) < 3.4 && Math.abs(o.y - ty) < 4.0) crowd++;
      }
      score += crowd * 2.5 + (rng ? rng.range(0, 0.35) : 0);
      if (score < bestScore) {
        bestScore = score;
        bestX = tx;
        bestY = ty;
      }
    }

    let bestZ = ant.targetZ ?? (ant.z ?? 0);
    let bestZScore = Infinity;
    for (const cz of [-3.0, -1.8, -0.6, 0.6, 1.8, 3.0]) {
      let pen = 0;
      for (const o of this.ants) {
        if (o.id === ant.id || o.state === ANT_STATE.DEAD) continue;
        if (Math.abs(o.x - bestX) < 5.0 && Math.abs((o.z ?? 0) - cz) < 1.5) pen += 1;
      }
      if (hasQueenHere && Math.abs(bestX - queen.x) < 5.0 && Math.abs((queen.z ?? 0) - cz) < 1.8) {
        pen += 3;
      }
      const zSc = pen * 10 + Math.abs(cz - (ant.z ?? 0)) * 0.1 + (rng ? rng.range(0, 0.4) : 0);
      if (zSc < bestZScore) {
        bestZScore = zSc;
        bestZ = cz;
      }
    }
    return { x: bestX, y: bestY, z: bestZ };
  }

  getAntHeadPoint(ant, testAngle = undefined, testHeadAngle = undefined) {
    const s = ant.caste === CASTE.QUEEN ? 4.45 : 2.75;
    const ang = testAngle ?? ant.angle;
    const ha = testHeadAngle ?? ant.headAngle ?? ang;
    const proj =
      ant.turnProgress >= 0 && ant.turnProgress <= 1
        ? Math.max(0.22, Math.abs(Math.cos(ant.turnProgress * Math.PI)))
        : 1;
    return {
      headX: ant.x + Math.cos(ang) * (0.34 * s * proj) + Math.cos(ha) * (0.36 * s * proj),
      headY: ant.y + Math.sin(ang) * (0.34 * s * proj) + Math.sin(ha) * (0.36 * s * proj),
    };
  }

  getAntSegmentPoints(ant, testAngle = undefined, testHeadAngle = undefined, testGasterAngle = undefined) {
    const isQueen = ant.caste === CASTE.QUEEN;
    const s = isQueen ? 4.45 : 2.75;
    const useLive = testAngle === undefined && testGasterAngle === undefined;
    const ang = testAngle ?? ant.angle;
    const ha = testHeadAngle ?? ant.headAngle ?? ang;
    const ga = testGasterAngle ?? ant.gasterAngle ?? ang;
    const proj =
      ant.turnProgress >= 0 && ant.turnProgress <= 1
        ? Math.max(0.22, Math.abs(Math.cos(ant.turnProgress * Math.PI)))
        : 1;
    const neckX = ant.x + Math.cos(ang) * (0.34 * s * proj);
    const neckY = ant.y + Math.sin(ang) * (0.34 * s * proj);
    const headX = neckX + Math.cos(ha) * (0.36 * s * proj);
    const headY = neckY + Math.sin(ha) * (0.36 * s * proj);
    const waistX = ant.x - Math.cos(ang) * (0.14 * s * proj);
    const waistY = ant.y - Math.sin(ang) * (0.14 * s * proj);
    const gasterProbes = useLive
      ? getAntGasterSoilProbes(ant, undefined, undefined, null, { useLiveFrame: true })
      : getAntGasterSoilProbes(ant, ang, ga);
    const gasterX = gasterProbes[0].x;
    const gasterY = gasterProbes[0].y;
    return {
      s,
      neckX,
      neckY,
      headX,
      headY,
      waistX,
      waistY,
      gasterX,
      gasterY,
      gasterProbes,
    };
  }

  _enforceGasterClearOfSoil3D(ant, world, opts = {}) {
    if (!world || !ant || ant.state === ANT_STATE.DEAD) return false;
    if (!isAntGasterSoilBlocked(ant, world, undefined, undefined, null, { useLiveFrame: true })) {
      return false;
    }

    const isQueen = ant.caste === CASTE.QUEEN;
    const isTurning = (ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1;
    const sf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
    const flip = ant.facingLeft ? -1 : 1;
    const fr = getAntFrameReadOnly(ant);
    const curPitch = Number.isFinite(ant.gasterPitch) ? clamp(ant.gasterPitch, -0.74, 0.74) : 0;
    const curYaw = Number.isFinite(ant.gasterYaw) ? clamp(ant.gasterYaw, -0.70, 0.70) : 0;
    const info = computeGasterSoilPushInfo(ant, world, undefined, undefined, null, {
      frame: fr,
      gasterPitch: curPitch,
      gasterYaw: curYaw,
    });
    if (!info) return false;

    const dishBox = getWaterDishBox(world);
    const origDishHit = dishBox ? antOverlapsWaterDish(ant, dishBox, 0) : false;
    const solidObjs = opts.solidObjects || null;
    const prefPitchSign = info.avgNx * fr.nx + info.avgNy * fr.ny >= 0 ? 1 : -1;
    const prefYawSign = info.avgNx * fr.rx + info.avgNy * fr.ry >= 0 ? 1 : -1;
    const canPitch = Math.hypot(fr.nx, fr.ny) > 0.10;
    const canYaw = Math.hypot(fr.rx, fr.ry) > 0.10;

    const tryFlexAt = (tx, ty, basePitch, baseYaw, checkOv, checkDish = true) => {
      const ok = (gp, gy) => {
        if (
          isAntGasterSoilBlocked(ant, world, undefined, undefined, { x: tx, y: ty }, {
            frame: fr,
            gasterPitch: gp,
            gasterYaw: gy,
          })
        ) {
          return false;
        }
        if (checkOv) {
          const probe = { ...ant, gasterPitch: gp, gasterYaw: gy };
          if (wouldAntOverlapAt(probe, tx, ty, ant.z ?? 0, solidObjs, this.ants, dishBox)) {
            return false;
          }
        } else if (checkDish && dishBox && !origDishHit) {
          const probe = {
            ...ant,
            x: tx,
            y: ty,
            gasterPitch: gp,
            gasterYaw: gy,
            gasterAngle: isTurning
              ? ant.gasterAngle
              : sf !== 0
              ? wrapAngle(ant.angle - sf * gy)
              : wrapAngle(ant.angle + gp * flip),
            _frameSync: ant._frameSync ? { ...ant._frameSync, x: tx, y: ty } : undefined,
          };
          if (antOverlapsWaterDish(probe, dishBox, 0)) {
            return false;
          }
        }
        return true;
      };

      if (ok(basePitch, baseYaw)) return { gp: basePitch, gy: baseYaw };
      for (const mag of [0.08, 0.16, 0.25, 0.36, 0.48, 0.60, 0.72]) {
        if (canPitch) {
          const candsP = [
            clamp(basePitch + prefPitchSign * mag, -0.74, 0.74),
            clamp(basePitch - prefPitchSign * mag, -0.74, 0.74),
            clamp(prefPitchSign * mag, -0.74, 0.74),
          ];
          for (const cp of candsP) {
            if (ok(cp, baseYaw)) return { gp: cp, gy: baseYaw };
          }
        }
        if (canYaw) {
          const candsY = [
            clamp(baseYaw + prefYawSign * mag, -0.70, 0.70),
            clamp(baseYaw - prefYawSign * mag, -0.70, 0.70),
            clamp(prefYawSign * mag, -0.70, 0.70),
          ];
          for (const cy of candsY) {
            if (ok(basePitch, cy)) return { gp: basePitch, gy: cy };
          }
        }
      }
      if (canPitch && canYaw) {
        for (const pm of [0.18, 0.38, 0.58, 0.72]) {
          const cp = clamp(prefPitchSign * pm, -0.74, 0.74);
          for (const ym of [0.18, 0.38, 0.58, 0.72]) {
            const cy = clamp(prefYawSign * ym, -0.70, 0.70);
            if (ok(cp, cy)) return { gp: cp, gy: cy };
          }
        }
      }
      return null;
    };

    const applyPose = (tx, ty, gp, gy) => {
      ant.x = tx;
      ant.y = ty;
      ant.gasterPitch = gp;
      ant.gasterYaw = gy;
      if (!isTurning) {
        ant.gasterAngle =
          sf !== 0 ? wrapAngle(ant.angle - sf * gy) : wrapAngle(ant.angle + gp * flip);
      }
      stampFrameSync(ant);
    };

    // Phase A: articulate waist in place
    const flexA = tryFlexAt(ant.x, ant.y, curPitch, curYaw, Boolean(opts.checkOverlaps), true);
    if (flexA) {
      applyPose(ant.x, ant.y, flexA.gp, flexA.gy);
      return true;
    }

    // Phase B: small SDF-normal shift + waist flex
    if (opts.allowShift !== false) {
      const baseMaxShift = opts.maxShiftMM ?? (isQueen ? 2.2 : 1.5);
      const maxShift = isTurning && isQueen && sf !== 0 ? Math.max(baseMaxShift, 3.8) : baseMaxShift;
      const nearSurfCapY = sf === 0 && Number.isFinite(opts.nearSurfCapY) ? opts.nearSurfCapY : null;
      const dirs = [
        [info.avgNx, info.avgNy],
        [0, -1],
        [info.avgNx, 0],
        [0, info.avgNy],
        [-info.avgNy, info.avgNx],
        [info.avgNy, -info.avgNx],
      ];
      const dists =
        maxShift > 2.0
          ? [0.22, 0.45, 0.75, 1.10, 1.50, 2.00, 2.60, 3.20, 3.80]
          : [0.22, 0.45, 0.75, 1.10, 1.50, 2.00];
      for (const d of dists) {
        if (d > maxShift + 1e-4) continue;
        for (const [dx, dy] of dirs) {
          const dLen = Math.hypot(dx, dy);
          if (dLen < 1e-4) continue;
          const nx = clamp(ant.x + (dx / dLen) * d, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
          const ny = clamp(ant.y + (dy / dLen) * d, 2, WORLD.HEIGHT_MM - 4);
          if (nearSurfCapY !== null && Math.abs(ny - nearSurfCapY) > 1.05) continue;
          if (world.isSolidMM(nx, ny) || !world.hasClearLine(ant.x, ant.y, nx, ny)) continue;
          const hPts = this.getAntHeadPoint({ ...ant, x: nx, y: ny }, ant.angle, ant.headAngle);
          if (world.isSolidMM(hPts.headX, hPts.headY)) continue;
          const hSp = getAntBodySpheres({ ...ant, x: nx, y: ny, z: ant.z ?? 0 })[0];
          if (world.isSolidMM(hSp.x, hSp.y)) continue;
          const flexB = tryFlexAt(nx, ny, curPitch, curYaw, Boolean(opts.checkOverlaps), true);
          if (flexB) {
            applyPose(nx, ny, flexB.gp, flexB.gy);
            return true;
          }
        }
      }
    }

    // Phase C: fallback ignoring overlaps so rock piercing never persists; caller re-runs collision pass
    if (opts.checkOverlaps || (dishBox && !origDishHit)) {
      const flexC = tryFlexAt(ant.x, ant.y, curPitch, curYaw, false, false);
      if (flexC) {
        applyPose(ant.x, ant.y, flexC.gp, flexC.gy);
        if (opts.checkOverlaps) opts.needsCollisionRecheck = true;
        return true;
      }
      if (opts.allowShift !== false) {
        const baseMaxShift = opts.maxShiftMM ?? (isQueen ? 2.2 : 1.5);
        const maxShift = isTurning && isQueen && sf !== 0 ? Math.max(baseMaxShift, 3.8) : baseMaxShift;
        const cDists =
          maxShift > 2.0
            ? [0.22, 0.45, 0.75, 1.10, 1.60, 2.20, 2.90, 3.80]
            : [0.22, 0.45, 0.75, 1.10];
        const cDirs =
          isTurning && isQueen && sf !== 0
            ? [[info.avgNx, info.avgNy], [0, -1]]
            : [[info.avgNx, info.avgNy]];
        for (const d of cDists) {
          if (d > maxShift + 1e-4) continue;
          for (const [cdx, cdy] of cDirs) {
            const cLen = Math.hypot(cdx, cdy);
            if (cLen < 1e-4) continue;
            const nx = clamp(ant.x + (cdx / cLen) * d, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
            const ny = clamp(ant.y + (cdy / cLen) * d, 2, WORLD.HEIGHT_MM - 4);
            if (world.isSolidMM(nx, ny) || !world.hasClearLine(ant.x, ant.y, nx, ny)) continue;
            const hPts = this.getAntHeadPoint({ ...ant, x: nx, y: ny }, ant.angle, ant.headAngle);
            if (world.isSolidMM(hPts.headX, hPts.headY)) continue;
            const hSp = getAntBodySpheres({ ...ant, x: nx, y: ny, z: ant.z ?? 0 })[0];
            if (world.isSolidMM(hSp.x, hSp.y)) continue;
            const flexD = tryFlexAt(nx, ny, curPitch, curYaw, false, false);
            if (flexD) {
              applyPose(nx, ny, flexD.gp, flexD.gy);
              if (opts.checkOverlaps) opts.needsCollisionRecheck = true;
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  _isGasterSolid(pts, world) {
    if (!world) return false;
    const probes = pts.gasterProbes;
    if (probes && probes.length > 0) {
      for (const p of probes) {
        if (world.isSolidMM(p.x, p.y)) return true;
      }
      return false;
    }
    return world.isSolidMM(pts.gasterX, pts.gasterY);
  }

  _syncCarriedObject(ant) {
    if (ant.carrying === CARRY.NONE || ant.carryingId === null) return;
    const pts = this.getAntHeadPoint(ant);
    const ha = ant.headAngle ?? ant.angle;
    const fx = pts.headX + Math.cos(ha) * (ant.caste === CASTE.QUEEN ? 1.15 : 1.05);
    const fy = pts.headY + Math.sin(ha) * (ant.caste === CASTE.QUEEN ? 1.15 : 1.05);
    if (this._isFoodCarry(ant.carrying)) {
      const f = this.food.find((it) => it.id === ant.carryingId);
      if (f) {
        f.x = fx;
        f.y = fy;
        f.z = clamp(ant.z ?? 0, -3.2, 3.2);
        if (f._vy !== undefined) f._vy = undefined;
        if (f._falling !== undefined) f._falling = undefined;
      }
    } else if (ant.carrying === CARRY.EGG || ant.carrying === CARRY.LARVA || ant.carrying === CARRY.PUPA) {
      const b = this.brood.find((it) => it.id === ant.carryingId);
      if (b) {
        b.x = fx;
        b.y = fy;
        b.z = clamp(ant.z ?? getBroodZ(b), -3.2, 3.2);
        if (b._vy !== undefined) b._vy = undefined;
        if (b._falling !== undefined) b._falling = undefined;
      }
    } else if (ant.carrying === CARRY.CORPSE) {
      const c = this.corpses.find((it) => it.id === ant.carryingId);
      if (c) {
        c.x = fx;
        c.y = fy;
        c.z = clamp(ant.z ?? getCorpseZ(c), -3.2, 3.2);
        c.angle = ha + Math.PI * 0.5;
        if (c._vy !== undefined) c._vy = undefined;
        if (c._falling !== undefined) c._falling = undefined;
      }
    }
  }

  _deepestNode(world) {
    let best = world.shaftNodes[0] || null;
    for (const n of world.shaftNodes) {
      if (!best || n.y > best.y) best = n;
    }
    return best;
  }

  _queenFloorFoodPenalty(x, floorY) {
    let pen = 0;
    for (const f of this.food) {
      if (f.carriedBy !== null || f.type === FOOD_TYPE.WATER) continue;
      if (Math.abs(f.y - floorY) >= 4.5) continue;
      const d = Math.abs(f.x - x);
      if (d < 5.2) {
        pen += (5.2 - d) * 12.0 + (d < 2.8 ? 25.0 : 0);
      }
    }
    return pen;
  }

  _isQueenHorizontalPoseClear(ant, world, x, y, facingLeft) {
    if (world.isSolidMM(x, y) || world.isSolidMM(x, y - 3.2)) return false;
    const flatA = facingLeft ? Math.PI : 0;
    if (
      !world.isSolidMM(x, y + QUEEN_FOOT_MM + 0.55) ||
      !world.hasSoilFootSupport(x, y, flatA, facingLeft, QUEEN_FOOT_MM, 4.45)
    ) {
      return false;
    }
    const probe = {
      ...ant,
      x,
      y,
      angle: flatA,
      headAngle: flatA,
      gasterAngle: flatA,
      facingLeft,
      surfacePlane: 0,
      turnProgress: -1,
    };
    const pts = this.getAntSegmentPoints(probe, flatA, flatA, flatA);
    return (
      !world.isSolidMM(pts.headX, pts.headY) &&
      !world.isSolidMM(pts.neckX, pts.neckY) &&
      !world.isSolidMM(pts.waistX, pts.waistY) &&
      !this._isGasterSolid(pts, world)
    );
  }

  _tryLevelPoseAt(ant, world, x, y, testAng, targetRestAngle) {
    if (world.isSolidMM(x, y)) return null;
    const probe = { ...ant, x, y };
    let ha = testAng;
    let ga = testAng;
    let pts = this.getAntSegmentPoints(probe, testAng, ha, ga);
    if (world.isSolidMM(pts.neckX, pts.neckY) || world.isSolidMM(pts.waistX, pts.waistY)) {
      return null;
    }

    if (world.isSolidMM(pts.headX, pts.headY)) {
      const headPref = angleDiff(testAng, targetRestAngle) >= 0 ? 1 : -1;
      const headCandidates = [
        wrapAngle(testAng + clamp(angleDiff(testAng, targetRestAngle), -0.55, 0.55)),
        wrapAngle(testAng + clamp(angleDiff(testAng, ant.headAngle ?? testAng), -0.55, 0.55)),
        wrapAngle(testAng + 0.22 * headPref),
        wrapAngle(testAng - 0.22 * headPref),
        wrapAngle(testAng + 0.40 * headPref),
        wrapAngle(testAng - 0.40 * headPref),
        wrapAngle(testAng + 0.55 * headPref),
        wrapAngle(testAng - 0.55 * headPref),
      ];
      let foundHead = false;
      for (const candHa of headCandidates) {
        const p = this.getAntSegmentPoints(probe, testAng, candHa, ga);
        if (!world.isSolidMM(p.headX, p.headY)) {
          ha = candHa;
          pts = p;
          foundHead = true;
          break;
        }
      }
      if (!foundHead) return null;
    }

    if (this._isGasterSolid(pts, world)) {
      const gasterPref = angleDiff(testAng, targetRestAngle) >= 0 ? 1 : -1;
      const gasterCandidates = [
        wrapAngle(testAng + clamp(angleDiff(testAng, targetRestAngle), -0.72, 0.72)),
        wrapAngle(testAng + clamp(angleDiff(testAng, ant.gasterAngle ?? testAng), -0.72, 0.72)),
        wrapAngle(testAng + 0.22 * gasterPref),
        wrapAngle(testAng - 0.22 * gasterPref),
        wrapAngle(testAng + 0.42 * gasterPref),
        wrapAngle(testAng - 0.42 * gasterPref),
        wrapAngle(testAng + 0.60 * gasterPref),
        wrapAngle(testAng - 0.60 * gasterPref),
        wrapAngle(testAng + 0.72 * gasterPref),
        wrapAngle(testAng - 0.72 * gasterPref),
      ];
      let foundGaster = false;
      for (const candGa of gasterCandidates) {
        const p = this.getAntSegmentPoints(probe, testAng, ha, candGa);
        if (!this._isGasterSolid(p, world)) {
          ga = candGa;
          foundGaster = true;
          break;
        }
      }
      if (!foundGaster) return null;
    }

    return { headAngle: ha, gasterAngle: ga };
  }

  _findQueenRestSpot(ant, world, royal, rng = null) {
    const royalCenterFloor = world.getChamberFloorYMM(royal, royal.x);
    const maxOff = Math.max(2.0, royal.rx - 4.0);
    const candidates = [royal.x];
    for (let tx = royal.x - maxOff; tx <= royal.x + maxOff + 0.001; tx += 0.75) {
      if (Math.abs(tx - royal.x) > 0.05) candidates.push(tx);
    }
    let best = null;
    let bestScore = Infinity;
    for (const tx of candidates) {
      const foundFloor = world.findFloorYMM(tx, royal.y, royal.ry + 8.0);
      if (foundFloor === null) continue;
      const floorY = foundFloor;
      const standY = floorY - QUEEN_FOOT_MM;
      if (world.isSolidMM(tx, standY)) continue;
      const ceilY = world.findCeilingYMM(tx, floorY - 1.0, royal.ry + 6.0);
      if (ceilY !== null && floorY - ceilY < 4.4) continue;
      const clearRight = this._isQueenHorizontalPoseClear(ant, world, tx, standY, false);
      const clearLeft = this._isQueenHorizontalPoseClear(ant, world, tx, standY, true);
      if (!clearRight && !clearLeft) continue;

      const sideBlocked =
        world.isSolidMM(tx + 6.2, standY) ||
        world.isSolidMM(tx - 6.2, standY) ||
        world.isSolidMM(tx + 6.2, floorY - 2.6) ||
        world.isSolidMM(tx - 6.2, floorY - 2.6) ||
        world.isSolidMM(tx + 3.5, floorY - 4.0) ||
        world.isSolidMM(tx - 3.5, floorY - 4.0);
      let marginPenalty = sideBlocked ? 8.0 : 0;
      const curQDir = ant.facingLeft ? -1 : 1;
      if (world.isSolidMM(tx + curQDir * 7.8, standY)) {
        marginPenalty += 3.5;
      }
      const preferredFacingLeft =
        clearRight && !clearLeft ? false : clearLeft && !clearRight ? true : null;
      if (preferredFacingLeft !== null) {
        marginPenalty += 14.0;
        if (Boolean(ant.facingLeft) !== preferredFacingLeft) {
          marginPenalty += 2.5;
        }
      }
      const foodPenalty = this._queenFloorFoodPenalty(tx, floorY);
      const score =
        foodPenalty +
        marginPenalty +
        Math.abs(tx - royal.x) * 0.35 +
        (rng ? rng.range(0, 1.4) : 0);
      if (score < bestScore) {
        bestScore = score;
        best = { x: tx, floorY, foodPenalty, preferredFacingLeft };
      }
    }
    if (best) return best;

    let fbBest = null;
    let fbScore = -Infinity;
    const fbOff = royal.rx * 0.65;
    for (let tx = royal.x - fbOff; tx <= royal.x + fbOff + 0.001; tx += 1.0) {
      const foundFloor = world.findFloorYMM(tx, royal.y, royal.ry + 8.0);
      if (foundFloor === null) continue;
      const floorY = foundFloor;
      const standY = floorY - QUEEN_FOOT_MM;
      if (world.isSolidMM(tx, standY)) continue;
      const ceilY = world.findCeilingYMM(tx, floorY - 1.0, royal.ry + 6.0);
      const headroom = ceilY !== null ? floorY - ceilY : royal.ry * 2.0;
      const lw = world.findSideWallXMM(tx, standY, -1, 12.0);
      const rw = world.findSideWallXMM(tx, standY, 1, 12.0);
      const openWidth = (rw ?? tx + 12.0) - (lw ?? tx - 12.0);
      const foodPenalty = this._queenFloorFoodPenalty(tx, floorY);
      const score = headroom + openWidth - foodPenalty * 0.2;
      if (score > fbScore) {
        fbScore = score;
        fbBest = { x: tx, floorY, foodPenalty, preferredFacingLeft: null };
      }
    }
    if (fbBest) return fbBest;

    return {
      x: royal.x,
      floorY: royalCenterFloor,
      foodPenalty: this._queenFloorFoodPenalty(royal.x, royalCenterFloor),
      preferredFacingLeft: null,
    };
  }

  _stepQueen(ant, world, dtSec, rng, wallMs, moveDt = Math.min(dtSec, 0.5), env = null, avgEnergy = 0.8) {
    const royal = world.chambers.find((c) => c.type === 'royal') || world.chambers[0] || null;
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);

    if (ant.state === ANT_STATE.TROPHALLAXIS) {
      ant._queenLodgedTimer = 0;
      ant.speed = 0;
      if (ant._trophRole === 1) {
        this._stepActiveTrophallaxis(ant, world, dtSec, moveDt, rng, env, avgEnergy);
      } else if (ant._trophRole === 2) {
        const giver =
          ant.partnerId != null
            ? this.ants.find(
                (o) =>
                  o.id === ant.partnerId &&
                  o.state === ANT_STATE.TROPHALLAXIS &&
                  o._trophRole === 1 &&
                  o.partnerId === ant.id
              )
            : null;
        if (!giver) {
          this._endTrophallaxisPair(null, ant, rng, world, env, avgEnergy);
        }
      } else {
        this._endTrophallaxisPair(null, ant, rng, world, env, avgEnergy);
      }
    } else if (royal) {
      const royalCenterFloor = world.getChamberFloorYMM(royal, royal.x);
      const distToRoyal = dist(ant.x, ant.y, royal.x, royalCenterFloor - QUEEN_FOOT_MM);
      ant.stateTimer -= dtSec;
      if (distToRoyal < royal.rx + 6.0 && ant.turnProgress < 0) {
        const qFloorY = world.findFloorYMM(ant.x, ant.y, 16.0);
        const isSteep = Math.abs(Math.sin(ant.angle)) > 0.36;
        const isOffFloorGlass =
          (ant.surfacePlane || 0) !== 0 &&
          qFloorY !== null &&
          (qFloorY - ant.y > 2.2 || isSteep);
        const isLedgePerched =
          (ant.surfacePlane || 0) === 0 &&
          !isSteep &&
          qFloorY !== null &&
          qFloorY - ant.y > 2.6 &&
          ant.speed < 0.25;
        const needsRescue = isSteep || isOffFloorGlass || isLedgePerched;
        if (!needsRescue) {
          ant._queenLodgedTimer = 0;
          ant._queenLodgedX = ant.x;
          ant._queenLodgedY = ant.y;
        } else if (
          ant._queenLodgedX === undefined ||
          dist(ant.x, ant.y, ant._queenLodgedX, ant._queenLodgedY) >= 1.2
        ) {
          ant._queenLodgedX = ant.x;
          ant._queenLodgedY = ant.y;
          ant._queenLodgedTimer = 0;
        } else {
          ant._queenLodgedTimer = (ant._queenLodgedTimer || 0) + dtSec;
        }
        const rescueDelay = isLedgePerched ? 0.20 : 2.5;
        if (ant._queenLodgedTimer >= rescueDelay) {
          ant._queenLodgedTimer = 0;
          ant._queenLodgedX = ant.x;
          ant._queenLodgedY = ant.y;
          const spot = this._findQueenRestSpot(ant, world, royal, null);
          let targetSpotX = spot.x;
          let targetSpotY = spot.floorY - QUEEN_FOOT_MM;
          if (isLedgePerched && dist(ant.x, ant.y, targetSpotX, targetSpotY) < 1.2) {
            const prefDir = Math.cos(ant.angle) >= 0 ? 1 : -1;
            for (const dxOff of [prefDir * 1.6, -prefDir * 2.5, prefDir * 3.0, -prefDir * 4.0]) {
              const cx = clamp(ant.x + dxOff, royal.x - royal.rx + 2.0, royal.x + royal.rx - 2.0);
              const cFloor = world.getChamberFloorYMM(royal, cx);
              const cy = cFloor - QUEEN_FOOT_MM;
              if (
                dist(ant.x, ant.y, cx, cy) >= 1.2 &&
                (this._isQueenHorizontalPoseClear(ant, world, cx, cy, false) ||
                  this._isQueenHorizontalPoseClear(ant, world, cx, cy, true))
              ) {
                targetSpotX = cx;
                targetSpotY = cy;
                break;
              }
            }
          }
          if (dist(ant.x, ant.y, targetSpotX, targetSpotY) >= 1.5) {
            this._setDestination(ant, targetSpotX, targetSpotY, world, true);
          } else {
            ant.targetX = targetSpotX;
            ant.targetY = targetSpotY;
            ant.waypointIds = null;
            ant.detourPoints = null;
          }
          ant.stateTimer = rng.range(18, 30);
        }
      } else {
        ant._queenLodgedTimer = 0;
        ant._queenLodgedX = ant.x;
        ant._queenLodgedY = ant.y;
      }
      if (distToRoyal < royal.rx * 0.65 && ant.speed < 0.25 && ant.turnProgress < 0 && ant.stateTimer > 1.5) {
        const curFoodPen = this._queenFloorFoodPenalty(ant.x, world.getChamberFloorYMM(royal, ant.x));
        if (curFoodPen > 15 && this._findQueenRestSpot(ant, world, royal, null).foodPenalty + 10 < curFoodPen) {
          ant.stateTimer = Math.min(ant.stateTimer, 1.0);
        }
      }
      if (distToRoyal < royal.rx * 0.65 && ant.stateTimer <= 0) {
        // Settle calmly on bare royal chamber floor; make rare gentle shifts every 45-90s
        const spot = this._findQueenRestSpot(ant, world, royal, rng);
        this._setDestination(ant, spot.x, spot.floorY - QUEEN_FOOT_MM, world);
        ant.stateTimer = rng.range(45, 90);
      } else if (
        distToRoyal >= royal.rx * 0.65 &&
        (ant.stateTimer <= 0 || dist(ant.targetX, ant.targetY, royal.x, royal.y) > royal.rx)
      ) {
        const spot = this._findQueenRestSpot(ant, world, royal, rng);
        this._setDestination(ant, spot.x, spot.floorY - QUEEN_FOOT_MM, world);
        ant.stateTimer = rng.range(20, 35);
      }
    } else {
      // No royal chamber carved yet
      const deepest = this._deepestNode(world);
      if (deepest && deepest.y > entY + 30) {
        // Rest calmly well above the active digging face so she never yo-yos into the dead-end or chases a mid-air height
        const shelterY = Math.max(entY + 12, deepest.y - 12);
        const shelterX = deepest.x;
        const dShelter = dist(ant.x, ant.y, shelterX, shelterY);
        const lw = world.findSideWallXMM(ant.x, ant.y, -1, 12.0);
        const rw = world.findSideWallXMM(ant.x, ant.y, 1, 12.0);
        const inWideCavity = (rw ?? ant.x + 12.0) - (lw ?? ant.x - 12.0) >= 9.5;
        const inShelterBand =
          Math.abs(ant.x - shelterX) <= (inWideCavity ? 14.0 : 6.5) &&
          ant.y >= entY + 12 &&
          ant.y <= (inWideCavity ? deepest.y + 10 : deepest.y - 2);
        if (dShelter <= 6.5 || inShelterBand) {
          ant.waypointIds = null;
          ant.detourPoints = null;
          ant.targetX = ant.x;
          ant.targetY = ant.y;
          ant.speed = 0;
          ant.stateTimer = rng.range(45, 90);
        } else {
          ant.stateTimer -= dtSec;
          if (ant.stateTimer <= 0 || (dist(ant.targetX, ant.targetY, shelterX, shelterY) > 6.0 && dist(ant.x, ant.y, ant.targetX, ant.targetY) > 0.5)) {
            this._setDestination(ant, shelterX, shelterY, world);
            ant.stateTimer = rng.range(25, 45);
          }
        }
      } else {
        // Wait calmly on top surface beside the entrance (clear of an open dig mouth) until founding shaft is > 30 mm deep
        ant.stateTimer -= dtSec;
        const mouthOpen = world.isOpenShaftMouthAt(entX);
        if (
          mouthOpen &&
          world.isOpenShaftMouthAt(ant.x) &&
          world.isOpenShaftMouthAt(ant.targetX ?? ant.x)
        ) {
          ant.stateTimer = 0;
        }
        if (ant.stateTimer <= 0) {
          const qOff = rng.range(-14, 14);
          let rawTx;
          if (mouthOpen) {
            const side =
              Math.abs(ant.x - entX) >= 1.5
                ? Math.sign(ant.x - entX)
                : qOff < 0
                ? -1
                : 1;
            const mag = 8.0 + (Math.abs(qOff) / 14) * 7.0;
            rawTx = entX + side * mag;
          } else {
            rawTx = entX + qOff;
          }
          let tx = this._keepClearOfWaterDishX(
            clamp(rawTx, WORLD.WALL_MARGIN_MM + 10, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 10),
            world,
            3.0
          );
          if (mouthOpen && Math.abs(tx - entX) < 7.0) {
            const altSide = rawTx >= entX ? -1 : 1;
            const mag = 8.0 + (Math.abs(qOff) / 14) * 7.0;
            tx = this._keepClearOfWaterDishX(
              clamp(entX + altSide * mag, WORLD.WALL_MARGIN_MM + 10, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 10),
              world,
              3.0
            );
          }
          this._setDestination(ant, tx, world.getSurfaceYMM(tx) - 0.8, world);
          ant.stateTimer = rng.range(20, 40);
        }
      }
    }

    // Egg laying only once sheltered underground (inside royal chamber or deep founding shaft)
    const sheltered = Boolean(royal) || ant.y > world.getNaturalSurfaceYMM(ant.x) + 14;
    if (!sheltered) return;

    this._queenEggTimer += dtSec;
    const localMoisture = world.getMoistureMM(ant.x, ant.y);
    const totalPop = this.ants.length + this.brood.length;
    if (
      this._queenEggTimer >= BIO.QUEEN_EGG_INTERVAL_SEC &&
      ant.energy > BIO.QUEEN_EGG_MIN_ENERGY &&
      ant.cropProtein > BIO.QUEEN_EGG_MIN_PROTEIN &&
      localMoisture > BIO.QUEEN_EGG_MIN_MOISTURE &&
      totalPop < BIO.CARRYING_CAPACITY
    ) {
      this._queenEggTimer = 0;
      ant.cropProtein = Math.max(0, ant.cropProtein - BIO.QUEEN_PROTEIN_PER_EGG);
      ant.energy = Math.max(0.2, ant.energy - BIO.QUEEN_ENERGY_PER_EGG);
      const pts = this.getAntSegmentPoints(ant);
      const backDirX = -Math.cos(ant.gasterAngle ?? ant.angle);
      const backDirY = -Math.sin(ant.gasterAngle ?? ant.angle);
      let eggX = royal
        ? clamp(pts.gasterX + backDirX * 0.45, royal.x - royal.rx * 0.72, royal.x + royal.rx * 0.72)
        : pts.gasterX + backDirX * 0.45;
      let eggY = royal ? world.getChamberFloorYMM(royal, eggX) - 0.55 : ant.y + backDirY * 0.4 + 0.6;
      if (world.isSolidMM(eggX, eggY)) {
        eggX = royal
          ? clamp(pts.gasterX, royal.x - royal.rx * 0.72, royal.x + royal.rx * 0.72)
          : pts.gasterX;
        eggY = royal ? world.getChamberFloorYMM(royal, eggX) - 0.55 : ant.y + 0.6;
      }
      if (world.isSolidMM(eggX, eggY)) {
        eggX = royal
          ? clamp(ant.x + rng.range(-2, 2), royal.x - royal.rx * 0.65, royal.x + royal.rx * 0.65)
          : ant.x;
        eggY = royal ? world.getChamberFloorYMM(royal, eggX) - 0.55 : ant.y + 0.6;
      }
      this.brood.push({
        id: this._nextBroodId++,
        stage: BROOD_STAGE.EGG,
        x: eggX,
        y: eggY,
        z: clamp(ant.z ?? 2.0, -QUEEN_Z_LIMIT, QUEEN_Z_LIMIT),
        progress: 0,
        nutrition: 1.0,
        drySec: 0,
        carriedBy: null,
        freshLaid: true,
      });
      world._paintFieldDisk(world.pheromoneBrood, eggX, eggY, 4.0, 0.25);
      this.stats.totalEggsLaid++;
      this.logEvent('colony', 'The queen laid a fresh egg in the nest.', wallMs);
    }
  }

  _stepWorkerBehavior(ant, world, dtSec, moveDt, rng, queen, avgEnergy, hasEdibleFood, env, wallMs) {
    ant.stateTimer -= dtSec;
    if ((ant._avoidFoodTimer || 0) > 0) {
      ant._avoidFoodTimer = Math.max(0, ant._avoidFoodTimer - dtSec);
    }
    if ((ant._avoidBroodTimer || 0) > 0) {
      ant._avoidBroodTimer = Math.max(0, ant._avoidBroodTimer - dtSec);
    }
    if ((ant._avoidTipTimer || 0) > 0) {
      ant._avoidTipTimer = Math.max(0, ant._avoidTipTimer - dtSec);
    }
    if ((ant._avoidCorpseTimer || 0) > 0) {
      ant._avoidCorpseTimer = Math.max(0, ant._avoidCorpseTimer - dtSec);
    }
    ant.forageStimulus = (ant.forageStimulus || 0) * Math.exp(-dtSec / BIO.FORAGE_STIMULUS_DECAY_SEC);
    ant.memoryFoodStrength = (ant.memoryFoodStrength || 0) * Math.exp(-dtSec / BIO.SITE_MEMORY_DECAY_SEC);
    if (ant.memoryFoodStrength < 0.05) ant.memoryFoodX = null;
    ant._trailSearchTimer = Math.max(0, (ant._trailSearchTimer || 0) - dtSec);

    // 4-methyl-3-heptanone volatile alarm pheromone reception & dampened relay (Wilson & Bossert 1963)
    const localAlarm = world.getPheromone('alarm', ant.x, ant.y);
    if (localAlarm < 0.05) {
      ant._alarmRelayed = false;
    } else if (localAlarm > 0.14 && (ant.alarmTimer || 0) < 1.0) {
      ant.alarmTimer = Math.max(ant.alarmTimer || 0, rng.range(1.8, 3.6));
      if (localAlarm > 0.30 && !ant._alarmRelayed) {
        world.depositPheromone('alarm', ant.x, ant.y, 0.06);
        ant._alarmRelayed = true;
      }
      if (ant.state === ANT_STATE.REST) {
        ant.stateTimer = Math.min(ant.stateTimer, rng.range(0.5, 2.0));
      }
    }

    const royal = world.chambers.find((c) => c.type === 'royal') || world.chambers[0] || null;
    const granary = world.chambers.find((c) => c.type === 'granary') || royal;
    const effLight = this._getEffectiveLight(env);
    const dryConserve =
      world.chambers.length > 0 &&
      world.getAverageNestMoisture() < 0.30 &&
      (!world.waterDish || world.waterDish.level < 0.05) &&
      avgEnergy > 0.45;

    // 1. Handle active trophallaxis pause (driven strictly by giver role=1)
    if (ant.state === ANT_STATE.TROPHALLAXIS) {
      ant.speed = 0;
      if (ant._trophRole === 1) {
        this._stepActiveTrophallaxis(ant, world, dtSec, moveDt, rng, env, avgEnergy);
      } else if (ant._trophRole === 2) {
        const giver =
          ant.partnerId != null
            ? this.ants.find(
                (o) =>
                  o.id === ant.partnerId &&
                  o.state === ANT_STATE.TROPHALLAXIS &&
                  o._trophRole === 1 &&
                  o.partnerId === ant.id
              )
            : null;
        if (!giver) {
          this._endTrophallaxisPair(null, ant, rng, world, env, avgEnergy);
        }
      } else {
        this._endTrophallaxisPair(null, ant, rng, world, env, avgEnergy);
      }
      return;
    }

    // 2. Opportunistic trophallaxis (prioritize queen & hungry/thirsty nestmates)
    if (
      ant.carrying === CARRY.NONE &&
      (ant._trophCooldown || 0) <= 0 &&
      (ant.cropCarbs > 0.25 || ant.cropProtein > 0.2 || ant.hydration > 0.72)
    ) {
      const partner = this._findTrophallaxisPartner(ant, queen, world);
      if (partner && this._performTrophallaxis(ant, partner, world, rng)) {
        return;
      }
    }

    // 3. Hungry worker checks stored granary seeds if hungry & nothing better
    if (
      ant.energy < 0.5 &&
      ant.cropCarbs < 0.12 &&
      ant.carrying === CARRY.NONE &&
      ant.state !== ANT_STATE.RETURN_FOOD &&
      ant.state !== ANT_STATE.HARVEST &&
      ant.state !== ANT_STATE.DRINK
    ) {
      const granaryFood =
        this.food.find(
          (f) =>
            f.stored &&
            !f.spoiled &&
            f.type === FOOD_TYPE.BREAD &&
            f.mass > 0.05 &&
            f.carriedBy === null
        ) ||
        this.food.find(
          (f) =>
            f.stored &&
            !f.spoiled &&
            f.type !== FOOD_TYPE.WATER &&
            f.type !== FOOD_TYPE.CHAFF &&
            f.mass > 0.05 &&
            f.carriedBy === null
        );
      if (granaryFood && granary) {
        ant.state = ANT_STATE.HARVEST;
        this._setDestination(ant, granaryFood.x, granaryFood.y, world);
        ant.stateTimer = 20;
      } else if (ant.ageSec >= BIO.NURSE_MAX_AGE_SEC * 0.5) {
        // Venture out to forage when hungry!
        ant.state = ANT_STATE.FORAGE;
        const surfX = clamp(world.entranceX + rng.range(-75, 75), 14, WORLD.WIDTH_MM - 14);
        this._setDestination(ant, surfX, world.getSurfaceYMM(surfX) - 0.8, world);
        ant.stateTimer = 35;
      }
    }

    // 4. Hygienic refuse & necrophoresis check (aged corpses, spoiled food & seed chaff)
    if (
      ant.carrying === CARRY.NONE &&
      ant.state !== ANT_STATE.RETURN_FOOD &&
      ant.state !== ANT_STATE.CARRY_SPOIL &&
      ant.state !== ANT_STATE.NECROPHORESIS
    ) {
      const isInterior = (pt) => world.chambers.some((ch) => dist(pt.x, pt.y, ch.x, ch.y) <= ch.rx + 4);
      const corpse = this.corpses.find(
        (c) =>
          !c.onMidden &&
          c.carriedBy === null &&
          !(c.id === ant._avoidCorpseId && (ant._avoidCorpseTimer || 0) > 0) &&
          c.deadSec >= BIO.NECROMONE_ONSET_SEC &&
          (ant.ageSec >= BIO.NURSE_MAX_AGE_SEC || isInterior(c)) &&
          dist(ant.x, ant.y, c.x, c.y) < BIO.CORPSE_SENSE_DIST_MM
      );
      const refuseFood = !corpse
        ? this.food.find(
            (f) =>
              this._isRefuseFood(f) &&
              f.carriedBy === null &&
              !(f.id === ant._avoidFoodId && (ant._avoidFoodTimer || 0) > 0) &&
              dist(ant.x, ant.y, f.x, f.y) < BIO.CORPSE_SENSE_DIST_MM
          )
        : null;
      if ((corpse || refuseFood) && rng.chance(0.22)) {
        ant.state = ANT_STATE.NECROPHORESIS;
        const tgt = corpse || refuseFood;
        ant._refuseFoodId = refuseFood ? refuseFood.id : null;
        this._setDestination(ant, tgt.x, tgt.y, world);
        ant.stateTimer = 60;
        return;
      }
    }

    switch (ant.state) {
      case ANT_STATE.REST:
        // Underground vestibule trail sensing: incoming recruitment scent nudges waiting workers out
        if (
          world.chambers.length > 0 &&
          ant.y > world.getSurfaceYMM(ant.x) + 1.5 &&
          ant.y <= world.getNaturalSurfaceYMM(ant.x) + 26 &&
          Math.abs(ant.x - world.entranceX) < 24
        ) {
          const localTrail = world.getPheromone('trail', ant.x, ant.y);
          if (localTrail > 0.08) {
            ant.forageStimulus = Math.min(1.5, (ant.forageStimulus || 0) + Math.min(0.25, localTrail * 0.14 * dtSec));
          }
        }
        if (
          world.chambers.length > 0 &&
          (ant.forageStimulus || 0) >= BIO.FORAGE_STIMULUS_THRESHOLD &&
          effLight >= BIO.DIURNAL_NIGHT_LIGHT &&
          !dryConserve &&
          ant.ageSec >= BIO.NURSE_MAX_AGE_SEC * 0.4
        ) {
          ant.state = ANT_STATE.FORAGE;
          const hasMem = ant.memoryFoodX !== null && (ant.memoryFoodStrength || 0) > 0.25;
          let rawX;
          if (hasMem) {
            rawX = ant.memoryFoodX + rng.range(-5, 5);
            ant._trailFollowDir = 0;
          } else {
            const tDir = this._chooseTrailDirectionFromEntrance(world, rng);
            if (tDir !== 0) {
              ant._trailFollowDir = tDir;
              this.stats.trailRecruits++;
              rawX = world.entranceX + tDir * rng.range(22, 30);
            } else {
              ant._trailFollowDir = 0;
              rawX = world.entranceX + rng.range(-75, 75);
            }
          }
          const surfX = this._keepClearOfWaterDishX(rawX, world, 2.2);
          this._setDestination(ant, surfX, world.getSurfaceYMM(surfX) - 0.8, world);
          ant.stateTimer = rng.range(18, 36);
          break;
        }
        // Calm idle workers occasionally allogroom nearby nestmates (prioritizing callows)
        if (this._tryAllogrooming(ant, world, rng)) break;
        if (ant.stateTimer <= 0) {
          // Royal-chamber housekeeping: relocate cached food items out of the queen's chamber into non-royal storage
          if (ant.carrying === CARRY.NONE && ant.energy > 0.35 && ant.hydration > 0.35) {
            const strayInfo = this._findRoyalStrayFood(ant, world);
            if (strayInfo) {
              const inRoyal =
                dist(ant.x, ant.y, strayInfo.royal.x, strayInfo.royal.y) <= strayInfo.royal.rx + 2;
              if (rng.chance(inRoyal ? 0.85 : 0.60)) {
                this._assignRoyalFoodRelocation(ant, strayInfo, world, rng, queen);
                break;
              }
            }
          }
          // Demand-driven seed husking & salivary milling into ant bread
          if (
            ant.carrying === CARRY.NONE &&
            ant.energy > 0.30 &&
            ant.hydration >= BIO.MILL_MIN_HYDRATION &&
            this._needsAntBread(world, queen)
          ) {
            const millSeed = this._findMillableSeed(ant, world);
            if (millSeed) {
              const urgent =
                this.brood.some((b) => b.stage === BROOD_STAGE.LARVA && b.nutrition < 0.72) ||
                Boolean(queen && (queen.cropProtein < 0.62 || queen.energy < 0.72));
              if (rng.chance(urgent ? 0.80 : 0.55)) {
                this._assignSeedMilling(ant, millSeed, world);
                break;
              }
            }
          }
          // Young workers sensing brood pheromone are drawn to nursing duties
          if (
            ant.ageSec < BIO.NURSE_MAX_AGE_SEC &&
            this.brood.length > 0 &&
            world.getPheromone('brood', ant.x, ant.y) > 0.06 &&
            rng.chance(0.65)
          ) {
            ant.state = ANT_STATE.NURSE;
            ant.stateTimer = rng.range(16, 36);
            break;
          }
          const isDark = effLight < BIO.DIURNAL_NIGHT_LIGHT;
          const stayRestChance =
            world.chambers.length === 0
              ? 0.35
              : isDark
              ? 0.90
              : avgEnergy > 0.60
              ? 0.52
              : 0.35;
          if (!rng.chance(stayRestChance)) {
            ant.state = this._defaultRoleState(ant, rng, world, env, avgEnergy);
            ant.stateTimer = rng.range(14, 38);
          } else {
            const ch = this._selectRestChamber(ant, world, rng) || royal;
            if (ch) {
              if (isDark) {
                const floorHere = world.getChamberFloorYMM(ch, ant.x);
                const alreadyInRestChamber =
                  (ant.surfacePlane || 0) === 0 &&
                  dist(ant.x, ant.y, ch.x, ch.y) <= ch.rx * 0.85 &&
                  Math.abs(ant.y - (floorHere - WORKER_FOOT_MM)) <= 2.4 &&
                  !hasSolidObjectFootSupport(ant, this._stepSolidObjects, WORKER_FOOT_MM);
                const tooCloseToQueen =
                  Boolean(queen) &&
                  ant.ageSec >= BIO.NURSE_MAX_AGE_SEC &&
                  dist(ant.x, ant.y, queen.x, queen.y) < 4.5 &&
                  Math.abs((ant.z ?? 0) - (queen.z ?? 0)) < 1.8;
                if (alreadyInRestChamber && !tooCloseToQueen && rng.chance(0.88)) {
                  ant.targetX = ant.x;
                  ant.targetY = ant.y;
                  ant.waypointIds = null;
                  ant.detourPoints = null;
                  ant._restTargetZ = clamp(ant.z ?? 0, -3.2, 3.2);
                  ant.stateTimer = rng.range(55, 115);
                } else {
                  const spot = this._pickChamberRestSpot(ant, ch, world, rng, queen);
                  ant._restTargetZ = spot.z;
                  this._setDestination(ant, spot.x, spot.y, world);
                  const restDist = dist(ant.x, ant.y, ant.targetX, ant.targetY);
                  ant.stateTimer = Math.max(rng.range(55, 115), restDist / 2.2 + 35);
                }
              } else {
                // Social aggregation (thigmotaxis) near queen or fellow resting ants, avoiding stacking
                const restMate =
                  queen && dist(queen.x, queen.y, ch.x, ch.y) < ch.rx
                    ? queen
                    : this.ants.find(
                        (o) =>
                          o.id !== ant.id &&
                          o.state === ANT_STATE.REST &&
                          dist(o.x, o.y, ch.x, ch.y) < ch.rx
                      );
                const anchorX = restMate ? restMate.x : ch.x;
                const minRestX = ch.x - ch.rx * 0.65;
                const maxRestX = ch.x + ch.rx * 0.65;
                let tx = clamp(anchorX + rng.range(-ch.rx * 0.45, ch.rx * 0.45), minRestX, maxRestX);
                for (let k = 0; k < 5; k++) {
                  const crowd = this.ants.filter(
                    (o) =>
                      o.id !== ant.id &&
                      o.state === ANT_STATE.REST &&
                      Math.abs(o.x - tx) < 3.5 &&
                      Math.abs(o.y - ch.y) < ch.ry + 2
                  ).length;
                  if (crowd < 2) break;
                  tx = clamp(ch.x + rng.range(-ch.rx * 0.62, ch.rx * 0.62), minRestX, maxRestX);
                }
                ant._restTargetZ = null;
                this._setDestination(ant, tx, world.getChamberFloorYMM(ch, tx) - WORKER_FOOT_MM, world);
                const restDist = dist(ant.x, ant.y, ant.targetX, ant.targetY);
                ant.stateTimer = Math.max(rng.range(10, 22), restDist / 2.2 + 8);
              }
            } else {
              const deepest = this._deepestNode(world);
              if (deepest && deepest.y > world.getNaturalSurfaceYMM(deepest.x) + 12) {
                this._setDestination(ant, deepest.x + rng.range(-1.5, 1.5), deepest.y - 0.8, world);
              } else if (queen) {
                let tx = clamp(queen.x + rng.range(-10, 10), WORLD.WALL_MARGIN_MM + 6, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 6);
                if (this.digTips.length > 0 && Math.abs(tx - world.entranceX) < 5.5) {
                  const side = tx >= world.entranceX ? 1 : -1;
                  tx = clamp(world.entranceX + side * rng.range(6.0, 10.5), WORLD.WALL_MARGIN_MM + 6, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 6);
                }
                for (let k = 0; k < 5; k++) {
                  const crowd = this.ants.filter(
                    (o) =>
                      o.id !== ant.id &&
                      o.state === ANT_STATE.REST &&
                      Math.abs(o.x - tx) < 3.5 &&
                      Math.abs(o.y - (world.getSurfaceYMM(tx) - 0.8)) < 3.0
                  ).length;
                  const nearQueen = Math.abs(tx - queen.x) < 4.0;
                  const nearMouth = this.digTips.length > 0 && Math.abs(tx - world.entranceX) < 5.5;
                  if (crowd < 1 && !nearQueen && !nearMouth) break;
                  tx = clamp(queen.x + rng.range(-16, 16), WORLD.WALL_MARGIN_MM + 6, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 6);
                  if (this.digTips.length > 0 && Math.abs(tx - world.entranceX) < 5.5) {
                    const side = tx >= world.entranceX ? 1 : -1;
                    tx = clamp(world.entranceX + side * rng.range(6.0, 14.0), WORLD.WALL_MARGIN_MM + 6, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 6);
                  }
                }
                let bestZ = ant.targetZ ?? (ant.z ?? 0);
                let bestZScore = Infinity;
                for (const cz of [-3.2, -2.0, -0.8, 0.8, 2.0, 3.2]) {
                  let pen = 0;
                  for (const o of this.ants) {
                    if (o.id === ant.id || o.state !== ANT_STATE.REST) continue;
                    if (Math.abs(o.x - tx) < 6.0 && Math.abs((o.z ?? 0) - cz) < 1.6) {
                      pen += 1;
                    }
                  }
                  const sc = pen * 10 + Math.abs(cz - (ant.z ?? 0)) * 0.1 + rng.range(0, 0.4);
                  if (sc < bestZScore) {
                    bestZScore = sc;
                    bestZ = cz;
                  }
                }
                ant.targetZ = bestZ;
                this._setDestination(ant, tx, world.getSurfaceYMM(tx) - 0.8, world);
              }
              const restDist = dist(ant.x, ant.y, ant.targetX, ant.targetY);
              ant.stateTimer = Math.max(rng.range(10, 22), restDist / 2.2 + 8);
            }
          }
        }
        break;

      case ANT_STATE.PATROL: {
        if ((ant.alarmTimer || 0) > 0.5) {
          // Abort patrol due to threat WITHOUT resetting _lastPatrolReturnAgeSec (Greene & Gordon 2003)
          const refuge = royal || world.chambers[0] || null;
          if (refuge) {
            this._setDestination(ant, refuge.x, world.getChamberFloorYMM(refuge, refuge.x) - WORKER_FOOT_MM, world);
          } else {
            this._setDestination(ant, world.entranceX, world.getSurfaceYMM(world.entranceX) - 0.8, world);
          }
          ant.patrolPhase = 0;
          ant.state = ANT_STATE.REST;
          ant.stateTimer = rng.range(12, 24);
          break;
        }

        const onSurface = ant.y <= world.getSurfaceYMM(ant.x) + 2.5;
        if (onSurface && moveDt >= 0.05) {
          world.depositPheromone('home', ant.x, ant.y, 0.025);
        }

        const patrolFood = this._findBestFood(ant, world);
        if (patrolFood && patrolFood.type !== FOOD_TYPE.WATER) {
          const prevTx = ant.targetX;
          const prevTy = ant.targetY;
          const prevWp = ant.waypointIds;
          const prevDet = ant.detourPoints;
          this._setDestination(ant, patrolFood.x, patrolFood.y, world);
          if (ant._pathUnreachable) {
            if (patrolFood.id !== undefined) {
              ant._avoidFoodId = patrolFood.id;
              ant._avoidFoodTimer = 35;
            }
            if (ant.memoryFoodX !== null && Math.abs(ant.memoryFoodX - patrolFood.x) < 10) {
              ant.memoryFoodX = null;
              ant.memoryFoodStrength = 0;
            }
            ant._pathUnreachable = false;
            ant.targetX = prevTx;
            ant.targetY = prevTy;
            ant.waypointIds = prevWp;
            ant.detourPoints = prevDet;
          } else {
            ant.memoryFoodX = patrolFood.x;
            ant.memoryFoodStrength = 1.0;
            ant.patrolPhase = 0;
            ant.state = ANT_STATE.HARVEST;
            ant.stateTimer = 45;
            break;
          }
        }

        // Return leg: re-enter nest safely to unlock foraging
        if ((ant.patrolPhase || 0) >= 2) {
          const returnedUnderground = ant.y > world.getNaturalSurfaceYMM(ant.x) + 6;
          const returnedAtEntrance =
            onSurface && Math.abs(ant.x - world.entranceX) < 5.0 && world.chambers.length === 0;
          if (returnedUnderground || returnedAtEntrance || dist(ant.x, ant.y, ant.targetX, ant.targetY) < 3.5) {
            this._lastPatrolReturnAgeSec = 0;
            this._stimulateForagingNeighbors(ant, world, 0.35);
            ant.patrolPhase = 0;
            ant.state =
              effLight >= BIO.DIURNAL_NIGHT_LIGHT && !dryConserve && rng.chance(0.55)
                ? ANT_STATE.FORAGE
                : ANT_STATE.REST;
            ant.stateTimer = rng.range(12, 26);
          }
          break;
        }

        // Outward zig-zag patrol legs
        const needsSurfaceLaunch =
          !onSurface &&
          (ant.patrolPhase || 0) === 0 &&
          ant.targetY > world.getSurfaceYMM(ant.targetX) + 4;
        if (
          ant.stateTimer <= 0 ||
          needsSurfaceLaunch ||
          (onSurface && Math.abs(ant.x - ant.targetX) < 3.8)
        ) {
          const phase = ant.patrolPhase || 0;
          if (phase === 0) {
            const dir = rng.chance(0.5) ? 1 : -1;
            const rawX = clamp(
              world.entranceX + dir * rng.range(18, 52),
              WORLD.WALL_MARGIN_MM + 4,
              WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4
            );
            const tx = this._keepClearOfWaterDishX(rawX, world, 2.4);
            const ty = world.getSurfaceYMM(tx) - 0.8;
            this._setDestination(ant, tx, ty, world);
            ant.patrolPhase = 1;
            ant.stateTimer = Math.max(rng.range(14, 26), dist(ant.x, ant.y, tx, ty) / 2.6 + 10);
          } else {
            ant.patrolPhase = 2;
            const destChamber = royal || world.chambers[0] || null;
            if (destChamber) {
              this._setDestination(
                ant,
                destChamber.x,
                world.getChamberFloorYMM(destChamber, destChamber.x) - WORKER_FOOT_MM,
                world
              );
            } else {
              this._setDestination(ant, world.entranceX, world.getSurfaceYMM(world.entranceX) - 0.8, world);
            }
            ant.stateTimer = 45;
          }
        }
        break;
      }

      case ANT_STATE.NURSE: {
        // Active brood carrier: deliver brood to target chamber & sorted zone
        if (
          ant.carrying === CARRY.EGG ||
          ant.carrying === CARRY.LARVA ||
          ant.carrying === CARRY.PUPA
        ) {
          const b = this.brood.find((it) => it.id === ant.carryingId);
          if (!b) {
            ant.carrying = CARRY.NONE;
            ant.carryingId = null;
            ant.carryingMeta = 0;
            ant.broodTargetChamberId = null;
            break;
          }
          if (dist(ant.x, ant.y, ant.targetX, ant.targetY) < 3.8) {
            b.carriedBy = null;
            let bx = ant.targetX;
            let by = ant.targetY;
            if (world.isSolidMM(bx, by)) {
              bx = ant.x;
              by = ant.y;
            }
            const floorY = world.findFloorYMM(bx, by, 8.0);
            if (floorY !== null && !world.isSolidMM(bx, floorY - 0.55)) {
              by = floorY - 0.55;
            }
            b.x = bx;
            b.y = by;
            b.z = clamp(ant.z ?? getBroodZ(b), -3.2, 3.2);
            ant.carrying = CARRY.NONE;
            ant.carryingId = null;
            ant.carryingMeta = 0;
            ant.broodTargetChamberId = null;
            this.stats.broodRelocated = (this.stats.broodRelocated || 0) + 1;
            ant.stateTimer = rng.range(5, 12);
          } else if (ant.stateTimer <= 0) {
            if (ant.carryingId !== null) {
              ant._avoidBroodId = ant.carryingId;
              ant._avoidBroodTimer = 20;
            }
            this._dropCarriedObject(ant, world);
            ant.broodTargetChamberId = null;
            ant.targetX = ant.x;
            ant.targetY = ant.y;
            ant.waypointIds = null;
            ant.detourPoints = null;
            ant.stateTimer = rng.range(4, 10);
          }
          break;
        }

        // Emergency trophic recycling when colony is critically starving & no food exists
        if (avgEnergy < 0.22 && !hasEdibleFood && ant.energy < 0.35 && this.brood.length > 0) {
          const victimIdx = this.brood.findIndex((b) => b.stage === BROOD_STAGE.LARVA && b.carriedBy === null);
          if (victimIdx !== -1) {
            this.brood.splice(victimIdx, 1);
            ant.cropProtein = Math.min(1, ant.cropProtein + 0.45);
            ant.energy = Math.min(0.65, ant.energy + 0.22);
            this.stats.cannibalizedBrood++;
            this.logEvent(
              'warning',
              'Under severe starvation, a nurse consumed a starving larva to recycle protein for the queen.',
              wallMs
            );
            break;
          }
        }

        // Feed hungry larva (prioritize nearby or highest brood-pheromone chamber; chew stored solid protein/seeds if crop is low)
        const findHungryLarva = () => {
          const candidates = this.brood.filter(
            (b) =>
              b.stage === BROOD_STAGE.LARVA &&
              b.nutrition < 0.72 &&
              b.carriedBy === null &&
              !(b.id === ant._avoidBroodId && (ant._avoidBroodTimer || 0) > 0)
          );
          if (candidates.length === 0) return null;
          let best = candidates[0];
          let bestScore = -Infinity;
          for (const b of candidates) {
            const d = dist(ant.x, ant.y, b.x, b.y);
            const scent = world.getPheromone('brood', b.x, b.y);
            const score = (d <= 24 ? 10 : 0) + scent * 4.0 - d * 0.08 + (1 - b.nutrition) * 2.0;
            if (score > bestScore) {
              bestScore = score;
              best = b;
            }
          }
          return best;
        };
        const hungryLarva = findHungryLarva();
        if (hungryLarva) {
          if (ant.cropProtein > 0.08) {
            if (dist(ant.x, ant.y, hungryLarva.x, hungryLarva.y) < 3.6) {
              const give = Math.min(ant.cropProtein, 0.28, 1 - hungryLarva.nutrition);
              ant.cropProtein -= give;
              hungryLarva.nutrition = Math.min(1, hungryLarva.nutrition + give);
              ant.stateTimer = rng.range(6, 14);
            } else if (ant.stateTimer <= 0 || dist(ant.targetX, ant.targetY, hungryLarva.x, hungryLarva.y) > 4) {
              this._setDestination(ant, hungryLarva.x, hungryLarva.y, world);
              ant.stateTimer = 18;
            }
            break;
          }
          // Fetch stored solid food (protein -> ant bread -> edible fallback) to feed larvae
          const storedProtein = this.food.find(
            (f) =>
              f.stored &&
              !f.spoiled &&
              !f.onMidden &&
              f.type === FOOD_TYPE.PROTEIN &&
              f.mass > 0.05 &&
              f.carriedBy === null
          );
          const storedBread = !storedProtein
            ? this.food.find(
                (f) =>
                  f.stored &&
                  !f.spoiled &&
                  !f.onMidden &&
                  f.type === FOOD_TYPE.BREAD &&
                  f.mass > 0.05 &&
                  f.carriedBy === null
              )
            : null;
          if (
            !storedProtein &&
            !storedBread &&
            hungryLarva.nutrition > 0.25 &&
            ant.hydration >= BIO.MILL_MIN_HYDRATION &&
            ant.energy > 0.35 &&
            !this.ants.some(
              (o) =>
                o.id !== ant.id &&
                o.state === ANT_STATE.HARVEST &&
                o._millSeedId !== null &&
                o._millSeedId !== undefined
            )
          ) {
            const millSeed = this._findMillableSeed(ant, world);
            if (millSeed && rng.chance(0.45)) {
              this._assignSeedMilling(ant, millSeed, world);
              break;
            }
          }
          const storedFood =
            storedProtein ||
            storedBread ||
            this.food.find(
              (f) =>
                f.stored &&
                !f.spoiled &&
                !f.onMidden &&
                f.type !== FOOD_TYPE.WATER &&
                f.type !== FOOD_TYPE.CHAFF &&
                f.protein > 0.1 &&
                f.mass > 0.05 &&
                f.carriedBy === null
            );
          if (storedFood) {
            if (dist(ant.x, ant.y, storedFood.x, storedFood.y) < 3.6) {
              const bite = Math.min(storedFood.mass, 0.24);
              storedFood.mass -= bite;
              ant.cropProtein = Math.min(1, ant.cropProtein + bite * storedFood.protein * 1.15);
              ant.cropCarbs = Math.min(1, ant.cropCarbs + bite * storedFood.carbs * 0.5);
              if (storedFood.mass <= 0.05) {
                this.food = this.food.filter((it) => it.id !== storedFood.id);
              }
              this._setDestination(ant, hungryLarva.x, hungryLarva.y, world);
              ant.stateTimer = 20;
            } else if (ant.stateTimer <= 0 || dist(ant.targetX, ant.targetY, storedFood.x, storedFood.y) > 4) {
              this._setDestination(ant, storedFood.x, storedFood.y, world);
              ant.stateTimer = 22;
            }
            break;
          }
        }

        // Proactive queen provisioning: deliver crop nutrients/water directly OR fetch stored protein/seeds/water
        if (
          queen &&
          (queen.cropProtein < 0.62 || queen.energy < 0.72 || queen.hydration < 0.72) &&
          ant.carrying === CARRY.NONE
        ) {
          const alreadyHasForQueen =
            (queen.cropProtein < 0.62 && ant.cropProtein > 0.16) ||
            (queen.energy < 0.72 && ant.cropCarbs > 0.20) ||
            (queen.hydration < 0.72 && ant.hydration > queen.hydration + 0.14);
          if (alreadyHasForQueen) {
            const feedPose = this._getQueenFeedingPose(queen, world);
            if (feedPose && !this._isQueenFeedStationBusy(ant, queen, feedPose)) {
              const feedStatus = this._routeWorkerToFeedQueen(ant, queen, world, rng);
              if (feedStatus === 'ready' && (ant._trophCooldown || 0) <= 0) {
                if (this._performTrophallaxis(ant, queen, world, rng)) {
                  break;
                }
              } else if (
                feedStatus === 'approaching' ||
                feedStatus === 'turning' ||
                feedStatus === 'aligning'
              ) {
                ant.stateTimer = Math.max(ant.stateTimer, 18);
                break;
              }
            } else {
              ant._approachQueenFeed = false;
              ant._approachQueenZ = null;
            }
          }
          if ((queen.cropProtein < 0.62 || queen.energy < 0.72) && ant.cropProtein < 0.25) {
            const storedFood =
              (queen.cropProtein < 0.62
                ? this.food.find(
                    (f) =>
                      f.stored &&
                      !f.spoiled &&
                      !f.onMidden &&
                      f.type === FOOD_TYPE.PROTEIN &&
                      f.mass > 0.05 &&
                      f.carriedBy === null
                  )
                : null) ||
              this.food.find(
                (f) =>
                  f.stored &&
                  !f.spoiled &&
                  !f.onMidden &&
                  f.type === FOOD_TYPE.BREAD &&
                  f.mass > 0.05 &&
                  f.carriedBy === null
              ) ||
              this.food.find(
                (f) =>
                  f.stored &&
                  !f.spoiled &&
                  !f.onMidden &&
                  f.type !== FOOD_TYPE.WATER &&
                  f.type !== FOOD_TYPE.CHAFF &&
                  (queen.cropProtein < 0.62 ? f.protein > 0.1 : f.carbs > 0.1) &&
                  f.mass > 0.05 &&
                  f.carriedBy === null
              );
            if (storedFood) {
              if (dist(ant.x, ant.y, storedFood.x, storedFood.y) < 3.6) {
                const bite = Math.min(storedFood.mass, 0.24);
                storedFood.mass -= bite;
                ant.cropProtein = Math.min(1, ant.cropProtein + bite * storedFood.protein * 1.15);
                ant.cropCarbs = Math.min(1, ant.cropCarbs + bite * storedFood.carbs * 0.5);
                if (storedFood.mass <= 0.05) {
                  this.food = this.food.filter((it) => it.id !== storedFood.id);
                }
                this._routeWorkerToFeedQueen(ant, queen, world, rng);
                ant.stateTimer = 24;
              } else if (ant.stateTimer <= 0 || dist(ant.targetX, ant.targetY, storedFood.x, storedFood.y) > 4) {
                this._setDestination(ant, storedFood.x, storedFood.y, world);
                ant.stateTimer = 22;
              }
              break;
            }
          }
          // Send 1 nurse to fetch water from dish when queen is thirsty and nurse is not yet hydrated enough
          if (
            queen.hydration < 0.62 &&
            ant.hydration <= queen.hydration + 0.14 &&
            world.waterDish &&
            world.waterDish.level > 0.05 &&
            !this.ants.some((o) => o.id !== ant.id && o.state === ANT_STATE.DRINK && o._drinkingForQueen)
          ) {
            const dish = world.waterDish;
            const rimX = dish.x + (ant.x >= dish.x ? dish.widthMM * 0.5 - 0.35 : -(dish.widthMM * 0.5 - 0.35));
            const rimY = world.getWaterDishRimYMM() - WORKER_FOOT_MM;
            ant._drinkingForQueen = true;
            ant._layFoodTrail = false;
            ant.state = ANT_STATE.DRINK;
            this._setDestination(ant, rimX, rimY, world);
            ant.stateTimer = 90;
            break;
          }
        }

        // Active brood transport: bright-light rescue, hygroregulation, and spatial stage sorting
        if (ant.carrying === CARRY.NONE && this.brood.length > 0 && world.chambers.length > 0) {
          const lightRescueActive =
            (this._lastLightExposeAgeSec ?? 9999) < 45 ||
            ((ant.alarmTimer || 0) > 0.5 && (this._lastLightExposeAgeSec ?? 9999) < 90);
          let pickBrood = null;
          let destSpot = null;

          if (lightRescueActive) {
            const deepCh = world.chambers.reduce((d, c) => (c.y > d.y ? c : d), world.chambers[0]);
            pickBrood = this.brood.find(
              (b) =>
                b.carriedBy === null &&
                !(b.id === ant._avoidBroodId && (ant._avoidBroodTimer || 0) > 0) &&
                dist(b.x, b.y, deepCh.x, deepCh.y) > deepCh.rx + 4
            );
            if (pickBrood) {
              destSpot = this._getBroodStageChamberAndSpot(world, pickBrood.stage, true, rng);
            }
          }

          if (!pickBrood) {
            for (const b of this.brood) {
              if (b.carriedBy !== null) continue;
              if (b.id === ant._avoidBroodId && (ant._avoidBroodTimer || 0) > 0) continue;
              const pref = BIO.BROOD_MOISTURE[b.stage] || BIO.BROOD_MOISTURE[BROOD_STAGE.LARVA];
              const m = world.getMoistureMM(b.x, b.y);
              const needsMove =
                m < pref.min + 0.06 || (b.stage === BROOD_STAGE.PUPA && m > 0.78);
              if (!needsMove) continue;
              const best = this._getBroodStageChamberAndSpot(world, b.stage, false, rng);
              if (!best) continue;
              const curCh = world.chambers.find((c) => dist(b.x, b.y, c.x, c.y) <= c.rx + 4);
              const curScore = curCh ? this._scoreChamberForBrood(world, curCh, b.stage) : -1.0;
              const bestScore = this._scoreChamberForBrood(world, best.chamber, b.stage);
              if (bestScore > curScore + 0.12) {
                pickBrood = b;
                destSpot = best;
                break;
              }
            }
          }

          if (
            !pickBrood &&
            !lightRescueActive &&
            (ant.stateTimer <= 0 || dist(ant.x, ant.y, ant.targetX, ant.targetY) < 4.5) &&
            rng.chance(0.35)
          ) {
            for (const b of this.brood) {
              if (b.carriedBy !== null) continue;
              if (b.id === ant._avoidBroodId && (ant._avoidBroodTimer || 0) > 0) continue;
              const best = this._getBroodStageChamberAndSpot(world, b.stage, false, rng);
              if (!best) continue;
              const curCh = world.chambers.find((c) => dist(b.x, b.y, c.x, c.y) <= c.rx + 4);
              const curScore = curCh ? this._scoreChamberForBrood(world, curCh, b.stage) : -1.0;
              const bestScore = this._scoreChamberForBrood(world, best.chamber, b.stage);
              const betterChamber = (!curCh || curCh.id !== best.chamber.id) && bestScore > curScore + 0.08;
              const sameChamberSort = curCh && curCh.id === best.chamber.id && Math.abs(b.x - best.x) > 5.0;
              if (betterChamber || sameChamberSort) {
                pickBrood = b;
                destSpot = best;
                break;
              }
            }
          }

          if (pickBrood && destSpot) {
            if (dist(ant.x, ant.y, pickBrood.x, pickBrood.y) < 3.6) {
              pickBrood.carriedBy = ant.id;
              ant.carrying =
                pickBrood.stage === BROOD_STAGE.EGG
                  ? CARRY.EGG
                  : pickBrood.stage === BROOD_STAGE.LARVA
                  ? CARRY.LARVA
                  : CARRY.PUPA;
              ant.carryingId = pickBrood.id;
              ant.carryingMeta = pickBrood.stage;
              ant.broodTargetChamberId = destSpot.chamber.id;
              this._setDestination(ant, destSpot.x, destSpot.y, world);
              ant.stateTimer = 45;
              break;
            }
            if (ant.stateTimer <= 0 || dist(ant.targetX, ant.targetY, pickBrood.x, pickBrood.y) > 4) {
              this._setDestination(ant, pickBrood.x, pickBrood.y, world);
              ant.stateTimer = Math.max(20, dist(ant.x, ant.y, pickBrood.x, pickBrood.y) / 3.0 + 8);
              break;
            }
          }
        }

        // Brood grooming / licking (low priority; reduces desiccation slightly)
        if (
          ant.carrying === CARRY.NONE &&
          (ant.allogroomCooldown || 0) <= 0 &&
          (ant.pauseTimer || 0) <= 0 &&
          ant.turnProgress < 0 &&
          this.brood.length > 0
        ) {
          const nearBrood = this.brood.find(
            (b) =>
              b.carriedBy === null &&
              dist(ant.x, ant.y, b.x, b.y) <= 3.4 &&
              world.hasClearLine(ant.x, ant.y, b.x, b.y)
          );
          if (nearBrood && rng.chance(0.28)) {
            ant.pauseKind = 6;
            ant.pauseTimer = rng.range(1.6, 2.8);
            ant._groomBroodId = nearBrood.id;
            ant.allogroomCooldown = rng.range(10, 20);
            ant.speed = 0;
            this._aimHeadToward(ant, nearBrood.x, nearBrood.y, world, 0.42);
            nearBrood.drySec = Math.max(0, (nearBrood.drySec || 0) - 300);
            nearBrood.freshLaid = false;
            this.stats.broodGroomCount++;
            break;
          }
        }

        // Allogroom nearby idle/callow nestmates when nothing urgent awaits
        if (this._tryAllogrooming(ant, world, rng)) {
          break;
        }

        // Queen retinue tending: groom & antennate the queen when standing near her
        if (
          queen &&
          ant.carrying === CARRY.NONE &&
          queen.state !== ANT_STATE.TROPHALLAXIS &&
          queen.turnProgress < 0 &&
          ant.turnProgress < 0 &&
          (ant.pauseTimer || 0) <= 0 &&
          Math.abs((ant.z ?? 0) - (queen.z ?? 0)) <= 3.2 &&
          dist(ant.x, ant.y, queen.x, queen.y) <= BIO.QUEEN_TEND_DIST_MM &&
          world.hasClearLine(ant.x, ant.y, queen.x, queen.y)
        ) {
          const facingAway = (queen.x - ant.x) * (ant.facingLeft ? -1 : 1) < -0.5;
          if (facingAway) {
            if (Math.abs(Math.sin(ant.angle)) < 0.65 && (ant._uTurnCooldown || 0) <= 0) {
              const toQAngle = wrapAngle(Math.atan2(queen.y - ant.y, queen.x - ant.x));
              this._startPivotTurn(ant, toQAngle, world, rng);
            }
            break;
          }
          if ((ant.queenTendCooldown || 0) <= 0) {
            const doGroom = rng.chance(0.60);
            const dur = doGroom ? rng.range(2.2, 3.8) : rng.range(0.7, 1.3);
            ant.pauseKind = doGroom ? 6 : 2;
            ant.pauseTimer = dur;
            ant._greetPartnerId = queen.id;
            ant.targetZ = this._workerQueenTargetZ(ant, queen, ant.z ?? 0);
            ant.queenContactAgeSec = 0;
            ant.queenTendCooldown = doGroom ? rng.range(9, 18) : rng.range(8, 15);
            ant.speed = 0;
            this._aimHeadToward(ant, queen.x, queen.y, world, 0.52);
            const inFrontOfQueen = (ant.x - queen.x) * (queen.facingLeft ? -1 : 1) > 0.5;
            if (queen.speed < 0.25 && (queen.pauseTimer || 0) <= 0) {
              if (doGroom) {
                queen.pauseKind = 7;
                queen.pauseTimer = dur;
                queen._greetPartnerId = ant.id;
              } else if ((queen.greetCooldown || 0) <= 0 && inFrontOfQueen) {
                queen.pauseKind = 2;
                queen.pauseTimer = dur;
                queen.greetCooldown = rng.range(4.5, 9.0);
                queen._greetPartnerId = ant.id;
                this._aimHeadToward(queen, ant.x, ant.y, world, 0.45);
              }
            }
            if (doGroom) this.stats.queenTendCount++;
            else this.stats.antennationCount++;
            break;
          }
        }

        // Proactive royal-chamber housekeeping: relocate stray food out of the queen's chamber
        if (ant.carrying === CARRY.NONE && ant.energy > 0.35 && ant.hydration > 0.35) {
          const strayInfo = this._findRoyalStrayFood(ant, world);
          if (strayInfo && rng.chance(0.75)) {
            this._assignRoyalFoodRelocation(ant, strayInfo, world, rng, queen);
            break;
          }
        }

        // Keep tending around brood cluster (guided by brood pheromone) or queen retinue attendance ring
        const isDark = effLight < BIO.DIURNAL_NIGHT_LIGHT;
        if (isDark) {
          const nearQueenStation =
            Boolean(queen) &&
            dist(ant.x, ant.y, queen.x, queen.y) <= 7.5 &&
            world.hasClearLine(ant.x, ant.y, queen.x, queen.y);
          const nearBroodStation = this.brood.some(
            (b) => b.carriedBy === null && dist(ant.x, ant.y, b.x, b.y) <= 5.0
          );
          const arrivedNoStation =
            dist(ant.x, ant.y, ant.targetX, ant.targetY) < 2.2 && !nearQueenStation && !nearBroodStation;
          if (ant.stateTimer <= 0 || arrivedNoStation) {
            const retinueShort = Boolean(
              queen && this._countQueenRetinue(queen, 10) < this._desiredRetinueSize(world)
            );
            const needRetinue =
              Boolean(queen) &&
              (retinueShort || this.brood.length === 0 || rng.chance(0.25));
            if (
              ant.stateTimer <= 0 &&
              (ant.surfacePlane || 0) === 0 &&
              ((needRetinue && nearQueenStation) || (!needRetinue && nearBroodStation)) &&
              rng.chance(0.80)
            ) {
              ant.targetX = ant.x;
              ant.targetY = ant.y;
              ant.waypointIds = null;
              ant.detourPoints = null;
              ant.stateTimer = rng.range(35, 75);
              if (!needRetinue && rng.chance(ant.ageSec >= BIO.NURSE_MAX_AGE_SEC ? 0.65 : 0.20)) {
                ant.state = ANT_STATE.REST;
              }
            } else {
              let broodTarget = null;
              if (!needRetinue && this.brood.length > 0) {
                let bestBroodCh = null;
                let bestScent = -1;
                for (const ch of world.chambers) {
                  const s = world.getPheromone('brood', ch.x, ch.y);
                  if (s > bestScent) {
                    bestScent = s;
                    bestBroodCh = ch;
                  }
                }
                const uncarried = this.brood.filter((b) => b.carriedBy === null);
                if (bestBroodCh && bestScent > 0.01) {
                  broodTarget = uncarried.find((b) => dist(b.x, b.y, bestBroodCh.x, bestBroodCh.y) <= bestBroodCh.rx + 4) || uncarried[0] || null;
                } else {
                  broodTarget = uncarried[0] || null;
                }
              }
              const holdOrGo = (tx, ty) => {
                if (dist(ant.x, ant.y, tx, ty) < 2.2) {
                  ant.targetX = ant.x;
                  ant.targetY = ant.y;
                  ant.waypointIds = null;
                  ant.detourPoints = null;
                } else {
                  this._setDestination(ant, tx, ty, world);
                }
              };
              if (broodTarget) {
                holdOrGo(broodTarget.x + rng.range(-2.5, 2.5), broodTarget.y);
              } else if (queen) {
                const offsets = [-5.4, -4.4, 4.4, 5.4];
                const off = offsets[ant.id % 4];
                const qCh = world.chambers.find((c) => dist(queen.x, queen.y, c.x, c.y) <= c.rx + 2) || null;
                if (qCh) {
                  const tx = clamp(queen.x + off, qCh.x - qCh.rx * 0.65, qCh.x + qCh.rx * 0.65);
                  holdOrGo(tx, world.getChamberFloorYMM(qCh, tx) - WORKER_FOOT_MM);
                } else if (queen.y > world.getNaturalSurfaceYMM(queen.x) + 10) {
                  // Inside narrow founding shaft: wait calmly just above/below the queen instead of pacing into side walls
                  const sy = clamp(queen.y + (ant.id % 2 === 0 ? -3.4 : 3.4), world.getNaturalSurfaceYMM(queen.x) + 8, WORLD.HEIGHT_MM - 18);
                  holdOrGo(queen.x, world.isSolidMM(queen.x, sy) ? queen.y : sy);
                } else {
                  let desiredX = queen.x + off;
                  if (
                    world.isOpenShaftMouthAt(world.entranceX) &&
                    Math.abs(desiredX - world.entranceX) < 6.0
                  ) {
                    desiredX = queen.x - off;
                  }
                  const tx = this._keepClearOfWaterDishX(desiredX, world, 2.2);
                  holdOrGo(tx, world.getSurfaceYMM(tx) - WORKER_FOOT_MM);
                }
                ant.targetZ = this._workerQueenTargetZ(ant, queen, ant.z ?? 0);
              } else if (royal) {
                const tx = clamp(
                  royal.x + rng.range(-royal.rx * 0.55, royal.rx * 0.55),
                  royal.x - royal.rx * 0.65,
                  royal.x + royal.rx * 0.65
                );
                holdOrGo(tx, world.getChamberFloorYMM(royal, tx) - WORKER_FOOT_MM);
              }
              ant.stateTimer = Math.max(rng.range(35, 70), dist(ant.x, ant.y, ant.targetX, ant.targetY) / 3.2 + 16);
              if (!needRetinue && rng.chance(ant.ageSec >= BIO.NURSE_MAX_AGE_SEC ? 0.65 : 0.20)) {
                ant.state = ANT_STATE.REST;
              }
            }
          }
        } else if (ant.stateTimer <= 0 || dist(ant.x, ant.y, ant.targetX, ant.targetY) < 2.2) {
          const needRetinue = queen && (this._countQueenRetinue(queen, 10) < this._desiredRetinueSize(world) || this.brood.length === 0 || rng.chance(0.55));
          let broodTarget = null;
          if (!needRetinue && this.brood.length > 0) {
            let bestBroodCh = null;
            let bestScent = -1;
            for (const ch of world.chambers) {
              const s = world.getPheromone('brood', ch.x, ch.y);
              if (s > bestScent) {
                bestScent = s;
                bestBroodCh = ch;
              }
            }
            const uncarried = this.brood.filter((b) => b.carriedBy === null);
            if (bestBroodCh && bestScent > 0.01) {
              broodTarget = uncarried.find((b) => dist(b.x, b.y, bestBroodCh.x, bestBroodCh.y) <= bestBroodCh.rx + 4) || uncarried[0] || null;
            } else {
              broodTarget = uncarried[0] || null;
            }
          }
          if (broodTarget) {
            this._setDestination(ant, broodTarget.x + rng.range(-2.5, 2.5), broodTarget.y, world);
          } else if (queen) {
            const offsets = [-5.4, -4.4, 4.4, 5.4];
            const off = offsets[ant.id % 4];
            const qCh = world.chambers.find((c) => dist(queen.x, queen.y, c.x, c.y) <= c.rx + 2) || null;
            if (qCh) {
              const tx = clamp(queen.x + off, qCh.x - qCh.rx * 0.65, qCh.x + qCh.rx * 0.65);
              this._setDestination(ant, tx, world.getChamberFloorYMM(qCh, tx) - WORKER_FOOT_MM, world);
            } else if (queen.y > world.getNaturalSurfaceYMM(queen.x) + 10) {
              // Inside narrow founding shaft: wait calmly just above/below the queen instead of pacing into side walls
              const sy = clamp(queen.y + (ant.id % 2 === 0 ? -3.4 : 3.4), world.getNaturalSurfaceYMM(queen.x) + 8, WORLD.HEIGHT_MM - 18);
              this._setDestination(ant, queen.x, world.isSolidMM(queen.x, sy) ? queen.y : sy, world);
            } else {
              let desiredX = queen.x + off;
              if (
                world.isOpenShaftMouthAt(world.entranceX) &&
                Math.abs(desiredX - world.entranceX) < 6.0
              ) {
                desiredX = queen.x - off;
              }
              const tx = this._keepClearOfWaterDishX(desiredX, world, 2.2);
              this._setDestination(ant, tx, world.getSurfaceYMM(tx) - WORKER_FOOT_MM, world);
            }
            ant.targetZ = this._workerQueenTargetZ(ant, queen, ant.z ?? 0);
          } else if (royal) {
            const tx = clamp(
              royal.x + rng.range(-royal.rx * 0.55, royal.rx * 0.55),
              royal.x - royal.rx * 0.65,
              royal.x + royal.rx * 0.65
            );
            this._setDestination(
              ant,
              tx,
              world.getChamberFloorYMM(royal, tx) - WORKER_FOOT_MM,
              world
            );
          }
          ant.stateTimer = Math.max(rng.range(10, 20), dist(ant.x, ant.y, ant.targetX, ant.targetY) / 3.2 + 8);
          if (!needRetinue && rng.chance(0.2)) ant.state = ANT_STATE.REST;
        }
        break;
      }

      case ANT_STATE.FORAGE: {
        // Diurnal retreat at night in established colonies (Gordon 1983, 2002)
        if (
          effLight < BIO.DIURNAL_NIGHT_LIGHT &&
          world.chambers.length > 0 &&
          avgEnergy > 0.35 &&
          ant.hydration > 0.35 &&
          ant.carrying === CARRY.NONE
        ) {
          if (ant.y <= world.getSurfaceYMM(ant.x) + 2.5 && moveDt >= 0.05) {
            world.depositPheromone('home', ant.x, ant.y, 0.015);
          }
          const home = this._selectRestChamber(ant, world, rng) || royal;
          if (home) {
            const spot = this._pickChamberRestSpot(ant, home, world, rng, queen);
            ant._restTargetZ = spot.z;
            this._setDestination(ant, spot.x, spot.y, world);
            ant.stateTimer = Math.max(rng.range(50, 100), dist(ant.x, ant.y, spot.x, spot.y) / 2.2 + 30);
          } else {
            ant.stateTimer = rng.range(50, 100);
          }
          ant._trailFollowDir = 0;
          ant.state = ANT_STATE.REST;
          break;
        }

        // Never lose track of carried food while foraging (prevents double-pickup leaks)
        if (this._isEdibleFoodCarry(ant.carrying)) {
          const destChamber = this._selectFoodStorageChamber(world, ant.carrying);
          this._routeReturnFoodToChamber(ant, world, destChamber, rng, queen);
          break;
        }
        if (ant.carrying === CARRY.CHAFF) {
          const mx = clamp(world.middenX + rng.range(-7, 7), WORLD.WIDTH_MM - 48, WORLD.WIDTH_MM - 10);
          ant.state = ANT_STATE.NECROPHORESIS;
          ant._refuseFoodId = ant.carryingId;
          this._setDestination(ant, mx, world.getSurfaceYMM(mx) - 0.8, world);
          ant.stateTimer = 110;
          break;
        }

        // Deposit faint home breadcrumb while leaving
        if (moveDt >= 0.05) {
          world.depositPheromone('home', ant.x, ant.y, ant.y > world.getSurfaceYMM(ant.x) + 1 ? 0.015 : 0.012);
        }

        // Sense food or water on surface
        const targetFood = this._findBestFood(ant, world);
        if (targetFood) {
          if ((ant.pauseTimer || 0) > 0 && ant.pauseKind === 5) {
            break;
          }
          this._setDestination(ant, targetFood.x, targetFood.y, world);
          if (ant._pathUnreachable) {
            if (targetFood.id !== undefined) {
              ant._avoidFoodId = targetFood.id;
              ant._avoidFoodTimer = 35;
            }
            if (ant.memoryFoodX !== null && Math.abs(ant.memoryFoodX - targetFood.x) < 10) {
              ant.memoryFoodX = null;
              ant.memoryFoodStrength = 0;
            }
            ant._pathUnreachable = false;
            ant.targetX = ant.x;
            ant.targetY = ant.y;
            ant.stateTimer = 0;
          } else {
            if (targetFood.type !== FOOD_TYPE.WATER) {
              ant.memoryFoodX = targetFood.x;
              ant.memoryFoodStrength = 1.0;
            }
            ant.state = targetFood.type === FOOD_TYPE.WATER ? ANT_STATE.DRINK : ANT_STATE.HARVEST;
            ant.stateTimer = targetFood.isWaterDish ? 90 : 45;
            break;
          }
        }

        // True outward trail tropotaxis + end-of-trail local search (never reverses toward entrance peak)
        const onSurface = ant.y <= world.getSurfaceYMM(ant.x) + 2.5;
        const hasSiteMemory = ant.memoryFoodX !== null && (ant.memoryFoodStrength || 0) > 0.25;
        if (onSurface && !hasSiteMemory) {
          if ((ant._trailFollowDir || 0) === 0 && (ant._trailSearchTimer || 0) <= 0) {
            const nearEntrance = Math.abs(ant.x - world.entranceX) <= 12;
            if (nearEntrance) {
              const tDir = this._chooseTrailDirectionFromEntrance(world, rng);
              if (tDir !== 0) {
                const chosenTrail = this._sampleSurfaceTrailSide(world, tDir);
                if (chosenTrail >= BIO.TRAIL_FOLLOW_THRESHOLD * 0.6) {
                  ant._trailFollowDir = tDir;
                  this.stats.trailRecruits++;
                  const nx = this._keepClearOfWaterDishX(world.entranceX + tDir * rng.range(22, 30), world, 2.2);
                  this._setDestination(ant, nx, world.getSurfaceYMM(nx) - 0.8, world);
                  ant.stateTimer = rng.range(16, 28);
                } else {
                  ant._trailFollowDir = 0;
                  if (Math.abs(ant.targetX - world.entranceX) < 18) {
                    const nx = this._keepClearOfWaterDishX(
                      clamp(world.entranceX + tDir * rng.range(28, 75), WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4),
                      world,
                      2.2
                    );
                    this._setDestination(ant, nx, world.getSurfaceYMM(nx) - 0.8, world);
                    ant.stateTimer = rng.range(16, 32);
                  }
                }
              }
            } else {
              const tHere = world.getPheromone('trail', ant.x, world.getSurfaceYMM(ant.x));
              if (tHere > 0.04) {
                const outDir =
                  Math.abs(ant.x - world.entranceX) > 4
                    ? Math.sign(ant.x - world.entranceX)
                    : this._sampleSurfaceTrailSide(world, 1) >= this._sampleSurfaceTrailSide(world, -1)
                    ? 1
                    : -1;
                const ax = clamp(ant.x + outDir * 5, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
                if (world.getPheromone('trail', ax, world.getSurfaceYMM(ax)) > BIO.TRAIL_FOLLOW_THRESHOLD) {
                  ant._trailFollowDir = outDir;
                }
              }
            }
          }

          if ((ant._trailFollowDir || 0) !== 0) {
            const dir = ant._trailFollowDir;
            const x1 = clamp(ant.x + dir * 5, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
            const x2 = clamp(ant.x + dir * 11, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
            const t1 = world.getPheromone('trail', x1, world.getSurfaceYMM(x1));
            const t2 = world.getPheromone('trail', x2, world.getSurfaceYMM(x2));
            let tAhead = Math.max(t1, t2);
            if ((ant.x - world.entranceX) * dir < 14) {
              const x3 = clamp(world.entranceX + dir * 10, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
              const x4 = clamp(world.entranceX + dir * 18, WORLD.WALL_MARGIN_MM + 2, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2);
              tAhead = Math.max(
                tAhead,
                world.getPheromone('trail', x3, world.getSurfaceYMM(x3)),
                world.getPheromone('trail', x4, world.getSurfaceYMM(x4))
              );
            }
            if (tAhead > BIO.TRAIL_FOLLOW_THRESHOLD) {
              const targetNotOutward = Math.sign(ant.targetX - ant.x) !== dir;
              if (Math.abs(ant.targetX - ant.x) < 10 || targetNotOutward) {
                const nx = this._keepClearOfWaterDishX(ant.x + dir * rng.range(18, 26), world, 2.2);
                this._setDestination(ant, nx, world.getSurfaceYMM(nx) - 0.8, world);
                ant.stateTimer = rng.range(14, 24);
              }
            } else if (Math.abs(ant.x - world.entranceX) >= 18) {
              // Reached far tip of pheromone trail: switch to short local search
              ant._trailFollowDir = 0;
              ant._trailEndSearchX = ant.x;
              ant._trailSearchTimer = rng.range(10, 18);
              const nx = this._keepClearOfWaterDishX(ant._trailEndSearchX + rng.range(-12, 12), world, 2.2);
              this._setDestination(ant, nx, world.getSurfaceYMM(nx) - 0.8, world);
              ant.stateTimer = rng.range(8, 14);
            } else {
              // Avoid trapping local search on top of the entrance when trail fades or was empty on this side
              ant._trailFollowDir = 0;
              ant._trailEndSearchX = null;
              ant._trailSearchTimer = 0;
              const nx = this._keepClearOfWaterDishX(
                clamp(world.entranceX + dir * rng.range(30, 80), WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4),
                world,
                2.2
              );
              this._setDestination(ant, nx, world.getSurfaceYMM(nx) - 0.8, world);
              ant.stateTimer = rng.range(16, 32);
            }
          }
        }

        // Return home if tired, thirsty, or long foraging bout finished
        if (ant.energy < 0.25 && !hasEdibleFood) {
          ant.state = ANT_STATE.REST;
          if (royal) this._setDestination(ant, royal.x, world.getChamberFloorYMM(royal, royal.x) - WORKER_FOOT_MM, world);
          ant.stateTimer = 30;
          break;
        }

        const needsSurfaceLaunch =
          !onSurface &&
          (ant.targetY > world.getSurfaceYMM(ant.targetX) + 4 ||
            dist(ant.x, ant.y, ant.targetX, ant.targetY) < 2.2);
        if (ant.stateTimer <= 0 || needsSurfaceLaunch || (onSurface && Math.abs(ant.x - ant.targetX) < 3.5)) {
          let nx;
          if (hasSiteMemory) {
            if (onSurface && Math.abs(ant.x - ant.memoryFoodX) < 8) {
              // Patch depleted: extinguish site fidelity memory (Beverly et al. 2009)
              ant.memoryFoodStrength *= 0.30;
              if (ant.memoryFoodStrength < 0.15) ant.memoryFoodX = null;
              const dir = rng.chance(0.5) ? 1 : -1;
              nx = clamp(ant.x + dir * rng.range(28, 75), WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
            } else {
              nx = ant.memoryFoodX + rng.range(-5, 5);
            }
          } else if (onSurface && (ant._trailSearchTimer || 0) > 0 && ant._trailEndSearchX !== null) {
            nx = clamp(ant._trailEndSearchX + rng.range(-14, 14), WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
          } else if (onSurface && (ant._trailFollowDir || 0) !== 0) {
            nx = clamp(ant.x + ant._trailFollowDir * rng.range(18, 26), WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
          } else {
            const tDir = this._chooseTrailDirectionFromEntrance(world, rng);
            if (tDir !== 0 && (needsSurfaceLaunch || Math.abs(ant.x - world.entranceX) <= 12)) {
              if (this._sampleSurfaceTrailSide(world, tDir) >= BIO.TRAIL_FOLLOW_THRESHOLD * 0.6) {
                ant._trailFollowDir = tDir;
                this.stats.trailRecruits++;
                nx = clamp(world.entranceX + tDir * rng.range(22, 30), WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
              } else {
                ant._trailFollowDir = 0;
                nx = clamp(world.entranceX + tDir * rng.range(28, 85), WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
              }
            } else {
              // Pick a fresh foraging stretch (lightly biased by Dufour's gland home trunk odor near entrance)
              let dir = rng.chance(0.5) ? 1 : -1;
              if (Math.abs(ant.x - world.entranceX) <= 12 && rng.chance(0.65)) {
                const hDir = this._sampleSurfaceHomeDir(world, world.entranceX);
                if (hDir !== 0) dir = hDir;
              }
              const distWalk = rng.range(28, 95);
              nx = onSurface
                ? clamp(ant.x + dir * distWalk, WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4)
                : clamp(world.entranceX + dir * rng.range(24, 85), WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
            }
          }
          nx = this._keepClearOfWaterDishX(nx, world, 2.2);
          this._setDestination(ant, nx, world.getSurfaceYMM(nx) - 0.8, world);
          ant.stateTimer = rng.range(16, 36);
        }
        break;
      }

      case ANT_STATE.HARVEST: {
        if (this._isEdibleFoodCarry(ant.carrying)) {
          const destChamber = this._selectFoodStorageChamber(world, ant.carrying);
          this._routeReturnFoodToChamber(ant, world, destChamber, rng, queen);
          break;
        }
        if (ant.carrying === CARRY.CHAFF) {
          const mx = clamp(world.middenX + rng.range(-7, 7), WORLD.WIDTH_MM - 48, WORLD.WIDTH_MM - 10);
          ant.state = ANT_STATE.NECROPHORESIS;
          ant._refuseFoodId = ant.carryingId;
          this._setDestination(ant, mx, world.getSurfaceYMM(mx) - 0.8, world);
          ant.stateTimer = 110;
          break;
        }
        if (ant._millSeedId !== null && ant._millSeedId !== undefined) {
          const seed = this.food.find(
            (f) =>
              f.id === ant._millSeedId &&
              f.stored &&
              !f.spoiled &&
              f.type === FOOD_TYPE.SEEDS &&
              f.carriedBy === null &&
              f.mass > 0.05
          );
          if (
            !seed ||
            (ant.alarmTimer || 0) > 0.1 ||
            ant.hydration < BIO.MILL_MIN_HYDRATION * 0.75
          ) {
            ant._millSeedId = null;
            ant._millProgress = 0;
            ant._approachFoodZ = null;
            ant.state = ANT_STATE.REST;
            ant.stateTimer = rng.range(4, 10);
            break;
          }
          ant._approachFoodZ = this._getFoodZ(seed);
          const fBounds = getFoodBounds(seed);
          const reachR = Math.max(2.8, fBounds ? fBounds.rx + 1.85 : 2.8);
          if (dist(ant.x, ant.y, seed.x, seed.y) < reachR) {
            this._aimHeadToward(ant, seed.x, seed.y, world, 0.45);
            ant._millProgress = (ant._millProgress || 0) + dtSec;
            if (ant._millProgress >= BIO.MILL_DURATION_SEC) {
              this._completeSeedMilling(ant, seed, world, rng, queen, wallMs);
            } else {
              ant.pauseKind = 8;
              ant.pauseTimer = clamp(BIO.MILL_DURATION_SEC - ant._millProgress, 0.15, 0.45);
              ant.speed = 0;
              ant.stateTimer = Math.max(ant.stateTimer, 10);
            }
          } else if (ant.stateTimer <= 0) {
            ant._avoidFoodId = seed.id;
            ant._avoidFoodTimer = 25;
            ant._millSeedId = null;
            ant._millProgress = 0;
            ant._approachFoodZ = null;
            ant.state = ANT_STATE.REST;
            ant.stateTimer = rng.range(6, 12);
          } else if (dist(ant.targetX, ant.targetY, seed.x, seed.y) > 1.8) {
            const ch = world.chambers.find((c) => dist(seed.x, seed.y, c.x, c.y) <= c.rx + 3.0) || null;
            const standY = ch ? world.getChamberFloorYMM(ch, seed.x) - WORKER_FOOT_MM : seed.y;
            this._setDestination(ant, seed.x, standY, world);
          }
          break;
        }
        if (ant._relocateFoodId !== null && ant._relocateFoodId !== undefined) {
          const royalCh = world.chambers.find((c) => c.type === 'royal') || null;
          const reloc = royalCh
            ? this.food.find(
                (f) =>
                  f.id === ant._relocateFoodId &&
                  !f.spoiled &&
                  f.portable &&
                  f.carriedBy === null &&
                  f.mass > 0.05 &&
                  (f.type === FOOD_TYPE.SEEDS ||
                    f.type === FOOD_TYPE.PROTEIN ||
                    f.type === FOOD_TYPE.BREAD) &&
                  dist(f.x, f.y, royalCh.x, royalCh.y) <= royalCh.rx + 2
              )
            : null;
          const relocCarry = reloc ? this._foodTypeToCarry(reloc.type) : CARRY.NONE;
          const destChamber = reloc ? this._selectFoodStorageChamber(world, relocCarry) : null;
          if (!reloc || !royalCh || !destChamber || destChamber.id === royalCh.id) {
            ant._relocateFoodId = null;
            ant._approachFoodZ = null;
            ant.state = ANT_STATE.REST;
            ant.stateTimer = rng.range(6, 14);
            break;
          }
          ant._approachFoodZ = this._getFoodZ(reloc);
          const fBounds = getFoodBounds(reloc);
          const reachR = Math.max(2.6, fBounds ? fBounds.rx + 1.82 : 2.6);
          if (dist(ant.x, ant.y, reloc.x, reloc.y) < reachR) {
            reloc.carriedBy = ant.id;
            reloc.stored = false;
            ant.carrying = relocCarry;
            ant.carryingId = reloc.id;
            ant.carryingMeta = this._foodCarryMeta(reloc.type);
            ant._relocateFoodId = null;
            ant._layFoodTrail = false;
            ant._lastPatchRich = false;
            ant._approachFoodZ = null;
            ant.pauseKind = 4;
            ant.pauseTimer = 0.40;
            ant.speed = 0;
            const angTo = Math.atan2(reloc.y - ant.y, reloc.x - ant.x);
            const candHead = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, angTo), -0.45, 0.45));
            const pts = this.getAntHeadPoint(ant, ant.angle, candHead);
            if (!world.isSolidMM(pts.headX, pts.headY)) {
              ant.headAngle = candHead;
            }
            this._routeReturnFoodToChamber(ant, world, destChamber, rng, queen);
          } else if (ant.stateTimer <= 0) {
            ant._avoidFoodId = reloc.id;
            ant._avoidFoodTimer = 25;
            ant._relocateFoodId = null;
            ant._approachFoodZ = null;
            ant.state = ANT_STATE.REST;
            ant.stateTimer = rng.range(6, 14);
          } else if (dist(ant.targetX, ant.targetY, reloc.x, reloc.y) > 1.8) {
            const standY = world.getChamberFloorYMM(royalCh, reloc.x) - WORKER_FOOT_MM;
            this._setDestination(ant, reloc.x, standY, world);
          }
          break;
        }
        // Locate nearest edible food close to target
        const food = this._findNearestFoodNear(ant.targetX, ant.targetY, 12, false);
        if (!food) {
          ant.state = ANT_STATE.FORAGE;
          ant.stateTimer = 10;
          break;
        }
        ant._approachFoodZ = this._getFoodZ(food);
        const onSurface = ant.y <= world.getSurfaceYMM(ant.x) + 2.5;
        const fBounds = getFoodBounds(food);
        const reachR = food.portable
          ? Math.max(2.6, fBounds ? fBounds.rx + 1.82 : 2.6)
          : fBounds
          ? fBounds.rx + 2.15
          : 4.6;
        const canReach =
          dist(ant.x, ant.y, food.x, food.y) < reachR ||
          (onSurface &&
            !food.stored &&
            food.y <= world.getSurfaceYMM(food.x) + 2.8 &&
            Math.abs(ant.x - food.x) < reachR &&
            Math.abs(ant.y - food.y) < (food.portable ? 3.2 : 3.4));
        if (canReach) {
          // Record site fidelity & assess patch richness for recruitment trail strength (Hölldobler 1976; Beverly et al. 2009)
          ant._layFoodTrail = !food.stored;
          if (!food.stored) {
            ant.memoryFoodX = food.x;
            ant.memoryFoodStrength = 1.0;
          }
          const nearbyCount = this.food.filter(
            (f) =>
              f.id !== food.id &&
              !f.stored &&
              !f.spoiled &&
              !f.onMidden &&
              f.type !== FOOD_TYPE.WATER &&
              f.type !== FOOD_TYPE.CHAFF &&
              f.carriedBy === null &&
              dist(f.x, f.y, food.x, food.y) < 14
          ).length;
          ant._lastPatchRich = nearbyCount >= 1 || food.type === FOOD_TYPE.HONEY;

          if (food.stored) {
            // Eat from stored granary/chamber food
            const bite = Math.min(food.mass, 0.22);
            food.mass -= bite;
            ant.energy = Math.min(1.0, ant.energy + bite * food.carbs * 1.15);
            ant.cropCarbs = Math.min(1.0, ant.cropCarbs + bite * food.carbs * 0.9);
            ant.cropProtein = Math.min(1.0, ant.cropProtein + bite * food.protein * 1.1);
            ant.hydration = Math.min(1.0, ant.hydration + bite * food.water * 0.8);
            if (food.mass <= 0.05) {
              this.food = this.food.filter((f) => f.id !== food.id);
            }
            ant.state = this._defaultRoleState(ant, rng, world, env, avgEnergy);
            ant.stateTimer = 14;
            break;
          }

          if (food.portable) {
            // Only take a quick surface bite if genuinely hungry so normal pickups keep dropped pieces intact
            if (ant.energy < 0.50 && food.carbs > 0) {
              const bite = Math.min(food.mass, 0.22);
              food.mass -= bite;
              ant.energy = Math.min(1.0, ant.energy + bite * food.carbs * 1.15);
              ant.cropCarbs = Math.min(1.0, ant.cropCarbs + bite * food.carbs * 0.9);
              ant.cropProtein = Math.min(1.0, ant.cropProtein + bite * food.protein * 1.1);
              ant.hydration = Math.min(1.0, ant.hydration + bite * food.water * 0.8);
            }
            if (food.mass <= 0.05) {
              this.food = this.food.filter((f) => f.id !== food.id);
              ant.state = this._defaultRoleState(ant, rng, world, env, avgEnergy);
              ant.stateTimer = 14;
              break;
            }
            if (ant.carrying === CARRY.NONE && food.carriedBy === null && food.mass > 0.05) {
              food.carriedBy = ant.id;
              ant.carrying = this._foodTypeToCarry(food.type);
              ant.carryingId = food.id;
              ant.carryingMeta = this._foodCarryMeta(food.type);
              ant._approachFoodZ = null;
              ant.pauseKind = 4;
              ant.pauseTimer = 0.40;
              ant.speed = 0;
              const angTo = Math.atan2(food.y - ant.y, food.x - ant.x);
              const candHead = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, angTo), -0.45, 0.45));
              const pts = this.getAntSegmentPoints(ant, ant.angle, candHead, ant.gasterAngle);
              if (!world.isSolidMM(pts.headX, pts.headY)) {
                ant.headAngle = candHead;
              }
            }
          } else {
            // Honeydew or non-portable food: fill social crop!
            if (ant.energy < 0.82 && food.carbs > 0) {
              const bite = Math.min(food.mass, 0.22);
              food.mass -= bite;
              ant.energy = Math.min(1.0, ant.energy + bite * food.carbs * 1.15);
              ant.cropCarbs = Math.min(1.0, ant.cropCarbs + bite * food.carbs * 0.9);
              ant.cropProtein = Math.min(1.0, ant.cropProtein + bite * food.protein * 1.1);
              ant.hydration = Math.min(1.0, ant.hydration + bite * food.water * 0.8);
            }
            const sip = Math.min(food.mass, 0.35);
            food.mass -= sip;
            ant.cropCarbs = Math.min(1.0, ant.cropCarbs + sip * food.carbs * 1.2);
            ant.cropProtein = Math.min(1.0, ant.cropProtein + sip * food.protein * 1.2);
            ant.hydration = Math.min(1.0, ant.hydration + sip * food.water);
            if (food.mass <= 0.05) {
              this.food = this.food.filter((f) => f.id !== food.id);
            }
          }

          // Return home laying recruitment trail!
          const destChamber = this._selectFoodStorageChamber(world, ant.carrying);
          this._routeReturnFoodToChamber(ant, world, destChamber, rng, queen);
        } else if (ant.stateTimer <= 0) {
          ant._avoidFoodId = food.id;
          ant._avoidFoodTimer = 30;
          ant.state = ANT_STATE.FORAGE;
          const awayDir = ant.x >= food.x ? 1 : -1;
          const nx = this._keepClearOfWaterDishX(
            food.x + awayDir * rng.range(18, 42),
            world,
            2.2
          );
          this._setDestination(ant, nx, world.getSurfaceYMM(nx) - 0.8, world);
          ant.stateTimer = 18;
        } else if (dist(ant.targetX, ant.targetY, food.x, food.y) > 1.0) {
          this._setDestination(ant, food.x, food.y, world);
        }
        break;
      }

      case ANT_STATE.DRINK: {
        const dish = world.waterDish;
        const targetingDish =
          dish && dish.level > 0.02 && Math.abs(ant.targetX - dish.x) <= dish.widthMM * 0.8;
        if (targetingDish) {
          const rimX = dish.x + (ant.x >= dish.x ? dish.widthMM * 0.5 - 0.35 : -(dish.widthMM * 0.5 - 0.35));
          const rimY = world.getWaterDishRimYMM() - WORKER_FOOT_MM;
          if ((dist(ant.x, ant.y, rimX, rimY) < 2.2 || dist(ant.x, ant.y, ant.targetX, ant.targetY) < 2.2) && ant.y <= rimY + 0.9) {
            const wasForQueen = Boolean(ant._drinkingForQueen);
            ant._drinkingForQueen = false;
            ant._layFoodTrail = false;
            ant.hydration = Math.min(1.0, ant.hydration + 0.45);
            dish.level = Math.max(0, dish.level - 0.004);
            if (
              queen &&
              queen.hydration < 0.72 &&
              (wasForQueen || (ant.y <= world.getSurfaceYMM(ant.x) + 2.5 && queen.y > world.getNaturalSurfaceYMM(queen.x) + 10))
            ) {
              this._routeReturnFoodToChamber(ant, world, null, rng, queen);
              ant.stateTimer = 80;
            } else {
              ant.state = ANT_STATE.FORAGE;
              ant.stateTimer = 15;
            }
          } else if (ant.stateTimer <= 0) {
            ant._drinkingForQueen = false;
            ant.state = ANT_STATE.FORAGE;
            ant.stateTimer = 10;
          }
          break;
        }
        const drop = this._findNearestFoodNear(ant.targetX, ant.targetY, 12, true);
        if (!drop) {
          ant._drinkingForQueen = false;
          ant.state = ANT_STATE.FORAGE;
          ant.stateTimer = 10;
          break;
        }
        if (dist(ant.x, ant.y, drop.x, drop.y) < 3.6) {
          ant._drinkingForQueen = false;
          ant._layFoodTrail = false;
          const drink = Math.min(drop.mass, 0.25);
          drop.mass -= drink;
          ant.hydration = Math.min(1.0, ant.hydration + drink * 2.2);
          ant.state = ANT_STATE.FORAGE;
          ant.stateTimer = 15;
        } else if (ant.stateTimer <= 0) {
          ant._drinkingForQueen = false;
          ant.state = ANT_STATE.FORAGE;
          ant.stateTimer = 10;
        } else if (dist(ant.targetX, ant.targetY, drop.x, drop.y) > 1.2) {
          this._setDestination(ant, drop.x, drop.y, world);
        }
        break;
      }

      case ANT_STATE.RETURN_FOOD: {
        // Lay recruitment trail pheromone ONLY for un-stored surface food, proportional to patch richness (Hölldobler 1976)
        if (ant._layFoodTrail) {
          const trailAmt = ant._lastPatchRich
            ? Math.min(0.48, moveDt * 0.48 + (dtSec > 1 ? 0.30 : 0))
            : Math.min(0.18, moveDt * 0.14 + (dtSec > 1 ? 0.10 : 0));
          world.depositPheromone('trail', ant.x, ant.y, trailAmt);
        }
        // Antennal encounter-rate stimulation for waiting foragers near entrance (Prabhakar et al. 2012)
        if (
          ant.y > world.getNaturalSurfaceYMM(ant.x) - 2 &&
          ant.y < world.getNaturalSurfaceYMM(ant.x) + 18
        ) {
          this._stimulateForagingNeighbors(ant, world, 0.28 * Math.min(1, dtSec));
        }

        // Liquid crop (honeydew or water): deliver via trophallaxis to queen or hungry/thirsty nestmate
        if (ant.carrying === CARRY.NONE) {
          let activeQueenApproach = false;
          if (
            queen &&
            queen.state !== ANT_STATE.TROPHALLAXIS &&
            queen.turnProgress < 0 &&
            (ant._trophCooldown || 0) <= 0
          ) {
            const feedPose = this._getQueenFeedingPose(queen, world);
            if (
              feedPose &&
              this._isQueenFeedStationBusy(ant, queen, feedPose) &&
              dist(ant.x, ant.y, feedPose.x, feedPose.y) < 8.0
            ) {
              ant._approachQueenFeed = false;
              ant._approachQueenZ = null;
              activeQueenApproach = ant.stateTimer > 0;
            } else {
              const feedStatus = this._routeWorkerToFeedQueen(ant, queen, world, rng);
              if (feedStatus === 'ready') {
                if (this._performTrophallaxis(ant, queen, world, rng)) {
                  ant._layFoodTrail = false;
                  ant._lastPatchRich = false;
                  ant._returnChamberId = null;
                  break;
                }
              } else if (
                feedStatus === 'approaching' ||
                feedStatus === 'turning' ||
                feedStatus === 'aligning'
              ) {
                activeQueenApproach = true;
              }
            }
          }
          const needyNurse = this.ants.find(
            (o) =>
              o.id !== ant.id &&
              o.caste === CASTE.WORKER &&
              o.state !== ANT_STATE.DEAD &&
              o.state !== ANT_STATE.TROPHALLAXIS &&
              o.carrying === CARRY.NONE &&
              o.turnProgress < 0 &&
              (o.energy < 0.65 || o.hydration < 0.62) &&
              this._canEngageTrophallaxis(ant, o, world)
          );
          if (needyNurse && (ant._trophCooldown || 0) <= 0 && !activeQueenApproach) {
            if (this._performTrophallaxis(ant, needyNurse, world, rng)) {
              ant._layFoodTrail = false;
              ant._lastPatchRich = false;
              ant._returnChamberId = null;
              ant._approachQueenFeed = false;
              ant._approachQueenZ = null;
              break;
            }
          }
          if (!activeQueenApproach && dist(ant.x, ant.y, ant.targetX, ant.targetY) < 3.0) {
            ant._layFoodTrail = false;
            ant._lastPatchRich = false;
            ant._returnChamberId = null;
            ant._approachQueenFeed = false;
            ant._approachQueenZ = null;
            ant.state = this._defaultRoleState(ant, rng, world, env, avgEnergy);
            ant.stateTimer = rng.range(8, 18);
          } else if (ant.stateTimer <= 0) {
            ant._layFoodTrail = false;
            ant._lastPatchRich = false;
            ant._returnChamberId = null;
            ant._approachQueenFeed = false;
            ant._approachQueenZ = null;
            ant.targetX = ant.x;
            ant.targetY = ant.y;
            ant.waypointIds = null;
            ant.detourPoints = null;
            ant.state = ANT_STATE.REST;
            ant.stateTimer = 10;
          }
          break;
        }
        const targetStorageChamber = world.chambers.find(
          (c) =>
            (c.type !== 'royal' || c.id === ant._returnChamberId) &&
            Math.abs(ant.targetX - c.x) <= c.rx * 0.85 &&
            Math.abs(ant.targetY - c.y) <= c.ry + 4.0
        );
        const destChamber = targetStorageChamber || this._selectFoodStorageChamber(world, ant.carrying);
        if (
          destChamber &&
          (Math.abs(ant.targetX - destChamber.x) > destChamber.rx * 0.85 ||
            Math.abs(ant.targetY - destChamber.y) > destChamber.ry + 4.5)
        ) {
          this._routeReturnFoodToChamber(ant, world, destChamber, rng, queen);
          break;
        }
        if (destChamber && Math.abs(ant.x - destChamber.x) <= destChamber.rx + 4) {
          if (dist(ant.x, ant.y, ant.targetX, ant.targetY) < 18) {
            ant._approachDepositZ = ant._depositSpotZ ?? 1.75;
          }
          const tgtFloorY = world.getChamberFloorYMM(destChamber, ant.targetX);
          const nearTargetX = Math.abs(ant.x - ant.targetX) <= 6.0;
          const sampleZ = nearTargetX ? (ant.z ?? ant._depositSpotZ ?? 1.75) : (ant._depositSpotZ ?? ant.z ?? 1.75);
          const tgtWalkY = getAntClimbableStandY(
            ant,
            ant.targetX,
            sampleZ,
            tgtFloorY,
            this._stepSolidObjects,
            world
          );
          if (
            !world.isSolidMM(ant.targetX, tgtWalkY) &&
            (nearTargetX ? Math.abs(tgtWalkY - ant.targetY) > 0.15 : tgtWalkY < ant.targetY - 0.15)
          ) {
            ant.targetY = tgtWalkY;
          }
        } else if (destChamber && dist(ant.x, ant.y, ant.targetX, ant.targetY) < 18) {
          ant._approachDepositZ = ant._depositSpotZ ?? 1.75;
        }
        const deepest = !destChamber ? this._deepestNode(world) : null;
        const arrivedTargetInChamber =
          destChamber &&
          Math.abs(ant.targetX - destChamber.x) <= destChamber.rx * 0.85 &&
          Math.abs(ant.targetY - destChamber.y) <= destChamber.ry + 4.0 &&
          Math.abs(ant.x - ant.targetX) < 1.8 &&
          Math.abs(ant.y - ant.targetY) < 2.0 &&
          (!Number.isFinite(ant._depositSpotX) ||
            Math.abs(ant._depositSpotX - ant.x) <= 2.65 ||
            ant.stateTimer <= 4);

        let arrivedChamberCenter = false;
        if (destChamber && !arrivedTargetInChamber && !(ant._retargetDropCount > 0)) {
          const centerFloorY = world.getChamberFloorYMM(destChamber, destChamber.x) - WORKER_FOOT_MM;
          if (
            dist(ant.x, ant.y, destChamber.x, centerFloorY) < 2.4 &&
            Math.abs((ant.z ?? 0) - clamp(ant.z ?? 0, -2.4, 2.6)) <= 0.35
          ) {
            const cMinX = destChamber.x - destChamber.rx * 0.68;
            const cMaxX = destChamber.x + destChamber.rx * 0.68;
            const foodObj = this.food.find((it) => it.id === ant.carryingId);
            const rOff = this._foodRestOffsetMM(foodObj?.type || FOOD_TYPE.SEEDS);
            const jawTestX = this._getMandibleDropX(ant, world, cMinX, cMaxX, false);
            const jawFloorY = world.getChamberFloorYMM(destChamber, jawTestX);
            const jawBaseY = jawFloorY - rOff;
            const jawClear = this._isClearChamberFloorSpot(world, jawTestX, jawBaseY);
            const qInDest = queen && dist(queen.x, queen.y, destChamber.x, destChamber.y) <= destChamber.rx + 2;
            const clearQ = !qInDest || Math.abs(jawTestX - queen.x) >= 4.2;
            let jawNear = 0;
            for (const o of this.food) {
              if (
                o.id !== ant.carryingId &&
                o.stored &&
                o.carriedBy === null &&
                o.type !== FOOD_TYPE.WATER &&
                Math.abs(o.x - jawTestX) < 1.35 &&
                Math.abs(o.y - jawBaseY) < 4.5
              ) {
                jawNear++;
              }
            }
            arrivedChamberCenter = jawClear && clearQ && jawNear === 0;
          }
        }
        const arrivedChamber = Boolean(arrivedTargetInChamber || arrivedChamberCenter);
        const deepUndergroundNode =
          deepest && deepest.y > world.getNaturalSurfaceYMM(deepest.x) + 10 ? deepest : null;
        const arrivedFallback =
          !destChamber &&
          ((deepUndergroundNode && dist(ant.x, ant.y, deepUndergroundNode.x, deepUndergroundNode.y) < 4.5) ||
            (!deepUndergroundNode && queen && dist(ant.x, ant.y, queen.x, queen.y) < 5.0) ||
            (!deepUndergroundNode && !queen && dist(ant.x, ant.y, ant.targetX, ant.targetY) < 4.5));

        if (arrivedChamber || arrivedFallback) {
          if (this._isEdibleFoodCarry(ant.carrying)) {
            const f = this.food.find((it) => it.id === ant.carryingId);
            if (f) {
              const restOff = this._foodRestOffsetMM(f.type);
              const underground = ant.y > world.getNaturalSurfaceYMM(ant.x) + 10;
              if (destChamber) {
                const cMinX = destChamber.x - destChamber.rx * 0.68;
                const cMaxX = destChamber.x + destChamber.rx * 0.68;
                const hitFallbackCap = (ant._retargetDropCount || 0) >= 2 || ant.stateTimer <= 4;
                const zLim = getFoodZLimits({ ...f, stored: true });
                const antZ = ant.z ?? 1.75;
                const dropZ = clamp(antZ, zLim.minZ, zLim.maxZ);
                if (!hitFallbackCap && Math.abs(antZ - dropZ) > 0.45) {
                  const spot = this._findChamberStorageSpot(world, destChamber, f.type, rng, f.id, ant.x);
                  const standPose = this._getChamberStandPoseForSpot(ant, world, spot, destChamber);
                  ant._retargetDropCount = (ant._retargetDropCount || 0) + 1;
                  ant._depositSpotX = spot.x;
                  ant._depositSpotZ = standPose.z;
                  ant._approachDepositZ = standPose.z;
                  ant.targetZ = standPose.z;
                  this._setDestination(ant, standPose.x, standPose.y, world);
                  break;
                }

                const releasePose = this._getFoodReleasePose(ant, f, world);
                const minAllowedCy = releasePose.cy - 0.18;
                const dishBox = getWaterDishBox(world);
                const localExisting = this._collectLocalFoodBounds(f.id, ant.x, 5.5);

                let jawX = this._getMandibleDropX(ant, world, cMinX, cMaxX, false);
                if (
                  Number.isFinite(ant._depositSpotX) &&
                  Math.abs(ant._depositSpotX - ant.x) <= 2.65
                ) {
                  const candX = clamp(ant._depositSpotX, cMinX, cMaxX);
                  const candFloorY = world.getChamberFloorYMM(destChamber, candX);
                  if (this._isClearChamberFloorSpot(world, candX, candFloorY - restOff)) {
                    jawX = candX;
                  }
                }
                const aheadFloorY = world.getChamberFloorYMM(destChamber, jawX);
                const aheadBaseY = aheadFloorY - restOff;
                const aheadClear = this._isClearChamberFloorSpot(world, jawX, aheadBaseY);
                const queenInDest =
                  queen && dist(queen.x, queen.y, destChamber.x, destChamber.y) <= destChamber.rx + 2;
                const qSpan = queenInDest ? this._getQueenHorizontalSpan(queen) : null;
                const isSpotClearOfQueen = (x) =>
                  !qSpan ||
                  ((x < qSpan.minX - 1.4 || x > qSpan.maxX + 1.4) && Math.abs(x - queen.x) >= 4.2);
                const clearOfQueen = isSpotClearOfQueen(jawX);

                const evalDrop = (cx, cz) => {
                  const cFloorY = world.getChamberFloorYMM(destChamber, cx);
                  const cBaseY = cFloorY - restOff;
                  if (world.isSolidMM(cx, cBaseY)) return null;
                  const probe = { ...f, x: cx, y: cBaseY, z: cz, stored: true, carriedBy: null };
                  const pBounds = getFoodBounds(probe);
                  if (!pBounds) return null;
                  const cCeilY = world.findCeilingYMM(cx, cBaseY, 12) ?? (destChamber.y - destChamber.ry);
                  const sup = computeFoodSupportAt(
                    probe,
                    pBounds,
                    cx,
                    cz,
                    cFloorY,
                    cCeilY,
                    localExisting,
                    world,
                    dishBox
                  );
                  if (!sup) return null;
                  const stable =
                    sup.supportedBy === null ||
                    evaluateFoodStability(probe, pBounds, sup, localExisting, world, 0.08).stable;
                  return {
                    x: cx,
                    z: cz,
                    sup,
                    noRise: sup.cy >= minAllowedCy,
                    stable,
                    clearOfQueen: isSpotClearOfQueen(cx),
                  };
                };

                const jawEval = aheadClear && clearOfQueen ? evalDrop(jawX, dropZ) : null;
                let placeX = null;
                let placeZ = dropZ;
                let targetSup = null;

                if (jawEval && jawEval.noRise && jawEval.stable) {
                  placeX = jawEval.x;
                  placeZ = jawEval.z;
                  targetSup = jawEval.sup;
                } else if (!hitFallbackCap) {
                  const spot = this._findChamberStorageSpot(world, destChamber, f.type, rng, f.id, ant.x);
                  const spotZ = clamp(spot.z ?? dropZ, zLim.minZ, zLim.maxZ);
                  const spotEval =
                    Math.abs(spot.x - ant.x) <= 2.65 && Math.abs(spotZ - antZ) <= 0.35
                      ? evalDrop(spot.x, spotZ)
                      : null;
                  if (spotEval && spotEval.noRise) {
                    placeX = spotEval.x;
                    placeZ = spotEval.z;
                    targetSup = spotEval.sup;
                  } else {
                    const standPose = this._getChamberStandPoseForSpot(ant, world, spot, destChamber);
                    ant._retargetDropCount = (ant._retargetDropCount || 0) + 1;
                    ant._depositSpotX = spot.x;
                    ant._depositSpotZ = standPose.z;
                    ant._approachDepositZ = standPose.z;
                    this._setDestination(ant, standPose.x, standPose.y, world);
                    break;
                  }
                } else {
                  const nearZCands = [];
                  for (const off of [0, -0.18, 0.18, -0.32, 0.32]) {
                    const cz = clamp(dropZ + off, zLim.minZ, zLim.maxZ);
                    if (!nearZCands.some((v) => Math.abs(v - cz) < 0.05)) nearZCands.push(cz);
                  }
                  const wideZCands = [];
                  for (const off of [-0.5, 0.5, -1.0, 1.0]) {
                    const cz = clamp(dropZ + off, zLim.minZ, zLim.maxZ);
                    if (
                      !nearZCands.some((v) => Math.abs(v - cz) < 0.05) &&
                      !wideZCands.some((v) => Math.abs(v - cz) < 0.05)
                    ) {
                      wideZCands.push(cz);
                    }
                  }
                  const searchWithZCands = (zList) => {
                    let bestT1 = null;
                    let bestT1D = Infinity;
                    let bestT2 = null;
                    let bestT2D = Infinity;
                    let bestT3 = null;
                    let bestT3D = Infinity;
                    let bestT3Q = -1;
                    let bestT3Z = Infinity;
                    let bestT3X = Infinity;
                    for (const dx of [0, 0.5, -0.5, 1.0, -1.0, 1.5, -1.5, 2.0, -2.0, 2.5, -2.5]) {
                      const cx = clamp(ant.x + dx, cMinX, cMaxX);
                      for (const cz of zList) {
                        const ev = evalDrop(cx, cz);
                        if (!ev || !ev.noRise) continue;
                        const d = Math.hypot(cx - jawX, cz - antZ);
                        if (ev.stable && ev.clearOfQueen && d < bestT1D) {
                          bestT1D = d;
                          bestT1 = ev;
                        }
                        if (ev.clearOfQueen && d < bestT2D) {
                          bestT2D = d;
                          bestT2 = ev;
                        }
                        if (queenInDest && queen) {
                          const dQ = Math.abs(cx - queen.x);
                          const dZ = Math.abs(cz - antZ);
                          const dX = Math.abs(cx - jawX);
                          if (
                            dQ > bestT3Q + 1e-4 ||
                            (Math.abs(dQ - bestT3Q) <= 1e-4 &&
                              (dZ < bestT3Z - 1e-4 || (Math.abs(dZ - bestT3Z) <= 1e-4 && dX < bestT3X)))
                          ) {
                            bestT3Q = dQ;
                            bestT3Z = dZ;
                            bestT3X = dX;
                            bestT3 = ev;
                          }
                        } else if (d < bestT3D) {
                          bestT3D = d;
                          bestT3 = ev;
                        }
                      }
                    }
                    return bestT1 || bestT2 || bestT3;
                  };
                  const picked = searchWithZCands(nearZCands) || searchWithZCands(wideZCands);
                  if (picked) {
                    placeX = picked.x;
                    placeZ = picked.z;
                    targetSup = picked.sup;
                  } else {
                    placeX = clamp(ant.x, cMinX, cMaxX);
                    placeZ = dropZ;
                    targetSup = null;
                  }
                }

                f.stored = Boolean(destChamber || underground);
                this._applyGravityRelease(ant, f, releasePose, placeX, placeZ, targetSup, world, {
                  maxHorizontalDrift: Math.max(0, Math.min(2.0, 2.86 - Math.abs(placeX - ant.x))),
                  maxZDrift: 0.25,
                });
                ant.pauseKind = 5;
                ant.pauseTimer = 0.44;
                ant.speed = 0;
              } else {
                f.stored = Boolean(underground);
                let dropX = this._getMandibleDropX(
                  ant,
                  world,
                  WORLD.WALL_MARGIN_MM + 2,
                  WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2,
                  !underground
                );
                if (!underground && world.isOverOpenShaft(world.mmToCellX(dropX))) {
                  if (!world.isOverOpenShaft(world.mmToCellX(ant.x))) {
                    dropX = ant.x;
                  } else {
                    const outDir = ant.x >= world.entranceX ? 1 : -1;
                    dropX = clamp(
                      world.entranceX + outDir * 6.5,
                      WORLD.WALL_MARGIN_MM + 2,
                      WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2
                    );
                  }
                }
                this._placeReleasedFood(ant, f, world, {
                  onSurface: !underground,
                  dropX,
                  maxHorizontalDrift: 2.0,
                  maxZDrift: 0.25,
                });
                ant.pauseKind = 5;
                ant.pauseTimer = 0.42;
                ant.speed = 0;
                if (!f.stored) {
                  ant._avoidFoodId = f.id;
                  ant._avoidFoodTimer = 3.0;
                }
              }
              if (f.stored && f.type === FOOD_TYPE.SEEDS) this.stats.seedsStored++;
            }
            ant.carrying = CARRY.NONE;
            ant.carryingId = null;
            ant.carryingMeta = 0;
            ant._depositSpotX = null;
            ant._depositSpotZ = null;
            ant._approachDepositZ = null;
            ant._retargetDropCount = 0;
            ant._returnChamberId = null;
          } else {
            // Share liquid crop via trophallaxis only once physically jaw-to-jaw
            if (queen && queen.state !== ANT_STATE.TROPHALLAXIS && (ant._trophCooldown || 0) <= 0) {
              const feedStatus = this._routeWorkerToFeedQueen(ant, queen, world, rng);
              if (feedStatus === 'ready' && this._performTrophallaxis(ant, queen, world, rng)) {
                ant._layFoodTrail = false;
                ant._lastPatchRich = false;
                break;
              }
              if (
                feedStatus === 'approaching' ||
                feedStatus === 'turning' ||
                feedStatus === 'aligning'
              ) {
                break;
              }
            }
          }
          const shouldReForage =
            effLight >= BIO.DIURNAL_NIGHT_LIGHT &&
            !dryConserve &&
            ant.energy > 0.35 &&
            ant.hydration > 0.35 &&
            (Boolean(ant._lastPatchRich) ||
              (ant.memoryFoodX !== null && (ant.memoryFoodStrength || 0) > 0.25) ||
              (ant.forageStimulus || 0) >= BIO.FORAGE_STIMULUS_THRESHOLD * 0.8);
          ant._layFoodTrail = false;
          ant._lastPatchRich = false;
          if (shouldReForage) {
            ant.state = ANT_STATE.FORAGE;
            const entX = world.entranceX;
            this._setDestination(ant, entX, world.getSurfaceYMM(entX) - 0.8, world);
            ant.stateTimer = 40;
          } else {
            ant.state = ANT_STATE.REST;
            const restCh =
              this._selectRestChamber(ant, world, rng, destChamber ? destChamber.id : null) ||
              royal ||
              destChamber;
            if (restCh) {
              if (effLight < BIO.DIURNAL_NIGHT_LIGHT) {
                const spot = this._pickChamberRestSpot(ant, restCh, world, rng, queen);
                ant._restTargetZ = spot.z;
                this._setDestination(ant, spot.x, spot.y, world);
                ant.stateTimer = Math.max(rng.range(50, 100), dist(ant.x, ant.y, spot.x, spot.y) / 2.2 + 30);
              } else {
                const rx = clamp(
                  restCh.x + rng.range(-restCh.rx * 0.45, restCh.rx * 0.45),
                  restCh.x - restCh.rx * 0.65,
                  restCh.x + restCh.rx * 0.65
                );
                ant._restTargetZ = null;
                this._setDestination(ant, rx, world.getChamberFloorYMM(restCh, rx) - WORKER_FOOT_MM, world);
                ant.stateTimer = Math.max(rng.range(10, 22), dist(ant.x, ant.y, ant.targetX, ant.targetY) / 2.5 + 8);
              }
            } else {
              ant.stateTimer = rng.range(8, 16);
            }
          }
        } else if (ant.stateTimer <= 0) {
          if (this._isFoodCarry(ant.carrying)) {
            ant._avoidFoodId = ant.carryingId;
            ant._avoidFoodTimer = 20;
            this._dropCarriedObject(ant, world);
          }
          ant.targetX = ant.x;
          ant.targetY = ant.y;
          ant.waypointIds = null;
          ant.detourPoints = null;
          ant.state = ANT_STATE.REST;
          ant.stateTimer = 10;
        }
        break;
      }

      case ANT_STATE.EXCAVATE_SEEK: {
        // Never hold onto food/soil while seeking a new wall face to excavate
        if (this._isEdibleFoodCarry(ant.carrying)) {
          const destChamber = this._selectFoodStorageChamber(world, ant.carrying);
          this._routeReturnFoodToChamber(ant, world, destChamber, rng, queen);
          break;
        }
        if (ant.carrying === CARRY.CHAFF) {
          const mx = clamp(world.middenX + rng.range(-7, 7), WORLD.WIDTH_MM - 48, WORLD.WIDTH_MM - 10);
          ant.state = ANT_STATE.NECROPHORESIS;
          ant._refuseFoodId = ant.carryingId;
          this._setDestination(ant, mx, world.getSurfaceYMM(mx) - 0.8, world);
          ant.stateTimer = 110;
          break;
        }
        if (ant.carrying === CARRY.SOIL) {
          const dumpX = this._chooseSpoilDumpX(world, rng);
          ant.state = ANT_STATE.CARRY_SPOIL;
          this._setDestination(ant, dumpX, world.getSurfaceYMM(dumpX) - 0.8, world);
          ant.stateTimer = 95;
          break;
        }
        if (ant.carrying !== CARRY.NONE) {
          this._dropCarriedObject(ant, world);
        }

        // Pause expansion once excavated space comfortably fits colony population
        const targetOpen = this._getTargetOpenCells();
        if (this.digTips.length === 0 || world.getSubterraneanOpenCells() > targetOpen) {
          ant.digTargetX = null;
          ant.digTargetY = null;
          ant.state = rng.chance(0.5) ? ANT_STATE.REST : ANT_STATE.FORAGE;
          ant.stateTimer = rng.range(14, 30);
          break;
        }

        let tip = this.digTips.find((t) => t.id === ant.digBranchId);
        if (!tip || (tip.id === ant._avoidTipId && (ant._avoidTipTimer || 0) > 0 && this.digTips.length > 1)) {
          const freshTips = this.digTips.filter(
            (t) => !(t.id === ant._avoidTipId && (ant._avoidTipTimer || 0) > 0)
          );
          tip = rng.pick(freshTips.length > 0 ? freshTips : this.digTips);
          ant.digBranchId = tip.id;
          ant.digTargetX = null;
          ant.digTargetY = null;
        }

        // Collective clog control (Aguilar et al. 2018): in established multi-tunnel colonies,
        // low-affinity diggers back off when a tunnel face is busy or blocked by an outgoing carrier.
        const dTipPre = dist(ant.x, ant.y, tip.x, tip.y);
        if (
          world.chambers.length > 0 &&
          tip.mode === 'tunnel' &&
          dTipPre > 4.0 &&
          dTipPre < 16 &&
          ant.y > world.getSurfaceYMM(ant.x) + 4
        ) {
          const activeOnTipPre = this.ants.filter(
            (other) => other.state === ANT_STATE.EXCAVATE_DIG && other.digBranchId === tip.id
          ).length;
          const blockingCarrier = this.ants.some(
            (other) =>
              other.id !== ant.id &&
              other.state === ANT_STATE.CARRY_SPOIL &&
              dist(other.x, other.y, ant.x, ant.y) < 4.0
          );
          if (
            (blockingCarrier || (activeOnTipPre >= 2 && (ant.digAffinity ?? 0.5) < 0.45)) &&
            rng.chance(0.55)
          ) {
            const otherTip = this._pickLeastBusyTip(tip.id);
            if (otherTip) {
              ant.digBranchId = otherTip.id;
              ant.digTargetX = null;
              ant.digTargetY = null;
            } else {
              ant.digBranchId = null;
              ant.digTargetX = null;
              ant.digTargetY = null;
              ant.state = ANT_STATE.REST;
              ant.stateTimer = rng.range(6, 14);
              break;
            }
          }
        }

        if (
          ant.digTargetX === null ||
          ant.digTargetY === null ||
          !world.isSolidMM(ant.digTargetX, ant.digTargetY) ||
          ant.stateTimer <= 0
        ) {
          const wallTarget = world.findTipDigTarget(tip, ant.x, ant.y, rng);
          if (!wallTarget) {
            const othersDigging = this.ants.some(
              (other) =>
                other.id !== ant.id &&
                other.state === ANT_STATE.EXCAVATE_DIG &&
                other.digBranchId === tip.id
            );
            if (!othersDigging) {
              this._excavateAtTip(world, tip, rng, wallMs);
            }
            ant.digBranchId = null;
            ant.digTargetX = null;
            ant.digTargetY = null;
            ant.stateTimer = 6;
            break;
          }
          ant.digTargetX = wallTarget.cellX;
          ant.digTargetY = wallTarget.cellY;
          this._setDestination(ant, wallTarget.standX, wallTarget.standY, world);
          ant.stateTimer = 28;
        }

        const dTip = dist(ant.x, ant.y, tip.x, tip.y);
        const dirToTip = Math.atan2(tip.y - ant.y, tip.x - ant.x);
        const dWall = dist(ant.x, ant.y, ant.digTargetX, ant.digTargetY);
        let atWall = dWall <= 3.4 && world.isSolidMM(ant.digTargetX, ant.digTargetY);
        if (!atWall && dTip < 5.5) {
          const px = ant.x + Math.cos(dirToTip) * 2.4;
          const py = ant.y + Math.sin(dirToTip) * 2.4;
          if (world.isSolidMM(px, py)) {
            ant.digTargetX = px;
            ant.digTargetY = py;
            atWall = true;
          }
        }

        if (atWall) {
          const activeOnTip = this.ants.filter(
            (other) => other.state === ANT_STATE.EXCAVATE_DIG && other.digBranchId === tip.id
          ).length;
          const maxDiggers =
            tip.mode === 'chamber' ? BIO.EXCAVATE_MAX_DIGGERS_CHAMBER : BIO.EXCAVATE_MAX_DIGGERS_TUNNEL;
          if (activeOnTip < maxDiggers) {
            const faceA = wrapAngle(Math.atan2(ant.digTargetY - ant.y, ant.digTargetX - ant.x));
            const faceDiff = angleDiff(ant.angle, faceA);
            if (Math.abs(faceDiff) > 1.7 && ant.turnProgress < 0 && this._startPivotTurn(ant, faceA, world, rng)) {
              // Pivoting smoothly to face the digging wall
            } else {
              ant.state = ANT_STATE.EXCAVATE_DIG;
              ant.stateTimer =
                (rng.range(BIO.EXCAVATE_DIG_MIN_SEC, BIO.EXCAVATE_DIG_MAX_SEC) *
                  world.getSoilDigFactor(ant.digTargetX, ant.digTargetY)) /
                thermalScale(env?.tempC, BIO.LOCOMOTION_Q10);
              ant.angle = wrapAngle(ant.angle + clamp(faceDiff, -0.22, 0.22));
              ant.headAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, faceA), -0.6, 0.6));
            }
          } else {
            // Queue politely behind the active diggers instead of piling up spinning at the bottom
            ant.state = ANT_STATE.REST;
            if (
              ant.y <= world.getSurfaceYMM(ant.x) + 2.5 &&
              Math.abs(ant.x - world.entranceX) < 6.5
            ) {
              const side = ant.x >= world.entranceX ? 1 : -1;
              const waitX = this._keepClearOfWaterDishX(
                clamp(
                  world.entranceX + side * rng.range(7.0, 12.5),
                  WORLD.WALL_MARGIN_MM + 6,
                  WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 6
                ),
                world,
                2.2
              );
              this._setDestination(ant, waitX, world.getSurfaceYMM(waitX) - WORKER_FOOT_MM, world);
            } else {
              ant.targetX = ant.x;
              ant.targetY = ant.y;
              ant.speed = 0;
            }
            ant.stateTimer = rng.range(8, 20);
            if (this.digTips.length > 1) {
              const otherTip = this._pickLeastBusyTip(tip.id);
              if (otherTip) {
                ant.digBranchId = otherTip.id;
                ant.digTargetX = null;
                ant.digTargetY = null;
              }
            }
          }
        }
        break;
      }

      case ANT_STATE.EXCAVATE_DIG: {
        ant.speed = 0;
        if (
          ant.digTargetX !== null &&
          ant.digTargetY !== null &&
          !world.isSolidMM(ant.digTargetX, ant.digTargetY)
        ) {
          ant.digTargetX = null;
          ant.digTargetY = null;
          ant.state = ANT_STATE.EXCAVATE_SEEK;
          ant.stateTimer = 0.2;
          break;
        }
        if (ant.digTargetX !== null && ant.digTargetY !== null) {
          const faceA = wrapAngle(Math.atan2(ant.digTargetY - ant.y, ant.digTargetX - ant.x));
          ant.headAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, faceA), -0.6, 0.6));
        }
        if (ant.stateTimer <= 0) {
          const tip = this.digTips.find((t) => t.id === ant.digBranchId);
          if (!tip) {
            ant.digTargetX = null;
            ant.digTargetY = null;
            ant.state = ANT_STATE.EXCAVATE_SEEK;
            ant.stateTimer = 5;
            break;
          }

          // Advance & excavate a small pellet at the solid wall face right by the mandibles
          const res = this._excavateAtTip(world, tip, rng, wallMs, ant.digTargetX, ant.digTargetY);
          ant.digTargetX = null;
          ant.digTargetY = null;
          if (res) {
            this.stats.pelletsExcavated++;
            ant.carrying = CARRY.SOIL;
            ant.carryingMeta = res.variant;
            ant.carryingId = null;

            // Climb up to surface crater rim (dynamically widening as excavated volume grows)
            const dumpX = this._chooseSpoilDumpX(world, rng);
            ant.state = ANT_STATE.CARRY_SPOIL;
            this._setDestination(ant, dumpX, world.getSurfaceYMM(dumpX) - 0.8, world);
            ant.stateTimer = 95;
          } else {
            // Tip blocked or chamber completed
            ant.digBranchId = null;
            ant.state = ANT_STATE.EXCAVATE_SEEK;
            ant.stateTimer = 8;
          }
        }
        break;
      }

      case ANT_STATE.CARRY_SPOIL: {
        const onSurface = ant.y <= world.getSurfaceYMM(ant.x) + 2.4;
        if (onSurface && Math.abs(ant.x - ant.targetX) < 3.6) {
          world.depositSpoilGrain(ant.x, ant.carryingMeta || 28);
          for (const other of this.ants) {
            if (other.id !== ant.id && Math.abs(other.x - ant.x) < 6 && Math.abs(other.y - ant.y) < 4) {
              this._constrainBodyInOpenAir(other, world, 0);
            }
          }
          ant.carrying = CARRY.NONE;
          ant.carryingMeta = 0;
          if ((ant.groomCooldown || 0) <= 0 && rng.chance(0.28)) {
            // Periodic post-dig antenna/mandible self-grooming to clear sand dust
            ant.pauseKind = 3;
            ant.pauseTimer = rng.range(1.8, 3.2);
            ant.groomCooldown = rng.range(20, 42);
          } else {
            ant.pauseKind = 5;
            ant.pauseTimer = rng.range(0.45, 0.85);
          }
          ant.speed = 0;
          const keepDiggingChance = 0.42 + (ant.digAffinity ?? 0.35) * 0.45;
          if (rng.chance(keepDiggingChance)) {
            ant.state = ANT_STATE.EXCAVATE_SEEK;
            ant.stateTimer = 25;
          } else {
            ant.state = ANT_STATE.REST;
            ant.stateTimer = rng.range(16, 38);
          }
        } else if (ant.stateTimer <= 0) {
          if (onSurface && Math.abs(ant.x - world.entranceX) >= 8.5) {
            world.depositSpoilGrain(ant.x, ant.carryingMeta || 28);
            for (const other of this.ants) {
              if (other.id !== ant.id && Math.abs(other.x - ant.x) < 6 && Math.abs(other.y - ant.y) < 4) {
                this._constrainBodyInOpenAir(other, world, 0);
              }
            }
          }
          ant.carrying = CARRY.NONE;
          ant.carryingMeta = 0;
          ant.targetX = ant.x;
          ant.targetY = ant.y;
          ant.waypointIds = null;
          ant.detourPoints = null;
          ant.state = ANT_STATE.REST;
          ant.stateTimer = 12;
        }
        break;
      }

      case ANT_STATE.NECROPHORESIS: {
        if (ant.carrying === CARRY.NONE) {
          let targetItem = null;
          let targetIsFood = false;
          if (ant._refuseFoodId !== null && ant._refuseFoodId !== undefined) {
            const sf = this.food.find(
              (f) =>
                f.id === ant._refuseFoodId &&
                this._isRefuseFood(f) &&
                f.carriedBy === null &&
                dist(ant.x, ant.y, f.x, f.y) < 30
            );
            if (sf) {
              targetItem = sf;
              targetIsFood = true;
            }
          }
          if (!targetItem) {
            targetItem = this.corpses.find(
              (c) =>
                !c.onMidden &&
                c.carriedBy === null &&
                !(c.id === ant._avoidCorpseId && (ant._avoidCorpseTimer || 0) > 0) &&
                dist(ant.x, ant.y, c.x, c.y) < 30
            );
          }
          if (!targetItem) {
            const sf = this.food.find(
              (f) =>
                this._isRefuseFood(f) &&
                f.carriedBy === null &&
                !(f.id === ant._avoidFoodId && (ant._avoidFoodTimer || 0) > 0) &&
                dist(ant.x, ant.y, f.x, f.y) < 30
            );
            if (sf) {
              targetItem = sf;
              targetIsFood = true;
            }
          }
          if (!targetItem) {
            ant._refuseFoodId = null;
            ant.state = ANT_STATE.FORAGE;
            ant.stateTimer = 10;
            break;
          }
          if (targetIsFood) {
            ant._approachFoodZ = this._getFoodZ(targetItem);
          }
          const onSurface = ant.y <= world.getSurfaceYMM(ant.x) + 2.5;
          const tBounds = targetIsFood ? getFoodBounds(targetItem) : getCorpseBounds(targetItem);
          const grabR = Math.max(2.6, tBounds ? tBounds.rx + 1.82 : 2.6);
          const canGrab =
            dist(ant.x, ant.y, targetItem.x, targetItem.y) < grabR ||
            (onSurface &&
              targetItem.y <= world.getSurfaceYMM(targetItem.x) + 2.8 &&
              Math.abs(ant.x - targetItem.x) < grabR &&
              Math.abs(ant.y - targetItem.y) < 3.2);
          if (canGrab) {
            targetItem.carriedBy = ant.id;
            if (targetIsFood) {
              targetItem.stored = false;
              ant.carrying = this._foodTypeToCarry(targetItem.type);
              ant.carryingId = targetItem.id;
              ant.carryingMeta = this._foodCarryMeta(targetItem.type);
              ant._refuseFoodId = targetItem.id;
              ant._approachFoodZ = null;
              ant.pauseKind = 4;
              ant.pauseTimer = 0.40;
              ant.speed = 0;
            } else {
              ant.carrying = CARRY.CORPSE;
              ant.carryingId = targetItem.id;
              ant._refuseFoodId = null;
            }
            const mx = clamp(world.middenX + rng.range(-7, 7), WORLD.WIDTH_MM - 48, WORLD.WIDTH_MM - 10);
            this._setDestination(ant, mx, world.getSurfaceYMM(mx) - 0.8, world);
            ant.stateTimer = 110;
          } else if (ant.stateTimer <= 0) {
            if (targetIsFood) {
              ant._avoidFoodId = targetItem.id;
              ant._avoidFoodTimer = 20;
            } else {
              ant._avoidCorpseId = targetItem.id;
              ant._avoidCorpseTimer = 20;
            }
            ant._refuseFoodId = null;
            ant.targetX = ant.x;
            ant.targetY = ant.y;
            ant.waypointIds = null;
            ant.detourPoints = null;
            ant.state = ANT_STATE.REST;
            ant.stateTimer = 10;
          } else if (dist(ant.targetX, ant.targetY, targetItem.x, targetItem.y) > 1.2) {
            this._setDestination(ant, targetItem.x, targetItem.y, world);
          }
        } else {
          // Carrying corpse or spoiled/chaff refuse to surface midden
          const onSurface = ant.y <= world.getSurfaceYMM(ant.x) + 2.6;
          if (onSurface && Math.abs(ant.x - ant.targetX) < 5.0) {
            const dropX = this._keepClearOfWaterDishX(ant.x, world, 2.2);
            if (ant.carrying === CARRY.CORPSE) {
              const c = this.corpses.find((it) => it.id === ant.carryingId);
              if (c) {
                c.carriedBy = null;
                c.onMidden = true;
                c.x = dropX;
                c.y = world.getSurfaceYMM(dropX) - 0.6;
                c.z = clamp(ant.z ?? getCorpseZ(c), -3.2, 3.2);
              }
              this.stats.corpsesMoved++;
            } else {
              const sf = this.food.find((it) => it.id === ant.carryingId);
              if (sf) {
                const aheadX = this._getMandibleDropX(
                  ant,
                  world,
                  WORLD.WALL_MARGIN_MM + 2,
                  WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2,
                  true
                );
                sf.stored = false;
                sf.onMidden = true;
                sf.middenAgeSec = 0;
                this._placeReleasedFood(ant, sf, world, {
                  onSurface: true,
                  dropX: aheadX,
                  maxHorizontalDrift: 2.0,
                  maxZDrift: 0.25,
                });
                if (sf.type === FOOD_TYPE.CHAFF) {
                  this.stats.chaffCleared = (this.stats.chaffCleared || 0) + 1;
                  this._pruneMiddenChaff();
                }
              }
              this.stats.refuseCleared = (this.stats.refuseCleared || 0) + 1;
            }
            ant.carrying = CARRY.NONE;
            ant.carryingId = null;
            ant.carryingMeta = 0;
            ant._refuseFoodId = null;
            // Immediate post-undertaking hygienic self-grooming (Diez et al. 2012; Zhukovskaya et al. 2013)
            ant.pauseKind = 3;
            ant.pauseTimer = rng.range(2.4, 4.0);
            ant.groomCooldown = rng.range(16, 30);
            ant.speed = 0;
            ant.state = ANT_STATE.REST;
            ant.stateTimer = rng.range(6, 14);
          } else if (ant.stateTimer <= 0) {
            if (ant.carrying === CARRY.CORPSE) {
              ant._avoidCorpseId = ant.carryingId;
              ant._avoidCorpseTimer = 20;
            } else if (ant.carryingId !== null) {
              ant._avoidFoodId = ant.carryingId;
              ant._avoidFoodTimer = 20;
            }
            this._dropCarriedObject(ant, world);
            ant.targetX = ant.x;
            ant.targetY = ant.y;
            ant.waypointIds = null;
            ant.detourPoints = null;
            ant.state = ANT_STATE.REST;
            ant.stateTimer = 12;
          }
        }
        break;
      }

      default:
        ant.state = ANT_STATE.REST;
        ant.stateTimer = 8;
        break;
    }
  }

  _defaultRoleState(ant, rng, world = null, env = null, avgEnergy = 0.8) {
    // Founding colony prioritizes excavating shelter while keeping 1 attendant beside the queen
    const queen = this.getQueen();
    if (world && world.chambers.length === 0) {
      if (queen && this._countQueenRetinue(queen, 16) < 1 && ant.ageSec < BIO.EXCAVATOR_MAX_AGE_SEC) {
        return ANT_STATE.NURSE;
      }
      const foragerCount = this.ants.filter(
        (o) => o.caste === CASTE.WORKER && o.state === ANT_STATE.FORAGE
      ).length;
      const activeExcavators = this.ants.filter(
        (o) =>
          o.caste === CASTE.WORKER &&
          (o.state === ANT_STATE.EXCAVATE_SEEK ||
            o.state === ANT_STATE.EXCAVATE_DIG ||
            o.state === ANT_STATE.CARRY_SPOIL)
      ).length;
      const digAff = ant.digAffinity ?? 0.35;
      if (activeExcavators < 2) {
        return rng.chance(0.85) ? ANT_STATE.EXCAVATE_SEEK : ANT_STATE.REST;
      }
      const forageAff = ant.forageAffinity ?? 0.6;
      if (foragerCount < 2 && rng.chance((foragerCount === 0 ? 0.55 : 0.32) * (0.65 + forageAff * 0.55))) {
        return ANT_STATE.FORAGE;
      }
      if (foragerCount < 3 && activeExcavators >= 3 && rng.chance(0.24 * (0.65 + forageAff * 0.55))) {
        return ANT_STATE.FORAGE;
      }
      if (activeExcavators < 3) {
        return rng.chance(0.80) ? ANT_STATE.EXCAVATE_SEEK : ANT_STATE.REST;
      }
      if (activeExcavators >= 5) {
        return rng.chance(0.12 + digAff * 0.18) ? ANT_STATE.EXCAVATE_SEEK : ANT_STATE.REST;
      }
      return rng.chance(0.32 + digAff * 0.48) ? ANT_STATE.EXCAVATE_SEEK : ANT_STATE.REST;
    }
    const effLight = this._getEffectiveLight(env);
    const isDay = effLight >= BIO.DIURNAL_NIGHT_LIGHT;
    const dryConserve =
      world &&
      world.getAverageNestMoisture() < 0.30 &&
      (!world.waterDish || world.waterDish.level < 0.05) &&
      avgEnergy > 0.45;
    const targetOpen = this._getTargetOpenCells();
    const needsExcavation =
      world && this.digTips.length > 0 && world.getSubterraneanOpenCells() < targetOpen;
    const hasActivePatroller = this.ants.some(
      (o) => o.state === ANT_STATE.PATROL && o.state !== ANT_STATE.DEAD
    );

    if (
      isDay &&
      !dryConserve &&
      (this._lastPatrolReturnAgeSec ?? 0) > BIO.PATROL_FRESHNESS_SEC &&
      !hasActivePatroller &&
      ant.ageSec >= BIO.NURSE_MAX_AGE_SEC
    ) {
      return ANT_STATE.PATROL;
    }

    if (ant.ageSec < BIO.NURSE_MAX_AGE_SEC) {
      if (queen && world && this._countQueenRetinue(queen, 16) < this._desiredRetinueSize(world)) {
        return ANT_STATE.NURSE;
      }
      const lightRescue = (this._lastLightExposeAgeSec ?? 9999) < 45;
      if (lightRescue && this.brood.length > 0) return ANT_STATE.NURSE;
      const nurseChance = isDay
        ? this.brood.length > 0
          ? 0.72
          : 0.55
        : this.brood.length > 0
        ? 0.45
        : 0.30;
      return rng.chance(nurseChance) ? ANT_STATE.NURSE : ANT_STATE.REST;
    }

    // Asymmetric task switching into foraging on antennal encounter stimulus or colony hunger (Gordon 1989)
    if (
      isDay &&
      !dryConserve &&
      ((ant.forageStimulus || 0) >= BIO.FORAGE_STIMULUS_THRESHOLD * 0.85 || avgEnergy < 0.50)
    ) {
      return ANT_STATE.FORAGE;
    }

    // Uneven excavation workload: ~30% avid diggers do most excavation (Aguilar et al. 2018)
    const digAff = ant.digAffinity ?? 0.5;
    if (needsExcavation && (digAff >= 0.42 || rng.chance(0.15))) {
      return ANT_STATE.EXCAVATE_SEEK;
    }

    if (!isDay) {
      const needsRetinueHelp =
        queen && world && this._countQueenRetinue(queen, 16) < this._desiredRetinueSize(world);
      return needsRetinueHelp && rng.chance(0.25) ? ANT_STATE.NURSE : ANT_STATE.REST;
    }

    if (!dryConserve && rng.chance((ant.forageAffinity ?? 0.6) * 0.72)) {
      return ANT_STATE.FORAGE;
    }
    return ANT_STATE.REST;
  }

  _getTrophallaxisHeadPitches(giver, receiver) {
    if (receiver?.caste === CASTE.QUEEN && giver?.caste !== CASTE.QUEEN) {
      return { giverPitch: -0.36, receiverPitch: 0.14 };
    }
    if (giver?.caste === CASTE.QUEEN && receiver?.caste !== CASTE.QUEEN) {
      return { giverPitch: 0.14, receiverPitch: -0.36 };
    }
    return { giverPitch: -0.05, receiverPitch: -0.05 };
  }

  _canEngageTrophallaxis(giver, receiver, world = null, opts = {}) {
    const isMaintain = Boolean(opts?.maintain);
    if (!giver || !receiver || giver.id === receiver.id) return false;
    if (giver.state === ANT_STATE.DEAD || receiver.state === ANT_STATE.DEAD) return false;
    if ((giver.turnProgress ?? -1) >= 0 || (receiver.turnProgress ?? -1) >= 0) return false;
    if (giver.carrying !== CARRY.NONE || receiver.carrying !== CARRY.NONE) return false;

    const gSf = giver.surfacePlane === 1 || giver.surfacePlane === -1 ? giver.surfacePlane : 0;
    const rSf = receiver.surfacePlane === 1 || receiver.surfacePlane === -1 ? receiver.surfacePlane : 0;
    if (gSf !== rSf) return false;

    const involveQueen = giver.caste === CASTE.QUEEN || receiver.caste === CASTE.QUEEN;
    if (involveQueen) {
      if (gSf !== 0 || rSf !== 0) return false;
      const qAnt = receiver.caste === CASTE.QUEEN ? receiver : giver;
      if (Math.abs(Math.sin(qAnt.angle || 0)) > 0.45) return false;
      if (!isMaintain && (qAnt.speed || 0) >= 0.45) return false;
    }

    const frG = getAntFrameReadOnly(giver);
    const frR = getAntFrameReadOnly(receiver);
    const dx = giver.x - receiver.x;
    const dy = giver.y - receiver.y;
    const dz = (giver.z ?? 0) - (receiver.z ?? 0);
    const cDist = Math.hypot(dx, dy, dz);
    const minDist = involveQueen ? 4.4 : 3.2;
    const maxDist = involveQueen ? 6.6 : 5.2;
    if (cDist < minDist || cDist > maxDist) return false;

    const inFrontR = dx * frR.fx + dy * frR.fy + dz * frR.fz;
    const inFrontG = -(dx * frG.fx + dy * frG.fy + dz * frG.fz);
    if (inFrontR <= 0 || inFrontG <= 0) return false;

    const minFaceCos = isMaintain ? 0.60 : 0.72;
    const minOppCos = isMaintain ? 0.55 : 0.65;
    if (inFrontR / cDist < minFaceCos || inFrontG / cDist < minFaceCos) return false;
    const oppCos = -(frG.fx * frR.fx + frG.fy * frR.fy + frG.fz * frR.fz);
    if (oppCos < minOppCos) return false;
    if (Math.abs(dz) > (isMaintain ? 0.70 : 0.50)) return false;

    const { giverPitch, receiverPitch } = this._getTrophallaxisHeadPitches(giver, receiver);
    const mG = getAntMouthPos(giver, { frame: frG, headPitch: giverPitch, headYaw: 0 });
    const mR = getAntMouthPos(receiver, { frame: frR, headPitch: receiverPitch, headYaw: 0 });
    const mouthDz = Math.abs(mG.z - mR.z);
    const mouthDy = Math.abs(mG.y - mR.y);
    const mouthDist3D = Math.hypot(mG.x - mR.x, mG.y - mR.y, mG.z - mR.z);
    if (mouthDist3D > (isMaintain ? 1.20 : 0.90)) return false;
    if (mouthDz > (isMaintain ? 0.70 : 0.50)) return false;
    if (mouthDy > (isMaintain ? 0.80 : 0.65)) return false;

    if (world) {
      if (!world.hasClearLine(giver.x, giver.y, receiver.x, receiver.y)) return false;
      if (world.isSolidMM((mG.x + mR.x) * 0.5, (mG.y + mR.y) * 0.5)) return false;
    }
    return true;
  }

  _getQueenFeedingPose(queen, world) {
    if (!queen || queen.state === ANT_STATE.DEAD) return null;
    if ((queen.surfacePlane || 0) !== 0 || Math.abs(Math.sin(queen.angle || 0)) > 0.45) return null;
    const qDir = queen.facingLeft ? -1 : 1;
    const faceAngle = queen.facingLeft ? 0 : Math.PI;
    const facingLeft = !queen.facingLeft;
    const targetZ = clamp(queen.z ?? QUEEN_FORWARD_Z, -QUEEN_Z_LIMIT, QUEEN_Z_LIMIT);
    const qCh = world.chambers.find((c) => dist(queen.x, queen.y, c.x, c.y) <= c.rx + 2) || null;
    const onSurface = !qCh && queen.y <= world.getSurfaceYMM(queen.x) + 2.8;
    const minX = qCh ? qCh.x - qCh.rx * 0.84 : WORLD.WALL_MARGIN_MM + 4;
    const maxX = qCh ? qCh.x + qCh.rx * 0.84 : WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4;
    const offsets = [5.28, 5.18, 5.40, 5.08, 5.55];
    for (const off of offsets) {
      const candX = clamp(queen.x + qDir * off, minX, maxX);
      if (Math.abs((candX - queen.x) * qDir) < 4.95) continue;
      if (onSurface) {
        if (world.isOpenShaftMouthAt(candX)) continue;
        if (world.waterDish && Math.abs(candX - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + 1.6) {
          continue;
        }
      }
      const floorY = qCh
        ? world.getChamberFloorYMM(qCh, candX)
        : onSurface
        ? world.getSurfaceYMM(candX)
        : world.findFloorYMM(candX, queen.y - 1.0, 6.0);
      if (floorY === null) continue;
      const candY = floorY - WORKER_FOOT_MM;
      if (world.isSolidMM(candX, candY)) continue;
      if (Math.abs(candY - queen.y) > 1.2) continue;
      if (!world.hasSoilFootSupport(candX, candY, faceAngle, facingLeft, WORKER_FOOT_MM, 2.75)) continue;
      if (!world.hasClearLine(candX, candY, queen.x, queen.y)) continue;
      const probe = {
        caste: CASTE.WORKER,
        x: candX,
        y: candY,
        z: targetZ,
        angle: faceAngle,
        headAngle: faceAngle,
        gasterAngle: faceAngle,
        facingLeft,
        surfacePlane: 0,
        turnProgress: -1,
        cropCarbs: 0.5,
        cropProtein: 0.5,
      };
      const probeFrame = legacyPoseToFrame(probe);
      const gasterClear = [0, 0.15, 0.30, 0.45, 0.60].some(
        (gp) =>
          !isAntGasterSoilBlocked(probe, world, undefined, undefined, null, {
            frame: probeFrame,
            gasterPitch: gp,
          })
      );
      if (!gasterClear) continue;
      return { x: candX, y: candY, z: targetZ, faceAngle, facingLeft, qDir };
    }
    return null;
  }

  _isQueenFeedStationBusy(ant, queen, pose) {
    if (!queen || !pose) return false;
    if (queen.state === ANT_STATE.TROPHALLAXIS) return true;
    const myD = Math.hypot(ant.x - pose.x, ant.y - pose.y, (ant.z ?? 0) - pose.z);
    if (myD >= 8.0) return false;
    for (const o of this.ants) {
      if (o.id === ant.id || o.state === ANT_STATE.DEAD || !o._approachQueenFeed) continue;
      if (o.state !== ANT_STATE.NURSE && o.state !== ANT_STATE.RETURN_FOOD) continue;
      const oD = Math.hypot(o.x - pose.x, o.y - pose.y, (o.z ?? 0) - pose.z);
      if (oD < 2.6 && (oD < myD - 0.25 || (Math.abs(oD - myD) <= 0.25 && o.id < ant.id))) {
        return true;
      }
    }
    return false;
  }

  _routeWorkerToFeedQueen(ant, queen, world, rng) {
    const pose = this._getQueenFeedingPose(queen, world);
    if (!pose) {
      ant._approachQueenFeed = false;
      ant._approachQueenZ = null;
      return 'unreachable';
    }
    if (this._canEngageTrophallaxis(ant, queen, world)) {
      ant._approachQueenFeed = false;
      ant._approachQueenZ = null;
      return 'ready';
    }
    ant._approachQueenFeed = true;
    ant._approachQueenZ = pose.z;

    if (
      (ant.surfacePlane || 0) === 0 &&
      Math.abs(ant.x - pose.x) <= 0.85 &&
      Math.abs(ant.y - pose.y) <= 1.25
    ) {
      if (ant.facingLeft !== pose.facingLeft) {
        if ((ant.turnProgress ?? -1) < 0) {
          this._startPivotTurn(ant, pose.faceAngle, world, rng, {
            toFacingLeft: pose.facingLeft,
            targetZ: pose.z,
          });
        }
        ant.targetX = pose.x;
        ant.targetY = pose.y;
        ant.targetZ = pose.z;
        ant.waypointIds = null;
        ant.detourPoints = null;
        return 'turning';
      }
      ant.targetX = pose.x;
      ant.targetY = pose.y;
      ant.targetZ = pose.z;
      ant.waypointIds = null;
      ant.detourPoints = null;
      return 'aligning';
    }

    if (
      dist(ant.targetX, ant.targetY, pose.x, pose.y) > 0.9 ||
      ((!ant.waypointIds || ant.waypointIds.length === 0) &&
        (!ant.detourPoints || ant.detourPoints.length === 0) &&
        dist(ant.x, ant.y, ant.targetX, ant.targetY) < 1.5)
    ) {
      this._setDestination(ant, pose.x, pose.y, world);
    }
    return 'approaching';
  }

  _applyTrophallaxisHeadPose(giver, receiver, world, blend) {
    const b = clamp(blend, 0, 1);
    const { giverPitch, receiverPitch } = this._getTrophallaxisHeadPitches(giver, receiver);
    for (const [ant, targetPitch, other] of [
      [giver, giverPitch, receiver],
      [receiver, receiverPitch, giver],
    ]) {
      const flip = ant.facingLeft ? -1 : 1;
      const desiredHeadAngle = wrapAngle(ant.angle + flip * targetPitch * b);
      const candHead = wrapAngle(
        (ant.headAngle ?? ant.angle) + clamp(angleDiff(ant.headAngle ?? ant.angle, desiredHeadAngle), -0.30, 0.30)
      );
      const pts = this.getAntHeadPoint(ant, ant.angle, candHead);
      if (!world || !world.isSolidMM(pts.headX, pts.headY)) {
        ant.headAngle = candHead;
      }
      const fr = getAntFrameReadOnly(ant);
      const mOwn = getAntMouthPos(ant, { frame: fr, headYaw: 0 });
      const mOth = getAntMouthPos(other, { headYaw: 0 });
      const dz = mOth.z - mOwn.z;
      const s = ant.caste === CASTE.QUEEN ? 4.45 : 2.75;
      ant._senseHeadYawTarget = clamp(-Math.atan2(dz * fr.rz, Math.max(0.8, s * 0.36)) * b, -0.26, 0.26);
    }
  }

  _endTrophallaxisPair(giver, receiver, rng, world, env, avgEnergy) {
    const resetCommon = (ant) => {
      if (!ant) return;
      ant.partnerId = null;
      ant._trophRole = 0;
      ant._trophDuration = 0;
      ant._trophProgress = 0;
      ant._trophRemCarbs = 0;
      ant._trophRemProtein = 0;
      ant._trophRemWater = 0;
      ant._senseHeadYawTarget = 0;
    };
    if (giver && giver.state === ANT_STATE.TROPHALLAXIS) {
      resetCommon(giver);
      if (giver.caste === CASTE.QUEEN) {
        giver.state = ANT_STATE.REST;
        giver.stateTimer = rng ? rng.range(20, 45) : 30;
      } else {
        giver._trophCooldown = rng ? rng.range(3.5, 6.5) : 5.0;
        giver.state = this._defaultRoleState(giver, rng, world, env, avgEnergy);
        giver.stateTimer = rng ? rng.range(5, 16) : 10;
      }
    }
    if (receiver && receiver.state === ANT_STATE.TROPHALLAXIS) {
      resetCommon(receiver);
      receiver.state = ANT_STATE.REST;
      if (receiver.caste === CASTE.QUEEN) {
        receiver.stateTimer = rng ? rng.range(20, 45) : 30;
      } else {
        receiver.stateTimer = rng ? rng.range(4, 12) : 8;
      }
    }
  }

  _stepActiveTrophallaxis(giver, world, dtSec, moveDt, rng, env, avgEnergy) {
    const partner =
      giver.partnerId != null
        ? this.ants.find(
            (o) =>
              o.id === giver.partnerId &&
              o.state === ANT_STATE.TROPHALLAXIS &&
              o.partnerId === giver.id
          )
        : null;
    if (
      !partner ||
      (giver.alarmTimer || 0) > 0.25 ||
      (partner.alarmTimer || 0) > 0.25 ||
      !this._canEngageTrophallaxis(giver, partner, world, { maintain: true })
    ) {
      this._endTrophallaxisPair(giver, partner, rng, world, env, avgEnergy);
      return;
    }

    const dur = Math.max(0.5, giver._trophDuration || 3.0);
    const prevU = clamp(giver._trophProgress || 0, 0, 1);
    const nextU = clamp(prevU + dtSec / dur, 0, 1);

    const prevFlow = clamp((prevU - 0.15) / 0.75, 0, 1);
    const nextFlow = clamp((nextU - 0.15) / 0.75, 0, 1);
    const stepFrac =
      nextFlow >= 1
        ? 1
        : prevFlow < 1
        ? clamp((nextFlow - prevFlow) / Math.max(1e-6, 1 - prevFlow), 0, 1)
        : 0;

    if (stepFrac > 0) {
      const remC = Math.max(0, giver._trophRemCarbs || 0);
      const remP = Math.max(0, giver._trophRemProtein || 0);
      const remW = Math.max(0, giver._trophRemWater || 0);
      const rawC = nextFlow >= 1 ? remC : remC * stepFrac;
      const rawP = nextFlow >= 1 ? remP : remP * stepFrac;
      const rawW = nextFlow >= 1 ? remW : remW * stepFrac;

      const dC = Math.max(0, Math.min(rawC, giver.cropCarbs, 1.0 - partner.cropCarbs));
      const dP = Math.max(0, Math.min(rawP, giver.cropProtein, 1.0 - partner.cropProtein));
      const dW = Math.max(0, Math.min(rawW, Math.max(0, giver.hydration - 0.05), 1.0 - partner.hydration));

      giver.cropCarbs -= dC;
      partner.cropCarbs += dC;
      giver.cropProtein -= dP;
      partner.cropProtein += dP;
      if (dW > 0) {
        giver.hydration -= dW;
        partner.hydration += dW;
      }

      giver._trophRemCarbs = Math.max(0, remC - rawC);
      giver._trophRemProtein = Math.max(0, remP - rawP);
      giver._trophRemWater = Math.max(0, remW - rawW);
    }

    giver._trophProgress = nextU;
    partner._trophProgress = nextU;
    const remTime = Math.max(0, (1 - nextU) * dur);
    giver.stateTimer = remTime;
    partner.stateTimer = remTime;

    const headBlend =
      nextU < 0.15 ? nextU / 0.15 : nextU > 0.88 ? Math.max(0, (1 - nextU) / 0.12) : 1.0;
    this._applyTrophallaxisHeadPose(giver, partner, world, headBlend);

    if (giver.caste !== CASTE.QUEEN && (giver.surfacePlane || 0) === 0 && Number.isFinite(giver.targetZ)) {
      const cz = giver.z ?? 0;
      if (Math.abs(giver.targetZ - cz) > 0.03) {
        const candZ = clamp(cz + clamp(giver.targetZ - cz, -1.0 * moveDt, 1.0 * moveDt), -3.2, 3.2);
        const solids = this._stepSolidObjects;
        const dishBox = getWaterDishBox(world);
        if (
          Math.abs(candZ - cz) > 1e-4 &&
          !wouldAntOverlapAt(giver, giver.x, giver.y, candZ, solids, this.ants, dishBox) &&
          isZPathClear(giver, cz, candZ, world, this.ants, solids, dishBox, { includeEnd: true })
        ) {
          giver.z = candZ;
        }
      }
    }

    if (nextU >= 1) {
      this._endTrophallaxisPair(giver, partner, rng, world, env, avgEnergy);
    }
  }

  _findTrophallaxisPartner(giver, queen, world = null) {
    if (giver.turnProgress >= 0) return null;

    // Prioritize Queen first (carbs, protein, or water)
    if (
      queen &&
      queen.id !== giver.id &&
      queen.state !== ANT_STATE.TROPHALLAXIS &&
      ((queen.energy < 0.82 && giver.cropCarbs > 0.20) ||
        (queen.cropProtein < 0.72 && giver.cropProtein > 0.16) ||
        (queen.hydration < 0.75 && giver.hydration > queen.hydration + 0.12)) &&
      this._canEngageTrophallaxis(giver, queen, world)
    ) {
      return queen;
    }

    // Pogonomyrmex are primarily granivorous: suppress constant Formicinae-like worker-to-worker
    // crop swapping among well-fed adults, preserving starvation relief and liquid honeydew/water sharing.
    for (const other of this.ants) {
      if (other.id === giver.id || other.state === ANT_STATE.DEAD || other.state === ANT_STATE.TROPHALLAXIS) continue;
      if (other.carrying !== CARRY.NONE || other.turnProgress >= 0) continue;
      const hungryNeed = other.energy < 0.45 && (giver.cropCarbs > 0.25 || giver.cropProtein > 0.20);
      const liquidShare =
        (giver.cropCarbs > 0.45 && other.cropCarbs < 0.35) ||
        (giver.hydration > other.hydration + 0.22 && other.hydration < 0.65);
      if (!hungryNeed && !liquidShare) continue;
      if (this._canEngageTrophallaxis(giver, other, world)) {
        return other;
      }
    }
    return null;
  }

  _performTrophallaxis(giver, receiver, world, rng) {
    if (!this._canEngageTrophallaxis(giver, receiver, world)) return false;

    const totalCarbs = Math.max(0, Math.min(giver.cropCarbs * 0.45, 1.0 - receiver.cropCarbs));
    const totalProtein =
      receiver.caste === CASTE.QUEEN
        ? Math.max(0, Math.min(giver.cropProtein * 0.75, 1.0 - receiver.cropProtein))
        : Math.max(0, Math.min(giver.cropProtein * 0.35, 1.0 - receiver.cropProtein));

    let totalWater = 0;
    if (giver.hydration > receiver.hydration + 0.10) {
      const share = receiver.caste === CASTE.QUEEN ? 0.55 : 0.35;
      totalWater = Math.max(
        0,
        Math.min((giver.hydration - receiver.hydration) * share, Math.max(0, giver.hydration - 0.05), 1.0 - receiver.hydration)
      );
    }

    if (totalCarbs + totalProtein + totalWater < 0.01) return false;

    const dur = rng.range(2.6, 3.8);
    const kind = totalWater > (totalCarbs + totalProtein) * 1.4 ? 2 : 1;

    giver.state = ANT_STATE.TROPHALLAXIS;
    giver.stateTimer = dur;
    giver.partnerId = receiver.id;
    giver._trophRole = 1;
    giver._trophDuration = dur;
    giver._trophProgress = 0;
    giver._trophRemCarbs = totalCarbs;
    giver._trophRemProtein = totalProtein;
    giver._trophRemWater = totalWater;
    giver._trophKind = kind;
    giver._approachQueenFeed = false;
    giver._approachQueenZ = null;
    giver.speed = 0;
    giver.pauseTimer = 0;
    giver.pauseKind = 0;

    receiver.state = ANT_STATE.TROPHALLAXIS;
    receiver.stateTimer = dur;
    receiver.partnerId = giver.id;
    receiver._trophRole = 2;
    receiver._trophDuration = dur;
    receiver._trophProgress = 0;
    receiver._trophKind = kind;
    receiver.speed = 0;
    receiver.pauseTimer = 0;
    receiver.pauseKind = 0;

    if (receiver.caste === CASTE.QUEEN) {
      giver.targetZ = clamp(receiver.z ?? QUEEN_FORWARD_Z, -QUEEN_Z_LIMIT, QUEEN_Z_LIMIT);
      giver.queenContactAgeSec = 0;
    } else {
      const midZ = clamp(((giver.z ?? 0) + (receiver.z ?? 0)) * 0.5, -3.2, 3.2);
      giver.targetZ = midZ;
      receiver.targetZ = midZ;
    }

    this._applyTrophallaxisHeadPose(giver, receiver, world, 0.25);
    this.stats.trophallaxisCount++;
    return true;
  }

  _findBestFood(ant, world) {
    let best = null;
    let bestScore = -Infinity;
    const onSurface = ant.y <= world.getSurfaceYMM(ant.x) + 3.0;
    const queen = this.getQueen();
    let hasUndergroundStorage = world.chambers.length > 0;
    if (!hasUndergroundStorage) {
      const deepest = this._deepestNode(world);
      hasUndergroundStorage = Boolean(deepest && deepest.y > world.getNaturalSurfaceYMM(deepest.x) + 10);
    }
    for (const f of this.food) {
      if (f.stored || f.spoiled || f.onMidden || f.carriedBy !== null || f.mass <= 0.05) continue;
      if (f.type === FOOD_TYPE.CHAFF) continue;
      if (f.id === ant._avoidFoodId && (ant._avoidFoodTimer || 0) > 0) continue;
      if (f.type === FOOD_TYPE.WATER && ant.hydration > 0.75) continue;
      if (
        f.type !== FOOD_TYPE.WATER &&
        world.isSolidMM(f.x, f.y) &&
        world.isSolidMM(f.x, f.y - 0.8)
      ) {
        continue;
      }
      if (
        !hasUndergroundStorage &&
        queen &&
        ant.energy >= 0.50 &&
        f.type !== FOOD_TYPE.WATER &&
        f.type !== FOOD_TYPE.HONEY &&
        f.y <= world.getSurfaceYMM(f.x) + 2.5 &&
        dist(f.x, f.y, queen.x, queen.y) < 5.5
      ) {
        continue;
      }
      if (
        world.waterDish &&
        f.type !== FOOD_TYPE.WATER &&
        Math.abs(f.x - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + 0.5 &&
        f.y > world.getWaterDishRimYMM() + 1.5
      ) {
        continue;
      }
      const d = dist(ant.x, ant.y, f.x, f.y);
      const baseOdor = FOOD_PRESETS[f.type]?.odorRangeMM ?? 18;
      const nearEndOrMem =
        (ant._trailSearchTimer || 0) > 0 ||
        (ant.memoryFoodX !== null && Math.abs(ant.memoryFoodX - f.x) < 16);
      const senseRange = onSurface ? baseOdor * (nearEndOrMem ? 1.25 : 1.0) : BIO.FOOD_SENSE_DIST_MM;
      if (d > senseRange) continue;
      const urgency = f.type === FOOD_TYPE.WATER ? (1 - ant.hydration) * 2.0 : 1.0;
      const score = urgency * (40 - d);
      if (score > bestScore) {
        bestScore = score;
        best = f;
      }
    }
    if (ant.hydration < 0.78 && world.waterDish && world.waterDish.level > 0.02) {
      const dish = world.waterDish;
      const rimX = dish.x + (ant.x >= dish.x ? dish.widthMM * 0.5 - 0.35 : -(dish.widthMM * 0.5 - 0.35));
      const rimY = world.getWaterDishRimYMM() - WORKER_FOOT_MM;
      const d = dist(ant.x, ant.y, rimX, rimY);
      const dishRange = onSurface ? BIO.WATER_DISH_SENSE_DIST_MM : 45;
      if (d <= dishRange) {
        const score = (1 - ant.hydration) * 2.2 * (45 - Math.min(40, d * 0.25));
        if (score > bestScore) {
          best = { type: FOOD_TYPE.WATER, x: rimX, y: rimY, isWaterDish: true };
        }
      }
    }
    return best;
  }

  _findNearestFoodNear(x, y, radius, wantWater) {
    let best = null;
    let bestD = radius;
    for (const f of this.food) {
      if (f.spoiled || f.onMidden || f.carriedBy !== null || f.mass <= 0.05) continue;
      if (f.type === FOOD_TYPE.CHAFF) continue;
      if (wantWater ? f.type !== FOOD_TYPE.WATER : f.type === FOOD_TYPE.WATER) continue;
      const d = dist(x, y, f.x, f.y);
      if (d < bestD) {
        bestD = d;
        best = f;
      }
    }
    return best;
  }

  _countLivingAnts() {
    let n = 0;
    for (const a of this.ants) {
      if (a.state !== ANT_STATE.DEAD) n++;
    }
    return n;
  }

  _getTargetOpenCells() {
    const living = this._countLivingAnts();
    return Math.min(
      BIO.MAX_EXCAVATED_CELLS,
      BIO.NEST_BASE_OPEN_CELLS +
        living * BIO.NEST_OPEN_CELLS_PER_ANT +
        this.brood.length * BIO.NEST_OPEN_CELLS_PER_BROOD
    );
  }

  _getDesiredActiveDigTips() {
    const living = this._countLivingAnts();
    if (living >= 90) return 3;
    if (living >= 35) return 2;
    return 1;
  }

  _countPendingNewChamberTips() {
    let n = 0;
    for (const t of this.digTips) {
      if (t.makeChamber && !t.chamberDone && !t.enlargeChamberId) n++;
    }
    return n;
  }

  _pickLeastBusyTip(excludeTipId) {
    let best = null;
    let bestDig = Infinity;
    let bestSeek = Infinity;
    for (const t of this.digTips) {
      if (t.id === excludeTipId) continue;
      let digCount = 0;
      let seekCount = 0;
      for (const other of this.ants) {
        if (other.state === ANT_STATE.DEAD || other.digBranchId !== t.id) continue;
        if (other.state === ANT_STATE.EXCAVATE_DIG) digCount++;
        else if (other.state === ANT_STATE.EXCAVATE_SEEK) seekCount++;
      }
      if (digCount < bestDig || (digCount === bestDig && seekCount < bestSeek)) {
        best = t;
        bestDig = digCount;
        bestSeek = seekCount;
      }
    }
    return best;
  }

  _chooseSpoilDumpX(world, rng, forcedSide = 0) {
    let side = forcedSide;
    if (side !== -1 && side !== 1) {
      const bias = world.getCraterSideBias();
      side = bias !== 0 && rng.chance(0.72) ? bias : rng.chance(0.5) ? -1 : 1;
    }
    const open = world.getSubterraneanOpenCells();
    const progress = clamp((open - 6000) / Math.max(1, BIO.MAX_EXCAVATED_CELLS - 6000), 0, 1);
    const minDist = 11 + progress * 4;
    const maxDist = 28 + progress * 44;
    const distMM = rng.range(minDist, maxDist);
    let dumpX = clamp(world.entranceX + side * distMM, 14, WORLD.WIDTH_MM - 14);

    const h0 = Math.max(0, world.getNaturalSurfaceYMM(dumpX) - world.getSurfaceYMM(dumpX));
    if (h0 > 1.8) {
      let bestX = dumpX;
      let bestScore = h0 * 3.5;
      const maxScan = Math.min(116, maxDist + 36);
      for (let step = distMM + 5; step <= maxScan; step += 5) {
        const cx = clamp(world.entranceX + side * step, 14, WORLD.WIDTH_MM - 14);
        if (world.waterDish && Math.abs(cx - world.waterDish.x) < world.waterDish.widthMM * 0.75) continue;
        if (Math.abs(cx - world.middenX) < 16) continue;
        const h = Math.max(0, world.getNaturalSurfaceYMM(cx) - world.getSurfaceYMM(cx));
        const score = h * 3.5 + (step - distMM) * 0.12;
        if (score < bestScore) {
          bestScore = score;
          bestX = cx;
        }
      }
      dumpX = bestX;
    }

    if (world.waterDish && Math.abs(dumpX - world.waterDish.x) < world.waterDish.widthMM * 0.75) {
      side = -side;
      dumpX = clamp(world.entranceX + side * distMM, 14, WORLD.WIDTH_MM - 14);
    }
    if (Math.abs(dumpX - world.middenX) < 16) {
      const altX = clamp(world.entranceX - side * distMM, 14, WORLD.WIDTH_MM - 14);
      if (
        Math.abs(altX - world.middenX) >= 16 &&
        (!world.waterDish || Math.abs(altX - world.waterDish.x) >= world.waterDish.widthMM * 0.75)
      ) {
        dumpX = altX;
      } else {
        dumpX = clamp(world.middenX - 18, 14, WORLD.WIDTH_MM - 18);
      }
    }
    return this._keepClearOfWaterDishX(dumpX, world, 2.4);
  }

  _projectedTipDestination(tip) {
    if (tip.mode === 'chamber') {
      return { x: tip.x, y: tip.y };
    }
    const rem = Math.max(0, (tip.targetLenMM || 0) - (tip.branchLenMM || 0));
    return {
      x: tip.x + Math.cos(tip.angle) * rem,
      y: tip.y + Math.sin(tip.angle) * rem,
    };
  }

  _isBranchPlanClear(world, sx, sy, ang, targetLenMM) {
    if (!this._isSegmentClearOfHardRock(world, sx, sy, ang, 6.5, false)) return null;
    const estX = sx + Math.cos(ang) * targetLenMM;
    const estY = sy + Math.sin(ang) * targetLenMM;
    if (estX < 22 || estX > WORLD.WIDTH_MM - 22) return null;
    if (estY < world.getNaturalSurfaceYMM(estX) + 18 || estY > WORLD.HEIGHT_MM - 22) return null;

    for (const t of [0.35, 0.65]) {
      const mx = sx + (estX - sx) * t;
      const my = sy + (estY - sy) * t;
      if (my < world.getNaturalSurfaceYMM(mx) + 15 || my > WORLD.HEIGHT_MM - 20) return null;
      const s = world.getSoilMM(mx, my);
      if (s === SOIL.STONE || s === SOIL.GRAVEL || s === SOIL.AIR) return null;
    }

    if (!world.isAreaClearOfTunnels(estX, estY, 10.5)) return null;

    for (const o of world.chambers) {
      if (Math.abs(estX - o.x) < o.rx + 14.5 && Math.abs(estY - o.y) < o.ry + 10.5) {
        return null;
      }
    }
    for (const tip of this.digTips) {
      const dest = this._projectedTipDestination(tip);
      if (dist(estX, estY, dest.x, dest.y) < 22) return null;
    }
    return { estX, estY };
  }

  _isSegmentClearOfHardRock(world, x0, y0, angle, distMM, isEntranceShaft = false) {
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const px = -sinA;
    const py = cosA;
    const ds = [0.8, 1.8, 2.8, 3.8, distMM].filter((d, i, arr) => d <= distMM + 0.01 && (i === 0 || d > arr[i - 1] + 0.1));
    for (const d of ds) {
      const cx = x0 + cosA * d;
      const cy = y0 + sinA * d;
      const natSurf = world.getNaturalSurfaceYMM(cx);
      const skyRisk =
        !isEntranceShaft && (cy < natSurf + 14 || (sinA < 0 && cy < natSurf + 18));
      if (cx < 18 || cx > WORLD.WIDTH_MM - 18 || cy > WORLD.HEIGHT_MM - 20 || skyRisk) return false;
      const s = world.getSoilMM(cx, cy);
      if (s === SOIL.STONE || s === SOIL.GRAVEL) return false;
      if (d >= 1.8) {
        for (const side of [-1.2, 1.2]) {
          const lx = cx + px * side;
          const ly = cy + py * side;
          const ls = world.getSoilMM(lx, ly);
          if (ls === SOIL.STONE || ls === SOIL.GRAVEL) return false;
        }
      }
    }
    return true;
  }

  _spawnChamberBranch(world, ch, nodeId, rng) {
    let leftCount = 0;
    let rightCount = 0;
    for (const o of world.chambers) {
      if (o.x < world.entranceX) leftCount++;
      else if (o.x > world.entranceX) rightCount++;
    }
    let preferSide = leftCount < rightCount ? -1 : rightCount < leftCount ? 1 : rng.chance(0.5) ? 1 : -1;
    if (ch.x < 68) preferSide = 1;
    else if (ch.x > WORLD.WIDTH_MM - 68) preferSide = -1;
    const sides = [preferSide, -preferSide];
    const yOffs = [0, 1, -1];
    const isDeep = ch.y > WORLD.HEIGHT_MM - 58;
    const isShallow = ch.y - world.getNaturalSurfaceYMM(ch.x) < 42;

    let best = null;
    let bestScore = -Infinity;
    for (const side of sides) {
      for (const yOff of yOffs) {
        for (let attempt = 0; attempt < 4; attempt++) {
          const sx = ch.x + side * (ch.rx - 1);
          const sy = ch.y + yOff;
          let rightAng;
          if (isDeep) {
            rightAng = rng.range(-0.32, 0.16);
          } else if (isShallow) {
            rightAng = rng.range(0.18, 0.72);
          } else {
            rightAng = rng.chance(0.5) ? rng.range(-0.12, 0.24) : rng.range(0.22, 0.68);
          }
          const ang = side > 0 ? rightAng : Math.PI - rightAng;
          const startSoil = world.getSoilMM(sx, sy);
          if (startSoil === SOIL.STONE || startSoil === SOIL.GRAVEL) continue;
          const dx = (sx - ch.x) / Math.max(1, ch.rx);
          const dy = (sy - ch.y) / Math.max(1, ch.ry);
          const insideChamber = dx * dx + dy * dy <= 1.0;
          if (!insideChamber && !world.hasClearLine(ch.x, ch.y, sx, sy)) continue;

          const targetLenMM = rng.range(30, 46);
          const plan = this._isBranchPlanClear(world, sx, sy, ang, targetLenMM);
          if (!plan) continue;

          let minChamberDist = 120;
          for (const o of world.chambers) {
            const cd = dist(plan.estX, plan.estY, o.x, o.y) - Math.max(o.rx, o.ry);
            if (cd < minChamberDist) minChamberDist = cd;
          }
          const wingBonus =
            (plan.estX < world.entranceX && leftCount < rightCount) ||
            (plan.estX > world.entranceX && rightCount < leftCount)
              ? 12
              : 0;
          const sideBonus = side === preferSide ? 5 : 0;
          const score = minChamberDist + wingBonus + sideBonus + rng.range(0, 8);
          if (score > bestScore) {
            bestScore = score;
            best = { sx, sy, ang, targetLenMM, estX: plan.estX, estY: plan.estY };
          }
        }
      }
    }
    if (!best) return false;
    this.digTips.push({
      id: this._nextTipId++,
      mode: 'tunnel',
      isEntranceShaft: false,
      x: best.sx,
      y: best.sy,
      angle: best.ang,
      dugSteps: 0,
      branchLenMM: 0,
      targetLenMM: best.targetLenMM,
      chamberType: this._chooseChamberType(world, best.estX, best.estY, rng),
      chamberRx: rng.range(12, 15.5),
      chamberRy: rng.range(5.2, 6.4),
      makeChamber: true,
      chamberDone: false,
      parentNodeId: nodeId,
      lastNodeX: ch.x,
      lastNodeY: ch.y,
    });
    return true;
  }

  _spawnNodeBranch(world, rng) {
    const candidates = world.shaftNodes.filter((n) => {
      if (n.id === 'surface_entry') return false;
      if (world.isSolidMM(n.x, n.y)) return false;
      if (n.y < world.getNaturalSurfaceYMM(n.x) + 20 || n.y > WORLD.HEIGHT_MM - 24) return false;
      const inCh = world.chambers.some((ch) => {
        const dx = (n.x - ch.x) / Math.max(1, ch.rx);
        const dy = (n.y - ch.y) / Math.max(1, ch.ry);
        return dx * dx + dy * dy <= 1.0;
      });
      return !inCh;
    });
    if (candidates.length === 0) return false;
    // Shuffle candidates
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = rng.int(0, i);
      const tmp = candidates[i];
      candidates[i] = candidates[j];
      candidates[j] = tmp;
    }

    let best = null;
    let bestScore = -Infinity;
    for (const node of candidates) {
      const isDeep = node.y > WORLD.HEIGHT_MM - 58;
      for (const side of [1, -1]) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const rightAng = isDeep ? rng.range(-0.30, 0.14) : rng.range(-0.08, 0.56);
          const ang = side > 0 ? rightAng : Math.PI - rightAng;
          const targetLenMM = rng.range(30, 46);
          const sx = node.x + Math.cos(ang) * 2.5;
          const sy = node.y + Math.sin(ang) * 2.5;
          const plan = this._isBranchPlanClear(world, sx, sy, ang, targetLenMM);
          if (!plan) continue;
          let minChamberDist = 120;
          for (const o of world.chambers) {
            const cd = dist(plan.estX, plan.estY, o.x, o.y) - Math.max(o.rx, o.ry);
            if (cd < minChamberDist) minChamberDist = cd;
          }
          const score = minChamberDist + rng.range(0, 8);
          if (score > bestScore) {
            bestScore = score;
            best = { node, sx, sy, ang, targetLenMM, estX: plan.estX, estY: plan.estY };
          }
        }
      }
      if (best) break;
    }
    if (!best) return false;
    this.digTips.push({
      id: this._nextTipId++,
      mode: 'tunnel',
      isEntranceShaft: false,
      x: best.sx,
      y: best.sy,
      angle: best.ang,
      dugSteps: 0,
      branchLenMM: 0,
      targetLenMM: best.targetLenMM,
      chamberType: this._chooseChamberType(world, best.estX, best.estY, rng),
      chamberRx: rng.range(12, 15.5),
      chamberRy: rng.range(5.2, 6.4),
      makeChamber: true,
      chamberDone: false,
      parentNodeId: best.node.id,
      lastNodeX: best.node.x,
      lastNodeY: best.node.y,
    });
    return true;
  }

  _spawnUpperGranaryBranch(world, rng) {
    const candidates = world.shaftNodes.filter((n) => {
      if (n.id === 'surface_entry') return false;
      if (world.isSolidMM(n.x, n.y)) return false;
      const depth = n.y - world.getNaturalSurfaceYMM(n.x);
      if (depth < 18 || depth > 54) return false;
      const inCh = world.chambers.some((ch) => {
        const dx = (n.x - ch.x) / Math.max(1, ch.rx);
        const dy = (n.y - ch.y) / Math.max(1, ch.ry);
        return dx * dx + dy * dy <= 1.0;
      });
      return !inCh;
    });
    if (candidates.length === 0) return false;
    candidates.sort((a, b) => {
      const da = a.y - world.getNaturalSurfaceYMM(a.x) + rng.range(-3, 3);
      const db = b.y - world.getNaturalSurfaceYMM(b.x) + rng.range(-3, 3);
      return da - db;
    });

    let best = null;
    let bestScore = -Infinity;
    for (const node of candidates) {
      for (const side of [1, -1]) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const rightAng = rng.range(-0.08, 0.34);
          const ang = side > 0 ? rightAng : Math.PI - rightAng;
          const targetLenMM = rng.range(24, 34);
          const sx = node.x + Math.cos(ang) * 2.5;
          const sy = node.y + Math.sin(ang) * 2.5;
          const plan = this._isBranchPlanClear(world, sx, sy, ang, targetLenMM);
          if (!plan) continue;
          const estDepth = plan.estY - world.getNaturalSurfaceYMM(plan.estX);
          if (estDepth >= 58) continue;
          let minChamberDist = 120;
          for (const o of world.chambers) {
            const cd = dist(plan.estX, plan.estY, o.x, o.y) - Math.max(o.rx, o.ry);
            if (cd < minChamberDist) minChamberDist = cd;
          }
          const score = minChamberDist - estDepth * 0.4 + rng.range(0, 6);
          if (score > bestScore) {
            bestScore = score;
            best = { node, sx, sy, ang, targetLenMM, estX: plan.estX, estY: plan.estY };
          }
        }
      }
      if (best) break;
    }
    if (!best) return false;
    this.digTips.push({
      id: this._nextTipId++,
      mode: 'tunnel',
      isEntranceShaft: false,
      x: best.sx,
      y: best.sy,
      angle: best.ang,
      dugSteps: 0,
      branchLenMM: 0,
      targetLenMM: best.targetLenMM,
      chamberType: 'granary',
      chamberRx: 13.5,
      chamberRy: 5.4,
      makeChamber: true,
      chamberDone: false,
      parentNodeId: best.node.id,
      lastNodeX: best.node.x,
      lastNodeY: best.node.y,
    });
    return true;
  }

  _spawnChamberEnlargement(world, rng) {
    if (world.chambers.length < 3) return false;
    const activeEnlarge = new Set(
      this.digTips.filter((t) => t.enlargeChamberId).map((t) => t.enlargeChamberId)
    );
    let best = null;
    let bestScore = -Infinity;
    for (const ch of world.chambers) {
      if (activeEnlarge.has(ch.id) || ch.rx >= BIO.MAX_CHAMBER_RX - 1.0) continue;
      const newRx = Math.min(BIO.MAX_CHAMBER_RX, ch.rx + rng.range(2.2, 3.2));
      const newRy = Math.min(BIO.MAX_CHAMBER_RY, ch.ry + rng.range(0.7, 1.2));
      const natSurf = world.getNaturalSurfaceYMM(ch.x);
      if (
        ch.x - newRx < 14 ||
        ch.x + newRx > WORLD.WIDTH_MM - 14 ||
        ch.y - newRy < natSurf + 14 ||
        ch.y + newRy > WORLD.HEIGHT_MM - 16
      ) {
        continue;
      }
      let overlaps = false;
      for (const o of world.chambers) {
        if (o.id === ch.id) continue;
        if (Math.abs(ch.x - o.x) < newRx + o.rx + 4.5 && Math.abs(ch.y - o.y) < newRy + o.ry + 4.5) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
      const target = world.findTipDigTarget(
        { mode: 'chamber', x: ch.x, y: ch.y, chamberRx: newRx, chamberRy: newRy },
        ch.x,
        ch.y,
        null
      );
      if (!target) continue;

      let occupancy = 0;
      for (const a of this.ants) {
        if (a.state !== ANT_STATE.DEAD && dist(a.x, a.y, ch.x, ch.y) <= ch.rx + 3) occupancy++;
      }
      for (const b of this.brood) {
        if (dist(b.x, b.y, ch.x, ch.y) <= ch.rx + 3) occupancy++;
      }
      for (const f of this.food) {
        if (
          f.stored &&
          f.type !== FOOD_TYPE.WATER &&
          f.type !== FOOD_TYPE.CHAFF &&
          dist(f.x, f.y, ch.x, ch.y) <= ch.rx + 3
        ) {
          occupancy++;
        }
      }
      const roleBonus =
        ch.type === 'royal' || ch.type === 'nursery' || ch.type === 'granary' ? 0.35 : 0;
      const score =
        occupancy / Math.max(8, ch.rx) +
        (1 - ch.rx / BIO.MAX_CHAMBER_RX) * 1.2 +
        roleBonus +
        rng.range(0, 0.3);
      if (score > bestScore) {
        bestScore = score;
        best = { ch, newRx, newRy };
      }
    }
    if (!best) return false;
    const { ch, newRx, newRy } = best;
    const parentId =
      world.shaftNodes.find((n) => n.id === `node_${ch.id}`)?.id || world.shaftNodes[0]?.id;
    this.digTips.push({
      id: this._nextTipId++,
      mode: 'chamber',
      isEntranceShaft: false,
      enlargeChamberId: ch.id,
      x: ch.x,
      y: ch.y,
      angle: 0,
      dugSteps: 0,
      branchLenMM: 0,
      targetLenMM: 0,
      chamberType: ch.type,
      chamberRx: newRx,
      chamberRy: newRy,
      makeChamber: false,
      chamberDone: false,
      parentNodeId: parentId,
      lastNodeX: ch.x,
      lastNodeY: ch.y,
    });
    return true;
  }

  _spawnConnectingTunnel(world, rng) {
    if (world.chambers.length < 5) return false;
    if (this.digTips.some((t) => t.isConnector)) return false;

    const { byId } = this._buildNodeGraph(world);
    let best = null;
    let bestScore = -Infinity;

    for (let i = 0; i < world.chambers.length; i++) {
      for (let j = i + 1; j < world.chambers.length; j++) {
        const chA = world.chambers[i];
        const chB = world.chambers[j];
        const d = dist(chA.x, chA.y, chB.x, chB.y);
        if (d < 32 || d > 58) continue;
        const ang = Math.atan2(chB.y - chA.y, chB.x - chA.x);
        if (Math.abs(Math.sin(ang)) > 0.72) continue;

        const path = this._findNodePath(world, `node_${chA.id}`, `node_${chB.id}`);
        let pathDist = Infinity;
        if (path && path.length > 1) {
          pathDist = 0;
          for (let k = 0; k < path.length - 1; k++) {
            const na = byId.get(path[k]);
            const nb = byId.get(path[k + 1]);
            if (na && nb) pathDist += dist(na.x, na.y, nb.x, nb.y);
          }
        }
        if (pathDist <= d * 2.1) continue;

        const sx = chA.x + Math.cos(ang) * (chA.rx - 1);
        const sy = chA.y + Math.sin(ang) * (chA.ry - 0.5);
        const ex = chB.x - Math.cos(ang) * (chB.rx - 1);
        const ey = chB.y - Math.sin(ang) * (chB.ry - 0.5);
        const startSoil = world.getSoilMM(sx, sy);
        if (startSoil === SOIL.STONE || startSoil === SOIL.GRAVEL) continue;
        const dx = (sx - chA.x) / Math.max(1, chA.rx);
        const dy = (sy - chA.y) / Math.max(1, chA.ry);
        if (dx * dx + dy * dy > 1.0 && !world.hasClearLine(chA.x, chA.y, sx, sy)) continue;

        let clear = true;
        for (const t of [0.15, 0.30, 0.45, 0.60, 0.75, 0.85]) {
          const px = sx + (ex - sx) * t;
          const py = sy + (ey - sy) * t;
          if (
            px < 18 ||
            px > WORLD.WIDTH_MM - 18 ||
            py < world.getNaturalSurfaceYMM(px) + 14 ||
            py > WORLD.HEIGHT_MM - 20
          ) {
            clear = false;
            break;
          }
          const s = world.getSoilMM(px, py);
          if (s === SOIL.STONE || s === SOIL.GRAVEL) {
            clear = false;
            break;
          }
        }
        if (!clear) continue;
        const midX = (sx + ex) * 0.5;
        const midY = (sy + ey) * 0.5;
        if (!world.isAreaClearOfTunnels(midX, midY, 7.5)) continue;

        const ratio = Number.isFinite(pathDist) ? pathDist / d : 4.0;
        const score = ratio - d * 0.02 + rng.range(0, 0.25);
        if (score > bestScore) {
          bestScore = score;
          best = { chA, chB, sx, sy, ang, d };
        }
      }
    }
    if (!best) return false;
    const { chA, chB, sx, sy, ang, d } = best;
    const parentId =
      world.shaftNodes.find((n) => n.id === `node_${chA.id}`)?.id || world.shaftNodes[0]?.id;
    this.digTips.push({
      id: this._nextTipId++,
      mode: 'tunnel',
      isEntranceShaft: false,
      isConnector: true,
      goalChamberId: chB.id,
      goalX: chB.x,
      goalY: chB.y,
      x: sx,
      y: sy,
      angle: ang,
      dugSteps: 0,
      branchLenMM: 0,
      targetLenMM: Math.max(16, d - chA.rx - chB.rx + 10),
      makeChamber: false,
      chamberDone: false,
      parentNodeId: parentId,
      lastNodeX: chA.x,
      lastNodeY: chA.y,
    });
    return true;
  }

  _excavateAtTip(world, tip, rng, wallMs, biteX = null, biteY = null) {
    // Grain-by-grain chamber excavation mode
    if (tip.mode === 'chamber') {
      const rx = tip.chamberRx || 14;
      const ry = tip.chamberRy || 6;
      const res = world.excavateChamberPellet(
        tip.x,
        tip.y,
        rx,
        ry,
        BIO.EXCAVATE_CHAMBER_CELLS,
        biteX ?? tip.x,
        biteY ?? tip.y
      );
      if (!res || res.remaining <= 8) {
        if (tip.enlargeChamberId) {
          const ch = world.chambers.find((c) => c.id === tip.enlargeChamberId);
          if (ch) {
            ch.rx = rx;
            ch.ry = ry;
            ch.floorY = world.getChamberFloorYMM(ch, ch.x);
            world._paintFieldDisk(world.pheromoneHome, ch.x, ch.y, rx + 2, 0.55);
            world.recountOpenCells();
            this.logEvent('excavation', `Workers enlarged their ${ch.type} chamber.`, wallMs);
          }
          this.digTips = this.digTips.filter((t) => t.id !== tip.id);
          return res;
        }
        if (world.chambers.length >= BIO.MAX_CHAMBERS) {
          this.digTips = this.digTips.filter((t) => t.id !== tip.id);
          return res;
        }
        const type = tip.chamberType || this._chooseChamberType(world, tip.x, tip.y, rng);
        const id = `ch_${world.chambers.length + 1}`;
        const ch = { id, type, x: tip.x, y: tip.y, rx, ry, floorY: tip.y + ry * 0.58 };
        ch.floorY = world.getChamberFloorYMM(ch, ch.x);
        world.chambers.push(ch);
        this._reconcileChamberRoles(world);
        world._paintFieldDisk(world.pheromoneHome, ch.x, ch.y, rx + 2, 0.55);
        world.recountOpenCells();

        const nodeId = `node_${ch.id}`;
        let parentId = tip.parentNodeId;
        const parentNode = world.shaftNodes.find((n) => n.id === parentId);
        if (!parentNode || world.isSolidMM(parentNode.x, parentNode.y) || !world.hasClearLine(parentNode.x, parentNode.y, ch.x, ch.y + ch.ry * 0.2)) {
          let bestParent = null;
          let bestD = Infinity;
          for (const cand of world.shaftNodes) {
            if (world.isSolidMM(cand.x, cand.y)) continue;
            if (!world.hasClearLine(cand.x, cand.y, ch.x, ch.y + ch.ry * 0.2)) continue;
            const d = dist(cand.x, cand.y, ch.x, ch.y + ch.ry * 0.2);
            if (d < bestD) { bestD = d; bestParent = cand; }
          }
          parentId = bestParent ? bestParent.id : tip.parentNodeId;
        }
        world.shaftNodes.push({
          id: nodeId,
          x: ch.x,
          y: ch.y + ch.ry * 0.2,
          parentId,
        });
        this.logEvent('excavation', `Workers finished excavating a new ${type} chamber.`, wallMs);
        tip.chamberDone = true;
        this.digTips = this.digTips.filter((t) => t.id !== tip.id);

        // Spawn a fresh angled exploratory branch from the completed chamber if clear of rock and under cap
        if (
          world.getSubterraneanOpenCells() < this._getTargetOpenCells() &&
          this.digTips.length < this._getDesiredActiveDigTips() &&
          world.chambers.length + this._countPendingNewChamberTips() < BIO.MAX_CHAMBERS
        ) {
          this._spawnChamberBranch(world, ch, nodeId, rng);
        }
      }
      return res;
    }

    const finalizeConnector = () => {
      if (!world.isSolidMM(tip.x, tip.y) && dist(tip.x, tip.y, tip.lastNodeX, tip.lastNodeY) >= 3) {
        let anchorParent = world.shaftNodes.find((n) => n.id === tip.parentNodeId);
        if (!anchorParent || world.isSolidMM(anchorParent.x, anchorParent.y) || !world.hasClearLine(anchorParent.x, anchorParent.y, tip.x, tip.y)) {
          let bestParent = null;
          let bestD = Infinity;
          for (const cand of world.shaftNodes) {
            if (world.isSolidMM(cand.x, cand.y)) continue;
            if (!world.hasClearLine(cand.x, cand.y, tip.x, tip.y)) continue;
            const d = dist(cand.x, cand.y, tip.x, tip.y);
            if (d < bestD) { bestD = d; bestParent = cand; }
          }
          anchorParent = bestParent;
        }
        if (anchorParent) {
          world.shaftNodes.push({
            id: `dig_${tip.id}_end`,
            x: tip.x,
            y: tip.y,
            parentId: anchorParent.id,
          });
        }
      }
      this.logEvent('excavation', 'Workers finished excavating a connecting gallery between chambers.', wallMs);
      this.digTips = this.digTips.filter((t) => t.id !== tip.id);
    };

    // Tunnel excavation mode
    if (tip.isEntranceShaft) {
      const natSurf = world.getNaturalSurfaceYMM(tip.x);
      tip.angle = clamp(tip.angle, Math.PI * 0.34, Math.PI * 0.66);
      if (tip.y > natSurf + 24) {
        tip.isEntranceShaft = false;
      }
    }

    if (!this._isSegmentClearOfHardRock(world, tip.x, tip.y, tip.angle, 4.5, tip.isEntranceShaft)) {
      const turned = this._steerTipAroundObstacle(world, tip, rng);
      if (!turned) {
        this.digTips = this.digTips.filter((t) => t.id !== tip.id);
        return null;
      }
    }

    const pelletX = tip.x + Math.cos(tip.angle) * 1.4;
    const pelletY = tip.y + Math.sin(tip.angle) * 1.4;
    const pellet = world.excavatePellet(
      pelletX,
      pelletY,
      8.0,
      BIO.EXCAVATE_TUNNEL_CELLS,
      biteX ?? pelletX,
      biteY ?? pelletY
    );
    if (!pellet) {
      if (
        tip.isConnector &&
        dist(tip.x, tip.y, tip.goalX, tip.goalY) <= 18 &&
        world.hasClearLine(tip.x, tip.y, tip.goalX, tip.goalY)
      ) {
        finalizeConnector();
        return null;
      }
      const nextX = tip.x + Math.cos(tip.angle) * 1.1;
      const nextY = tip.y + Math.sin(tip.angle) * 1.1;
      if (world.getSoilMM(nextX, nextY) === SOIL.AIR) {
        tip.x = nextX;
        tip.y = nextY;
        tip.dugSteps++;
        if (tip.dugSteps > 6) {
          this.digTips = this.digTips.filter((t) => t.id !== tip.id);
        }
      } else if (!this._steerTipAroundObstacle(world, tip, rng)) {
        this.digTips = this.digTips.filter((t) => t.id !== tip.id);
      }
      return null;
    }

    // Only advance the tunnel face once the full 7.2 mm width cross-section is cleared
    if (pellet.remaining <= 10) {
      const stepMM = 0.95;
      const nextX = tip.x + Math.cos(tip.angle) * stepMM;
      const nextY = tip.y + Math.sin(tip.angle) * stepMM;
      if (world.getSoilMM(nextX, nextY) !== SOIL.AIR) {
        const turned = this._steerTipAroundObstacle(world, tip, rng);
        if (!turned) {
          this.digTips = this.digTips.filter((t) => t.id !== tip.id);
        }
        return pellet;
      }
      tip.x = nextX;
      tip.y = nextY;
      tip.branchLenMM += stepMM;
      if (tip.isConnector) {
        const aim = Math.atan2(tip.goalY - tip.y, tip.goalX - tip.x);
        tip.angle = wrapAngle(tip.angle + clamp(angleDiff(tip.angle, aim), -0.14, 0.14) + rng.range(-0.03, 0.03));
      } else {
        tip.angle += rng.range(-0.07, 0.07);
        if (!tip.isEntranceShaft && Math.sin(tip.angle) < -0.35) {
          tip.angle += Math.cos(tip.angle) >= 0 ? 0.14 : -0.14;
        }
      }
      tip.dugSteps = 0;

      // Record navigation node every ~9 mm so workers & queen traverse newly carved tunnels cleanly
      if (dist(tip.x, tip.y, tip.lastNodeX, tip.lastNodeY) >= 9 && !world.isSolidMM(tip.x, tip.y)) {
        let anchorParent = world.shaftNodes.find((n) => n.id === tip.parentNodeId);
        if (!anchorParent || world.isSolidMM(anchorParent.x, anchorParent.y) || !world.hasClearLine(anchorParent.x, anchorParent.y, tip.x, tip.y)) {
          let bestParent = null;
          let bestD = Infinity;
          for (const cand of world.shaftNodes) {
            if (world.isSolidMM(cand.x, cand.y)) continue;
            if (!world.hasClearLine(cand.x, cand.y, tip.x, tip.y)) continue;
            const d = dist(cand.x, cand.y, tip.x, tip.y);
            if (d < bestD) { bestD = d; bestParent = cand; }
          }
          anchorParent = bestParent;
        }
        if (anchorParent) {
          const nodeId = `dig_${tip.id}_${Math.round(tip.branchLenMM)}`;
          world.shaftNodes.push({
            id: nodeId,
            x: tip.x,
            y: tip.y,
            parentId: anchorParent.id,
          });
          tip.parentNodeId = nodeId;
          tip.lastNodeX = tip.x;
          tip.lastNodeY = tip.y;

          // Spawn an upper side-branch granary tunnel off the founding shaft (try both sides, retry deeper if rock-blocked)
          if (
            tip.branchLenMM >= 24 &&
            !tip.sideGranarySpawned &&
            tip.chamberType === 'royal' &&
            !world.chambers.some((c) => c.type === 'granary') &&
            !this.digTips.some((t) => t.chamberType === 'granary')
          ) {
            const sides = rng.chance(0.5) ? [-1, 1] : [1, -1];
            const tilts = [0.12, 0.28, -0.06];
            const granTargetLen = rng.range(24, 30);
            let chosenAng = null;
            for (const side of sides) {
              for (const tilt of tilts) {
                const candAng = side > 0 ? tilt : Math.PI - tilt;
                if (this._isBranchPlanClear(world, tip.x, tip.y, candAng, granTargetLen)) {
                  chosenAng = candAng;
                  break;
                }
              }
              if (chosenAng !== null) break;
            }
            if (chosenAng === null) {
              for (const side of sides) {
                for (const tilt of tilts) {
                  const candAng = side > 0 ? tilt : Math.PI - tilt;
                  if (this._isSegmentClearOfHardRock(world, tip.x, tip.y, candAng, 6.5, false)) {
                    chosenAng = candAng;
                    break;
                  }
                }
                if (chosenAng !== null) break;
              }
            }
            if (chosenAng !== null) {
              tip.sideGranarySpawned = true;
              this.digTips.push({
                id: this._nextTipId++,
                mode: 'tunnel',
                isEntranceShaft: false,
                x: tip.x,
                y: tip.y,
                angle: chosenAng,
                dugSteps: 0,
                branchLenMM: 0,
                targetLenMM: granTargetLen,
                chamberType: 'granary',
                chamberRx: 13.5,
                chamberRy: 5.4,
                makeChamber: true,
                chamberDone: false,
                parentNodeId: nodeId,
                lastNodeX: tip.x,
                lastNodeY: tip.y,
              });
            }
          }
        }
      }

      if (tip.isConnector) {
        if (
          (dist(tip.x, tip.y, tip.goalX, tip.goalY) <= 16 &&
            world.hasClearLine(tip.x, tip.y, tip.goalX, tip.goalY)) ||
          tip.branchLenMM >= tip.targetLenMM + 12
        ) {
          finalizeConnector();
          return pellet;
        }
      }

      // Transition into grain-by-grain chamber excavation when tunnel reaches target length
      if (tip.makeChamber && !tip.chamberDone && tip.branchLenMM >= tip.targetLenMM) {
        if (
          world.chambers.length < BIO.MAX_CHAMBERS &&
          world.isAreaClearOfTunnels(tip.x, tip.y, 11.0, tip.lastNodeX, tip.lastNodeY, tip.angle)
        ) {
          tip.mode = 'chamber';
          tip.chamberRx = tip.chamberRx || rng.range(12, 16);
          tip.chamberRy = tip.chamberRy || rng.range(5.2, 6.6);
          tip.chamberType = tip.chamberType || this._chooseChamberType(world, tip.x, tip.y, rng);
        } else if (world.chambers.length === 0) {
          // Still grant a small founding chamber if none exists yet
          tip.mode = 'chamber';
          tip.chamberRx = 13.5;
          tip.chamberRy = 5.6;
          tip.chamberType = 'royal';
        } else {
          tip.makeChamber = false;
          this.digTips = this.digTips.filter((t) => t.id !== tip.id);
        }
      }
    }

    return pellet;
  }

  _steerTipAroundObstacle(world, tip, rng) {
    const offsets = [0.45, -0.45, 0.85, -0.85, 1.25, -1.25, 1.65, -1.65];
    for (const off of offsets) {
      const a = tip.angle + off;
      if (!this._isSegmentClearOfHardRock(world, tip.x, tip.y, a, 6.5, tip.isEntranceShaft)) continue;
      let hasDiggable = false;
      for (const d of [2.0, 3.5, 5.0, 6.5]) {
        const nx = tip.x + Math.cos(a) * d;
        const ny = tip.y + Math.sin(a) * d;
        const s = world.getSoilMM(nx, ny);
        if (s === SOIL.SAND || s === SOIL.LOAM || s === SOIL.CLAY || s === SOIL.SPOIL) {
          hasDiggable = true;
          break;
        }
      }
      if (hasDiggable) {
        tip.angle = a + rng.range(-0.08, 0.08);
        return true;
      }
    }
    return false;
  }

  _maintainDigTips(world, rng) {
    const targetOpen = this._getTargetOpenCells();
    if (world.getSubterraneanOpenCells() >= targetOpen) return;

    if (world.chambers.length === 0) {
      if (this.digTips.length === 0) {
        const deepest = this._deepestNode(world);
        if (deepest) {
          this.digTips.push({
            id: this._nextTipId++,
            mode: 'tunnel',
            isEntranceShaft: deepest.y < world.getNaturalSurfaceYMM(deepest.x) + 22,
            x: deepest.x,
            y: deepest.y + 1.0,
            angle: Math.PI * 0.5 + rng.range(-0.2, 0.2),
            dugSteps: 0,
            branchLenMM: 0,
            targetLenMM: rng.range(36, 50),
            chamberType: 'royal',
            chamberRx: 14.5,
            chamberRy: 6.0,
            makeChamber: true,
            chamberDone: false,
            sideGranarySpawned: false,
            parentNodeId: deepest.id,
            lastNodeX: deepest.x,
            lastNodeY: deepest.y,
          });
        }
      }
      return;
    }

    const desiredTips = this._getDesiredActiveDigTips();
    const living = this._countLivingAnts();
    while (this.digTips.length < desiredTips) {
      const canNewChamber =
        world.chambers.length + this._countPendingNewChamberTips() < BIO.MAX_CHAMBERS;
      let spawned = false;
      if (canNewChamber) {
        const needsFirstGranary =
          !world.chambers.some((c) => c.type === 'granary') &&
          !this.digTips.some((t) => t.chamberType === 'granary');
        if (needsFirstGranary) {
          spawned = this._spawnUpperGranaryBranch(world, rng);
        }
        if (
          !spawned &&
          world.chambers.length >= 3 &&
          living >= 28 &&
          (this.digTips.length > 0 || world.chambers.length >= 4) &&
          rng.chance(0.22)
        ) {
          spawned = this._spawnChamberEnlargement(world, rng);
        } else if (!spawned && world.chambers.length >= 5 && living >= 45 && rng.chance(0.15)) {
          spawned = this._spawnConnectingTunnel(world, rng);
        }
        if (!spawned) {
          const shuffled = [...world.chambers];
          for (let i = shuffled.length - 1; i > 0; i--) {
            const j = rng.int(0, i);
            const tmp = shuffled[i];
            shuffled[i] = shuffled[j];
            shuffled[j] = tmp;
          }
          for (const ch of shuffled) {
            const nodeId = `node_${ch.id}`;
            const parentId =
              world.shaftNodes.find((n) => n.id === nodeId)?.id || world.shaftNodes[0]?.id;
            if (this._spawnChamberBranch(world, ch, parentId, rng)) {
              spawned = true;
              break;
            }
          }
        }
        if (!spawned) spawned = this._spawnNodeBranch(world, rng);
        if (!spawned) spawned = this._spawnChamberEnlargement(world, rng);
        if (!spawned) spawned = this._spawnConnectingTunnel(world, rng);
      } else {
        spawned = this._spawnChamberEnlargement(world, rng);
        if (!spawned) spawned = this._spawnConnectingTunnel(world, rng);
      }
      if (!spawned) break;
    }
  }

  _startPivotTurn(ant, toAngle, world, rng = null, opts = {}) {
    const isQueen = ant.caste === CASTE.QUEEN;
    const fromA = wrapAngle(ant.angle);
    const toA = wrapAngle(toAngle);
    const fromFacingLeft = Boolean(ant.facingLeft);
    let toFacingLeft;
    if (opts.toFacingLeft !== undefined) {
      toFacingLeft = Boolean(opts.toFacingLeft);
    } else if (Math.abs(Math.cos(toA)) > 0.25) {
      toFacingLeft = Math.cos(toA) < 0;
    } else {
      toFacingLeft = !fromFacingLeft;
    }
    if (toFacingLeft === fromFacingLeft) {
      return false;
    }

    const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
    const sf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
    const onSurface = Boolean(world && sf === 0 && ant.y <= world.getSurfaceYMM(ant.x) + 2.2);
    const headReach = isQueen ? 2.8 : 1.35;
    const dish = world?.waterDish || null;
    const dishHalfW = dish ? dish.widthMM * 0.5 : 0;
    const onDishRimNow =
      dish &&
      Math.abs(ant.x - dish.x) <= dishHalfW + 0.5 &&
      Math.abs(ant.y - (world.getWaterDishRimYMM() - clearance)) < 1.2;

    const probeClearDist = (dirX, dirY, maxDist, surfMode) => {
      if (!world) return maxDist;
      const step = 0.35;
      let lastClear = 0;
      for (let d = step; d <= maxDist + 1e-6; d += step) {
        const px = ant.x + dirX * d;
        const py = surfMode ? world.getSmoothWalkSurfaceYMM(px) - clearance : ant.y + dirY * d;
        if (px < WORLD.WALL_MARGIN_MM + 1.2 || px > WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 1.2) break;
        if (py < 4 || py > WORLD.HEIGHT_MM - 4) break;
        if (world.isSolidMM(px, py)) break;
        if (
          surfMode &&
          dish &&
          !onDishRimNow &&
          Math.abs(px - dish.x) <= dishHalfW + 0.6 &&
          py > world.getWaterDishRimYMM() - clearance + 0.4
        ) {
          break;
        }
        lastClear = d;
      }
      return lastClear;
    };

    const curZ = ant.z ?? 0;
    let turnDir;
    let turnRadius;
    let turnFwdRadius;
    let startZ = curZ;
    let endZ = curZ;
    let arcScale;

    let arcLen;
    let chosenDHeading = Math.PI;
    if (sf === 0) {
      // Choose turnDir (-1 swings head toward +Z viewer; +1 swings head toward -Z back wall)
      const zEndLim = isQueen ? 2.95 : 3.65;
      const desiredR = isQueen ? (curZ > 1.0 ? 2.15 : 1.95) : 2.00;
      if (Number.isFinite(opts.targetZ) && Math.abs(opts.targetZ - curZ) >= 2.0) {
        turnDir = opts.targetZ > curZ ? -1 : 1;
        const zDir = -turnDir;
        const availZ = zDir > 0 ? Math.max(0, zEndLim - curZ) : Math.max(0, curZ + zEndLim);
        const wantR = Math.abs(opts.targetZ - curZ) * 0.5;
        turnRadius = clamp(Math.min(availZ * 0.5, wantR), isQueen ? 1.35 : 1.30, desiredR);
      } else {
        if (curZ > 0.6) {
          turnDir = 1;
        } else if (curZ < -0.6) {
          turnDir = -1;
        } else {
          turnDir = rng
            ? rng.chance(0.65)
              ? -1
              : 1
            : Math.abs(Math.floor(ant.id * 7 + ant.x * 3 + ant.y * 5)) % 3 === 0
            ? 1
            : -1;
        }
        const zDir = -turnDir;
        const availZ = zDir > 0 ? Math.max(0, zEndLim - curZ) : Math.max(0, curZ + zEndLim);
        turnRadius = clamp(availZ * 0.5, isQueen ? 1.35 : 1.30, desiredR);
      }
      const zDir = -turnDir;
      if (world) {
        const rawAhead = probeClearDist(Math.cos(fromA), Math.sin(fromA), turnRadius + headReach, onSurface);
        const clearAhead = Math.max(0, rawAhead - headReach);
        turnFwdRadius = clamp(clearAhead, 0.55, turnRadius);
      } else {
        turnFwdRadius = turnRadius;
      }
      endZ = clamp(curZ + zDir * 2 * turnRadius, -zEndLim, zEndLim);
      arcScale = clamp(turnFwdRadius / Math.max(0.5, turnRadius), 0.35, 1.0);
      arcLen = Math.PI * 0.5 * (turnRadius + turnFwdRadius);
    } else {
      // Glass-plane turn: derive exact heading sweep matching ant-3d.js (heading(u) = simRoll(u) - sf * yaw(u))
      const fromRoll = fromFacingLeft ? wrapAngle(fromA - Math.PI) : fromA;
      const toRoll = toFacingLeft ? wrapAngle(toA - Math.PI) : toA;
      const dRoll = angleDiff(fromRoll, toRoll);
      const midRoll = wrapAngle(fromRoll + dRoll * 0.5);
      const evalCand = (candSign) => {
        const dYaw = (fromFacingLeft ? -1 : 1) * candSign * Math.PI;
        const dHeading = dRoll - sf * dYaw;
        const midHeading = midRoll - sf * (candSign * Math.PI * 0.5);
        const clearMid = probeClearDist(Math.cos(midHeading), Math.sin(midHeading), 3.4, false);
        let gasterBlocked = 0;
        if (world) {
          const probeR = clamp(clearMid * 0.5, 0.55, isQueen ? 1.75 : 1.65);
          for (const tp of [0.25, 0.5, 0.75, 0.85]) {
            const probeAnt = {
              ...ant,
              turnProgress: tp,
              turnFromAngle: fromA,
              turnToAngle: toA,
              turnFromFacingLeft: fromFacingLeft,
              turnToFacingLeft: toFacingLeft,
              turnDir: candSign,
              turnSurfacePlane: sf,
              surfacePlane: sf,
              turnRadius: probeR,
              gasterPitch: undefined,
              gasterYaw: undefined,
            };
            if (isAntGasterSoilBlocked(probeAnt, world)) gasterBlocked++;
          }
        }
        return { candSign, dHeading, clearMid, gasterBlocked };
      };
      const candPos = evalCand(1);
      const candNeg = evalCand(-1);
      let chosen;
      if (candPos.gasterBlocked !== candNeg.gasterBlocked) {
        chosen = candPos.gasterBlocked < candNeg.gasterBlocked ? candPos : candNeg;
      } else if (
        Math.abs(candPos.dHeading) + 0.35 < Math.abs(candNeg.dHeading) &&
        (candPos.clearMid >= 1.2 || candPos.clearMid >= candNeg.clearMid - 0.5)
      ) {
        chosen = candPos;
      } else if (
        Math.abs(candNeg.dHeading) + 0.35 < Math.abs(candPos.dHeading) &&
        (candNeg.clearMid >= 1.2 || candNeg.clearMid >= candPos.clearMid - 0.5)
      ) {
        chosen = candNeg;
      } else {
        chosen = candPos.clearMid >= candNeg.clearMid ? candPos : candNeg;
      }
      turnDir = chosen.candSign;
      chosenDHeading = chosen.dHeading;
      turnRadius = clamp(chosen.clearMid * 0.5, 0.55, isQueen ? 1.75 : 1.65);
      if (world) {
        const rawAhead = probeClearDist(Math.cos(fromA), Math.sin(fromA), turnRadius + headReach, false);
        const clearAhead = Math.max(0, rawAhead - headReach);
        turnFwdRadius = clamp(clearAhead, 0.55, turnRadius);
      } else {
        turnFwdRadius = turnRadius;
      }
      arcScale = clamp(turnFwdRadius / Math.max(0.5, turnRadius), 0.35, 1.0);
      arcLen = Math.max(Math.abs(chosenDHeading), 0.7) * 0.5 * (turnRadius + turnFwdRadius);
    }

    let curveSpeed = isQueen ? 1.85 : ant.carrying !== CARRY.NONE ? 3.5 : 4.5;
    if (!isQueen && (ant.alarmTimer || 0) > 0.1) curveSpeed *= 1.25;
    const minWorkerDur = sf !== 0 && Math.abs(chosenDHeading) < 2.2 ? 0.78 : 0.82;
    let duration = clamp(arcLen / curveSpeed, isQueen ? 1.45 : minWorkerDur, isQueen ? 3.20 : 1.55);
    if (rng) {
      const minWorkerRng = sf !== 0 && Math.abs(chosenDHeading) < 2.2 ? 0.78 : 0.80;
      duration = clamp(duration * rng.range(0.93, 1.07), isQueen ? 1.45 : minWorkerRng, isQueen ? 3.30 : 1.65);
    }

    ant.turnProgress = 0;
    ant.turnDuration = duration;
    ant.turnFromAngle = fromA;
    ant.turnToAngle = toA;
    ant.turnFromFacingLeft = fromFacingLeft;
    ant.turnToFacingLeft = toFacingLeft;
    ant.turnFlipped = false;
    ant.turnDir = turnDir;
    ant.turnArcScale = arcScale;
    ant.turnRadius = turnRadius;
    ant.turnFwdRadius = turnFwdRadius;
    ant.turnOnSurface = onSurface;
    ant.turnSurfacePlane = sf;
    ant._turnStallSec = 0;
    ant.turnStartZ = startZ;
    ant.turnEndZ = endZ;
    ant.speed = Math.min(Math.max(ant.speed || 0, curveSpeed * 0.7), curveSpeed);
    const nowC = ant._loopClock || 0;
    const recent = (ant._loopTurnTimes || []).filter((t) => nowC - t <= 12);
    recent.push(nowC);
    ant._loopTurnTimes = recent;
    return true;
  }

  _stepPivotTurn(ant, moveDt, world = null, solidObjects = null) {
    const isQueen = ant.caste === CASTE.QUEEN;
    const prevTp = clamp(ant.turnProgress, 0, 1);
    const fullStepTp = moveDt / (ant.turnDuration || (isQueen ? 1.55 : 0.92));
    const fromA = wrapAngle(ant.turnFromAngle ?? ant.angle);
    const toA = wrapAngle(ant.turnToAngle ?? wrapAngle(fromA + Math.PI));
    const savedArcScale = clamp(ant.turnArcScale ?? 1.0, 0.35, 1.0);
    const sf = ant.turnSurfacePlane === 1 || ant.turnSurfacePlane === -1 ? ant.turnSurfacePlane : 0;
    const halfW = (isQueen ? 4.45 : 2.75) * 0.44;
    const oldX = ant.x;
    const oldY = ant.y;
    const oldZ = ant.z ?? 0;

    const computeTurnStep = (stepTp, arcScale) => {
      const nextTp = clamp(prevTp + stepTp, 0, 1);
      const uPrev = turnEase(prevTp);
      const uNext = turnEase(nextTp);
      const thetaPrev = Math.PI * uPrev;
      const thetaNext = Math.PI * uNext;
      const dTheta = thetaNext - thetaPrev;
      const rLat = Math.max(0.45, ant.turnRadius ?? (isQueen ? 2.1 : 1.9));
      const rFwd = Math.max(0.40, ant.turnFwdRadius ?? rLat) * (ant.turnFwdRadius !== undefined ? 1.0 : arcScale);
      const dLat = rLat * ((1 - Math.cos(thetaNext)) - (1 - Math.cos(thetaPrev)));
      let dx;
      let dy;
      let dz = 0;
      let outerArc;
      if (sf === 0) {
        const zDir = ant.turnDir === 1 ? -1 : 1;
        const zLim = isQueen ? QUEEN_Z_LIMIT : 3.8;
        dz = zDir * dLat;
        const mid = Math.PI * 0.5;
        const dFwd1 = thetaPrev < mid ? rFwd * (Math.sin(Math.min(thetaNext, mid)) - Math.sin(thetaPrev)) : 0;
        const dFwd2 = thetaNext > mid ? rFwd * (Math.sin(Math.max(thetaPrev, mid)) - Math.sin(thetaNext)) : 0;
        dx = Math.cos(fromA) * dFwd1 + Math.cos(toA) * dFwd2;
        dy = ant.turnOnSurface ? 0 : Math.sin(fromA) * dFwd1 + Math.sin(toA) * dFwd2;
        if (!ant.turnOnSurface && isQueen && world && dy < 0) {
          const floorHere = world.findFloorYMM(oldX, oldY, 2.5);
          if (floorHere !== null) {
            const minAllowedY = floorHere - QUEEN_FOOT_MM - 0.35;
            if (oldY + dy < minAllowedY) {
              dy = Math.max(dy, minAllowedY - oldY);
              if (oldY >= minAllowedY && dy < 0) dy = 0;
            }
          }
        }
        outerArc = (Math.max(rLat, rFwd) + halfW) * Math.max(0, dTheta);
        return { nextTp, dx, dy, dz, zLim, outerArc };
      }
      const fromFl = typeof ant.turnFromFacingLeft === 'boolean' ? ant.turnFromFacingLeft : Boolean(ant.facingLeft);
      const toFl = typeof ant.turnToFacingLeft === 'boolean' ? ant.turnToFacingLeft : !fromFl;
      const fromRoll = fromFl ? wrapAngle(fromA - Math.PI) : fromA;
      const toRoll = toFl ? wrapAngle(toA - Math.PI) : toA;
      const dRoll = angleDiff(fromRoll, toRoll);
      const turnSign = ant.turnDir === 1 ? 1 : -1;
      const yawStart = fromFl ? turnSign * Math.PI : 0;
      const yawEnd = fromFl ? 0 : turnSign * Math.PI;
      const dYaw = yawEnd - yawStart;
      const uMid = 0.5 * (uPrev + uNext);
      const midRoll = wrapAngle(fromRoll + dRoll * uMid);
      const yawMid = yawStart + dYaw * uMid;
      const heading = midRoll - sf * yawMid;
      const dHeadingAbs = Math.abs((dRoll - sf * dYaw) * (uNext - uPrev));
      const rGlass = 0.5 * (rLat + rFwd);
      const ds = rGlass * dHeadingAbs;
      dx = Math.cos(heading) * ds;
      dy = Math.sin(heading) * ds;
      outerArc = (rGlass + halfW) * dHeadingAbs;
      return { nextTp, dx, dy, dz: 0, zLim: 4.4, outerArc };
    };

    const startSpheres = getAntBodySpheres(ant, { x: oldX, y: oldY, z: oldZ });
    const nearObjs = [];
    const baseObjPen = new Map();
    if (solidObjects && solidObjects.length > 0) {
      for (const obj of solidObjects) {
        if (obj.climbable || obj.ref?.carriedBy === ant.id) continue;
        if (Math.abs(oldX - obj.x) > obj.rx + 6.8 || Math.abs(oldY - obj.y) > obj.ry + 6.5) continue;
        nearObjs.push(obj);
        let maxP = 0;
        for (const sp of startSpheres) {
          const h = sphereEllipsoidOverlap(sp, obj, 0);
          if (h && h.pen > maxP) maxP = h.pen;
        }
        if (maxP > 0) baseObjPen.set(obj, maxP);
      }
    }
    const nearAnts = [];
    const baseAntPen = new Map();
    for (const other of this.ants) {
      if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
      if (Math.abs(other.x - oldX) > 11.5 || Math.abs(other.y - oldY) > 9.5) continue;
      const oSpheres = getAntBodySpheres(other);
      nearAnts.push({ id: other.id, spheres: oSpheres });
      let maxP = 0;
      for (const sp of startSpheres) {
        for (const osp of oSpheres) {
          const h = sphereSphereOverlap(sp, osp, 0);
          if (h && h.pen > maxP) maxP = h.pen;
        }
      }
      if (maxP > 0) baseAntPen.set(other.id, maxP);
    }

    const isTurnPoseBlocked = (testTp, tx, ty, tz) => {
      const testSpheres = getAntBodySpheres({ ...ant, turnProgress: testTp }, { x: tx, y: ty, z: tz });
      for (const obj of nearObjs) {
        if ((baseObjPen.get(obj) || 0) > 0) continue;
        for (const sp of testSpheres) {
          const h = sphereEllipsoidOverlap(sp, obj, 0);
          if (h && h.pen > 0.01) return true;
        }
      }
      for (const other of nearAnts) {
        if ((baseAntPen.get(other.id) || 0) > 0) continue;
        for (const sp of testSpheres) {
          for (const osp of other.spheres) {
            const h = sphereSphereOverlap(sp, osp, 0);
            if (h && h.pen > 0.01) return true;
          }
        }
      }
      return false;
    };

    const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
    const dish = world?.waterDish || null;
    const dishHalfW = dish ? dish.widthMM * 0.5 : 0;
    const onDishRimNow =
      dish &&
      Math.abs(oldX - dish.x) <= dishHalfW + 0.5 &&
      Math.abs(oldY - (world.getWaterDishRimYMM() - clearance)) < 1.2;

    const tryMoveTurnXY = (stepDx, stepDy, nextTp = prevTp) => {
      const nx = clamp(oldX + stepDx, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
      let ny = clamp(oldY + stepDy, 4, WORLD.HEIGHT_MM - 4);
      if (ant.turnOnSurface && world) {
        const surfY = world.getSmoothWalkSurfaceYMM(nx) - clearance;
        ny = oldY + clamp(surfY - oldY, -5.5 * moveDt, 5.5 * moveDt);
        if (
          dish &&
          !onDishRimNow &&
          Math.abs(nx - dish.x) <= dishHalfW + 0.3 &&
          ny > world.getWaterDishRimYMM() - clearance + 0.4
        ) {
          return false;
        }
      }
      if (world) {
        if (world.isSolidMM(nx, ny)) return false;
        const turnTestAnt = {
          ...ant,
          x: nx,
          y: ny,
          turnProgress: nextTp,
          gasterPitch: 0,
          gasterYaw: undefined,
          _frameSync: undefined,
        };
        const pts = this.getAntSegmentPoints(turnTestAnt);
        if (world.isSolidMM(pts.headX, pts.headY) || this._isGasterSolid(pts, world)) {
          return false;
        }
        const turnHeadSp = getAntBodySpheres(turnTestAnt, { x: nx, y: ny, z: ant.z ?? 0 })[0];
        if (world.isSolidMM(turnHeadSp.x, turnHeadSp.y)) {
          return false;
        }
      }
      ant.x = nx;
      ant.y = ny;
      return true;
    };

    let chosen = computeTurnStep(fullStepTp, savedArcScale);
    ant.z = sf === 0 ? clamp(oldZ + chosen.dz, -chosen.zLim, chosen.zLim) : oldZ;
    if (!tryMoveTurnXY(chosen.dx, chosen.dy, chosen.nextTp)) {
      tryMoveTurnXY(chosen.dx * 0.5, chosen.dy * 0.5, chosen.nextTp);
    }

    if (isTurnPoseBlocked(chosen.nextTp, ant.x, ant.y, ant.z ?? 0)) {
      ant.turnArcScale = Math.max(0.35, savedArcScale * 0.75);
      ant.x = oldX;
      ant.y = oldY;
      ant.z = oldZ;
      chosen = computeTurnStep(fullStepTp, ant.turnArcScale);
      ant.z = sf === 0 ? clamp(oldZ + chosen.dz, -chosen.zLim, chosen.zLim) : oldZ;
      if (!tryMoveTurnXY(chosen.dx, chosen.dy, chosen.nextTp)) {
        tryMoveTurnXY(chosen.dx * 0.5, chosen.dy * 0.5, chosen.nextTp);
      }
      if (isTurnPoseBlocked(chosen.nextTp, ant.x, ant.y, ant.z ?? 0)) {
        ant.x = oldX;
        ant.y = oldY;
        ant.z = oldZ;
        chosen = computeTurnStep(Math.min(fullStepTp * 0.45, isQueen ? 0.018 : 0.045), ant.turnArcScale);
      }
    }

    ant.turnProgress = prevTp + (chosen.nextTp - prevTp);
    const outerArc = chosen.outerArc;

    const moved = Math.hypot(ant.x - oldX, ant.y - oldY, (ant.z ?? 0) - oldZ);
    ant.speed = Math.max(moved, chosen.outerArc * 0.5) / Math.max(moveDt, 0.001);
    const legRate = isQueen ? 3.0 : 4.8;
    ant.legPhase += outerArc * legRate;

    if (!ant.turnFlipped && ant.turnProgress >= 0.5) {
      const toA = wrapAngle(ant.turnToAngle ?? ant.angle);
      ant.angle = toA;
      ant.headAngle = toA;
      ant.gasterAngle = toA;
      ant.facingLeft = typeof ant.turnToFacingLeft === 'boolean' ? ant.turnToFacingLeft : !ant.facingLeft;
      ant.turnFlipped = true;
    }
    if (ant.turnProgress >= 1.0) {
      ant.turnProgress = -1;
      ant.turnFlipped = false;
      ant._turnStallSec = 0;
      ant.facingFlipCooldown = 0.6;
      ant._uTurnCooldown = 1.2;
      ant.speed = Math.min(ant.speed, isQueen ? 1.8 : 4.5);
    }
  }

  _moveAnt(ant, moveDt, world, rng, env = null, solidObjects = null) {
    ant._uTurnCooldown = Math.max(0, (ant._uTurnCooldown || 0) - moveDt);
    ant._pileStepOffTimer = Math.max(0, (ant._pileStepOffTimer || 0) - moveDt);
    ant._avoidZLockTimer = Math.max(0, (ant._avoidZLockTimer || 0) - moveDt);
    ant._glassAvoidTimer = Math.max(0, (ant._glassAvoidTimer || 0) - moveDt);
    ant._mouthPaneTimer = Math.max(0, (ant._mouthPaneTimer || 0) - moveDt);
    ant._wantGlassDetach = false;
    ant._yieldTimer = Math.max(0, (ant._yieldTimer || 0) - moveDt);
    ant._feelerActive = false;
    ant._yieldBumpAccum = Math.max(0, (ant._yieldBumpAccum || 0) - moveDt * 0.5);
    ant._senseHeadYawTarget = (ant._senseHeadYawTarget || 0) * Math.max(0, 1 - moveDt * 4.5);
    if (Math.abs(ant._senseHeadYawTarget) < 0.005) ant._senseHeadYawTarget = 0;
    ant.greetCooldown = Math.max(0, (ant.greetCooldown || 0) - moveDt);
    ant.groomCooldown = Math.max(0, (ant.groomCooldown || 0) - moveDt);
    ant.surfaceHoldTimer = Math.max(0, (ant.surfaceHoldTimer || 0) - moveDt);
    ant.facingFlipCooldown = Math.max(0, (ant.facingFlipCooldown || 0) - moveDt);
    if (
      (ant.state !== ANT_STATE.RETURN_FOOD && ant.state !== ANT_STATE.NURSE) ||
      ant.carrying !== CARRY.NONE
    ) {
      ant._approachQueenFeed = false;
      ant._approachQueenZ = null;
    }

    const getApproachQueenIgnoreId = () => {
      if (ant.caste === CASTE.QUEEN || !ant._approachQueenFeed) return null;
      const q = this.getQueen();
      if (!q || (q.surfacePlane || 0) !== 0) return null;
      const qDir = q.facingLeft ? -1 : 1;
      const frontProj = (ant.x - q.x) * qDir;
      if (frontProj >= 4.0 && dist(ant.x, ant.y, q.x, q.y) <= 13.0) {
        return q.id;
      }
      return null;
    };

    const isDarkMove = this._getEffectiveLight(env) < BIO.DIURNAL_NIGHT_LIGHT;
    const moverRestingNearbyDark =
      isDarkMove &&
      ant.state === ANT_STATE.REST &&
      ant.y > world.getSurfaceYMM(ant.x) + 1.5 &&
      Math.hypot((ant.targetX ?? ant.x) - ant.x, (ant.targetY ?? ant.y) - ant.y) < 12.0;

    const applyYieldCue = (cue) => {
      if (!cue || !cue.target) return;
      const tgt = cue.target;
      tgt._yieldTimer = Math.max(tgt._yieldTimer || 0, 0.55);
      if (cue.yieldDirZ !== 0) tgt._yieldDirZ = cue.yieldDirZ;
      if (cue.awayDirX) tgt._yieldAwayX = cue.awayDirX;
      if (cue.relocateRest && !moverRestingNearbyDark) {
        tgt._yieldBumpAccum = Math.min(3.0, (tgt._yieldBumpAccum || 0) + cue.bumpDt);
      }
    };
    const dampTravelDirZ = () => {
      if (ant._travelDirZ) {
        ant._travelDirZ *= Math.max(0, 1 - moveDt * 8.0);
        if (Math.abs(ant._travelDirZ) < 0.005) ant._travelDirZ = 0;
      }
    };
    if (ant.state === ANT_STATE.DEAD) {
      ant.speed = 0;
      ant.turnProgress = -1;
      ant.pauseTimer = 0;
      ant.pauseKind = 0;
      ant._travelDirZ = 0;
      return;
    }
    if (ant.turnProgress >= 0) {
      ant.pauseTimer = 0;
      ant.pauseKind = 0;
      ant._travelDirZ = 0;
      this._stepPivotTurn(ant, moveDt, world, solidObjects);
      this._stepLoopDetector(ant, moveDt, world, rng, dist(ant.x, ant.y, ant.targetX, ant.targetY));
      return;
    }
    if (
      ant.state === ANT_STATE.TROPHALLAXIS ||
      ant.state === ANT_STATE.EXCAVATE_DIG
    ) {
      ant.speed = 0;
      ant.pauseTimer = 0;
      ant.pauseKind = 0;
      dampTravelDirZ();
      return;
    }

    const isQueen = ant.caste === CASTE.QUEEN;
    const setFacing = (nextLeft) => {
      if (nextLeft === ant.facingLeft) return;
      if ((ant.facingFlipCooldown || 0) <= 0) {
        ant.facingLeft = nextLeft;
        ant.facingFlipCooldown = 1.2;
      }
    };

    // Active stop-and-go scan pause, brief nestmate greeting, or mid-patrol grooming
    if ((ant.pauseTimer || 0) > 0) {
      dampTravelDirZ();
      if ((ant.alarmTimer || 0) > 0.1) {
        ant.pauseTimer = 0;
        ant.pauseKind = 0;
      } else {
        ant.pauseTimer -= moveDt;
        ant.speed = Math.max(0, ant.speed - (isQueen ? 10 : 28) * moveDt);
        if (ant.pauseKind === 1) {
          const scan = Math.sin(ant.pauseTimer * 7.5 + ant.id * 1.7) * 0.36;
          const candHead = wrapAngle(ant.angle + clamp(scan, -0.55, 0.55));
          const pts = this.getAntHeadPoint(ant, ant.angle, candHead);
          if (!world.isSolidMM(pts.headX, pts.headY)) {
            ant.headAngle = candHead;
          }
        } else if (ant.pauseKind === 2 && ant._greetPartnerId != null) {
          const partner = this.ants.find((o) => o.id === ant._greetPartnerId && o.state !== ANT_STATE.DEAD);
          if (!partner || dist(ant.x, ant.y, partner.x, partner.y) > 8.0) {
            ant.pauseTimer = 0;
            ant.pauseKind = 0;
            ant._greetPartnerId = null;
          } else {
            this._aimHeadToward(ant, partner.x, partner.y, world, 0.52);
            if (!isQueen) {
              const cz = ant.z ?? 0;
              const candZ = clamp(cz + clamp((ant.targetZ ?? (partner.z ?? cz)) - cz, -1.4 * moveDt, 1.4 * moveDt), -3.2, 3.2);
              if (Math.abs(candZ - cz) > 1e-4 && !wouldAntOverlapAt(ant, ant.x, ant.y, candZ, solidObjects || this._stepSolidObjects, this.ants, getWaterDishBox(world))) {
                ant.z = candZ;
              }
            }
          }
        } else if (ant.pauseKind === 3) {
          const dirSign = ant.facingLeft ? -1 : 1;
          const candHead = wrapAngle(ant.angle + dirSign * 0.05);
          const pts = this.getAntHeadPoint(ant, ant.angle, candHead);
          if (!world.isSolidMM(pts.headX, pts.headY)) {
            ant.headAngle = candHead;
          }
        } else if (ant.pauseKind === 6) {
          if (ant._greetPartnerId != null) {
            const partner = this.ants.find((o) => o.id === ant._greetPartnerId && o.state !== ANT_STATE.DEAD);
            if (partner) {
              this._aimHeadToward(ant, partner.x, partner.y, world, 0.42);
              const cz = ant.z ?? 0;
              const candZ = clamp(cz + clamp((ant.targetZ ?? (partner.z ?? cz)) - cz, -1.4 * moveDt, 1.4 * moveDt), -3.2, 3.2);
              if (Math.abs(candZ - cz) > 1e-4 && !wouldAntOverlapAt(ant, ant.x, ant.y, candZ, solidObjects || this._stepSolidObjects, this.ants, getWaterDishBox(world))) {
                ant.z = candZ;
              }
            }
          } else if (ant._groomBroodId != null) {
            const br = this.brood.find((b) => b.id === ant._groomBroodId);
            if (br) {
              this._aimHeadToward(ant, br.x, br.y, world, 0.42);
            }
          }
        } else if (ant.pauseKind === 8 && ant._millSeedId != null) {
          const seed = this.food.find((f) => f.id === ant._millSeedId);
          if (seed) {
            this._aimHeadToward(ant, seed.x, seed.y, world, 0.48);
          }
        }
        // pauseKind 4 (pickup grasp), 5 (deposit put-down), and 7 (calmly being groomed): hold body still.
        if (ant.pauseTimer <= 0) {
          const prevKind = ant.pauseKind;
          ant.pauseTimer = 0;
          ant.pauseKind = 0;
          ant._greetPartnerId = null;
          ant._groomBroodId = null;
          if (!isQueen && prevKind !== 7) {
            if (prevKind === 3) {
              ant.groomCooldown = rng.range(20, 40);
            }
            ant.paceTarget = rng.range(0.55, 1.30);
            ant.paceTimer = rng.range(1.2, 3.0);
            ant.burstTimer =
              ant.state === ANT_STATE.FORAGE
                ? rng.range(1.6, 4.0)
                : rng.range(3.2, 6.5);
          }
        }
        return;
      }
    }

    // Current immediate goal (detour points first, then shaft waypoint, else final target)
    let gx = ant.targetX;
    let gy = ant.targetY;
    let usingDetour = false;
    if (ant.detourPoints && ant.detourPoints.length > 0) {
      const bodyClr = isQueen ? 1.3 : 1.0;
      while (
        ant.detourPoints.length > 1 &&
        dist(ant.x, ant.y, ant.detourPoints[1].x, ant.detourPoints[1].y) < 12 &&
        world.hasClearCorridor(ant.x, ant.y, ant.detourPoints[1].x, ant.detourPoints[1].y, bodyClr)
      ) {
        ant.detourPoints.shift();
      }
      const pt = ant.detourPoints[0];
      const dPt = dist(ant.x, ant.y, pt.x, pt.y);
      const antOnTopSurf = ant.y <= world.getSurfaceYMM(ant.x) + 2.0;
      const ptOnTopSurf = pt.y <= world.getSurfaceYMM(pt.x) + 1.5;
      const horizPopSurfDetour =
        antOnTopSurf &&
        ptOnTopSurf &&
        Math.abs(ant.x - pt.x) < (isQueen ? 1.2 : 1.1) &&
        Math.abs(ant.y - pt.y) < 3.5;
      const canPopDetour =
        dPt < (isQueen ? 0.95 : 1.1) ||
        horizPopSurfDetour ||
        (dPt < 2.2 &&
          (ant.detourPoints.length === 1 ||
            world.hasClearCorridor(ant.x, ant.y, ant.detourPoints[1].x, ant.detourPoints[1].y, bodyClr)));
      if (canPopDetour) {
        ant.detourPoints.shift();
      }
      if (ant.detourPoints.length > 0) {
        gx = ant.detourPoints[0].x;
        gy = ant.detourPoints[0].y;
        usingDetour = true;
      }
    }
    if (!usingDetour && ant.waypointIds && ant.waypointIds.length > 0) {
      const bodyClr = isQueen ? 1.3 : 1.0;
      while (ant.waypointIds.length > 1) {
        const second = world.shaftNodes.find((n) => n.id === ant.waypointIds[1]);
        if (
          second &&
          (second.id === 'surface_entry' || !world.isSolidMM(second.x, second.y)) &&
          dist(ant.x, ant.y, second.x, second.y) < 22 &&
          world.hasClearCorridor(ant.x, ant.y, second.x, second.y, bodyClr)
        ) {
          ant.waypointIds.shift();
        } else {
          break;
        }
      }
      const nextNode = world.shaftNodes.find((n) => n.id === ant.waypointIds[0]);
      const popRadius = ant.waypointIds.length > 1 ? 4.5 : 3.6;
      if (nextNode && (nextNode.id === 'surface_entry' || !world.isSolidMM(nextNode.x, nextNode.y))) {
        const dNode = dist(ant.x, ant.y, nextNode.x, nextNode.y);
        const followingNode =
          ant.waypointIds.length > 1 ? world.shaftNodes.find((n) => n.id === ant.waypointIds[1]) : null;
        const canPopNode =
          dNode < popRadius &&
          (ant.waypointIds.length === 1 ||
            dNode < 1.6 ||
            !followingNode ||
            followingNode.id === 'surface_entry' ||
            world.hasClearCorridor(ant.x, ant.y, followingNode.x, followingNode.y, bodyClr));
        if (canPopNode) {
          ant.waypointIds.shift();
          if (ant.waypointIds.length > 0) {
            const following = world.shaftNodes.find((n) => n.id === ant.waypointIds[0]);
            if (following && (following.id === 'surface_entry' || !world.isSolidMM(following.x, following.y))) {
              gx = following.x;
              gy = following.y;
            }
          }
        } else {
          gx = nextNode.x;
          gy = nextNode.y;
        }
      } else {
        this._setDestination(ant, ant.targetX, ant.targetY, world);
        if (ant.detourPoints && ant.detourPoints.length > 0) {
          gx = ant.detourPoints[0].x;
          gy = ant.detourPoints[0].y;
          usingDetour = true;
        } else if (ant.waypointIds && ant.waypointIds.length > 0) {
          const refreshed = world.shaftNodes.find((n) => n.id === ant.waypointIds[0]);
          if (refreshed) {
            gx = refreshed.x;
            gy = refreshed.y;
          }
        }
      }
    }

    const s = isQueen ? 4.45 : 2.75;
    const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
    const legRate = isQueen ? 3.0 : 4.8;
    const maxTurn = (isQueen ? 1.8 : 3.2) * moveDt;
    const surfaceHere = world.getSurfaceYMM(ant.x);
    const inOpenMouthHere =
      world.isOpenShaftMouthAt(ant.x) && ant.y > world.getNaturalSurfaceYMM(ant.x) + 0.35;
    const isSurfaceHere = !inOpenMouthHere && ant.y <= surfaceHere + 2.0;
    const reachingDigFaceStop =
      ant.state === ANT_STATE.EXCAVATE_SEEK &&
      ant.digTargetX !== null &&
      dist(ant.x, ant.y, ant.digTargetX, ant.digTargetY) < 6.0;
    const floorHere = !isSurfaceHere ? world.findFloorYMM(ant.x, ant.y, isQueen ? 16.0 : 9.0) : null;
    const climbStandHereY =
      floorHere !== null
        ? getAntClimbableStandY(ant, ant.x, ant.z ?? 0, floorHere, solidObjects, world)
        : Infinity;
    const effectiveStandHereY =
      floorHere !== null ? Math.min(floorHere - clearance, climbStandHereY) : null;
    const allowRestLevelingEarly =
      ant.state === ANT_STATE.REST ||
      ant.state === ANT_STATE.NURSE ||
      ant.state === ANT_STATE.RETURN_FOOD ||
      isQueen;
    const isDepositWalk = ant.state === ANT_STATE.RETURN_FOOD && Number.isFinite(ant._depositSpotX);
    const isPrecisionWalk = isDepositWalk || Boolean(ant._approachQueenFeed);
    const stopXRadius = isPrecisionWalk ? 0.35 : 1.5;
    const stopGoalRadius = isPrecisionWalk ? 0.35 : 1.2;
    const onGlassStop =
      !isQueen && ((ant.surfacePlane || 0) !== 0 || (Math.abs(ant.z || 0) > 4.10 && Math.abs(ant.nz || 0) > 0.85));
    const onGlassDescendingToFloor =
      onGlassStop &&
      !isSurfaceHere &&
      !usingDetour &&
      (!ant.waypointIds || ant.waypointIds.length === 0) &&
      Math.sin(ant.angle) > 0.45 &&
      effectiveStandHereY !== null &&
      effectiveStandHereY - ant.y > 0.45 &&
      gy - ant.y > 0.45;
    const workerNearFloor =
      effectiveStandHereY !== null &&
      (Math.abs(ant.y - effectiveStandHereY) < 1.2 ||
        (climbStandHereY < floorHere - clearance - 0.3 && Math.abs(ant.y - climbStandHereY) < 1.4));
    const settledOverFloorGoal =
      !isSurfaceHere &&
      !usingDetour &&
      !reachingDigFaceStop &&
      (!ant.waypointIds || ant.waypointIds.length === 0) &&
      floorHere !== null &&
      Math.abs(gx - ant.x) < stopXRadius &&
      !onGlassDescendingToFloor &&
      (((Math.abs(gy - (floorHere - clearance)) < 2.0 ||
          (effectiveStandHereY !== null && Math.abs(gy - effectiveStandHereY) < 2.0)) &&
        (onGlassStop
          ? workerNearFloor || Math.abs(ant.y - gy) < 1.2
          : allowRestLevelingEarly
          ? Math.abs(ant.y - gy) < 5.5
          : Math.abs(ant.y - gy) < 2.2)) ||
        (allowRestLevelingEarly &&
          (Math.abs(gy - (floorHere - clearance)) < 3.0 ||
            (effectiveStandHereY !== null && Math.abs(gy - effectiveStandHereY) < 3.0)) &&
          (onGlassStop
            ? workerNearFloor
            : Math.abs(ant.y - (floorHere - clearance)) < 1.2 ||
              (effectiveStandHereY !== null && Math.abs(ant.y - effectiveStandHereY) < 1.2))));

    const hasIntermediateStep = usingDetour || (ant.waypointIds && ant.waypointIds.length > 0);
    const dGoal = dist(ant.x, ant.y, gx, gy);
    const effStopGoalRadius = onGlassDescendingToFloor ? Math.min(stopGoalRadius, 0.45) : stopGoalRadius;
    const tryRelocateYieldingRest = (onSurf, floorRef, onPileStop = false) => {
      const bumpThresh = onPileStop ? 0.10 : (ant.surfacePlane || 0) !== 0 ? 0.35 : 0.60;
      if (isQueen || ant.state !== ANT_STATE.REST || (ant._yieldBumpAccum || 0) < bumpThresh) {
        return false;
      }
      const awayDir = ant._yieldAwayX || (ant.facingLeft ? -1 : 1);
      let relocX = null;
      let relocY = null;
      if (onSurf) {
        const queenRef = this.getQueen();
        const shifts = [awayDir * 7.5, awayDir * 10.5, -awayDir * 7.5, -awayDir * 10.5];
        let bestScore = Infinity;
        for (const delta of shifts) {
          const cx = clamp(ant.x + delta, WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
          const cy = world.getSurfaceYMM(cx) - WORKER_FOOT_MM;
          const clearDish =
            !world.waterDish || Math.abs(cx - world.waterDish.x) > world.waterDish.widthMM * 0.5 + 2.0;
          if (!clearDish || world.isSolidMM(cx, cy) || world.isOpenShaftMouthAt(cx)) continue;
          const nearMouthPen = this.digTips.length > 0 && Math.abs(cx - world.entranceX) < 5.5 ? 10 : 0;
          const nearQueenPen = queenRef && Math.abs(cx - queenRef.x) < 4.5 && Math.abs(cy - queenRef.y) < 4.5 ? 6 : 0;
          let crowd = 0;
          for (const o of this.ants) {
            if (o.id === ant.id || o.state !== ANT_STATE.REST) continue;
            if (Math.abs(o.x - cx) < 3.5 && Math.abs(o.y - cy) < 3.0) crowd++;
          }
          const score = nearMouthPen + nearQueenPen + crowd * 2;
          if (score < bestScore) {
            bestScore = score;
            relocX = cx;
            relocY = cy;
          }
        }
        if (relocX !== null) {
          let bestZ = ant.targetZ ?? (ant.z ?? 0);
          let bestZScore = Infinity;
          for (const cz of [-3.4, -2.0, 2.0, 3.4]) {
            let pen = 0;
            for (const o of this.ants) {
              if (o.id === ant.id || o.state === ANT_STATE.DEAD) continue;
              if (Math.abs(o.x - relocX) < 5.0 && Math.abs((o.z ?? 0) - cz) < 1.6) pen++;
            }
            const zSc = pen * 10 + Math.abs(cz - (ant.z ?? 0)) * 0.1;
            if (zSc < bestZScore) {
              bestZScore = zSc;
              bestZ = cz;
            }
          }
          ant.targetZ = bestZ;
        }
      } else {
        const shiftDists = onPileStop
          ? [rng ? rng.range(7.5, 9.5) : 8.5, rng ? rng.range(4.5, 6.5) : 5.5]
          : [rng ? rng.range(4.5, 6.5) : 5.5];
        for (const shiftDist of shiftDists) {
          for (const sgn of [awayDir, -awayDir]) {
            const cx = clamp(ant.x + sgn * shiftDist, 4, WORLD.WIDTH_MM - 4);
            const cFloor = onPileStop ? world.findFloorYMM(cx, ant.y, 10.0) ?? floorRef : floorRef;
            const cy = cFloor !== null ? cFloor - WORKER_FOOT_MM : ant.y;
            if (!world.isSolidMM(cx, cy) && world.hasClearLine(ant.x, ant.y, cx, cy)) {
              relocX = cx;
              relocY = cy;
              break;
            }
          }
          if (relocX !== null) break;
        }
        if (onPileStop && relocX !== null) {
          let bestZ = ant.targetZ ?? (ant.z ?? 0);
          let bestZScore = Infinity;
          for (const cz of [-2.8, -1.6, 1.6, 2.8]) {
            let pen = 0;
            for (const o of this.ants) {
              if (o.id === ant.id || o.state === ANT_STATE.DEAD) continue;
              if (Math.abs(o.x - relocX) < 5.5 && Math.abs((o.z ?? 0) - cz) < 1.6) pen++;
            }
            const zSc = pen * 10 + Math.abs(cz - (ant.z ?? 0)) * 0.25;
            if (zSc < bestZScore) {
              bestZScore = zSc;
              bestZ = cz;
            }
          }
          ant.targetZ = bestZ;
        }
      }
      if (relocX !== null && relocY !== null) {
        this._setDestination(ant, relocX, relocY, world);
        ant.stateTimer = Math.max(ant.stateTimer || 0, 8);
      }
      ant._yieldBumpAccum = 0;
      ant._yieldTimer = 0;
      return relocX !== null;
    };
    const surfHereY = world.getSurfaceYMM(ant.x);
    if (
      !isQueen &&
      ant.state === ANT_STATE.REST &&
      ant.y <= surfHereY + 1.5 &&
      dGoal >= effStopGoalRadius &&
      dGoal < 7.0 &&
      (ant.speed || 0) < 0.75 &&
      (ant._yieldBumpAccum || 0) >= 0.60
    ) {
      tryRelocateYieldingRest(true, null);
    }
    if ((!hasIntermediateStep && dGoal < effStopGoalRadius) || settledOverFloorGoal) {
      dampTravelDirZ();
      ant.speed *= 0.4;
      if (!isQueen && (ant.state === ANT_STATE.REST || ant.state === ANT_STATE.NURSE)) {
        ant._groomTimer = (ant._groomTimer ?? rng.range(16, 42)) - moveDt;
        if (ant._groomTimer <= 0) {
          if (ant.pauseKind === 3) {
            ant.pauseKind = 0;
            ant._groomTimer = rng.range(24, 52);
          } else {
            const neighborGrooming = this.ants.some(
              (o) =>
                o.id !== ant.id &&
                o.state !== ANT_STATE.DEAD &&
                (o.pauseKind === 3 || o.pauseKind === 6) &&
                dist(ant.x, ant.y, o.x, o.y) < 10.0
            );
            if (neighborGrooming) {
              ant._groomTimer = rng.range(12, 24);
            } else {
              ant.pauseKind = 3;
              ant._groomTimer = rng.range(1.8, 3.0);
            }
          }
        }
      } else if (ant.pauseKind === 3) {
        ant.pauseKind = 0;
      }

      const onSurfStop = isSurfaceHere;
      const stopDishBox = getWaterDishBox(world);
      let effectiveFloorStandY = floorHere !== null ? floorHere - clearance : ant.y;
      if (onSurfStop) {
        const onDishRimStop =
          world.waterDish &&
          Math.abs(ant.x - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + 0.25 &&
          Math.abs(ant.y - (world.getWaterDishRimYMM() - clearance)) < 1.0;
        if (onDishRimStop) {
          const flatAngle = ant.facingLeft ? Math.PI : 0;
          const targetY = world.getWaterDishRimYMM() - clearance;
          const nextY = ant.y + clamp(targetY - ant.y, -5.5 * moveDt, 5.5 * moveDt);
          if (
            !world.isSolidMM(ant.x, nextY) &&
            (nextY <= ant.y + 1e-4 || !wouldAntOverlapAt(ant, ant.x, nextY, ant.z ?? 0, solidObjects, this.ants, stopDishBox))
          ) {
            ant.y = nextY;
          }
          ant.angle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, flatAngle), -maxTurn, maxTurn));
          ant.headAngle = wrapAngle(ant.headAngle + clamp(angleDiff(ant.headAngle, ant.angle), -maxTurn, maxTurn));
          ant.gasterAngle = wrapAngle(ant.gasterAngle + clamp(angleDiff(ant.gasterAngle, ant.angle), -maxTurn, maxTurn));
        } else {
          const dir = ant.facingLeft ? -1 : 1;
          const fx = clamp(ant.x + dir * (0.52 * s), 2, WORLD.WIDTH_MM - 2);
          const rx = clamp(ant.x - dir * (0.62 * s), 2, WORLD.WIDTH_MM - 2);
          const antRadZ = getAntBodyRadiusZ(ant);
          const activeZ = ant.z ?? 0;
          const sMid = isQueen
            ? world.getSmoothWalkSurfaceYMM(ant.x)
            : getClimbableSurfaceYAt(ant.x, activeZ, world.getSmoothWalkSurfaceYMM(ant.x), solidObjects, ant.id, antRadZ, world);
          const sFront = isQueen
            ? world.getSmoothWalkSurfaceYMM(fx)
            : getClimbableSurfaceYAt(fx, activeZ, world.getSmoothWalkSurfaceYMM(fx), solidObjects, ant.id, antRadZ, world);
          const sRear = isQueen
            ? world.getSmoothWalkSurfaceYMM(rx)
            : getClimbableSurfaceYAt(rx, activeZ, world.getSmoothWalkSurfaceYMM(rx), solidObjects, ant.id, antRadZ, world);
          const slope = Math.atan2(sFront - sRear, fx - rx || dir * 0.01);
          const effClearance = clearance / Math.max(0.74, Math.abs(Math.cos(slope)));
          const groundRef = Math.max(sMid - 0.25, Math.min(sMid, (sFront + sRear) * 0.5));
          const climbStandY = getAntClimbableStandY(ant, ant.x, activeZ, groundRef, solidObjects, world);
          const targetY = Math.min(groundRef - effClearance, climbStandY);
          const nextY = ant.y + clamp(targetY - ant.y, -5.5 * moveDt, 5.5 * moveDt);
          if (
            !world.isSolidMM(ant.x, nextY) &&
            (nextY <= ant.y + 1e-4 ||
              !wouldAntOverlapAt(ant, ant.x, nextY, activeZ, solidObjects, isQueen ? null : this.ants, stopDishBox))
          ) {
            ant.y = nextY;
          }
          ant.angle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, slope), -maxTurn, maxTurn));
        }
      } else {
        const allowRestLeveling =
          ant.state === ANT_STATE.REST ||
          ant.state === ANT_STATE.NURSE ||
          ant.state === ANT_STATE.RETURN_FOOD ||
          isQueen;
        const floorY = allowRestLeveling ? world.findFloorYMM(ant.x, ant.y, isQueen ? 16.0 : 9.0) : null;
        let settledHorizontally = false;
        if (floorY !== null) {
          const checkY = Math.min(ant.y, floorY - clearance - 1.2);
          const wallLook = isQueen ? 12.0 : 5.0;
          let leftW = world.findSideWallXMM(ant.x, checkY, -1, wallLook);
          let rightW = world.findSideWallXMM(ant.x, checkY, 1, wallLook);
          let openWidth = (rightW ?? ant.x + wallLook) - (leftW ?? ant.x - wallLook);
          if (isQueen && floorY - ant.y > 2.5 && !world.isSolidMM(ant.x, floorY - clearance - 1.6)) {
            const altY = floorY - clearance - 1.6;
            const altLW = world.findSideWallXMM(ant.x, altY, -1, wallLook);
            const altRW = world.findSideWallXMM(ant.x, altY, 1, wallLook);
            const altWidth = (altRW ?? ant.x + wallLook) - (altLW ?? ant.x - wallLook);
            if (altWidth > openWidth) {
              leftW = altLW;
              rightW = altRW;
              openWidth = altWidth;
            }
          }
          const minRestWidth = isQueen ? 9.5 : 5.0;

          if (openWidth >= minRestWidth) {
            if (
              (isQueen || Math.abs(Math.sin(ant.angle)) < 0.70) &&
              Math.cos(ant.angle) * (ant.facingLeft ? -1 : 1) < (isQueen ? -0.18 : -0.35)
            ) {
              const wantLeft = Math.cos(ant.angle) < 0;
              if (isQueen && (ant.surfacePlane || 0) !== 0) {
                ant.facingLeft = wantLeft;
              } else if ((ant._uTurnCooldown || 0) <= 0) {
                const tgtA = wantLeft ? Math.PI : 0;
                if (this._startPivotTurn(ant, tgtA, world, rng, { toFacingLeft: wantLeft })) {
                  return;
                }
              }
            } else if (isQueen && Math.abs(Math.cos(ant.angle)) <= 0.18 && (ant.surfacePlane || 0) !== 0) {
              const clearR = this._isQueenHorizontalPoseClear(ant, world, ant.x, floorY - QUEEN_FOOT_MM, false);
              const clearL = this._isQueenHorizontalPoseClear(ant, world, ant.x, floorY - QUEEN_FOOT_MM, true);
              if (clearR && !clearL) {
                ant.facingLeft = false;
              } else if (clearL && !clearR) {
                ant.facingLeft = true;
              } else {
                const leftSpace = ant.x - (leftW ?? ant.x - wallLook);
                const rightSpace = (rightW ?? ant.x + wallLook) - ant.x;
                ant.facingLeft = rightSpace >= leftSpace;
              }
            }

            const dir = ant.facingLeft ? -1 : 1;
            const fx = clamp(ant.x + dir * (0.55 * s), 2, WORLD.WIDTH_MM - 2);
            const rx = clamp(ant.x - dir * (0.55 * s), 2, WORLD.WIDTH_MM - 2);
            const fFront = world.findFloorYMM(fx, ant.y, isQueen ? 16.0 : 9.0);
            const fRear = world.findFloorYMM(rx, ant.y, isQueen ? 16.0 : 9.0);
            const validF = fFront !== null && Math.abs(fFront - floorY) <= 3.5 ? fFront : floorY;
            const validR = fRear !== null && Math.abs(fRear - floorY) <= 3.5 ? fRear : floorY;
            const stopRadZ = getAntBodyRadiusZ(ant);
            const stopZ = ant.z ?? 0;
            const surfF = isQueen ? validF : getClimbableSurfaceYAt(fx, stopZ, validF, solidObjects, ant.id, stopRadZ, world);
            const surfR = isQueen ? validR : getClimbableSurfaceYAt(rx, stopZ, validR, solidObjects, ant.id, stopRadZ, world);
            const rawSlope = Math.atan2(surfF - surfR, fx - rx || dir * 0.01);
            const maxTilt = isQueen ? 0.24 : 0.40;
            const baseHoriz = dir === 1 ? 0 : Math.PI;
            const targetRestAngle = wrapAngle(baseHoriz + clamp(angleDiff(baseHoriz, rawSlope), -maxTilt, maxTilt));
            const surfMidStop = isQueen ? floorY : getClimbableSurfaceYAt(ant.x, stopZ, floorY, solidObjects, ant.id, stopRadZ, world);
            const groundRef = Math.max(surfMidStop - 0.35, Math.min(surfMidStop, (surfF + surfR) * 0.5));
            const effClearance = clearance / Math.max(0.65, Math.abs(Math.cos(targetRestAngle)));
            const climbStandY = getAntClimbableStandY(ant, ant.x, ant.z ?? 0, groundRef, solidObjects, world);
            let standY = Math.min(groundRef - effClearance, climbStandY);
            const ceilY = world.findCeilingYMM(ant.x, ant.y, isQueen ? 14.0 : 8.0);
            if (ceilY !== null && standY < ceilY + clearance) {
              standY = Math.max(ceilY + 0.5, (ceilY + groundRef) * 0.5);
            }
            if (!isQueen) effectiveFloorStandY = standY;

            let desiredY = standY;
            if (isQueen) {
              const sinA = Math.sin(ant.angle);
              const cosA = Math.abs(Math.cos(ant.angle));
              const onGlass = (ant.surfacePlane || 0) !== 0;
              const flankPad = onGlass ? cosA * 1.55 + 0.15 : 0;
              const downNeed = Math.max(effClearance, sinA * 3.15 + 0.30, -sinA * 5.85 + 0.30, flankPad);
              const upNeed = Math.max(clearance, -sinA * 3.15 + 0.30, sinA * 5.85 + 0.30, flankPad);
              if (ceilY !== null && floorY - ceilY < downNeed + upNeed) {
                desiredY = ceilY + (floorY - ceilY) * (upNeed / (upNeed + downNeed));
              } else {
                desiredY = Math.min(standY, floorY - downNeed);
              }
            }

            settledHorizontally = true;
            const onGlassNow =
              !isQueen && ((ant.surfacePlane || 0) !== 0 || (Math.abs(ant.z || 0) > 4.10 && Math.abs(ant.nz || 0) > 0.85));
            const dySettle = desiredY - ant.y;
            const queenHorizGlass =
              isQueen && (ant.surfacePlane || 0) !== 0 && Math.abs(Math.cos(ant.angle)) > 0.80;
            const settleRate = (queenHorizGlass ? 1.4 : isQueen ? 3.5 : 5.5) * moveDt;
            const candDownY = ant.y + clamp(dySettle, -settleRate, settleRate);
            const downClearForCand =
              candDownY <= ant.y + 1e-4 ||
              (!world.isSolidMM(ant.x, candDownY) &&
                !wouldAntOverlapAt(ant, ant.x, candDownY, ant.z ?? 0, solidObjects, isQueen ? null : this.ants, stopDishBox));
            const turnDownToDescend =
              onGlassNow && dySettle > 0.45 && Math.sin(ant.angle) <= 0.72 && downClearForCand;
            const holdGlassSidewaysY =
              onGlassNow &&
              Math.abs(dySettle) > 0.15 &&
              (dySettle > 0 ? Math.sin(ant.angle) <= 0.72 : Math.sin(ant.angle) >= -0.72);
            const nextY = holdGlassSidewaysY ? ant.y : candDownY;
            const canStepDown =
              !holdGlassSidewaysY &&
              !world.isSolidMM(ant.x, nextY) &&
              (nextY <= ant.y + 1e-4 || downClearForCand);
            const finishGlassDescentFirst =
              onGlassNow && Math.sin(ant.angle) > 0.72 && dySettle > 0.20 && canStepDown;
            if (canStepDown) {
              if (!isQueen) {
                ant.y = nextY;
              } else {
                const curPts = this.getAntSegmentPoints(ant);
                const curClear = !world.isSolidMM(curPts.headX, curPts.headY) && !this._isGasterSolid(curPts, world);
                const nextPts = this.getAntSegmentPoints({ ...ant, y: nextY });
                const nextClear = !world.isSolidMM(nextPts.headX, nextPts.headY) && !this._isGasterSolid(nextPts, world);
                if (!curClear || nextClear) {
                  ant.y = nextY;
                } else if (
                  (ant.surfacePlane || 0) === 0 &&
                  Math.abs(Math.sin(ant.angle)) < 0.35 &&
                  floorY - ant.y > 1.8 &&
                  floorY - ant.y <= 3.5 &&
                  desiredY > ant.y + 0.25
                ) {
                  for (const sx of [0.25, -0.25, 0.50, -0.50]) {
                    const cx = clamp(ant.x + sx, 3, WORLD.WIDTH_MM - 3);
                    if (world.isSolidMM(cx, nextY) || !world.hasClearLine(ant.x, ant.y, cx, nextY)) continue;
                    const sp = this.getAntSegmentPoints({ ...ant, x: cx, y: nextY });
                    if (
                      !world.isSolidMM(sp.headX, sp.headY) &&
                      !this._isGasterSolid(sp, world) &&
                      !wouldAntOverlapAt(ant, cx, nextY, ant.z ?? 0, solidObjects, this.ants, stopDishBox)
                    ) {
                      ant.x = cx;
                      ant.y = nextY;
                      break;
                    }
                  }
                }
              }
            }

            let aimRestAngle = turnDownToDescend ? Math.PI * 0.5 : targetRestAngle;
            let nextAng = finishGlassDescentFirst
              ? ant.angle
              : wrapAngle(ant.angle + clamp(angleDiff(ant.angle, aimRestAngle), -maxTurn, maxTurn));
            let straightPts = this.getAntSegmentPoints(ant, nextAng, nextAng, nextAng);
            let straightHeadClear = !world.isSolidMM(straightPts.headX, straightPts.headY);
            let straightGasterClear = !this._isGasterSolid(straightPts, world);
            let levelRes = finishGlassDescentFirst
              ? null
              : this._tryLevelPoseAt(ant, world, ant.x, ant.y, nextAng, aimRestAngle);
            if (turnDownToDescend && !levelRes) {
              aimRestAngle = targetRestAngle;
              nextAng = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, aimRestAngle), -maxTurn, maxTurn));
              straightPts = this.getAntSegmentPoints(ant, nextAng, nextAng, nextAng);
              straightHeadClear = !world.isSolidMM(straightPts.headX, straightPts.headY);
              straightGasterClear = !this._isGasterSolid(straightPts, world);
              levelRes = this._tryLevelPoseAt(ant, world, ant.x, ant.y, nextAng, aimRestAngle);
            }
            if (finishGlassDescentFirst) {
              // Keep vertical heading while finishing descent along glass to floor
            } else if (levelRes) {
              const candHeadA = straightHeadClear
                ? wrapAngle(ant.headAngle + clamp(angleDiff(ant.headAngle, levelRes.headAngle), -maxTurn, maxTurn))
                : levelRes.headAngle;
              const candGasterA = straightGasterClear
                ? wrapAngle(ant.gasterAngle + clamp(angleDiff(ant.gasterAngle, levelRes.gasterAngle), -maxTurn, maxTurn))
                : levelRes.gasterAngle;
              const glassRotBlocked =
                onGlassNow &&
                !wouldAntOverlapAt(ant, ant.x, ant.y, ant.z ?? 0, null, this.ants, null) &&
                wouldAntOverlapAt(
                  { ...ant, angle: nextAng, headAngle: candHeadA, gasterAngle: candGasterA, _frameSync: null },
                  ant.x,
                  ant.y,
                  ant.z ?? 0,
                  null,
                  this.ants,
                  null
                );
              if (!glassRotBlocked) {
                ant.angle = nextAng;
                ant.headAngle = candHeadA;
                ant.gasterAngle = candGasterA;
              }
            } else {
              const hBlk = !straightHeadClear;
              const gBlk = !straightGasterClear;
              const leftSpace = ant.x - (leftW ?? ant.x - wallLook);
              const rightSpace = (rightW ?? ant.x + wallLook) - ant.x;
              const openDirX = hBlk && !gBlk ? -dir : gBlk && !hBlk ? dir : (rightSpace >= leftSpace ? 1 : -1);
              const stepMM = Math.min(1.5, moveDt * 6.0);
              const shifts = [
                [openDirX * stepMM, 0],
                [openDirX * stepMM, -stepMM * 0.6],
                [openDirX * stepMM, stepMM * 0.6],
                [0, -stepMM * 0.8],
                [0, stepMM * 0.8],
                [-openDirX * stepMM, 0],
              ];
              let leveledByShift = false;
              for (const [sdx, sdy] of shifts) {
                const nx = clamp(ant.x + sdx, 3, WORLD.WIDTH_MM - 3);
                const ny = clamp(ant.y + sdy, 4, WORLD.HEIGHT_MM - 4);
                if (world.isSolidMM(nx, ny) || !world.hasClearLine(ant.x, ant.y, nx, ny)) continue;
                const r = this._tryLevelPoseAt(ant, world, nx, ny, nextAng, targetRestAngle);
                if (r) {
                  ant.x = nx;
                  ant.y = ny;
                  ant.angle = nextAng;
                  ant.headAngle = r.headAngle;
                  ant.gasterAngle = r.gasterAngle;
                  leveledByShift = true;
                  break;
                }
              }
              if (!leveledByShift && isQueen) {
                const midY = ceilY !== null ? (ceilY + floorY) * 0.5 : floorY - 4.0;
                const gxShift = clamp(ant.x + openDirX * stepMM * 0.7, 3, WORLD.WIDTH_MM - 3);
                const gyShift = clamp(ant.y + clamp(midY - ant.y, -stepMM * 0.5, stepMM * 0.5), 4, WORLD.HEIGHT_MM - 4);
                if (!world.isSolidMM(gxShift, gyShift) && world.hasClearLine(ant.x, ant.y, gxShift, gyShift)) {
                  const pShift = this.getAntSegmentPoints({ ...ant, x: gxShift, y: gyShift });
                  if (!world.isSolidMM(pShift.headX, pShift.headY) && !this._isGasterSolid(pShift, world)) {
                    ant.x = gxShift;
                    ant.y = gyShift;
                  }
                }
              }
            }
          }
        }
        if (allowRestLeveling && !settledHorizontally && (ant.surfacePlane || 0) === 0) {
          // Stopped mid-shaft or narrow vertical dead-end: gently hug nearest side wall
          const prefSide = Math.sin(ant.angle) < 0 ? (ant.facingLeft ? -1 : 1) : ant.facingLeft ? 1 : -1;
          let side = prefSide;
          let wallX = world.findSideWallXMM(ant.x, ant.y, side, 5.5);
          if (wallX === null) {
            side = -prefSide;
            wallX = world.findSideWallXMM(ant.x, ant.y, side, 5.5);
            if (wallX !== null) {
              setFacing(side < 0 ? Math.sin(ant.angle) < 0 : Math.sin(ant.angle) > 0);
            }
          }
          if (wallX !== null) {
            const targetX = wallX - side * clearance;
            if (Math.abs(targetX - ant.x) <= 1.8) {
              const nx = ant.x + clamp(targetX - ant.x, -1.8 * moveDt, 1.8 * moveDt);
              if (!world.isSolidMM(nx, ant.y)) {
                const p = this.getAntSegmentPoints({ ...ant, x: nx });
                if (!world.isSolidMM(p.headX, p.headY) && !this._isGasterSolid(p, world)) {
                  ant.x = nx;
                }
              }
            }
          }
        }
      }
      if (isQueen && !onSurfStop && (ant.surfacePlane || 0) === 0) {
        const curZ = ant.z ?? 0;
        const blockedFront =
          this.ants.some(
            (o) =>
              o.id !== ant.id &&
              o.state !== ANT_STATE.DEAD &&
              Math.abs(o.x - ant.x) < 4.5 &&
              (o.z ?? 0) > curZ - 0.4 &&
              (o.z ?? 0) < curZ + 2.2 &&
              Math.abs(o.y - ant.y) < 3.5
          ) ||
          this.food.some(
            (f) =>
              f.carriedBy === null &&
              f.type !== FOOD_TYPE.WATER &&
              Math.abs(f.x - ant.x) < 5.2 &&
              Math.abs(f.y - ant.y) < 3.5 &&
              this._getFoodZ(f) > curZ - 0.6 &&
              this._getFoodZ(f) < QUEEN_FORWARD_Z + 1.8
          );
        if (!blockedFront) {
          ant.targetZ = QUEEN_FORWARD_Z;
          const candZ = clamp(curZ + clamp(QUEEN_FORWARD_Z - curZ, -1.2 * moveDt, 1.2 * moveDt), -QUEEN_Z_LIMIT, QUEEN_Z_LIMIT);
          if (Math.abs(candZ - curZ) > 1e-4 && !wouldAntOverlapAt(ant, ant.x, ant.y, candZ, solidObjects, this.ants, stopDishBox)) {
            ant.z = candZ;
          }
        } else if ((ant.targetZ ?? curZ) > curZ) {
          ant.targetZ = curZ;
        }
      }
      if ((ant.state === ANT_STATE.REST || ant.state === ANT_STATE.NURSE || isQueen) && !ant._approachQueenFeed && !usingDetour && (!ant.waypointIds || ant.waypointIds.length === 0)) {
        const queenSettled = !isQueen || (Math.abs(Math.sin(ant.angle)) < 0.30 && (ant.surfacePlane || 0) === 0);
        const settleDone = onSurfStop || (floorHere === null ? !isQueen : Math.abs(ant.y - effectiveFloorStandY) < 1.2 && queenSettled);
        if (settleDone) {
          ant.targetX = ant.x;
          ant.targetY = ant.y;
        }
      }
      if (
        !isQueen &&
        ant._approachQueenFeed &&
        Number.isFinite(ant._approachQueenZ) &&
        (ant.surfacePlane || 0) === 0 &&
        (ant.turnProgress ?? -1) < 0 &&
        (ant.pauseTimer || 0) <= 0
      ) {
        const activeSolids = solidObjects || this._stepSolidObjects;
        const cz = ant.z ?? 0;
        if (Math.abs(ant._approachQueenZ - cz) > 0.06) {
          const candZ = clamp(
            cz + clamp(ant._approachQueenZ - cz, -2.4 * moveDt, 2.4 * moveDt),
            -QUEEN_Z_LIMIT,
            QUEEN_Z_LIMIT
          );
          if (
            Math.abs(candZ - cz) > 1e-4 &&
            !wouldAntOverlapAt(ant, ant.x, ant.y, candZ, activeSolids, this.ants, stopDishBox) &&
            isZPathClear(ant, cz, candZ, world, this.ants, activeSolids, stopDishBox, { includeEnd: true }) &&
            hasAllSpheresClearOfSoil(ant, world, ant.x, ant.y, candZ)
          ) {
            ant.z = candZ;
            ant.targetZ = ant._approachQueenZ;
          }
        }
      }
      if (
        !isQueen &&
        (ant._yieldTimer || 0) > 0 &&
        (ant.pauseTimer || 0) <= 0 &&
        (ant.turnProgress ?? -1) < 0 &&
        ant.state !== ANT_STATE.EXCAVATE_DIG &&
        ant.state !== ANT_STATE.TROPHALLAXIS
      ) {
        const activeSolids = solidObjects || this._stepSolidObjects;
        const stopClimbTop =
          !onSurfStop && floorHere !== null
            ? getClimbableSurfaceYAt(ant.x, ant.z ?? 0, floorHere, activeSolids, ant.id, getAntBodyRadiusZ(ant), world)
            : null;
        const onPileStop =
          !onSurfStop &&
          ant.state !== ANT_STATE.NURSE &&
          (ant.surfacePlane || 0) === 0 &&
          ((stopClimbTop !== null && stopClimbTop < floorHere - 0.15) ||
            hasSolidObjectFootSupport(ant, activeSolids, clearance));
        if (!onPileStop && (ant.surfacePlane || 0) === 0 && (ant._yieldDirZ || 0) !== 0) {
          const yLim = onSurfStop ? 4.10 : 3.55;
          const cz = ant.z ?? 0;
          const candZ = clamp(cz + ant._yieldDirZ * 2.6 * moveDt, -yLim, yLim);
          if (
            Math.abs(candZ - cz) > 1e-4 &&
            !wouldAntOverlapAt(ant, ant.x, ant.y, candZ, activeSolids, this.ants, stopDishBox) &&
            isZPathClear(ant, cz, candZ, world, this.ants, activeSolids, stopDishBox, { includeEnd: true }) &&
            hasAllSpheresClearOfSoil(ant, world, ant.x, ant.y, candZ)
          ) {
            ant.z = candZ;
            ant.targetZ = candZ;
            ant._feelerActive = true;
          }
        } else if (onPileStop) {
          ant._feelerActive = true;
        }
        tryRelocateYieldingRest(onSurfStop, floorHere, onPileStop);
      }
      return;
    }

    if (ant.pauseKind === 3) {
      ant.pauseKind = 0;
    }

    // Tactile alarm propagation & antennal greeting encounters (workers & queen)
    if (!isQueen && dGoal > 2.2) {
      if (this._tryAntennationEncounter(ant, world, rng, this.getQueen())) {
        return;
      }
    }

    // Intermittent stop-and-go exploratory look-around & mid-patrol grooming stops
    if (
      !isQueen &&
      (ant.alarmTimer || 0) <= 0.05 &&
      Math.abs(Math.sin(ant.angle)) < 0.82 &&
      dGoal > 2.8 &&
      ant.speed > 1.2 &&
      !world.isOpenShaftMouthAt(ant.x)
    ) {
      const burstRate = ant.state === ANT_STATE.FORAGE ? 1.0 : 0.55;
      ant.burstTimer = (ant.burstTimer ?? rng.range(1.4, 3.2)) - moveDt * burstRate;
      if (ant.burstTimer <= 0) {
        if (
          ant.carrying === CARRY.NONE &&
          (ant.groomCooldown || 0) <= 0 &&
          (ant.surfacePlane || 0) === 0 &&
          Math.abs(Math.sin(ant.angle)) < 0.50 &&
          rng.chance(ant.state === ANT_STATE.FORAGE ? 0.22 : 0.10)
        ) {
          ant.pauseTimer = rng.range(2.2, 4.0);
          ant.pauseKind = 3;
          ant.groomCooldown = rng.range(22, 42);
        } else {
          ant.pauseTimer = ant.state === ANT_STATE.FORAGE ? rng.range(0.55, 1.55) : rng.range(0.35, 0.85);
          ant.pauseKind = 1;
        }
        ant.burstTimer = ant.state === ANT_STATE.FORAGE ? rng.range(1.6, 4.0) : rng.range(3.2, 6.5);
        return;
      }
    }

    // Organic variable speed: rolling per-ant pace waves + task/energy scaling
    ant.paceTimer = (ant.paceTimer ?? 2.0) - moveDt;
    if (ant.paceTimer <= 0) {
      if (isQueen) {
        ant.paceTarget = rng.range(0.72, 1.12);
        ant.paceTimer = rng.range(2.5, 5.0);
      } else if (ant.state === ANT_STATE.FORAGE) {
        ant.paceTarget = rng.range(0.48, 1.28);
        ant.paceTimer = rng.range(1.1, 3.0);
      } else if (ant.state === ANT_STATE.REST || ant.state === ANT_STATE.NURSE) {
        ant.paceTarget = rng.range(0.45, 0.88);
        ant.paceTimer = rng.range(1.8, 3.6);
      } else {
        ant.paceTarget = rng.range(0.72, 1.26);
        ant.paceTimer = rng.range(1.4, 3.4);
      }
    }
    ant.paceFactor = (ant.paceFactor ?? 1.0) + ((ant.paceTarget ?? 1.0) - (ant.paceFactor ?? 1.0)) * Math.min(1, moveDt * 1.9);
    ant.pacePhase = ((ant.pacePhase ?? 0) + moveDt * 2.1) % (Math.PI * 2);
    const pacePulse = isQueen ? 1.0 : 1.0 + Math.sin(ant.pacePhase) * 0.08;

    let maxSpeed = isQueen
      ? BIO.QUEEN_SPEED_MM_S
      : ant.carrying !== CARRY.NONE
      ? BIO.WORKER_CARRY_SPEED_MM_S
      : BIO.WORKER_SPEED_MM_S;
    if (ant.energy < 0.35) maxSpeed *= 0.45 + (ant.energy / 0.35) * 0.55;
    if (ant.state === ANT_STATE.REST) maxSpeed *= 0.45;
    if (ant.state === ANT_STATE.NURSE) maxSpeed *= 0.65;
    if ((ant.alarmTimer || 0) > 0) maxSpeed *= 1.35;
    if (ant._pathUnreachable) maxSpeed = Math.min(maxSpeed, 1.4);
    maxSpeed *= thermalScale(env?.tempC ?? BIO.REF_TEMP_C, BIO.LOCOMOTION_Q10);
    maxSpeed *= (ant.speedJitter ?? 1.0) * clamp(ant.paceFactor * pacePulse, 0.45, 1.25);

    const lips = world.getEntranceLipsMM();
    const natEntY = lips.natEntY;
    const hasCarvedMouth =
      lips.leftLipX !== null && lips.rightLipX !== null && lips.rightLipX - lips.leftLipX >= 3.0;
    const inEntranceFunnel = Math.abs(ant.x - world.entranceX) <= 2.2;
    const antOnSurface = ant.y <= surfaceHere + 1.1 && (!inEntranceFunnel || ant.y <= natEntY + 0.5);
    const goalOnSurface = gy <= world.getSurfaceYMM(gx) + 2.2;

    // Clean entrance-lip wall transition so ants climb the real left/right soil lip instead of floating mid-air
    if (!usingDetour) {
      const clearLipX = (rawX) => {
        let x = rawX;
        const stepDir = world.entranceX >= x ? 0.5 : -0.5;
        for (let k = 0; k < 6; k++) {
          if (world.hasClearLine(x, natEntY + 2.5, x, natEntY - clearance)) return x;
          if (Math.abs(x - world.entranceX) < 0.5) break;
          x += stepDir;
        }
        return world.entranceX;
      };
      const insideCarvedMouth =
        hasCarvedMouth &&
        ant.x >= lips.leftLipX + clearance &&
        ant.x <= lips.rightLipX - clearance;
      if (antOnSurface && !goalOnSurface && !insideCarvedMouth) {
        const rawEntryX = hasCarvedMouth
          ? ant.x <= world.entranceX
            ? clamp(lips.leftLipX + clearance + 0.35, lips.leftLipX + 0.5, world.entranceX)
            : clamp(lips.rightLipX - clearance - 0.35, world.entranceX, lips.rightLipX - 0.5)
          : world.entranceX;
        const entryX = hasCarvedMouth ? clearLipX(rawEntryX) : world.entranceX;
        if (Math.abs(ant.x - entryX) > 1.0) {
          gx = entryX;
          gy = world.getSurfaceYMM(entryX) - clearance;
        }
      } else if (!antOnSurface && goalOnSurface && (ant.y > natEntY + 0.5 || ant.y > surfaceHere + 1.1)) {
        const rawExitX = hasCarvedMouth
          ? ant.x <= world.entranceX
            ? clamp(lips.leftLipX + clearance + 0.35, lips.leftLipX + 0.5, world.entranceX)
            : clamp(lips.rightLipX - clearance - 0.35, world.entranceX, lips.rightLipX - 0.5)
          : world.entranceX;
        gx = hasCarvedMouth ? clearLipX(rawExitX) : world.entranceX;
        gy = Math.min(natEntY, world.getSurfaceYMM(gx)) - clearance;
      }
    }

    const onSurface = antOnSurface && goalOnSurface && ant.y <= surfaceHere + 1.4;
    const accel = isQueen ? 3.8 : 9.5;
    const decel = isQueen ? 6.5 : 15.0;

    if (onSurface) {
      // Smooth ground-hugging surface walk with smoothed 5-point contour sampling
      const horizDist = Math.abs(gx - ant.x);
      const dir = gx >= ant.x ? 1 : -1;
      const dishProf = world.waterDish ? getWaterDishClimbProfile(world, isQueen) : null;
      const inDishFootprint = dishProf && ant.x >= dishProf.minX - 0.15 && ant.x <= dishProf.maxX + 0.15;
      const enteringDish =
        dishProf &&
        !inDishFootprint &&
        ((ant.x > dishProf.maxX && dir < 0 && ant.x - maxSpeed * moveDt <= dishProf.maxX) ||
          (ant.x < dishProf.minX && dir > 0 && ant.x + maxSpeed * moveDt >= dishProf.minX));
      const leavingDishLeft = dishProf && ant.x <= dishProf.minX + 0.04 && dir < 0;
      const leavingDishRight = dishProf && ant.x >= dishProf.maxX - 0.04 && dir > 0;
      const onDishClimb = Boolean((inDishFootprint || enteringDish) && !leavingDishLeft && !leavingDishRight);
      const dishProj = onDishClimb ? projectOntoWaterDishProfile(dishProf, ant.x, ant.y) : null;
      const dishSample = onDishClimb ? sampleWaterDishProfile(dishProf, dishProj.s, dir) : null;

      const frontProbeX = clamp(ant.x + dir * (0.52 * s), 2, WORLD.WIDTH_MM - 2);
      const rearProbeX = clamp(ant.x - dir * (0.62 * s), 2, WORLD.WIDTH_MM - 2);
      const probeRadZ = getAntBodyRadiusZ(ant);
      const probeZ = ant.z ?? 0;
      const surfFront0 = isQueen
        ? world.getSmoothWalkSurfaceYMM(frontProbeX)
        : getClimbableSurfaceYAt(frontProbeX, probeZ, world.getSmoothWalkSurfaceYMM(frontProbeX), solidObjects, ant.id, probeRadZ, world);
      const surfRear0 = isQueen
        ? world.getSmoothWalkSurfaceYMM(rearProbeX)
        : getClimbableSurfaceYAt(rearProbeX, probeZ, world.getSmoothWalkSurfaceYMM(rearProbeX), solidObjects, ant.id, probeRadZ, world);
      const probeBodySlope = onDishClimb
        ? dishSample.ang
        : Math.atan2(
            surfFront0 - surfRear0,
            (frontProbeX - rearProbeX) || dir * 0.01
          );

      const turn = angleDiff(ant.angle, probeBodySlope);
      const targetFacingLeft = dir === -1;
      const prevDir =
        Math.abs(Math.cos(ant.angle)) > 0.2 ? (Math.cos(ant.angle) < 0 ? -1 : 1) : ant.facingLeft ? -1 : 1;
      const isReversal = Math.abs(turn) > 1.65 || ant.facingLeft !== targetFacingLeft;

      if (isReversal) {
        const turnEntrySpeed = isQueen ? 1.8 : 4.5;
        if (ant.speed > turnEntrySpeed) {
          // Phase 1: ease speed down smoothly to curve speed before entering the tight circular U-turn
          ant.speed = Math.max(0, ant.speed - decel * moveDt);
          const brakeStep = ant.speed * moveDt;
          if (inDishFootprint && dishProj) {
            const nextS = clamp(dishProj.s + prevDir * brakeStep, 0, dishProf.total);
            const brk = sampleWaterDishProfile(dishProf, nextS, prevDir);
            const pullMax = 0.25;
            const candX = clamp(
              ant.x + (brk.x - dishProj.x) + clamp(dishProj.x - ant.x, -pullMax, pullMax),
              WORLD.WALL_MARGIN_MM,
              WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM
            );
            const candY = ant.y + (brk.y - dishProj.y) + clamp(dishProj.y - ant.y, -pullMax, pullMax);
            if (!world.isSolidMM(candX, candY) && (candX - ant.x) * prevDir >= -0.05) {
              ant.x = candX;
              ant.y = candY;
            }
            ant.angle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, brk.ang), -maxTurn, maxTurn));
            ant.legPhase += brakeStep * legRate;
            return;
          }
          const nextX = clamp(ant.x + prevDir * brakeStep, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
          const frontX = clamp(nextX + prevDir * (0.52 * s), 2, WORLD.WIDTH_MM - 2);
          const rearX = clamp(nextX - prevDir * (0.62 * s), 2, WORLD.WIDTH_MM - 2);
          const antRadZ = getAntBodyRadiusZ(ant);
          const activeZ = ant.z ?? 0;
          const surfMid = getClimbableSurfaceYAt(nextX, activeZ, world.getSmoothWalkSurfaceYMM(nextX), solidObjects, ant.id, antRadZ, world);
          const surfFront = getClimbableSurfaceYAt(frontX, activeZ, world.getSmoothWalkSurfaceYMM(frontX), solidObjects, ant.id, antRadZ, world);
          const surfRear = getClimbableSurfaceYAt(rearX, activeZ, world.getSmoothWalkSurfaceYMM(rearX), solidObjects, ant.id, antRadZ, world);
          const bSlope = Math.atan2(surfFront - surfRear, (frontX - rearX) || prevDir * 0.01);
          const effClearance = clearance / Math.max(0.74, Math.abs(Math.cos(bSlope)));
          const groundRef = Math.max(surfMid - 0.25, Math.min(surfMid, (surfFront + surfRear) * 0.5));
          const targetY = groundRef - effClearance;
          let nextY = ant.y + clamp(targetY - ant.y, -6.2 * moveDt, 5.5 * moveDt);
          if (world.isSolidMM(nextX, nextY)) {
            const colIdx = clamp(world.mmToCellX(nextX), 0, world.surfaceY.length - 1);
            nextY = Math.min(nextY, world.surfaceY[colIdx] - 0.15);
          }
          ant.x = nextX;
          ant.y = nextY;
          ant.legPhase += brakeStep * legRate;
          return;
        }
        // Phase 2: initiate continuous 3D depth-axis curved U-turn (no instant snap)
        if (this._startPivotTurn(ant, probeBodySlope, world, rng, { toFacingLeft: targetFacingLeft })) {
          return;
        }
        if (ant.facingLeft === targetFacingLeft && Math.abs(turn) > 1.65) {
          ant.speed = Math.max(0, ant.speed - decel * moveDt);
          ant.angle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, probeBodySlope), -maxTurn, maxTurn));
          ant.headAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, probeBodySlope), -0.55, 0.55));
          return;
        }
      }

      if (onDishClimb) {
        const goalS =
          gx < dishProf.minX
            ? 0
            : gx > dishProf.maxX
            ? dishProf.total
            : projectOntoWaterDishProfile(dishProf, gx, gy).s;
        const climbDir = Math.abs(goalS - dishProj.s) < 1e-4 ? dir : (goalS >= dishProj.s ? 1 : -1);
        const rimStartS = dishProf.L1 + dishProf.L2 + dishProf.L3;
        const rimEndS = rimStartS + dishProf.L4;
        const approachingEdge =
          (climbDir < 0 && dishProj.s <= rimStartS + 1.8) ||
          (climbDir > 0 && dishProj.s >= rimEndS - 1.8);
        const isRimFlat = dishSample.seg === 4 && !approachingEdge;
        const isCorner = dishSample.seg === 3 || dishSample.seg === 5;
        const climbFactor = isRimFlat ? 1.0 : isCorner ? 0.55 : 0.62;
        const turnSlow = Math.max(0.45, 1 - Math.abs(turn) * 0.35);
        const maxWallSpeed = isQueen ? 2.4 : 4.3;
        const rawTargetSpeed = maxSpeed * turnSlow * climbFactor;
        const targetSpeed = isRimFlat ? rawTargetSpeed : Math.min(rawTargetSpeed, maxWallSpeed);
        ant.speed = clamp(targetSpeed, ant.speed - decel * moveDt, ant.speed + accel * moveDt);
        if (!isRimFlat) ant.speed = Math.min(ant.speed, maxWallSpeed);
        const rawStep =
          !enteringDish && gx >= dishProf.minX && gx <= dishProf.maxX
            ? Math.min(ant.speed * moveDt, Math.abs(goalS - dishProj.s))
            : ant.speed * moveDt;

        const prevX = ant.x;
        const prevY = ant.y;
        const prevZ = ant.z ?? 0;
        const targetFoodObj =
          ant.carrying === CARRY.NONE && (ant.state === ANT_STATE.HARVEST || ant.state === ANT_STATE.NECROPHORESIS)
            ? this._findNearestFoodNear(ant.targetX, ant.targetY, 3.5, false)
            : null;
        const zLim =
          (ant.surfacePlane || 0) !== 0 || Math.abs(ant.targetZ || 0) > 3.5
            ? 4.4
            : isQueen
            ? QUEEN_Z_LIMIT
            : 4.35;
        const avoid = computeObstacleAvoidanceZ(
          ant,
          Math.cos(dishSample.ang),
          Math.sin(dishSample.ang),
          solidObjects,
          this.ants,
          world,
          targetFoodObj
        );
        let zDriftRate;
        if (ant.state === ANT_STATE.DRINK) {
          ant.targetZ = clamp(prevZ, -2.6, 2.6);
          zDriftRate = 3.2;
        } else if (avoid && Math.abs(avoid.avoidZ) >= 2.8) {
          ant.targetZ = clamp(avoid.avoidZ, -zLim, zLim);
          zDriftRate = 5.5;
        } else {
          ant.targetZ = prevZ >= 0 ? 4.20 : -4.20;
          zDriftRate = 4.2;
        }
        const tgtZ = clamp(ant.targetZ ?? prevZ, -zLim, zLim);
        const stepZLim = Math.max(zLim, Math.min(4.4, Math.abs(prevZ)));
        const nextZ = clamp(prevZ + clamp(tgtZ - prevZ, -zDriftRate * moveDt, zDriftRate * moveDt), -stepZLim, stepZLim);
        const headPosture = ant.state === ANT_STATE.DRINK ? climbDir * 0.14 : ant.carrying !== CARRY.NONE ? -climbDir * 0.09 : 0;

        let curX = prevX;
        let curY = prevY;
        let curZ = prevZ;
        let curS = dishProj.s;
        let remStep = rawStep;
        let blocked = false;
        let edgeZ = prevZ;

        if (enteringDish) {
          const edgeX = dir > 0 ? dishProf.minX : dishProf.maxX;
          const distToEdge = Math.max(0, dir > 0 ? dishProf.minX - prevX : prevX - dishProf.maxX);
          if (rawStep <= distToEdge) {
            const linX = clamp(prevX + dir * rawStep, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
            const linY = world.getSmoothWalkSurfaceYMM(linX) - clearance;
            if (!isStepPoseBlocked(ant, prevX, prevY, prevZ, linX, linY, nextZ, solidObjects, this.ants, world, targetFoodObj)) {
              curX = linX;
              curY = linY;
              curZ = nextZ;
            } else if (
              Math.abs(nextZ - prevZ) > 1e-4 &&
              !isStepPoseBlocked(ant, prevX, prevY, prevZ, linX, linY, prevZ, solidObjects, this.ants, world, targetFoodObj)
            ) {
              curX = linX;
              curY = linY;
              curZ = prevZ;
            } else {
              blocked = true;
            }
            remStep = 0;
          } else {
            const edgeY = world.getSmoothWalkSurfaceYMM(edgeX) - clearance;
            const edgeFrac = rawStep > 1e-6 ? distToEdge / rawStep : 0;
            edgeZ = prevZ + (nextZ - prevZ) * edgeFrac;
            if (!isStepPoseBlocked(ant, prevX, prevY, prevZ, edgeX, edgeY, edgeZ, solidObjects, this.ants, world, targetFoodObj)) {
              curX = edgeX;
              curY = edgeY;
              curZ = edgeZ;
              curS = dir > 0 ? 0 : dishProf.total;
              remStep = rawStep - distToEdge;
            } else if (
              Math.abs(edgeZ - prevZ) > 1e-4 &&
              !isStepPoseBlocked(ant, prevX, prevY, prevZ, edgeX, edgeY, prevZ, solidObjects, this.ants, world, targetFoodObj)
            ) {
              curX = edgeX;
              curY = edgeY;
              curZ = prevZ;
              edgeZ = prevZ;
              curS = dir > 0 ? 0 : dishProf.total;
              remStep = rawStep - distToEdge;
            } else {
              blocked = true;
              remStep = 0;
            }
          }
        }

        if (!blocked && remStep > 1e-6) {
          const subSteps = Math.max(1, Math.ceil(remStep / 0.45));
          const subDs = remStep / subSteps;
          const subDt = moveDt / subSteps;
          const dishMaxTurn = (isQueen ? 4.0 : 6.8) * subDt;
          let allowSubZ = true;
          for (let k = 1; k <= subSteps; k++) {
            const candS = curS + climbDir * subDs;
            let stepZ = allowSubZ ? edgeZ + ((nextZ - edgeZ) * k) / subSteps : curZ;
            let candX;
            let candY;
            let candAng;
            let candHeadAng;
            let candGasterAng;
            if ((candS < 0 && gx < dishProf.minX) || (candS > dishProf.total && gx > dishProf.maxX)) {
              const extra = candS < 0 ? -candS : candS - dishProf.total;
              candX = clamp(
                candS < 0 ? dishProf.minX - extra : dishProf.maxX + extra,
                WORLD.WALL_MARGIN_MM,
                WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM
              );
              candY = world.getSmoothWalkSurfaceYMM(candX) - clearance;
              candAng = climbDir > 0 ? 0 : Math.PI;
              candHeadAng = candAng;
              candGasterAng = candAng;
            } else {
              const nxt = sampleWaterDishProfile(dishProf, candS, climbDir);
              const headSmp = sampleWaterDishProfile(dishProf, candS + climbDir * (isQueen ? 1.15 : 0.70), climbDir);
              const gasterSmp = sampleWaterDishProfile(dishProf, candS - climbDir * (isQueen ? 1.35 : 0.80), climbDir);
              if (!enteringDish && dishProj.dist > 0.02) {
                const prevSmp = k === 1 ? dishProj : sampleWaterDishProfile(dishProf, curS, climbDir);
                const pullMax = 0.25 / subSteps;
                candX = curX + (nxt.x - prevSmp.x) + clamp(prevSmp.x - curX, -pullMax, pullMax);
                candY = curY + (nxt.y - prevSmp.y) + clamp(prevSmp.y - curY, -pullMax, pullMax);
              } else {
                candX = nxt.x;
                candY = nxt.y;
              }
              if (world.isSolidMM(candX, candY)) {
                if (!world.isSolidMM(nxt.x, nxt.y)) {
                  candX = nxt.x;
                  candY = nxt.y;
                } else {
                  const colIdx = clamp(world.mmToCellX(candX), 0, world.surfaceY.length - 1);
                  candY = Math.min(candY, world.surfaceY[colIdx] - 0.15);
                }
              }
              candAng = nxt.ang;
              candHeadAng = headSmp.ang;
              candGasterAng = gasterSmp.ang;
            }

            const savedA = ant.angle;
            const savedH = ant.headAngle;
            const savedG = ant.gasterAngle;
            ant.angle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, candAng), -dishMaxTurn, dishMaxTurn));
            const rawHead = wrapAngle(ant.headAngle + clamp(angleDiff(ant.headAngle, candHeadAng + headPosture), -dishMaxTurn * 1.3, dishMaxTurn * 1.3));
            ant.headAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, rawHead), -0.55, 0.55));
            const rawGaster = wrapAngle(ant.gasterAngle + clamp(angleDiff(ant.gasterAngle, candGasterAng), -dishMaxTurn * 1.2, dishMaxTurn * 1.2));
            ant.gasterAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, rawGaster), -0.45, 0.45));

            const neckX = candX + Math.cos(ant.angle) * (0.34 * s);
            const neckY = candY + Math.sin(ant.angle) * (0.34 * s);
            const headTipX = neckX + Math.cos(ant.headAngle) * (0.36 * s);
            const headTipY = neckY + Math.sin(ant.headAngle) * (0.36 * s);
            if (world.isSolidMM(headTipX, headTipY)) {
              const flatA = climbDir > 0 ? 0 : Math.PI;
              const preA = ant.angle;
              const preG = ant.gasterAngle;
              ant.angle = wrapAngle(preA + clamp(angleDiff(preA, flatA), -0.65, 0.65));
              ant.headAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, flatA), -0.55, 0.55));
              ant.gasterAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, preG), -0.45, 0.45));
              if (isStepPoseBlocked(ant, curX, curY, curZ, candX, candY, stepZ, solidObjects, this.ants, world, targetFoodObj)) {
                ant.angle = preA;
                ant.headAngle = wrapAngle(preA + clamp(angleDiff(preA, flatA), -0.55, 0.55));
                ant.gasterAngle = preG;
              }
            }

            if (isStepPoseBlocked(ant, curX, curY, curZ, candX, candY, stepZ, solidObjects, this.ants, world, targetFoodObj)) {
              if (
                allowSubZ &&
                Math.abs(stepZ - curZ) > 1e-4 &&
                !isStepPoseBlocked(ant, curX, curY, curZ, candX, candY, curZ, solidObjects, this.ants, world, targetFoodObj)
              ) {
                allowSubZ = false;
                stepZ = curZ;
              } else {
                ant.angle = savedA;
                ant.headAngle = savedH;
                ant.gasterAngle = savedG;
                blocked = true;
                break;
              }
            }
            curS = candS;
            curX = candX;
            curY = candY;
            curZ = stepZ;
          }
        }

        ant.x = curX;
        ant.y = curY;
        ant.z = curZ;
        if (blocked) {
          ant.speed *= 0.25;
          if (avoid) ant.targetZ = clamp(avoid.avoidZ, -zLim, zLim);
        }
        const movedDist = Math.hypot(ant.x - prevX, ant.y - prevY);
        ant.speed = Math.min(ant.speed, movedDist / Math.max(moveDt, 0.001));
        ant.legPhase += movedDist * legRate;
        if ((ant.state === ANT_STATE.RETURN_FOOD || ant.state === ANT_STATE.PATROL) && moveDt >= 0.05) {
          world.depositPheromone('home', ant.x, ant.y, 0.015);
        }
        return;
      }

      const slopeCos = Math.max(0.45, Math.abs(Math.cos(probeBodySlope)));
      const slopeFactor = 1 - 0.28 * Math.abs(Math.sin(probeBodySlope));
      const turnSlow = Math.max(0.35, 1 - Math.abs(turn) * 0.45);
      const targetSpeed = maxSpeed * turnSlow * slopeFactor;
      ant.speed = clamp(targetSpeed, ant.speed - decel * moveDt, ant.speed + accel * moveDt);
      const step = Math.min(horizDist, ant.speed * moveDt * slopeCos);
      const nextX = clamp(ant.x + dir * step, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
      const frontX = clamp(nextX + dir * (0.52 * s), 2, WORLD.WIDTH_MM - 2);
      const rearX = clamp(nextX - dir * (0.62 * s), 2, WORLD.WIDTH_MM - 2);
      const antRadZ = getAntBodyRadiusZ(ant);
      const activeZ = ant.z ?? 0;
      const targetFoodObj =
        ant.carrying === CARRY.NONE && (ant.state === ANT_STATE.HARVEST || ant.state === ANT_STATE.NECROPHORESIS)
          ? this._findNearestFoodNear(ant.targetX, ant.targetY, 3.5, false)
          : null;
      const senseProfile = getAntSensoryProfile(ant, world, env, this._lastLightMode);
      const perceivedSurf =
        !isQueen && (ant.surfacePlane || 0) !== 0
          ? perceiveNearbyAnts(ant, dir, 0, this.ants, world, senseProfile)
          : null;
      const surfGlassAvoid = perceivedSurf
        ? computeGlassPlaneAvoidance(ant, probeBodySlope, dir, 0, perceivedSurf, world, senseProfile)
        : null;
      if (surfGlassAvoid) {
        if (surfGlassAvoid.feelerActive) ant._feelerActive = true;
        if (surfGlassAvoid.closestBlocker) {
          applyYieldCue(
            computeSensoryYieldCue(ant, surfGlassAvoid.closestBlocker, dir, 0, this.ants, world, moveDt)
          );
          const steerDelta = angleDiff(probeBodySlope, surfGlassAvoid.steerAngle);
          ant._senseHeadYawTarget = clamp(-(ant.surfacePlane || 1) * steerDelta * 0.55, -0.28, 0.28);
        }
        if (surfGlassAvoid.wantDetachToSoil) {
          ant.surfaceHoldTimer = 0;
          ant._wantGlassDetach = true;
        }
      }
      const avoid = computeObstacleAvoidanceZ(ant, dir, 0, solidObjects, this.ants, world, targetFoodObj, {
        env,
        lightMode: this._lastLightMode,
        profile: senseProfile,
        ignoreAntId: getApproachQueenIgnoreId(),
      });
      if (avoid?.feelerActive) {
        ant._feelerActive = true;
      }
      if (avoid?.feelerBlockers?.length > 0) {
        for (const fb of avoid.feelerBlockers) {
          applyYieldCue(computeSensoryYieldCue(ant, fb, dir, 0, this.ants, world, moveDt));
        }
      }
      if (avoid?.closestAnt) {
        applyYieldCue(computeSensoryYieldCue(ant, avoid.closestAnt, dir, 0, this.ants, world, moveDt));
        if (avoid.feelerActive || !avoid.holdOnly) {
          const zBias = avoid.holdOnly
            ? Math.sign(avoid.closestAnt.dz || 0)
            : Math.sign(avoid.avoidZ - (ant.z ?? 0));
          ant._senseHeadYawTarget = clamp(-zBias * 0.24 * (ant.facingLeft ? -1 : 1), -0.28, 0.28);
        }
      }
      const surfMid = getClimbableSurfaceYAt(nextX, activeZ, world.getSmoothWalkSurfaceYMM(nextX), solidObjects, ant.id, antRadZ, world);
      const surfFront = getClimbableSurfaceYAt(frontX, activeZ, world.getSmoothWalkSurfaceYMM(frontX), solidObjects, ant.id, antRadZ, world);
      const surfRear = getClimbableSurfaceYAt(rearX, activeZ, world.getSmoothWalkSurfaceYMM(rearX), solidObjects, ant.id, antRadZ, world);

      // Bounded slope clearance with asymmetric vertical glide (lift promptly uphill, gentle downhill)
      const effClearance = clearance / Math.max(0.74, Math.abs(Math.cos(probeBodySlope)));
      const groundRef = Math.max(surfMid - 0.25, Math.min(surfMid, (surfFront + surfRear) * 0.5));
      const climbStandY = getAntClimbableStandY(ant, nextX, activeZ, world.getSmoothWalkSurfaceYMM(nextX), solidObjects, world);
      const targetY = Math.min(groundRef - effClearance, climbStandY);
      const horizStep = Math.abs(nextX - ant.x);
      const isHorizGlass =
        !isQueen && (ant.surfacePlane || 0) !== 0 && Math.abs(Math.sin(ant.angle)) < 0.65;
      const maxUpY = isHorizGlass ? Math.min(6.2 * moveDt, horizStep * 0.65) : 6.2 * moveDt;
      const maxDownY = isHorizGlass ? Math.min(5.5 * moveDt, horizStep * 0.65) : 5.5 * moveDt;
      let nextY = ant.y + clamp(targetY - ant.y, -maxUpY, maxDownY);
      if (world.isSolidMM(nextX, nextY)) {
        const colIdx = clamp(world.mmToCellX(nextX), 0, world.surfaceY.length - 1);
        nextY = Math.min(nextY, world.surfaceY[colIdx] - 0.15);
      }
      const headSlope = Math.atan2(surfFront - surfMid, (frontX - nextX) || dir * 0.01);
      const gasterSlope = Math.atan2(surfMid - surfRear, (nextX - rearX) || dir * 0.01);

      let headPosture = 0;
      if (ant.state === ANT_STATE.EXCAVATE_DIG || ant.state === ANT_STATE.HARVEST || ant.state === ANT_STATE.DRINK || ant.state === ANT_STATE.TROPHALLAXIS) {
        headPosture = dir * 0.14;
      } else if (ant.carrying !== CARRY.NONE) {
        headPosture = -dir * 0.09;
      }

      const prevX = ant.x;
      const prevY = ant.y;
      const prevZ = ant.z ?? 0;
      // Gently wander across cavity depth; walk along front/back glass rims over the water dish
      const onDishSpan = world.waterDish && Math.abs(nextX - world.waterDish.x) <= world.waterDish.widthMM * 0.54;
      const overOpenMouth =
        !onDishSpan &&
        !isQueen &&
        (world.isOpenShaftMouthAt(prevX) || world.isOpenShaftMouthAt(nextX));
      const approachingOpenMouth =
        overOpenMouth ||
        (!onDishSpan &&
          !isQueen &&
          (world.isOpenShaftMouthAt(nextX + dir * 6.5) ||
            world.isOpenShaftMouthAt(nextX + dir * 4.5) ||
            world.isOpenShaftMouthAt(nextX + dir * 2.5)));
      const nearEntrance = Math.abs(nextX - world.entranceX) < 6;
      const dishBoxSurf = getWaterDishBox(world);
      const pickClearMouthPane = (fromZ) => {
        const prefPane =
          (ant._mouthPaneTimer || 0) > 0 && (ant._mouthPane === 1 || ant._mouthPane === -1)
            ? ant._mouthPane
            : chooseBestGlassPane(ant, dir, 0, this.ants, world, senseProfile);
        const prefZ = prefPane === 1 ? -4.4 : 4.4;
        const oppPane = -prefPane;
        const oppZ = -prefZ;
        let chosen = prefPane;
        if (
          !isZPathClear(ant, fromZ, prefZ, world, this.ants, solidObjects, dishBoxSurf, {
            includeEnd: true,
            testSf: prefPane,
          })
        ) {
          if (
            isZPathClear(ant, fromZ, oppZ, world, this.ants, solidObjects, dishBoxSurf, {
              includeEnd: true,
              testSf: oppPane,
            })
          ) {
            chosen = oppPane;
          } else {
            const prefStepZ = clamp(fromZ + clamp(prefZ - fromZ, -0.45, 0.45), -4.4, 4.4);
            const oppStepZ = clamp(fromZ + clamp(oppZ - fromZ, -0.45, 0.45), -4.4, 4.4);
            const prefStepClear = isZPathClear(ant, fromZ, prefStepZ, world, this.ants, solidObjects, dishBoxSurf, {
              includeEnd: true,
            });
            const oppStepClear = isZPathClear(ant, fromZ, oppStepZ, world, this.ants, solidObjects, dishBoxSurf, {
              includeEnd: true,
            });
            if (oppStepClear && !prefStepClear) {
              chosen = oppPane;
            }
          }
        }
        ant._mouthPane = chosen;
        ant._mouthPaneTimer = 0.75;
        return chosen;
      };
      const zLim =
        (ant.surfacePlane || 0) !== 0 || Math.abs(ant.targetZ || 0) > 3.5
          ? 4.4
          : isQueen
          ? QUEEN_Z_LIMIT
          : onDishSpan
          ? 4.35
          : approachingOpenMouth
          ? 4.4
          : 4.15;
      let zDriftRate = 2.6;
      if (onDishSpan) {
        if (ant.state === ANT_STATE.DRINK) {
          ant.targetZ = clamp(prevZ, -2.6, 2.6);
        } else {
          ant.targetZ = prevZ >= 0 ? 4.20 : -4.20;
        }
      } else if (approachingOpenMouth && (ant.surfacePlane || 0) === 0) {
        const mouthPane = pickClearMouthPane(prevZ);
        ant.targetZ = mouthPane === 1 ? -4.4 : 4.4;
        zDriftRate = 8.5;
      } else if (avoid && !avoid.holdOnly) {
        ant.targetZ = clamp(avoid.avoidZ, -zLim, zLim);
        zDriftRate = 5.4 * avoid.urgency;
      } else if (avoid) {
        ant.targetZ = prevZ;
        zDriftRate = 2.6;
      } else if ((ant._avoidZLockTimer || 0) > 0) {
        zDriftRate = 2.6;
      } else if (
        (ant.state === ANT_STATE.HARVEST || (ant.state === ANT_STATE.NECROPHORESIS && ant.carrying === CARRY.NONE)) &&
        Number.isFinite(ant._approachFoodZ)
      ) {
        ant.targetZ = clamp(ant._approachFoodZ, -3.2, 3.2);
      } else if (ant.state === ANT_STATE.RETURN_FOOD && Number.isFinite(ant._approachDepositZ)) {
        ant.targetZ = clamp(ant._approachDepositZ, -2.8, 2.8);
      } else if (ant._approachQueenFeed && Number.isFinite(ant._approachQueenZ)) {
        ant.targetZ = clamp(ant._approachQueenZ, -zLim, zLim);
        zDriftRate = 4.2;
      } else if (nearEntrance && !world.isOpenShaftMouthAt(world.entranceX)) {
        ant._approachFoodZ = null;
        ant.targetZ = clamp((ant.targetZ ?? 0) * 0.85, -1.2, 1.2);
      } else {
        if (ant.state !== ANT_STATE.HARVEST && ant.state !== ANT_STATE.NECROPHORESIS) ant._approachFoodZ = null;
        if (ant.state !== ANT_STATE.RETURN_FOOD) ant._approachDepositZ = null;
        if (rng.chance(0.03)) {
          ant.targetZ = isQueen ? clamp(rng.range(1.6, 2.8), -QUEEN_Z_LIMIT, QUEEN_Z_LIMIT) : clamp(rng.range(-3.0, 3.0), -3.2, 3.2);
        }
      }
      const tgtZ = clamp(ant.targetZ ?? prevZ, -zLim, zLim);
      const urgentZ = Boolean(onDishSpan || approachingOpenMouth || (avoid && !avoid.holdOnly));
      let adjNextX = nextX;
      let adjNextY = nextY;
      let maxDz =
        avoid && !avoid.holdOnly
          ? Math.min(0.45, Math.min(zDriftRate * moveDt, Math.max(step * 0.85, 3.6 * moveDt)))
          : urgentZ
          ? Math.min(zDriftRate * moveDt, Math.max(step * 0.78, 1.6 * moveDt))
          : Math.min(zDriftRate * moveDt, Math.max(0.05 * moveDt, step * 0.45));
      let activeSidestepZ = false;
      if (!onDishSpan && avoid && !avoid.holdOnly && avoid.blockedForward && Math.abs(avoid.avoidZ - prevZ) > 0.28) {
        const closeBlocker = avoid.closestAnt && avoid.closestAnt.fwd < 5.2;
        if (closeBlocker) {
          const sidestepScale = clamp(1 - Math.abs(avoid.avoidZ - prevZ) * 0.16, 0.50, 0.88);
          const sdStep = Math.min(horizDist, Math.max(step, maxSpeed * 0.55 * moveDt) * sidestepScale);
          adjNextX = clamp(prevX + dir * sdStep, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
          const sdMid = getClimbableSurfaceYAt(
            adjNextX,
            activeZ,
            world.getSmoothWalkSurfaceYMM(adjNextX),
            solidObjects,
            ant.id,
            antRadZ,
            world
          );
          const sdClimb = getAntClimbableStandY(
            ant,
            adjNextX,
            activeZ,
            world.getSmoothWalkSurfaceYMM(adjNextX),
            solidObjects,
            world
          );
          const sdTargetY = Math.min(sdMid - effClearance, sdClimb);
          adjNextY = ant.y + clamp(sdTargetY - ant.y, -6.2 * moveDt, 5.5 * moveDt);
          if (world.isSolidMM(adjNextX, adjNextY)) {
            const colIdx = clamp(world.mmToCellX(adjNextX), 0, world.surfaceY.length - 1);
            adjNextY = Math.min(adjNextY, world.surfaceY[colIdx] - 0.15);
          }
        }
        maxDz = Math.min(Math.max(zDriftRate, 6.2) * moveDt, maxSpeed * moveDt * 0.90);
        activeSidestepZ = true;
      } else if (!onDishSpan && avoid?.allZBlocked) {
        const blkStep = Math.min(horizDist, maxSpeed * 0.55 * moveDt * slopeCos);
        adjNextX = clamp(prevX + dir * blkStep, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
        const blkMid = getClimbableSurfaceYAt(
          adjNextX,
          activeZ,
          world.getSmoothWalkSurfaceYMM(adjNextX),
          solidObjects,
          ant.id,
          antRadZ,
          world
        );
        const blkClimb = getAntClimbableStandY(
          ant,
          adjNextX,
          activeZ,
          world.getSmoothWalkSurfaceYMM(adjNextX),
          solidObjects,
          world
        );
        adjNextY = ant.y + clamp(Math.min(blkMid - effClearance, blkClimb) - ant.y, -6.2 * moveDt, 5.5 * moveDt);
        if (world.isSolidMM(adjNextX, adjNextY)) {
          const colIdx = clamp(world.mmToCellX(adjNextX), 0, world.surfaceY.length - 1);
          adjNextY = Math.min(adjNextY, world.surfaceY[colIdx] - 0.15);
        }
        if (avoid.closestAnt) {
          ant._feelerActive = true;
          applyYieldCue(computeSensoryYieldCue(ant, avoid.closestAnt, dir, 0, this.ants, world, moveDt));
        }
      }
      if (
        approachingOpenMouth &&
        (ant.surfacePlane || 0) === 0 &&
        Math.abs(tgtZ - prevZ) > 0.6 &&
        world.isOpenShaftMouthAt(prevX + dir * Math.max(2.0, step + 1.2))
      ) {
        const xyScale = Math.max(0.30, 1 - Math.abs(tgtZ - prevZ) * 0.22);
        adjNextX = prevX + (nextX - prevX) * xyScale;
        const adjMid = getClimbableSurfaceYAt(
          adjNextX,
          activeZ,
          world.getSmoothWalkSurfaceYMM(adjNextX),
          solidObjects,
          ant.id,
          antRadZ,
          world
        );
        const adjClimb = getAntClimbableStandY(
          ant,
          adjNextX,
          activeZ,
          world.getSmoothWalkSurfaceYMM(adjNextX),
          solidObjects,
          world
        );
        const adjTargetY = Math.min(adjMid - effClearance, adjClimb);
        adjNextY = ant.y + clamp(adjTargetY - ant.y, -6.2 * moveDt, 5.5 * moveDt);
        if (world.isSolidMM(adjNextX, adjNextY)) {
          const colIdx = clamp(world.mmToCellX(adjNextX), 0, world.surfaceY.length - 1);
          adjNextY = Math.min(adjNextY, world.surfaceY[colIdx] - 0.15);
        }
        maxDz = Math.min(maxSpeed * moveDt * 0.95, Math.abs(tgtZ - prevZ));
      }
      const stepZLim = Math.max(zLim, Math.min(4.4, Math.abs(prevZ)));
      let nextZ = clamp(prevZ + clamp(tgtZ - prevZ, -maxDz, maxDz), -stepZLim, stepZLim);
      let pitchedSurfGlass = false;
      if (
        !isQueen &&
        (ant.surfacePlane || 0) !== 0 &&
        surfGlassAvoid &&
        Math.abs(angleDiff(probeBodySlope, surfGlassAvoid.steerAngle)) > 0.08
      ) {
        const candAng = wrapAngle(
          ant.angle + clamp(angleDiff(ant.angle, surfGlassAvoid.steerAngle), -maxTurn * 1.4, maxTurn * 1.4)
        );
        if (
          Math.cos(candAng) * dir > 0.12 &&
          !wouldAntOverlapAt(
            { ...ant, angle: candAng, headAngle: candAng, gasterAngle: candAng, _frameSync: null },
            prevX,
            prevY,
            prevZ,
            null,
            this.ants,
            null
          ) &&
          !isAntGasterSoilBlocked(
            { ...ant, angle: candAng, headAngle: candAng, gasterAngle: candAng, _frameSync: null },
            world,
            candAng,
            candAng,
            { x: prevX, y: prevY, z: prevZ }
          )
        ) {
          ant.angle = candAng;
        }
        const gStep = step * surfGlassAvoid.speedScale;
        const gxCand = clamp(
          prevX + Math.cos(ant.angle) * gStep,
          WORLD.WALL_MARGIN_MM,
          WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM
        );
        const gyCand = clamp(prevY + Math.sin(ant.angle) * gStep, 4, surfMid - effClearance + 0.25);
        if (!world.isSolidMM(gxCand, gyCand) && Math.cos(ant.angle) * dir > 0.12) {
          adjNextX = gxCand;
          adjNextY = gyCand;
          pitchedSurfGlass = true;
        }
      }
      if (
        !onDishSpan &&
        !isQueen &&
        (ant.surfacePlane || 0) === 0 &&
        Math.abs(nextZ) < 4.0 &&
        !world.isSolidMM(adjNextX, adjNextY)
      ) {
        const curHasSoil = world.hasSoilFootSupport(prevX, prevY, ant.angle, ant.facingLeft, clearance, s);
        const candHasSoil =
          world.hasSoilFootSupport(adjNextX, adjNextY, ant.angle, ant.facingLeft, clearance, s) ||
          hasSolidObjectFootSupport({ ...ant, x: adjNextX, y: adjNextY, z: nextZ }, solidObjects, clearance);
        if (curHasSoil && !candHasSoil) {
          const edgePane = pickClearMouthPane(prevZ);
          const glassZ = edgePane === 1 ? -4.4 : 4.4;
          const approachStep = Math.min(Math.max(maxSpeed * moveDt * 0.95, 0.35), 0.52);
          const slideZ = clamp(prevZ + clamp(glassZ - prevZ, -approachStep, approachStep), -4.4, 4.4);
          ant.targetZ = glassZ;
          adjNextX = prevX;
          adjNextY = prevY;
          nextZ = slideZ;
          activeSidestepZ = true;
        }
      }
      let clamped = clampStepAgainstObstacles(
        ant,
        prevX,
        prevY,
        prevZ,
        adjNextX,
        adjNextY,
        nextZ,
        solidObjects,
        this.ants,
        world,
        targetFoodObj
      );
      if (
        clamped.blocked &&
        !isQueen &&
        (ant.surfacePlane || 0) !== 0 &&
        Math.hypot(clamped.x - prevX, clamped.y - prevY) < step * 0.25
      ) {
        const upSign = dir > 0 ? -1 : 1;
        let bestGlass = null;
        let bestGlassXY = Math.hypot(clamped.x - prevX, clamped.y - prevY);
        for (const dA of [0.35 * upSign, 0.65 * upSign]) {
          const nextAng = wrapAngle(ant.angle + dA);
          if (Math.cos(nextAng) * dir <= 0.12) continue;
          const cx = clamp(
            prevX + Math.cos(nextAng) * step,
            WORLD.WALL_MARGIN_MM,
            WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM
          );
          const cy = clamp(prevY + Math.sin(nextAng) * step, 4, WORLD.HEIGHT_MM - 4);
          if (world.isSolidMM(cx, cy)) continue;
          const nextHead = wrapAngle(nextAng + clamp(angleDiff(nextAng, ant.headAngle ?? nextAng), -0.60, 0.60));
          const nextGaster = wrapAngle(nextAng + clamp(angleDiff(nextAng, ant.gasterAngle ?? nextAng), -0.76, 0.76));
          const probe = { ...ant, angle: nextAng, headAngle: nextHead, gasterAngle: nextGaster, _frameSync: undefined };
          const candClamped = clampStepAgainstObstacles(
            probe,
            prevX,
            prevY,
            prevZ,
            cx,
            cy,
            prevZ,
            solidObjects,
            this.ants,
            world,
            targetFoodObj
          );
          const candXY = Math.hypot(candClamped.x - prevX, candClamped.y - prevY);
          if (
            candXY > bestGlassXY + 0.05 &&
            !isAntGasterSoilBlocked(probe, world, nextAng, nextGaster, {
              x: candClamped.x,
              y: candClamped.y,
              z: candClamped.z,
            })
          ) {
            bestGlassXY = candXY;
            bestGlass = { clamped: candClamped, ang: nextAng, head: nextHead, gaster: nextGaster };
          }
        }
        if (bestGlass) {
          clamped = bestGlass.clamped;
          ant.angle = bestGlass.ang;
          ant.headAngle = bestGlass.head;
          ant.gasterAngle = bestGlass.gaster;
          pitchedSurfGlass = true;
        }
      }
      ant.x = clamped.x;
      ant.y = clamped.y;
      ant.z = clamped.z;
      if (clamped.blocked && !isQueen && Math.hypot(ant.x - prevX, ant.y - prevY, ant.z - prevZ) < 0.03) {
        for (const o of this.ants) {
          if (
            o.id === ant.id ||
            o.caste !== CASTE.WORKER ||
            o.state !== ANT_STATE.REST ||
            (o.speed || 0) >= 0.45 ||
            (o.pauseKind || 0) >= 4 ||
            (o.turnProgress ?? -1) >= 0
          ) {
            continue;
          }
          if (Math.abs(o.x - ant.x) >= 4.5 || Math.abs(o.y - ant.y) >= 3.5) continue;
          const oz = o.z ?? 0;
          if (Math.abs(oz - nextZ) >= 2.2 && Math.abs(oz - prevZ) >= 2.2) continue;
          applyYieldCue({
            target: o,
            yieldDirZ: oz >= prevZ ? 1 : -1,
            awayDirX: Math.sign(o.x - ant.x) || dir,
            bumpDt: Math.max(0.05, moveDt * 1.5),
            relocateRest: true,
          });
        }
      }
      if (clamped.blocked) {
        ant.speed *= Math.abs(ant.z - prevZ) > 0.05 ? 0.60 : 0.30;
        if (avoid) ant.targetZ = clamp(avoid.avoidZ, -zLim, zLim);
      }
      if (
        !pitchedSurfGlass &&
        !isQueen &&
        (ant.surfacePlane || 0) !== 0 &&
        clamped.y - prevY > 0.04
      ) {
        const surfYHere = world.getSurfaceYMM(clamped.x);
        const stepDx = clamped.x - prevX;
        const stepDy = clamped.y - prevY;
        const remainingDrop = surfYHere - clearance - clamped.y;
        if (
          clamped.y < surfYHere - 1.5 &&
          remainingDrop > stepDy * 2.5 &&
          Math.hypot(stepDx, stepDy) > 0.05 &&
          stepDy > Math.abs(stepDx) * 1.1
        ) {
          const descAng = Math.atan2(stepDy, stepDx);
          if (Math.cos(descAng) * dir > 0.05) {
            const maxPitchStep = Math.min(maxTurn * 1.5, 0.32);
            const candAng = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, descAng), -maxPitchStep, maxPitchStep));
            const candPts = this.getAntSegmentPoints(ant, candAng, candAng, candAng);
            if (
              !world.isSolidMM(candPts.headX, candPts.headY) &&
              !this._isGasterSolid(candPts, world) &&
              !wouldAntOverlapAt(
                { ...ant, angle: candAng, headAngle: candAng, gasterAngle: candAng, _frameSync: null },
                ant.x,
                ant.y,
                ant.z ?? 0,
                solidObjects,
                this.ants,
                getWaterDishBox(world)
              )
            ) {
              ant.angle = candAng;
              pitchedSurfGlass = true;
            }
          }
        }
      }
      if (!pitchedSurfGlass) {
        ant.angle = wrapAngle(ant.angle + clamp(turn, -maxTurn, maxTurn));
      }
      // facingLeft is governed cleanly by isReversal -> _startPivotTurn; never snap mid-exit.
      const prevHead = ant.headAngle ?? ant.angle;
      const prevGaster = ant.gasterAngle ?? ant.angle;
      const tgtHead = pitchedSurfGlass ? wrapAngle(ant.angle + headPosture) : headSlope + headPosture;
      const tgtGaster = pitchedSurfGlass ? ant.angle : gasterSlope;
      ant.headAngle = wrapAngle(prevHead + clamp(angleDiff(prevHead, tgtHead), -maxTurn * 1.4, maxTurn * 1.4));
      ant.gasterAngle = wrapAngle(prevGaster + clamp(angleDiff(prevGaster, tgtGaster), -maxTurn * 0.9, maxTurn * 0.9));
      const movedDist = Math.hypot(
        ant.x - prevX,
        ant.y - prevY,
        approachingOpenMouth || activeSidestepZ || (avoid && !avoid.holdOnly) ? ant.z - prevZ : 0
      );
      dampTravelDirZ();
      ant.speed = Math.min(ant.speed, movedDist / Math.max(moveDt, 0.001));
      ant.legPhase += movedDist * legRate;
      if ((ant.state === ANT_STATE.RETURN_FOOD || ant.state === ANT_STATE.PATROL) && moveDt >= 0.05) {
        world.depositPheromone('home', ant.x, ant.y, 0.015);
      }
    } else {
      // Underground 360° smooth steering with floor/wall hugging, two-way lane passing & sight/feelers
      let steerTargetX = gx;
      let steerTargetY = gy;
      const gLen = Math.hypot(gx - ant.x, gy - ant.y) || 1;
      const dirX = (gx - ant.x) / gLen;
      const dirY = (gy - ant.y) / gLen;
      const perpX = -dirY;
      const perpY = (gx - ant.x) / gLen;
      const senseProfile = getAntSensoryProfile(ant, world, env, this._lastLightMode);
      let glassAvoid = null;
      let ugAvoid = null;
      let needsYield = false;
      let yieldPriorityBackoff = false;
      let yieldOtherOnBackGlass = false;

      if ((ant.surfacePlane || 0) !== 0) {
        const perceived = perceiveNearbyAnts(ant, dirX, dirY, this.ants, world, senseProfile);
        glassAvoid = computeGlassPlaneAvoidance(
          ant,
          Math.atan2(gy - ant.y, gx - ant.x),
          dirX,
          dirY,
          perceived,
          world,
          senseProfile
        );
        if (glassAvoid) {
          if (glassAvoid.feelerActive) ant._feelerActive = true;
          const lookDist = Math.min(gLen, 5.0);
          steerTargetX = ant.x + Math.cos(glassAvoid.steerAngle) * lookDist;
          steerTargetY = ant.y + Math.sin(glassAvoid.steerAngle) * lookDist;
          maxSpeed *= glassAvoid.speedScale;
          if (glassAvoid.closestBlocker) {
            applyYieldCue(
              computeSensoryYieldCue(ant, glassAvoid.closestBlocker, dirX, dirY, this.ants, world, moveDt)
            );
            const steerDelta = angleDiff(Math.atan2(gy - ant.y, gx - ant.x), glassAvoid.steerAngle);
            ant._senseHeadYawTarget = clamp(-(ant.surfacePlane || 1) * steerDelta * 0.55, -0.28, 0.28);
          }
          if (glassAvoid.wantDetachToSoil) {
            ant.surfaceHoldTimer = 0;
          }
        }
      }

      const rawUgFloorY = world.findFloorYMM(ant.x, ant.y, 9.0);
      const antRadZUg = getAntBodyRadiusZ(ant);
      const activeUgZ = ant.z ?? 0;
      const climbTopHere =
        !isQueen && rawUgFloorY !== null
          ? getClimbableSurfaceYAt(ant.x, activeUgZ, rawUgFloorY, solidObjects, ant.id, antRadZUg, world)
          : rawUgFloorY;
      const hasPileUnder = !isQueen && rawUgFloorY !== null && climbTopHere < rawUgFloorY - 0.15;
      const onFoodPileNow = !isQueen && (hasPileUnder || hasSolidObjectFootSupport(ant, solidObjects, clearance));
      if (onFoodPileNow && ant.state !== ANT_STATE.NURSE) {
        ant._pileStepOffTimer = 0.40;
      }
      const nearFoodPileNow =
        onFoodPileNow ||
        (!isQueen &&
          ant.state !== ANT_STATE.NURSE &&
          (ant._pileStepOffTimer || 0) > 0 &&
          rawUgFloorY !== null &&
          rawUgFloorY - ant.y <= 5.5);
      const foodCacheWalk =
        onFoodPileNow && !isQueen && (ant.surfacePlane || 0) === 0 && ant.state !== ANT_STATE.NURSE;
      const aheadX = clamp(ant.x + dirX * 4.5, 3, WORLD.WIDTH_MM - 3);
      const aheadY = clamp(ant.y + dirY * 4.5, 4, WORLD.HEIGHT_MM - 4);
      const farAheadX = clamp(ant.x + dirX * 7.5, 3, WORLD.WIDTH_MM - 3);
      const farAheadY = clamp(ant.y + dirY * 7.5, 4, WORLD.HEIGHT_MM - 4);
      const hasWalkableAhead = (px, py, distAhead = 4.5) => {
        if (world.hasSoilFootSupport(px, py, ant.angle, ant.facingLeft, clearance, s)) return true;
        if (hasSolidObjectFootSupport({ ...ant, x: px, y: py }, solidObjects, clearance)) return true;
        if (nearFoodPileNow && Math.abs(dirY) < 0.78) {
          const maxDrop = distAhead <= 2.5 ? 3.5 : Math.max(4.0, distAhead * 0.85);
          const fAhead = world.findFloorYMM(px, py, 12.0);
          if (fAhead !== null) {
            const cAhead = getAntClimbableStandY(ant, px, ant.z ?? 0, fAhead, solidObjects, world);
            if (cAhead - py <= maxDrop) {
              const midX = (ant.x + px) * 0.5;
              const midY = (ant.y + py) * 0.5;
              const fMid = world.findFloorYMM(midX, midY, 12.0);
              if (fMid !== null) {
                const cMid = getAntClimbableStandY(ant, midX, ant.z ?? 0, fMid, solidObjects, world);
                if (cMid - ant.y <= maxDrop * 0.90) return true;
              }
            }
          }
        }
        return false;
      };
      const approachingVoid =
        (ant.surfacePlane || 0) === 0 &&
        !world.isSolidMM(aheadX, aheadY) &&
        (!hasWalkableAhead(aheadX, aheadY, 4.5) ||
          (!world.isSolidMM(farAheadX, farAheadY) && !hasWalkableAhead(farAheadX, farAheadY, 7.5)));
      const zLim =
        (ant.surfacePlane || 0) !== 0 || approachingVoid || Math.abs(ant.targetZ || 0) > 3.5
          ? 4.4
          : isQueen
          ? QUEEN_Z_LIMIT
          : 3.8;
      const ugTargetFoodObj =
        ant.carrying === CARRY.NONE && (ant.state === ANT_STATE.HARVEST || ant.state === ANT_STATE.NECROPHORESIS)
          ? this._findNearestFoodNear(ant.targetX, ant.targetY, 3.5, false)
          : null;
      if ((ant.surfacePlane || 0) === 0) {
        ugAvoid = computeObstacleAvoidanceZ(ant, dirX, dirY, solidObjects, this.ants, world, ugTargetFoodObj, {
          env,
          lightMode: this._lastLightMode,
          profile: senseProfile,
          ignoreAntId: getApproachQueenIgnoreId(),
        });
        if (ugAvoid?.feelerActive) {
          ant._feelerActive = true;
        }
        if (ugAvoid?.feelerBlockers?.length > 0) {
          for (const fb of ugAvoid.feelerBlockers) {
            applyYieldCue(
              computeSensoryYieldCue(ant, fb, dirX, dirY, this.ants, world, moveDt)
            );
          }
        }
        if (ugAvoid?.closestAnt) {
          applyYieldCue(
            computeSensoryYieldCue(ant, ugAvoid.closestAnt, dirX, dirY, this.ants, world, moveDt)
          );
          if (ugAvoid.feelerActive || !ugAvoid.holdOnly) {
            const zBias = ugAvoid.holdOnly
              ? Math.sign(ugAvoid.closestAnt.dz || 0)
              : Math.sign(ugAvoid.avoidZ - (ant.z ?? 0));
            ant._senseHeadYawTarget = clamp(-zBias * 0.24 * (ant.facingLeft ? -1 : 1), -0.28, 0.28);
          }
        }
        if (ugAvoid?.allZBlocked) {
          needsYield = true;
          if (
            ugAvoid.closestAnt &&
            ugAvoid.closestAnt.oncoming &&
            ugAvoid.closestAnt.distXY < 3.4 &&
            ant.caste !== CASTE.QUEEN &&
            ant.carrying === CARRY.NONE &&
            (ugAvoid.closestAnt.oIsQueen || ugAvoid.closestAnt.other.carrying !== CARRY.NONE)
          ) {
            yieldPriorityBackoff = true;
            const o = ugAvoid.closestAnt.other;
            yieldOtherOnBackGlass =
              o.surfacePlane === 1 ||
              (o.z ?? 0) < -2.5 ||
              o.carrying === CARRY.SOIL ||
              o.carrying === CARRY.CORPSE ||
              o.carrying === CARRY.CHAFF;
          }
        }
      }
      let ugZDriftRate = 3.2;
      if (ugAvoid && !ugAvoid.holdOnly) {
        ant.targetZ = clamp(ugAvoid.avoidZ, -zLim, zLim);
        ugZDriftRate = 5.4 * ugAvoid.urgency;
      } else if (approachingVoid) {
        const voidPane = chooseBestGlassPane(ant, dirX, dirY, this.ants, world, senseProfile);
        ant.targetZ = voidPane === 1 ? -4.4 : 4.4;
        ugZDriftRate = 9.0;
      } else if (ugAvoid) {
        ant.targetZ = ant.z ?? 0;
        ugZDriftRate = 2.8;
      } else if ((ant._avoidZLockTimer || 0) > 0) {
        ugZDriftRate = 2.8;
      } else if (
        (ant.state === ANT_STATE.HARVEST || (ant.state === ANT_STATE.NECROPHORESIS && ant.carrying === CARRY.NONE)) &&
        Number.isFinite(ant._approachFoodZ)
      ) {
        ant.targetZ = clamp(ant._approachFoodZ, -zLim, zLim);
      } else if (ant.state === ANT_STATE.RETURN_FOOD && Number.isFinite(ant._approachDepositZ)) {
        ant.targetZ = clamp(ant._approachDepositZ, -zLim, zLim);
      } else if (ant._approachQueenFeed && Number.isFinite(ant._approachQueenZ)) {
        ant.targetZ = clamp(ant._approachQueenZ, -zLim, zLim);
        ugZDriftRate = 4.2;
      } else if (isQueen) {
        ant.targetZ = QUEEN_FORWARD_Z;
      } else if (ant.state === ANT_STATE.REST) {
        ant._approachFoodZ = null;
        ant._approachDepositZ = null;
        if (!isDarkMove) ant._restTargetZ = null;
        ant.targetZ = Number.isFinite(ant._restTargetZ)
          ? clamp(ant._restTargetZ, -3.2, 3.2)
          : clamp(((ant.id * 17) % 13 - 6) * 0.5, -3.2, 3.2);
      } else {
        ant._restTargetZ = null;
        if (ant.state !== ANT_STATE.HARVEST && ant.state !== ANT_STATE.NECROPHORESIS) ant._approachFoodZ = null;
        if (ant.state !== ANT_STATE.RETURN_FOOD) ant._approachDepositZ = null;
        if (rng.chance(0.02)) {
          ant.targetZ = rng.range(-3.0, 3.0);
        }
      }
      if (needsYield && !glassAvoid) {
        if (foodCacheWalk && Math.abs(dirY) < 0.65) {
          maxSpeed *= 0.45;
          if (yieldPriorityBackoff) {
            ant.targetZ = yieldOtherOnBackGlass ? 3.2 : -3.2;
          } else if (ugAvoid && ugAvoid.closestAnt) {
            const cdz = ugAvoid.closestAnt.dz || 0;
            if ((ant._avoidZLockTimer || 0) <= 0 || !ant._pileYieldZSign) {
              ant._pileYieldZSign = Math.abs(cdz) > 0.30 ? (cdz > 0 ? -1 : 1) : (ant.id % 2 === 0 ? 1 : -1);
              ant._avoidZLockTimer = 0.55;
            }
            ant.targetZ = clamp((ant.z ?? 0) + ant._pileYieldZSign * 1.4, -3.2, 3.2);
          }
        } else {
          const localLen = Math.min(gLen, 5.5);
          const off = 1.5;
          const clearDist = 2.2;
          const baseX = ant.x + dirX * localLen;
          const baseY = ant.y + dirY * localLen;
          const plusOpen =
            !world.isSolidMM(ant.x + perpX * clearDist, ant.y + perpY * clearDist) &&
            !world.isSolidMM(baseX + perpX * off, baseY + perpY * off);
          const minusOpen =
            !world.isSolidMM(ant.x - perpX * clearDist, ant.y - perpY * clearDist) &&
            !world.isSolidMM(baseX - perpX * off, baseY - perpY * off);
          if (plusOpen && (!minusOpen || ant.id % 2 === 0)) {
            steerTargetX = baseX + perpX * off;
            steerTargetY = baseY + perpY * off;
          } else if (minusOpen) {
            steerTargetX = baseX - perpX * off;
            steerTargetY = baseY - perpY * off;
          } else if (yieldPriorityBackoff) {
            ant.targetZ = yieldOtherOnBackGlass ? 3.6 : -3.6;
            maxSpeed *= 0.45;
          }
        }
      }

      const baseDesired = Math.atan2(steerTargetY - ant.y, steerTargetX - ant.x);
      const reachingDigFace =
        ant.state === ANT_STATE.EXCAVATE_SEEK &&
        ant.digTargetX !== null &&
        dist(ant.x, ant.y, ant.digTargetX, ant.digTargetY) < 6.0;

      let floorStandY = null;
      let verticalWallTargetX = null;
      const ugFloorY =
        !reachingDigFace && !glassAvoid && rawUgFloorY !== null && (hasPileUnder || rawUgFloorY - ant.y <= 7.5)
          ? rawUgFloorY
          : null;
      const climbingToGoal = steerTargetY < ant.y - 0.55 || (usingDetour && gy < ant.y - 0.35);
      let effClearanceUg = clearance;
      if (!reachingDigFace && !glassAvoid) {
        const onHorizFloorOrPile =
          ugFloorY !== null &&
          (Math.abs(Math.sin(baseDesired)) < 0.55 ||
            (hasPileUnder &&
              Math.abs(steerTargetX - ant.x) > (ant.state === ANT_STATE.NURSE ? 0.5 : 0.08) &&
              steerTargetY >= ugFloorY - 5.5 &&
              steerTargetY <= ugFloorY + 2.5));
        if (onHorizFloorOrPile) {
          // Horizontal / sloped tunnel, chamber floor & climbable food-pile contour following
          const hDir = steerTargetX >= ant.x ? 1 : -1;
          const fx = clamp(ant.x + hDir * (0.52 * s), 2, WORLD.WIDTH_MM - 2);
          const rx = clamp(ant.x - hDir * (0.52 * s), 2, WORLD.WIDTH_MM - 2);
          const floorSearchD = hasPileUnder ? 9.0 : 7.5;
          const fFront = world.findFloorYMM(fx, ant.y, floorSearchD);
          const fRear = world.findFloorYMM(rx, ant.y, floorSearchD);
          const validF = fFront !== null && Math.abs(fFront - ugFloorY) <= 3.5 ? fFront : ugFloorY;
          const validR = fRear !== null && Math.abs(fRear - ugFloorY) <= 3.5 ? fRear : ugFloorY;
          const surfMid = isQueen ? ugFloorY : climbTopHere;
          const surfFront = isQueen
            ? validF
            : getClimbableSurfaceYAt(fx, activeUgZ, validF, solidObjects, ant.id, antRadZUg, world);
          const surfRear = isQueen
            ? validR
            : getClimbableSurfaceYAt(rx, activeUgZ, validR, solidObjects, ant.id, antRadZUg, world);
          const baseHorizUg = hDir > 0 ? 0 : Math.PI;
          const rawSlope = Math.atan2(surfFront - surfRear, fx - rx || hDir * 0.01);
          const clampedSlope = wrapAngle(baseHorizUg + clamp(angleDiff(baseHorizUg, rawSlope), -0.78, 0.78));
          const effClearance = hasPileUnder
            ? clearance / Math.max(0.65, Math.abs(Math.cos(clampedSlope)))
            : clearance / Math.max(0.58, Math.abs(Math.cos(rawSlope)));
          effClearanceUg = effClearance;
          const groundRef = Math.max(
            surfMid - (hasPileUnder ? 0.25 : 0.35),
            Math.min(surfMid, (surfFront + surfRear) * 0.5)
          );
          const ceilY = world.findCeilingYMM(ant.x, ant.y, 7.5);
          const climbStandY = getAntClimbableStandY(
            ant,
            ant.x,
            activeUgZ,
            hasPileUnder ? ugFloorY : groundRef,
            solidObjects,
            world
          );
          let standY = Math.min(groundRef - effClearance, climbStandY);
          if (ceilY !== null && standY < ceilY + clearance) {
            standY = Math.max(ceilY + 0.5, (ceilY + groundRef) * 0.5);
          }
          const lookX = clamp(ant.x + hDir * Math.min(Math.abs(steerTargetX - ant.x), 2.5), 2, WORLD.WIDTH_MM - 2);
          const lookFloorY = world.findFloorYMM(lookX, ant.y, 9.0) ?? ugFloorY;
          let lookStandY = isQueen
            ? lookFloorY - clearance
            : getAntClimbableStandY(ant, lookX, activeUgZ, lookFloorY, solidObjects, world);
          const lookCeilY = world.findCeilingYMM(lookX, ant.y, 7.5);
          if (lookCeilY !== null && lookStandY < lookCeilY + clearance) {
            lookStandY = Math.max(lookCeilY + 0.5, (lookCeilY + lookFloorY) * 0.5);
          }
          const aheadFloorBlocked =
            world.isSolidMM(ant.x + hDir * (0.45 * s), standY) ||
            world.isSolidMM(ant.x + hDir * (0.78 * s), standY) ||
            world.isSolidMM(ant.x + hDir * (0.78 * s), standY + 0.35);
          if (
            (!climbingToGoal || (hasPileUnder && steerTargetY > standY - 0.15)) &&
            !aheadFloorBlocked &&
            !world.isSolidMM(ant.x, standY) &&
            (Math.abs(standY - gy) < 4.5 || hasPileUnder)
          ) {
            floorStandY = standY;
            if (hasPileUnder && steerTargetY >= ugFloorY - 5.5 && steerTargetY <= ugFloorY + 2.5) {
              const maxPitchDy = Math.abs(steerTargetX - ant.x) * 0.45;
              steerTargetY = clamp(lookStandY, ant.y - maxPitchDy, ant.y + maxPitchDy);
            } else if (hasPileUnder || (!isQueen && lookStandY < lookFloorY - clearance - 0.1 && lookStandY < steerTargetY - 0.15)) {
              steerTargetY = Math.min(steerTargetY, lookStandY);
            } else {
              steerTargetY = steerTargetY * 0.5 + standY * 0.5;
            }
          }
        } else if (
          (ant.surfacePlane || 0) === 0 &&
          Math.abs(Math.sin(baseDesired)) >= 0.82 &&
          !needsYield &&
          ant.y >= natEntY + 3.5 &&
          !(usingDetour && Math.abs(gx - ant.x) > 1.2)
        ) {
          // Vertical / steep shaft wall-hugging (aligned with current facingLeft)
          const movingUp = Math.sin(baseDesired) < 0;
          const prefSide = movingUp ? (ant.facingLeft ? -1 : 1) : ant.facingLeft ? 1 : -1;
          let side = prefSide;
          let wallX = world.findSideWallXMM(ant.x, ant.y, side, 5.5);
          if (wallX === null && (ant.facingFlipCooldown || 0) <= 0 && Math.abs(Math.cos(ant.angle)) < 0.35) {
            const oppWall = world.findSideWallXMM(ant.x, ant.y, -prefSide, 4.5);
            if (oppWall !== null) {
              side = -prefSide;
              wallX = oppWall;
              setFacing(side < 0 ? movingUp : !movingUp);
            }
          }
          if (wallX !== null) {
            const nearAheadY = clamp(ant.y + (movingUp ? -1.1 : 1.1), 2, WORLD.HEIGHT_MM - 2);
            const wallNearAhead = world.findSideWallXMM(ant.x, nearAheadY, side, 5.5);
            const wallRef =
              wallNearAhead !== null && Math.abs(wallNearAhead - wallX) <= 2.0
                ? wallX * 0.55 + wallNearAhead * 0.45
                : wallX;
            const wallStandOff = Math.max(clearance + 0.25, isQueen ? 0.92 : 0.82);
            const targetWallX = clamp(wallRef - side * wallStandOff, 3, WORLD.WIDTH_MM - 3);
            verticalWallTargetX = targetWallX;
            const maxWallBias = Math.min(1.4, Math.abs(steerTargetY - ant.y) * 0.32);
            steerTargetX = ant.x + clamp(targetWallX - ant.x, -maxWallBias, maxWallBias);
          }
        }
      }

      // Ground ants crossing wide open cavities onto the recessed back soil wall
      const supportedOnPile =
        !isQueen &&
        (ant.surfacePlane || 0) === 0 &&
        (hasPileUnder || hasSolidObjectFootSupport(ant, solidObjects, clearance));
      if (
        floorStandY === null &&
        !supportedOnPile &&
        !ugAvoid &&
        !approachingVoid &&
        (ant._avoidZLockTimer || 0) <= 0 &&
        world.findSideWallXMM(ant.x, ant.y, -1, 2.5) === null &&
        world.findSideWallXMM(ant.x, ant.y, 1, 2.5) === null
      ) {
        ant.targetZ = isQueen ? 1.2 : -3.4;
      }

      const desired = Math.atan2(steerTargetY - ant.y, steerTargetX - ant.x);
      let steer = desired;

      // Test multi-point fine feeler rays against solid soil (prefer steering UP over floor obstacles)
      const rayLen = isQueen ? 3.3 : 2.5;
      const isRayBlocked = (testA) => {
        const ca = Math.cos(testA);
        const sa = Math.sin(testA);
        return (
          world.isSolidMM(ant.x + ca * rayLen * 0.45, ant.y + sa * rayLen * 0.45) ||
          world.isSolidMM(ant.x + ca * rayLen * 0.72, ant.y + sa * rayLen * 0.72) ||
          world.isSolidMM(ant.x + ca * rayLen, ant.y + sa * rayLen)
        );
      };
      const flankClear = (ant.surfacePlane || 0) !== 0 ? (isQueen ? 1.25 : 0.75) : (isQueen ? 0.90 : 0.55);
      const isWideRayBlocked = (testA) => {
        if (isRayBlocked(testA)) return true;
        const ca = Math.cos(testA);
        const sa = Math.sin(testA);
        const fx = ant.x + ca * rayLen * 0.55;
        const fy = ant.y + sa * rayLen * 0.55;
        return (
          world.isSolidMM(fx - sa * flankClear, fy + ca * flankClear) ||
          world.isSolidMM(fx + sa * flankClear, fy - ca * flankClear)
        );
      };
      const prefSign =
        Math.abs(Math.cos(desired)) > 0.25 && steerTargetY <= ant.y + 0.35
          ? Math.cos(desired) >= 0
            ? -1
            : 1
          : angleDiff(desired, ant.angle) >= 0
          ? 1
          : -1;
      const rayOffsets = [];
      for (const m of [0.20, 0.42, 0.72, 1.05, 1.38]) {
        rayOffsets.push(m * prefSign, -m * prefSign);
      }
      const blockedAhead = isRayBlocked(desired);
      if (isWideRayBlocked(desired)) {
        let foundOpen = false;
        for (const off of rayOffsets) {
          const testA = desired + off;
          if (!isWideRayBlocked(testA)) {
            steer = testA;
            foundOpen = true;
            break;
          }
        }
        if (!foundOpen && blockedAhead) {
          for (const off of rayOffsets) {
            const testA = desired + off;
            if (!isRayBlocked(testA)) {
              steer = testA;
              foundOpen = true;
              break;
            }
          }
          if (!foundOpen) {
            steer = ant.angle;
          }
        }
      }

      // Realistic 3-segment lead/lag spine articulation with bounded turn rates
      const turnNeeded = angleDiff(ant.angle, steer);
      const desiredTurn = angleDiff(ant.angle, desired);
      const steerMatchesDesired = !blockedAhead || Math.abs(angleDiff(desired, steer)) < 0.75;

      // In narrow vertical tunnels and underground reversals, perform brake -> continuous 3D curved U-turn -> accelerate
      // instead of instant reversal or rotating rigidly sideways into both shaft walls.
      const horizFlipNeeded =
        Math.abs(Math.sin(baseDesired)) < 0.65 &&
        Math.abs(Math.cos(steer)) > 0.35 &&
        (Math.cos(steer) < 0) !== ant.facingLeft &&
        steerMatchesDesired;
      const pileCommitFlip =
        foodCacheWalk &&
        horizFlipNeeded &&
        Math.abs(gx - ant.x) > 1.5;
      const uTurnReady = (ant._uTurnCooldown || 0) <= (pileCommitFlip ? 0.85 : 0);
      if (
        steerMatchesDesired &&
        ((Math.abs(turnNeeded) > 1.75 && Math.abs(desiredTurn) > 1.55) || horizFlipNeeded) &&
        uTurnReady
      ) {
        const revA = wrapAngle(steer);
        const revAheadOpen = !world.isSolidMM(ant.x + Math.cos(revA) * 2.4, ant.y + Math.sin(revA) * 2.4);
        const revPts = this.getAntSegmentPoints(ant, revA, revA, revA);
        const fitsBody =
          !world.isSolidMM(ant.x, ant.y) &&
          ((revAheadOpen && !world.isSolidMM(revPts.headX, revPts.headY) && !this._isGasterSolid(revPts, world)) ||
            Math.abs(turnNeeded) > 2.1);
        if (fitsBody) {
          const turnEntrySpeed = isQueen ? 1.4 : 2.5;
          if (ant.speed > turnEntrySpeed) {
            ant.speed = Math.max(0, ant.speed - decel * moveDt);
            const brakeStep = ant.speed * moveDt;
            const bx = ant.x + Math.cos(ant.angle) * brakeStep;
            const by =
              foodCacheWalk
                ? floorStandY !== null
                  ? ant.y + clamp(floorStandY - ant.y, -4.0 * moveDt, 4.0 * moveDt)
                  : ant.y
                : ant.y + Math.sin(ant.angle) * brakeStep;
            if (!world.isSolidMM(bx, by)) {
              ant.x = clamp(bx, 3, WORLD.WIDTH_MM - 3);
              ant.y = clamp(by, 4, WORLD.HEIGHT_MM - 4);
              ant.legPhase += brakeStep * legRate;
            }
            this._stepLoopDetector(ant, moveDt, world, rng, dGoal);
            return;
          }
          if (this._startPivotTurn(ant, revA, world, rng)) {
            this._stepLoopDetector(ant, moveDt, world, rng, dGoal);
            return;
          }
        }
      }

      const blockInPlaneHorizFlip =
        foodCacheWalk &&
        horizFlipNeeded &&
        Math.abs(turnNeeded) > 1.35;
      const prevHead = ant.headAngle ?? ant.angle;
      const prevGaster = ant.gasterAngle ?? ant.angle;
      const effectiveSteer = blockInPlaneHorizFlip ? (ant.facingLeft ? Math.PI : 0) : steer;
      const effectiveTurn = blockInPlaneHorizFlip ? angleDiff(ant.angle, effectiveSteer) : turnNeeded;
      const candHead = wrapAngle(prevHead + clamp(angleDiff(prevHead, effectiveSteer), -maxTurn * 1.4, maxTurn * 1.4));
      const candAng = wrapAngle(ant.angle + clamp(effectiveTurn, -maxTurn, maxTurn));
      const candGaster = wrapAngle(prevGaster + clamp(angleDiff(prevGaster, candAng), -maxTurn * 0.8, maxTurn * 0.8));
      const glassMoveRotBlocked =
        !isQueen &&
        (ant.surfacePlane || 0) !== 0 &&
        !wouldAntOverlapAt(ant, ant.x, ant.y, ant.z ?? 0, null, this.ants, null) &&
        wouldAntOverlapAt(
          { ...ant, angle: candAng, headAngle: candHead, gasterAngle: candGaster, _frameSync: null },
          ant.x,
          ant.y,
          ant.z ?? 0,
          null,
          this.ants,
          null
        );
      if (!glassMoveRotBlocked) {
        ant.headAngle = candHead;
        ant.angle = candAng;
      }
      if (Math.abs(Math.sin(baseDesired)) < 0.65) {
        const wantLeft = Math.cos(ant.angle) < -0.32 ? true : Math.cos(ant.angle) > 0.32 ? false : ant.facingLeft;
        if (wantLeft !== ant.facingLeft && (ant._uTurnCooldown || 0) <= 0) {
          const turnEntrySpeed = isQueen ? 1.4 : 2.5;
          if (ant.speed > turnEntrySpeed) {
            ant.speed = Math.max(0, ant.speed - decel * moveDt);
            this._stepLoopDetector(ant, moveDt, world, rng, dGoal);
            return;
          }
          if (this._startPivotTurn(ant, ant.angle, world, rng, { toFacingLeft: wantLeft })) {
            this._stepLoopDetector(ant, moveDt, world, rng, dGoal);
            return;
          }
        }
      }
      ant.gasterAngle = wrapAngle(prevGaster + clamp(angleDiff(prevGaster, ant.angle), -maxTurn * 0.8, maxTurn * 0.8));

      // Slow down gracefully while cresting the entrance lip / tight bends and climbing vertical walls
      const turnSlowdown = Math.max(0.32, 1 - Math.abs(turnNeeded) * 0.55);
      const sinAng = Math.sin(ant.angle);
      const climbFactor = sinAng < 0 ? 1 + 0.45 * sinAng : 1 - 0.25 * sinAng;
      const targetSpeed = blockInPlaneHorizFlip ? 0 : maxSpeed * turnSlowdown * climbFactor;
      ant.speed = clamp(targetSpeed, ant.speed - decel * moveDt, ant.speed + accel * moveDt);
      const step = Math.min(dGoal, ant.speed * moveDt);
      let nx = ant.x + Math.cos(ant.angle) * step;
      let ny = ant.y + Math.sin(ant.angle) * step;
      if (floorStandY !== null) {
        if (!isQueen) {
          const nxFloorY = world.findFloorYMM(nx, ant.y, hasPileUnder || onFoodPileNow ? 9.0 : 7.5) ?? ugFloorY;
          const nxSurfY = getClimbableSurfaceYAt(nx, activeUgZ, nxFloorY, solidObjects, ant.id, antRadZUg, world);
          const hasPileAtNx = nxSurfY < nxFloorY - 0.15;
          if (hasPileUnder || onFoodPileNow || hasPileAtNx) {
            let nxStandY = Math.min(
              nxSurfY - effClearanceUg,
              getAntClimbableStandY(ant, nx, activeUgZ, nxFloorY, solidObjects, world)
            );
            const nxCeilY = world.findCeilingYMM(nx, ant.y, 7.5);
            if (nxCeilY !== null && nxStandY < nxCeilY + clearance) {
              nxStandY = Math.max(nxCeilY + 0.5, (nxCeilY + nxFloorY) * 0.5);
            }
            if (!(nxStandY > ant.y && !hasPileUnder && steerTargetY < ant.y - 0.25)) {
              const glideY = ant.y + clamp(nxStandY - ant.y, -6.2 * moveDt, 5.5 * moveDt);
              if (!world.isSolidMM(nx, glideY)) ny = glideY;
            }
          } else if (!(floorStandY > ant.y && steerTargetY < ant.y - 0.25)) {
            const yGlideCap = Math.min(0.28 * step, 1.0 * moveDt);
            const glideY = ny + clamp(floorStandY - ny, -yGlideCap, yGlideCap);
            if (!world.isSolidMM(nx, glideY)) ny = glideY;
          }
        } else if (!(floorStandY > ant.y && steerTargetY < ant.y - 0.25)) {
          const yGlideCap = Math.min(0.28 * step, 1.0 * moveDt);
          const glideY = ny + clamp(floorStandY - ny, -yGlideCap, yGlideCap);
          if (!world.isSolidMM(nx, glideY)) ny = glideY;
        }
      } else if (verticalWallTargetX !== null) {
        const xGlideCap = Math.min(0.22 * step, 0.75 * moveDt);
        const glideX = nx + clamp(verticalWallTargetX - nx, -xGlideCap, xGlideCap);
        if (!world.isSolidMM(glideX, ny)) nx = glideX;
      }
      const curUgZ = ant.z ?? 0;
      const tgtUgZ = clamp(ant.targetZ ?? curUgZ, -zLim, zLim);
      const urgentUgZ = Boolean(approachingVoid || (ugAvoid && !ugAvoid.holdOnly));
      let maxUgDz =
        ugAvoid && !ugAvoid.holdOnly
          ? Math.min(0.45, Math.min(ugZDriftRate * moveDt, Math.max(step * 0.85, 3.2 * moveDt)))
          : urgentUgZ
          ? Math.min(ugZDriftRate * moveDt, Math.max(step * 0.78, 1.6 * moveDt))
          : onFoodPileNow
          ? step < 0.03
            ? 0
            : Math.min(ugZDriftRate * moveDt, step * 0.32)
          : Math.min(ugZDriftRate * moveDt, Math.max(0.05 * moveDt, step * 0.45));
      if (ugAvoid && !ugAvoid.holdOnly && ugAvoid.blockedForward && Math.abs(ugAvoid.avoidZ - curUgZ) > 0.28) {
        const gentlePileSidestep =
          onFoodPileNow && (!ugAvoid.closestAnt || ugAvoid.closestAnt.fwd >= 1.8);
        if (gentlePileSidestep) {
          const sidestepScale = clamp(1 - Math.abs(ugAvoid.avoidZ - curUgZ) * 0.10, 0.72, 0.92);
          const sdStep = Math.min(dGoal, Math.max(step, maxSpeed * 0.55 * moveDt) * sidestepScale);
          nx = ant.x + Math.cos(ant.angle) * sdStep;
          ny = ant.y + Math.sin(ant.angle) * sdStep;
          maxUgDz = Math.min(0.45, Math.min(Math.max(ugZDriftRate, 5.2) * moveDt, Math.max(sdStep * 0.68, 0.12)));
        } else {
          if (ugAvoid.closestAnt && ugAvoid.closestAnt.fwd < 5.2) {
            const sidestepScale = clamp(1 - Math.abs(ugAvoid.avoidZ - curUgZ) * 0.16, 0.50, 0.88);
            const sdStep = Math.min(dGoal, Math.max(step, maxSpeed * 0.55 * moveDt) * sidestepScale);
            nx = ant.x + Math.cos(ant.angle) * sdStep;
            ny = ant.y + Math.sin(ant.angle) * sdStep;
          }
          maxUgDz = Math.min(0.45, Math.min(Math.max(ugZDriftRate, 6.2) * moveDt, maxSpeed * moveDt * 0.90));
        }
      }
      if (approachingVoid && (ant.surfacePlane || 0) === 0 && Math.abs(tgtUgZ - curUgZ) > 0.35) {
        const nearAx = clamp(ant.x + Math.cos(ant.angle) * 2.2, 3, WORLD.WIDTH_MM - 3);
        const nearAy = clamp(ant.y + Math.sin(ant.angle) * 2.2, 4, WORLD.HEIGHT_MM - 4);
        const nearVoid = !world.isSolidMM(nearAx, nearAy) && !hasWalkableAhead(nearAx, nearAy, 2.2);
        if (nearVoid) {
          const xyScale = Math.max(0.28, 1 - Math.abs(tgtUgZ - curUgZ) * 0.22);
          nx = ant.x + (nx - ant.x) * xyScale;
          ny = ant.y + (ny - ant.y) * xyScale;
          maxUgDz = Math.min(maxSpeed * moveDt * 0.95, Math.abs(tgtUgZ - curUgZ));
        }
      }
      const stepUgZLim = Math.max(zLim, Math.min(4.4, Math.abs(curUgZ)));
      let nextUgZ = clamp(curUgZ + clamp(tgtUgZ - curUgZ, -maxUgDz, maxUgDz), -stepUgZLim, stepUgZLim);
      if ((ant.surfacePlane || 0) === 0 && !isQueen && !world.isSolidMM(nx, ny) && Math.abs(nextUgZ) < 3.95) {
        const curHasSoil = world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s);
        const curHasObj = !curHasSoil && hasSolidObjectFootSupport(ant, solidObjects, clearance);
        if (curHasSoil || curHasObj) {
          const candSupported =
            world.hasSoilFootSupport(nx, ny, ant.angle, ant.facingLeft, clearance, s) ||
            hasSolidObjectFootSupport({ ...ant, x: nx, y: ny, z: nextUgZ }, solidObjects, clearance);
          if (!candSupported) {
            let steppedDown = false;
            const onFoodPile = curHasObj || hasPileUnder;
            const allowStepDown = onFoodPile
              ? Math.sin(ant.angle) >= (ant.state === ANT_STATE.NURSE ? -0.35 : -0.52)
              : ant.state === ANT_STATE.RETURN_FOOD &&
                !approachingVoid &&
                Math.abs(ant.targetZ ?? 0) < 3.95 &&
                Array.isArray(ant.waypointIds) &&
                ant.waypointIds.length > 0 &&
                Math.sin(ant.angle) >= -0.28;
            if (allowStepDown) {
              const stepDownFloor = world.findFloorYMM(nx, ny, onFoodPile ? 7.5 : 4.0);
              if (stepDownFloor !== null) {
                const stepDownStandY = getAntClimbableStandY(ant, nx, nextUgZ, stepDownFloor, solidObjects, world);
                const maxStepDrop = onFoodPile
                  ? ant.state !== ANT_STATE.NURSE && Math.sin(ant.angle) < -0.35
                    ? 0.55
                    : 3.8
                  : 1.8;
                if (stepDownStandY > ny && stepDownStandY - ny <= maxStepDrop) {
                  const candNy = Math.min(stepDownStandY, ny + Math.min(6.0 * moveDt, stepDownStandY - ny));
                  if (
                    !world.isSolidMM(nx, candNy) &&
                    (onFoodPile ||
                      stepDownStandY - candNy <= 1.1 ||
                      world.hasSoilFootSupport(nx, candNy, ant.angle, ant.facingLeft, clearance, s) ||
                      hasSolidObjectFootSupport({ ...ant, x: nx, y: candNy, z: nextUgZ }, solidObjects, clearance))
                  ) {
                    ny = candNy;
                    steppedDown = true;
                  }
                }
              }
            }
            if (!steppedDown) {
              const edgePane = chooseBestGlassPane(ant, dirX, dirY, this.ants, world, senseProfile);
              const glassZ = edgePane === 1 ? -4.4 : 4.4;
              const approachStep = Math.min(Math.max(maxSpeed * moveDt * 0.95, 0.35), 0.55);
              const slideZ = clamp(curUgZ + clamp(glassZ - curUgZ, -approachStep, approachStep), -4.4, 4.4);
              if (curHasSoil || hasSolidObjectFootSupport({ ...ant, z: slideZ }, solidObjects, clearance)) {
                ant.targetZ = glassZ;
                nx = ant.x;
                ny = ant.y;
                nextUgZ = slideZ;
              }
            }
          }
        }
      }

      if (!world.isSolidMM(nx, ny)) {
        let clamped = clampStepAgainstObstacles(
          ant,
          ant.x,
          ant.y,
          curUgZ,
          nx,
          ny,
          nextUgZ,
          solidObjects,
          this.ants,
          world,
          ugTargetFoodObj
        );
        const movedXY = Math.hypot(clamped.x - ant.x, clamped.y - ant.y);
        const glassBlockedXY = (ant.surfacePlane || 0) !== 0 && !isQueen && step > 0.12 && movedXY < step * 0.25;
        ant._glassBlockSec = glassBlockedXY ? (ant._glassBlockSec || 0) + moveDt : 0;
        if (glassBlockedXY && ant._glassBlockSec >= 0.35) {
          let best = null;
          let bestXY = movedXY;
          const turnStep = Math.min(maxTurn, Math.max(0.32, 9.0 * moveDt));
          const offs = turnStep >= 0.65 ? [0.55, -0.55, 0.85, -0.85] : [turnStep, -turnStep];
          for (const off of offs) {
            const nextAng = wrapAngle(ant.angle + clamp(off, -turnStep, turnStep));
            const cx = ant.x + Math.cos(nextAng) * step;
            const cy = ant.y + Math.sin(nextAng) * step;
            if (world.isSolidMM(cx, cy)) continue;
            const nextHead = wrapAngle(nextAng + clamp(angleDiff(nextAng, ant.headAngle ?? nextAng), -0.60, 0.60));
            const nextGaster = wrapAngle(nextAng + clamp(angleDiff(nextAng, ant.gasterAngle ?? nextAng), -0.76, 0.76));
            const probe = { ...ant, angle: nextAng, headAngle: nextHead, gasterAngle: nextGaster, _frameSync: undefined };
            const candClamped = clampStepAgainstObstacles(
              probe,
              ant.x,
              ant.y,
              curUgZ,
              cx,
              cy,
              curUgZ,
              solidObjects,
              this.ants,
              world,
              ugTargetFoodObj
            );
            const candXY = Math.hypot(candClamped.x - ant.x, candClamped.y - ant.y);
            if (
              candXY > bestXY + 0.08 &&
              !isAntGasterSoilBlocked(probe, world, nextAng, nextGaster, {
                x: candClamped.x,
                y: candClamped.y,
                z: candClamped.z,
              })
            ) {
              bestXY = candXY;
              best = { clamped: candClamped, ang: nextAng, head: nextHead, gaster: nextGaster };
            }
          }
          if (best) {
            clamped = best.clamped;
            ant.angle = best.ang;
            ant.headAngle = best.head;
            ant.gasterAngle = best.gaster;
            ant._glassBlockSec = 0;
          }
        }
        const preUgX = ant.x;
        const preUgY = ant.y;
        const moved = Math.hypot(clamped.x - ant.x, clamped.y - ant.y, clamped.z - curUgZ);
        ant.x = clamped.x;
        ant.y = clamped.y;
        ant.z = clamped.z;
        if (nearFoodPileNow && (ant.surfacePlane || 0) === 0 && Math.abs(ant.z ?? 0) < 3.15) {
          const fwdXY = (ant.x - preUgX) * Math.cos(ant.angle) + (ant.y - preUgY) * Math.sin(ant.angle);
          const dzMoved = (ant.z ?? 0) - curUgZ;
          if (fwdXY > 0.03 || (fwdXY >= -0.02 && Math.abs(dzMoved) > 0.04)) {
            const rawDirZ = clamp(dzMoved / Math.max(0.06, Math.abs(fwdXY)), -0.55, 0.55);
            ant._travelDirZ = (ant._travelDirZ || 0) + (rawDirZ - (ant._travelDirZ || 0)) * Math.min(1, moveDt * 14.0);
          } else {
            dampTravelDirZ();
          }
        } else {
          dampTravelDirZ();
        }
        ant.speed = moved / Math.max(moveDt, 0.001);
        ant.legPhase += moved * legRate;
      } else {
        // Wall slide along X or Y independently without sudden random spins
        const prevX = ant.x;
        const prevY = ant.y;
        if (!world.isSolidMM(nx, ant.y)) {
          ant.x = nx;
          ant.speed = Math.abs(nx - prevX) / Math.max(moveDt, 0.001);
        } else if (!world.isSolidMM(ant.x, ny)) {
          ant.y = ny;
          ant.speed = Math.abs(ny - prevY) / Math.max(moveDt, 0.001);
        } else {
          ant.angle = wrapAngle(ant.angle + rng.range(-0.32, 0.32));
          ant.speed = 0;
        }
        if (Math.abs(nextUgZ - curUgZ) > 1e-4 && !wouldAntOverlapAt(ant, ant.x, ant.y, nextUgZ, solidObjects, this.ants, getWaterDishBox(world))) {
          ant.z = nextUgZ;
        }
        if (nearFoodPileNow && (ant.surfacePlane || 0) === 0 && Math.abs(ant.z ?? 0) < 3.15) {
          const fwdXY = (ant.x - prevX) * Math.cos(ant.angle) + (ant.y - prevY) * Math.sin(ant.angle);
          const dzMoved = (ant.z ?? 0) - curUgZ;
          if (fwdXY > 0.03 || (fwdXY >= -0.02 && Math.abs(dzMoved) > 0.04)) {
            const rawDirZ = clamp(dzMoved / Math.max(0.06, Math.abs(fwdXY)), -0.55, 0.55);
            ant._travelDirZ = (ant._travelDirZ || 0) + (rawDirZ - (ant._travelDirZ || 0)) * Math.min(1, moveDt * 14.0);
          } else {
            dampTravelDirZ();
          }
        } else {
          dampTravelDirZ();
        }
        const wallMoved = Math.hypot(ant.x - prevX, ant.y - prevY, (ant.z ?? 0) - curUgZ);
        ant.legPhase += wallMoved * legRate;
      }

      // Clamp to glass enclosure bounds
      ant.x = clamp(ant.x, 3, WORLD.WIDTH_MM - 3);
      ant.y = clamp(ant.y, 4, WORLD.HEIGHT_MM - 4);
    }

    // Multi-scale stuck watchdog & spatial oscillation / turn-thrash loop resolver
    this._stepLoopDetector(ant, moveDt, world, rng, dGoal);
  }

  _nudgeToOpenCenter(ant, world) {
    if (ant.y <= world.getSurfaceYMM(ant.x) + 1.5) return;
    let bestX = ant.x;
    let bestY = ant.y;
    const scorePoint = (px, py) => {
      if (world.isSolidMM(px, py)) return -1;
      let open = 0;
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        if (!world.isSolidMM(px + Math.cos(a) * 1.1, py + Math.sin(a) * 1.1)) open++;
      }
      return open;
    };
    let bestScore = scorePoint(ant.x, ant.y);
    for (const r of [0.45, 0.85]) {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        const tx = clamp(ant.x + Math.cos(a) * r, 3, WORLD.WIDTH_MM - 3);
        const ty = clamp(ant.y + Math.sin(a) * r, 4, WORLD.HEIGHT_MM - 4);
        const sc = scorePoint(tx, ty);
        if (sc > bestScore) {
          bestScore = sc;
          bestX = tx;
          bestY = ty;
        }
      }
    }
    ant.x = bestX;
    ant.y = bestY;
  }

  _findEscapeNode(ant, world) {
    const valid = (world.shaftNodes || []).filter((n) => n.id === 'surface_entry' || !world.isSolidMM(n.x, n.y));
    if (valid.length === 0) return null;
    const nearest = world.findNearestAirConnectedNode(ant.x, ant.y, valid);
    if (nearest && dist(ant.x, ant.y, nearest.node.x, nearest.node.y) > 4.0) {
      return nearest.node;
    }
    // Prefer an open chamber floor node away from current pinch
    for (const ch of world.chambers || []) {
      const fx = ch.x;
      const fy = world.getChamberFloorYMM(ch, fx) - (ant.caste === CASTE.QUEEN ? QUEEN_FOOT_MM : WORKER_FOOT_MM);
      if (!world.isSolidMM(fx, fy) && dist(ant.x, ant.y, fx, fy) > 6.0) {
        return { x: fx, y: fy };
      }
    }
    return nearest ? nearest.node : null;
  }

  _stepLoopDetector(ant, moveDt, world, rng, dGoal) {
    if (
      ant.state === ANT_STATE.DEAD ||
      ant.state === ANT_STATE.TROPHALLAXIS ||
      ant.state === ANT_STATE.EXCAVATE_DIG ||
      (ant.pauseTimer || 0) > 0
    ) {
      return;
    }
    const isQueen = ant.caste === CASTE.QUEEN;
    ant._loopClock = (ant._loopClock || 0) + moveDt;

    const hasIntermediate = Boolean(
      (ant.detourPoints && ant.detourPoints.length > 0) ||
        (ant.waypointIds && ant.waypointIds.length > 0)
    );
    if (!hasIntermediate && dGoal < (isQueen ? 3.5 : 2.5)) {
      ant._loopStage = 0;
      ant._stuckCount = 0;
      ant._escapeAttempted = false;
      ant._progressTimer = 0;
      ant._progressX = ant.x;
      ant._progressY = ant.y;
      ant._loopSamples = [];
      ant._loopSampleAccum = 0;
      return;
    }

    // 1. Short-term progress watchdog (scaled for slower queen & resting movement)
    if (ant._progressX === undefined || ant._progressY === undefined) {
      ant._progressX = ant.x;
      ant._progressY = ant.y;
      ant._progressTimer = 0;
    }
    let trigger = false;
    if (dist(ant.x, ant.y, ant._progressX, ant._progressY) >= 2.5) {
      ant._progressX = ant.x;
      ant._progressY = ant.y;
      ant._progressTimer = 0;
    } else {
      ant._progressTimer = (ant._progressTimer || 0) + moveDt;
      const stallSec = ant._pathUnreachable
        ? isQueen
          ? 3.0
          : 1.8
        : isQueen
        ? 6.5
        : ant.state === ANT_STATE.REST
        ? 5.0
        : 3.5;
      if (ant._progressTimer >= stallSec) {
        trigger = true;
      }
    }

    // 2. Medium-term spatial oscillation & turn-thrash detector (1.0 s sampling window)
    ant._loopSampleAccum = (ant._loopSampleAccum || 0) + moveDt;
    if (ant._loopSampleAccum >= 1.0) {
      ant._loopSampleAccum = 0;
      if (!Array.isArray(ant._loopSamples)) ant._loopSamples = [];
      ant._loopSamples.push({ x: ant.x, y: ant.y });
      if (ant._loopSamples.length > 12) ant._loopSamples.shift();

      const samples = ant._loopSamples;
      const nowC = ant._loopClock;
      const recentTurns = (ant._loopTurnTimes || []).filter((t) => nowC - t <= 12);
      ant._loopTurnTimes = recentTurns;

      if (samples.length >= 6) {
        const netDisp = dist(samples[0].x, samples[0].y, samples[samples.length - 1].x, samples[samples.length - 1].y);
        let pathLen = 0;
        for (let i = 1; i < samples.length; i++) {
          pathLen += dist(samples[i - 1].x, samples[i - 1].y, samples[i].x, samples[i].y);
        }
        if (netDisp >= 8.0) {
          ant._loopStage = 0;
          ant._stuckCount = 0;
          ant._escapeAttempted = false;
        }
        const isSpatialLoop = samples.length >= 9 && pathLen >= 11.0 && netDisp < 4.8;
        const isTurnThrash = recentTurns.length >= 4 && netDisp < 6.0;
        const isFreezeStall = samples.length >= 6 && netDisp < 1.8;
        if (isSpatialLoop || isTurnThrash || isFreezeStall) {
          trigger = true;
        }
      }
    }

    if (trigger) {
      this._resolveMovementLoop(ant, world, rng);
    }
  }

  _resolveMovementLoop(ant, world, rng) {
    ant._loopSamples = [];
    ant._loopSampleAccum = 0;
    ant._progressTimer = 0;
    ant._progressX = ant.x;
    ant._progressY = ant.y;
    ant._loopStage = (ant._loopStage || 0) + 1;
    ant._stuckCount = ant._loopStage;
    this._nudgeToNearestAir(ant, world);

    const isQueen = ant.caste === CASTE.QUEEN;
    const isUnderground = ant.y > world.getSurfaceYMM(ant.x) + 1.5;

    if (
      (this._lastEffectiveLight ?? 0.85) < BIO.DIURNAL_NIGHT_LIGHT &&
      !isQueen &&
      ant.state === ANT_STATE.REST &&
      isUnderground &&
      (ant.surfacePlane || 0) === 0
    ) {
      const curCh = world.chambers.find(
        (c) =>
          c.type !== 'granary' &&
          dist(ant.x, ant.y, c.x, c.y) <= c.rx * 0.82 &&
          dist(ant.targetX, ant.targetY, c.x, c.y) <= c.rx + 3
      );
      if (
        curCh &&
        Math.abs(ant.y - (world.getChamberFloorYMM(curCh, ant.x) - WORKER_FOOT_MM)) <= 2.4 &&
        !hasSolidObjectFootSupport(ant, this._stepSolidObjects, WORKER_FOOT_MM)
      ) {
        ant.targetX = ant.x;
        ant.targetY = ant.y;
        ant.waypointIds = null;
        ant.detourPoints = null;
        ant.speed = 0;
        ant._loopStage = 0;
        ant._stuckCount = 0;
        ant._restTargetZ = clamp(ant.z ?? 0, -3.2, 3.2);
        ant.stateTimer = Math.max(ant.stateTimer || 0, rng.range(35, 75));
        return;
      }
    }

    // Stage 1: center-line nudge & clearance-weighted A* replan
    if (ant._loopStage === 1) {
      if (isUnderground) this._nudgeToOpenCenter(ant, world);
      this._setDestination(ant, ant.targetX, ant.targetY, world, true);
      if (ant.turnProgress < 0) {
        ant.angle = wrapAngle(ant.angle + rng.range(-0.35, 0.35));
      }
      return;
    }

    // Stage 2: rate-limited graph repair + alternate valid target / escape node
    if (ant._loopStage === 2) {
      if (this._simClockSec - (this._lastNavRepairSimSec ?? -100) >= 10) {
        this._lastNavRepairSimSec = this._simClockSec;
        world.repairNavigationNodes();
      }
      if (isUnderground) this._nudgeToOpenCenter(ant, world);

      if (
        ant.state === ANT_STATE.RETURN_FOOD &&
        this._isEdibleFoodCarry(ant.carrying) &&
        world.chambers.length > 1
      ) {
        const altCandidates = world.chambers.filter(
          (c) => c.type !== 'royal' && dist(c.x, c.y, ant.targetX, ant.targetY) > c.rx + 4
        );
        const altCh =
          altCandidates.find((c) => c.type === 'granary') ||
          altCandidates[0] ||
          (ant._pathUnreachable
            ? world.chambers.find(
                (c) => c.type === 'royal' && dist(c.x, c.y, ant.targetX, ant.targetY) > c.rx + 4
              ) || null
            : null);
        if (altCh) {
          const foodType = this._carryToFoodType(ant.carrying) || FOOD_TYPE.PROTEIN;
          const spot = this._findChamberStorageSpot(world, altCh, foodType, rng, ant.carryingId);
          const standPose = this._getChamberStandPoseForSpot(ant, world, spot, altCh);
          ant._depositSpotX = spot.x;
          ant._depositSpotZ = standPose.z;
          ant._returnChamberId = altCh.id;
          this._setDestination(ant, standPose.x, standPose.y, world, true);
          return;
        }
      } else if (ant.state === ANT_STATE.CARRY_SPOIL) {
        const oppSide = ant.targetX >= world.entranceX ? -1 : 1;
        const dumpX = this._chooseSpoilDumpX(world, rng, oppSide);
        this._setDestination(ant, dumpX, world.getSurfaceYMM(dumpX) - 0.8, world, true);
        return;
      } else if (ant.state === ANT_STATE.EXCAVATE_SEEK && this.digTips.length > 1) {
        const oldTip = ant.digBranchId;
        ant._avoidTipId = oldTip;
        ant._avoidTipTimer = 22;
        const altTip = this.digTips.find((t) => t.id !== oldTip);
        if (altTip) {
          ant.digBranchId = altTip.id;
          ant.digTargetX = null;
          ant.digTargetY = null;
          this._setDestination(ant, altTip.x, altTip.y, world, true);
          return;
        }
      } else if (
        !isQueen &&
        !isUnderground &&
        (ant.state === ANT_STATE.FORAGE ||
          (ant.state === ANT_STATE.PATROL && (ant.patrolPhase || 0) < 2))
      ) {
        const blockedDir = Math.sign((ant.targetX ?? ant.x) - ant.x) || (ant.facingLeft ? -1 : 1);
        const awayDir = -blockedDir;
        const rawX = clamp(
          ant.x + awayDir * rng.range(30, 75),
          WORLD.WALL_MARGIN_MM + 4,
          WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4
        );
        const altX = this._keepClearOfWaterDishX(rawX, world, 2.2);
        if (Math.abs(altX - ant.x) >= 10) {
          ant._trailFollowDir = 0;
          this._setDestination(ant, altX, world.getSurfaceYMM(altX) - 0.8, world);
          ant.stateTimer = rng.range(16, 32);
          return;
        }
      }

      this._setDestination(ant, ant.targetX, ant.targetY, world, true);
      if (!ant._pathUnreachable) {
        return;
      }
      // Target remains topologically unreachable even after graph repair + A*;
      // fall through directly to Stage 3 (clean task yield, blacklisting & safe cargo release)
      // instead of overwriting ant.targetX/targetY with a local node inside the same cavity.
    }

    // Stage 3: clean task yield, target blacklisting & safe cargo release (no stale target carryover)
    if (ant.state === ANT_STATE.NURSE) {
      if (ant.carryingId !== null) {
        ant._avoidBroodId = ant.carryingId;
        ant._avoidBroodTimer = 22;
      } else {
        const nearBrood = this.brood.find(
          (b) => b.carriedBy === null && dist(b.x, b.y, ant.targetX, ant.targetY) < 6.0
        );
        if (nearBrood) {
          ant._avoidBroodId = nearBrood.id;
          ant._avoidBroodTimer = 22;
        }
      }
      ant.broodTargetChamberId = null;
    } else if (ant.state === ANT_STATE.EXCAVATE_SEEK) {
      ant._avoidTipId = ant.digBranchId;
      ant._avoidTipTimer = 22;
      ant.digBranchId = null;
      ant.digTargetX = null;
      ant.digTargetY = null;
    } else if (ant.state === ANT_STATE.NECROPHORESIS) {
      if (ant.carrying === CARRY.CORPSE) {
        ant._avoidCorpseId = ant.carryingId;
        ant._avoidCorpseTimer = 22;
      } else if (ant.carryingId !== null) {
        ant._avoidFoodId = ant.carryingId;
        ant._avoidFoodTimer = 22;
      } else if (ant._refuseFoodId !== null && ant._refuseFoodId !== undefined) {
        ant._avoidFoodId = ant._refuseFoodId;
        ant._avoidFoodTimer = 22;
      }
    } else if (ant.state === ANT_STATE.HARVEST || ant.state === ANT_STATE.RETURN_FOOD) {
      if (this._isFoodCarry(ant.carrying)) {
        ant._avoidFoodId = ant.carryingId;
        ant._avoidFoodTimer = 22;
      } else if (ant._relocateFoodId !== null && ant._relocateFoodId !== undefined) {
        ant._avoidFoodId = ant._relocateFoodId;
        ant._avoidFoodTimer = 22;
        ant._relocateFoodId = null;
      } else if (ant._millSeedId !== null && ant._millSeedId !== undefined) {
        ant._avoidFoodId = ant._millSeedId;
        ant._avoidFoodTimer = 22;
        ant._millSeedId = null;
        ant._millProgress = 0;
      } else if (ant.state === ANT_STATE.HARVEST) {
        const nearFood = this._findNearestFoodNear(ant.targetX, ant.targetY, 6.0, false);
        if (nearFood) {
          ant._avoidFoodId = nearFood.id;
          ant._avoidFoodTimer = 30;
        }
        if (
          ant._pathUnreachable &&
          ant.memoryFoodX !== null &&
          Math.abs(ant.memoryFoodX - ant.targetX) < 10
        ) {
          ant.memoryFoodX = null;
          ant.memoryFoodStrength = 0;
        }
      }
    }

    if (ant.carrying === CARRY.SOIL) {
      ant.carrying = CARRY.NONE;
      ant.carryingMeta = 0;
      ant.carryingId = null;
    } else {
      this._dropCarriedObject(ant, world);
    }

    const wasUnreachable = Boolean(ant._pathUnreachable);
    ant.targetX = ant.x;
    ant.targetY = ant.y;
    ant.waypointIds = null;
    ant.detourPoints = null;
    ant._pathUnreachable = false;
    ant.forageStimulus = 0;
    ant._loopStage = 0;
    ant._stuckCount = 0;
    ant._escapeAttempted = false;
    ant._loopTurnTimes = [];
    ant.turnProgress = -1;
    ant.turnFlipped = false;
    ant.speed = 0;
    if (!isQueen) {
      ant.state = ANT_STATE.REST;
    }
    const nearOpenMouth =
      !isQueen &&
      !isUnderground &&
      !wasUnreachable &&
      (world.isOpenShaftMouthAt(ant.x) || Math.abs(ant.x - world.entranceX) < 6.5);
    ant.stateTimer = wasUnreachable
      ? rng.range(20, 32)
      : nearOpenMouth
      ? rng.range(2.5, 5.0)
      : rng.range(10, 16);
  }

  _constrainBodyInOpenAir(ant, world, moveDt = 0.1) {
    if (ant.state === ANT_STATE.DEAD) {
      if (world.isSolidMM(ant.x, ant.y)) {
        this._nudgeToNearestAir(ant, world);
      }
      return;
    }

    if (ant.headAngle === undefined || !Number.isFinite(ant.headAngle)) ant.headAngle = ant.angle;
    if (ant.gasterAngle === undefined || !Number.isFinite(ant.gasterAngle)) ant.gasterAngle = ant.angle;
    ant.angle = wrapAngle(ant.angle);
    ant.headAngle = wrapAngle(ant.headAngle);
    ant.gasterAngle = wrapAngle(ant.gasterAngle);

    // 1. Center guarantee: never inside solid soil
    if (world.isSolidMM(ant.x, ant.y)) {
      this._nudgeToNearestAir(ant, world);
    }

    const isQueen = ant.caste === CASTE.QUEEN;
    const surfYHere = world.getSurfaceYMM(ant.x);
    const natSurfYHere = world.getNaturalSurfaceYMM(ant.x);
    const inShaftMouth = Math.abs(ant.x - world.entranceX) <= 2.6 && ant.y > natSurfYHere + 0.5;
    const isUnderground = inShaftMouth || ant.y > Math.max(surfYHere, natSurfYHere) + 1.0;

    // Turning ants use 3D frame articulation rather than 2D angle/gasterAngle mutation
    if ((ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1) {
      const nearSurfCapY =
        moveDt > 0 && Boolean(ant._stepStart) && ant.y <= Math.max(surfYHere, natSurfYHere) + 2.0
          ? ant._stepStart.y
          : null;
      const tPts = this.getAntHeadPoint(ant);
      if (world.isSolidMM(tPts.headX, tPts.headY)) {
        const headFlexOffsets = [0.18, -0.18, 0.35, -0.35, 0.52, -0.52, 0.60, -0.60];
        let clearedHead = false;
        for (const off of headFlexOffsets) {
          const testHa = wrapAngle(ant.angle + off);
          const p = this.getAntHeadPoint(ant, ant.angle, testHa);
          if (!world.isSolidMM(p.headX, p.headY)) {
            ant.headAngle = testHa;
            const sf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
            const flip = ant.facingLeft ? -1 : 1;
            if (sf !== 0) {
              ant.headYaw = clamp(-sf * off, -0.58, 0.58);
              ant.headPitch = 0;
            } else {
              ant.headPitch = clamp(off * flip, -0.62, 0.62);
              ant.headYaw = 0;
            }
            stampFrameSync(ant);
            clearedHead = true;
            break;
          }
        }
        if (!clearedHead) {
          for (const back of [0.25, 0.5, 0.9, 1.4, 2.0]) {
            const bx = clamp(ant.x - Math.cos(ant.angle) * back, 3, WORLD.WIDTH_MM - 3);
            const by = clamp(ant.y - Math.sin(ant.angle) * back, 2, WORLD.HEIGHT_MM - 4);
            if (world.isSolidMM(bx, by) || !world.hasClearLine(ant.x, ant.y, bx, by)) continue;
            const p = this.getAntHeadPoint({ ...ant, x: bx, y: by });
            if (!world.isSolidMM(p.headX, p.headY)) {
              ant.x = bx;
              ant.y = by;
              break;
            }
          }
        }
      }
      const turnHeadSp = getAntBodySpheres(ant)[0];
      if (world.isSolidMM(turnHeadSp.x, turnHeadSp.y)) {
        const hSd = getWorldSDF(world).sample(turnHeadSp.x, turnHeadSp.y, 0, 0, {
          includeGlass: false,
          includeDish: false,
        });
        let hNx = hSd.nx;
        let hNy = hSd.ny;
        const hLen = Math.hypot(hNx, hNy);
        if (hLen > 1e-4) {
          hNx /= hLen;
          hNy /= hLen;
        } else {
          const fx = ant.x - turnHeadSp.x;
          const fy = ant.y - turnHeadSp.y;
          const fLen = Math.hypot(fx, fy) || 1;
          hNx = fx / fLen;
          hNy = fy / fLen;
        }
        for (const d of [0.25, 0.5, 0.9, 1.4, 2.0]) {
          const bx = clamp(ant.x + hNx * d, 3, WORLD.WIDTH_MM - 3);
          const by = clamp(ant.y + hNy * d, 2, WORLD.HEIGHT_MM - 4);
          if (world.isSolidMM(bx, by) || !world.hasClearLine(ant.x, ant.y, bx, by)) continue;
          const testSp = getAntBodySpheres({ ...ant, x: bx, y: by }, { x: bx, y: by, z: ant.z ?? 0 })[0];
          if (!world.isSolidMM(testSp.x, testSp.y)) {
            ant.x = bx;
            ant.y = by;
            if (hasValidSyncedFrame(ant)) stampFrameSync(ant);
            break;
          }
        }
      }
      this._enforceGasterClearOfSoil3D(ant, world, {
        allowShift: true,
        maxShiftMM: isQueen ? 2.0 : 1.2,
        nearSurfCapY,
      });
      return;
    }

    // 2. Radial center wall repulsion when inside tunnels/chambers (kept below foot height)
    if (isUnderground) {
      const r = isQueen ? 0.80 : 0.65;
      let pushX = 0;
      let pushY = 0;
      let hits = 0;
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        const sx = ant.x + Math.cos(a) * r;
        const sy = ant.y + Math.sin(a) * r;
        if (world.isSolidMM(sx, sy)) {
          pushX -= Math.cos(a);
          pushY -= Math.sin(a);
          hits++;
        }
      }
      if (hits > 0 && Math.hypot(pushX, pushY) > 0.05) {
        const len = Math.hypot(pushX, pushY);
        const nxDir = pushX / len;
        const nyDir = pushY / len;
        const step =
          moveDt > 0
            ? Math.min(0.22, r * 0.25, Math.max(0.04, 2.0 * moveDt))
            : Math.min(0.22, r * 0.25);
        let movedByLat = false;
        if (ant.speed > 0.2) {
          const fwdX = Math.cos(ant.angle);
          const fwdY = Math.sin(ant.angle);
          const dot = nxDir * fwdX + nyDir * fwdY;
          if (dot < -0.15) {
            const latX = nxDir - dot * fwdX;
            const latY = nyDir - dot * fwdY;
            const latLen = Math.hypot(latX, latY);
            if (latLen > 0.35) {
              const lnx = clamp(ant.x + (latX / latLen) * step, 3, WORLD.WIDTH_MM - 3);
              const lny = clamp(ant.y + (latY / latLen) * step, 2, WORLD.HEIGHT_MM - 4);
              if (!world.isSolidMM(lnx, lny)) {
                ant.x = lnx;
                ant.y = lny;
                movedByLat = true;
              }
            }
          }
        }
        if (!movedByLat) {
          const nx = clamp(ant.x + nxDir * step, 3, WORLD.WIDTH_MM - 3);
          const ny = clamp(ant.y + nyDir * step, 2, WORLD.HEIGHT_MM - 4);
          if (!world.isSolidMM(nx, ny)) {
            ant.x = nx;
            ant.y = ny;
          }
        }
      }
    }

    // Smoothly relax head/gaster slightly toward body axis when stationary (only into open air)
    if (ant.speed < 0.25 && ant.state !== ANT_STATE.EXCAVATE_DIG && ant.state !== ANT_STATE.TROPHALLAXIS) {
      const candHead = wrapAngle(ant.headAngle + angleDiff(ant.headAngle, ant.angle) * Math.min(1, moveDt * 2.5));
      const pH = this.getAntHeadPoint(ant, ant.angle, candHead);
      if (!world.isSolidMM(pH.headX, pH.headY)) {
        ant.headAngle = candHead;
      }
      const candGaster = wrapAngle(ant.gasterAngle + angleDiff(ant.gasterAngle, ant.angle) * Math.min(1, moveDt * 2.0));
      const pG = this.getAntSegmentPoints(ant, ant.angle, ant.headAngle, candGaster);
      if (!this._isGasterSolid(pG, world)) {
        ant.gasterAngle = candGaster;
      }
    }

    // Clamp initial anatomical joint limits
    ant.headAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, ant.headAngle), -0.60, 0.60));
    ant.gasterAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, ant.gasterAngle), -0.76, 0.76));

    // 3. Multi-point neck, waist, head & gaster non-piercing WITHOUT ever flipping 180 degrees!
    let pts = this.getAntSegmentPoints(ant);
    const bodyBlocked =
      world.isSolidMM(pts.headX, pts.headY) ||
      this._isGasterSolid(pts, world) ||
      world.isSolidMM(pts.neckX, pts.neckY) ||
      world.isSolidMM(pts.waistX, pts.waistY);

    if (bodyBlocked) {
      const nearDish =
        world.waterDish &&
        Math.abs(ant.x - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + 6.0 &&
        ant.y <= Math.max(surfYHere, natSurfYHere) + 3.0;
      const dishBox = nearDish ? getWaterDishBox(world) : null;
      const origDishHit = dishBox ? antOverlapsWaterDish(ant, dishBox, 0) : false;
      const isDishClearForPose = (tx, ty, testA, testHa, testGa) => {
        if (!dishBox || origDishHit) return true;
        return !antOverlapsWaterDish(
          {
            ...ant,
            x: tx,
            y: ty,
            angle: testA,
            headAngle: testHa,
            gasterAngle: testGa,
            gasterPitch: undefined,
            gasterYaw: undefined,
            headPitch: undefined,
            headYaw: undefined,
            _frameSync: undefined,
          },
          dishBox,
          0
        );
      };

      // On the surface, step cleanly UP over steep spoil-mound edges instead of bouncing horizontally backward.
      // Try small lifts paired with natural head/gaster flexing before larger vertical lifts.
      if (!isUnderground) {
        const prevY = ant.y;
        const minAllowedY = ant._stepStart ? Math.max(2, ant._stepStart.y - 1.05) : 2;
        const headFlexOffsets = [0.18, -0.18, 0.35, -0.35, 0.52, -0.52, 0.60, -0.60];
        const curGaDiffSurf = angleDiff(ant.angle, ant.gasterAngle);
        const surfGasterSign =
          nearDish && Math.abs(curGaDiffSurf) > 0.12 ? Math.sign(curGaDiffSurf) : 1;
        const gasterFlexOffsets = [
          0.20 * surfGasterSign, -0.20 * surfGasterSign,
          0.38 * surfGasterSign, -0.38 * surfGasterSign,
          0.56 * surfGasterSign, -0.56 * surfGasterSign,
          0.76 * surfGasterSign, -0.76 * surfGasterSign,
        ];
        let clearedByLift = false;

        for (const lift of [0, 0.25, 0.5, 0.8]) {
          const ly = clamp(prevY - lift, 2, WORLD.HEIGHT_MM - 4);
          if (ly < minAllowedY - 1e-4) continue;
          if (world.isSolidMM(ant.x, ly)) continue;
          ant.y = ly;
          let bestHa = ant.headAngle;
          let bestGa = ant.gasterAngle;
          let p = this.getAntSegmentPoints(ant, ant.angle, bestHa, bestGa);
          if (world.isSolidMM(p.headX, p.headY)) {
            for (const off of headFlexOffsets) {
              const testHa = wrapAngle(ant.angle + off);
              const tp = this.getAntHeadPoint(ant, ant.angle, testHa);
              if (!world.isSolidMM(tp.headX, tp.headY)) {
                bestHa = testHa;
                break;
              }
            }
          }
          p = this.getAntSegmentPoints(ant, ant.angle, bestHa, bestGa);
          if (this._isGasterSolid(p, world) || !isDishClearForPose(ant.x, ly, ant.angle, bestHa, bestGa)) {
            for (const off of gasterFlexOffsets) {
              const testGa = wrapAngle(ant.angle + off);
              const tp = this.getAntSegmentPoints(ant, ant.angle, bestHa, testGa);
              if (!this._isGasterSolid(tp, world) && isDishClearForPose(ant.x, ly, ant.angle, bestHa, testGa)) {
                bestGa = testGa;
                break;
              }
            }
          }
          p = this.getAntSegmentPoints(ant, ant.angle, bestHa, bestGa);
          if (
            !world.isSolidMM(p.headX, p.headY) &&
            !this._isGasterSolid(p, world) &&
            isDishClearForPose(ant.x, ly, ant.angle, bestHa, bestGa)
          ) {
            ant.headAngle = bestHa;
            ant.gasterAngle = bestGa;
            clearedByLift = true;
            break;
          }
        }

        if (!clearedByLift) {
          const origAngle = ant.angle;
          const origCos = Math.cos(origAngle);
          const pitchOffsets = [0.22, -0.22, 0.42, -0.42, 0.62, -0.62, 0.80, -0.80];
          for (const lift of [0, 0.2, 0.4, 0.6, 0.8]) {
            const ly = clamp(prevY - lift, 2, WORLD.HEIGHT_MM - 4);
            if (ly < minAllowedY - 1e-4) continue;
            if (world.isSolidMM(ant.x, ly)) continue;
            ant.y = ly;
            for (const aOff of pitchOffsets) {
              const testA = wrapAngle(origAngle + aOff);
              // Never flip horizontal facing direction while pitching over a surface slope
              if (Math.abs(origCos) > 0.2 && Math.cos(testA) * origCos <= 0.15) continue;
              let bestHa = testA;
              let bestGa = testA;
              let p = this.getAntSegmentPoints(ant, testA, bestHa, bestGa);
              if (world.isSolidMM(p.headX, p.headY)) {
                for (const off of headFlexOffsets) {
                  const testHa = wrapAngle(testA + off);
                  const tp = this.getAntSegmentPoints(ant, testA, testHa, bestGa);
                  if (!world.isSolidMM(tp.headX, tp.headY)) {
                    bestHa = testHa;
                    break;
                  }
                }
              }
              p = this.getAntSegmentPoints(ant, testA, bestHa, bestGa);
              if (this._isGasterSolid(p, world) || !isDishClearForPose(ant.x, ly, testA, bestHa, bestGa)) {
                for (const off of gasterFlexOffsets) {
                  const testGa = wrapAngle(testA + off);
                  const tp = this.getAntSegmentPoints(ant, testA, bestHa, testGa);
                  if (!this._isGasterSolid(tp, world) && isDishClearForPose(ant.x, ly, testA, bestHa, testGa)) {
                    bestGa = testGa;
                    break;
                  }
                }
              }
              p = this.getAntSegmentPoints(ant, testA, bestHa, bestGa);
              if (
                !world.isSolidMM(p.headX, p.headY) &&
                !this._isGasterSolid(p, world) &&
                isDishClearForPose(ant.x, ly, testA, bestHa, bestGa)
              ) {
                ant.angle = testA;
                ant.headAngle = bestHa;
                ant.gasterAngle = bestGa;
                clearedByLift = true;
                break;
              }
            }
            if (clearedByLift) break;
          }
        }

        if (!clearedByLift && ant._stepStart && Math.abs(ant.x - ant._stepStart.x) > 0.05) {
          const origX = ant.x;
          for (const frac of [0.5, 0.25, 0.0]) {
            ant.x = ant._stepStart.x + (origX - ant._stepStart.x) * frac;
            for (const lift of [0, 0.25, 0.5, 0.8]) {
              const ly = Math.max(minAllowedY, prevY - lift);
              if (world.isSolidMM(ant.x, ly)) continue;
              ant.y = ly;
              let bestHa = ant.headAngle;
              let bestGa = ant.gasterAngle;
              let p = this.getAntSegmentPoints(ant, ant.angle, bestHa, bestGa);
              if (world.isSolidMM(p.headX, p.headY)) {
                for (const off of headFlexOffsets) {
                  const testHa = wrapAngle(ant.angle + off);
                  const tp = this.getAntSegmentPoints(ant, ant.angle, testHa, bestGa);
                  if (!world.isSolidMM(tp.headX, tp.headY)) {
                    bestHa = testHa;
                    break;
                  }
                }
              }
              p = this.getAntSegmentPoints(ant, ant.angle, bestHa, bestGa);
              if (this._isGasterSolid(p, world) || !isDishClearForPose(ant.x, ly, ant.angle, bestHa, bestGa)) {
                for (const off of gasterFlexOffsets) {
                  const testGa = wrapAngle(ant.angle + off);
                  const tp = this.getAntSegmentPoints(ant, ant.angle, bestHa, testGa);
                  if (!this._isGasterSolid(tp, world) && isDishClearForPose(ant.x, ly, ant.angle, bestHa, testGa)) {
                    bestGa = testGa;
                    break;
                  }
                }
              }
              p = this.getAntSegmentPoints(ant, ant.angle, bestHa, bestGa);
              if (
                !world.isSolidMM(p.headX, p.headY) &&
                !this._isGasterSolid(p, world) &&
                isDishClearForPose(ant.x, ly, ant.angle, bestHa, bestGa)
              ) {
                ant.headAngle = bestHa;
                ant.gasterAngle = bestGa;
                clearedByLift = true;
                break;
              }
            }
            if (clearedByLift) break;
          }
          if (!clearedByLift) {
            ant.x = origX;
          }
        }

        if (!clearedByLift) {
          for (const lift of [1.2, 1.6, 2.2, 2.8]) {
            const ly = clamp(prevY - lift, 2, WORLD.HEIGHT_MM - 4);
            if (world.isSolidMM(ant.x, ly)) continue;
            ant.y = ly;
            const p = this.getAntSegmentPoints(ant);
            if (
              !world.isSolidMM(p.headX, p.headY) &&
              !this._isGasterSolid(p, world) &&
              isDishClearForPose(ant.x, ly, ant.angle, ant.headAngle, ant.gasterAngle)
            ) {
              clearedByLift = true;
              break;
            }
          }
        }

        if (!clearedByLift) {
          ant.y = prevY;
        }
      }

      // First try gently nudging backward along -angle if head hits a dead-end or digging face.
      // On the surface, flex headAngle before backstepping horizontally so ants don't jerk backward on spoil mounds.
      pts = this.getAntSegmentPoints(ant);
      if (world.isSolidMM(pts.headX, pts.headY)) {
        const headFlexOffsets =
          isUnderground && Math.abs(Math.cos(ant.angle)) > 0.25
            ? (() => {
                const upSign = Math.cos(ant.angle) >= 0 ? -1 : 1;
                return [
                  0.18 * upSign,
                  -0.18 * upSign,
                  0.35 * upSign,
                  -0.35 * upSign,
                  0.50 * upSign,
                  -0.50 * upSign,
                ];
              })()
            : [0.18, -0.18, 0.35, -0.35, 0.52, -0.52, 0.60, -0.60];
        let clearedByHeadFlex = false;
        for (const off of headFlexOffsets) {
          const testHa = wrapAngle(ant.angle + off);
          const p = this.getAntSegmentPoints(ant, ant.angle, testHa, ant.gasterAngle);
          if (!world.isSolidMM(p.headX, p.headY)) {
            ant.headAngle = testHa;
            clearedByHeadFlex = true;
            break;
          }
        }
        if (!clearedByHeadFlex) {
          let clearedByBackstep = false;
          for (const back of [0.5, 0.9, 1.4, 2.0, 2.6]) {
            const bx = clamp(ant.x - Math.cos(ant.angle) * back, 3, WORLD.WIDTH_MM - 3);
            const by = clamp(ant.y - Math.sin(ant.angle) * back, 2, WORLD.HEIGHT_MM - 4);
            if (world.isSolidMM(bx, by)) continue;
            const prevX = ant.x;
            const prevY = ant.y;
            ant.x = bx;
            ant.y = by;
            const p = this.getAntSegmentPoints(ant);
            if (!world.isSolidMM(p.headX, p.headY) && !this._isGasterSolid(p, world)) {
              clearedByBackstep = true;
              break;
            }
            ant.x = prevX;
            ant.y = prevY;
          }
          if (!clearedByBackstep) {
            for (const off of headFlexOffsets) {
              const testHa = wrapAngle(ant.angle + off);
              const p = this.getAntSegmentPoints(ant, ant.angle, testHa, ant.gasterAngle);
              if (!world.isSolidMM(p.headX, p.headY)) {
                ant.headAngle = testHa;
                break;
              }
            }
          }
        }
      }

      // Same gentle waist flex + SDF-normal shift + forward nudge if gaster touches wall behind.
      // Workers flex their petiole before translating forward (matching head flex above) so climbing out
      // of a shallow starter pit never teleports them vertically upward.
      pts = this.getAntSegmentPoints(ant);
      if (this._isGasterSolid(pts, world)) {
        const gInfo = computeGasterSoilPushInfo(ant, world, ant.angle, ant.gasterAngle);
        const nearDish =
          world.waterDish &&
          Math.abs(ant.x - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + 6.0 &&
          ant.y <= Math.max(surfYHere, natSurfYHere) + 3.0;
        const dishBox = nearDish ? getWaterDishBox(world) : null;
        const curGaDiff = angleDiff(ant.angle, ant.gasterAngle);
        const gPrefSign =
          nearDish && Math.abs(curGaDiff) > 0.12
            ? Math.sign(curGaDiff)
            : gInfo && gInfo.avgNx * Math.sin(ant.angle) - gInfo.avgNy * Math.cos(ant.angle) >= 0
            ? 1
            : -1;
        const gasterOffsets = [];
        for (const m of [0.12, 0.24, 0.36, 0.48, 0.60, 0.74]) {
          gasterOffsets.push(m * gPrefSign, -m * gPrefSign);
        }
        const nearSurfGuard =
          moveDt > 0 && Boolean(ant._stepStart) && ant.y <= Math.max(surfYHere, natSurfYHere) + 2.0;
        const isDishOk = (testGa) =>
          !dishBox ||
          !antOverlapsWaterDish(
            { ...ant, gasterAngle: testGa, _frameSync: null },
            dishBox,
            0.0
          );
        let clearedByGasterFlex = false;
        if (!isQueen) {
          let soilOnlyGa = null;
          for (const off of gasterOffsets) {
            const testGa = wrapAngle(ant.angle + off);
            const p = this.getAntSegmentPoints(ant, ant.angle, ant.headAngle, testGa);
            if (!this._isGasterSolid(p, world)) {
              if (isDishOk(testGa)) {
                ant.gasterAngle = testGa;
                clearedByGasterFlex = true;
                break;
              }
              if (soilOnlyGa === null) soilOnlyGa = testGa;
            }
          }
          if (!clearedByGasterFlex && soilOnlyGa !== null && !nearDish) {
            ant.gasterAngle = soilOnlyGa;
            clearedByGasterFlex = true;
          }
        }
        if (!clearedByGasterFlex && gInfo) {
          const sdfDirs =
            !isQueen && (ant.surfacePlane || 0) !== 0
              ? [
                  [Math.cos(ant.angle), Math.sin(ant.angle)],
                  [Math.cos(ant.angle) + gInfo.avgNx * 0.65, Math.sin(ant.angle) + gInfo.avgNy * 0.65],
                  [gInfo.avgNx, gInfo.avgNy],
                  [0, -1],
                  [gInfo.avgNx, 0],
                  [0, gInfo.avgNy],
                ]
              : (ant.surfacePlane || 0) !== 0
              ? [
                  [gInfo.avgNx, gInfo.avgNy],
                  [Math.cos(ant.angle), Math.sin(ant.angle)],
                  [0, -1],
                  [gInfo.avgNx, 0],
                  [0, gInfo.avgNy],
                ]
              : [
                  [gInfo.avgNx, gInfo.avgNy],
                  [0, -1],
                  [gInfo.avgNx, 0],
                  [0, gInfo.avgNy],
                ];
          const sdfDists = isQueen ? [0.3, 0.6, 1.0, 1.5, 2.0] : [0.25, 0.5, 0.85, 1.25];
          const prevX = ant.x;
          const prevY = ant.y;
          outerSdf: for (const d of sdfDists) {
            for (const [dx, dy] of sdfDirs) {
              const dLen = Math.hypot(dx, dy);
              if (dLen < 1e-4) continue;
              const sx = clamp(prevX + (dx / dLen) * d, 3, WORLD.WIDTH_MM - 3);
              const sy = clamp(prevY + (dy / dLen) * d, 2, WORLD.HEIGHT_MM - 4);
              if (nearSurfGuard && Math.abs(sy - ant._stepStart.y) > 1.05) continue;
              if (world.isSolidMM(sx, sy) || !world.hasClearLine(prevX, prevY, sx, sy)) continue;
              ant.x = sx;
              ant.y = sy;
              const p0 = this.getAntSegmentPoints(ant);
              if (!world.isSolidMM(p0.headX, p0.headY) && !this._isGasterSolid(p0, world)) {
                clearedByGasterFlex = true;
                break outerSdf;
              }
              if (!world.isSolidMM(p0.headX, p0.headY)) {
                for (const off of gasterOffsets) {
                  const testGa = wrapAngle(ant.angle + off);
                  const pf = this.getAntSegmentPoints(ant, ant.angle, ant.headAngle, testGa);
                  if (!this._isGasterSolid(pf, world)) {
                    ant.gasterAngle = testGa;
                    clearedByGasterFlex = true;
                    break outerSdf;
                  }
                }
              }
            }
          }
          if (!clearedByGasterFlex) {
            ant.x = prevX;
            ant.y = prevY;
          }
        }
        if (!clearedByGasterFlex) {
          let clearedByForward = false;
          const fwdDists = isQueen ? [0.5, 0.9, 1.4, 2.0, 2.8, 3.6] : [0.5, 0.9, 1.4, 2.0];
          for (const fwd of fwdDists) {
            const fx = clamp(ant.x + Math.cos(ant.angle) * fwd, 3, WORLD.WIDTH_MM - 3);
            const fy = clamp(ant.y + Math.sin(ant.angle) * fwd, 2, WORLD.HEIGHT_MM - 4);
            if (nearSurfGuard && Math.abs(fy - ant._stepStart.y) > 1.05) continue;
            if (world.isSolidMM(fx, fy)) continue;
            const prevX = ant.x;
            const prevY = ant.y;
            ant.x = fx;
            ant.y = fy;
            const p = this.getAntSegmentPoints(ant);
            if (!world.isSolidMM(p.headX, p.headY) && !this._isGasterSolid(p, world)) {
              if (
                isQueen &&
                dist(prevX, prevY, ant.targetX, ant.targetY) < 2.5 &&
                (ant.targetX - ant.x) * Math.cos(ant.angle) < 0
              ) {
                ant.targetX = ant.x;
              }
              clearedByForward = true;
              break;
            }
            ant.x = prevX;
            ant.y = prevY;
          }
          if (!clearedByForward && isQueen) {
            for (const off of gasterOffsets) {
              const testGa = wrapAngle(ant.angle + off);
              const p = this.getAntSegmentPoints(ant, ant.angle, ant.headAngle, testGa);
              if (!this._isGasterSolid(p, world)) {
                ant.gasterAngle = testGa;
                break;
              }
            }
          }
        }
      }

      // Only adjust thorax axis within +-0.48*PI (never reversing 180°!) if still clipped sideways
      pts = this.getAntSegmentPoints(ant);
      if (world.isSolidMM(pts.headX, pts.headY) || this._isGasterSolid(pts, world)) {
        const tryGasterFlex = (ang, ha) => {
          const p0 = this.getAntSegmentPoints(ant, ang, ha, ant.gasterAngle);
          if (!this._isGasterSolid(p0, world) && isDishClearForPose(ant.x, ant.y, ang, ha, ant.gasterAngle)) {
            return ant.gasterAngle;
          }
          for (const off of [0.16, -0.16, 0.34, -0.34, 0.54, -0.54, 0.72, -0.72]) {
            const testGa = wrapAngle(ang + off);
            const pf = this.getAntSegmentPoints(ant, ang, ha, testGa);
            if (!this._isGasterSolid(pf, world) && isDishClearForPose(ant.x, ant.y, ang, ha, testGa)) {
              return testGa;
            }
          }
          return null;
        };
        let clearedByOffset = false;
        if (isUnderground) {
          const prevX = ant.x;
          const prevY = ant.y;
          for (const dy of [-0.25, 0.25, -0.5, 0.5, -0.8, 0.8, -1.2]) {
            const ly = clamp(prevY + dy, 2, WORLD.HEIGHT_MM - 4);
            if (world.isSolidMM(prevX, ly)) continue;
            ant.y = ly;
            const p = this.getAntSegmentPoints(ant);
            if (!world.isSolidMM(p.headX, p.headY)) {
              const goodGa = tryGasterFlex(ant.angle, ant.headAngle);
              if (goodGa !== null) {
                ant.gasterAngle = goodGa;
                clearedByOffset = true;
                break;
              }
            }
          }
          if (!clearedByOffset) {
            ant.y = prevY;
            const latList = isQueen ? [0.4, -0.4, 0.8, -0.8, 1.4, -1.4, 2.2, -2.2] : [0.4, -0.4, 0.8, -0.8];
            for (const lat of latList) {
              const lx = clamp(prevX + lat, 3, WORLD.WIDTH_MM - 3);
              if (world.isSolidMM(lx, prevY)) continue;
              if (isQueen && !world.hasClearLine(prevX, prevY, lx, prevY)) continue;
              ant.x = lx;
              const p = this.getAntSegmentPoints(ant);
              if (!world.isSolidMM(p.headX, p.headY)) {
                const goodGa = tryGasterFlex(ant.angle, ant.headAngle);
                if (goodGa !== null) {
                  ant.gasterAngle = goodGa;
                  clearedByOffset = true;
                  break;
                }
              }
            }
            if (!clearedByOffset && isQueen) {
              for (const dx of [0.8, -0.8, 1.6, -1.6]) {
                for (const dy of [-0.5, 0.5, -1.0]) {
                  const lx = clamp(prevX + dx, 3, WORLD.WIDTH_MM - 3);
                  const ly = clamp(prevY + dy, 2, WORLD.HEIGHT_MM - 4);
                  if (world.isSolidMM(lx, ly) || !world.hasClearLine(prevX, prevY, lx, ly)) continue;
                  ant.x = lx;
                  ant.y = ly;
                  const p = this.getAntSegmentPoints(ant);
                  if (!world.isSolidMM(p.headX, p.headY)) {
                    const goodGa = tryGasterFlex(ant.angle, ant.headAngle);
                    if (goodGa !== null) {
                      ant.gasterAngle = goodGa;
                      clearedByOffset = true;
                      break;
                    }
                  }
                }
                if (clearedByOffset) break;
              }
            }
            if (!clearedByOffset) {
              ant.x = prevX;
              ant.y = prevY;
            }
          }
        }
        if (!clearedByOffset) {
          const axisOffsets = [];
          const toHorizSign =
            angleDiff(ant.angle, Math.cos(ant.angle) >= 0 ? 0 : Math.PI) >= 0 ? 1 : -1;
          for (let d = 0.12; d <= Math.PI * 0.48; d += 0.12) {
            if (isQueen) {
              axisOffsets.push(d * toHorizSign, -d * toHorizSign);
            } else {
              axisOffsets.push(d, -d);
            }
          }
          for (const off of axisOffsets) {
            const testA = wrapAngle(ant.angle + off);
            const p = this.getAntSegmentPoints(ant, testA, testA, testA);
            if (!world.isSolidMM(p.headX, p.headY)) {
              const goodGa = tryGasterFlex(testA, testA);
              if (goodGa !== null) {
                // Smooth partial alignment or immediate clearance if needed
                const blend = wrapAngle(ant.angle + angleDiff(ant.angle, testA) * 0.45);
                const pb = this.getAntSegmentPoints(ant, blend, blend, blend);
                if (!world.isSolidMM(pb.headX, pb.headY) && !this._isGasterSolid(pb, world) && isDishClearForPose(ant.x, ant.y, blend, blend, blend)) {
                  ant.angle = blend;
                  ant.headAngle = blend;
                  ant.gasterAngle = blend;
                } else {
                  ant.angle = testA;
                  ant.headAngle = testA;
                  ant.gasterAngle = goodGa;
                }
                break;
              }
            }
          }
        }
      }
    }

    // Final safety wrap and clamp on joint limits
    ant.angle = wrapAngle(ant.angle);
    ant.headAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, ant.headAngle), -0.60, 0.60));
    ant.gasterAngle = wrapAngle(ant.angle + clamp(angleDiff(ant.angle, ant.gasterAngle), -0.76, 0.76));
  }

  _updateAntFrame3D(ant, world, moveDt, prevPos = null, isPostCollision = false, solidObjects = null) {
    if (!ant || ant.state === ANT_STATE.DEAD) return;
    const hasLiveFrame =
      Number.isFinite(ant.nx) &&
      Number.isFinite(ant.ny) &&
      Number.isFinite(ant.nz) &&
      Number.isFinite(ant.fx) &&
      Number.isFinite(ant.fy) &&
      Number.isFinite(ant.fz);
    const prevFr =
      !isPostCollision && ant._preFrame
        ? ant._preFrame
        : hasLiveFrame
        ? orthonormalizeFrame(ant.nx, ant.ny, ant.nz, ant.fx, ant.fy, ant.fz)
        : ensureAntFrame(ant);
    const isQueen = ant.caste === CASTE.QUEEN;
    const s = isQueen ? 4.45 : 2.75;
    const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
    const isTurning = (ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1;

    if (isTurning) {
      const turnFr = legacyPoseToFrame(ant);
      ant.nx = turnFr.nx;
      ant.ny = turnFr.ny;
      ant.nz = turnFr.nz;
      ant.fx = turnFr.fx;
      ant.fy = turnFr.fy;
      ant.fz = turnFr.fz;

      const u = turnEase(clamp(ant.turnProgress, 0, 1));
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
      const envH = Math.pow(Math.sin(clamp(u * 1.12, 0, 1) * Math.PI), 0.6);
      const envG = Math.pow(Math.sin(clamp((u - 0.08) / 0.92, 0, 1) * Math.PI), 0.6);
      ant.headYaw = turnYawDir * Math.min(0.55, Math.atan2((isQueen ? 0.51 : 0.48) * s, turnR)) * envH;
      ant.gasterYaw = -turnYawDir * Math.min(0.68, Math.atan2((isQueen ? 0.64 : 0.60) * s, turnR)) * envG;
      ant.headPitch = 0;
      ant.gasterPitch = 0;
      stampFrameSync(ant);
      this._enforceGasterClearOfSoil3D(ant, world, {
        allowShift: !isPostCollision,
        maxShiftMM: isQueen ? 1.4 : 1.0,
      });
      return;
    }

    const curZ = clamp(ant.z ?? 0, -GLASS_STAND_Z, GLASS_STAND_Z);
    const legFr = legacyPoseToFrame(ant);
    const surfHere = world.getSurfaceYMM(ant.x);
    const onTopSurf = ant.y <= surfHere + 1.5;
    const transitioningGlass =
      Math.abs(ant.targetZ || 0) >= 4.35 ||
      Boolean(ant._needsGlassZLock) ||
      !onTopSurf;
    const needsSdfSample = ant.surfacePlane === 0 && Math.abs(curZ) > 3.25 && transitioningGlass;

    let tNx = legFr.nx;
    let tNy = legFr.ny;
    let tNz = legFr.nz;
    if (ant.surfacePlane === 1 || ant.surfacePlane === -1) {
      tNx = 0;
      tNy = 0;
      tNz = ant.surfacePlane;
    } else if (needsSdfSample) {
      const sdf = getWorldSDF(world);
      const sd = sdf.sample(ant.x, ant.y, curZ, clearance, { filletMM: 1.1 });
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

    const emergencyGlassSnap =
      Math.abs(curZ) >= 4.35 &&
      (ant.surfacePlane === 1 || ant.surfacePlane === -1) &&
      prevPos !== null &&
      Math.abs(curZ - prevPos.z) > 1.5;

    let newNx = tNx;
    let newNy = tNy;
    let newNz = tNz;
    if (!emergencyGlassSnap && moveDt > 0) {
      const dotN = clamp(prevFr.nx * tNx + prevFr.ny * tNy + prevFr.nz * tNz, -1, 1);
      const angN = Math.acos(dotN);
      const maxNormStep = isPostCollision
        ? ant.surfacePlane !== 0 && Math.abs(curZ) >= 4.35
          ? 0.28
          : 0.14
        : Math.max(0.28, 5.8 * moveDt);
      if (angN > maxNormStep && angN >= 1e-5) {
        const t = maxNormStep / angN;
        const sinA = Math.sin(angN);
        const w0 = Math.sin((1 - t) * angN) / sinA;
        const w1 = Math.sin(t * angN) / sinA;
        const bx = prevFr.nx * w0 + tNx * w1;
        const by = prevFr.ny * w0 + tNy * w1;
        const bz = prevFr.nz * w0 + tNz * w1;
        const bLen = Math.hypot(bx, by, bz) || 1;
        newNx = bx / bLen;
        newNy = by / bLen;
        newNz = bz / bLen;
      }
    }

    const pt = rotateVecFromTo(prevFr.fx, prevFr.fy, prevFr.fz, prevFr.nx, prevFr.ny, prevFr.nz, newNx, newNy, newNz);
    const desX = Math.cos(ant.angle || 0);
    const desY = Math.sin(ant.angle || 0);
    const rawDesZ =
      !isQueen &&
      ant.surfacePlane === 0 &&
      Math.abs(newNz) < 0.20 &&
      Math.abs(curZ) < 3.15 &&
      Number.isFinite(ant._travelDirZ) &&
      Math.abs(ant._travelDirZ) > 0.01
        ? clamp(ant._travelDirZ, -0.55, 0.55)
        : 0;
    const computeFr = (desZ) => {
      const gn = desX * newNx + desY * newNy + desZ * newNz;
      const tanLen = Math.hypot(desX - newNx * gn, desY - newNy * gn, desZ - newNz * gn);
      return (!isPostCollision || emergencyGlassSnap) && tanLen >= 0.15
        ? (() => {
            const st = steerForwardToward(
              pt.x,
              pt.y,
              pt.z,
              newNx,
              newNy,
              newNz,
              desX,
              desY,
              desZ,
              emergencyGlassSnap ? Math.PI : Math.max(0.35, 10.0 * moveDt)
            );
            return orthonormalizeFrame(newNx, newNy, newNz, st.fx, st.fy, st.fz);
          })()
        : orthonormalizeFrame(newNx, newNy, newNz, pt.x, pt.y, pt.z);
    };
    let fr = computeFr(rawDesZ);
    if (
      rawDesZ !== 0 &&
      isAntGasterSoilBlocked(ant, world, undefined, undefined, null, {
        frame: fr,
        gasterPitch: Number.isFinite(ant.gasterPitch) ? ant.gasterPitch : 0,
        gasterYaw: 0,
      })
    ) {
      fr = computeFr(0);
    }

    ant.nx = fr.nx;
    ant.ny = fr.ny;
    ant.nz = fr.nz;
    ant.fx = fr.fx;
    ant.fy = fr.fy;
    ant.fz = fr.fz;

    const sf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
    const prevSenseHY = Number.isFinite(ant._senseHeadYaw) ? ant._senseHeadYaw : 0;
    const tgtSenseHY = Number.isFinite(ant._senseHeadYawTarget) ? ant._senseHeadYawTarget : 0;
    ant._senseHeadYaw = prevSenseHY + (tgtSenseHY - prevSenseHY) * Math.min(1, Math.max(0.01, moveDt) * 4.5);
    if (Math.abs(ant._senseHeadYaw) < 0.005) ant._senseHeadYaw = 0;

    if (sf !== 0) {
      ant.headYaw = clamp(-sf * angleDiff(ant.angle || 0, ant.headAngle ?? (ant.angle || 0)), -0.58, 0.58);
      ant.gasterYaw = clamp(-sf * angleDiff(ant.angle || 0, ant.gasterAngle ?? (ant.angle || 0)), -0.70, 0.70);
      ant.headPitch = 0;
      ant.gasterPitch = 0;
    } else {
      const candHY = Math.abs(fr.nz) < 0.25 ? clamp(ant._senseHeadYaw, -0.32, 0.32) : 0;
      ant.headYaw = candHY;
      ant.gasterYaw = 0;
      const flip = ant.facingLeft ? -1 : 1;
      const baseHeadP = clamp(angleDiff(ant.angle || 0, ant.headAngle ?? (ant.angle || 0)) * flip, -0.58, 0.58);
      const baseGasterP = clamp(angleDiff(ant.angle || 0, ant.gasterAngle ?? (ant.angle || 0)) * flip, -0.72, 0.72);
      const absNz = Math.abs(fr.nz);
      if (absNz > 0.08 && absNz < 0.96) {
        const sdf = getWorldSDF(world);
        const hS = sdf.sample(
          ant.x + fr.fx * 0.45 * s,
          ant.y + fr.fy * 0.45 * s,
          clamp(curZ + fr.fz * 0.45 * s, -GLASS_STAND_Z, GLASS_STAND_Z),
          clearance,
          { filletMM: 1.1 }
        );
        const gS = sdf.sample(
          ant.x - fr.fx * 0.55 * s,
          ant.y - fr.fy * 0.55 * s,
          clamp(curZ - fr.fz * 0.55 * s, -GLASS_STAND_Z, GLASS_STAND_Z),
          clearance,
          { filletMM: 1.1 }
        );
        const curvHead = (hS.nx - fr.nx) * fr.fx + (hS.ny - fr.ny) * fr.fy + (hS.nz - fr.nz) * fr.fz;
        const curvGaster = (gS.nx - fr.nx) * fr.fx + (gS.ny - fr.ny) * fr.fy + (gS.nz - fr.nz) * fr.fz;
        const soilW = Math.max(0, 1 - absNz);
        ant.headPitch = clamp(baseHeadP * soilW + curvHead * 0.65, -0.58, 0.58);
        const candGasterP = clamp(baseGasterP * soilW + curvGaster * 0.65, -0.70, 0.70);
        ant.gasterPitch = !isAntGasterSoilBlocked(ant, world, undefined, undefined, null, {
          frame: fr,
          gasterPitch: candGasterP,
          gasterYaw: 0,
        })
          ? candGasterP
          : baseGasterP;
      } else {
        ant.headPitch = baseHeadP;
        ant.gasterPitch = baseGasterP;
      }
      if (candHY !== 0) {
        stampFrameSync(ant);
        const hSp = getAntBodySpheres(ant)[0];
        if (world.isSolidMM(hSp.x, hSp.y)) {
          ant.headYaw = 0;
        }
      }
    }
    stampFrameSync(ant);
    this._enforceGasterClearOfSoil3D(ant, world, {
      allowShift: !isPostCollision,
      maxShiftMM: isQueen ? 1.6 : 1.2,
    });
  }

  _updateSurfaceAttachment(ant, world, moveDt, solidObjects = null, allowRevert = true) {
    if (ant.state === ANT_STATE.DEAD) {
      ant.surfacePlane = 0;
      return;
    }
    const isQueen = ant.caste === CASTE.QUEEN;
    const s = isQueen ? 4.45 : 2.75;
    const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
    const hasSoilSupport = world.hasSoilFootSupport(
      ant.x,
      ant.y,
      ant.angle,
      ant.facingLeft,
      clearance,
      s
    );
    const surfHere = world.getSurfaceYMM(ant.x);
    let queenLanding = false;
    if (
      isQueen &&
      !hasSoilSupport &&
      ant.y > surfHere + 1.5 &&
      Math.abs(Math.sin(ant.angle)) < 0.35 &&
      (ant.turnProgress ?? -1) < 0
    ) {
      const landFloorY = world.findFloorYMM(ant.x, ant.y, 2.8);
      if (
        landFloorY !== null &&
        landFloorY - ant.y <= 2.8 &&
        this._isQueenHorizontalPoseClear(ant, world, ant.x, landFloorY - QUEEN_FOOT_MM, ant.facingLeft)
      ) {
        queenLanding = true;
      }
    }
    const hasSoil = hasSoilSupport || queenLanding || hasSolidObjectFootSupport(ant, solidObjects, clearance);
    ant._needsGlassZLock = !hasSoilSupport && !queenLanding;
    const goalSurf = world.getSurfaceYMM(ant.targetX ?? ant.x);
    const crossingMouthHoriz =
      ant.y <= surfHere + 1.5 &&
      Math.abs(Math.sin(ant.angle)) < 0.55 &&
      (ant.targetY ?? ant.y) <= goalSurf + 2.2 &&
      !(ant._wantGlassDetach && hasSoilSupport && !world.isOpenShaftMouthAt(ant.x)) &&
      (world.isOpenShaftMouthAt(ant.x) ||
        (ant.speed > 0.2 && world.isOpenShaftMouthAt(ant.x + Math.cos(ant.angle) * 3.5)));

    const curZ = ant.z ?? 0;
    const dishBox = getWaterDishBox(world);
    const pickPane = () => {
      if (isQueen) return 1;
      const prof = getAntSensoryProfile(ant, world, null, this._lastLightMode);
      return chooseBestGlassPane(
        ant,
        Math.cos(ant.angle || 0),
        Math.sin(ant.angle || 0),
        this.ants,
        world,
        prof
      );
    };

    if (!hasSoil) {
      if ((ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1 && (ant.turnSurfacePlane || 0) === 0) {
        const turnKeepMargin = isQueen ? clearance + 2.4 : clearance + 1.25;
        if (getWorldSDF(world).sampleSoil2D(ant.x, ant.y) <= turnKeepMargin) {
          ant.surfacePlane = 0;
          ant._needsGlassZLock = false;
          if (isQueen) {
            const floorY = world.findFloorYMM(ant.x, ant.y, 3.2);
            if (floorY !== null && floorY - clearance > ant.y) {
              const ty = Math.min(floorY - clearance, ant.y + 0.45);
              if (
                !world.isSolidMM(ant.x, ty) &&
                world.hasClearLine(ant.x, ant.y, ant.x, ty) &&
                hasAllSpheresClearOfSoil(ant, world, ant.x, ty, curZ) &&
                !wouldAntOverlapAt(ant, ant.x, ty, curZ, solidObjects, this.ants, dishBox)
              ) {
                ant.y = ty;
              }
            }
          }
          return;
        }
      }
      if (ant.surfacePlane === 1 || ant.surfacePlane === -1) {
        ant.surfaceHoldTimer = Math.max(ant.surfaceHoldTimer || 0, 0.45);
        ant.targetZ = ant.surfacePlane === 1 ? -4.4 : 4.4;
        ant.z = ant.targetZ;
        return;
      }
      if (!isQueen && Math.abs(curZ) < 3.6 && ant.y > surfHere + 1.5) {
        for (const dy of [0.25, 0.55, 0.90, 1.25, 1.65, 2.10, 2.60]) {
          const ty = ant.y + dy;
          if (world.isSolidMM(ant.x, ty) || !world.hasClearLine(ant.x, ant.y, ant.x, ty)) continue;
          const hasSup =
            world.hasSoilFootSupport(ant.x, ty, ant.angle, ant.facingLeft, clearance, s) ||
            hasSolidObjectFootSupport({ ...ant, y: ty }, solidObjects, clearance);
          if (
            hasSup &&
            hasAllSpheresClearOfSoil(ant, world, ant.x, ty, curZ) &&
            !wouldAntOverlapAt(ant, ant.x, ty, curZ, solidObjects, this.ants, dishBox)
          ) {
            ant.y = ty;
            ant._needsGlassZLock = false;
            return;
          }
        }
      }
      const isRefuse =
        ant.carrying === CARRY.SOIL ||
        ant.carrying === CARRY.CORPSE ||
        ant.carrying === CARRY.CHAFF;
      const descendingEmpty =
        ant.carrying === CARRY.NONE &&
        Math.sin(ant.angle) > 0.65 &&
        (ant.targetY ?? ant.y) - ant.y > 4.0;
      const checkEndpointFlip = ant.y <= surfHere + 2.5 || (!isRefuse && !descendingEmpty);
      let nextPlane = pickPane(false);
      const prefZ = nextPlane === 1 ? -4.4 : 4.4;
      const isUnderground = ant.y > surfHere + 1.5;
      let nearbyAntCount = 0;
      if (isUnderground && solidObjects && solidObjects.length > 0 && Math.abs(prefZ - curZ) > 0.55) {
        for (const o of this.ants) {
          if (o.id === ant.id || o.state === ANT_STATE.DEAD) continue;
          if (Math.abs(o.x - ant.x) < 10.5 && Math.abs(o.y - ant.y) < 8.5) {
            nearbyAntCount++;
            if (nearbyAntCount >= 2) break;
          }
        }
      }
      if (nearbyAntCount >= 2) {
        if (allowRevert && ant._stepStart) {
          const st = ant._stepStart;
          const stSup =
            !world.isSolidMM(st.x, st.y) &&
            (world.hasSoilFootSupport(st.x, st.y, ant.angle, ant.facingLeft, clearance, s) ||
              hasSolidObjectFootSupport(
                { ...ant, x: st.x, y: st.y, z: st.z },
                solidObjects,
                clearance
              ));
          if (stSup) {
            const saved = { x: ant.x, y: ant.y, z: ant.z, sf: ant.surfacePlane, lock: ant._needsGlassZLock };
            ant.x = st.x;
            ant.y = st.y;
            ant.z = st.z;
            ant.surfacePlane = st.surfacePlane;
            ant._needsGlassZLock = false;
            let stClear = hasAllSpheresClearOfSoil(ant, world, st.x, st.y, st.z);
            if (stClear && dishBox && antOverlapsWaterDish(ant, dishBox, 0.01)) stClear = false;
            if (stClear && solidObjects) {
              for (const obj of solidObjects) {
                if (obj.ref?.carriedBy === ant.id) continue;
                if (Math.abs(st.x - obj.x) > obj.rx + 6.8 || Math.abs(st.y - obj.y) > obj.ry + 6.5) continue;
                if (antOverlapsObject(ant, obj, 0.01)) {
                  stClear = false;
                  break;
                }
              }
            }
            if (stClear) {
              for (const other of this.ants) {
                if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
                if (Math.abs(other.x - st.x) > 12.5 || Math.abs(other.y - st.y) > 10.5) continue;
                if (antsOverlap(ant, other, 0.01)) {
                  stClear = false;
                  break;
                }
              }
            }
            if (stClear) {
              ant.speed = 0;
              return;
            }
            ant.x = saved.x;
            ant.y = saved.y;
            ant.z = saved.z;
            ant.surfacePlane = saved.sf;
            ant._needsGlassZLock = saved.lock;
          }
        }
        const dropTowardFloor =
          !isQueen &&
          ant.state !== ANT_STATE.NURSE &&
          Math.abs(curZ) < 3.6 &&
          Math.abs(Math.sin(ant.angle)) < 0.55 &&
          world.findFloorYMM(ant.x, ant.y, 4.0) !== null;
        if (dropTowardFloor) {
          for (const dropStep of [0.45, 0.25]) {
            const dropY = ant.y + dropStep;
            if (
              !world.isSolidMM(ant.x, dropY) &&
              world.hasClearLine(ant.x, ant.y, ant.x, dropY) &&
              hasAllSpheresClearOfSoil(ant, world, ant.x, dropY, curZ) &&
              !wouldAntOverlapAt(ant, ant.x, dropY, curZ, solidObjects, this.ants, dishBox)
            ) {
              ant.y = dropY;
              ant._approachingGlass = true;
              ant._needsGlassZLock = false;
              return;
            }
          }
        }
        const stepZ = clamp(curZ + clamp(prefZ - curZ, -0.50, 0.50), -4.4, 4.4);
        if (
          isZPathClear(ant, curZ, stepZ, world, this.ants, solidObjects, dishBox, {
            includeEnd: true,
            strictEnd: true,
          })
        ) {
          ant.z = stepZ;
        } else if (!isQueen) {
          const dropY = ant.y + 0.35;
          if (
            !world.isSolidMM(ant.x, dropY) &&
            world.hasClearLine(ant.x, ant.y, ant.x, dropY) &&
            hasAllSpheresClearOfSoil(ant, world, ant.x, dropY, curZ) &&
            !wouldAntOverlapAt(ant, ant.x, dropY, curZ, solidObjects, this.ants, dishBox)
          ) {
            ant.y = dropY;
          }
        }
        ant.targetZ = prefZ;
        ant._approachingGlass = true;
        ant._needsGlassZLock = false;
        return;
      }
      const isStartToTargetClear = (tx, ty, tz, tSf) => {
        if (
          !isZPathClear(ant, curZ, tz, world, this.ants, solidObjects, dishBox, {
            fromX: ant.x,
            fromY: ant.y,
            testX: tx,
            testY: ty,
            includeEnd: true,
            strictEnd: true,
            testSf: tSf,
          })
        ) {
          return false;
        }
        if (
          ant._stepStart &&
          Math.hypot(ant.x - ant._stepStart.x, ant.y - ant._stepStart.y, curZ - ant._stepStart.z) > 0.15
        ) {
          return isZPathClear(ant, ant._stepStart.z, tz, world, this.ants, solidObjects, dishBox, {
            fromX: ant._stepStart.x,
            fromY: ant._stepStart.y,
            testX: tx,
            testY: ty,
            includeEnd: true,
            strictEnd: true,
            testSf: tSf,
          });
        }
        return true;
      };
      const prefFullClear =
        !checkEndpointFlip ||
        (isUnderground
          ? isStartToTargetClear(ant.x, ant.y, prefZ, nextPlane)
          : isZPathClear(ant, curZ, prefZ, world, this.ants, solidObjects, dishBox, {
              includeEnd: true,
              testSf: nextPlane,
            }));
      if (!prefFullClear) {
        const oppPlane = -nextPlane;
        const oppZ = oppPlane === 1 ? -4.4 : 4.4;
        const oppFullClear =
          !isQueen &&
          Math.abs(oppZ - curZ) <= 5.0 &&
          isZPathClear(ant, curZ, oppZ, world, this.ants, solidObjects, dishBox, {
            includeEnd: true,
            testSf: oppPlane,
          });
        if (oppFullClear) {
          nextPlane = oppPlane;
        } else {
          if (checkEndpointFlip && allowRevert && ant._stepStart) {
            const st = ant._stepStart;
            const stSup =
              !world.isSolidMM(st.x, st.y) &&
              (world.hasSoilFootSupport(st.x, st.y, ant.angle, ant.facingLeft, clearance, s) ||
                hasSolidObjectFootSupport(
                  { ...ant, x: st.x, y: st.y, z: st.z },
                  solidObjects,
                  clearance
                ));
            if (stSup) {
              const saved = { x: ant.x, y: ant.y, z: ant.z, sf: ant.surfacePlane, lock: ant._needsGlassZLock };
              ant.x = st.x;
              ant.y = st.y;
              ant.z = st.z;
              ant.surfacePlane = st.surfacePlane;
              ant._needsGlassZLock = false;
              let stClear = hasAllSpheresClearOfSoil(ant, world, st.x, st.y, st.z);
              if (stClear && dishBox && antOverlapsWaterDish(ant, dishBox, 0.01)) stClear = false;
              if (stClear && solidObjects) {
                for (const obj of solidObjects) {
                  if (obj.ref?.carriedBy === ant.id) continue;
                  if (Math.abs(st.x - obj.x) > obj.rx + 6.8 || Math.abs(st.y - obj.y) > obj.ry + 6.5) continue;
                  if (antOverlapsObject(ant, obj, 0.01)) {
                    stClear = false;
                    break;
                  }
                }
              }
              if (stClear) {
                for (const other of this.ants) {
                  if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
                  if (Math.abs(other.x - st.x) > 12.5 || Math.abs(other.y - st.y) > 10.5) continue;
                  if (antsOverlap(ant, other, 0.01)) {
                    stClear = false;
                    break;
                  }
                }
              }
              if (stClear) {
                ant.speed = 0;
                return;
              }
              ant.x = saved.x;
              ant.y = saved.y;
              ant.z = saved.z;
              ant.surfacePlane = saved.sf;
              ant._needsGlassZLock = saved.lock;
            }
          }
          if (isUnderground && !(solidObjects && solidObjects.length > 0 && Math.abs(prefZ - curZ) > 0.90)) {
            const landOffsets = [
              [0.6, 0], [-0.6, 0], [0, -0.6], [0, 0.6],
              [0.7, -0.7], [-0.7, -0.7], [0.7, 0.7], [-0.7, 0.7],
              [1.2, 0], [-1.2, 0], [0, -1.2], [0, 1.2],
              [1.2, -0.9], [-1.2, -0.9], [1.2, 0.9], [-1.2, 0.9],
              [1.8, 0], [-1.8, 0], [0, -1.8], [0, 1.8],
            ];
            for (const [ox, oy] of landOffsets) {
              const cx = clamp(ant.x + ox, WORLD.WALL_MARGIN_MM, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM);
              const cy = clamp(ant.y + oy, 4, WORLD.HEIGHT_MM - 4);
              if (world.isSolidMM(cx, cy) || !world.hasClearLine(ant.x, ant.y, cx, cy)) continue;
              if (!hasAllSpheresClearOfSoil({ ...ant, surfacePlane: nextPlane }, world, cx, cy, prefZ)) continue;
              if (isStartToTargetClear(cx, cy, prefZ, nextPlane)) {
                if ((ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1) {
                  const turnProbe = {
                    ...ant,
                    x: cx,
                    y: cy,
                    z: prefZ,
                    surfacePlane: nextPlane,
                    turnSurfacePlane: nextPlane,
                    gasterPitch: undefined,
                    gasterYaw: undefined,
                  };
                  if (isAntGasterSoilBlocked(turnProbe, world)) continue;
                }
                ant.x = cx;
                ant.y = cy;
                ant.surfacePlane = nextPlane;
                if ((ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1) {
                  ant.turnSurfacePlane = nextPlane;
                }
                ant.surfaceHoldTimer = Math.max(ant.surfaceHoldTimer || 0, 0.45);
                ant.targetZ = prefZ;
                ant.z = prefZ;
                return;
              }
            }
          }
          if (
            isUnderground &&
            solidObjects &&
            solidObjects.length > 0 &&
            Math.abs(prefZ - curZ) > 0.60
          ) {
            const stepZ = clamp(curZ + clamp(prefZ - curZ, -0.50, 0.50), -4.4, 4.4);
            if (
              isZPathClear(ant, curZ, stepZ, world, this.ants, solidObjects, dishBox, {
                includeEnd: true,
                strictEnd: true,
              })
            ) {
              ant.z = stepZ;
            } else if (!isQueen) {
              const dropY = ant.y + 0.35;
              if (
                !world.isSolidMM(ant.x, dropY) &&
                world.hasClearLine(ant.x, ant.y, ant.x, dropY) &&
                hasAllSpheresClearOfSoil(ant, world, ant.x, dropY, curZ) &&
                !wouldAntOverlapAt(ant, ant.x, dropY, curZ, solidObjects, this.ants, dishBox)
              ) {
                ant.y = dropY;
              }
            }
            ant.targetZ = prefZ;
            ant._approachingGlass = true;
            ant._needsGlassZLock = false;
            return;
          }
          const prefClear = isZPathClear(ant, curZ, prefZ, world, this.ants, solidObjects, dishBox, {
            includeEnd: false,
            ignoreDestPlane: nextPlane,
          });
          if (!prefClear) {
            const oppClear =
              !isQueen &&
              Math.abs(oppZ - curZ) <= 5.0 &&
              isZPathClear(ant, curZ, oppZ, world, this.ants, solidObjects, dishBox, {
                includeEnd: false,
                ignoreDestPlane: oppPlane,
              });
            if (oppClear) {
              nextPlane = oppPlane;
            } else {
              const startHasSupport =
                ant._stepStart &&
                !world.isSolidMM(ant._stepStart.x, ant._stepStart.y) &&
                (world.hasSoilFootSupport(ant._stepStart.x, ant._stepStart.y, ant.angle, ant.facingLeft, clearance, s) ||
                  hasSolidObjectFootSupport(
                    { ...ant, x: ant._stepStart.x, y: ant._stepStart.y, z: ant._stepStart.z },
                    solidObjects,
                    clearance
                  ));
              if (allowRevert && startHasSupport) {
                ant.x = ant._stepStart.x;
                ant.y = ant._stepStart.y;
                ant.z = ant._stepStart.z;
                ant.surfacePlane = ant._stepStart.surfacePlane;
                ant._needsGlassZLock = false;
                ant.speed = 0;
                return;
              }
              if (!isQueen && !isRefuse && !descendingEmpty) {
                nextPlane = curZ >= 0 ? -1 : 1;
              }
            }
          }
        }
      }
      if ((ant.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1) {
        const turnProbe = {
          ...ant,
          surfacePlane: nextPlane,
          turnSurfacePlane: nextPlane,
          gasterPitch: undefined,
          gasterYaw: undefined,
        };
        if (isAntGasterSoilBlocked(turnProbe, world)) {
          let shiftedClear = false;
          const flipDir = -(ant.turnDir || 1);
          const flipProbe = { ...turnProbe, turnDir: flipDir };
          if (!isAntGasterSoilBlocked(flipProbe, world)) {
            ant.turnDir = flipDir;
            shiftedClear = true;
          }
          if (!shiftedClear) {
            for (const up of [0.8, 1.6, 2.4, 3.2, 3.8]) {
              const ty = clamp(ant.y - up, 2, WORLD.HEIGHT_MM - 4);
              if (world.isSolidMM(ant.x, ty) || !world.hasClearLine(ant.x, ant.y, ant.x, ty)) continue;
              const upProbe = { ...turnProbe, y: ty, z: nextPlane === 1 ? -4.4 : 4.4 };
              if (
                !isAntGasterSoilBlocked(upProbe, world) &&
                !wouldAntOverlapAt(upProbe, ant.x, ty, upProbe.z, solidObjects, this.ants, dishBox)
              ) {
                ant.y = ty;
                shiftedClear = true;
                break;
              }
            }
          }
          if (!shiftedClear && getWorldSDF(world).sampleSoil2D(ant.x, ant.y) <= 3.5) {
            ant.surfacePlane = 0;
            ant._needsGlassZLock = false;
            return;
          }
        }
        ant.turnSurfacePlane = nextPlane;
      }
      ant.surfacePlane = nextPlane;
      ant.surfaceHoldTimer = Math.max(ant.surfaceHoldTimer || 0, 0.45);
      ant.targetZ = nextPlane === 1 ? -4.4 : 4.4;
      ant.z = ant.targetZ;
    } else if (crossingMouthHoriz && (ant.turnProgress ?? -1) < 0) {
      if (ant.surfacePlane === 1 || ant.surfacePlane === -1) {
        ant.surfaceHoldTimer = Math.max(ant.surfaceHoldTimer || 0, 0.45);
        ant.targetZ = ant.surfacePlane === 1 ? -4.4 : 4.4;
        ant.z = ant.targetZ;
        return;
      }
      let nextPlane =
        (ant._mouthPaneTimer || 0) > 0 && (ant._mouthPane === 1 || ant._mouthPane === -1)
          ? ant._mouthPane
          : pickPane(true);
      const prefZ = nextPlane === 1 ? -4.4 : 4.4;
      const prefFullClear = isZPathClear(ant, curZ, prefZ, world, this.ants, solidObjects, dishBox, {
        includeEnd: true,
        testSf: nextPlane,
      });
      if (!prefFullClear) {
        const oppPlane = -nextPlane;
        const oppZ = oppPlane === 1 ? -4.4 : 4.4;
        if (
          !isQueen &&
          isZPathClear(ant, curZ, oppZ, world, this.ants, solidObjects, dishBox, {
            includeEnd: true,
            testSf: oppPlane,
          })
        ) {
          nextPlane = oppPlane;
        } else if (
          !isZPathClear(ant, curZ, prefZ, world, this.ants, solidObjects, dishBox, {
            includeEnd: false,
            ignoreDestPlane: nextPlane,
          }) &&
          !isQueen &&
          isZPathClear(ant, curZ, oppZ, world, this.ants, solidObjects, dishBox, {
            includeEnd: false,
            ignoreDestPlane: oppPlane,
          })
        ) {
          nextPlane = oppPlane;
        }
      }
      const targetZ = nextPlane === 1 ? -4.4 : 4.4;
      ant.targetZ = targetZ;
      const alreadyMovedZ = ant._stepStart ? Math.abs(curZ - ant._stepStart.z) : 0;
      const remStepZ = Math.max(0, Math.min(8.5 * moveDt, 0.52) - alreadyMovedZ);
      const stepZ = clamp(curZ + clamp(targetZ - curZ, -remStepZ, remStepZ), -4.4, 4.4);
      if (isZPathClear(ant, curZ, stepZ, world, this.ants, solidObjects, dishBox, { includeEnd: true })) {
        ant.z = stepZ;
      } else {
        ant.z = clamp(curZ, -4.4, 4.4);
      }
      if (
        Math.abs(ant.z) >= 4.0 &&
        Math.abs(targetZ - (ant._stepStart?.z ?? curZ)) <= 0.55 &&
        isZPathClear(ant, ant.z, targetZ, world, this.ants, solidObjects, dishBox, {
          testSf: nextPlane,
          includeEnd: true,
        })
      ) {
        ant.surfacePlane = nextPlane;
        ant.surfaceHoldTimer = Math.max(ant.surfaceHoldTimer || 0, 0.45);
        ant.z = targetZ;
      }
    } else if ((ant.surfacePlane || 0) !== 0) {
      if (
        hasSoilSupport &&
        ant.y <= surfHere + 1.5 &&
        (Math.abs(ant.x - world.entranceX) > 6.5 || ant._wantGlassDetach) &&
        !world.isOpenShaftMouthAt(ant.x)
      ) {
        const oldSf = ant.surfacePlane;
        const zLimDetach = isQueen ? QUEEN_Z_LIMIT : 4.35;
        const detachStep = Math.min(isQueen ? 0.55 : 0.28, Math.max(0.12, (ant.speed || 3.5) * moveDt * 0.65));
        const candZ = clamp(curZ + oldSf * detachStep, -zLimDetach, zLimDetach);
        const insideEntranceBand = Math.abs(ant.x - world.entranceX) <= 6.5;
        const detachBlocked =
          insideEntranceBand &&
          (wouldAntOverlapAt({ ...ant, surfacePlane: 0 }, ant.x, ant.y, candZ, solidObjects, this.ants, dishBox) ||
            !isZPathClear(ant, curZ, candZ, world, this.ants, solidObjects, dishBox, { includeEnd: true }));
        if (detachBlocked) {
          ant.z = ant.surfacePlane === 1 ? -4.4 : 4.4;
          ant.targetZ = ant.z;
        } else {
          ant.surfaceHoldTimer = 0;
          ant.surfacePlane = 0;
          ant.targetZ = isQueen ? QUEEN_FORWARD_Z : clamp(curZ * 0.65, -3.0, 3.0);
          ant.z = candZ;
        }
      } else if ((ant.surfaceHoldTimer || 0) <= 0) {
        const oldSf = ant.surfacePlane;
        const zLimDetach = isQueen ? QUEEN_Z_LIMIT : 4.35;
        const detachStep = Math.min(isQueen ? 0.55 : 0.28, Math.max(0.12, (ant.speed || 3.5) * moveDt * 0.65));
        const candZ = clamp(curZ + oldSf * detachStep, -zLimDetach, zLimDetach);
        if (
          !isQueen &&
          !hasSoilSupport &&
          ant.y > surfHere + 1.5 &&
          wouldAntOverlapAt({ ...ant, surfacePlane: 0 }, ant.x, ant.y, candZ, solidObjects, this.ants, dishBox)
        ) {
          ant.z = ant.surfacePlane === 1 ? -4.4 : 4.4;
          ant.targetZ = ant.z;
        } else {
          ant.surfaceHoldTimer = 0;
          ant.surfacePlane = 0;
          ant.targetZ = isQueen ? QUEEN_FORWARD_Z : clamp(curZ * 0.65, -3.0, 3.0);
          ant.z = candZ;
        }
      } else {
        ant.z = ant.surfacePlane === 1 ? -4.4 : 4.4;
        ant.targetZ = ant.z;
      }
    } else {
      ant.z = clamp(curZ, -4.4, 4.4);
    }
  }

  _nudgeToNearestAir(ant, world) {
    if (!world.isSolidMM(ant.x, ant.y)) return;
    const angles = [
      -Math.PI / 2,
      -Math.PI / 4,
      (-Math.PI * 3) / 4,
      0,
      Math.PI,
      Math.PI / 4,
      (Math.PI * 3) / 4,
      Math.PI / 2,
    ];
    for (const r of [0.35, 0.7, 1, 2, 3, 4, 5, 6]) {
      for (const a of angles) {
        const tx = ant.x + Math.cos(a) * r;
        const ty = ant.y + Math.sin(a) * r;
        if (!world.isSolidMM(tx, ty)) {
          ant.x = tx;
          ant.y = ty;
          return;
        }
      }
    }
    // Fallback to nearest shaft node
    const n = this._nearestNode(world, ant.x, ant.y);
    if (n) {
      ant.x = n.x;
      ant.y = n.y;
    }
  }

  serialize() {
    return {
      ants: this.ants,
      brood: this.brood,
      food: this.food,
      corpses: this.corpses,
      digTips: this.digTips,
      events: this.events,
      stats: this.stats,
      _nextAntId: this._nextAntId,
      _nextBroodId: this._nextBroodId,
      _nextFoodId: this._nextFoodId,
      _nextCorpseId: this._nextCorpseId,
      _nextTipId: this._nextTipId,
      _nextEventId: this._nextEventId,
      _queenEggTimer: this._queenEggTimer,
      _colonyCheckAccum: this._colonyCheckAccum,
      _starveLogCooldown: this._starveLogCooldown,
      _lastPatrolReturnAgeSec: this._lastPatrolReturnAgeSec,
      _lastLightExposeAgeSec: this._lastLightExposeAgeSec,
    };
  }

  deserialize(data) {
    this.ants = (data.ants || []).map((a) => {
      const ang = wrapAngle(a.angle ?? 0);
      return {
        ...a,
        angle: ang,
        headAngle: wrapAngle(a.headAngle ?? ang),
        gasterAngle: wrapAngle(a.gasterAngle ?? ang),
        turnProgress: typeof a.turnProgress === 'number' ? a.turnProgress : -1,
        turnDuration:
          typeof a.turnDuration === 'number' && a.turnDuration > 0
            ? Math.min(a.turnDuration, a.caste === CASTE.QUEEN ? 3.5 : 1.8)
            : a.caste === CASTE.QUEEN
            ? 1.55
            : 0.92,
        turnFromAngle: wrapAngle(a.turnFromAngle ?? ang),
        turnToAngle: wrapAngle(a.turnToAngle ?? ang),
        turnFromFacingLeft:
          typeof a.turnFromFacingLeft === 'boolean'
            ? a.turnFromFacingLeft
            : Math.cos(wrapAngle(a.turnFromAngle ?? ang)) < 0,
        turnToFacingLeft:
          typeof a.turnToFacingLeft === 'boolean'
            ? a.turnToFacingLeft
            : Math.cos(wrapAngle(a.turnToAngle ?? ang)) < 0,
        turnArcScale:
          typeof a.turnArcScale === 'number' && Number.isFinite(a.turnArcScale)
            ? clamp(a.turnArcScale, 0.35, 1.0)
            : 1.0,
        turnRadius:
          typeof a.turnRadius === 'number' && Number.isFinite(a.turnRadius)
            ? clamp(a.turnRadius, 0.55, 3.0)
            : a.caste === CASTE.QUEEN
            ? 2.2
            : 2.0,
        turnFwdRadius:
          typeof a.turnFwdRadius === 'number' && Number.isFinite(a.turnFwdRadius)
            ? clamp(a.turnFwdRadius, 0.45, 3.0)
            : a.caste === CASTE.QUEEN
            ? 2.2
            : 2.0,
        turnOnSurface: Boolean(a.turnOnSurface),
        turnSurfacePlane: a.turnSurfacePlane === 1 || a.turnSurfacePlane === -1 ? a.turnSurfacePlane : 0,
        turnStartZ: typeof a.turnStartZ === 'number' && Number.isFinite(a.turnStartZ) ? clamp(a.turnStartZ, -4.4, 4.4) : 0,
        turnEndZ: typeof a.turnEndZ === 'number' && Number.isFinite(a.turnEndZ) ? clamp(a.turnEndZ, -4.4, 4.4) : 0,
        turnFlipped: Boolean(a.turnFlipped),
        turnDir: a.turnDir === 1 ? 1 : -1,
        speedJitter:
          typeof a.speedJitter === 'number' && Number.isFinite(a.speedJitter)
            ? clamp(a.speedJitter, 0.85, 1.2)
            : a.caste === CASTE.QUEEN
            ? 1.0
            : 0.92 + ((a.id * 37) % 21) * 0.01,
        paceFactor:
          typeof a.paceFactor === 'number' && Number.isFinite(a.paceFactor)
            ? clamp(a.paceFactor, 0.45, 1.4)
            : 1.0,
        paceTarget:
          typeof a.paceTarget === 'number' && Number.isFinite(a.paceTarget)
            ? clamp(a.paceTarget, 0.45, 1.4)
            : a.caste === CASTE.QUEEN
            ? 1.0
            : 0.65 + ((a.id * 29) % 60) * 0.01,
        paceTimer: typeof a.paceTimer === 'number' && Number.isFinite(a.paceTimer) ? Math.max(0, a.paceTimer) : 1.8,
        pacePhase:
          typeof a.pacePhase === 'number' && Number.isFinite(a.pacePhase)
            ? a.pacePhase
            : (a.id * 1.3) % (Math.PI * 2),
        burstTimer: typeof a.burstTimer === 'number' && Number.isFinite(a.burstTimer) ? a.burstTimer : 1.8,
        pauseTimer: typeof a.pauseTimer === 'number' && Number.isFinite(a.pauseTimer) ? Math.max(0, a.pauseTimer) : 0,
        pauseKind: typeof a.pauseKind === 'number' ? a.pauseKind : 0,
        groomCooldown:
          typeof a.groomCooldown === 'number' && Number.isFinite(a.groomCooldown)
            ? Math.max(0, a.groomCooldown)
            : 12,
        greetCooldown: typeof a.greetCooldown === 'number' && Number.isFinite(a.greetCooldown) ? Math.max(0, a.greetCooldown) : 0,
        facingFlipCooldown:
          typeof a.facingFlipCooldown === 'number' && Number.isFinite(a.facingFlipCooldown)
            ? Math.max(0, a.facingFlipCooldown)
            : 0,
        surfacePlane: a.surfacePlane === 1 || a.surfacePlane === -1 ? a.surfacePlane : 0,
        surfaceHoldTimer:
          typeof a.surfaceHoldTimer === 'number' && Number.isFinite(a.surfaceHoldTimer)
            ? Math.max(0, a.surfaceHoldTimer)
            : 0,
        preferredWall: a.preferredWall === -1 || a.preferredWall === 1 ? a.preferredWall : a.id % 3 === 0 ? -1 : 1,
        facingLeft: typeof a.facingLeft === 'boolean' ? a.facingLeft : Math.cos(ang) < 0,
        detourPoints: null,
        z:
          typeof a.z === 'number' && Number.isFinite(a.z)
            ? clamp(a.z, -4.4, 4.4)
            : a.caste === CASTE.QUEEN
            ? QUEEN_FORWARD_Z
            : clamp((((a.id * 13) % 11) - 5) * 0.45, -3.4, 3.4),
        targetZ:
          typeof a.targetZ === 'number' && Number.isFinite(a.targetZ)
            ? clamp(a.targetZ, -4.4, 4.4)
            : 0,
        alarmTimer: typeof a.alarmTimer === 'number' && Number.isFinite(a.alarmTimer) ? Math.max(0, a.alarmTimer) : 0,
        digTargetX: typeof a.digTargetX === 'number' ? a.digTargetX : null,
        digTargetY: typeof a.digTargetY === 'number' ? a.digTargetY : null,
        digAffinity:
          typeof a.digAffinity === 'number' && Number.isFinite(a.digAffinity)
            ? clamp(a.digAffinity, 0, 1)
            : a.caste === CASTE.QUEEN
            ? 0
            : Math.pow(((a.id * 37) % 100) / 100, 2.2),
        forageAffinity:
          typeof a.forageAffinity === 'number' && Number.isFinite(a.forageAffinity)
            ? clamp(a.forageAffinity, 0, 1)
            : a.caste === CASTE.QUEEN
            ? 0
            : 0.25 + ((a.id * 53) % 75) * 0.01,
        forageStimulus:
          typeof a.forageStimulus === 'number' && Number.isFinite(a.forageStimulus)
            ? Math.max(0, a.forageStimulus)
            : 0,
        memoryFoodX: typeof a.memoryFoodX === 'number' && Number.isFinite(a.memoryFoodX) ? a.memoryFoodX : null,
        memoryFoodStrength:
          typeof a.memoryFoodStrength === 'number' && Number.isFinite(a.memoryFoodStrength)
            ? clamp(a.memoryFoodStrength, 0, 1)
            : 0,
        broodTargetChamberId: typeof a.broodTargetChamberId === 'string' ? a.broodTargetChamberId : null,
        patrolPhase: typeof a.patrolPhase === 'number' && Number.isFinite(a.patrolPhase) ? a.patrolPhase : 0,
        queenContactAgeSec:
          typeof a.queenContactAgeSec === 'number' && Number.isFinite(a.queenContactAgeSec)
            ? Math.max(0, a.queenContactAgeSec)
            : a.caste === CASTE.QUEEN
            ? 0
            : 180,
        allogroomCooldown:
          typeof a.allogroomCooldown === 'number' && Number.isFinite(a.allogroomCooldown)
            ? Math.max(0, a.allogroomCooldown)
            : 16,
        queenTendCooldown:
          typeof a.queenTendCooldown === 'number' && Number.isFinite(a.queenTendCooldown)
            ? Math.max(0, a.queenTendCooldown)
            : 8,
        _trophRole: a._trophRole === 1 || a._trophRole === 2 ? a._trophRole : 0,
        _trophDuration:
          typeof a._trophDuration === 'number' && Number.isFinite(a._trophDuration)
            ? Math.max(0, a._trophDuration)
            : 0,
        _trophProgress:
          typeof a._trophProgress === 'number' && Number.isFinite(a._trophProgress)
            ? clamp(a._trophProgress, 0, 1)
            : 0,
        _trophRemCarbs:
          typeof a._trophRemCarbs === 'number' && Number.isFinite(a._trophRemCarbs)
            ? Math.max(0, a._trophRemCarbs)
            : 0,
        _trophRemProtein:
          typeof a._trophRemProtein === 'number' && Number.isFinite(a._trophRemProtein)
            ? Math.max(0, a._trophRemProtein)
            : 0,
        _trophRemWater:
          typeof a._trophRemWater === 'number' && Number.isFinite(a._trophRemWater)
            ? Math.max(0, a._trophRemWater)
            : 0,
        _trophKind: a._trophKind === 1 || a._trophKind === 2 ? a._trophKind : 1,
        _trophCooldown:
          typeof a._trophCooldown === 'number' && Number.isFinite(a._trophCooldown)
            ? Math.max(0, a._trophCooldown)
            : 0,
        _approachQueenFeed: Boolean(a._approachQueenFeed),
        _approachQueenZ:
          typeof a._approachQueenZ === 'number' && Number.isFinite(a._approachQueenZ)
            ? clamp(a._approachQueenZ, -4.4, 4.4)
            : null,
        _trailFollowDir:
          a._trailFollowDir === -1 || a._trailFollowDir === 1 ? a._trailFollowDir : 0,
        _relocateFoodId:
          typeof a._relocateFoodId === 'number' ? a._relocateFoodId : null,
        _millSeedId:
          typeof a._millSeedId === 'number' ? a._millSeedId : null,
        _millProgress:
          typeof a._millProgress === 'number' && Number.isFinite(a._millProgress)
            ? Math.max(0, a._millProgress)
            : 0,
        _trailSearchTimer:
          typeof a._trailSearchTimer === 'number' && Number.isFinite(a._trailSearchTimer)
            ? Math.max(0, a._trailSearchTimer)
            : 0,
        _trailEndSearchX:
          typeof a._trailEndSearchX === 'number' && Number.isFinite(a._trailEndSearchX)
            ? a._trailEndSearchX
            : null,
        _layFoodTrail: Boolean(a._layFoodTrail),
        nx: Number.isFinite(a.nx) ? a.nx : undefined,
        ny: Number.isFinite(a.ny) ? a.ny : undefined,
        nz: Number.isFinite(a.nz) ? a.nz : undefined,
        fx: Number.isFinite(a.fx) ? a.fx : undefined,
        fy: Number.isFinite(a.fy) ? a.fy : undefined,
        fz: Number.isFinite(a.fz) ? a.fz : undefined,
        headPitch: Number.isFinite(a.headPitch) ? a.headPitch : undefined,
        gasterPitch: Number.isFinite(a.gasterPitch) ? a.gasterPitch : undefined,
        headYaw: Number.isFinite(a.headYaw) ? a.headYaw : undefined,
        gasterYaw: Number.isFinite(a.gasterYaw) ? a.gasterYaw : undefined,
        _frameSync: undefined,
        _visSpeed: undefined,
      };
    });
    this.brood = data.brood || [];
    this.food = (data.food || []).map((f) => {
      const normalized = {
        ...f,
        onMidden: Boolean(f.onMidden),
        husked: Boolean(f.husked),
        middenAgeSec:
          typeof f.middenAgeSec === 'number' && Number.isFinite(f.middenAgeSec)
            ? Math.max(0, f.middenAgeSec)
            : 0,
      };
      if (normalized.type === FOOD_TYPE.WATER && (normalized.evapSec ?? 0) > 60) {
        return { ...normalized, evapSec: 28, ageSec: 0, maxMass: 1.0, mass: Math.min(normalized.mass ?? 1.0, 1.0) };
      }
      return normalized;
    });
    this.corpses = data.corpses || [];
    this.digTips = data.digTips || [];
    this.events = data.events || [];
    this.stats = {
      ...this.stats,
      ...(data.stats || {}),
      breadMilled: data.stats?.breadMilled ?? 0,
      chaffCleared: data.stats?.chaffCleared ?? 0,
      refuseCleared: data.stats?.refuseCleared ?? 0,
      broodRelocated: data.stats?.broodRelocated ?? 0,
      antennationCount: data.stats?.antennationCount ?? 0,
      allogroomCount: data.stats?.allogroomCount ?? 0,
      queenTendCount: data.stats?.queenTendCount ?? 0,
      broodGroomCount: data.stats?.broodGroomCount ?? 0,
      trailRecruits: data.stats?.trailRecruits ?? 0,
    };
    this._nextAntId = data._nextAntId ?? 1;
    this._nextBroodId = data._nextBroodId ?? 1;
    this._nextFoodId = data._nextFoodId ?? 1;
    this._nextCorpseId = data._nextCorpseId ?? 1;
    this._nextTipId = data._nextTipId ?? 1;
    this._nextEventId = data._nextEventId ?? 1;
    this._queenEggTimer = data._queenEggTimer ?? 0;
    this._colonyCheckAccum = data._colonyCheckAccum ?? 0;
    this._starveLogCooldown = data._starveLogCooldown ?? 0;
    this._lastPatrolReturnAgeSec =
      typeof data._lastPatrolReturnAgeSec === 'number' && Number.isFinite(data._lastPatrolReturnAgeSec)
        ? Math.max(0, data._lastPatrolReturnAgeSec)
        : 0;
    this._lastLightExposeAgeSec =
      typeof data._lastLightExposeAgeSec === 'number' && Number.isFinite(data._lastLightExposeAgeSec)
        ? Math.max(0, data._lastLightExposeAgeSec)
        : 9999;
    this._foodSettleSig = new Map();
  }

  applyStimulus(world, stimulus, rng, env = null, wallMs = Date.now()) {
    if (!stimulus || typeof stimulus !== 'object') return 0;
    let affected = 0;
    if (stimulus.type === 'tap') {
      const tx = Number(stimulus.x);
      const ty = Number(stimulus.y);
      if (!Number.isFinite(tx) || !Number.isFinite(ty)) return 0;
      const queen = this.getQueen();
      for (const ant of this.ants) {
        if (ant.state === ANT_STATE.DEAD) continue;
        const d = dist(ant.x, ant.y, tx, ty);
        if (d > 48) continue;
        ant.alarmTimer = Math.max(ant.alarmTimer || 0, rng.range(2.5, 4.5));
        world._paintFieldDisk(world.pheromoneAlarm, ant.x, ant.y, 3.5, 0.36);
        const guardingQueen =
          queen && ant.caste === CASTE.WORKER && ant.state === ANT_STATE.NURSE && dist(ant.x, ant.y, queen.x, queen.y) <= 18;
        if (guardingQueen) {
          // Protective retinue stays alert beside the queen or closes in to guard her instead of fleeing
          if (dist(ant.x, ant.y, queen.x, queen.y) > 4.2) {
            const offsets = [-3.6, -2.6, 2.6, 3.6];
            const qCh = world.chambers.find((c) => dist(queen.x, queen.y, c.x, c.y) <= c.rx + 2) || null;
            const gx = qCh
              ? clamp(queen.x + offsets[ant.id % 4], qCh.x - qCh.rx * 0.65, qCh.x + qCh.rx * 0.65)
              : this._keepClearOfWaterDishX(queen.x + offsets[ant.id % 4], world, 2.2);
            const gy = qCh
              ? world.getChamberFloorYMM(qCh, gx) - WORKER_FOOT_MM
              : queen.y > world.getNaturalSurfaceYMM(queen.x) + 10
              ? queen.y
              : world.getSurfaceYMM(gx) - WORKER_FOOT_MM;
            if (world.hasClearLine(ant.x, ant.y, gx, gy)) {
              this._setDestination(ant, gx, gy, world);
            }
          }
          ant.stateTimer = Math.min(ant.stateTimer, rng.range(4, 8));
        } else if (ant.caste === CASTE.WORKER && (ant.state === ANT_STATE.REST || ant.state === ANT_STATE.NURSE)) {
          const awayA = Math.atan2(ant.y - ty, ant.x - tx) + rng.range(-0.35, 0.35);
          const hop = rng.range(6, 14);
          const onSurf = ant.y <= world.getSurfaceYMM(ant.x) + 2.2;
          const nx = clamp(ant.x + Math.cos(awayA) * hop, WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
          const ny = onSurf ? world.getSurfaceYMM(nx) - 0.8 : clamp(ant.y + Math.sin(awayA) * hop, world.getNaturalSurfaceYMM(nx) + 6, WORLD.HEIGHT_MM - 18);
          if (onSurf || !world.isSolidMM(nx, ny)) {
            this._setDestination(ant, nx, ny, world);
          }
          ant.stateTimer = Math.min(ant.stateTimer, rng.range(2, 6));
        }
        affected++;
      }
      if (affected > 0) {
        this.logEvent('stimulus', `Gentle glass tap startled ${affected} nearby ant(s).`, wallMs);
      }
      return affected;
    }
    if (stimulus.type === 'light') {
      const prev = this._lastLightMode || 'auto';
      const next = String(stimulus.mode || 'auto');
      this._lastLightMode = next;
      const wasDark = prev === 'off' || prev === 'red' || (prev === 'auto' && (env?.light ?? 0.8) < 0.45);
      if (next === 'on' && wasDark) {
        this._lastLightExposeAgeSec = 0;
        for (const ant of this.ants) {
          if (ant.state === ANT_STATE.DEAD) continue;
          if (ant.y > world.getSurfaceYMM(ant.x) + 4) {
            ant.alarmTimer = Math.max(ant.alarmTimer || 0, rng.range(2.0, 4.0));
            affected++;
          }
        }
      }
      return affected;
    }
    return 0;
  }

  sanitizeLoadedState(world) {
    this._lastWorld = world;
    world.repairNavigationNodes();
    this._reconcileChamberRoles(world);

    const validNodeIds = new Set(world.shaftNodes.map((n) => n.id));
    const validChamberIds = new Set(world.chambers.map((c) => c.id));
    const repairedTips = [];
    for (const tip of this.digTips) {
      if (
        (tip.enlargeChamberId && !validChamberIds.has(tip.enlargeChamberId)) ||
        (tip.goalChamberId && !validChamberIds.has(tip.goalChamberId))
      ) {
        continue;
      }
      let sx = tip.x;
      let sy = tip.y;
      const s = world.getSoilMM(sx, sy);
      if (s === SOIL.STONE || s === SOIL.GRAVEL) {
        let escaped = false;
        for (let back = 1; back <= 8; back += 0.5) {
          const bx = tip.x - Math.cos(tip.angle) * back;
          const by = tip.y - Math.sin(tip.angle) * back;
          if (!world.isSolidMM(bx, by)) {
            sx = bx;
            sy = by;
            escaped = true;
            break;
          }
        }
        if (!escaped) {
          continue;
        }
        tip.x = sx;
        tip.y = sy;
      }
      if (!tip.parentNodeId || !validNodeIds.has(tip.parentNodeId)) {
        const nearest = world.findNearestAirConnectedNode(tip.x, tip.y, world.shaftNodes);
        if (nearest) {
          tip.parentNodeId = nearest.node.id;
        } else if (world.shaftNodes.length > 0) {
          tip.parentNodeId = world.shaftNodes[0].id;
        }
      }
      repairedTips.push(tip);
    }
    this.digTips = repairedTips;

    const foodById = new Map(this.food.map((f) => [f.id, f]));
    const broodById = new Map(this.brood.map((b) => [b.id, b]));
    const corpseById = new Map(this.corpses.map((c) => [c.id, c]));
    const foodCarrierById = new Map();
    const broodCarrierById = new Map();
    const corpseCarrierById = new Map();

    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD || ant.carrying === CARRY.NONE) continue;
      if (this._isFoodCarry(ant.carrying)) {
        if (ant.carryingId !== null && foodById.has(ant.carryingId)) {
          foodCarrierById.set(ant.carryingId, ant.id);
        } else {
          ant.carrying = CARRY.NONE;
          ant.carryingId = null;
          ant.carryingMeta = 0;
        }
      } else if (
        ant.carrying === CARRY.EGG ||
        ant.carrying === CARRY.LARVA ||
        ant.carrying === CARRY.PUPA
      ) {
        if (ant.carryingId !== null && broodById.has(ant.carryingId)) {
          broodCarrierById.set(ant.carryingId, ant.id);
        } else {
          ant.carrying = CARRY.NONE;
          ant.carryingId = null;
          ant.carryingMeta = 0;
        }
      } else if (ant.carrying === CARRY.CORPSE) {
        if (ant.carryingId !== null && corpseById.has(ant.carryingId)) {
          corpseCarrierById.set(ant.carryingId, ant.id);
        } else {
          ant.carrying = CARRY.NONE;
          ant.carryingId = null;
          ant.carryingMeta = 0;
        }
      }
    }

    for (const f of this.food) {
      if (f.carriedBy !== null && f.carriedBy !== undefined && foodCarrierById.get(f.id) !== f.carriedBy) {
        f.carriedBy = null;
      }
      if (
        !f.stored &&
        !f.spoiled &&
        f.type !== FOOD_TYPE.WATER &&
        f.type !== FOOD_TYPE.CHAFF &&
        (f.carriedBy === null || f.carriedBy === undefined) &&
        f.y > world.getNaturalSurfaceYMM(f.x) + 10 &&
        world.chambers.some((c) => c.type !== 'royal' && dist(f.x, f.y, c.x, c.y) <= c.rx + 2)
      ) {
        f.stored = true;
      }
      if (
        world.waterDish &&
        !f.stored &&
        f.type !== FOOD_TYPE.WATER &&
        (f.carriedBy === null || f.carriedBy === undefined) &&
        f.y <= world.getSurfaceYMM(f.x) + 3.0 &&
        Math.abs(f.x - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + 1.8
      ) {
        const side = f.x < world.waterDish.x ? -1 : 1;
        const baseX = this._keepClearOfWaterDishX(f.x, world, 2.2);
        f.x = clamp(
          baseX + ((f.id % 5) * 0.6) * side,
          WORLD.WALL_MARGIN_MM + 2,
          WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2
        );
        f.y = world.getSurfaceYMM(f.x) - this._foodRestOffsetMM(f.type);
      }
    }
    for (const b of this.brood) {
      if (b.carriedBy !== null && b.carriedBy !== undefined && broodCarrierById.get(b.id) !== b.carriedBy) {
        b.carriedBy = null;
      }
    }
    for (const c of this.corpses) {
      if (c.carriedBy !== null && c.carriedBy !== undefined && corpseCarrierById.get(c.id) !== c.carriedBy) {
        c.carriedBy = null;
      }
      if (
        world.waterDish &&
        (c.carriedBy === null || c.carriedBy === undefined) &&
        c.y <= world.getSurfaceYMM(c.x) + 3.0 &&
        Math.abs(c.x - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + 1.8
      ) {
        const side = c.x < world.waterDish.x ? -1 : 1;
        const baseX = this._keepClearOfWaterDishX(c.x, world, 2.2);
        c.x = clamp(
          baseX + ((c.id % 5) * 0.6) * side,
          WORLD.WALL_MARGIN_MM + 2,
          WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 2
        );
        c.y = world.getSurfaceYMM(c.x) - 0.6;
      }
      if (
        (c.carriedBy === null || c.carriedBy === undefined) &&
        !world.isOpenShaftMouthAt(c.x) &&
        world.isSolidMM(c.x, c.y) &&
        (world.getSoilMM(c.x, c.y) === SOIL.SPOIL || c.y <= world.getNaturalSurfaceYMM(c.x) + 2.5)
      ) {
        c.y = world.getSurfaceYMM(c.x) - 0.60;
      }
    }

    const queen = this.getQueen();
    const byId = new Map(world.shaftNodes.map((n) => [n.id, n]));
    const placedSurfaceWorkers = [];

    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      if (
        ant._relocateFoodId !== null &&
        ant._relocateFoodId !== undefined &&
        (ant.state !== ANT_STATE.HARVEST || !foodById.has(ant._relocateFoodId))
      ) {
        ant._relocateFoodId = null;
      }
      if (
        ant._millSeedId !== null &&
        ant._millSeedId !== undefined &&
        (ant.state !== ANT_STATE.HARVEST || !foodById.has(ant._millSeedId))
      ) {
        ant._millSeedId = null;
        ant._millProgress = 0;
      }
      if (ant.digTargetX !== null && ant.digTargetY !== null && !world.isSolidMM(ant.digTargetX, ant.digTargetY)) {
        ant.digTargetX = null;
        ant.digTargetY = null;
      }
      if (
        ant.caste === CASTE.WORKER &&
        ant.state === ANT_STATE.HARVEST &&
        world.waterDish &&
        Math.abs(ant.targetX - world.waterDish.x) <= world.waterDish.widthMM * 0.5 + 1.8
      ) {
        ant.state = ANT_STATE.FORAGE;
        ant.waypointIds = null;
        const fx = this._keepClearOfWaterDishX(ant.x, world, 2.4);
        this._setDestination(ant, fx, world.getSurfaceYMM(fx) - WORKER_FOOT_MM, world);
        ant.stateTimer = 18;
      }
      if (ant.caste === CASTE.WORKER && ant.y <= world.getSurfaceYMM(ant.x) + 2.5) {
        const stacked = placedSurfaceWorkers.some((pos) => dist(ant.x, ant.y, pos.x, pos.y) < 0.5);
        if (stacked) {
          const origX = ant.x;
          for (let k = 1; k <= 20; k++) {
            const off = (k % 2 === 1 ? 1 : -1) * Math.ceil(k / 2) * 1.5;
            const cx = clamp(origX + off, WORLD.WALL_MARGIN_MM + 4, WORLD.WIDTH_MM - WORLD.WALL_MARGIN_MM - 4);
            const cy = world.getSmoothWalkSurfaceYMM(cx) - WORKER_FOOT_MM;
            if (!world.isSolidMM(cx, cy) && !placedSurfaceWorkers.some((pos) => dist(cx, cy, pos.x, pos.y) < 0.8)) {
              ant.x = cx;
              ant.y = cy;
              break;
            }
          }
          this._constrainBodyInOpenAir(ant, world, 0);
        }
        placedSurfaceWorkers.push({ x: ant.x, y: ant.y });
      }
      if (
        this._isEdibleFoodCarry(ant.carrying) &&
        ant.state !== ANT_STATE.RETURN_FOOD &&
        ant.state !== ANT_STATE.NECROPHORESIS
      ) {
        const destChamber = this._selectFoodStorageChamber(world, ant.carrying);
        this._routeReturnFoodToChamber(ant, world, destChamber, null, queen);
        continue;
      }
      if (ant.carrying === CARRY.CHAFF && ant.state !== ANT_STATE.NECROPHORESIS) {
        ant.state = ANT_STATE.NECROPHORESIS;
        ant._refuseFoodId = ant.carryingId;
        const mx = clamp(world.middenX, WORLD.WIDTH_MM - 48, WORLD.WIDTH_MM - 10);
        this._setDestination(ant, mx, world.getSurfaceYMM(mx) - 0.8, world);
        ant.stateTimer = 110;
        continue;
      }

      let needsReplan = false;
      if (ant.waypointIds && ant.waypointIds.length > 0) {
        for (let i = 0; i < ant.waypointIds.length; i++) {
          const n = byId.get(ant.waypointIds[i]);
          if (!n || (n.id !== 'surface_entry' && world.isSolidMM(n.x, n.y))) {
            needsReplan = true;
            break;
          }
          if (i === 0 && !world.hasClearLine(ant.x, ant.y, n.x, n.y)) {
            needsReplan = true;
            break;
          }
          if (i > 0) {
            const prev = byId.get(ant.waypointIds[i - 1]);
            if (!prev || !world.hasClearLine(prev.x, prev.y, n.x, n.y)) {
              needsReplan = true;
              break;
            }
          }
        }
      } else if (
        ant.y > world.getSurfaceYMM(ant.x) + 2.0 &&
        dist(ant.x, ant.y, ant.targetX, ant.targetY) > 10
      ) {
        needsReplan = true;
      } else if (
        ant.y <= world.getSurfaceYMM(ant.x) + 2.0 &&
        ant.targetY > world.getSurfaceYMM(ant.targetX) + 2.2 &&
        dist(ant.x, ant.y, ant.targetX, ant.targetY) > 10
      ) {
        needsReplan = true;
      }

      if (ant._trailEndSearchX !== null && Math.abs(ant._trailEndSearchX - world.entranceX) < 18) {
        ant._trailEndSearchX = null;
        ant._trailSearchTimer = 0;
      }

      if (needsReplan) {
        this._setDestination(ant, ant.targetX, ant.targetY, world);
      }
    }

    // Settle any non-carried food or brood items that are embedded in solid soil or floating far above floor
    const settleItem = (item, footOff) => {
      if (item.carriedBy !== null && item.carriedBy !== undefined) return;
      if (world.isSolidMM(item.x, item.y)) {
        if (
          !world.isOpenShaftMouthAt(item.x) &&
          (world.getSoilMM(item.x, item.y) === SOIL.SPOIL ||
            item.y <= world.getNaturalSurfaceYMM(item.x) + 2.5)
        ) {
          item.y = world.getSurfaceYMM(item.x) - footOff;
        }
        if (world.isSolidMM(item.x, item.y)) {
          // Nudge to nearest open air cell
          for (let r = 0.5; r <= 6; r += 0.5) {
            let found = false;
            for (let k = 0; k < 8; k++) {
              const a = (k / 8) * Math.PI * 2;
              const tx = item.x + Math.cos(a) * r;
              const ty = item.y + Math.sin(a) * r;
              if (!world.isSolidMM(tx, ty)) {
                item.x = tx;
                item.y = ty;
                found = true;
                break;
              }
            }
            if (found) break;
          }
        }
      }
      const floorY = world.findFloorYMM(item.x, item.y, WORLD.HEIGHT_MM);
      if (floorY !== null && floorY - item.y > 2.5) {
        item.y = floorY - footOff;
      }
    };
    for (const f of this.food) {
      if (f.type === FOOD_TYPE.HONEY) {
        f.z = Number.isFinite(f.z) ? clamp(f.z, -1.2, 1.2) : clamp((((f.id * 17) % 11) - 5) * 0.16, -0.8, 0.8);
      }
      if (f.type === FOOD_TYPE.WATER) continue;
      if (f.carriedBy !== null && f.carriedBy !== undefined) continue;
      if (world.isSolidMM(f.x, f.y)) {
        if (
          !f.stored &&
          !world.isOpenShaftMouthAt(f.x) &&
          (world.getSoilMM(f.x, f.y) === SOIL.SPOIL ||
            f.y <= world.getNaturalSurfaceYMM(f.x) + 2.5)
        ) {
          f.y = world.getSurfaceYMM(f.x) - this._foodRestOffsetMM(f.type);
        }
        if (world.isSolidMM(f.x, f.y)) {
          for (let r = 0.5; r <= 6; r += 0.5) {
            let found = false;
            for (let k = 0; k < 8; k++) {
              const a = (k / 8) * Math.PI * 2;
              const tx = f.x + Math.cos(a) * r;
              const ty = f.y + Math.sin(a) * r;
              if (!world.isSolidMM(tx, ty)) {
                f.x = tx;
                f.y = ty;
                found = true;
                break;
              }
            }
            if (found) break;
          }
        }
      }
    }
    // Repair legacy crevice-trapped stored food caches onto open chamber floors
    if (world.chambers && world.chambers.length > 0) {
      for (const f of this.food) {
        if (!f.stored || (f.carriedBy !== null && f.carriedBy !== undefined)) continue;
        if (
          f.type !== FOOD_TYPE.SEEDS &&
          f.type !== FOOD_TYPE.PROTEIN &&
          f.type !== FOOD_TYPE.BREAD
        ) {
          continue;
        }
        const ch = world.chambers.find((c) => dist(f.x, f.y, c.x, c.y) <= c.rx + 4);
        if (!ch) continue;
        if (!this._isClearChamberFloorSpot(world, f.x, f.y)) {
          const spot = this._findChamberStorageSpot(world, ch, f.type, null, f.id);
          f.x = spot.x;
          f.y = spot.y;
          if (Number.isFinite(spot.z)) f.z = spot.z;
        }
      }
    }
    for (const b of this.brood) {
      settleItem(b, 0.55);
    }
    resolveFoodCollisions(this, world, { maxRollSteps: 48 });
    for (let i = 0; i < 20; i++) {
      if (!this._stepEntityGravity(world, 0.5)) break;
    }
    resolveFoodCollisions(this, world, { maxRollSteps: 24 });
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      const wasNearTarget = dist(ant.x, ant.y, ant.targetX, ant.targetY) < 2.0;
      this._constrainBodyInOpenAir(ant, world, 0);
      if (wasNearTarget && ant.caste === CASTE.QUEEN) {
        ant.targetX = ant.x;
        ant.targetY = ant.y;
      }
    }
    if (queen && queen.state !== ANT_STATE.DEAD) {
      const royal = world.chambers.find((c) => c.type === 'royal') || world.chambers[0] || null;
      if (royal && (queen.turnProgress ?? -1) < 0 && dist(queen.x, queen.y, royal.x, royal.y) <= royal.rx + 8) {
        const qFloorY = world.findFloorYMM(queen.x, queen.y, 16.0);
        const lodged =
          Math.abs(Math.sin(queen.angle)) > 0.36 ||
          ((queen.surfacePlane || 0) !== 0 && qFloorY !== null && qFloorY - queen.y > 2.0);
        if (lodged) {
          const spot = this._findQueenRestSpot(queen, world, royal, null);
          this._setDestination(queen, spot.x, spot.floorY - QUEEN_FOOT_MM, world, true);
          queen.stateTimer = Math.min(queen.stateTimer || 10, 10);
        }
      }
    }
    const loadSolidObjects = collectSolidObjects(this);
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      const isQueen = ant.caste === CASTE.QUEEN;
      const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;
      const s = isQueen ? 4.45 : 2.75;
      const hasSoilSup = world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s);
      const hasObjSup = hasSolidObjectFootSupport(ant, loadSolidObjects, clearance);
      if ((ant.surfacePlane || 0) === 0 && !hasSoilSup && !hasObjSup) {
        ant.surfacePlane = (ant.z ?? 0) >= 0 ? -1 : 1;
      }
      if (ant.surfacePlane === 1 || ant.surfacePlane === -1) {
        ant.z = ant.surfacePlane === 1 ? -4.4 : 4.4;
        ant.targetZ = ant.z;
      }
      ant._needsGlassZLock = !hasSoilSup;
    }
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      ensureAntFrame(ant);
      this._updateAntFrame3D(ant, world, 0, null, false);
    }
    resolvePhysicalCollisions(this, world, 0.1, {
      iterations: 24,
      lockSurfacePlaneZ: true,
      allowTeleportRepair: true,
    });
    for (const ant of this.ants) {
      if (ant.state === ANT_STATE.DEAD) continue;
      this._enforceGasterClearOfSoil3D(ant, world, {
        allowShift: true,
        maxShiftMM: ant.caste === CASTE.QUEEN ? 1.8 : 1.2,
        solidObjects: loadSolidObjects,
        checkOverlaps: true,
      });
      stampFrameSync(ant);
    }

    // Cancel any legacy, unpaired, or geometrically invalid TROPHALLAXIS pairs after load
    for (const ant of this.ants) {
      if (ant.state !== ANT_STATE.TROPHALLAXIS) continue;
      if (ant._trophRole === 1) {
        const partner =
          ant.partnerId != null
            ? this.ants.find(
                (o) =>
                  o.id === ant.partnerId &&
                  o.state === ANT_STATE.TROPHALLAXIS &&
                  o._trophRole === 2 &&
                  o.partnerId === ant.id
              )
            : null;
        if (!partner || !this._canEngageTrophallaxis(ant, partner, world, { maintain: true })) {
          this._endTrophallaxisPair(ant, partner, null, world, null, this._computeAvgEnergy());
        }
      } else if (ant._trophRole === 2) {
        const giver =
          ant.partnerId != null
            ? this.ants.find(
                (o) =>
                  o.id === ant.partnerId &&
                  o.state === ANT_STATE.TROPHALLAXIS &&
                  o._trophRole === 1 &&
                  o.partnerId === ant.id
              )
            : null;
        if (!giver) {
          this._endTrophallaxisPair(null, ant, null, world, null, this._computeAvgEnergy());
        }
      } else {
        this._endTrophallaxisPair(null, ant, null, world, null, this._computeAvgEnergy());
      }
    }
  }
}
