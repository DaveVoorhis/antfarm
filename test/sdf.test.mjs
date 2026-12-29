import test from 'node:test';
import assert from 'node:assert/strict';
import { WORLD, SOIL, CASTE, ANT_STATE, CARRY, FOOD_TYPE, BROOD_STAGE } from '../src/config.mjs';
import { Mulberry32 } from '../src/sim/prng.mjs';
import { World } from '../src/sim/world.mjs';
import { Colony } from '../src/sim/colony.mjs';
import { WorldSDF, GLASS_STAND_Z, getWorldSDF } from '../src/sim/world-sdf.mjs';
import {
  orthonormalizeFrame,
  rotateVecFromTo,
  steerForwardToward,
  frameToThreeQuat,
  quatToThreeBasis,
  slerpQuat,
  localToSimWithFrame,
  legacyPoseToFrame,
  syncLegacyFromFrame,
  ensureAntFrame,
  hasValidSyncedFrame,
} from '../src/sim/frame3d.mjs';
import {
  getAntBodySpheres,
  sphereSphereOverlap,
  antsOverlap,
  resolvePhysicalCollisions,
  syncAntFrameOnManifold,
  collectSolidObjects,
} from '../src/sim/collision.mjs';
import { SimulationEngine } from '../src/sim/engine.mjs';

function makeFlatWorld(seed = 4242) {
  const rng = new Mulberry32(seed);
  const world = new World();
  world.generateInitialTerrain(rng);
  return { rng, world };
}

function vecAngleDeg(ax, ay, az, bx, by, bz) {
  const aLen = Math.hypot(ax, ay, az) || 1;
  const bLen = Math.hypot(bx, by, bz) || 1;
  const dot = Math.max(-1, Math.min(1, (ax * bx + ay * by + az * bz) / (aLen * bLen)));
  return (Math.acos(dot) * 180) / Math.PI;
}

test('2D soil SDF matches flat surface horizon distance and normal accurately', () => {
  const { world } = makeFlatWorld(1001);
  const sdf = getWorldSDF(world);
  // Pick a flat surface cell center (no 0.5 mm neighbor step)
  let gx = 320;
  for (let i = 200; i < 440; i++) {
    if (
      world.surfaceY[i - 1] === world.surfaceY[i] &&
      world.surfaceY[i] === world.surfaceY[i + 1] &&
      world.surfaceY[i] === world.surfaceY[i + 2]
    ) {
      gx = i;
      break;
    }
  }
  const x = (gx + 0.5) * WORLD.CELL_MM;
  const surfY = world.surfaceY[gx];

  const atSurf = sdf.sampleSoil2D(x, surfY);
  const above = sdf.sample(x, surfY - 0.80, 0, 0.80, { includeGlass: false, includeDish: false });
  const below = sdf.sampleSoil2D(x, surfY + 1.0);

  assert.ok(Math.abs(atSurf) < 0.05, `expected ~0 at surface (x=${x}, surfY=${surfY}), got ${atSurf}`);
  assert.ok(Math.abs(above.soilDist - 0.80) < 0.06, `expected ~+0.80 above surface, got ${above.soilDist}`);
  assert.ok(Math.abs(below + 1.0) < 0.08, `expected ~-1.0 below surface, got ${below}`);
  assert.ok(vecAngleDeg(above.nx, above.ny, above.nz, 0, -1, 0) < 5, `expected normal (0,-1,0), got (${above.nx},${above.ny},${above.nz})`);
});

test('Incremental SDF dirty-rect update matches full rebuild after shaft and chamber excavation', () => {
  const { world } = makeFlatWorld(1002);
  const incSdf = new WorldSDF(world);
  incSdf.ensureFresh();

  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  // Carve a shaft and chamber cell-by-cell via _setCell WITHOUT calling recomputeSurfaceProfile()
  for (let gy = Math.floor((entY - 0.5) * WORLD.CELLS_PER_MM); gy <= Math.floor((entY + 16) * WORLD.CELLS_PER_MM); gy++) {
    for (let gx = Math.floor((entX - 3.5) * WORLD.CELLS_PER_MM); gx <= Math.floor((entX + 3.5) * WORLD.CELLS_PER_MM); gx++) {
      world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
  }
  const chCx = entX + 6;
  const chCy = entY + 16;
  for (let gy = Math.floor((chCy - 5) * WORLD.CELLS_PER_MM); gy <= Math.floor((chCy + 5) * WORLD.CELLS_PER_MM); gy++) {
    for (let gx = Math.floor((chCx - 7) * WORLD.CELLS_PER_MM); gx <= Math.floor((chCx + 7) * WORLD.CELLS_PER_MM); gx++) {
      const dx = (gx / WORLD.CELLS_PER_MM - chCx) / 7;
      const dy = (gy / WORLD.CELLS_PER_MM - chCy) / 5;
      if (dx * dx + dy * dy <= 1.0) {
        world._setCell(gx, gy, SOIL.AIR, 0, false);
      }
    }
  }
  // Confirm dirty rect stayed localized (not full rebuild)
  assert.equal(world._sdfFullRebuild, false, 'expected localized dirty rect rather than full rebuild');
  incSdf.ensureFresh();

  const fullSdf = new WorldSDF(world);
  fullSdf._builtSeq = -1;
  world._sdfFullRebuild = true;
  world._sdfChangeSeq++;
  fullSdf.ensureFresh();

  let maxDiff = 0;
  let checked = 0;
  for (let y = entY - 4; y <= entY + 26; y += 0.5) {
    for (let x = entX - 10; x <= entX + 18; x += 0.5) {
      const df = fullSdf.sampleSoil2D(x, y);
      if (Math.abs(df) >= 5.5) continue;
      const di = incSdf.sampleSoil2D(x, y);
      const diff = Math.abs(di - df);
      if (diff > maxDiff) maxDiff = diff;
      checked++;
    }
  }
  assert.ok(checked > 500, `expected >500 samples checked, got ${checked}`);
  assert.ok(maxDiff < 1e-4, `incremental vs full SDF max diff=${maxDiff}`);
});

test('3D smooth-min corner fillet rotates normal smoothly from vertical wall to both glass panes', () => {
  const { world, rng } = makeFlatWorld(1003);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, true);
  world.recomputeSurfaceProfile();
  const sdf = getWorldSDF(world);
  const testY = entY + 18;

  // Find right vertical wall air surface (x where soilDist === 0.80)
  let wallX = entX;
  for (let x = entX; x < entX + 8; x += 0.05) {
    if (sdf.sampleSoil2D(x, testY) <= 0.80) {
      wallX = x;
      break;
    }
  }

  // Far from glass (|z| <= 2.5): dist === soilDist (zero distortion)
  for (const z of [-2.5, 0, 2.5]) {
    const s = sdf.sample(wallX, testY, z, 0.80, { includeDish: false });
    assert.ok(Math.abs(s.dist - s.soilDist) < 1e-5, `expected zero glass distortion at z=${z}, got ${s.dist} vs ${s.soilDist}`);
  }

  // Far from soil (shaft center on glass): dist === glassDist and projectToSurface lands at +/-4.40
  for (const sign of [-1, 1]) {
    const p = sdf.projectToSurface(entX, testY, sign * 4.2, 0.80, { includeDish: false, iterations: 6 });
    assert.ok(Math.abs(p.dist - p.glassDist) < 1e-5, `expected pure glass dist on shaft center, got ${p.dist} vs ${p.glassDist}`);
    assert.ok(Math.abs(p.z - sign * GLASS_STAND_Z) < 0.02, `expected z=${sign * GLASS_STAND_Z}, got ${p.z}`);
    assert.ok(vecAngleDeg(p.nx, p.ny, p.nz, 0, 0, -sign) < 2, `expected glass normal (0,0,${-sign}), got (${p.nx},${p.ny},${p.nz})`);
  }

  // Trace vertical wall corner fillet toward back glass (z = -4.4) and front glass (z = +4.4)
  for (const sign of [-1, 1]) {
    let prev = null;
    let prevAbsNz = -1;
    let maxStepAngleDeg = 0;
    let sawMidCorner = false;
    for (let z = 0; Math.abs(z) <= GLASS_STAND_Z + 1e-6; z += sign * 0.25) {
      const p = sdf.projectToSurface(wallX - 0.15, testY, z, 0.80, { includeDish: false, iterations: 6 });
      const absNz = Math.abs(p.nz);
      assert.ok(absNz >= prevAbsNz - 0.02, `expected monotonic |nz| around corner sign=${sign}, ${prevAbsNz} -> ${absNz} at z=${z}`);
      if (prevAbsNz < absNz) prevAbsNz = absNz;
      if (absNz > 0.45 && absNz < 0.85 && Math.abs(p.nx) > 0.45) sawMidCorner = true;
      if (prev) {
        const ang = vecAngleDeg(prev.nx, prev.ny, prev.nz, p.nx, p.ny, p.nz);
        if (ang > maxStepAngleDeg) maxStepAngleDeg = ang;
      }
      prev = p;
    }
    assert.ok(sawMidCorner, `expected smooth ~45 deg corner normal for sign=${sign}`);
    assert.ok(maxStepAngleDeg < 15, `expected smooth corner step < 15 deg, got ${maxStepAngleDeg.toFixed(2)}`);
  }
});

test('Water dish 3D SDF reports outside positive, inside negative, top normal up, side normals horizontal', () => {
  const { world } = makeFlatWorld(1004);
  const sdf = getWorldSDF(world);
  const dish = world.waterDish;
  const halfW = dish.widthMM * 0.5;
  const rimY = world.getWaterDishRimYMM();
  const midY = 0.5 * (rimY + world.getSurfaceYMM(dish.x));

  const inside = sdf.sample(dish.x, midY, 0, 0.80, { includeGlass: false });
  const aboveRim = sdf.sample(dish.x, rimY - 0.80, 0, 0.80, { includeGlass: false });
  const leftSide = sdf.sample(dish.x - halfW - 0.80, midY, 0, 0.80, { includeGlass: false });
  const rightSide = sdf.sample(dish.x + halfW + 0.80, midY, 0, 0.80, { includeGlass: false });

  assert.ok(inside.dishDist < 0, `expected negative inside dish, got ${inside.dishDist}`);
  assert.ok(aboveRim.dishDist > 0.5, `expected positive above rim, got ${aboveRim.dishDist}`);
  assert.ok(vecAngleDeg(aboveRim.nx, aboveRim.ny, aboveRim.nz, 0, -1, 0) < 5, `expected rim normal (0,-1,0), got (${aboveRim.nx},${aboveRim.ny},${aboveRim.nz})`);
  assert.ok(vecAngleDeg(leftSide.nx, leftSide.ny, leftSide.nz, -1, 0, 0) < 5, `expected left normal (-1,0,0), got (${leftSide.nx},${leftSide.ny},${leftSide.nz})`);
  assert.ok(vecAngleDeg(rightSide.nx, rightSide.ny, rightSide.nz, 1, 0, 0) < 5, `expected right normal (1,0,0), got (${rightSide.nx},${rightSide.ny},${rightSide.nz})`);
});

