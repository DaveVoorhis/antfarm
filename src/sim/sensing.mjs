import { CASTE, ANT_STATE, CARRY } from '../config.mjs';

const WORKER_FOOT_MM = 0.80;
const QUEEN_FOOT_MM = 0.95;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(a) {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function getAntRadiusZ(ant) {
  const isQueen = ant?.caste === CASTE.QUEEN;
  const cropFull = clamp((ant?.cropCarbs || 0) + (ant?.cropProtein || 0), 0, 1);
  const physo = 1.0 + cropFull * 0.26;
  return isQueen ? clamp(1.62 * physo, 1.62, 2.04) : clamp(0.75 * physo, 0.75, 0.95);
}

/**
 * Light-, depth-, and caste-aware sensory profile for compound-eye sight and antennal feelers.
 * Feelers operate independently of ambient light; sight narrows underground and in red/dark light.
 */
export function getAntSensoryProfile(ant, world, env = null, lightMode = 'auto') {
  const isQueen = ant?.caste === CASTE.QUEEN;
  const onSurface = !world || ant.y <= world.getSurfaceYMM(ant.x) + 2.2;
  const baseLight =
    lightMode === 'white'
      ? 0.95
      : lightMode === 'red'
      ? 0.08
      : clamp(env?.light ?? 0.75, 0, 1);

  let visLight;
  if (onSurface) {
    visLight = baseLight;
  } else {
    const depth = ant.y - world.getNaturalSurfaceYMM(ant.x);
    if (depth <= 18) {
      visLight = Math.max(0.18, baseLight * clamp(1 - (depth - 2.2) / 22, 0.25, 0.85));
    } else {
      visLight = lightMode === 'white' ? 0.75 : clamp(0.16 + baseLight * 0.22, 0.16, 0.38);
    }
  }

  const sightRangeMM = (isQueen ? 5.2 : 6.2) + visLight * (isQueen ? 6.0 : 10.2);
  const sightCosMin = -0.35; // ~±110° forward + lateral compound-eye FOV
  const feelerRangeMM = isQueen ? 7.8 : 6.2; // light-independent antennal + near-field envelope
  const tactileContactMM = isQueen ? 5.8 : 4.2;

  return {
    isQueen,
    onSurface,
    visLight,
    sightRangeMM,
    sightCosMin,
    feelerRangeMM,
    tactileContactMM,
  };
}

/**
 * Gentle self-organizing lane convention so opposing traffic streams separate naturally.
 * Returns -1 (prefer back -Z) or +1 (prefer front +Z).
 */
export function getDirectionalLaneSign(ant, dirX, dirY) {
  if (
    ant.carrying === CARRY.SOIL ||
    ant.carrying === CARRY.CORPSE ||
    ant.carrying === CARRY.CHAFF
  ) {
    return -1;
  }
  if (Math.abs(dirY) > 0.55) {
    return dirY < 0 ? -1 : 1;
  }
  if (Math.abs(dirX) >= 0.35) {
    return dirX > 0 ? 1 : -1;
  }
  return ant.id % 2 === 0 ? 1 : -1;
}

/**
 * Perceive nearby living ants via compound-eye sight (light/FOV/LOS gated)
 * and elbowed antennal feelers (light-independent, LOS gated).
 * Returns descriptors sorted ascending by XY distance.
 */
export function perceiveNearbyAnts(ant, dirX, dirY, ants, world, profile) {
  const results = [];
  if (!ants || ants.length === 0) return results;
  const prof = profile || getAntSensoryProfile(ant, world);
  const dLen = Math.hypot(dirX, dirY) || 1;
  const nx = dirX / dLen;
  const ny = dirY / dLen;
  const px = -ny;
  const py = nx;

  const antRad = getAntRadiusZ(ant);
  const antBodyZ = (ant.z ?? 0) + (ant.surfacePlane || 0) * (prof.isQueen ? 1.15 : 0.24);
  const ownCruise = Math.max(
    ant.speed || 0,
    prof.isQueen ? 1.8 : ant.carrying !== CARRY.NONE ? 3.8 : 5.2
  );
  const zFeelerLimQueen = 4.4;
  const zFeelerLimWorker = 3.2;

  for (let i = 0; i < ants.length; i++) {
    const other = ants[i];
    if (other.id === ant.id || other.state === ANT_STATE.DEAD) continue;
    if (ant.partnerId === other.id && ant.state === ANT_STATE.TROPHALLAXIS) continue;

    const oIsQueen = other.caste === CASTE.QUEEN;
    const maxR = Math.max(prof.sightRangeMM, prof.feelerRangeMM) + (oIsQueen ? 4.0 : 2.0);
    const dx = other.x - ant.x;
    const dy = other.y - ant.y;
    const d2 = dx * dx + dy * dy;
    if (d2 > maxR * maxR) continue;

    const distXY = Math.sqrt(d2);
    const fwd = dx * nx + dy * ny;
    const lat = dx * px + dy * py;
    const oRad = getAntRadiusZ(other);
    const oLen = oIsQueen ? 6.0 : 2.0;
    const oBodyZ = (other.z ?? 0) + (other.surfacePlane || 0) * (oIsQueen ? 1.15 : 0.24);
    const dz = oBodyZ - antBodyZ;

    const byFeelers =
      distXY <= prof.feelerRangeMM + (oIsQueen ? 1.8 : 0) &&
      fwd >= -(oLen + 0.6) &&
      Math.abs(lat) <= antRad + oRad + 2.4 &&
      Math.abs(dz) <= (prof.isQueen || oIsQueen ? zFeelerLimQueen : zFeelerLimWorker);

    const bySight =
      distXY <= prof.sightRangeMM + (oIsQueen ? 2.5 : 0) &&
      fwd > -(oLen * 0.5) &&
      (distXY < 0.5 || fwd / distXY >= prof.sightCosMin);

    if (!byFeelers && !bySight) continue;

    if (world && distXY > 1.0 && !world.hasClearLine(ant.x, ant.y, other.x, other.y, byFeelers ? 0.5 : 0.8)) {
      continue;
    }

    const oDirX = Math.cos(other.angle || 0);
    const oDirY = Math.sin(other.angle || 0);
    const align = nx * oDirX + ny * oDirY;
    const oncoming = align < -0.25;
    const crossing = Math.abs(align) <= 0.25;
    const stationary =
      (other.speed || 0) < 0.6 ||
      (other.pauseTimer || 0) > 0 ||
      other.state === ANT_STATE.REST ||
      other.state === ANT_STATE.EXCAVATE_DIG ||
      other.state === ANT_STATE.TROPHALLAXIS;
    const turning = (other.turnProgress ?? -1) >= 0 && other.turnProgress <= 1;
    const sameDirSlower =
      align > 0.25 &&
      ((other.speed || 0) < ownCruise * 0.88 || turning || fwd <= prof.feelerRangeMM);
    const closingSpeed = Math.max(0.5, ownCruise - (other.speed || 0) * align);
    const ttc = fwd > 0 ? clamp(fwd / closingSpeed, 0, 2.0) : 0;
    const oVz =
      (other.surfacePlane || 0) === 0 && Number.isFinite(other.targetZ)
        ? clamp(other.targetZ - (other.z ?? 0), -2.5, 2.5) * 0.65
        : 0;
    const predOz = clamp(oBodyZ + oVz * Math.min(ttc, 0.65), -4.4, 4.4);
    const tactileContact =
      byFeelers &&
      distXY <= prof.tactileContactMM + (oIsQueen ? 1.4 : 0) &&
      Math.abs(dz) <= antRad + oRad + 1.0;

    results.push({
      other,
      dx,
      dy,
      distXY,
      fwd,
      lat,
      oBodyZ,
      predOz,
      dz,
      oRad,
      oLen,
      oIsQueen,
      byFeelers,
      bySight,
      tactileContact,
      oncoming,
      crossing,
      stationary,
      turning,
      sameDirSlower,
      ttc,
    });
  }

  results.sort((a, b) => a.distXY - b.distXY);
  return results;
}

/**
 * Tangent-plane XY steering avoidance for ants walking on front/back glass panes (sf = ±1).
 * Uses right-hand rule for oncoming traffic and guards against spurious facingLeft flips.
 */
export function computeGlassPlaneAvoidance(ant, desiredAngle, dirX, dirY, perceived, world, profile) {
  const sf = ant?.surfacePlane;
  if (sf !== 1 && sf !== -1) return null;
  if (ant?.caste === CASTE.QUEEN) return null;
  if (!perceived || perceived.length === 0) {
    ant._glassAvoidSign = 0;
    return null;
  }

  const prof = profile || getAntSensoryProfile(ant, world);
  const antRad = getAntRadiusZ(ant);
  const isQueen = prof.isQueen;
  const s = isQueen ? 4.45 : 2.75;
  const clearance = isQueen ? QUEEN_FOOT_MM : WORKER_FOOT_MM;

  const samePane = perceived.filter(
    (p) => p.other.surfacePlane === sf || Math.abs(p.dz) < antRad + p.oRad + 0.55
  );
  if (samePane.length === 0) {
    ant._glassAvoidSign = 0;
    return null;
  }

  const lookMax = Math.min(prof.sightRangeMM, 12.0);
  const blockersAhead = samePane.filter(
    (p) =>
      p.fwd > -(p.oLen * 0.35) &&
      p.fwd < lookMax &&
      Math.abs(p.lat) < antRad + p.oRad + 0.85 &&
      (p.oncoming || p.crossing || p.stationary || p.sameDirSlower || p.oIsQueen || p.byFeelers)
  );

  const facingSign = ant.facingLeft ? -1 : 1;
  const horizDesired = Math.abs(Math.sin(desiredAngle)) < 0.65;
  const flankClear = isQueen ? 1.25 : 0.75;

  const isSoilClearRay = (testA, dists) => {
    if (!world) return true;
    const ca = Math.cos(testA);
    const sa = Math.sin(testA);
    for (let i = 0; i < dists.length; i++) {
      const d = dists[i];
      const rx = ant.x + ca * d;
      const ry = ant.y + sa * d;
      if (world.isSolidMM(rx, ry)) return false;
      if (
        world.isSolidMM(rx - sa * flankClear, ry + ca * flankClear) ||
        world.isSolidMM(rx + sa * flankClear, ry - ca * flankClear)
      ) {
        return false;
      }
    }
    for (const rd of [1.25, 2.25]) {
      if (world.isSolidMM(ant.x - ca * rd, ant.y - sa * rd)) return false;
    }
    return true;
  };

  if (blockersAhead.length === 0) {
    if ((ant._glassAvoidTimer || 0) > 0 && (ant._glassAvoidSign || 0) !== 0) {
      const alongside = samePane.some(
        (p) => p.fwd > -2.5 && p.fwd < 3.2 && Math.abs(p.lat) < antRad + p.oRad + 1.4
      );
      if (alongside) {
        const contA = wrapAngle(desiredAngle + 0.22 * ant._glassAvoidSign);
        const keepsFacing = !horizDesired || Math.cos(contA) * facingSign > 0.12;
        if (keepsFacing && isSoilClearRay(contA, [1.2, 2.3])) {
          return {
            steerAngle: contA,
            speedScale: 0.95,
            feelerActive: samePane.some((p) => p.byFeelers && p.fwd > -1.0 && p.fwd < 3.2),
            blockedForward: false,
            closestBlocker: samePane[0],
            wantDetachToSoil: false,
          };
        }
      }
    }
    ant._glassAvoidSign = 0;
    return null;
  }

  const closest = blockersAhead[0];
  const feelerActive = blockersAhead.some((p) => p.byFeelers);
  const blockedForward = blockersAhead.some(
    (p) => p.fwd > -0.3 && p.fwd < prof.feelerRangeMM && Math.abs(p.lat) < antRad + p.oRad + 0.55
  );
  const lockActive = (ant._glassAvoidTimer || 0) > 0 && (ant._glassAvoidSign || 0) !== 0;

  const deltas = [0, 0.25, -0.25, 0.48, -0.48, 0.72, -0.72, 0.96, -0.96];
  const sampleDists = [1.2, 2.5, 4.0];
  let bestA = desiredAngle;
  let bestDelta = 0;
  let bestScore = Infinity;
  let bestAntPen = Infinity;

  for (let i = 0; i < deltas.length; i++) {
    const delta = deltas[i];
    const testA = wrapAngle(desiredAngle + delta);
    if (horizDesired && Math.cos(testA) * facingSign <= 0.12) continue;
    if (!isSoilClearRay(testA, [1.2, 2.3, 3.4])) continue;

    const ca = Math.cos(testA);
    const sa = Math.sin(testA);
    let antPen = 0;
    for (let j = 0; j < samePane.length; j++) {
      const p = samePane[j];
      const o = p.other;
      const oVx = Math.cos(o.angle || 0) * Math.min(o.speed || 0, 6.0) * 0.25;
      const oVy = Math.sin(o.angle || 0) * Math.min(o.speed || 0, 6.0) * 0.25;
      const minClear = antRad + p.oRad + 0.45;
      const urgency = p.oIsQueen ? 1.8 : p.oncoming ? 1.5 : p.stationary ? 1.25 : 1.0;

      for (let k = 0; k < sampleDists.length; k++) {
        const sd = sampleDists[k];
        const sx = ant.x + ca * sd;
        const sy = ant.y + sa * sd;
        const dCur = Math.hypot(sx - o.x, sy - o.y);
        const dPred = Math.hypot(sx - (o.x + oVx), sy - (o.y + oVy));
        const dMin = dCur < dPred ? dCur : dPred;
        if (dMin < minClear) {
          const depth = minClear - dMin;
          const distW = k === 0 ? 1.4 : k === 1 ? 1.0 : 0.7;
          antPen += (4.0 + depth * 6.5) * urgency * distW;
        }
      }
    }

    const angleCost = Math.abs(delta) * 2.2;
    const prefSide = closest.oncoming
      ? 1
      : Math.abs(closest.lat) > 0.15
      ? -Math.sign(closest.lat)
      : 1;
    const sideBonus = delta !== 0 && Math.sign(delta) === prefSide ? -0.35 : 0;
    const hystPen = lockActive && delta !== 0 && Math.sign(delta) !== ant._glassAvoidSign ? 0.85 : 0;
    const score = antPen + angleCost + sideBonus + hystPen;

    if (score < bestScore) {
      bestScore = score;
      bestA = testA;
      bestDelta = delta;
      bestAntPen = antPen;
    }
  }

  if (bestDelta !== 0) {
    ant._glassAvoidSign = Math.sign(bestDelta);
    ant._glassAvoidTimer = 0.70;
  } else if (bestScore === Infinity) {
    // All candidate angles blocked by soil or facing constraint
    bestAntPen = 12;
  }

  let speedScale = 1.0;
  if (closest.fwd < 3.8 && bestAntPen > 4) {
    speedScale = clamp(1.0 - (bestAntPen - 4) * 0.04, 0.45, 0.75);
  } else if (closest.fwd < 2.8 && bestAntPen > 1.5) {
    speedScale = 0.80;
  }

  const wantDetachToSoil = Boolean(
    bestAntPen > 3 &&
      world &&
      world.hasSoilFootSupport(ant.x, ant.y, ant.angle, ant.facingLeft, clearance, s)
  );

  return {
    steerAngle: bestA,
    speedScale,
    feelerActive,
    blockedForward,
    closestBlocker: closest,
    wantDetachToSoil,
  };
}

/**
 * Pick the less-congested, directionally aligned glass pane (1 = back -4.4, -1 = front +4.4).
 * Queen always prefers the back glass (1).
 */
export function chooseBestGlassPane(ant, dirX, dirY, ants, world, profile) {
  if (ant?.caste === CASTE.QUEEN) return 1;
  const prof = profile || getAntSensoryProfile(ant, world);
  const dLen = Math.hypot(dirX, dirY) || 1;
  const nx = dirX / dLen;
  const ny = dirY / dLen;
  const laneSign = getDirectionalLaneSign(ant, nx, ny);
  const curZ = ant.z ?? 0;
  if (!prof.onSurface && Math.abs(curZ) >= 1.8) {
    return curZ < 0 ? 1 : -1;
  }

  const scorePane = (sf) => {
    const paneZ = sf === 1 ? -4.4 : 4.4;
    let score = 0;
    if (ants) {
      for (let i = 0; i < ants.length; i++) {
        const o = ants[i];
        if (o.id === ant.id || o.state === ANT_STATE.DEAD) continue;
        if (o.surfacePlane !== sf && Math.abs((o.z ?? 0) - paneZ) >= 1.8) continue;
        const dx = o.x - ant.x;
        const dy = o.y - ant.y;
        const fwd = dx * nx + dy * ny;
        if (fwd < -4.0 || fwd > 14.0) continue;
        const distXY = Math.hypot(dx, dy);
        if (distXY > 15.0) continue;
        const align = nx * Math.cos(o.angle || 0) + ny * Math.sin(o.angle || 0);
        const oncoming = align < -0.25;
        const slow = (o.speed || 0) < 0.6 || o.state === ANT_STATE.REST || o.state === ANT_STATE.EXCAVATE_DIG;
        if (oncoming && fwd >= -1.0) {
          score += 5.0 / (1 + Math.max(0, fwd) * 0.15);
        } else if (slow && fwd >= -1.0) {
          score += 3.0 / (1 + Math.max(0, fwd) * 0.20);
        } else if (fwd >= 0 && fwd < 5.5) {
          score += 2.2;
        }
        if (distXY < 4.0) {
          score += 4.0;
        }
      }
    }
    const matchesLane = (laneSign < 0 && sf === 1) || (laneSign > 0 && sf === -1);
    if (matchesLane) score -= 0.85;
    if (!prof.onSurface) {
      score += Math.abs(paneZ - curZ) * 0.55;
    } else if (Math.abs(curZ) >= 1.2) {
      const closerToCur = (curZ < 0 && sf === 1) || (curZ > 0 && sf === -1);
      if (closerToCur) score -= 0.35;
    }
    return score;
  };

  const backScore = scorePane(1);
  const frontScore = scorePane(-1);
  return backScore <= frontScore ? 1 : -1;
}

/**
 * Compute a gentle tactile yield cue for a stationary worker sensed by an approaching mover.
 * Does not mutate either ant; caller records yield intent onto the stationary worker.
 */
export function computeSensoryYieldCue(mover, closestAnt, dirX, dirY, ants, world, moveDt) {
  if (
    !closestAnt ||
    !closestAnt.byFeelers ||
    closestAnt.fwd <= -0.4 ||
    closestAnt.fwd >= 4.8 ||
    !closestAnt.stationary
  ) {
    return null;
  }
  const other = closestAnt.other;
  const oGoalDist = other
    ? Math.hypot((other.targetX ?? other.x) - other.x, (other.targetY ?? other.y) - other.y)
    : Infinity;
  if (
    !other ||
    other.caste !== CASTE.WORKER ||
    other.state === ANT_STATE.DEAD ||
    other.state === ANT_STATE.EXCAVATE_DIG ||
    other.state === ANT_STATE.TROPHALLAXIS ||
    ((other.turnProgress ?? -1) >= 0 && other.turnProgress <= 1) ||
    (other.pauseKind || 0) >= 4 ||
    !((other.speed || 0) < 0.35 || (other.state === ANT_STATE.REST && (other.speed || 0) < 0.85 && oGoalDist < 7.0))
  ) {
    return null;
  }

  let yieldDirZ = 0;
  if ((other.surfacePlane || 0) === 0) {
    const oOnSurf = !world || other.y <= world.getSurfaceYMM(other.x) + 2.2;
    const zLim = oOnSurf ? 4.10 : 3.55;
    const oz = other.z ?? 0;
    const mz = mover.z ?? 0;
    yieldDirZ = oz >= mz ? 1 : -1;

    const roomPref = yieldDirZ > 0 ? zLim - oz : oz + zLim;
    const roomOpp = yieldDirZ > 0 ? oz + zLim : zLim - oz;
    if (roomPref < 0.4 && roomOpp > roomPref + 0.3) {
      let prefNeighbors = 0;
      let oppNeighbors = 0;
      if (ants) {
        for (let i = 0; i < ants.length; i++) {
          const n = ants[i];
          if (n.id === other.id || n.id === mover.id || n.state === ANT_STATE.DEAD) continue;
          if (Math.hypot(n.x - other.x, n.y - other.y) > 5.0) continue;
          const dz = (n.z ?? 0) - oz;
          if (dz * yieldDirZ > 0.2) prefNeighbors++;
          else if (dz * yieldDirZ < -0.2) oppNeighbors++;
        }
      }
      if (oppNeighbors <= prefNeighbors) {
        yieldDirZ = -yieldDirZ;
      }
    }
  }

  return {
    target: other,
    yieldDirZ,
    awayDirX: Math.sign(other.x - mover.x) || Math.sign(dirX) || 1,
    bumpDt: Math.max(0.01, moveDt || 0.05),
    relocateRest: other.state === ANT_STATE.REST && oGoalDist < 7.0,
  };
}