test('frame3d matches getAntBodySpheres across all orientations, round-trips quaternions, and detects external mutation', () => {
  const s = 2.75;
  const neckDist = 0.34 * s;
  const headOff = 0.15 * s;
  const thoraxOff = 0.08 * s;
  const waistDist = 0.14 * s;
  const gasterOff = (0.46 - 0.04) * s;
  const gTipOff = (0.46 + 0.24) * s;
  const headDorsal = 0.22;
  const thoraxDorsal = 0.28;
  const gDorsal = 0.22;
  const gTipDorsal = 0.22;

  const poses = [
    { name: 'floor-right', angle: 0, facingLeft: false, surfacePlane: 0, z: 0 },
    { name: 'floor-left', angle: Math.PI, facingLeft: true, surfacePlane: 0, z: 0 },
    { name: 'wall-up-fl0', angle: -Math.PI * 0.5, facingLeft: false, surfacePlane: 0, z: 0 },
    { name: 'wall-up-fl1', angle: -Math.PI * 0.5, facingLeft: true, surfacePlane: 0, z: 0 },
    { name: 'wall-down-fl0', angle: Math.PI * 0.5, facingLeft: false, surfacePlane: 0, z: 0 },
    { name: 'wall-down-fl1', angle: Math.PI * 0.5, facingLeft: true, surfacePlane: 0, z: 0 },
    { name: 'ceil-right', angle: 0, facingLeft: true, surfacePlane: 0, z: 0 },
    { name: 'ceil-left', angle: Math.PI, facingLeft: false, surfacePlane: 0, z: 0 },
    { name: 'back-glass-right', angle: 0, facingLeft: false, surfacePlane: 1, z: -4.4 },
    { name: 'back-glass-left', angle: Math.PI, facingLeft: true, surfacePlane: 1, z: -4.4 },
    { name: 'front-glass-right', angle: 0, facingLeft: false, surfacePlane: -1, z: 4.4 },
    { name: 'front-glass-left', angle: Math.PI, facingLeft: true, surfacePlane: -1, z: 4.4 },
    { name: 'turn-soil-mid', angle: 0, facingLeft: false, surfacePlane: 0, z: 0, turnProgress: 0.5, turnFromAngle: 0, turnToAngle: Math.PI, turnDir: 1, turnFromFacingLeft: false },
    { name: 'turn-glass-mid', angle: 0, facingLeft: false, surfacePlane: 1, z: -4.4, turnProgress: 0.5, turnFromAngle: 0, turnToAngle: Math.PI, turnDir: -1, turnFromFacingLeft: false },
  ];

  for (const p of poses) {
    const ant = {
      id: 1,
      caste: CASTE.WORKER,
      x: 160,
      y: 60,
      z: p.z,
      angle: p.angle,
      headAngle: p.angle,
      gasterAngle: p.angle,
      facingLeft: p.facingLeft,
      surfacePlane: p.surfacePlane,
      turnProgress: p.turnProgress ?? -1,
      turnFromAngle: p.turnFromAngle ?? p.angle,
      turnToAngle: p.turnToAngle ?? p.angle,
      turnDir: p.turnDir ?? 1,
      turnFromFacingLeft: p.turnFromFacingLeft ?? p.facingLeft,
      cropCarbs: 0,
      cropProtein: 0,
    };

    const fr = legacyPoseToFrame(ant);
    const q = frameToThreeQuat(fr.fx, fr.fy, fr.fz, fr.nx, fr.ny, fr.nz);
    assert.ok(Math.abs(Math.hypot(...q) - 1) < 1e-6, `${p.name}: quaternion not unit length`);
    const rt = quatToThreeBasis(q);
    for (const k of ['fx', 'fy', 'fz', 'nx', 'ny', 'nz', 'rx', 'ry', 'rz']) {
      assert.ok(Math.abs(rt[k] - fr[k]) < 1e-6, `${p.name}: basis.${k} mismatch ${rt[k]} vs ${fr[k]}`);
    }

    const spheres = getAntBodySpheres(ant);
    const th = localToSimWithFrame(ant.x, ant.y, ant.z, fr, thoraxOff, thoraxDorsal, 0);
    const errTh = Math.hypot(th.x - spheres[1].x, th.y - spheres[1].y, th.z - spheres[1].z);
    assert.ok(errTh < 0.02, `${p.name}: thorax err=${errTh}`);

    if (ant.turnProgress < 0) {
      const hd = localToSimWithFrame(ant.x, ant.y, ant.z, fr, neckDist + headOff, headDorsal, 0);
      const gs = localToSimWithFrame(ant.x, ant.y, ant.z, fr, -(waistDist + gasterOff), gDorsal, 0);
      const gt = localToSimWithFrame(ant.x, ant.y, ant.z, fr, -(waistDist + gTipOff), gTipDorsal, 0);
      assert.ok(Math.hypot(hd.x - spheres[0].x, hd.y - spheres[0].y, hd.z - spheres[0].z) < 0.02, `${p.name}: head mismatch`);
      assert.ok(Math.hypot(gs.x - spheres[2].x, gs.y - spheres[2].y, gs.z - spheres[2].z) < 0.02, `${p.name}: gaster mismatch`);
      assert.ok(Math.hypot(gt.x - spheres[3].x, gt.y - spheres[3].y, gt.z - spheres[3].z) < 0.02, `${p.name}: gasterTip mismatch`);
    }
  }

  // SLERP monotonicity from vertical wall to back glass
  const wallFr = orthonormalizeFrame(-1, 0, 0, 0, -1, 0);
  const glassFr = orthonormalizeFrame(0, 0, 1, 0, -1, 0);
  const qW = frameToThreeQuat(wallFr.fx, wallFr.fy, wallFr.fz, wallFr.nx, wallFr.ny, wallFr.nz);
  const qG = frameToThreeQuat(glassFr.fx, glassFr.fy, glassFr.fz, glassFr.nx, glassFr.ny, glassFr.nz);
  const qMid = slerpQuat(qW, qG, 0.5);
  assert.ok(Math.abs(Math.hypot(...qMid) - 1) < 1e-6);
  const bMid = quatToThreeBasis(qMid);
  assert.ok(Math.abs(vecAngleDeg(bMid.nx, bMid.ny, bMid.nz, wallFr.nx, wallFr.ny, wallFr.nz) - 45) < 0.5);

  // Parallel transport & steering helpers
  const pt = rotateVecFromTo(0, -1, 0, -1, 0, 0, 0, 0, 1);
  assert.ok(Math.hypot(pt.x, pt.y + 1, pt.z) < 1e-6);
  const steered = steerForwardToward(1, 0, 0, 0, -1, 0, 0, 0, 1, 0.25);
  assert.ok(Math.abs(steered.fz) > 0.2 && Math.abs(steered.fx * steered.fx + steered.fz * steered.fz - 1) < 1e-6);

  // ensureAntFrame mutation detection & syncLegacyFromFrame
  const ant = { id: 2, caste: CASTE.WORKER, x: 160, y: 45, z: 0, angle: 0, facingLeft: false, surfacePlane: 0, turnProgress: -1 };
  const f1 = ensureAntFrame(ant);
  assert.ok(Math.abs(f1.ny + 1) < 1e-6);
  ant.surfacePlane = 1;
  const f2 = ensureAntFrame(ant);
  assert.ok(Math.abs(f2.nz - 1) < 1e-6, 'expected ensureAntFrame to resync when surfacePlane mutates');
  ant.nx = 0; ant.ny = 0; ant.nz = -1; ant.fx = -1; ant.fy = 0; ant.fz = 0;
  syncLegacyFromFrame(ant);
  assert.equal(ant.surfacePlane, -1);
  assert.equal(ant.facingLeft, true);
});

test('SDF rebuild, incremental dig update, and query throughput meet performance budget', () => {
  const { world } = makeFlatWorld(1005);
  const sdf = new WorldSDF(world);

  sdf.ensureFresh();
  world._sdfFullRebuild = true;
  world._sdfChangeSeq++;

  const t0 = performance.now();
  sdf.ensureFresh();
  const fullMs = performance.now() - t0;
  assert.ok(fullMs < 50, `expected full SDF rebuild < 50 ms, got ${fullMs.toFixed(2)} ms`);

  // Incremental single-cell dig update
  const gx = Math.floor(world.entranceX * WORLD.CELLS_PER_MM);
  const gy = Math.floor((world.getNaturalSurfaceYMM(world.entranceX) + 1) * WORLD.CELLS_PER_MM);
  world._setCell(gx, gy, SOIL.AIR, 0, false);
  const t1 = performance.now();
  sdf.ensureFresh();
  const incMs = performance.now() - t1;
  assert.ok(incMs < 1.5, `expected incremental SDF update < 1.5 ms, got ${incMs.toFixed(2)} ms`);

  // 20,000 sample() queries
  let acc = 0;
  const t2 = performance.now();
  for (let i = 0; i < 20000; i++) {
    const x = 140 + (i % 40);
    const y = 46 + ((i * 7) % 40);
    const z = ((i % 9) - 4) * 0.9;
    acc += sdf.sample(x, y, z, 0.80).dist;
  }
  const queryMs = performance.now() - t2;
  assert.ok(Number.isFinite(acc));
  assert.ok(queryMs < 150, `expected 20,000 sample() calls < 150 ms, got ${queryMs.toFixed(2)} ms`);
});

test('3D frame getAntBodySpheres matches packed quaternion on 45-degree mid-corner pose', () => {
  const engine = new SimulationEngine({ seed: 2001 });
  const s = 2.75;
  const neckDist = 0.34 * s;
  const headOff = 0.15 * s;
  const thoraxOff = 0.08 * s;
  const waistDist = 0.14 * s;
  const gasterOff = (0.46 - 0.04) * s;
  const gTipOff = (0.46 + 0.24) * s;
  const headDorsal = 0.22;
  const thoraxDorsal = 0.28;
  const gDorsal = 0.22;
  const gTipDorsal = 0.22;

  const ant = {
    id: 10,
    caste: CASTE.WORKER,
    x: 162,
    y: 72,
    z: -3.6,
    angle: -Math.PI * 0.5,
    headAngle: -Math.PI * 0.5,
    gasterAngle: -Math.PI * 0.5,
    facingLeft: false,
    surfacePlane: 0,
    turnProgress: -1,
    speed: 2.0,
    legPhase: 0.4,
    ageSec: 100,
    energy: 0.9,
    cropCarbs: 0,
    cropProtein: 0,
    hydration: 0.9,
    state: 'FORAGE',
    carrying: 0,
    carryingMeta: null,
    partnerId: null,
    nx: Math.SQRT1_2,
    ny: 0,
    nz: Math.SQRT1_2,
    fx: 0,
    fy: -1,
    fz: 0,
    headPitch: 0.25,
    gasterPitch: -0.20,
    headYaw: 0.15,
    gasterYaw: -0.12,
  };
  syncLegacyFromFrame(ant);

  const spheres = getAntBodySpheres(ant);
  const packed = engine._packAnt(ant);
  const basis = quatToThreeBasis(packed.q);
  const hx0 = headOff * Math.cos(ant.headPitch);
  const hy0 = -headOff * Math.sin(ant.headPitch);
  const gx0 = -gasterOff * Math.cos(ant.gasterPitch);
  const gy0 = gasterOff * Math.sin(ant.gasterPitch);
  const tx0 = -gTipOff * Math.cos(ant.gasterPitch);
  const ty0 = gTipOff * Math.sin(ant.gasterPitch);
  const expected = [
    localToSimWithFrame(ant.x, ant.y, ant.z, basis, neckDist + hx0 * Math.cos(ant.headYaw), headDorsal + hy0, -hx0 * Math.sin(ant.headYaw)),
    localToSimWithFrame(ant.x, ant.y, ant.z, basis, thoraxOff, thoraxDorsal, 0),
    localToSimWithFrame(ant.x, ant.y, ant.z, basis, -waistDist + gx0 * Math.cos(ant.gasterYaw), gDorsal + gy0, -gx0 * Math.sin(ant.gasterYaw)),
    localToSimWithFrame(ant.x, ant.y, ant.z, basis, -waistDist + tx0 * Math.cos(ant.gasterYaw), gTipDorsal + ty0, -tx0 * Math.sin(ant.gasterYaw)),
  ];
  for (let i = 0; i < 4; i++) {
    const err = Math.hypot(spheres[i].x - expected[i].x, spheres[i].y - expected[i].y, spheres[i].z - expected[i].z);
    assert.ok(err < 0.005, `part ${spheres[i].part} mismatch err=${err}`);
  }

  // Mutating surfacePlane invalidates _frameSync so getAntBodySpheres falls back cleanly
  ant.surfacePlane = 1;
  const fallbackSpheres = getAntBodySpheres(ant);
  assert.ok(Math.abs(fallbackSpheres[1].z - (ant.z + thoraxDorsal)) < 1e-6, 'expected fallback glass-plane thorax Z');
});

test('SimulationEngine._packAnt packs normalized q and optional hb/gb/hy/gy across all poses', () => {
  const engine = new SimulationEngine({ seed: 2002 });
  const base = {
    id: 1,
    caste: CASTE.WORKER,
    x: 160,
    y: 60,
    z: 0,
    angle: 0,
    headAngle: 0,
    gasterAngle: 0,
    facingLeft: false,
    surfacePlane: 0,
    turnProgress: -1,
    speed: 1.5,
    legPhase: 0.2,
    ageSec: 50,
    energy: 0.8,
    cropCarbs: 0.1,
    cropProtein: 0.1,
    hydration: 0.8,
    state: 'REST',
    carrying: 0,
    carryingMeta: null,
    partnerId: null,
  };
  const cases = [
    { name: 'floor', extra: {} },
    { name: 'wall', extra: { angle: -Math.PI * 0.5 } },
    { name: 'back-glass', extra: { surfacePlane: 1, z: -4.4 } },
    { name: 'front-glass', extra: { surfacePlane: -1, z: 4.4 } },
    {
      name: 'turning',
      extra: {
        turnProgress: 0.4,
        turnDir: 1,
        turnFromAngle: 0,
        turnToAngle: Math.PI,
        turnFromFacingLeft: false,
        turnRadius: 1.9,
      },
    },
    {
      name: 'corner-45',
      extra: {
        nx: Math.SQRT1_2,
        ny: 0,
        nz: Math.SQRT1_2,
        fx: 0,
        fy: -1,
        fz: 0,
        headPitch: 0.2,
        gasterPitch: -0.15,
        headYaw: 0.12,
        gasterYaw: -0.09,
      },
      sync: true,
    },
  ];
  for (const c of cases) {
    const ant = { ...base, ...c.extra };
    if (c.sync) syncLegacyFromFrame(ant);
    const p = engine._packAnt(ant);
    assert.ok(Array.isArray(p.q) && p.q.length === 4, `${c.name}: missing q`);
    const qLen = Math.hypot(p.q[0], p.q[1], p.q[2], p.q[3]);
    assert.ok(Math.abs(qLen - 1) < 1e-3, `${c.name}: q length ${qLen}`);
    assert.equal(typeof p.a, 'number');
    assert.equal(typeof p.fl, 'number');
    if (c.extra.surfacePlane === 1 || c.extra.surfacePlane === -1) {
      assert.equal(p.sf, c.extra.surfacePlane);
    }
    if (c.name === 'turning') {
      assert.equal(p.tp, 0.4);
      assert.equal(p.td, 1);
      assert.equal(p.tf, 0);
      assert.equal(p.tt, 3.142);
      assert.equal(p.tr, 1.9);
    }
    if (c.name === 'corner-45') {
      assert.equal(p.hb, 0.2);
      assert.equal(p.gb, -0.15);
      assert.equal(p.hy, 0.12);
      assert.equal(p.gy, -0.09);
    }
  }
});

test('Smooth continuous glass <-> tunnel-wall transitions at 20 Hz without 90-degree snap or Z teleport', () => {
  const rng = new Mulberry32(3001);
  const world = new World();
  world.generateInitialTerrain(rng);
  const colony = new Colony();
  colony.initStarterColony(world, rng, 1_700_000_000_000);
  const engine = new SimulationEngine({ seed: 3001 });
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };

  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const ch = world.carveChamber('royal', entX, entY + 34, 14, 7.0, false);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'ch_node', x: ch.x, y: ch.y, parentId: 'surface_entry' },
  ];
  colony.digTips = [];
  const floorY = world.getChamberFloorYMM(ch, ch.x + 8);

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const antA = workers[0]; // Glass -> soil
  const antB = workers[1]; // Soil -> glass
  let slot = 0;
  for (const a of colony.ants) {
    if (a.id === antA.id || a.id === antB.id) continue;
    a.x = Math.max(200, Math.min(308, 296 - slot * 5));
    a.y = world.getSurfaceYMM(a.x) - (a.caste === CASTE.QUEEN ? 0.95 : 0.80);
    a.z = slot % 2 === 0 ? -2.0 : 2.0;
    a.surfacePlane = 0;
    a.state = ANT_STATE.REST;
    a.stateTimer = 9999;
    a.targetX = a.x;
    a.targetY = a.y;
    delete a._frameSync;
    slot++;
  }

  antA.x = entX;
  antA.y = entY + 18;
  antA.z = -4.4;
  antA.surfacePlane = 1;
  antA.surfaceHoldTimer = 0;
  antA.angle = Math.PI * 0.5;
  antA.headAngle = antA.angle;
  antA.gasterAngle = antA.angle;
  antA.facingLeft = false;
  antA.carrying = CARRY.NONE;
  antA.state = ANT_STATE.PATROL;
  antA.stateTimer = 999;
  antA.turnProgress = -1;
  delete antA._frameSync;
  colony._setDestination(antA, ch.x + 8, floorY - 0.80, world);

  antB.x = ch.x + 8;
  antB.y = floorY - 0.80;
  antB.z = 0;
  antB.surfacePlane = 0;
  antB.surfaceHoldTimer = 0;
  antB.angle = Math.PI;
  antB.headAngle = antB.angle;
  antB.gasterAngle = antB.angle;
  antB.facingLeft = true;
  antB.carrying = CARRY.NONE;
  antB.state = ANT_STATE.PATROL;
  antB.stateTimer = 999;
  antB.turnProgress = -1;
  delete antB._frameSync;
  colony._setDestination(antB, entX, entY + 8, world);

  const track = new Map([
    [antA.id, { sawGlass: false, sawSoil: false, sawMid: false, maxAng: 0, maxDz: 0, prevN: null, prevZ: null }],
    [antB.id, { sawGlass: false, sawSoil: false, sawMid: false, maxAng: 0, maxDz: 0, prevN: null, prevZ: null }],
  ]);

  for (let t = 0; t < 160; t++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + t * 50);
    assert.equal(antsOverlap(antA, antB, 0), false, `t=${t}: antA and antB overlapped`);
    for (const a of [antA, antB]) {
      assert.equal(world.isSolidMM(a.x, a.y), false, `t=${t}: ant #${a.id} center in solid soil`);
      const basis = quatToThreeBasis(engine._packAnt(a).q);
      const st = track.get(a.id);
      const absNz = Math.abs(basis.nz);
      if (absNz > 0.9) st.sawGlass = true;
      else if (absNz < 0.15) st.sawSoil = true;
      else if (absNz > 0.2 && absNz < 0.85) st.sawMid = true;
      if (st.prevN) {
        const ang = vecAngleDeg(st.prevN[0], st.prevN[1], st.prevN[2], basis.nx, basis.ny, basis.nz);
        if (ang > st.maxAng) st.maxAng = ang;
      }
      if (st.prevZ !== null) {
        const dz = Math.abs((a.z ?? 0) - st.prevZ);
        if (dz > st.maxDz) st.maxDz = dz;
      }
      st.prevN = [basis.nx, basis.ny, basis.nz];
      st.prevZ = a.z ?? 0;
    }
  }

  const stA = track.get(antA.id);
  const stB = track.get(antB.id);
  assert.ok(stA.sawGlass && stA.sawSoil && stA.sawMid, `antA missing transition phase: ${JSON.stringify(stA)}`);
  assert.ok(stA.maxAng < 28, `antA max normal step too large: ${stA.maxAng.toFixed(2)} deg`);
  assert.ok(stA.maxDz <= 0.70, `antA max |dz| too large: ${stA.maxDz.toFixed(3)} mm`);
  assert.ok(stB.sawGlass && stB.sawSoil && stB.sawMid, `antB missing transition phase: ${JSON.stringify(stB)}`);
  assert.ok(stB.maxAng < 28, `antB max normal step too large: ${stB.maxAng.toFixed(2)} deg`);
  assert.ok(stB.maxDz <= 0.70, `antB max |dz| too large: ${stB.maxDz.toFixed(3)} mm`);
});

test('Legacy checkpoint without 3D frame fields upgrades cleanly on deserialize and sanitizeLoadedState', () => {
  const rng = new Mulberry32(3002);
  const world = new World();
  world.generateInitialTerrain(rng);
  const colony = new Colony();
  colony.initStarterColony(world, rng, 1_700_000_000_000);
  const engine = new SimulationEngine({ seed: 3002 });

  const saved = JSON.parse(JSON.stringify(colony.serialize()));
  for (const a of saved.ants) {
    delete a.nx;
    delete a.ny;
    delete a.nz;
    delete a.fx;
    delete a.fy;
    delete a.fz;
    delete a.headPitch;
    delete a.gasterPitch;
    delete a.headYaw;
    delete a.gasterYaw;
    delete a._frameSync;
  }

  const loaded = new Colony();
  loaded.deserialize(saved);
  loaded.sanitizeLoadedState(world);
  for (const a of loaded.ants) {
    const nLen = Math.hypot(a.nx, a.ny, a.nz);
    const fLen = Math.hypot(a.fx, a.fy, a.fz);
    assert.ok(Number.isFinite(nLen) && Math.abs(nLen - 1) < 1e-5, `ant #${a.id} invalid normal len ${nLen}`);
    assert.ok(Number.isFinite(fLen) && Math.abs(fLen - 1) < 1e-5, `ant #${a.id} invalid fwd len ${fLen}`);
    const p = engine._packAnt(a);
    assert.ok(Array.isArray(p.q) && Math.abs(Math.hypot(...p.q) - 1) < 1e-3, `ant #${a.id} invalid packed q`);
  }

  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  for (let t = 0; t < 40; t++) {
    loaded.step(world, 0.05, rng, env, 1_700_000_000_000 + t * 50);
    for (let i = 0; i < loaded.ants.length; i++) {
      for (let j = i + 1; j < loaded.ants.length; j++) {
        assert.equal(antsOverlap(loaded.ants[i], loaded.ants[j], 0), false, `t=${t}: overlap ${loaded.ants[i].id} vs ${loaded.ants[j].id}`);
      }
    }
  }
});

function packedSpheres(ant, packed) {
  const isQueen = ant.caste === CASTE.QUEEN;
  const s = isQueen ? 4.45 : 2.75;
  const cropFull = Math.max(0, Math.min(1, (ant.cropCarbs || 0) + (ant.cropProtein || 0)));
  const physo = 1 + cropFull * 0.26;
  const neckDist = 0.34 * s;
  const headOff = (isQueen ? 0.18 : 0.15) * s;
  const thoraxOff = 0.08 * s;
  const waistDist = 0.14 * s;
  const gasterOff = (isQueen ? 0.51 - 0.06 * physo : 0.46 - 0.04 * physo) * s;
  const gTipOff = (isQueen ? 0.51 + 0.335 * physo : 0.46 + 0.24 * physo) * s;
  const headDorsal = isQueen ? 1.00 : 0.22;
  const thoraxDorsal = isQueen ? 1.05 : 0.28;
  const gDorsal = isQueen ? 1.15 : 0.22;
  const gTipDorsal = isQueen ? 0.98 : 0.22;
  const basis = quatToThreeBasis(packed.q);
  const hb = packed.hb ?? 0;
  const gb = packed.gb ?? 0;
  const hy = packed.hy ?? 0;
  const gy = packed.gy ?? 0;
  const oz = Math.max(-4.4, Math.min(4.4, ant.z ?? 0));
  const hx0 = headOff * Math.cos(hb);
  const gx0 = -gasterOff * Math.cos(gb);
  const tx0 = -gTipOff * Math.cos(gb);
  return [
    localToSimWithFrame(ant.x, ant.y, oz, basis, neckDist + hx0 * Math.cos(hy), headDorsal - headOff * Math.sin(hb), -hx0 * Math.sin(hy)),
    localToSimWithFrame(ant.x, ant.y, oz, basis, thoraxOff, thoraxDorsal, 0),
    localToSimWithFrame(ant.x, ant.y, oz, basis, -waistDist + gx0 * Math.cos(gy), gDorsal + gasterOff * Math.sin(gb), -gx0 * Math.sin(gy)),
    localToSimWithFrame(ant.x, ant.y, oz, basis, -waistDist + tx0 * Math.cos(gy), gTipDorsal + gTipOff * Math.sin(gb), -tx0 * Math.sin(gy)),
  ];
}

test('Manifold-projected collision resolution keeps 3D frames coherent across glass-soil corners', () => {
  const rng = new Mulberry32(4001);
  const world = new World();
  world.generateInitialTerrain(rng);
  const colony = new Colony();
  colony.initStarterColony(world, rng, 1_700_000_000_000);
  const engine = new SimulationEngine({ seed: 4001 });
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };

  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const ch = world.carveChamber('royal', entX, entY + 34, 14, 7.0, false);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'ch_node', x: ch.x, y: ch.y, parentId: 'surface_entry' },
  ];
  colony.digTips = [];
  const floorY = world.getChamberFloorYMM(ch, ch.x + 2);

  // Unit test syncAntFrameOnManifold directly
  const uAnt = colony.ants.find((a) => a.caste === CASTE.WORKER);
  uAnt.x = ch.x + 2;
  uAnt.y = floorY - 0.80;
  uAnt.z = -4.2;
  uAnt.surfacePlane = 0;
  uAnt.angle = 0;
  uAnt.headAngle = 0;
  uAnt.gasterAngle = 0;
  uAnt.facingLeft = false;
  uAnt.turnProgress = -1;
  uAnt.nx = 0; uAnt.ny = -0.69; uAnt.nz = 0.72;
  uAnt.fx = 1; uAnt.fy = 0; uAnt.fz = 0;
  uAnt.z = -2.6;
  const changedOut = syncAntFrameOnManifold(uAnt, world);
  assert.equal(changedOut, true);
  assert.ok(Math.abs(uAnt.nz) < 0.05, `expected flat soil normal after Z push to -2.6, got nz=${uAnt.nz}`);
  assert.equal(hasValidSyncedFrame(uAnt), true);

  uAnt.z = -4.2;
  const changedIn = syncAntFrameOnManifold(uAnt, world);
  assert.equal(changedIn, true);
  assert.ok(uAnt.nz > 0.3, `expected corner fillet normal at z=-4.2, got nz=${uAnt.nz}`);
  assert.equal(hasValidSyncedFrame(uAnt), true);

  // Live corner-collision integration test
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const ant1 = workers[0];
  const ant2 = workers[1];
  let slot = 0;
  for (const a of colony.ants) {
    if (a.id === ant1.id || a.id === ant2.id) continue;
    a.x = Math.max(200, Math.min(308, 296 - slot * 5));
    a.y = world.getSurfaceYMM(a.x) - (a.caste === CASTE.QUEEN ? 0.95 : 0.80);
    a.z = slot % 2 === 0 ? -2.0 : 2.0;
    a.surfacePlane = 0;
    a.state = ANT_STATE.REST;
    a.stateTimer = 9999;
    a.targetX = a.x;
    a.targetY = a.y;
    delete a._frameSync;
    slot++;
  }
  ant1.x = entX;
  ant1.y = floorY - 3.0;
  ant1.z = -4.4;
  ant1.surfacePlane = 1;
  ant1.surfaceHoldTimer = 0.2;
  ant1.angle = Math.PI * 0.5;
  ant1.headAngle = ant1.angle;
  ant1.gasterAngle = ant1.angle;
  ant1.facingLeft = false;
  ant1.state = ANT_STATE.PATROL;
  ant1.stateTimer = 999;
  ant1.turnProgress = -1;
  delete ant1._frameSync;
  colony._setDestination(ant1, ch.x + 8, floorY - 0.80, world);

  ant2.x = entX + 0.6;
  ant2.y = floorY - 0.80;
  ant2.z = -4.1;
  ant2.surfacePlane = 0;
  ant2.surfaceHoldTimer = 0;
  ant2.angle = Math.PI;
  ant2.headAngle = ant2.angle;
  ant2.gasterAngle = ant2.angle;
  ant2.facingLeft = true;
  ant2.state = ANT_STATE.PATROL;
  ant2.stateTimer = 999;
  ant2.turnProgress = -1;
  delete ant2._frameSync;
  colony._setDestination(ant2, entX, entY + 12, world);

  resolvePhysicalCollisions(colony, world, 0.05, { iterations: 40, lockSurfacePlaneZ: true, allowTeleportRepair: true });
  for (let t = 0; t < 80; t++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + t * 50);
    assert.equal(antsOverlap(ant1, ant2, 0), false, `t=${t}: corner ants overlapped`);
    for (const a of [ant1, ant2]) {
      assert.equal(world.isSolidMM(a.x, a.y), false, `t=${t}: ant #${a.id} center in solid soil`);
      assert.equal(hasValidSyncedFrame(a), true, `t=${t}: ant #${a.id} frame out of sync`);
      const simS = getAntBodySpheres(a);
      const visS = packedSpheres(a, engine._packAnt(a));
      for (let k = 0; k < 4; k++) {
        const err = Math.hypot(simS[k].x - visS[k].x, simS[k].y - visS[k].y, simS[k].z - visS[k].z);
        assert.ok(err < 0.02, `t=${t}: ant #${a.id} part ${simS[k].part} render/sim err=${err.toFixed(4)}`);
      }
    }
  }
});

test('Crowded multi-chamber colony maintains 0 overlaps and 1:1 quaternion render parity over 160 ticks', () => {
  const rng = new Mulberry32(4002);
  const world = new World();
  world.generateInitialTerrain(rng);
  const colony = new Colony();
  colony.initStarterColony(world, rng, 1_700_000_000_000);
  const engine = new SimulationEngine({ seed: 4002 });
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };

  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 38, 4.2, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 38, 14, 6.5, false);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'mid', x: entX, y: entY + 18, parentId: 'surface_entry' },
    { id: 'royal', x: royal.x, y: royal.y, parentId: 'mid' },
  ];
  colony.digTips = [];

  const qFloor = world.getChamberFloorYMM(royal, royal.x);
  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = qFloor - 0.95;
  queen.z = 2.0;
  queen.surfacePlane = 0;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 30;
  delete queen._frameSync;

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  workers.forEach((w, idx) => {
    delete w._frameSync;
    if (idx < 4) {
      w.x = entX;
      w.y = entY + 10 + idx * 5;
      w.z = idx % 2 === 0 ? -4.4 : 4.4;
      w.surfacePlane = idx % 2 === 0 ? 1 : -1;
      w.surfaceHoldTimer = 0.25;
      w.angle = idx % 2 === 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
      w.state = ANT_STATE.PATROL;
      colony._setDestination(w, idx % 2 === 0 ? royal.x + 6 : entX, idx % 2 === 0 ? qFloor - 0.8 : entY + 6, world);
    } else if (idx < 10) {
      const fx = royal.x - 8 + (idx - 4) * 3.0;
      w.x = fx;
      w.y = world.getChamberFloorYMM(royal, fx) - 0.80;
      w.z = idx % 2 === 0 ? -3.6 : 1.5;
      w.surfacePlane = 0;
      w.state = ANT_STATE.NURSE;
      colony._setDestination(w, royal.x, qFloor - 0.80, world);
    } else {
      const sx = entX - 10 + (idx - 10) * 6;
      w.x = sx;
      w.y = world.getSurfaceYMM(sx) - 0.80;
      w.z = idx % 2 === 0 ? -2.0 : 2.0;
      w.surfacePlane = 0;
      w.state = ANT_STATE.FORAGE;
    }
    w.headAngle = w.angle;
    w.gasterAngle = w.angle;
    w.stateTimer = 60;
    w.turnProgress = -1;
  });

  colony.food.push({
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: royal.x + 5,
    y: world.getChamberFloorYMM(royal, royal.x + 5) - 0.45,
    z: 1.5,
    mass: 1,
    maxMass: 1,
    carbs: 1,
    protein: 0.3,
    water: 0.1,
    ageSec: 0,
    spoilSec: 10 * 86400,
    evapSec: null,
    spoiled: false,
    stored: true,
    onMidden: false,
    portable: true,
    carriedBy: null,
  });
  colony.brood.push({
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.EGG,
    x: royal.x - 4,
    y: world.getChamberFloorYMM(royal, royal.x - 4) - 0.55,
    z: 1.4,
    progress: 0.2,
    nutrition: 1,
    drySec: 0,
    carriedBy: null,
  });

  colony.sanitizeLoadedState(world);
  let maxErr = 0;
  for (let t = 0; t < 160; t++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + t * 50);
    const live = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);
    for (let i = 0; i < live.length; i++) {
      const a = live[i];
      if (a.surfacePlane === 1 || a.surfacePlane === -1) {
        assert.ok(Math.abs(Math.abs(a.z ?? 0) - 4.4) <= 0.05, `t=${t}: ant #${a.id} floating off glass z=${a.z}`);
      }
      assert.equal(hasValidSyncedFrame(a), true, `t=${t}: ant #${a.id} invalid synced frame`);
      const simS = getAntBodySpheres(a);
      const visS = packedSpheres(a, engine._packAnt(a));
      for (let k = 0; k < 4; k++) {
        const err = Math.hypot(simS[k].x - visS[k].x, simS[k].y - visS[k].y, simS[k].z - visS[k].z);
        if (err > maxErr) maxErr = err;
        assert.ok(err < 0.02, `t=${t}: ant #${a.id} part ${simS[k].part} err=${err.toFixed(4)}`);
      }
      for (let j = i + 1; j < live.length; j++) {
        assert.equal(antsOverlap(a, live[j], 0), false, `t=${t}: overlap ${a.id} vs ${live[j].id}`);
      }
    }
  }
  assert.ok(maxErr < 0.02, `max render/sim err too large: ${maxErr}`);
});

test('Crowded food-pile chamber maintains 0 Z-tunneling and 0 cross-cavity teleports', () => {
  const { rng, world } = makeFlatWorld(6161);
  const colony = new Colony();
  colony.initStarterColony(world, rng, 1_700_000_000_000);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };

  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.2, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 46, 13.5, 6.2, false);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'mid', x: entX, y: entY + 22, parentId: 'surface_entry' },
    { id: 'royal', x: royal.x, y: royal.y, parentId: 'mid' },
  ];
  colony.digTips = [];

  const qFloor = world.getChamberFloorYMM(royal, royal.x);
  // Pack 25 stacked seeds & protein across the royal chamber floor in 3 layers
  for (let i = 0; i < 25; i++) {
    const layer = Math.floor(i / 9);
    const col = i % 9;
    const fx = royal.x - 8 + col * 2.0 + (layer % 2) * 0.4;
    const fy = world.getChamberFloorYMM(royal, fx) - 0.55 - layer * 1.15;
    const fz = ((i * 5) % 9 - 4) * 0.65;
    const isProt = i % 3 === 0;
    colony.food.push({
      id: colony._nextFoodId++,
      type: isProt ? FOOD_TYPE.PROTEIN : FOOD_TYPE.SEEDS,
      x: fx,
      y: fy,
      z: fz,
      mass: 1,
      maxMass: 1,
      carbs: isProt ? 0.2 : 1.0,
      protein: isProt ? 1.0 : 0.3,
      water: 0.2,
      ageSec: 0,
      spoilSec: 10 * 86400,
      evapSec: null,
      spoiled: false,
      stored: true,
      onMidden: false,
      portable: true,
      carriedBy: null,
    });
  }

  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = qFloor - 3.6;
  queen.z = 1.2;
  queen.surfacePlane = 0;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 40;
  delete queen._frameSync;

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  workers.forEach((w, idx) => {
    delete w._frameSync;
    if (idx < 6) {
      // Workers walking atop the food pile at mid-depth z in [-2.5, +2.5]
      w.x = royal.x - 5 + idx * 2.0;
      w.y = qFloor - 4.4;
      w.z = [-2.4, -1.6, -0.5, 0.8, 1.7, 2.5][idx];
      w.surfacePlane = 0;
      w.angle = idx % 2 === 0 ? -Math.PI : 0;
      w.facingLeft = idx % 2 === 0;
      w.state = ANT_STATE.FORAGE;
      colony._setDestination(w, entX + (idx % 2 === 0 ? -12 : 12), entY - 0.8, world);
    } else if (idx < 10) {
      // Workers occupying both glass panes at z = +/-4.40
      w.x = royal.x - 3 + (idx - 6) * 2.2;
      w.y = qFloor - 4.8;
      w.z = idx % 2 === 0 ? -4.4 : 4.4;
      w.surfacePlane = idx % 2 === 0 ? 1 : -1;
      w.surfaceHoldTimer = 0.45;
      w.angle = -Math.PI * 0.5;
      w.facingLeft = false;
      w.state = ANT_STATE.FORAGE;
      colony._setDestination(w, entX, entY - 0.8, world);
    } else {
      w.x = royal.x - 8 + (idx - 10) * 3.8;
      w.y = world.getChamberFloorYMM(royal, w.x) - 0.8;
      w.z = idx % 2 === 0 ? -2.8 : 2.8;
      w.surfacePlane = 0;
      w.state = ANT_STATE.REST;
    }
    w.headAngle = w.angle;
    w.gasterAngle = w.angle;
    w.stateTimer = 40;
    w.turnProgress = -1;
  });

  colony.sanitizeLoadedState(world);
  let prev = new Map(colony.ants.filter((a) => a.state !== ANT_STATE.DEAD).map((a) => [a.id, { ...a }]));
  let simOverlaps = 0;
  let zTunnels = 0;
  let floatingOffGlass = 0;
  let maxAbsDz = 0;

  for (let t = 0; t < 160; t++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + t * 50);
    const live = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);
    for (let i = 0; i < live.length; i++) {
      const a = live[i];
      if ((a.surfacePlane === 1 || a.surfacePlane === -1) && Math.abs(Math.abs(a.z ?? 0) - 4.4) > 0.05) {
        floatingOffGlass++;
      }
      const pa = prev.get(a.id);
      if (pa) {
        const dz = Math.abs((a.z ?? 0) - (pa.z ?? 0));
        if (dz > maxAbsDz) maxAbsDz = dz;
      }
      for (let j = i + 1; j < live.length; j++) {
        const b = live[j];
        if (Math.abs(a.x - b.x) > 12 || Math.abs(a.y - b.y) > 10) continue;
        if (antsOverlap(a, b, 0)) simOverlaps++;
        const pb = prev.get(b.id);
        if (pa && pb && (Math.abs((a.z ?? 0) - (pa.z ?? 0)) > 0.6 || Math.abs((b.z ?? 0) - (pb.z ?? 0)) > 0.6)) {
          for (let k = 1; k < 8; k++) {
            const u = k / 8;
            const sA = getAntBodySpheres(pa, { x: pa.x + (a.x - pa.x) * u, y: pa.y + (a.y - pa.y) * u, z: (pa.z ?? 0) + ((a.z ?? 0) - (pa.z ?? 0)) * u });
            const sB = getAntBodySpheres(pb, { x: pb.x + (b.x - pb.x) * u, y: pb.y + (b.y - pb.y) * u, z: (pb.z ?? 0) + ((b.z ?? 0) - (pb.z ?? 0)) * u });
            let hit = false;
            for (const sa of sA) {
              for (const sb of sB) {
                const h = sphereSphereOverlap(sa, sb, 0);
                if (h && h.pen > 0.15) {
                  hit = true;
                  break;
                }
              }
              if (hit) break;
            }
            if (
              hit &&
              (((pa.z ?? 0) - (pb.z ?? 0)) * ((a.z ?? 0) - (b.z ?? 0)) <= 0 ||
                Math.abs((a.z ?? 0) - (pa.z ?? 0)) > 1.2 ||
                Math.abs((b.z ?? 0) - (pb.z ?? 0)) > 1.2)
            ) {
              zTunnels++;
              break;
            }
          }
        }
      }
    }
    prev = new Map(live.map((a) => [a.id, { ...a }]));
  }

  assert.equal(simOverlaps, 0, `expected 0 sim overlaps, got ${simOverlaps}`);
  assert.equal(zTunnels, 0, `expected 0 swept Z-tunneling events, got ${zTunnels}`);
  assert.equal(floatingOffGlass, 0, `expected 0 floatingOffGlass ticks, got ${floatingOffGlass}`);
  assert.ok(maxAbsDz <= 5.0, `expected zero cross-cavity teleports (maxAbsDz <= 5.0), got ${maxAbsDz.toFixed(2)}`);
});

test('Solver sphere-level Z-crossing guard prevents pushing worker through protruding turning queen head', () => {
  const { rng, world } = makeFlatWorld(6262);
  const colony = new Colony();
  colony.initStarterColony(world, rng, 1_700_000_000_000);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.2, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 46, 13.5, 6.2, false);
  world.recomputeSurfaceProfile();

  const cx = royal.x;
  const cy = royal.y - 1.0;

  const queen = {
    id: 1,
    caste: CASTE.QUEEN,
    state: ANT_STATE.REST,
    x: cx - 2.35,
    y: cy + 2.6,
    z: 1.09,
    angle: -0.20,
    headAngle: -0.20,
    gasterAngle: -0.20,
    facingLeft: false,
    surfacePlane: 0,
    speed: 0,
    carrying: CARRY.NONE,
    carryingId: null,
    cropCarbs: 0.5,
    cropProtein: 0.5,
    turnProgress: 0.36,
    turnFromAngle: -0.20,
    turnToAngle: Math.PI - 0.20,
    turnDir: -1,
    turnFromFacingLeft: false,
    turnStartZ: 1.09,
    turnEndZ: 1.09,
    turnRadius: 2.2,
  };
  ensureAntFrame(queen);
  const qHeadBefore = getAntBodySpheres(queen).find((p) => p.part === 'head');
  assert.ok(qHeadBefore.z > 2.5, `expected queen turning head to protrude forward in Z, got ${qHeadBefore.z.toFixed(2)}`);

  const midWorker = {
    id: 15,
    caste: CASTE.WORKER,
    state: ANT_STATE.FORAGE,
    x: cx,
    y: cy,
    z: 4.35,
    angle: -1.79,
    headAngle: -1.79,
    gasterAngle: -1.79,
    facingLeft: false,
    surfacePlane: 0,
    speed: 0,
    carrying: CARRY.NONE,
    carryingId: null,
    cropCarbs: 0.5,
    cropProtein: 0.5,
    turnProgress: -1,
    nx: -0.21,
    ny: 0.05,
    nz: -0.98,
    fx: -0.22,
    fy: -0.98,
    fz: 0,
    headPitch: 0,
    gasterPitch: 0,
    headYaw: 0,
    gasterYaw: 0,
    _needsGlassZLock: false,
  };
  // Stamp synced frame directly matching the corner-fillet pose
  midWorker._frameSync = {
    x: midWorker.x,
    y: midWorker.y,
    z: midWorker.z,
    angle: midWorker.angle,
    facingLeft: midWorker.facingLeft,
    surfacePlane: midWorker.surfacePlane,
    turnProgress: midWorker.turnProgress,
    headAngle: midWorker.headAngle,
    gasterAngle: midWorker.gasterAngle,
  };
  const midGasterBefore = getAntBodySpheres(midWorker).find((p) => p.part === 'gaster');
  assert.ok(midGasterBefore.z > qHeadBefore.z, 'expected mid worker gaster in front of queen turning head');

  const glassWorker = {
    id: 6,
    caste: CASTE.WORKER,
    state: ANT_STATE.FORAGE,
    x: cx + 2.68,
    y: cy + 0.57,
    z: 4.40,
    angle: -3.14,
    headAngle: -3.14,
    gasterAngle: -3.14,
    facingLeft: true,
    surfacePlane: -1,
    speed: 0,
    carrying: CARRY.NONE,
    carryingId: null,
    cropCarbs: 0.5,
    cropProtein: 0.5,
    turnProgress: -1,
    _needsGlassZLock: true,
  };
  ensureAntFrame(glassWorker);

  assert.equal(antsOverlap(queen, midWorker, 0), false, 'precondition: queen and midWorker must start clear');
  assert.equal(antsOverlap(midWorker, glassWorker, 0), true, 'precondition: glassWorker must graze midWorker at start');

  const beforeQ = { ...queen };
  const beforeM = { ...midWorker };
  colony.ants = [queen, midWorker, glassWorker];
  resolvePhysicalCollisions(colony, world, 0.05, {
    iterations: 80,
    lockSurfacePlaneZ: true,
    allowTeleportRepair: false,
  });

  assert.equal(antsOverlap(queen, midWorker, 0), false, 'queen and midWorker must not overlap');
  assert.equal(antsOverlap(midWorker, glassWorker, 0), false, 'midWorker and glassWorker must not overlap');
  let maxSweptPen = 0;
  for (let k = 1; k < 8; k++) {
    const u = k / 8;
    const sQ = getAntBodySpheres(beforeQ, {
      x: beforeQ.x + (queen.x - beforeQ.x) * u,
      y: beforeQ.y + (queen.y - beforeQ.y) * u,
      z: beforeQ.z + (queen.z - beforeQ.z) * u,
    });
    const sM = getAntBodySpheres(beforeM, {
      x: beforeM.x + (midWorker.x - beforeM.x) * u,
      y: beforeM.y + (midWorker.y - beforeM.y) * u,
      z: beforeM.z + (midWorker.z - beforeM.z) * u,
    });
    for (const sq of sQ) {
      for (const sm of sM) {
        const h = sphereSphereOverlap(sq, sm, 0);
        if (h && h.pen > maxSweptPen) maxSweptPen = h.pen;
      }
    }
  }
  assert.ok(
    maxSweptPen <= 0.15,
    `expected midWorker never to tunnel through queen head (maxSweptPen <= 0.15), got ${maxSweptPen.toFixed(3)}`
  );
  if (Math.abs(midWorker.z) < 3.25) {
    assert.ok(Math.abs(midWorker.nz) < 0.5, `expected stale corner normal cleared below |z|<3.25, got nz=${midWorker.nz.toFixed(2)}`);
  }
});

test('Glass-descending worker settles head-first with active leg motion and zero lateral glide', () => {
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  for (const cfg of [
    { name: 'front-glass', sf: -1, z: 4.4 },
    { name: 'back-glass', sf: 1, z: -4.4 },
  ]) {
    const engine = new SimulationEngine({ seed: 8105 });
    engine.initNewColony(8105);
    const { world, rng, colony } = engine;
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 44, 4.4, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 44, 14, 6.2, false);
    world.recomputeSurfaceProfile();
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'mid_1', x: entX, y: entY + 20, parentId: 'surface_entry' },
      { id: 'bot', x: royal.x, y: royal.y, parentId: 'mid_1' },
    ];
    colony.digTips = [];
    const [w] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    colony.ants = [w];
    const floorY = world.getChamberFloorYMM(royal, royal.x);
    w.x = royal.x;
    w.y = floorY - 12.0;
    w.z = cfg.z;
    w.surfacePlane = cfg.sf;
    w.surfaceHoldTimer = 0.45;
    w.angle = Math.PI * 0.5;
    w.headAngle = w.angle;
    w.gasterAngle = w.angle;
    w.facingLeft = false;
    w.state = ANT_STATE.REST;
    w.stateTimer = 120;
    w.greetCooldown = 999;
    w.turnProgress = -1;
    delete w._frameSync;
    colony._setDestination(w, royal.x, floorY - 0.8, world);
    ensureAntFrame(w);

    let prev = engine._packAnt(w);
    let sawFloor = false;
    let sawDetach = false;
    for (let t = 0; t < 180; t++) {
      engine.step(0.05, fixedDate);
      const p = engine._packAnt(w);
      const b = quatToThreeBasis(p.q);
      const dx = p.x - prev.x;
      const dy = p.y - prev.y;
      const dz = (p.z ?? 0) - (prev.z ?? 0);
      const d3 = Math.hypot(dx, dy, dz);
      const dlp = Math.abs(p.lp - prev.lp);
      const lat = dx * b.rx + dy * b.ry + dz * b.rz;
      if (d3 > 0.04 && (p.tp ?? -1) < 0) {
        assert.ok(
          p.sp > 0.16 && dlp >= 0.005,
          `${cfg.name} t=${t}: moved d3=${d3.toFixed(3)} without leg motion (sp=${p.sp}, dlp=${dlp.toFixed(4)})`
        );
      }
      if (
        (p.tp ?? -1) < 0 &&
        Math.abs(b.nz) > 0.65 &&
        Math.abs(b.fx) > 0.75 &&
        Math.abs(dy) > 0.08 &&
        Math.abs(lat) > 0.7 * d3
      ) {
        assert.fail(
          `${cfg.name} t=${t}: lateral vertical glide on glass (dy=${dy.toFixed(3)}, lat=${lat.toFixed(3)}, fx=${b.fx.toFixed(2)}, nz=${b.nz.toFixed(2)})`
        );
      }
      if (Math.abs(w.y - (floorY - 0.8)) < 1.2) sawFloor = true;
      if (sawFloor && w.surfacePlane === 0) sawDetach = true;
      prev = p;
    }
    assert.ok(sawFloor, `${cfg.name}: expected worker to reach chamber floor, ended at y=${w.y.toFixed(2)} vs floor=${(floorY - 0.8).toFixed(2)}`);
    assert.ok(sawDetach, `${cfg.name}: expected worker to detach from glass plane after reaching floor`);
  }
});

test('Food-pile-supported underground worker near z=3.35 stays upright instead of rolling onto glass', () => {
  const { rng, world } = makeFlatWorld(7373);
  const colony = new Colony();
  colony.initStarterColony(world, rng, 1_700_000_000_000);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 44, 4.4, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 44, 14, 7.0, false);
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  const floorY = world.getChamberFloorYMM(royal, royal.x);
  // Build a thick seed mound reaching ~4 mm above the soil floor around z=3.35
  const seedX = royal.x;
  const seedY = floorY - 2.6;
  colony.food.push({
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: seedX,
    y: seedY,
    z: 3.0,
    mass: 1,
    maxMass: 1,
    carbs: 1,
    protein: 0.3,
    water: 0.1,
    ageSec: 0,
    spoilSec: 10 * 86400,
    evapSec: null,
    spoiled: false,
    stored: true,
    onMidden: false,
    portable: true,
    carriedBy: null,
  });
  const solids = collectSolidObjects(colony);
  const worker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  worker.x = seedX;
  worker.y = seedY - 1.3;
  worker.z = 3.35;
  worker.surfacePlane = 0;
  worker.angle = 0;
  worker.headAngle = 0;
  worker.gasterAngle = 0;
  worker.facingLeft = false;
  worker.turnProgress = -1;
  worker.targetZ = 3.35;
  worker.nx = 0;
  worker.ny = -1;
  worker.nz = 0;
  worker.fx = 1;
  worker.fy = 0;
  worker.fz = 0;
  delete worker._frameSync;

  colony._updateAntFrame3D(worker, world, 0.05, null, false, solids);
  assert.ok(
    Math.abs(worker.nz) < 0.25,
    `expected food-pile-supported worker at z=3.35 to stay upright (|nz| < 0.25), got nz=${worker.nz.toFixed(3)}`
  );

  // syncAntFrameOnManifold must match the same upright food-pile projection
  worker.nz = -0.8;
  worker.ny = -0.6;
  syncAntFrameOnManifold(worker, world, solids);
  assert.ok(
    Math.abs(worker.nz) < 0.25,
    `expected syncAntFrameOnManifold to keep food-pile worker upright (|nz| < 0.25), got nz=${worker.nz.toFixed(3)}`
  );
});

test('Partial-block surface obstacle creep keeps packed.sp > 0.25 and advancing packed.lp', () => {
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  const engine = new SimulationEngine({ seed: 7474 });
  engine.initNewColony(7474);
  const { world, colony } = engine;
  colony.digTips = [];
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const walker = workers[0];
  const blocker = workers[1];
  colony.ants = [walker, blocker];

  const startX = world.entranceX + 18;
  walker.x = startX;
  walker.y = world.getSurfaceYMM(startX) - 0.80;
  walker.z = 0;
  walker.angle = 0;
  walker.headAngle = 0;
  walker.gasterAngle = 0;
  walker.facingLeft = false;
  walker.surfacePlane = 0;
  walker.speed = 2.0;
  walker.state = ANT_STATE.FORAGE;
  walker.stateTimer = 60;
  walker.greetCooldown = 999;
  walker.turnProgress = -1;
  colony._setDestination(walker, startX + 20, world.getSurfaceYMM(startX + 20) - 0.80, world);

  blocker.x = startX + 3.2;
  blocker.y = world.getSurfaceYMM(startX + 3.2) - 0.80;
  blocker.z = 0.05;
  blocker.angle = Math.PI;
  blocker.headAngle = Math.PI;
  blocker.gasterAngle = Math.PI;
  blocker.facingLeft = true;
  blocker.surfacePlane = 0;
  blocker.speed = 0;
  blocker.state = ANT_STATE.REST;
  blocker.targetX = blocker.x;
  blocker.targetY = blocker.y;
  blocker.stateTimer = 999;
  blocker.greetCooldown = 999;
  blocker.turnProgress = -1;

  let prev = engine._packAnt(walker);
  let checkedSteps = 0;
  for (let t = 0; t < 80; t++) {
    engine.step(0.05, fixedDate);
    const p = engine._packAnt(walker);
    const d3 = Math.hypot(p.x - prev.x, p.y - prev.y, (p.z ?? 0) - (prev.z ?? 0));
    const dlp = Math.abs(p.lp - prev.lp);
    if (d3 > 0.025 && (p.tp ?? -1) < 0) {
      checkedSteps++;
      assert.ok(
        p.sp > 0.25 && dlp > 0.005,
        `t=${t}: surface creep d3=${d3.toFixed(3)} had frozen leg state sp=${p.sp}, dlp=${dlp.toFixed(4)}`
      );
    }
    prev = p;
  }
  assert.ok(checkedSteps >= 5, `expected >= 5 moving steps checked, got ${checkedSteps}`);
});

test('Multi-chamber crowded colony 200-tick sweep maintains 0 overlaps, 0 no-leg motion, and 0 glass lateral streaks', () => {
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  const engine = new SimulationEngine({ seed: 7575 });
  engine.initNewColony(7575);
  const { world, rng, colony } = engine;
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.4, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 46, 15, 6.5, false);
  const gran = world.carveChamber('granary', entX + 26, entY + 26, 12, 5.5, false);
  world._carveTunnelSegment(entX, entY + 24, gran.x - 8, gran.y, 3.8, rng, false);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'mid', x: entX, y: entY + 24, parentId: 'surface_entry' },
    { id: 'royal', x: royal.x, y: royal.y, parentId: 'mid' },
    { id: 'gran', x: gran.x, y: gran.y, parentId: 'mid' },
  ];
  colony.digTips = [];
  colony.addFood(world, FOOD_TYPE.SEEDS, entX + 20, rng);
  colony.addFood(world, FOOD_TYPE.PROTEIN, entX - 18, rng);

  const qFloor = world.getChamberFloorYMM(royal, royal.x);
  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = qFloor - 0.95;
  queen.z = 2.0;
  queen.surfacePlane = 0;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 40;
  delete queen._frameSync;

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  workers.forEach((w, idx) => {
    delete w._frameSync;
    if (idx < 4) {
      w.x = entX;
      w.y = entY + 10 + idx * 7;
      w.z = idx % 2 === 0 ? 4.4 : -4.4;
      w.surfacePlane = idx % 2 === 0 ? -1 : 1;
      w.surfaceHoldTimer = 0.45;
      w.angle = idx % 2 === 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
      w.facingLeft = false;
      w.state = ANT_STATE.REST;
      colony._setDestination(w, royal.x + (idx - 1.5) * 3, qFloor - 0.8, world);
    } else if (idx < 10) {
      const fx = royal.x - 8 + (idx - 4) * 3.0;
      const tx = royal.x + (idx - 6.5) * 2.2;
      w.x = fx;
      w.y = world.getChamberFloorYMM(royal, fx) - 0.80;
      w.z = idx % 2 === 0 ? -2.4 : 2.2;
      w.surfacePlane = 0;
      w.state = ANT_STATE.NURSE;
      colony._setDestination(w, tx, world.getChamberFloorYMM(royal, tx) - 0.80, world);
    } else {
      const sx = entX - 12 + (idx - 10) * 6;
      w.x = sx;
      w.y = world.getSurfaceYMM(sx) - 0.80;
      w.z = idx % 2 === 0 ? -1.8 : 1.8;
      w.surfacePlane = 0;
      w.state = ANT_STATE.FORAGE;
    }
    w.headAngle = w.angle;
    w.gasterAngle = w.angle;
    w.stateTimer = 60;
    w.turnProgress = -1;
  });

  colony.sanitizeLoadedState(world);
  let prev = new Map(colony.ants.filter((a) => a.state !== ANT_STATE.DEAD).map((a) => [a.id, engine._packAnt(a)]));
  const glassLatStreak = new Map();

  for (let t = 0; t < 200; t++) {
    engine.step(0.05, fixedDate);
    const live = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);
    for (let i = 0; i < live.length; i++) {
      const a = live[i];
      assert.equal(world.isSolidMM(a.x, a.y), false, `t=${t}: ant #${a.id} center in solid soil`);
      for (let j = i + 1; j < live.length; j++) {
        assert.equal(antsOverlap(a, live[j], 0), false, `t=${t}: overlap ${a.id} vs ${live[j].id}`);
      }
      const p = engine._packAnt(a);
      const maxSp = a.caste === CASTE.QUEEN ? 5.51 : 9.01;
      assert.ok(p.sp <= maxSp, `t=${t} ant #${a.id}: packed sp=${p.sp} exceeded cap ${maxSp}`);
      const pr = prev.get(a.id);
      if (pr) {
        const dx = p.x - pr.x;
        const dy = p.y - pr.y;
        const dz = (p.z ?? 0) - (pr.z ?? 0);
        const d3 = Math.hypot(dx, dy, dz);
        const dlp = Math.abs(p.lp - pr.lp);
        const b = quatToThreeBasis(p.q);
        const lat = dx * b.rx + dy * b.ry + dz * b.rz;
        if (d3 > 0.04 && (p.tp ?? -1) < 0) {
          assert.ok(
            p.sp > 0.16 && dlp >= 0.005,
            `t=${t} ant #${a.id}: moved d3=${d3.toFixed(3)} without leg motion (sp=${p.sp}, dlp=${dlp.toFixed(4)}, st=${a.state}, sf=${a.surfacePlane})`
          );
        }
        const isGlassLat =
          (p.tp ?? -1) < 0 &&
          Math.abs(b.nz) > 0.85 &&
          Math.abs(dz) < 0.25 &&
          d3 > 0.08 &&
          Math.abs(lat) > 0.85 * d3;
        const prevSt = glassLatStreak.get(a.id) || { streak: 0, cum: 0, sign: 0 };
        let st;
        if (isGlassLat) {
          const sign = Math.sign(lat);
          st = sign === prevSt.sign
            ? { streak: prevSt.streak + 1, cum: prevSt.cum + Math.abs(lat), sign }
            : { streak: 1, cum: Math.abs(lat), sign };
        } else {
          st = { streak: 0, cum: 0, sign: 0 };
        }
        glassLatStreak.set(a.id, st);
        assert.ok(
          st.streak < 4 && st.cum < 0.85,
          `t=${t} ant #${a.id}: sustained glass lateral glide streak=${st.streak} cum=${st.cum.toFixed(3)} (d=[${dx.toFixed(3)},${dy.toFixed(3)},${dz.toFixed(3)}], lat=${lat.toFixed(3)}, f=[${b.fx.toFixed(2)},${b.fy.toFixed(2)},${b.fz.toFixed(2)}], n=[${b.nx.toFixed(2)},${b.ny.toFixed(2)},${b.nz.toFixed(2)}])`
        );
      }
      prev.set(a.id, p);
    }
  }
});

function sampleRenderedGasterMeshPoints(engine, ant) {
  const p = engine._packAnt(ant);
  const isQueen = ant.caste === CASTE.QUEEN;
  const s = isQueen ? 4.45 : 2.75;
  const b = quatToThreeBasis(p.q);
  const localToSim = (lx, ly, lz) => ({
    x: ant.x + s * (lx * b.fx + ly * b.nx + lz * b.rx),
    y: ant.y + s * (lx * b.fy + ly * b.ny + lz * b.ry),
    z: (ant.z ?? 0) + s * (lx * b.fz + ly * b.nz + lz * b.rz),
  });
  const cropFull = Math.min(1, (ant.cropCarbs || 0) + (ant.cropProtein || 0));
  const physo = 1.0 + cropFull * 0.26;
  const gRx = (isQueen ? 0.54 : 0.39) * physo;
  const gRy = (isQueen ? 0.36 : 0.25) * physo;
  const gRz = (isQueen ? 0.39 : 0.27) * physo;
  const gb = Number.isFinite(p.gb) ? p.gb : 0;
  const gy = Number.isFinite(p.gy) ? p.gy : 0;
  const rotYZ = (vx, vy, vz, ay, az) => {
    const cz = Math.cos(az);
    const sz = Math.sin(az);
    const x1 = vx * cz - vy * sz;
    const y1 = vx * sz + vy * cz;
    const z1 = vz;
    const cy = Math.cos(ay);
    const sy = Math.sin(ay);
    return [x1 * cy + z1 * sy, y1, -x1 * sy + z1 * cy];
  };
  const rings = [
    { x: 0.56, y: 0.055, ry: 0.94, rz: 0.95, fb: 0.15, name: 'T1_f' },
    { x: 0.26, y: 0.055, ry: 1.02, rz: 1.02, fb: 0.16, name: 'T1_m' },
    { x: -0.06, y: 0.04, ry: 1.01, rz: 1.01, fb: 0.16, name: 'T1_r' },
    { x: -0.42, y: -0.01, ry: 0.88, rz: 0.88, fb: 0.13, name: 'T2' },
    { x: -0.66, y: -0.048, ry: 0.71, rz: 0.71, fb: 0, name: 'T3' },
    { x: -0.84, y: -0.078, ry: 0.49, rz: 0.49, fb: 0, name: 'T4' },
    { x: -1.04, y: -0.12, ry: 0.04, rz: 0.04, fb: 0, name: 'tip' },
  ];
  const pts = [];
  for (const rg of rings) {
    for (let k = 0; k < 8; k++) {
      const th = (k / 8) * Math.PI * 2;
      let sy = Math.sin(th);
      if (rg.fb > 0 && sy < 0) sy *= 1 - rg.fb * Math.abs(sy);
      let px = rg.x * gRx;
      let py = (rg.y + sy * rg.ry) * gRy;
      let pz = Math.cos(th) * rg.rz * gRz;
      [px, py, pz] = rotYZ(px, py, pz, 0, isQueen ? -0.15 : -0.11);
      px += isQueen ? -0.39 : -0.34;
      py += isQueen ? 0.08 : 0.02;
      [px, py, pz] = rotYZ(px, py, pz, gy * 0.55, -gb * 0.55);
      px += -0.12;
      [px, py, pz] = rotYZ(px, py, pz, gy * 0.45, -gb * 0.45);
      px += -0.14;
      py += 0.06 + (isQueen ? 0.1265 : 0);
      pts.push({ ...localToSim(px, py, pz), ring: rg.name, thDeg: Math.round((th * 180) / Math.PI) });
    }
  }
  return pts;
}

function addRockEllipsoid(world, cx, cy, rx, ry) {
  for (let gy = world.mmToCellY(cy - ry - 1); gy <= world.mmToCellY(cy + ry + 1); gy++) {
    for (let gx = world.mmToCellX(cx - rx - 1); gx <= world.mmToCellX(cx + rx + 1); gx++) {
      const dx = (gx / WORLD.CELLS_PER_MM - cx) / rx;
      const dy = (gy / WORLD.CELLS_PER_MM - cy) / ry;
      if (dx * dx + dy * dy <= 1) {
        world._setCell(gx, gy, SOIL.STONE, 100, false);
      }
    }
  }
}

function assertNoGasterMeshPiercing(engine, ant, label) {
  const world = engine.world;
  const pts = sampleRenderedGasterMeshPoints(engine, ant);
  for (const pt of pts) {
    const soil = world.getSoilMM(pt.x, pt.y);
    if (soil !== SOIL.AIR) {
      assert.fail(
        `${label} ant#${ant.id}(${ant.caste === CASTE.QUEEN ? 'Q' : 'W'}): rendered gaster ${pt.ring}@${pt.thDeg}deg at (${pt.x.toFixed(2)},${pt.y.toFixed(2)}) pierced soil=${soil} (ant=${ant.x.toFixed(2)},${ant.y.toFixed(2)},${(ant.z ?? 0).toFixed(2)} sf=${ant.surfacePlane} tp=${(ant.turnProgress ?? -1).toFixed(2)} ang=${ant.angle.toFixed(2)} ga=${(ant.gasterAngle ?? ant.angle).toFixed(2)} gb=${(ant.gasterPitch ?? 0).toFixed(2)} gy=${(ant.gasterYaw ?? 0).toFixed(2)})`
      );
    }
  }
}

test('Rendered 3D gaster mesh stays clear of protruding rocks across soil, SDF fillet, and glass planes', () => {
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  const engine = new SimulationEngine({ seed: 9101 });
  engine.initNewColony(9101);
  const { world, colony, rng } = engine;
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 52, 4.4, rng, false);
  world._carveTunnelSegment(entX, entY + 28, entX + 44, entY + 28, 4.4, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 52, 15, 6.4, false);
  addRockEllipsoid(world, entX + 14, entY + 32.0, 3.8, 2.8);
  addRockEllipsoid(world, entX + 26, entY + 24.0, 3.8, 2.8);
  addRockEllipsoid(world, entX + 4.5, entY + 15.0, 3.0, 3.0);
  addRockEllipsoid(world, entX - 4.5, entY + 40.0, 3.0, 2.8);
  addRockEllipsoid(world, entX + 9.0, entY + 55.5, 4.0, 2.8);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'j1', x: entX, y: entY + 28, parentId: 'surface_entry' },
    { id: 'e1', x: entX + 42, y: entY + 28, parentId: 'j1' },
    { id: 'r1', x: royal.x, y: royal.y, parentId: 'j1' },
  ];
  colony.digTips = [];

  const queen = colony.getQueen();
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER).slice(0, 5);
  colony.ants = [queen, ...workers];

  queen.x = entX - 6;
  queen.y = world.getChamberFloorYMM(royal, queen.x) - 0.95;
  queen.z = 2.0;
  queen.angle = 0;
  queen.headAngle = 0;
  queen.gasterAngle = 0;
  queen.facingLeft = false;
  queen.surfacePlane = 0;
  queen.cropCarbs = 0.6;
  queen.cropProtein = 0.5;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 120;
  delete queen._frameSync;
  colony._setDestination(queen, entX + 8, world.getChamberFloorYMM(royal, entX + 8) - 0.95, world);

  const setupW = (wk, x, y, z, sf, ang, tx, ty) => {
    wk.x = x;
    wk.y = y;
    wk.z = z;
    wk.surfacePlane = sf;
    wk.angle = ang;
    wk.headAngle = ang;
    wk.gasterAngle = ang;
    wk.facingLeft = Math.cos(ang) < 0;
    wk.cropCarbs = 0.55;
    wk.cropProtein = 0.45;
    wk.state = ANT_STATE.PATROL;
    wk.stateTimer = 120;
    wk.greetCooldown = 999;
    wk.turnProgress = -1;
    delete wk._frameSync;
    colony._setDestination(wk, tx, ty, world);
  };
  setupW(workers[0], entX + 5, entY + 31.0, 0.0, 0, 0, entX + 40, entY + 31.0);
  setupW(workers[1], entX + 38, entY + 31.0, -3.7, 0, Math.PI, entX + 4, entY + 31.0);
  setupW(workers[2], entX + 5, entY + 28.0, 4.4, -1, 0, entX + 40, entY + 28.0);
  setupW(workers[3], entX + 2.0, entY + 24.0, 0.0, 0, -Math.PI * 0.5, entX, entY + 5);
  setupW(workers[4], entX - 1.5, entY + 8.0, -4.4, 1, Math.PI * 0.5, entX, entY + 48);

  colony.sanitizeLoadedState(world);
  for (let tick = 0; tick < 260; tick++) {
    engine.step(0.05, fixedDate);
    const live = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);
    for (let i = 0; i < live.length; i++) {
      const a = live[i];
      if (a.y > world.getSurfaceYMM(a.x) + 1.5) {
        assertNoGasterMeshPiercing(engine, a, `rock-traverse t=${tick}`);
      }
      for (let j = i + 1; j < live.length; j++) {
        assert.equal(antsOverlap(a, live[j], 0), false, `t=${tick}: overlap ${a.id} vs ${live[j].id}`);
      }
    }
  }
});

test('Rendered 3D gaster mesh stays clear during 180-degree soil and glass U-turns next to rocks', () => {
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  const engine = new SimulationEngine({ seed: 9102 });
  engine.initNewColony(9102);
  const { world, colony, rng } = engine;
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 52, 4.4, rng, false);
  world._carveTunnelSegment(entX, entY + 28, entX + 44, entY + 28, 4.4, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 52, 15, 6.4, false);
  // Clear any random natural stone inside the royal chamber cavity before adding our explicit test rock
  for (let gy = world.mmToCellY(royal.y - royal.ry); gy <= world.mmToCellY(royal.y + royal.ry); gy++) {
    for (let gx = world.mmToCellX(royal.x - royal.rx); gx <= world.mmToCellX(royal.x + royal.rx); gx++) {
      const dx = (gx / WORLD.CELLS_PER_MM - royal.x) / royal.rx;
      const dy = (gy / WORLD.CELLS_PER_MM - royal.y) / royal.ry;
      if (dx * dx + dy * dy <= 0.92 && world.soilType[gy * WORLD.GRID_W + gx] === SOIL.STONE) {
        world._setCell(gx, gy, SOIL.AIR, 0, false);
      }
    }
  }
  addRockEllipsoid(world, entX + 12, entY + 32.0, 2.0, 3.0);
  addRockEllipsoid(world, entX + 22, entY + 24.0, 2.2, 2.8);
  addRockEllipsoid(world, entX + 32, entY + 31.8, 3.5, 2.8);
  addRockEllipsoid(world, entX + 8.5, entY + 55.2, 3.5, 2.6);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'j1', x: entX, y: entY + 28, parentId: 'surface_entry' },
    { id: 'r1', x: royal.x, y: royal.y, parentId: 'j1' },
  ];
  colony.digTips = [];

  const queen = colony.getQueen();
  const [wSoil, wGlass] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  colony.ants = [queen, wSoil, wGlass];

  queen.x = entX + 2.5;
  queen.y = world.getChamberFloorYMM(royal, queen.x) - 0.95;
  queen.z = 1.5;
  queen.angle = 0;
  queen.headAngle = 0;
  queen.gasterAngle = 0;
  queen.facingLeft = false;
  queen.surfacePlane = 0;
  queen.cropCarbs = 0.6;
  queen.cropProtein = 0.5;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 120;
  queen.turnProgress = -1;
  delete queen._frameSync;
  colony._setDestination(queen, entX - 10, world.getChamberFloorYMM(royal, entX - 10) - 0.95, world);

  wSoil.x = entX + 16.5;
  wSoil.y = entY + 29.0;
  wSoil.z = 0.5;
  wSoil.angle = 0;
  wSoil.headAngle = 0;
  wSoil.gasterAngle = 0;
  wSoil.facingLeft = false;
  wSoil.surfacePlane = 0;
  wSoil.cropCarbs = 0.6;
  wSoil.cropProtein = 0.5;
  wSoil.state = ANT_STATE.PATROL;
  wSoil.stateTimer = 120;
  wSoil.greetCooldown = 999;
  wSoil.turnProgress = -1;
  delete wSoil._frameSync;
  colony._setDestination(wSoil, entX + 4, entY + 29.0, world);

  wGlass.x = entX + 20.0;
  wGlass.y = entY + 28.0;
  wGlass.z = 4.4;
  wGlass.angle = 0;
  wGlass.headAngle = 0;
  wGlass.gasterAngle = 0;
  wGlass.facingLeft = false;
  wGlass.surfacePlane = -1;
  wGlass.surfaceHoldTimer = 1.5;
  wGlass.cropCarbs = 0.6;
  wGlass.cropProtein = 0.5;
  wGlass.state = ANT_STATE.PATROL;
  wGlass.stateTimer = 120;
  wGlass.greetCooldown = 999;
  wGlass.turnProgress = -1;
  delete wGlass._frameSync;
  colony._setDestination(wGlass, entX + 4, entY + 28.0, world);

  colony.sanitizeLoadedState(world);
  let sawTurn = false;
  for (let tick = 0; tick < 160; tick++) {
    engine.step(0.05, fixedDate);
    for (const a of colony.ants) {
      if ((a.turnProgress ?? -1) >= 0) sawTurn = true;
      if (a.y > world.getSurfaceYMM(a.x) + 1.5) {
        assertNoGasterMeshPiercing(engine, a, `rock-uturn t=${tick}`);
      }
    }
  }
  assert.ok(sawTurn, 'expected at least one 180-degree pivot turn next to protruding rocks');
});

test('Worker climbing over 90-degree entrance-lip discontinuity keeps gaster mesh clear of soil', () => {
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  const engine = new SimulationEngine({ seed: 9103 });
  engine.initNewColony(9103);
  const { world, colony, rng } = engine;
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.4, rng, false);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'mid', x: entX, y: entY + 18, parentId: 'surface_entry' },
  ];
  colony.digTips = [];
  const w = colony.ants.find((a) => a.caste === CASTE.WORKER);
  colony.ants = [w];
  w.x = entX + 2.4;
  w.y = entY + 16.0;
  w.z = -3.9;
  w.surfacePlane = 0;
  w.angle = -Math.PI * 0.5;
  w.headAngle = -Math.PI * 0.5;
  w.gasterAngle = -Math.PI * 0.5;
  w.facingLeft = false;
  w.cropCarbs = 0.6;
  w.cropProtein = 0.5;
  w.state = ANT_STATE.CARRY_SPOIL;
  w.carrying = CARRY.SOIL;
  w.stateTimer = 120;
  w.turnProgress = -1;
  delete w._frameSync;
  colony._setDestination(w, entX + 20, world.getSurfaceYMM(entX + 20) - 0.8, world);

  colony.sanitizeLoadedState(world);
  let reachedSurface = false;
  for (let tick = 0; tick < 240; tick++) {
    engine.step(0.05, fixedDate);
    assertNoGasterMeshPiercing(engine, w, `entrance-lip t=${tick}`);
    if (w.x > entX + 8 && w.y <= world.getSurfaceYMM(w.x) + 1.0) {
      reachedSurface = true;
    }
  }
  assert.ok(reachedSurface, `expected worker to crest entrance lip onto surface, ended at (${w.x.toFixed(1)},${w.y.toFixed(1)})`);
});

test('Crowded rock-intruded tunnel preserves 0 gaster piercings, 0 overlaps, 0 frozen legs, and sanitizeLoadedState recovery', () => {
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  const engine = new SimulationEngine({ seed: 9104 });
  engine.initNewColony(9104);
  const { world, colony, rng } = engine;
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 42, 4.4, rng, false);
  world._carveTunnelSegment(entX - 18, entY + 30, entX + 28, entY + 30, 4.4, rng, false);
  addRockEllipsoid(world, entX + 10, entY + 33.8, 3.2, 2.5);
  addRockEllipsoid(world, entX - 8, entY + 26.2, 3.0, 2.4);
  addRockEllipsoid(world, entX + 4.4, entY + 18.0, 2.6, 2.6);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'j1', x: entX, y: entY + 30, parentId: 'surface_entry' },
    { id: 'l1', x: entX - 16, y: entY + 30, parentId: 'j1' },
    { id: 'r1', x: entX + 24, y: entY + 30, parentId: 'j1' },
  ];
  colony.digTips = [];

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER).slice(0, 6);
  colony.ants = workers;
  workers.forEach((w, idx) => {
    delete w._frameSync;
    const goRight = idx % 2 === 0;
    w.x = goRight ? entX - 14 + idx * 2.5 : entX + 20 - idx * 2.0;
    w.y = entY + 29.5 + (idx % 3 - 1) * 0.6;
    w.z = idx % 3 === 0 ? -3.8 : idx % 3 === 1 ? 0.0 : 3.8;
    w.surfacePlane = 0;
    w.angle = goRight ? 0 : Math.PI;
    w.headAngle = w.angle;
    w.gasterAngle = w.angle;
    w.facingLeft = !goRight;
    w.cropCarbs = 0.5;
    w.cropProtein = 0.4;
    w.state = ANT_STATE.PATROL;
    w.stateTimer = 120;
    w.greetCooldown = 999;
    w.turnProgress = -1;
    colony._setDestination(w, goRight ? entX + 24 : entX - 16, entY + 30, world);
  });

  // Deliberately aim worker 0's gaster into the rock to verify sanitizeLoadedState recovers it
  workers[0].x = entX + 7.5;
  workers[0].y = entY + 32.0;
  workers[0].z = 0;
  workers[0].angle = 0;
  workers[0].gasterAngle = -0.6;

  colony.sanitizeLoadedState(world);
  for (const w of workers) {
    assertNoGasterMeshPiercing(engine, w, 'post-sanitize');
  }

  let prev = new Map(workers.map((w) => [w.id, engine._packAnt(w)]));
  const glassLatStreak = new Map();
  for (let tick = 0; tick < 180; tick++) {
    engine.step(0.05, fixedDate);
    for (let i = 0; i < workers.length; i++) {
      const a = workers[i];
      if (a.state === ANT_STATE.DEAD) continue;
      if (a.y > world.getSurfaceYMM(a.x) + 1.5) {
        assertNoGasterMeshPiercing(engine, a, `crowded t=${tick}`);
      }
      for (let j = i + 1; j < workers.length; j++) {
        assert.equal(antsOverlap(a, workers[j], 0), false, `t=${tick}: overlap ${a.id} vs ${workers[j].id}`);
      }
      const p = engine._packAnt(a);
      const pr = prev.get(a.id);
      if (pr) {
        const dx = p.x - pr.x;
        const dy = p.y - pr.y;
        const dz = (p.z ?? 0) - (pr.z ?? 0);
        const d3 = Math.hypot(dx, dy, dz);
        const dlp = Math.abs(p.lp - pr.lp);
        const b = quatToThreeBasis(p.q);
        const lat = dx * b.rx + dy * b.ry + dz * b.rz;
        if (d3 > 0.04 && (p.tp ?? -1) < 0) {
          assert.ok(
            p.sp > 0.16 && dlp >= 0.005,
            `t=${tick} ant #${a.id}: moved d3=${d3.toFixed(3)} without leg motion (sp=${p.sp}, dlp=${dlp.toFixed(4)})`
          );
        }
        const isGlassLat =
          (p.tp ?? -1) < 0 &&
          Math.abs(b.nz) > 0.85 &&
          Math.abs(dz) < 0.25 &&
          d3 > 0.08 &&
          Math.abs(lat) > 0.85 * d3;
        const prevSt = glassLatStreak.get(a.id) || { streak: 0, cum: 0, sign: 0 };
        const st = isGlassLat
          ? Math.sign(lat) === prevSt.sign
            ? { streak: prevSt.streak + 1, cum: prevSt.cum + Math.abs(lat), sign: prevSt.sign }
            : { streak: 1, cum: Math.abs(lat), sign: Math.sign(lat) }
          : { streak: 0, cum: 0, sign: 0 };
        glassLatStreak.set(a.id, st);
        assert.ok(
          st.streak < 4 && st.cum < 0.85,
          `t=${tick} ant #${a.id}: sustained glass lateral glide streak=${st.streak} cum=${st.cum.toFixed(3)}`
        );
      }
      prev.set(a.id, p);
    }
  }
});
