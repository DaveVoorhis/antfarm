import test from 'node:test';
import assert from 'node:assert/strict';
import { BROOD_STAGE, CASTE, FOOD_TYPE, ANT_STATE, CARRY, SOIL } from '../src/config.mjs';
import { Mulberry32 } from '../src/sim/prng.mjs';
import { World } from '../src/sim/world.mjs';
import { Colony } from '../src/sim/colony.mjs';
import { SimulationEngine } from '../src/sim/engine.mjs';
import { PersistenceManager } from '../src/persistence.mjs';
import { BIO, DAY_SEC, thermalScale } from '../src/sim/biology.mjs';
import {
  getAntBodySpheres,
  getAntMouthPos,
  getFoodBounds,
  antsOverlap,
  antOverlapsObject,
  foodPiecesOverlap,
  collectSolidObjects,
  evaluateFoodStability,
  settleFoodGrainOnPile,
  resolvePhysicalCollisions,
} from '../src/sim/collision.mjs';
import { getFoodDimensionsMM, getFoodMassScale, getFoodVisualVariant, FOOD_REST_OFFSET_MM } from '../public/js/food-visuals.js';

function makeStarter(seed = 12345) {
  const rng = new Mulberry32(seed);
  const world = new World();
  world.generateInitialTerrain(rng);
  const colony = new Colony();
  colony.initStarterColony(world, rng, 1_700_000_000_000);
  return { rng, world, colony };
}

test('Starter colony places queen and 14 workers on top of virgin unbroken soil', () => {
  const { world, colony } = makeStarter(1010);
  const summary = colony.getSummary(world);
  assert.equal(summary.queenAlive, true);
  assert.equal(summary.workers, 14);
  assert.equal(colony.brood.length, 0);
  assert.equal(colony.food.length, 0);
  assert.equal(world.chambers.length, 0);
  assert.equal(world.getSubterraneanOpenCells(), 0);

  for (const ant of colony.ants) {
    const surf = world.getSurfaceYMM(ant.x);
    assert.ok(Math.abs(ant.y - (surf - 0.8)) < 0.2, `ant ${ant.id} should start on top surface`);
  }
});

test('Founding workers break ground, dig shaft from scratch, carve royal chamber, and shelter the queen', () => {
  const { rng, world, colony } = makeStarter(2025);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  let queenWentUnderground = false;
  let openAt60s = null;
  let firstChamberSec = null;

  // Step up to 72000 ticks at 0.5s = 10 hours of strict 1:1 mandible-pellet founding excavation
  for (let i = 1; i <= 72000; i++) {
    const simSec = i * 0.5;
    colony.step(world, 0.5, rng, env, 1_700_000_000_000 + i * 500);
    if (simSec === 60) {
      openAt60s = world.getSubterraneanOpenCells();
    }
    if (firstChamberSec === null && world.chambers.length >= 1) {
      firstChamberSec = simSec;
    }
    const queen = colony.getQueen();
    if (queen && queen.y > world.getNaturalSurfaceYMM(queen.x) + 12) {
      queenWentUnderground = true;
    }
    if (world.chambers.length >= 1 && queenWentUnderground) break;
  }

  assert.ok(openAt60s !== null && openAt60s > 0 && openAt60s <= 30, `expected realistic small starter dimple at 60s (1..30 cells), got ${openAt60s}`);
  assert.ok(firstChamberSec !== null && firstChamberSec >= 10800, `expected royal chamber to take >= 10800s (3 hr), got ${firstChamberSec}`);
  assert.ok(colony.stats.pelletsExcavated > 1000, `expected >1000 mandible-sized pellets for founding burrow, got ${colony.stats.pelletsExcavated}`);
  assert.ok(world.getSubterraneanOpenCells() > 1500, `expected carved shaft & chamber space, got ${world.getSubterraneanOpenCells()}`);
  assert.ok(world.chambers.length >= 1, 'workers should finish excavating at least their founding royal chamber');
  assert.ok(queenWentUnderground, 'queen should descend underground into the newly dug burrow for shelter');
});

test('Unfed colony realistically starves over days, queen outlives workers, and corpses appear', () => {
  const { rng, world, colony } = makeStarter(777);
  colony.food = [];
  world.moisture.fill(0.75);
  const env = { light: 0.7, phase: 'day', tempC: 21.5 };

  const initialWorkers = colony.getSummary(world).workers;
  assert.equal(initialWorkers, 14);

  // Day 1: everyone is still alive
  for (let i = 0; i < 24; i++) {
    colony.step(world, 3600, rng, env, 1_700_000_000_000 + i * 3600_000);
  }
  assert.equal(colony.getSummary(world).queenAlive, true);
  assert.ok(colony.getSummary(world).workers >= initialWorkers - 2);

  // Advance to Day 16 — keep hydration high so pure starvation (not surface dehydration during 1h steps) drives deaths
  let queenAliveAfterHalfWorkersDied = false;
  for (let h = 24; h < 16 * 24; h++) {
    for (const a of colony.ants) a.hydration = 0.9;
    colony.step(world, 1800, rng, env, 1_700_000_000_000 + h * 3600_000);
    for (const a of colony.ants) a.hydration = 0.9;
    colony.step(world, 1800, rng, env, 1_700_000_000_000 + h * 3600_000 + 1800_000);
    const s = colony.getSummary(world);
    if (s.workers < initialWorkers * 0.5 && s.queenAlive) {
      queenAliveAfterHalfWorkersDied = true;
    }
  }
  const day16 = colony.getSummary(world);
  assert.ok(day16.stats.starvationDeaths >= 6, `expected starvation deaths, got ${day16.stats.starvationDeaths}`);
  assert.ok(queenAliveAfterHalfWorkersDied, 'queen should outlive majority of workers via higher reserves & priority feeding');

  // Advance past Day 70 — completely unfed colony goes extinct
  for (let h = 16 * 24; h < 75 * 24; h++) {
    for (const a of colony.ants) a.hydration = 0.9;
    colony.step(world, 3600, rng, env, 1_700_000_000_000 + h * 3600_000);
    if (colony.ants.length === 0) break;
  }
  assert.equal(colony.getSummary(world).extinct, true, 'completely unfed colony should eventually die out');
});

test('Well-fed colony in excavated royal chamber lays eggs and matures brood into callow workers', () => {
  const { rng, world, colony } = makeStarter(555);
  // Carve an established royal chamber and move queen & starter brood inside
  const royal = world.carveChamber('royal', 160, 114, 15, 6.2, false);
  world.shaftNodes.push({ id: `node_${royal.id}`, x: royal.x, y: royal.y, parentId: 'surface_entry' });
  world.moisture.fill(0.72);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };

  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = royal.floorY - 2.2;
  colony.brood.push({
    id: 1,
    stage: BROOD_STAGE.PUPA,
    x: royal.x + 5,
    y: royal.floorY - 1.5,
    progress: 0.5,
    nutrition: 1.0,
    drySec: 0,
    carriedBy: null,
  });

  for (const a of colony.ants) {
    a.energy = 0.95;
    a.cropCarbs = 0.8;
    a.cropProtein = 0.8;
    a.hydration = 0.95;
  }
  const initialHatched = colony.stats.totalWorkersHatched;
  const initialEggs = colony.stats.totalEggsLaid;

  for (let step = 0; step < 12 * 24; step++) {
    if (step % 12 === 0) {
      colony.addFood(world, FOOD_TYPE.SEEDS, 125, rng);
      colony.addFood(world, FOOD_TYPE.PROTEIN, 195, rng);
      for (const a of colony.ants) {
        a.energy = Math.max(a.energy, 0.82);
        a.cropProtein = Math.max(a.cropProtein, 0.55);
        a.hydration = Math.max(a.hydration, 0.85);
      }
    }
    colony.step(world, 3600, rng, env);
  }

  assert.ok(colony.stats.totalWorkersHatched > initialHatched, 'pupae should mature into new workers');
  assert.ok(colony.stats.totalEggsLaid > initialEggs, 'well-fed sheltered queen should lay new eggs');
});

test('Foragers harvest dropped food and lay trail pheromones back toward founding spot', () => {
  const { rng, world, colony } = makeStarter(888);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const dropX = world.entranceX + 18;
  colony.addFood(world, FOOD_TYPE.SEEDS, dropX, rng);

  const forager = colony.ants.find((a) => a.caste === CASTE.WORKER && a.state === ANT_STATE.FORAGE);
  assert.ok(forager);
  forager.x = dropX - 1;
  forager.y = world.getSurfaceYMM(dropX - 1) - 0.8;
  forager.stateTimer = 20;

  for (let i = 0; i < 400; i++) {
    colony.step(world, 0.25, rng, env);
  }

  let maxTrail = 0;
  for (let i = 0; i < world.pheromoneTrail.length; i++) {
    if (world.pheromoneTrail[i] > maxTrail) maxTrail = world.pheromoneTrail[i];
  }
  assert.ok(maxTrail > 0.05, `expected trail pheromone to be laid by returning forager, max=${maxTrail}`);
});

test('Necrophoresis picks up aged corpses and moves them toward surface midden', () => {
  const { rng, world, colony } = makeStarter(321);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };

  const cx = world.entranceX + 24;
  const cy = world.getSurfaceYMM(cx) - 0.6;
  colony.corpses.push({
    id: 999,
    caste: CASTE.WORKER,
    x: cx,
    y: cy,
    angle: 0,
    deadSec: BIO.NECROMONE_ONSET_SEC + 60,
    onMidden: false,
    carriedBy: null,
  });

  const undertaker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  undertaker.x = cx - 1;
  undertaker.y = cy;
  undertaker.state = ANT_STATE.NECROPHORESIS;
  undertaker.carrying = 0;
  undertaker.stateTimer = 60;

  for (let i = 0; i < 200; i++) {
    colony.step(world, 0.25, rng, env);
  }
  const corpse = colony.corpses.find((c) => c.id === 999);
  assert.ok(corpse, 'corpse should still exist');
  assert.ok(corpse.onMidden || corpse.carriedBy === undertaker.id || Math.abs(corpse.x - cx) > 5, 'corpse should be picked up and moved toward midden');
});

function angleDiffRad(a, b) {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

test('Articulated head, thorax, and gaster respect joint limits, flex smoothly without spinning, and never pierce solid soil', () => {
  const { rng, world, colony } = makeStarter(4040);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  let maxNeckFlex = 0;
  let maxWaistFlex = 0;
  let queenTurnTotal = 0;
  let spinViolations = 0;
  let centerViolations = 0;
  let headViolations = 0;
  let gasterViolations = 0;
  let instantReversals = 0;
  let sawPivotTurn = false;
  const prevAngles = new Map(colony.ants.map((a) => [a.id, a.angle]));
  const prevTurning = new Map(colony.ants.map((a) => [a.id, a.turnProgress >= 0]));
  const prevSurfacePos = new Map();
  const prevSurfaceVx = new Map();
  const lastLargeTurnTime = new Map();
  const workerUndergroundTurn = new Map();

  for (let i = 0; i < 2400; i++) {
    const simSec = i * 0.25;
    colony.step(world, 0.25, rng, env, 1_700_000_000_000 + i * 250);
    for (const ant of colony.ants) {
      // Every angle must stay wrapped cleanly within [-PI, PI] (zero wind-up)
      assert.ok(Math.abs(ant.angle) <= Math.PI + 0.01, `angle out of range: ${ant.angle}`);
      assert.ok(Math.abs(ant.headAngle) <= Math.PI + 0.01, `headAngle out of range: ${ant.headAngle}`);
      assert.ok(Math.abs(ant.gasterAngle) <= Math.PI + 0.01, `gasterAngle out of range: ${ant.gasterAngle}`);

      if (ant.turnProgress > 0 && ant.turnProgress < 1) {
        sawPivotTurn = true;
      }

      const prevA = prevAngles.get(ant.id);
      const isUnderground = ant.y > world.getSurfaceYMM(ant.x) + 1.5;
      if (!isUnderground) {
        const isTurningNow = ant.turnProgress >= 0 || Boolean(prevTurning.get(ant.id));
        const prevPos = prevSurfacePos.get(ant.id);
        if (prevPos !== undefined) {
          const vx = (ant.x - prevPos.x) / 0.25;
          const prevVx = prevSurfaceVx.get(ant.id);
          if (
            !isTurningNow &&
            prevVx !== undefined &&
            ((prevVx > 2.0 && vx < -2.0) || (prevVx < -2.0 && vx > 2.0))
          ) {
            instantReversals++;
          }
          prevSurfaceVx.set(ant.id, vx);
        }
        prevSurfacePos.set(ant.id, { x: ant.x, y: ant.y });
      } else {
        prevSurfacePos.delete(ant.id);
        prevSurfaceVx.delete(ant.id);
      }
      prevTurning.set(ant.id, ant.turnProgress >= 0);

      if (prevA !== undefined) {
        const dA = Math.abs(angleDiffRad(prevA, ant.angle));
        if (isUnderground && dA > 1.2) {
          const lastT = lastLargeTurnTime.get(ant.id);
          if (lastT !== undefined && simSec - lastT < 1.0) {
            spinViolations++;
          }
          lastLargeTurnTime.set(ant.id, simSec);
        }
        if (isUnderground) {
          if (ant.caste === CASTE.QUEEN) queenTurnTotal += dA;
          else workerUndergroundTurn.set(ant.id, (workerUndergroundTurn.get(ant.id) || 0) + dA);
        }
      }
      prevAngles.set(ant.id, ant.angle);

      if (i % 10 === 0) {
        const neckFlex = Math.abs(angleDiffRad(ant.angle, ant.headAngle));
        const waistFlex = Math.abs(angleDiffRad(ant.angle, ant.gasterAngle));
        if (neckFlex > maxNeckFlex) maxNeckFlex = neckFlex;
        if (waistFlex > maxWaistFlex) maxWaistFlex = waistFlex;

        assert.ok(neckFlex <= 0.65, `neck flex exceeded limit: ${neckFlex}`);
        assert.ok(waistFlex <= 0.80, `waist flex exceeded limit: ${waistFlex}`);

        const pts = colony.getAntSegmentPoints(ant);
        if (world.isSolidMM(ant.x, ant.y)) centerViolations++;
        if (world.isSolidMM(pts.headX, pts.headY)) headViolations++;
        if (world.isSolidMM(pts.gasterX, pts.gasterY)) gasterViolations++;
      }
    }
  }

  let maxWorkerTurnTotal = 0;
  for (const t of workerUndergroundTurn.values()) {
    if (t > maxWorkerTurnTotal) maxWorkerTurnTotal = t;
  }

  assert.equal(instantReversals, 0, `expected 0 instantaneous surface reversals, got ${instantReversals}`);
  assert.ok(sawPivotTurn, 'expected at least one multi-tick continuous pivot turn (0 < turnProgress < 1)');
  assert.equal(centerViolations, 0, `expected 0 center soil penetrations, got ${centerViolations}`);
  assert.equal(headViolations, 0, `expected 0 head soil penetrations, got ${headViolations}`);
  assert.equal(gasterViolations, 0, `expected 0 gaster soil penetrations, got ${gasterViolations}`);
  assert.equal(spinViolations, 0, `expected 0 consecutive large underground turns within 1.0s, got ${spinViolations}`);
  assert.ok(queenTurnTotal < 40, `expected calm queen without underground spinning, totalTurn=${queenTurnTotal}`);
  assert.ok(maxWorkerTurnTotal < 150, `expected bounded worker underground turning, maxWorkerTurnTotal=${maxWorkerTurnTotal}`);
  assert.ok(colony.stats.pelletsExcavated > 25, `expected active excavation instead of stalling, dug=${colony.stats.pelletsExcavated}`);
  assert.ok(maxNeckFlex > 0.05, `expected head joint to actively flex, max=${maxNeckFlex}`);
  assert.ok(maxWaistFlex > 0.05, `expected waist joint to actively flex, max=${maxWaistFlex}`);
});

test('Bare-sand water soaks in within ~35s; water dish refills cleanly and hydrates thirsty workers', () => {
  const { rng, world, colony } = makeStarter(6060);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const dropX = 220;
  const checkY = world.getSurfaceYMM(dropX) + 4;
  const moistureBefore = world.getMoistureMM(dropX, checkY);

  // Bare-sand water drop creates a temporary puddle that soaks into soil moisture
  const created = colony.addFood(world, FOOD_TYPE.WATER, dropX, rng);
  assert.equal(created.length, 1);
  for (let i = 0; i < 140; i++) {
    colony.step(world, 0.25, rng, env);
  }
  assert.equal(
    colony.food.filter((f) => f.type === FOOD_TYPE.WATER).length,
    0,
    'bare-sand water droplet should soak in completely within ~35s'
  );
  assert.ok(
    world.getMoistureMM(dropX, checkY) > moistureBefore + 0.08,
    'bare-sand water drop should raise soil moisture beneath it'
  );

  // Refilling on the water dish restores level to 1.0 without spawning a bare-sand bubble
  world.waterDish.level = 0.2;
  const dishRes = colony.addFood(world, FOOD_TYPE.WATER, world.waterDish.x, rng);
  assert.equal(dishRes.length, 0);
  assert.equal(world.waterDish.level, 1.0);
  assert.equal(colony.food.filter((f) => f.type === FOOD_TYPE.WATER).length, 0);

  // Thirsty surface worker walks to dish rim and drinks
  const worker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  worker.state = ANT_STATE.FORAGE;
  worker.hydration = 0.3;
  worker.x = world.waterDish.x + 22;
  worker.y = world.getSurfaceYMM(worker.x) - 0.8;
  worker.stateTimer = 40;
  const levelBefore = world.waterDish.level;
  for (let i = 0; i < 160; i++) {
    colony.step(world, 0.25, rng, env);
    if (worker.hydration > 0.55) break;
  }
  assert.ok(worker.hydration > 0.55, `expected thirsty worker to drink from dish, hydration=${worker.hydration}`);
  assert.ok(world.waterDish.level < levelBefore, 'drinking should lower dish water level slightly');
});

test('Excavating workers always stand adjacent to solid soil, never digging in empty mid-tunnel air', () => {
  const { rng, world, colony } = makeStarter(7070);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  let digSamples = 0;
  let midAirDigs = 0;

  for (let i = 0; i < 2000; i++) {
    colony.step(world, 0.25, rng, env);
    for (const ant of colony.ants) {
      if (ant.state !== ANT_STATE.EXCAVATE_DIG) continue;
      digSamples++;
      let nearSolid = false;
      for (let oy = -4.2; oy <= 4.2 && !nearSolid; oy += 0.7) {
        for (let ox = -4.2; ox <= 4.2; ox += 0.7) {
          if (Math.hypot(ox, oy) <= 4.2 && world.isSolidMM(ant.x + ox, ant.y + oy)) {
            nearSolid = true;
            break;
          }
        }
      }
      if (!nearSolid) midAirDigs++;
    }
  }

  assert.ok(digSamples > 50, `expected plenty of EXCAVATE_DIG samples, got ${digSamples}`);
  assert.equal(midAirDigs, 0, `expected 0 mid-tunnel air digs, got ${midAirDigs} out of ${digSamples}`);
});

test('Opposing streams of workers pass each other cleanly inside a vertical shaft', () => {
  const { rng, world, colony } = makeStarter(8080);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);

  // Carve an 8mm-wide vertical shaft (~4.0mm radius) with nodes from surface to bottom
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.0, rng, true);
  world.recomputeSurfaceProfile();
  world.recountOpenCells();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'mid_1', x: entX, y: entY + 15, parentId: 'surface_entry' },
    { id: 'mid_2', x: entX, y: entY + 30, parentId: 'mid_1' },
    { id: 'bottom', x: entX, y: entY + 44, parentId: 'mid_2' },
  ];
  colony.digTips = [];

  // Place 3 workers ascending from near bottom and 3 descending from near top
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const climbers = workers.slice(0, 3);
  const descenders = workers.slice(3, 6);
  for (let i = 0; i < climbers.length; i++) {
    const w = climbers[i];
    w.x = entX + (i - 1) * 0.4;
    w.y = entY + 38 + i * 2;
    w.angle = -Math.PI * 0.5;
    w.state = ANT_STATE.CARRY_SPOIL;
    w.carrying = 1;
    w.stateTimer = 120;
    colony._setDestination(w, entX + 16, world.getSurfaceYMM(entX + 16) - 0.8, world);
  }
  for (let i = 0; i < descenders.length; i++) {
    const w = descenders[i];
    w.x = entX + (i - 1) * 0.4;
    w.y = entY + 7 + i * 2;
    w.angle = Math.PI * 0.5;
    w.state = ANT_STATE.REST;
    w.carrying = 0;
    w.stateTimer = 120;
    colony._setDestination(w, entX, entY + 43, world);
  }

  for (let i = 0; i < 160; i++) {
    colony.step(world, 0.25, rng, env);
  }

  const climbedUp = climbers.filter((w) => w.y < entY + 12).length;
  const descendedDown = descenders.filter((w) => w.y > entY + 30).length;
  assert.ok(climbedUp >= 2, `expected climbers to pass upward smoothly, got ${climbedUp}/3`);
  assert.ok(descendedDown >= 2, `expected descenders to pass downward smoothly, got ${descendedDown}/3`);
});

test('Pivot turns assign turnDir and pack td/tf/tt cleanly via SimulationEngine._packAnt', () => {
  const { rng, world, colony } = makeStarter(9090);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const engine = new SimulationEngine({ seed: 9090 });

  // Normal walking ant packs tp = -1 without td/tf/tt
  const walker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  const normalPacked = engine._packAnt(walker);
  assert.equal(normalPacked.tp, -1);
  assert.equal('td' in normalPacked, false);
  assert.equal('tf' in normalPacked, false);
  assert.equal('tt' in normalPacked, false);

  let sawPackedPivot = false;
  for (let i = 0; i < 1200; i++) {
    colony.step(world, 0.25, rng, env);
    for (const ant of colony.ants) {
      if (ant.turnProgress >= 0) {
        assert.ok(ant.turnDir === -1 || ant.turnDir === 1, `unexpected turnDir: ${ant.turnDir}`);
        const p = engine._packAnt(ant);
        assert.ok(p.tp >= 0 && p.tp <= 1);
        assert.ok(p.td === -1 || p.td === 1);
        assert.equal(typeof p.tf, 'number');
        assert.equal(typeof p.tt, 'number');
        sawPackedPivot = true;
      }
    }
    if (sawPackedPivot) break;
  }
  assert.ok(sawPackedPivot, 'expected at least one pivot turn packed with td/tf/tt');
});

test('3D cavity depth z bounds, passing separation, tap startle, and red-vs-white light response', () => {
  const { rng, world, colony } = makeStarter(1122);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const engine = new SimulationEngine({ seed: 1122 });

  // Carve an entrance shaft so two opposing workers meet underground
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, true);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'mid', x: entX, y: entY + 18, parentId: 'surface_entry' },
    { id: 'bot', x: entX, y: entY + 32, parentId: 'mid' },
  ];
  colony.digTips = [];

  const [wA, wB] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  wA.x = entX; wA.y = entY + 14; wA.z = 0; wA.angle = Math.PI * 0.5;
  wA.state = ANT_STATE.REST; wA.stateTimer = 60;
  colony._setDestination(wA, entX, entY + 30, world);

  wB.x = entX; wB.y = entY + 18; wB.z = 0; wB.angle = -Math.PI * 0.5;
  wB.state = ANT_STATE.CARRY_SPOIL; wB.carrying = 1; wB.stateTimer = 60;
  colony._setDestination(wB, entX + 14, world.getSurfaceYMM(entX + 14) - 0.8, world);

  for (let i = 0; i < 16; i++) {
    colony.step(world, 0.25, rng, env);
  }
  assert.ok(Math.abs(wA.z - wB.z) > 0.5, `expected passing workers to separate in Z depth, zA=${wA.z}, zB=${wB.z}`);
  for (const a of colony.ants) {
    assert.ok(a.z >= -4.5 && a.z <= 4.5, `ant z out of bounds: ${a.z}`);
    const p = engine._packAnt(a);
    assert.equal(typeof p.z, 'number');
  }

  // Glass tap stimulus startles nearby ants & packs al: 1
  const affected = colony.applyStimulus(world, { type: 'tap', x: wA.x, y: wA.y }, rng, env);
  assert.ok(affected >= 1);
  assert.ok(wA.alarmTimer > 0);
  assert.equal(engine._packAnt(wA).al, 1);

  // Light stimulus: red light does NOT startle underground ants; bright white 'on' from 'off' does
  for (const a of colony.ants) a.alarmTimer = 0;
  assert.equal(colony.applyStimulus(world, { type: 'light', mode: 'off' }, rng, env), 0);
  assert.equal(colony.applyStimulus(world, { type: 'light', mode: 'red' }, rng, env), 0);
  const brightCount = colony.applyStimulus(world, { type: 'light', mode: 'on' }, rng, env);
  assert.ok(brightCount >= 1, 'switching from red to bright white light should briefly startle underground ants');
});

test('Rock-blocked shaft nodes are repaired and trapped workers escape without looping', () => {
  const { rng, world, colony } = makeStarter(3344);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);

  // Carve vertical shaft + royal chamber + lower bypass tunnel
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 42, 4.0, rng, true);
  world._carveTunnelSegment(entX, entY + 26, entX + 28, entY + 26, 4.0, rng, true);
  world._carveTunnelSegment(entX, entY + 42, entX + 22, entY + 42, 4.0, rng, true);
  world._carveTunnelSegment(entX + 22, entY + 42, entX + 28, entY + 26, 4.0, rng, true);
  world.recomputeSurfaceProfile();

  // Put a rock between (entX+10..20, entY+29..36)
  for (let gy = world.mmToCellY(entY + 29); gy <= world.mmToCellY(entY + 36); gy++) {
    for (let gx = world.mmToCellX(entX + 10); gx <= world.mmToCellX(entX + 20); gx++) {
      world._setCell(gx, gy, SOIL.STONE, 100, false);
    }
  }

  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'shaft_mid', x: entX, y: entY + 26, parentId: 'surface_entry' },
    { id: 'shaft_bot', x: entX, y: entY + 42, parentId: 'shaft_mid' },
    { id: 'right_top', x: entX + 28, y: entY + 26, parentId: 'shaft_mid' },
    { id: 'rock_bad', x: entX + 15, y: entY + 32, parentId: 'right_top' },
  ];
  colony.digTips = [];

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER).slice(0, 4);
  for (const w of workers) {
    w.x = entX + 15;
    w.y = entY + 42;
    w.state = ANT_STATE.FORAGE;
    w.stateTimer = 80;
    w.waypointIds = ['rock_bad', 'right_top', 'shaft_mid', 'surface_entry'];
    w.targetX = entX;
    w.targetY = entY - 0.8;
  }

  colony.sanitizeLoadedState(world);
  assert.equal(world.shaftNodes.some((n) => world.isSolidMM(n.x, n.y)), false, 'no solid-rock nodes should remain');

  for (let i = 0; i < 200; i++) {
    colony.step(world, 0.1, rng, env);
  }
  const escaped = workers.filter((w) => Math.hypot(w.x - (entX + 15), w.y - (entY + 42)) > 8).length;
  assert.ok(escaped >= 3, `expected workers to escape from under the rock, escaped=${escaped}/4`);
});

test('Tilted floating queen settles onto chamber floor and levels out with zero soil penetrations', () => {
  const { rng, world, colony } = makeStarter(5566);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 30, 4.0, rng, false);
  const royal = world.carveChamber('royal', entX + 20, entY + 32, 14, 6.2, false);
  world._carveTunnelSegment(entX, entY + 30, royal.x - 10, royal.y, 3.8, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  // Add a small protruding rock near one edge of the chamber floor
  for (let gy = world.mmToCellY(royal.y + 1); gy <= world.mmToCellY(royal.y + 4); gy++) {
    for (let gx = world.mmToCellX(royal.x - 11); gx <= world.mmToCellX(royal.x - 8); gx++) {
      world._setCell(gx, gy, SOIL.STONE, 100, false);
    }
  }
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const queen = colony.getQueen();
  const floorAtQ = world.getChamberFloorYMM(royal, royal.x + 2);
  queen.x = royal.x + 2;
  queen.y = floorAtQ - 4.0;
  queen.angle = 50 * (Math.PI / 180);
  queen.headAngle = queen.angle;
  queen.gasterAngle = queen.angle;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 90;
  queen.targetX = queen.x;
  queen.targetY = floorAtQ - 0.95;
  queen.waypointIds = null;

  for (let i = 0; i < 40; i++) {
    colony.step(world, 0.25, rng, env);
    const pts = colony.getAntSegmentPoints(queen);
    assert.equal(world.isSolidMM(queen.x, queen.y), false, 'queen center penetrated soil');
    assert.equal(world.isSolidMM(pts.headX, pts.headY), false, 'queen head penetrated soil');
    assert.equal(world.isSolidMM(pts.gasterX, pts.gasterY), false, 'queen gaster penetrated soil');
  }

  const finalFloor = world.findFloorYMM(queen.x, queen.y, 10);
  assert.ok(finalFloor !== null && finalFloor - queen.y <= 1.3, `expected queen settled on floor, floorDist=${finalFloor - queen.y}`);
  const horizDiff = Math.min(Math.abs(queen.angle), Math.abs(Math.PI - Math.abs(queen.angle)));
  assert.ok(horizDiff < 0.30, `expected queen leveled out, horizDiff=${horizDiff}`);
});

test('Stone-safe excavation never places shaftNodes inside STONE or GRAVEL', () => {
  const { rng, world, colony } = makeStarter(7788);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const ch = world.carveChamber('royal', entX + 18, entY + 34, 13.5, 5.8, false);
  // Clear any random pre-existing stone inside the test chamber before placing the right-wall rock slab
  for (let gy = world.mmToCellY(ch.y - ch.ry); gy <= world.mmToCellY(ch.y + ch.ry); gy++) {
    for (let gx = world.mmToCellX(ch.x - ch.rx); gx <= world.mmToCellX(ch.x + ch.rx); gx++) {
      const dx = (gx / 2 - ch.x) / ch.rx;
      const dy = (gy / 2 - ch.y) / ch.ry;
      if (dx * dx + dy * dy <= 0.85) world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
  }
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: ch.x, y: ch.y, parentId: 'surface_entry' },
  ];
  // Block the right wall of the chamber with solid stone
  for (let gy = world.mmToCellY(ch.y - 6); gy <= world.mmToCellY(ch.y + 8); gy++) {
    for (let gx = world.mmToCellX(ch.x + 11); gx <= world.mmToCellX(ch.x + 22); gx++) {
      world._setCell(gx, gy, SOIL.STONE, 100, false);
    }
  }
  world.recomputeSurfaceProfile();
  colony.digTips = [
    {
      id: 99,
      mode: 'tunnel',
      isEntranceShaft: false,
      x: ch.x + 9,
      y: ch.y,
      angle: 0,
      dugSteps: 0,
      branchLenMM: 0,
      targetLenMM: 28,
      chamberType: 'living',
      chamberRx: 12,
      chamberRy: 5.5,
      makeChamber: true,
      chamberDone: false,
      parentNodeId: 'node_ch_1',
      lastNodeX: ch.x,
      lastNodeY: ch.y,
    },
  ];

  for (let i = 0; i < 400; i++) {
    colony.step(world, 0.25, rng, env);
  }
  for (const n of world.shaftNodes) {
    const s = world.getSoilMM(n.x, n.y);
    assert.ok(s !== SOIL.STONE && s !== SOIL.GRAVEL, `node ${n.id} created inside hard rock (soil=${s})`);
  }
});

test('Motion realism: zero entrance teleports, smooth spoil traversal, no facingLeft chatter, and intermittent scan pauses', () => {
  const { rng, world, colony } = makeStarter(6161);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  // Give colony a couple of spoil mounds right next to the entrance, then re-seat ants on top
  for (let i = 0; i < 40; i++) {
    world.depositSpoilGrain(world.entranceX + 12 + (i % 8) * 0.5, 24);
    world.depositSpoilGrain(world.entranceX - 12 - (i % 8) * 0.5, 24);
  }
  for (const a of colony.ants) {
    a.y = world.getSmoothWalkSurfaceYMM(a.x) - (a.caste === CASTE.QUEEN ? 0.95 : 0.82);
    colony._constrainBodyInOpenAir(a, world, 0);
  }
  const engine = new SimulationEngine({ seed: 6161 });
  let prev = new Map(
    colony.ants.map((a) => [
      a.id,
      {
        y: a.y,
        onSurf: a.y <= world.getSurfaceYMM(a.x) + 1.5,
        fl: a.facingLeft,
        wasTurning: false,
        lastFlipAt: -10,
      },
    ])
  );
  let maxAbsDy = 0;
  let maxSurfAbsDy = 0;
  let surfTicks = 0;
  let pogoBounces = 0;
  let rapidFlChatters = 0;
  let scanPauses = 0;
  let sawPackedPause = false;

  for (let t = 0; t < 800; t++) {
    const simSec = t * 0.1;
    colony.step(world, 0.1, rng, env, 1_700_000_000_000 + t * 100);
    for (const a of colony.ants) {
      const p = prev.get(a.id);
      const dy = a.y - p.y;
      if (Math.abs(dy) > maxAbsDy) maxAbsDy = Math.abs(dy);
      const onSurf = a.y <= world.getSurfaceYMM(a.x) + 1.5;
      if (onSurf || p.onSurf) {
        if (Math.abs(dy) > maxSurfAbsDy) maxSurfAbsDy = Math.abs(dy);
        assert.ok(Math.abs(dy) < 1.2, `entrance/surface teleport on ant #${a.id} at t=${t}: dy=${dy.toFixed(2)} mm`);
      }
      assert.ok(Math.abs(dy) < 2.2, `vertical teleport on ant #${a.id} at t=${t}: dy=${dy.toFixed(2)} mm`);

      if (onSurf) {
        surfTicks++;
        if (Math.abs(dy) > 0.65) pogoBounces++;
      }

      if (a.facingLeft !== p.fl && a.turnProgress < 0 && !p.wasTurning) {
        if (simSec - p.lastFlipAt < 0.8) rapidFlChatters++;
        p.lastFlipAt = simSec;
      }

      if (a.pauseKind === 1) {
        scanPauses++;
        if (engine._packAnt(a).pa === 1) sawPackedPause = true;
      }

      prev.set(a.id, { y: a.y, onSurf, fl: a.facingLeft, wasTurning: a.turnProgress >= 0, lastFlipAt: p.lastFlipAt });
    }
  }

  const bounceRate = surfTicks > 0 ? pogoBounces / surfTicks : 0;
  assert.ok(maxSurfAbsDy < 1.2, `expected max surface |dy| < 1.2 mm per 0.1s tick, got ${maxSurfAbsDy.toFixed(2)}`);
  assert.ok(maxAbsDy < 2.2, `expected max |dy| < 2.2 mm per 0.1s tick, got ${maxAbsDy.toFixed(2)}`);
  assert.ok(bounceRate < 0.02, `expected surface pogo-bounce rate < 2%, got ${(bounceRate * 100).toFixed(2)}%`);
  assert.equal(rapidFlChatters, 0, `expected 0 rapid facingLeft chatters within 0.8s, got ${rapidFlChatters}`);
  assert.ok(scanPauses > 0 && sawPackedPause, 'expected natural stop-and-go scan pauses (pa=1) during movement');
  assert.ok(colony.stats.pelletsExcavated >= 4, `expected active excavation alongside pauses, got ${colony.stats.pelletsExcavated}`);
});

test('Food stays clear of water dish, stale carriedBy is repaired on load, and workers never freeze in a dish harvest trap', () => {
  const { rng, world, colony } = makeStarter(7272);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const dish = world.waterDish;
  assert.ok(dish, 'expected starter world to include a water dish');

  // 1. Adding food on or right next to the dish must push every individual piece clear of the dish
  const seedsAdded = colony.addFood(world, FOOD_TYPE.SEEDS, dish.x + dish.widthMM * 0.5 + 1, rng);
  const proteinAdded = colony.addFood(world, FOOD_TYPE.PROTEIN, dish.x, rng);
  for (const f of [...seedsAdded, ...proteinAdded]) {
    assert.ok(
      Math.abs(f.x - dish.x) > dish.widthMM * 0.5 + 1.5,
      `food #${f.id} (${f.type}) landed too close to water dish: x=${f.x.toFixed(2)}, dish=${dish.x}±${dish.widthMM * 0.5}`
    );
  }

  // 2. Inject legacy corrupted state: dish-trapped seed, stale carriedBy, and 6 stacked workers in HARVEST
  const trapX = dish.x + 5;
  const trappedSeed = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: trapX,
    y: world.getSurfaceYMM(trapX) - 0.8,
    mass: 1,
    maxMass: 1,
    carbs: 1,
    protein: 0.35,
    water: 0.05,
    ageSec: 0,
    spoilSec: 1814400,
    evapSec: null,
    spoiled: false,
    stored: false,
    portable: true,
    carriedBy: null,
  };
  colony.food.push(trappedSeed);
  const staleFood = seedsAdded[0];
  staleFood.carriedBy = 999;

  const rimY = world.getWaterDishRimYMM() - 0.82;
  const stackedWorkers = colony.ants.filter((a) => a.caste === CASTE.WORKER).slice(0, 6);
  for (const w of stackedWorkers) {
    w.x = trapX;
    w.y = rimY;
    w.state = ANT_STATE.HARVEST;
    w.targetX = trapX;
    w.targetY = trappedSeed.y;
    w.waypointIds = null;
    w.speed = 0;
  }

  colony.sanitizeLoadedState(world);

  assert.ok(
    Math.abs(trappedSeed.x - dish.x) > dish.widthMM * 0.5 + 1.5,
    `expected trapped seed to relocate clear of dish, got x=${trappedSeed.x.toFixed(2)}`
  );
  assert.equal(staleFood.carriedBy, null, 'expected stale carriedBy=999 to be cleared on load');
  const xs = stackedWorkers.map((w) => w.x);
  assert.ok(
    Math.max(...xs) - Math.min(...xs) > 3.0,
    `expected stacked workers to spread > 3 mm on load, got xs=${xs.map((x) => x.toFixed(2)).join(', ')}`
  );

  // 3. Step 250 ticks (25 s) and verify zero frozen workers, zero carriedBy leaks, and zero soil penetrations
  const moved = new Map(stackedWorkers.map((w) => [w.id, 0]));
  const prev = new Map(stackedWorkers.map((w) => [w.id, { x: w.x, y: w.y }]));
  let centerViol = 0;
  let headViol = 0;
  let gasterViol = 0;

  for (let t = 0; t < 250; t++) {
    colony.step(world, 0.1, rng, env, 1_700_000_000_000 + t * 100);
    for (const w of stackedWorkers) {
      const p = prev.get(w.id);
      moved.set(w.id, moved.get(w.id) + Math.hypot(w.x - p.x, w.y - p.y));
      prev.set(w.id, { x: w.x, y: w.y });
      const pts = colony.getAntSegmentPoints(w);
      if (world.isSolidMM(w.x, w.y)) centerViol++;
      if (world.isSolidMM(pts.headX, pts.headY)) headViol++;
      if (world.isSolidMM(pts.gasterX, pts.gasterY)) gasterViol++;
    }
    for (const f of colony.food) {
      if (f.carriedBy !== null) {
        const holder = colony.ants.find((a) => a.id === f.carriedBy && a.state !== ANT_STATE.DEAD);
        assert.ok(holder && holder.carryingId === f.id, `carriedBy leak on food #${f.id} -> ant #${f.carriedBy} at t=${t}`);
      }
    }
  }

  for (const w of stackedWorkers) {
    assert.ok(moved.get(w.id) > 15, `expected worker #${w.id} to move > 15 mm, got ${moved.get(w.id).toFixed(2)}`);
  }
  assert.equal(centerViol, 0, `expected 0 center soil penetrations, got ${centerViol}`);
  assert.equal(headViol, 0, `expected 0 head soil penetrations, got ${headViol}`);
  assert.equal(gasterViol, 0, `expected 0 gaster soil penetrations, got ${gasterViol}`);
});

test('Realism: variable walking speeds, look-around & grooming stops, and zero unsupported floating around entrance', () => {
  const { rng, world, colony } = makeStarter(8383);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const engine = new SimulationEngine({ seed: 8383 });

  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, true);
  world.carveChamber(entX, entY + 36, 13, 6, 'royal');
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'shaft_mid', x: entX, y: entY + 18, parentId: 'surface_entry' },
    { id: 'node_ch_1', x: entX, y: entY + 36, parentId: 'shaft_mid' },
  ];
  colony.digTips = [];

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  for (let i = 0; i < workers.length; i++) {
    const w = workers[i];
    if (i < 6) {
      // Surface foragers crossing past the open entrance mouth
      const sx = entX + (i % 2 === 0 ? -18 - i * 2 : 18 + i * 2);
      w.x = sx;
      w.y = world.getSmoothWalkSurfaceYMM(sx) - 0.8;
      w.z = 0;
      w.state = ANT_STATE.FORAGE;
      w.stateTimer = 80;
      w.groomCooldown = i === 0 ? 0.5 : 4;
      const gx = entX + (i % 2 === 0 ? 45 : -45);
      colony._setDestination(w, gx, world.getSurfaceYMM(gx) - 0.8, world);
    } else if (i < 10) {
      // Workers entering/exiting the open shaft mouth
      w.x = entX + (i % 2 === 0 ? -2.0 : 2.0);
      w.y = entY + (i - 6) * 6 + 3;
      w.z = 0;
      w.state = ANT_STATE.FORAGE;
      w.stateTimer = 80;
      const gx = entX + (i % 2 === 0 ? 35 : -35);
      colony._setDestination(w, gx, world.getSurfaceYMM(gx) - 0.8, world);
    } else {
      // Surface ants heading down into the royal chamber
      const sx = entX + (i % 2 === 0 ? -14 : 14);
      w.x = sx;
      w.y = world.getSmoothWalkSurfaceYMM(sx) - 0.8;
      w.z = 0;
      w.state = ANT_STATE.REST;
      w.stateTimer = 80;
      colony._setDestination(w, entX, entY + 36, world);
    }
    colony._constrainBodyInOpenAir(w, world, 0);
  }

  const speeds = [];
  let scanPauses = 0;
  let groomTicks = 0;
  let sawPackedScan = false;
  let sawPackedGroom = false;
  let unsupportedFloating = 0;
  let centerViol = 0;
  let headViol = 0;
  let gasterViol = 0;

  for (let t = 0; t < 800; t++) {
    colony.step(world, 0.1, rng, env, 1_700_000_000_000 + t * 100);
    for (const a of colony.ants) {
      assert.ok(a.z >= -4.5 && a.z <= 4.5, `ant #${a.id} z out of bounds: ${a.z}`);
      const isQueen = a.caste === CASTE.QUEEN;
      const s = isQueen ? 4.45 : 2.75;
      const clearance = isQueen ? 0.95 : 0.8;
      const packed = engine._packAnt(a);

      if (!world.hasSoilFootSupport(a.x, a.y, a.angle, a.facingLeft, clearance, s)) {
        if (
          (a.surfacePlane !== 1 && a.surfacePlane !== -1) ||
          Math.abs(a.z) < 3.2 ||
          packed.sf !== a.surfacePlane
        ) {
          unsupportedFloating++;
        }
      }

      if (!isQueen && a.speed > 1.0) speeds.push(a.speed);
      if (a.pauseKind === 1) {
        scanPauses++;
        if (packed.pa === 1) sawPackedScan = true;
      }
      if (a.pauseKind === 3) {
        groomTicks++;
        if (packed.pa === 3) sawPackedGroom = true;
      }

      const pts = colony.getAntSegmentPoints(a);
      if (world.isSolidMM(a.x, a.y)) centerViol++;
      if (world.isSolidMM(pts.headX, pts.headY)) headViol++;
      if (world.isSolidMM(pts.gasterX, pts.gasterY)) gasterViol++;
    }
  }

  assert.ok(speeds.length > 200, `expected sufficient moving samples, got ${speeds.length}`);
  const mean = speeds.reduce((acc, v) => acc + v, 0) / speeds.length;
  const std = Math.sqrt(speeds.reduce((acc, v) => acc + (v - mean) ** 2, 0) / speeds.length);
  const minSp = Math.min(...speeds);
  const maxSp = Math.max(...speeds);
  assert.ok(std > 0.6, `expected variable walking speed stddev > 0.6 mm/s, got ${std.toFixed(2)}`);
  assert.ok(maxSp - minSp > 2.5, `expected speed spread > 2.5 mm/s, got ${(maxSp - minSp).toFixed(2)}`);
  assert.ok(scanPauses > 0 && sawPackedScan, 'expected natural look-around pauses (pa=1)');
  assert.ok(groomTicks > 0 && sawPackedGroom, 'expected natural grooming pauses (pa=3)');
  assert.equal(unsupportedFloating, 0, `expected 0 unsupported floating ticks, got ${unsupportedFloating}`);
  assert.equal(centerViol, 0, `expected 0 center soil penetrations, got ${centerViol}`);
  assert.equal(headViol, 0, `expected 0 head soil penetrations, got ${headViol}`);
  assert.equal(gasterViol, 0, `expected 0 gaster soil penetrations, got ${gasterViol}`);
});

test('Alarm pheromone realism: corpses emit zero alarm pheromone; tap releases volatile alarm with local contagion', () => {
  const { rng, world, colony } = makeStarter(9191);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  world.pheromoneAlarm.fill(0);

  // Place an aged corpse — must NOT emit mandibular alarm pheromone
  const cx = world.entranceX + 22;
  const cy = world.getSurfaceYMM(cx) - 0.6;
  colony.corpses.push({
    id: 501,
    caste: CASTE.WORKER,
    x: cx,
    y: cy,
    angle: 0,
    deadSec: BIO.NECROMONE_ONSET_SEC + 120,
    onMidden: false,
    carriedBy: null,
  });
  for (let i = 0; i < 60; i++) {
    colony.step(world, 1.0, rng, env);
  }
  let maxAlarmAfterCorpse = 0;
  for (let i = 0; i < world.pheromoneAlarm.length; i++) {
    if (world.pheromoneAlarm[i] > maxAlarmAfterCorpse) maxAlarmAfterCorpse = world.pheromoneAlarm[i];
  }
  assert.equal(maxAlarmAfterCorpse, 0, `corpses must not emit alarm pheromone, got max=${maxAlarmAfterCorpse}`);

  // Tap releases volatile alarm pheromone that spreads and triggers unstartled neighbors via reception
  const w = colony.ants.find((a) => a.caste === CASTE.WORKER);
  colony.applyStimulus(world, { type: 'tap', x: w.x, y: w.y }, rng, env);
  const peak = world.getPheromone('alarm', w.x, w.y);
  assert.ok(peak > 0.15, `expected tap to deposit alarm pheromone, got ${peak}`);

  const wOther = colony.ants.find((a) => a.caste === CASTE.WORKER && a.id !== w.id);
  wOther.x = w.x + 1.0;
  wOther.y = w.y;
  wOther.alarmTimer = 0;
  colony.step(world, 0.25, rng, env);
  assert.ok(wOther.alarmTimer > 0.5, 'neighbor entering alarm pheromone plume should become alerted');

  for (let i = 0; i < 40; i++) {
    world.stepEnvironment(1.0, 22.0);
  }
  assert.ok(world.getPheromone('alarm', w.x, w.y) < peak * 0.25, 'alarm pheromone should fade below 25% within 40s');
});

test('Encounter-rate foraging stimulus recruits resting workers and site fidelity targets remembered patches', () => {
  const { rng, world, colony } = makeStarter(9292);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  const royal = world.carveChamber('royal', entX, entY + 34, 14, 6.0, false);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const [retWorker, restWorker] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  retWorker.x = entX;
  retWorker.y = entY + 6;
  retWorker.state = ANT_STATE.RETURN_FOOD;
  retWorker.carrying = CARRY.SEED;
  retWorker.stateTimer = 80;
  retWorker.targetX = royal.x;
  retWorker.targetY = royal.y;

  restWorker.x = entX + 1.5;
  restWorker.y = entY + 6.5;
  restWorker.ageSec = 45 * DAY_SEC;
  restWorker.state = ANT_STATE.REST;
  restWorker.stateTimer = 120;
  restWorker.forageStimulus = 0;

  for (let i = 0; i < 20; i++) {
    colony.step(world, 0.25, rng, env);
    if (restWorker.state === ANT_STATE.FORAGE) break;
  }
  assert.ok(restWorker.forageStimulus > 0.3 || restWorker.state === ANT_STATE.FORAGE, `expected returning forager to raise resting worker forageStimulus (got ${restWorker.forageStimulus}, state=${restWorker.state})`);
  for (let i = 0; i < 30; i++) {
    colony.step(world, 0.25, rng, env);
    if (restWorker.state === ANT_STATE.FORAGE) break;
  }
  assert.equal(restWorker.state, ANT_STATE.FORAGE, 'stimulated resting worker should switch asymmetrically into FORAGE');

  // Site fidelity: worker remembers food patch and extinguishes memory once patch is depleted
  const patchX = entX + 34;
  const [seed] = colony.addFood(world, FOOD_TYPE.SEEDS, patchX, rng);
  const seedOriginX = seed.x;
  const fWorker = colony.ants.find((a) => a.caste === CASTE.WORKER && a.id !== retWorker.id && a.id !== restWorker.id);
  fWorker.x = seedOriginX - 1;
  fWorker.y = world.getSurfaceYMM(seedOriginX - 1) - 0.8;
  fWorker.state = ANT_STATE.HARVEST;
  fWorker.carrying = CARRY.NONE;
  fWorker.targetX = seedOriginX;
  fWorker.targetY = seed.y;
  fWorker.stateTimer = 40;
  colony.step(world, 0.25, rng, env);
  assert.ok(fWorker.memoryFoodX !== null && Math.abs(fWorker.memoryFoodX - seedOriginX) < 4, 'worker should remember discovered patch x');
  assert.ok(fWorker.memoryFoodStrength > 0.8);

  // Deplete patch, send her back to surface entrance, verify she heads straight back to remembered patch
  colony.food = [];
  fWorker.carrying = CARRY.NONE;
  fWorker.carryingId = null;
  fWorker.state = ANT_STATE.FORAGE;
  fWorker.x = entX;
  fWorker.y = world.getSurfaceYMM(entX) - 0.8;
  fWorker.targetX = entX;
  fWorker.targetY = fWorker.y;
  fWorker.stateTimer = 0;
  colony.step(world, 0.25, rng, env);
  assert.ok(Math.abs(fWorker.targetX - seedOriginX) < 8, `expected site-faithful return toward ${seedOriginX}, got ${fWorker.targetX}`);

  // Once she searches the empty patch, site memory decays sharply
  const beforeMem = fWorker.memoryFoodStrength;
  fWorker.x = fWorker.memoryFoodX;
  fWorker.y = world.getSurfaceYMM(fWorker.x) - 0.8;
  fWorker.targetX = fWorker.x;
  fWorker.stateTimer = 0;
  colony.step(world, 0.25, rng, env);
  assert.ok(fWorker.memoryFoodStrength < beforeMem * 0.5, 'empty patch visit should extinguish site fidelity memory');
});

test('Diurnal foraging suppresses night sorties and patroller return unlocks daytime foraging', () => {
  const { rng, world, colony } = makeStarter(9393);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 34, 14, 6.0, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const nightEnv = { light: 0.08, phase: 'night', tempC: 20.0 };
  const dayEnv = { light: 0.9, phase: 'day', tempC: 22.0 };
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  for (const w of workers) {
    w.energy = 0.9;
    w.hydration = 0.9;
    w.state = ANT_STATE.FORAGE;
    w.x = entX + 10;
    w.y = world.getSurfaceYMM(entX + 10) - 0.8;
    w.stateTimer = 40;
  }
  colony.step(world, 0.25, rng, nightEnv);
  assert.equal(workers.every((w) => w.state === ANT_STATE.REST), true, 'well-fed foragers should retreat at night');

  // Stale patrol age assigns an exterior worker to PATROL during daytime
  colony._lastPatrolReturnAgeSec = BIO.PATROL_FRESHNESS_SEC + 60;
  const scout = workers[0];
  scout.ageSec = 65 * DAY_SEC;
  scout.state = ANT_STATE.REST;
  assert.equal(colony._defaultRoleState(scout, rng, world, dayEnv, 0.9), ANT_STATE.PATROL);

  // Patroller completes surface sortie and returns underground -> resets _lastPatrolReturnAgeSec
  scout.state = ANT_STATE.PATROL;
  scout.patrolPhase = 0;
  scout.x = entX;
  scout.y = world.getSurfaceYMM(entX) - 0.8;
  scout.stateTimer = 0;
  colony.step(world, 0.25, rng, dayEnv);
  assert.equal(scout.patrolPhase, 1, 'patroller should launch outward surface leg');
  scout.x = scout.targetX;
  scout.y = world.getSurfaceYMM(scout.x) - 0.8;
  scout.stateTimer = 0;
  colony.step(world, 0.25, rng, dayEnv);
  assert.equal(scout.patrolPhase, 2, 'patroller should transition to return leg');
  scout.x = royal.x;
  scout.y = royal.y;
  colony.step(world, 0.25, rng, dayEnv);
  assert.ok(colony._lastPatrolReturnAgeSec < 5, `safe patroller return should reset freshness timer, got ${colony._lastPatrolReturnAgeSec}`);
});

test('Active brood care: red light ignored, bright light rescues brood deep, dry soil relocates brood, solid protein feeds larvae', () => {
  const { rng, world, colony } = makeStarter(9494);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 64, 4.0, rng, false);
  const chTop = world.carveChamber('living', entX, entY + 26, 13, 5.5, false);
  const chDeep = world.carveChamber('nursery', entX, entY + 62, 14, 6.0, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: chTop.x, y: chTop.y, parentId: 'surface_entry' },
    { id: 'node_ch_2', x: chDeep.x, y: chDeep.y, parentId: 'node_ch_1' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  world.moisture.fill(0.22);
  world._paintFieldDisk(world.moisture, chDeep.x, chDeep.y, 20, 0.72);

  // Red light does not trigger emergency rescue
  colony.applyStimulus(world, { type: 'light', mode: 'off' }, rng, env);
  colony.applyStimulus(world, { type: 'light', mode: 'red' }, rng, env);
  assert.ok(colony._lastLightExposeAgeSec > 1000, 'red viewing light must not trigger light rescue');

  // Bright white light after darkness triggers rescue to deeper chamber
  colony.applyStimulus(world, { type: 'light', mode: 'on' }, rng, env);
  assert.equal(colony._lastLightExposeAgeSec, 0);

  const egg = {
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.EGG,
    x: chTop.x,
    y: world.getChamberFloorYMM(chTop, chTop.x) - 0.55,
    progress: 0.1,
    nutrition: 1.0,
    drySec: 0,
    carriedBy: null,
  };
  colony.brood = [egg];
  const nurse = colony.ants.find((a) => a.caste === CASTE.WORKER);
  nurse.ageSec = 5 * DAY_SEC;
  nurse.state = ANT_STATE.NURSE;
  nurse.x = egg.x + 1;
  nurse.y = egg.y;
  nurse.stateTimer = 10;

  let pickedUp = false;
  for (let i = 0; i < 160; i++) {
    colony.step(world, 0.25, rng, env);
    if (nurse.carrying === CARRY.EGG) pickedUp = true;
    if (colony.stats.broodRelocated >= 1) break;
  }
  assert.ok(pickedUp, 'nurse should pick up brood during bright-light rescue');
  assert.ok(colony.stats.broodRelocated >= 1, 'nurse should relocate brood to deeper chamber');
  assert.ok(Math.hypot(egg.x - chDeep.x, egg.y - chDeep.y) < chDeep.rx + 4, 'rescued egg should end up inside deeper chamber');

  // Hygroregulation (without light rescue): egg in dry upper chamber gets relocated to humid nursery
  colony._lastLightExposeAgeSec = 9999;
  egg.x = chTop.x;
  egg.y = world.getChamberFloorYMM(chTop, chTop.x) - 0.55;
  egg.carriedBy = null;
  nurse.x = egg.x + 1;
  nurse.y = egg.y;
  nurse.state = ANT_STATE.NURSE;
  nurse.stateTimer = 10;
  const beforeReloc = colony.stats.broodRelocated;
  for (let i = 0; i < 180; i++) {
    colony.step(world, 0.25, rng, env);
    if (colony.stats.broodRelocated > beforeReloc) break;
  }
  assert.ok(colony.stats.broodRelocated > beforeReloc, 'nurse should relocate egg from dry chamber to humid nursery');

  // Direct solid stored-protein provisioning for hungry larva
  const larva = {
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.LARVA,
    x: chDeep.x,
    y: world.getChamberFloorYMM(chDeep, chDeep.x) - 0.55,
    progress: 0.2,
    nutrition: 0.30,
    drySec: 0,
    carriedBy: null,
  };
  colony.brood = [larva];
  const storedProt = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.PROTEIN,
    x: chDeep.x + 3.0,
    y: larva.y,
    mass: 1.0,
    maxMass: 1.0,
    carbs: 0.2,
    protein: 1.0,
    water: 0.35,
    ageSec: 0,
    spoilSec: 5 * DAY_SEC,
    evapSec: null,
    spoiled: false,
    stored: true,
    onMidden: false,
    portable: true,
    carriedBy: null,
  };
  colony.food = [storedProt];
  nurse.carrying = CARRY.NONE;
  nurse.carryingId = null;
  nurse.cropProtein = 0;
  nurse.x = storedProt.x + 1.0;
  nurse.y = storedProt.y;
  nurse.state = ANT_STATE.NURSE;
  nurse.stateTimer = 10;
  for (let i = 0; i < 60; i++) {
    colony.step(world, 0.25, rng, env);
    if (larva.nutrition > 0.35) break;
  }
  assert.ok(storedProt.mass < 0.9, `expected nurse to chew stored protein morsel, mass=${storedProt.mass}`);
  assert.ok(larva.nutrition > 0.35, `expected hungry larva to receive protein, nutrition=${larva.nutrition}`);
});

test('Hygienic spoiled-food removal carries refuse to midden and triggers immediate self-grooming', () => {
  const { rng, world, colony } = makeStarter(9595);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const fx = world.entranceX + 20;
  const fy = world.getSurfaceYMM(fx) - 0.8;
  const spoiledSeed = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: fx,
    y: fy,
    mass: 1.0,
    maxMass: 1.0,
    carbs: 1.0,
    protein: 0.35,
    water: 0.05,
    ageSec: 25 * DAY_SEC,
    spoilSec: 21 * DAY_SEC,
    evapSec: null,
    spoiled: true,
    stored: false,
    onMidden: false,
    portable: true,
    carriedBy: null,
  };
  colony.food = [spoiledSeed];

  const undertaker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  undertaker.x = fx - 1;
  undertaker.y = fy;
  undertaker.state = ANT_STATE.NECROPHORESIS;
  undertaker.carrying = CARRY.NONE;
  undertaker._refuseFoodId = spoiledSeed.id;
  undertaker.stateTimer = 60;

  let sawGroomAfterDeposit = false;
  for (let i = 0; i < 360; i++) {
    colony.step(world, 0.25, rng, env);
    if (spoiledSeed.onMidden) {
      if (undertaker.pauseKind === 3 && undertaker.pauseTimer > 0) sawGroomAfterDeposit = true;
      break;
    }
  }
  assert.equal(spoiledSeed.onMidden, true, 'spoiled portable seed should be moved to surface midden');
  assert.ok(colony.stats.refuseCleared >= 1, 'refuseCleared stat should increment');
  assert.ok(sawGroomAfterDeposit, 'undertaker should immediately self-groom (pauseKind=3) after depositing refuse');
});

test('Physiology & architecture: Q10 scaling, metabolic water, depth-zoned chambers, and skewed digAffinity', () => {
  // Exponential Q10 scaling
  assert.ok(thermalScale(31.5, 2.1) > thermalScale(21.5, 2.1) * 1.9);
  assert.ok(thermalScale(11.5, 2.1) < thermalScale(21.5, 2.1) * 0.6);

  // Metabolic water from carb digestion (isolated from damp-floor drinking by keeping hydration > 0.65)
  const { rng, world, colony } = makeStarter(9696);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  const ch = world.carveChamber('royal', entX, entY + 34, 14, 6.0, false);
  world.moisture.fill(0.55);
  const env = { light: 0.85, phase: 'day', tempC: 21.5 };
  const [fedW, unfedW] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  for (const w of [fedW, unfedW]) {
    w.x = ch.x;
    w.y = ch.floorY - 0.8;
    w.energy = 0.45;
    w.hydration = 0.78;
    w.cropProtein = 0;
    w.state = ANT_STATE.REST;
    w.stateTimer = 3600;
  }
  fedW.cropCarbs = 0.85;
  unfedW.cropCarbs = 0.0;
  colony._stepMetabolism(fedW, world, 1200, env);
  colony._stepMetabolism(unfedW, world, 1200, env);
  assert.ok(fedW.hydration > unfedW.hydration + 0.02, `expected metabolic water benefit: fed=${fedW.hydration} vs unfed=${unfedW.hydration}`);

  // Depth & moisture aware chamber zoning
  world.moisture.fill(0.32);
  assert.equal(colony._chooseChamberType(world, entX, entY + 30, rng), 'granary');
  world._paintFieldDisk(world.moisture, entX, entY + 82, 20, 0.75);
  assert.equal(colony._chooseChamberType(world, entX, entY + 82, rng), 'nursery');

  // Skewed uneven excavation workload affinity (Aguilar et al. 2018)
  const affinities = [];
  for (let i = 0; i < 200; i++) {
    const a = colony._createAnt(CASTE.WORKER, entX, entY - 0.8, 0, 30 * DAY_SEC, rng);
    affinities.push(a.digAffinity);
  }
  affinities.sort((a, b) => a - b);
  const mean = affinities.reduce((s, v) => s + v, 0) / affinities.length;
  const median = affinities[Math.floor(affinities.length / 2)];
  assert.ok(mean < 0.42, `expected skewed digAffinity mean < 0.42, got ${mean}`);
  assert.ok(median < 0.35, `expected skewed digAffinity median < 0.35, got ${median}`);
  assert.ok(affinities[affinities.length - 1] > 0.85, 'expected top avid diggers with high digAffinity');
});

test('Natural 3D U-turns: realistic duration, wall-aware turnDir, tfl/ta packing, Z-shift, and minimal non-pivot flips', () => {
  const { rng, world, colony } = makeStarter(9797);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const engine = new SimulationEngine({ seed: 9797 });

  const worker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  const queen = colony.getQueen();

  // Wall-aware turnDir near front glass (+Z) vs back soil wall (-Z)
  worker.angle = 0;
  worker.facingLeft = false;
  worker.turnProgress = -1;
  worker.carrying = CARRY.NONE;
  worker.alarmTimer = 0;
  worker.z = 1.6;
  assert.equal(colony._startPivotTurn(worker, Math.PI, world, rng), true);
  assert.equal(worker.turnDir, 1, 'ant near front glass (z > 0.6) should turn inward (+1)');
  assert.ok(worker.turnDuration >= 0.75, `expected worker turnDuration >= 0.75s, got ${worker.turnDuration}`);
  const packed = engine._packAnt(worker);
  assert.equal(packed.tfl, 0);
  assert.equal(typeof packed.ta, 'number');
  assert.equal(packed.td, 1);

  const zBefore = worker.z;
  for (let i = 0; i < 6; i++) colony._stepPivotTurn(worker, 0.1);
  assert.ok(worker.z < zBefore, `expected z to shift inward during turnDir=1 turn, ${zBefore} -> ${worker.z}`);

  worker.turnProgress = -1;
  worker.angle = 0;
  worker.facingLeft = false;
  worker.z = -1.6;
  assert.equal(colony._startPivotTurn(worker, Math.PI, world, rng), true);
  assert.equal(worker.turnDir, -1, 'ant near back wall (z < -0.6) should turn outward (-1)');

  // Queen turn is slower and more deliberate
  queen.angle = 0;
  queen.facingLeft = false;
  queen.turnProgress = -1;
  queen.z = 0;
  assert.equal(colony._startPivotTurn(queen, Math.PI, world, rng), true);
  assert.ok(queen.turnDuration >= 1.3, `expected queen turnDuration >= 1.3s, got ${queen.turnDuration}`);

  // Full simulation run: surface reversals route through pivot turns instead of snapping facingLeft
  const fresh = makeStarter(9898);
  const prev = new Map(fresh.colony.ants.map((a) => [a.id, { fl: a.facingLeft, tp: a.turnProgress }]));
  let pivotFlips = 0;
  let nonPivotSurfFlips = 0;
  for (let i = 0; i < 1600; i++) {
    fresh.colony.step(fresh.world, 0.05, fresh.rng, env, 1_700_000_000_000 + i * 50);
    for (const a of fresh.colony.ants) {
      const p = prev.get(a.id);
      if (p && a.facingLeft !== p.fl) {
        if (a.turnProgress >= 0 || p.tp >= 0) pivotFlips++;
        else if (a.y <= fresh.world.getSurfaceYMM(a.x) + 2) nonPivotSurfFlips++;
      }
      prev.set(a.id, { fl: a.facingLeft, tp: a.turnProgress });
    }
  }
  assert.ok(pivotFlips > 0, 'expected continuous pivot flips during simulation');
  assert.equal(nonPivotSurfFlips, 0, `expected 0 non-pivot surface facingLeft snaps, got ${nonPivotSurfFlips}`);
});

test('Loam-island brood delivery navigates around mid-tunnel island without looping', () => {
  const { rng, world, colony } = makeStarter(9911);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);

  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 52, 6.0, rng, false);
  const royal = world.carveChamber('royal', entX - 10, entY + 52, 14, 6.0, false);
  // Open cavity around the intersection and insert a 3x4 mm loam island directly on the straight path
  for (let gy = world.mmToCellY(entY + 34); gy <= world.mmToCellY(entY + 52); gy++) {
    for (let gx = world.mmToCellX(entX - 14); gx <= world.mmToCellX(entX + 14); gx++) {
      world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
  }
  for (let gy = world.mmToCellY(entY + 41); gy <= world.mmToCellY(entY + 45); gy++) {
    for (let gx = world.mmToCellX(entX + 1); gx <= world.mmToCellX(entX + 4); gx++) {
      world._setCell(gx, gy, SOIL.LOAM, 80, false);
    }
  }
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  world.moisture.fill(0.7);
  colony.digTips = [];

  const egg = {
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.EGG,
    x: entX + 6,
    y: entY + 38,
    progress: 0.1,
    nutrition: 1.0,
    drySec: 0,
    carriedBy: null,
  };
  colony.brood = [egg];
  const nurse = colony.ants.find((a) => a.caste === CASTE.WORKER);
  nurse.ageSec = 5 * DAY_SEC;
  nurse.state = ANT_STATE.NURSE;
  nurse.x = entX + 6.5;
  nurse.y = entY + 38;
  nurse.carrying = CARRY.EGG;
  nurse.carryingId = egg.id;
  egg.carriedBy = nurse.id;
  nurse.stateTimer = 45;
  colony._setDestination(nurse, royal.x - 4, world.getChamberFloorYMM(royal, royal.x - 4) - 0.55, world);

  for (let i = 0; i < 260; i++) {
    colony.step(world, 0.1, rng, env, 1_700_000_000_000 + i * 100);
    assert.equal(world.isSolidMM(nurse.x, nurse.y), false, 'nurse should not penetrate loam island');
    if (colony.stats.broodRelocated >= 1) break;
  }
  assert.ok(colony.stats.broodRelocated >= 1, `expected nurse to deliver egg around island, pos=(${nurse.x.toFixed(1)},${nurse.y.toFixed(1)}), target=(${nurse.targetX.toFixed(1)},${nurse.targetY.toFixed(1)})`);
});

test('Underground worker descends cleanly to floor goal instead of freezing in settledOverFloorGoal', () => {
  const { rng, world, colony } = makeStarter(9922);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 42, 6.0, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 42, 14, 7.0, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const worker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  const floorY = world.getChamberFloorYMM(royal, royal.x);
  worker.x = royal.x + 0.3;
  worker.y = floorY - 7.8; // 7 mm above floor target with |dx| < 1 mm
  worker.angle = Math.PI * 0.5;
  worker.state = ANT_STATE.REST;
  worker.stateTimer = 60;
  worker.waypointIds = null;
  worker.detourPoints = null;
  worker.targetX = royal.x;
  worker.targetY = floorY - 0.8;

  for (let i = 0; i < 80; i++) {
    colony.step(world, 0.1, rng, env);
  }
  assert.ok(worker.y > floorY - 3.5, `expected worker to descend near floor (${floorY - 0.8}), stuck at y=${worker.y.toFixed(2)}`);
});

test('Unreachable pocket deadlock escalates cleanly to task yield, blacklisting, and cleared stale targets', () => {
  const { rng, world, colony } = makeStarter(9933);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);

  // Create two completely sealed subterranean cavities so target is genuinely unreachable
  const c1 = world.carveChamber('living', entX - 40, entY + 48, 8, 5, false);
  const c2 = world.carveChamber('royal', entX + 40, entY + 48, 8, 5, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: c1.x, y: c1.y, parentId: 'surface_entry' },
    { id: 'node_ch_2', x: c2.x, y: c2.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const egg = {
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.EGG,
    x: c1.x,
    y: c1.y,
    progress: 0.1,
    nutrition: 1.0,
    drySec: 0,
    carriedBy: null,
  };
  colony.brood = [egg];

  const nurse = colony.ants.find((a) => a.caste === CASTE.WORKER);
  nurse.x = c1.x;
  nurse.y = c1.y;
  nurse.state = ANT_STATE.NURSE;
  nurse.carrying = CARRY.EGG;
  nurse.carryingId = egg.id;
  egg.carriedBy = nurse.id;
  nurse.stateTimer = 120;
  colony._setDestination(nurse, c2.x, c2.y, world);

  for (let i = 0; i < 160; i++) {
    colony.step(world, 0.1, rng, env);
    assert.equal(world.isSolidMM(nurse.x, nurse.y), false, 'worker must never penetrate solid soil during escape');
  }
  assert.equal(nurse.state, ANT_STATE.REST, 'deadlocked worker should yield cleanly to REST');
  assert.equal(nurse.carrying, CARRY.NONE, 'deadlocked worker should safely release carried egg');
  assert.equal(egg.carriedBy, null, 'egg carriedBy must be cleared on task yield');
  assert.ok(nurse._avoidBroodId === egg.id && nurse._avoidBroodTimer > 0, 'failed brood item should be blacklisted');
  assert.ok(Math.hypot(nurse.targetX - nurse.x, nurse.targetY - nurse.y) < 3.0, 'stale unreachable target should be cleared');
});

test('Multi-seed underground loop-freedom stress test (seeds 1001 & 2025)', () => {
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  for (const seed of [1001, 2025]) {
    const rng = new Mulberry32(seed);
    const world = new World();
    world.generateInitialTerrain(rng);
    const colony = new Colony();
    colony.initStarterColony(world, rng, 1_700_000_000_000);
    for (let i = 0; i < 3500; i++) {
      colony.step(world, 0.25, rng, env, 1_700_000_000_000 + i * 250);
    }
    colony.addFood(world, FOOD_TYPE.SEEDS, world.entranceX + 25, rng);
    colony.addFood(world, FOOD_TYPE.PROTEIN, world.entranceX - 25, rng);

    const hist = new Map();
    for (let t = 0; t < 1600; t++) {
      colony.step(world, 0.1, rng, env, 1_700_001_000_000 + t * 100);
      if (t % 5 === 0) {
        for (const a of colony.ants) {
          if (!hist.has(a.id)) hist.set(a.id, []);
          hist.get(a.id).push({ x: a.x, y: a.y, tx: a.targetX, ty: a.targetY });
        }
      }
    }

    const loops = [];
    for (const [id, h] of hist) {
      for (let s = 0; s + 80 <= h.length; s += 40) {
        const win = h.slice(s, s + 80);
        let pathLen = 0, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, ug = 0, farGoal = 0;
        for (let i = 0; i < win.length; i++) {
          const p = win[i];
          if (p.y > world.getSurfaceYMM(p.x) + 2) ug++;
          if (Math.hypot(p.x - p.tx, p.y - p.ty) > 4) farGoal++;
          if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
          if (i > 0) pathLen += Math.hypot(p.x - win[i - 1].x, p.y - win[i - 1].y);
        }
        const span = Math.hypot(maxX - minX, maxY - minY);
        if (ug > 60 && farGoal > 60 && pathLen > 22 && span < 10) {
          loops.push({ id, pathLen: +pathLen.toFixed(1), span: +span.toFixed(1) });
          break;
        }
      }
    }
    assert.equal(loops.length, 0, `seed ${seed} had prolonged underground oscillation loops: ${JSON.stringify(loops)}`);
  }
});

test('Food visual sizing consistency, intact carry/store lifecycle, and no phantom carry on finished morsel', () => {
  // 1. Seed (millet & oat) and protein dimensions are deterministic, bounded to clear floor, and shrink via cbrt(mass)
  let sawOat = false;
  let sawMillet = false;
  for (let id = 1; id <= 30; id++) {
    const sFull = getFoodDimensionsMM('seeds', id, 1.0, 1.0);
    const sRepeat = getFoodDimensionsMM('seeds', id, 1.0, 1.0);
    assert.deepEqual(sFull, sRepeat, `seed #${id} dimensions must be deterministic`);
    assert.ok(sFull.ry <= 0.66, `seed #${id} ry=${sFull.ry} should clear carried floor height`);
    if (sFull.variant.subtype === 'oat') sawOat = true;
    if (sFull.variant.subtype === 'millet') sawMillet = true;

    const sHalf = getFoodDimensionsMM('seeds', id, 0.5, 1.0);
    const sLow = getFoodDimensionsMM('seeds', id, 0.1, 1.0);
    assert.ok(sFull.rx > sHalf.rx && sHalf.rx > sLow.rx, 'seed dimensions must shrink monotonically with mass');
    assert.ok(Math.abs(sHalf.massScale - getFoodMassScale(0.5, 1.0)) < 1e-9);
    assert.ok(Math.abs(sHalf.massScale - Math.cbrt(0.5)) < 1e-9);

    const pFull = getFoodDimensionsMM('protein', id, 1.0, 1.0);
    const pHalf = getFoodDimensionsMM('protein', id, 0.5, 1.0);
    assert.ok(pFull.ry <= 0.66, `protein #${id} ry=${pFull.ry} should clear carried floor height`);
    assert.ok(pFull.rx > pHalf.rx && pHalf.massScale < pFull.massScale);
  }
  assert.ok(sawOat && sawMillet, 'seeds should include both oat and millet variants');

  // 2. Well-fed forager picks up dropped seed/protein intact, carries same id/mass into chamber, stores it seated on floor
  const { rng, world, colony } = makeStarter(9944);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const granary = world.carveChamber('granary', entX, entY + 34, 14, 6.0, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: granary.x, y: granary.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  for (const type of [FOOD_TYPE.SEEDS, FOOD_TYPE.PROTEIN]) {
    colony.food = [];
    const dropX = entX + 18;
    const [piece] = colony.addFood(world, type, dropX, rng);
    const origId = piece.id;
    const origMass = piece.mass;
    const restOff = FOOD_REST_OFFSET_MM[type];
    assert.ok(Math.abs(piece.y - (world.getSurfaceYMM(piece.x) - restOff)) < 0.05, `${type} should rest at surface - ${restOff}`);

    const worker = colony.ants.find((a) => a.caste === CASTE.WORKER);
    worker.energy = 0.85;
    worker.cropCarbs = 0.4;
    worker.carrying = CARRY.NONE;
    worker.carryingId = null;
    worker.x = piece.x - 0.6;
    worker.y = world.getSurfaceYMM(worker.x) - 0.8;
    worker.state = ANT_STATE.HARVEST;
    worker.targetX = piece.x;
    worker.targetY = piece.y;
    worker.stateTimer = 40;

    colony.step(world, 0.25, rng, env);
    assert.equal(piece.carriedBy, worker.id, `${type} should be carried by worker`);
    assert.equal(worker.carryingId, origId, `${type} carrier should hold exact dropped item id`);
    assert.equal(piece.mass, origMass, `well-fed forager should carry ${type} intact without instant pickup bite`);

    // Arrive in granary/royal chamber and deposit intact piece onto chamber floor
    worker.x = granary.x;
    worker.y = world.getChamberFloorYMM(granary, granary.x) - 0.8;
    worker.angle = 0;
    worker.state = ANT_STATE.RETURN_FOOD;
    worker.stateTimer = 60;
    colony.step(world, 0.25, rng, env);

    assert.equal(piece.carriedBy, null, `stored ${type} should clear carriedBy`);
    assert.equal(piece.stored, true, `${type} should be marked stored inside chamber`);
    assert.equal(piece.mass, origMass, `${type} should be stored with intact mass`);
    const expectedY = world.getChamberFloorYMM(granary, piece.x) - restOff;
    assert.ok(Math.abs(piece.y - expectedY) < 0.1, `stored ${type} y=${piece.y.toFixed(2)} should match floor - ${restOff} (${expectedY.toFixed(2)})`);

    // Eating stored piece shrinks mass cleanly until consumed and removed
    const eater = colony.ants.find((a) => a.caste === CASTE.WORKER);
    for (let step = 0; step < 8 && colony.food.some((f) => f.id === origId); step++) {
      const prevMass = piece.mass;
      eater.energy = 0.3;
      eater.cropCarbs = 0.0;
      eater.carrying = CARRY.NONE;
      eater.carryingId = null;
      eater.x = piece.x;
      eater.y = piece.y;
      eater.state = ANT_STATE.HARVEST;
      eater.targetX = piece.x;
      eater.targetY = piece.y;
      eater.stateTimer = 20;
      colony.step(world, 0.25, rng, env);
      if (colony.food.some((f) => f.id === origId)) {
        assert.ok(piece.mass < prevMass, `eating stored ${type} should reduce mass`);
      }
    }
    assert.equal(colony.food.some((f) => f.id === origId), false, `stored ${type} should be removed once mass <= 0.05`);
  }

  // 3. Hungry forager finishing a low-mass surface morsel removes it cleanly with no phantom carry
  colony.food = [];
  const [tiny] = colony.addFood(world, FOOD_TYPE.SEEDS, entX + 20, rng);
  tiny.mass = 0.15;
  const hungry = colony.ants.find((a) => a.caste === CASTE.WORKER);
  hungry.energy = 0.2;
  hungry.carrying = CARRY.NONE;
  hungry.carryingId = null;
  hungry.x = tiny.x - 0.5;
  hungry.y = world.getSurfaceYMM(hungry.x) - 0.8;
  hungry.state = ANT_STATE.HARVEST;
  hungry.targetX = tiny.x;
  hungry.targetY = tiny.y;
  hungry.stateTimer = 30;
  colony.step(world, 0.25, rng, env);
  assert.equal(colony.food.some((f) => f.id === tiny.id), false, 'finished surface morsel should be removed');
  assert.equal(hungry.carrying, CARRY.NONE, 'worker must not enter phantom carry after eating last bite');
  assert.equal(hungry.carryingId, null, 'carryingId must remain null after finishing morsel');
});

test('Burrow food drop-off avoids doorway rock crevices, spreads across open floor, and repairs legacy piles', () => {
  // 1. storedZOff keeps underground seeds/protein forward in cavity behind frontSlab
  for (let id = 1; id <= 30; id++) {
    for (const t of ['seeds', 'protein']) {
      const v = getFoodVisualVariant(t, id);
      assert.ok(v.storedZOff >= 1.3 && v.storedZOff <= 2.3, `${t} #${id} storedZOff=${v.storedZOff} out of [1.3, 2.3]`);
    }
  }

  // 2. Build a chamber mirroring doorway rock crevice on left side (x = ch.x - 10..-6)
  const { rng, world, colony } = makeStarter(9955);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const ch = world.carveChamber('royal', entX + 26, entY + 34, 13.5, 5.6, false);
  world._carveTunnelSegment(entX, entY + 30, ch.x - 6, ch.y - 1, 3.8, rng, false);
  // Clear chamber cleanly first, then insert doorway stone crevice on left lip
  for (let gy = world.mmToCellY(ch.y - ch.ry); gy <= world.mmToCellY(ch.y + ch.ry); gy++) {
    for (let gx = world.mmToCellX(ch.x - ch.rx); gx <= world.mmToCellX(ch.x + ch.rx); gx++) {
      const dx = (gx / 2 - ch.x) / ch.rx;
      const dy = (gy / 2 - ch.y) / ch.ry;
      if (dx * dx + dy * dy <= 0.88) world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
  }
  const creviceLeftX = ch.x - 8.5;
  for (let gy = world.mmToCellY(ch.y + 0.5); gy <= world.mmToCellY(ch.y + 5.5); gy++) {
    for (let gx = world.mmToCellX(ch.x - 12); gx <= world.mmToCellX(ch.x - 9.0); gx++) {
      world._setCell(gx, gy, SOIL.STONE, 100, false);
    }
    for (let gx = world.mmToCellX(ch.x - 7.5); gx <= world.mmToCellX(ch.x - 5.0); gx++) {
      world._setCell(gx, gy, SOIL.STONE, 100, false);
    }
  }
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: ch.x, y: ch.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  // Worker entering left doorway at ch.x - ch.rx * 0.62 must NOT drop prematurely
  const [seed] = colony.addFood(world, FOOD_TYPE.SEEDS, entX + 12, rng);
  const w = colony.ants.find((a) => a.caste === CASTE.WORKER);
  w.carrying = CARRY.SEED;
  w.carryingId = seed.id;
  seed.carriedBy = w.id;
  colony._routeReturnFoodToChamber(w, world, ch, rng, colony.getQueen());
  w.x = ch.x - ch.rx * 0.62;
  w.y = ch.y - 0.5;
  w.state = ANT_STATE.RETURN_FOOD;
  w.stateTimer = 80;
  colony.step(world, 0.25, rng, env);
  assert.equal(seed.carriedBy, w.id, 'worker at chamber doorway must NOT drop food prematurely');
  assert.equal(seed.stored, false, 'doorway food must not be marked stored yet');

  // 3. Dropping 12 pieces spreads them across distinct open-floor X columns away from the crevice
  colony.food = [];
  const xs = new Set();
  for (let i = 0; i < 12; i++) {
    const [p] = colony.addFood(world, i % 2 === 0 ? FOOD_TYPE.SEEDS : FOOD_TYPE.PROTEIN, entX + 12, rng);
    const spot = colony._findChamberStorageSpot(world, ch, p.type, rng, p.id);
    p.x = spot.x;
    p.y = spot.y;
    p.stored = true;
    assert.equal(world.isSolidMM(p.x, p.y), false, `stored piece #${p.id} must not be in solid soil`);
    assert.ok(colony._isClearChamberFloorSpot(world, p.x, p.y), `stored piece #${p.id} must be on a clear chamber floor spot`);
    assert.ok(
      !(Math.abs(p.x - creviceLeftX) < 1.5 && p.y > ch.y + 1.5),
      `stored piece #${p.id} at (${p.x.toFixed(2)}, ${p.y.toFixed(2)}) should avoid deep doorway rock crevice`
    );
    xs.add(Math.round(p.x));
  }
  assert.ok(xs.size >= 4, `expected 12 stored pieces spread across >= 4 distinct X columns, got ${xs.size}`);

  // 4. Legacy crevice-trapped / overlapping pile is rescued onto open floor, and valid multi-layer piles stay intact
  colony.food = [];
  for (let i = 0; i < 10; i++) {
    colony.food.push({
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: creviceLeftX,
      y: ch.y + 3.0,
      mass: 1,
      maxMass: 1,
      carbs: 1,
      protein: 0.35,
      water: 0.05,
      ageSec: 0,
      spoilSec: 21 * DAY_SEC,
      evapSec: null,
      spoiled: false,
      stored: true,
      onMidden: false,
      portable: true,
      carriedBy: null,
    });
  }
  colony.sanitizeLoadedState(world);
  const rescuedXs = new Set();
  for (const f of colony.food) {
    assert.equal(world.isSolidMM(f.x, f.y), false, 'rescued piece must not be in solid soil');
    assert.ok(colony._isClearChamberFloorSpot(world, f.x, f.y), `rescued piece at (${f.x.toFixed(1)}, ${f.y.toFixed(1)}) must have clear floor spot`);
    rescuedXs.add(Math.round(f.x));
  }
  assert.ok(rescuedXs.size >= 3, `expected rescued legacy pile spread across open floor, got ${rescuedXs.size} columns`);

  // Add an explicit stably cradled 2-layer pile on open floor and verify sanitizeLoadedState preserves layer height
  colony.food = [];
  const openSpot = colony._findChamberStorageSpot(world, ch, FOOD_TYPE.SEEDS, null, null);
  const cx0 = openSpot.x;
  const cz0 = 1.2;
  const mkStoredSeed = (x, z, yOverride = null) => {
    const fy = yOverride ?? (world.getChamberFloorYMM(ch, x) - FOOD_REST_OFFSET_MM.seeds);
    return {
      id: colony._nextFoodId++, type: FOOD_TYPE.SEEDS, x, y: fy, z,
      mass: 1, maxMass: 1, carbs: 1, protein: 0.35, water: 0.05,
      ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
    };
  };
  const b1 = mkStoredSeed(cx0, cz0);
  const b2 = mkStoredSeed(cx0, cz0);
  const b3 = mkStoredSeed(cx0, cz0);
  const r1 = getFoodBounds(b1);
  const r2 = getFoodBounds(b2);
  const r3 = getFoodBounds(b3);
  const halfX = (r1.rx + r2.rx) * 0.5 + 0.04;
  const ux = halfX / (Math.min(r1.rx, r2.rx) + r3.rx);
  const dzNeed = Math.sqrt(Math.max(0.25, 1 - ux * ux)) * (Math.max(r1.rz, r2.rz) + r3.rz) + 0.06;
  b1.x = cx0 - halfX; b1.z = cz0 - dzNeed * 0.5;
  b2.x = cx0 + halfX; b2.z = cz0 - dzNeed * 0.5;
  b3.x = cx0; b3.z = cz0 + dzNeed * 0.5;
  for (const bs of [b1, b2, b3]) {
    bs.y = world.getChamberFloorYMM(ch, bs.x) - FOOD_REST_OFFSET_MM.seeds;
  }
  const baseTriangle = [b1, b2, b3];
  assert.equal(foodPiecesOverlap(b1, b2, 0), false);
  assert.equal(foodPiecesOverlap(b1, b3, 0), false);
  assert.equal(foodPiecesOverlap(b2, b3, 0), false);
  const baseTriangleBounds = baseTriangle.map((s) => getFoodBounds(s));
  const centZ = (b1.z + b2.z + b3.z) / 3;
  const pTop = mkStoredSeed(cx0, centZ);
  const topB = getFoodBounds(pTop);
  const topFloorY = world.getChamberFloorYMM(ch, pTop.x);
  const topCeilY = world.findCeilingYMM(pTop.x, topFloorY - 0.6, 16) ?? (ch.y - ch.ry);
  const settledTop = settleFoodGrainOnPile(
    pTop,
    topB,
    topB.bottomY,
    topCeilY,
    baseTriangleBounds,
    world,
    null,
    { maxRollSteps: 48 }
  );
  assert.ok(settledTop && settledTop.supportedBy !== null, 'expected upper seed to sit cradled on 3-seed base');
  pTop.x = settledTop.x;
  pTop.y = settledTop.simY;
  pTop.z = settledTop.z;
  assert.equal(evaluateFoodStability(pTop, getFoodBounds(pTop), settledTop, baseTriangleBounds, world).stable, true);
  colony.food.push(...baseTriangle, pTop);
  for (const b of baseTriangle) assert.equal(foodPiecesOverlap(b, pTop, 0), false);
  const yBefore = pTop.y;
  colony.sanitizeLoadedState(world);
  for (const b of baseTriangle) assert.equal(foodPiecesOverlap(b, pTop, 0), false);
  assert.ok(Math.abs(pTop.y - yBefore) < 0.05, `supported cradled mound piece should stay at y=${yBefore}, got ${pTop.y}`);

  // Explicit 1-on-1 vertical column MUST collapse onto the floor under sanitizeLoadedState
  colony.food = [];
  const colFloorY = world.getChamberFloorYMM(ch, cx0) - FOOD_REST_OFFSET_MM.seeds;
  const colBase = mkStoredSeed(cx0, 1.5, colFloorY);
  const colTop = mkStoredSeed(cx0, 1.5, colFloorY - (2 * getFoodBounds(colBase).ry + 0.012));
  colony.food.push(colBase, colTop);
  colony.sanitizeLoadedState(world);
  assert.equal(foodPiecesOverlap(colBase, colTop, 0), false);
  const colTopFloor = world.getChamberFloorYMM(ch, colTop.x) - FOOD_REST_OFFSET_MM.seeds;
  assert.ok(
    Math.abs(colTop.y - colTopFloor) < 0.15,
    `1-on-1 vertical stack must collapse onto chamber floor (got y=${colTop.y.toFixed(2)}, floor=${colTopFloor.toFixed(2)})`
  );
});

test('Natural nest zoning, food routing away from queen, and forward queen chamber visibility', () => {
  const { rng, world, colony } = makeStarter(9966);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 52, 4.0, rng, false);
  const chUpper = world.carveChamber('royal', entX + 22, entY + 30, 13.5, 5.6, false);
  const chDeep = world.carveChamber('royal', entX, entY + 52, 13.5, 5.6, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: chUpper.x, y: chUpper.y, parentId: 'surface_entry' },
    { id: 'node_ch_2', x: chDeep.x, y: chDeep.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  // 1. Reconcile duplicate 'royal' chambers: deepest stays royal, shallow becomes granary
  colony._reconcileChamberRoles(world);
  assert.equal(chDeep.type, 'royal', 'deepest chamber should remain royal');
  assert.equal(chUpper.type, 'granary', 'shallow duplicate royal chamber should become granary');

  // 2. Routing: seeds & surplus protein go to granary; limited protein (< 6) goes to nursery when larvae exist
  assert.equal(colony._selectFoodStorageChamber(world, CARRY.SEED).id, chUpper.id);
  assert.equal(colony._selectFoodStorageChamber(world, CARRY.PROTEIN).id, chUpper.id);

  const chNursery = world.carveChamber('nursery', entX - 24, entY + 56, 12, 5.4, false);
  colony.brood.push({
    id: colony._nextBroodId++, stage: BROOD_STAGE.LARVA, x: chNursery.x, y: chNursery.y,
    progress: 0.2, nutrition: 0.5, drySec: 0, carriedBy: null,
  });
  assert.equal(colony._selectFoodStorageChamber(world, CARRY.PROTEIN).id, chNursery.id, 'protein should supply nursery with larvae');
  for (let i = 0; i < 6; i++) {
    colony.food.push({
      id: colony._nextFoodId++, type: FOOD_TYPE.PROTEIN, x: chNursery.x, y: chNursery.y,
      mass: 1, maxMass: 1, carbs: 0.2, protein: 1, water: 0.35, ageSec: 0, spoilSec: 5 * DAY_SEC,
      evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
    });
  }
  assert.equal(colony._selectFoodStorageChamber(world, CARRY.PROTEIN).id, chUpper.id, 'surplus protein should route to granary');

  // 3. Single shared chamber keeps cached food clear of the queen's resting spot
  const singleWorld = new World();
  singleWorld.generateInitialTerrain(rng);
  const singleColony = new Colony();
  singleColony.initStarterColony(singleWorld, rng, 1_700_000_000_000);
  const sEntX = singleWorld.entranceX;
  const sEntY = singleWorld.getNaturalSurfaceYMM(sEntX);
  singleWorld._carveTunnelSegment(sEntX, sEntY - 0.5, sEntX, sEntY + 34, 4.0, rng, false);
  const soloCh = singleWorld.carveChamber('royal', sEntX, sEntY + 34, 14.0, 5.8, false);
  singleWorld.recomputeSurfaceProfile();
  singleColony.digTips = [];
  const soloQ = singleColony.getQueen();
  soloQ.x = soloCh.x;
  soloQ.y = singleWorld.getChamberFloorYMM(soloCh, soloCh.x) - 0.95;
  const spot = singleColony._findChamberStorageSpot(singleWorld, soloCh, FOOD_TYPE.SEEDS, null, null);
  assert.ok(Math.abs(spot.x - soloQ.x) >= 3.5, `shared-chamber food spot x=${spot.x.toFixed(2)} should stay clear of queen x=${soloQ.x.toFixed(2)}`);

  // 4. Resting underground queen drifts forward toward z = +2.8 to stay visible
  const queen = colony.getQueen();
  queen.x = chDeep.x;
  queen.y = world.getChamberFloorYMM(chDeep, chDeep.x) - 0.95;
  queen.z = -0.6;
  queen.targetX = queen.x;
  queen.targetY = queen.y;
  queen.waypointIds = null;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 80;
  for (let i = 0; i < 40; i++) {
    colony.step(world, 0.1, rng, env);
  }
  assert.ok(queen.z > 2.2 && queen.z <= 3.0, `expected resting queen to drift forward to ~2.8, got z=${queen.z.toFixed(2)}`);
});

test('Physical gravity drops mid-shaft food, undermined seeds, unsupported pile layers, brood, and corpses', () => {
  const { rng, world, colony } = makeStarter(9977);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.0, rng, false);
  const ch = world.carveChamber('royal', entX, entY + 48, 13.5, 6.0, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: ch.x, y: ch.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  const floorY = world.getChamberFloorYMM(ch, entX);

  // 1. Mid-shaft food 30 mm above chamber floor falls smoothly to floorY - restOff
  const midSeed = {
    id: colony._nextFoodId++, type: FOOD_TYPE.SEEDS, x: entX, y: floorY - 30,
    mass: 1, maxMass: 1, carbs: 1, protein: 0.35, water: 0.05,
    ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
  };
  colony.food = [midSeed];
  const prevY0 = midSeed.y;
  colony.step(world, 0.1, rng, env);
  assert.ok(midSeed.y > prevY0, 'mid-shaft food should begin falling immediately');
  assert.ok(midSeed.y < floorY - 20, 'mid-shaft food should accelerate smoothly rather than teleporting');
  for (let i = 0; i < 40; i++) colony.step(world, 0.05, rng, env);
  assert.ok(Math.abs(midSeed.y - (floorY - FOOD_REST_OFFSET_MM.seeds)) < 0.15, `expected landed seed at ${floorY - FOOD_REST_OFFSET_MM.seeds}, got ${midSeed.y}`);
  assert.equal(midSeed._falling, undefined);

  // 2. Excavating floor directly underneath a resting seed causes it to fall onto the new lower floor
  const digX = entX + 5;
  const oldFloor = world.getChamberFloorYMM(ch, digX);
  const digSeed = {
    id: colony._nextFoodId++, type: FOOD_TYPE.SEEDS, x: digX, y: oldFloor - FOOD_REST_OFFSET_MM.seeds,
    mass: 1, maxMass: 1, carbs: 1, protein: 0.35, water: 0.05,
    ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
  };
  colony.food = [digSeed];
  for (let gy = world.mmToCellY(oldFloor - 0.5); gy <= world.mmToCellY(oldFloor + 5.0); gy++) {
    for (let gx = world.mmToCellX(digX - 1.5); gx <= world.mmToCellX(digX + 1.5); gx++) {
      world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
  }
  const newFloor = world.findFloorYMM(digX, digSeed.y, 20);
  assert.ok(newFloor > oldFloor + 3.0);
  for (let i = 0; i < 30; i++) colony.step(world, 0.05, rng, env);
  assert.ok(Math.abs(digSeed.y - (newFloor - FOOD_REST_OFFSET_MM.seeds)) < 0.15, `expected undermined seed at ${newFloor - FOOD_REST_OFFSET_MM.seeds}, got ${digSeed.y}`);

  // 3. Stably cradled 2-layer pile (3-seed triangle + 1 top) stays supported; removing 1 base seed causes upper piece to fall
  const baseY = floorY - FOOD_REST_OFFSET_MM.seeds;
  const cx3 = entX - 4;
  const cz3 = 1.2;
  const mkPileSeed = (x, z) => ({
    id: colony._nextFoodId++, type: FOOD_TYPE.SEEDS, x, y: world.getChamberFloorYMM(ch, x) - FOOD_REST_OFFSET_MM.seeds, z,
    mass: 1, maxMass: 1, carbs: 1, protein: 0.35, water: 0.05,
    ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
  });
  const b1 = mkPileSeed(cx3, cz3);
  const b2 = mkPileSeed(cx3, cz3);
  const b3 = mkPileSeed(cx3, cz3);
  const r1 = getFoodBounds(b1);
  const r2 = getFoodBounds(b2);
  const r3 = getFoodBounds(b3);
  const halfX = (r1.rx + r2.rx) * 0.5 + 0.04;
  const ux = halfX / (Math.min(r1.rx, r2.rx) + r3.rx);
  const dzNeed = Math.sqrt(Math.max(0.25, 1 - ux * ux)) * (Math.max(r1.rz, r2.rz) + r3.rz) + 0.06;
  b1.x = cx3 - halfX; b1.z = cz3 - dzNeed * 0.5;
  b2.x = cx3 + halfX; b2.z = cz3 - dzNeed * 0.5;
  b3.x = cx3; b3.z = cz3 + dzNeed * 0.5;
  for (const bs of [b1, b2, b3]) {
    bs.y = world.getChamberFloorYMM(ch, bs.x) - FOOD_REST_OFFSET_MM.seeds;
  }
  assert.equal(foodPiecesOverlap(b1, b2, 0), false);
  assert.equal(foodPiecesOverlap(b1, b3, 0), false);
  assert.equal(foodPiecesOverlap(b2, b3, 0), false);
  const triBounds = [b1, b2, b3].map((s) => getFoodBounds(s));
  const centZ = (b1.z + b2.z + b3.z) / 3;
  const pTop = mkPileSeed(cx3, centZ);
  const topB = getFoodBounds(pTop);
  const topFloor = world.getChamberFloorYMM(ch, pTop.x);
  const topCeil = world.findCeilingYMM(pTop.x, topFloor - 0.6, 16) ?? (ch.y - ch.ry);
  const settledTop = settleFoodGrainOnPile(pTop, topB, topB.bottomY, topCeil, triBounds, world, null, { maxRollSteps: 48 });
  assert.ok(settledTop && settledTop.supportedBy !== null, 'expected pTop cradled on 3-seed triangle');
  pTop.x = settledTop.x;
  pTop.y = settledTop.simY;
  pTop.z = settledTop.z;
  const cradledY = pTop.y;
  assert.ok(cradledY < baseY - 0.4, `expected cradled pTop elevated above floor (y=${cradledY.toFixed(2)}, base=${baseY.toFixed(2)})`);
  colony.food = [b1, b2, b3, pTop];
  for (const b of [b1, b2, b3]) assert.equal(foodPiecesOverlap(b, pTop, 0), false);
  for (let i = 0; i < 10; i++) colony.step(world, 0.05, rng, env);
  for (const b of [b1, b2, b3]) assert.equal(foodPiecesOverlap(b, pTop, 0), false);
  assert.ok(Math.abs(pTop.y - cradledY) < 0.05, `cradled upper piece should remain supported (expected ${cradledY.toFixed(2)}, got ${pTop.y.toFixed(2)})`);

  // Removing 1 base seed breaks the cradle -> upper piece rolls off onto the floor
  colony.food = [b1, b2, pTop];
  for (let i = 0; i < 40; i++) colony.step(world, 0.05, rng, env);
  const dropFloor1 = world.getChamberFloorYMM(ch, pTop.x) - FOOD_REST_OFFSET_MM.seeds;
  assert.ok(Math.abs(pTop.y - dropFloor1) < 0.15, `upper piece should roll onto floor when 1 cradle seed removed, got y=${pTop.y.toFixed(2)} vs floor=${dropFloor1.toFixed(2)}`);

  // Removing all base seeds also keeps upper piece grounded cleanly
  colony.food = [pTop];
  for (let i = 0; i < 20; i++) colony.step(world, 0.05, rng, env);
  const dropFloor2 = world.getChamberFloorYMM(ch, pTop.x) - FOOD_REST_OFFSET_MM.seeds;
  assert.ok(Math.abs(pTop.y - dropFloor2) < 0.1, `upper piece should stay grounded on floor when base removed, got ${pTop.y}`);

  // 4. Uncarried brood and corpse mid-shaft fall cleanly to floor
  const midBrood = {
    id: colony._nextBroodId++, stage: BROOD_STAGE.EGG, x: entX, y: floorY - 22,
    progress: 0.1, nutrition: 1, drySec: 0, carriedBy: null,
  };
  const midCorpse = {
    id: colony._nextCorpseId++, caste: CASTE.WORKER, x: entX, y: floorY - 18,
    angle: 0, deadSec: 0, onMidden: false, carriedBy: null,
  };
  colony.brood = [midBrood];
  colony.corpses = [midCorpse];
  for (let i = 0; i < 40; i++) colony.step(world, 0.05, rng, env);
  assert.ok(Math.abs(midBrood.y - (floorY - 0.55)) < 0.15, `expected brood on floor, got ${midBrood.y}`);
  assert.ok(Math.abs(midCorpse.y - (floorY - 0.60)) < 0.15, `expected corpse on floor, got ${midCorpse.y}`);
});

test('Doorway stone traversal at 20 Hz: queen crosses to royal chamber and worker exits granary without vibrating', () => {
  const { rng, world, colony } = makeStarter(4421);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);

  // Build main shaft, horizontal granary tunnel, granary (ch_1), and deeper royal (ch_2)
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 50, 4.0, rng, false);
  const ch1 = world.carveChamber('granary', entX + 25, entY + 31, 13.5, 5.6, false);
  const ch2 = world.carveChamber('royal', entX, entY + 49, 13.5, 5.6, false);
  world._carveTunnelSegment(entX, entY + 30, ch1.x - ch1.rx * 0.6, entY + 31, 4.2, rng, false);

  // Place a stone hump on the doorway floor between ch_1 and the main shaft, leaving a ~4.0 mm corridor above it
  const humpX0 = world.mmToCellX(entX + 10);
  const humpX1 = world.mmToCellX(entX + 16);
  const humpTopY = entY + 30.8;
  const humpTopGy = world.mmToCellY(humpTopY);
  const humpBotGy = world.mmToCellY(entY + 35.5);
  const ceilTopGy = world.mmToCellY(entY + 26.8);
  for (let gx = humpX0; gx <= humpX1; gx++) {
    for (let gy = ceilTopGy; gy < humpTopGy; gy++) {
      world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
    for (let gy = humpTopGy; gy <= humpBotGy; gy++) {
      world._setCell(gx, gy, SOIL.STONE, 0, false);
    }
  }
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'shaft_mid', x: entX, y: entY + 16, parentId: 'surface_entry' },
    { id: 'shaft_junc', x: entX, y: entY + 29, parentId: 'shaft_mid' },
    { id: 'door_mid', x: entX + 10, y: entY + 29.8, parentId: 'shaft_junc' },
    { id: 'door_east', x: entX + 19, y: entY + 30.8, parentId: 'door_mid' },
    { id: 'node_ch_1', x: ch1.x, y: ch1.y, parentId: 'door_east' },
    { id: 'shaft_low', x: entX, y: entY + 39, parentId: 'shaft_junc' },
    { id: 'node_ch_2', x: ch2.x, y: ch2.y, parentId: 'shaft_low' },
  ];
  world.repairNavigationNodes();
  colony.digTips = [];

  // Put queen right beside the stone lip on the ch_1 side (reproducing live vibrating pose)
  const queen = colony.getQueen();
  queen.x = entX + 17.5;
  queen.y = humpTopY + 0.5;
  queen.z = 2.8;
  queen.angle = -2.87;
  queen.headAngle = -2.87;
  queen.gasterAngle = -2.87;
  queen.facingLeft = true;
  queen.speed = 0.8;
  queen.turnProgress = -1;
  queen.pauseTimer = 0;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 45;
  colony._constrainBodyInOpenAir(queen, world, 0);
  colony._setDestination(queen, ch2.x, world.getChamberFloorYMM(ch2, ch2.x) - 0.95, world);

  // Put a worker inside ch_1 heading out to the surface after delivery
  const worker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  worker.x = ch1.x - 3.0;
  worker.y = world.getChamberFloorYMM(ch1, ch1.x - 3.0) - 0.85;
  worker.angle = Math.PI;
  worker.headAngle = Math.PI;
  worker.gasterAngle = Math.PI;
  worker.facingLeft = true;
  worker.speed = 0;
  worker.turnProgress = -1;
  worker.pauseTimer = 0;
  worker.carrying = CARRY.NONE;
  worker.state = ANT_STATE.FORAGE;
  worker.stateTimer = 45;
  colony._setDestination(worker, entX, world.getSurfaceYMM(entX) - 0.8, world);

  // Park remaining workers safely away on surface
  for (const a of colony.ants) {
    if (a.id === queen.id || a.id === worker.id) continue;
    a.x = entX + 55;
    a.y = world.getSurfaceYMM(entX + 55) - 0.85;
    a.state = ANT_STATE.REST;
    a.targetX = a.x;
    a.targetY = a.y;
    a.stateTimer = 60;
  }

  let centerViol = 0;
  let headViol = 0;
  let gasterViol = 0;
  let queenReachedCh2 = false;
  let workerReachedShaftTop = false;
  let queenPassedStone = false;

  for (let i = 0; i < 700; i++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
    if (queen.x < entX + 9) queenPassedStone = true;
    if (Math.hypot(queen.x - ch2.x, queen.y - ch2.y) < ch2.rx) {
      queenReachedCh2 = true;
    }
    if (worker.y < entY + 12) {
      workerReachedShaftTop = true;
    }
    for (const a of [queen, worker]) {
      const pts = colony.getAntSegmentPoints(a);
      if (world.isSolidMM(a.x, a.y)) centerViol++;
      if (world.isSolidMM(pts.headX, pts.headY)) headViol++;
      if (world.isSolidMM(pts.gasterX, pts.gasterY)) gasterViol++;
    }
  }

  assert.equal(queenPassedStone, true, `expected queen to crest doorway stone, ended at (${queen.x.toFixed(2)}, ${queen.y.toFixed(2)})`);
  assert.equal(queenReachedCh2, true, `expected queen to reach ch_2 within 35s, ended at (${queen.x.toFixed(2)}, ${queen.y.toFixed(2)})`);
  assert.equal(workerReachedShaftTop, true, `expected worker to exit ch_1 toward surface, ended at (${worker.x.toFixed(2)}, ${worker.y.toFixed(2)})`);
  assert.equal(centerViol, 0, `expected 0 center soil penetrations, got ${centerViol}`);
  assert.equal(headViol, 0, `expected 0 head soil penetrations, got ${headViol}`);
  assert.equal(gasterViol, 0, `expected 0 gaster soil penetrations, got ${gasterViol}`);
});

test('Post-delivery REST routing, underground FORAGE launch, HARVEST retarget, and stair-stepped vertical shaft descent', () => {
  const { rng, world, colony } = makeStarter(7722);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);

  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 50, 4.0, rng, false);
  const ch1 = world.carveChamber('granary', entX + 24, entY + 30, 13.5, 5.6, false);
  const ch2 = world.carveChamber('royal', entX, entY + 48, 13.5, 5.6, false);
  world._carveTunnelSegment(entX, entY + 30, ch1.x - ch1.rx * 0.5, entY + 30, 4.2, rng, false);

  // Add realistic 0.5 mm stair-steps along the left wall of the vertical shaft
  const leftWallX = entX - 2.5;
  for (let y = entY + 8; y <= entY + 24; y += 1.0) {
    const gx = world.mmToCellX(leftWallX);
    const gy = world.mmToCellY(y);
    world._setCell(gx, gy, SOIL.SAND, 10, false);
  }
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'shaft_mid', x: entX, y: entY + 18, parentId: 'surface_entry' },
    { id: 'shaft_junc', x: entX, y: entY + 30, parentId: 'shaft_mid' },
    { id: 'node_ch_1', x: ch1.x, y: ch1.y, parentId: 'shaft_junc' },
    { id: 'node_ch_2', x: ch2.x, y: ch2.y, parentId: 'shaft_junc' },
  ];
  world.repairNavigationNodes();
  colony.digTips = [];

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const wDeliver = workers[0];
  const wForage = workers[1];
  const wHarvestA = workers[2];
  const wHarvestB = workers[3];
  const wShaft = workers[4];

  // Park unused ants on the far right surface
  for (const a of colony.ants) {
    if ([wDeliver.id, wForage.id, wHarvestA.id, wHarvestB.id, wShaft.id].includes(a.id)) continue;
    a.x = entX + 70;
    a.y = world.getSurfaceYMM(entX + 70) - 0.85;
    a.state = ANT_STATE.REST;
    a.targetX = a.x;
    a.targetY = a.y;
    a.stateTimer = 80;
  }

  // (a) Worker finishing RETURN_FOOD in ch_1 with NO surface food immediately routes to ch_2 (REST)
  const deliveredSeed = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: ch1.x,
    y: ch1.y,
    mass: 1,
    maxMass: 1,
    carbs: 1,
    protein: 0.3,
    water: 0.05,
    ageSec: 0,
    spoilSec: 21 * DAY_SEC,
    evapSec: null,
    spoiled: false,
    stored: false,
    onMidden: false,
    portable: true,
    carriedBy: wDeliver.id,
  };
  colony.food = [deliveredSeed];
  wDeliver.x = ch1.x;
  wDeliver.y = world.getChamberFloorYMM(ch1, ch1.x) - 0.85;
  wDeliver.carrying = CARRY.SEED;
  wDeliver.carryingId = deliveredSeed.id;
  wDeliver.carryingMeta = 1;
  wDeliver.state = ANT_STATE.RETURN_FOOD;
  wDeliver.targetX = ch1.x;
  wDeliver.targetY = wDeliver.y;
  wDeliver.stateTimer = 80;
  wDeliver.pauseTimer = 0;
  wDeliver.turnProgress = -1;
  const delivStartX = wDeliver.x;
  const delivStartY = wDeliver.y;

  // (b) Underground worker transitioning to FORAGE with stale underground target launches upward immediately
  wForage.x = ch2.x + 2;
  wForage.y = world.getChamberFloorYMM(ch2, ch2.x + 2) - 0.85;
  wForage.state = ANT_STATE.FORAGE;
  wForage.targetX = wForage.x;
  wForage.targetY = wForage.y;
  wForage.waypointIds = null;
  wForage.detourPoints = null;
  wForage.stateTimer = 30;
  wForage.pauseTimer = 0;
  wForage.turnProgress = -1;

  // (c) Two workers in HARVEST targeting the same piece when a second piece is 6 mm away
  const hX1 = entX - 42;
  const hX2 = entX - 48;
  const food1 = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: hX1,
    y: world.getSurfaceYMM(hX1) - FOOD_REST_OFFSET_MM.seeds,
    mass: 1, maxMass: 1, carbs: 1, protein: 0.3, water: 0.05,
    ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: false, onMidden: false, portable: true, carriedBy: null,
  };
  const food2 = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: hX2,
    y: world.getSurfaceYMM(hX2) - FOOD_REST_OFFSET_MM.seeds,
    mass: 1, maxMass: 1, carbs: 1, protein: 0.3, water: 0.05,
    ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: false, onMidden: false, portable: true, carriedBy: null,
  };
  // Place harvest pieces on the far left surface after checking (a) — use a dedicated step loop below for clean isolation
  wHarvestA.x = hX1 + 1.0;
  wHarvestA.y = world.getSurfaceYMM(hX1 + 1.0) - 0.85;
  wHarvestA.angle = Math.PI;
  wHarvestA.facingLeft = true;
  wHarvestA.state = ANT_STATE.HARVEST;
  wHarvestA.targetX = food1.x;
  wHarvestA.targetY = food1.y;
  wHarvestA.stateTimer = 45;
  wHarvestA.pauseTimer = 0;
  wHarvestA.turnProgress = -1;

  wHarvestB.x = hX1 + 1.5;
  wHarvestB.y = world.getSurfaceYMM(hX1 + 1.5) - 0.85;
  wHarvestB.angle = Math.PI;
  wHarvestB.facingLeft = true;
  wHarvestB.state = ANT_STATE.HARVEST;
  wHarvestB.targetX = food1.x;
  wHarvestB.targetY = food1.y;
  wHarvestB.stateTimer = 45;
  wHarvestB.pauseTimer = 0;
  wHarvestB.turnProgress = -1;

  // (d) Worker walking slowly (REST) down a stair-stepped vertical shaft
  wShaft.x = entX - 1.2;
  wShaft.y = entY + 8.5;
  wShaft.angle = Math.PI * 0.5;
  wShaft.headAngle = Math.PI * 0.5;
  wShaft.gasterAngle = Math.PI * 0.5;
  wShaft.facingLeft = false;
  wShaft.state = ANT_STATE.REST;
  wShaft.stateTimer = 40;
  wShaft.pauseTimer = 0;
  wShaft.turnProgress = -1;
  colony._setDestination(wShaft, ch2.x, world.getChamberFloorYMM(ch2, ch2.x) - 0.85, world);
  const shaftStartY = wShaft.y;

  // Step 1 tick to check immediate (a) RETURN_FOOD -> REST routing and (b) underground FORAGE launch
  colony.step(world, 0.05, rng, env, 1_700_000_000_000);
  assert.equal(wDeliver.state, ANT_STATE.REST, 'expected post-delivery worker with no surface food to enter REST');
  assert.ok(
    Math.hypot(wDeliver.targetX - ch2.x, wDeliver.targetY - ch2.y) < ch2.rx,
    `expected post-delivery REST target inside royal ch_2, got (${wDeliver.targetX.toFixed(1)}, ${wDeliver.targetY.toFixed(1)})`
  );
  assert.ok(
    wForage.targetY <= world.getSurfaceYMM(wForage.targetX) + 4,
    `expected underground FORAGE worker to launch toward surface immediately, got targetY=${wForage.targetY.toFixed(1)}`
  );

  // Now add the two surface food pieces for (c) HARVEST retarget check
  colony.food.push(food1, food2);
  let secondPickedUp = false;
  for (let i = 1; i <= 120; i++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
    if (wHarvestB.carrying === CARRY.SEED && wHarvestB.carryingId === food2.id) {
      secondPickedUp = true;
    }
    if (wHarvestA.carrying === CARRY.SEED && wHarvestA.carryingId === food2.id) {
      secondPickedUp = true;
    }
  }
  assert.equal(secondPickedUp, true, 'expected second HARVEST worker to retarget and pick up nearby second seed within 6s');
  assert.ok(
    Math.hypot(wDeliver.x - delivStartX, wDeliver.y - delivStartY) > 5.0,
    `expected post-delivery worker to move > 5 mm away from drop-off spot, moved ${Math.hypot(wDeliver.x - delivStartX, wDeliver.y - delivStartY).toFixed(2)}`
  );

  // Run remaining 9s (total 15s = 300 ticks) for stair-stepped vertical shaft descent check
  for (let i = 121; i <= 300; i++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
  }
  assert.ok(
    wShaft.y - shaftStartY > 10.0,
    `expected REST worker to descend > 10 mm down stair-stepped shaft in 15s, moved ${(wShaft.y - shaftStartY).toFixed(2)}`
  );
});

test('Natural food pickup and deposit: zero cross-chamber jump, jaw-aligned drop, Z continuity, and pickup/put-down pauses', () => {
  const { rng, world, colony } = makeStarter(9988);
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const granary = world.carveChamber('granary', entX + 20, entY + 34, 15, 6.2, false);
  world._carveTunnelSegment(entX, entY + 34, granary.x - granary.rx * 0.5, entY + 34, 4.2, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'shaft_junc', x: entX, y: entY + 34, parentId: 'surface_entry' },
    { id: 'node_ch_1', x: granary.x, y: granary.y, parentId: 'shaft_junc' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  // 1. Crowded granary center (6 stored seeds spanning center X) — worker must walk to open spot, never teleport across chamber
  colony.food = [];
  for (let i = 0; i < 6; i++) {
    const cx = granary.x - 1.0 + (i % 2) * 1.1;
    const fy = world.getChamberFloorYMM(granary, cx) - FOOD_REST_OFFSET_MM.seeds - Math.floor(i / 2) * 0.62;
    colony.food.push({
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: cx,
      y: fy,
      z: 1.7,
      mass: 1,
      maxMass: 1,
      carbs: 1,
      protein: 0.35,
      water: 0.05,
      ageSec: 0,
      spoilSec: 21 * DAY_SEC,
      evapSec: null,
      spoiled: false,
      stored: true,
      onMidden: false,
      portable: true,
      carriedBy: null,
    });
  }

  const carriedSeed = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: granary.x - 1.2,
    y: granary.y,
    z: 1.5,
    mass: 1,
    maxMass: 1,
    carbs: 1,
    protein: 0.35,
    water: 0.05,
    ageSec: 0,
    spoilSec: 21 * DAY_SEC,
    evapSec: null,
    spoiled: false,
    stored: false,
    onMidden: false,
    portable: true,
    carriedBy: null,
  };
  colony.food.push(carriedSeed);

  const worker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  for (const a of colony.ants) {
    if (a.id === worker.id) continue;
    a.x = entX + 65;
    a.y = world.getSurfaceYMM(entX + 65) - 0.85;
    a.state = ANT_STATE.REST;
    a.stateTimer = 80;
  }

  worker.x = granary.x - 0.5;
  worker.y = world.getChamberFloorYMM(granary, worker.x) - 0.85;
  worker.z = 1.65;
  worker.angle = 0;
  worker.facingLeft = false;
  worker.carrying = CARRY.SEED;
  worker.carryingId = carriedSeed.id;
  worker.carryingMeta = 1;
  carriedSeed.carriedBy = worker.id;
  worker.state = ANT_STATE.RETURN_FOOD;
  worker.targetX = granary.x;
  worker.targetY = world.getChamberFloorYMM(granary, granary.x) - 0.85;
  worker.stateTimer = 80;
  worker.pauseTimer = 0;
  worker.pauseKind = 0;
  worker.turnProgress = -1;
  resolvePhysicalCollisions(colony, world, 0.05, { iterations: 16 });

  let depositTick = -1;
  let workerXAtDrop = 0;
  let workerZAtDrop = 0;
  let pauseKindAtDrop = 0;
  let pauseTimerAtDrop = 0;
  let resumedAfterPause = false;

  for (let i = 0; i < 120; i++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
    if (depositTick < 0 && carriedSeed.carriedBy === null) {
      depositTick = i;
      workerXAtDrop = worker.x;
      workerZAtDrop = worker.z;
      pauseKindAtDrop = worker.pauseKind;
      pauseTimerAtDrop = worker.pauseTimer;
    } else if (depositTick >= 0 && i > depositTick + 12 && worker.pauseTimer <= 0 && worker.pauseKind === 0) {
      resumedAfterPause = true;
    }
  }

  assert.ok(depositTick >= 0, 'expected worker to walk to open granary spot and deposit seed');
  assert.ok(
    Math.abs(carriedSeed.x - workerXAtDrop) <= 3.0,
    `seed jumped ${Math.abs(carriedSeed.x - workerXAtDrop).toFixed(2)} mm from worker jaws on deposit (expected <= 3.0 mm)`
  );
  assert.ok(Number.isFinite(carriedSeed.z), 'deposited seed must persist finite z coordinate');
  assert.ok(
    Math.abs(carriedSeed.z - workerZAtDrop) <= 0.35,
    `seed z=${carriedSeed.z} snapped away from worker z=${workerZAtDrop}`
  );
  assert.equal(pauseKindAtDrop, 5, 'deposit must trigger natural put-down pauseKind=5');
  assert.ok(pauseTimerAtDrop > 0.2, `expected pauseTimer > 0.2s on deposit, got ${pauseTimerAtDrop}`);
  assert.equal(resumedAfterPause, true, 'worker must resume moving smoothly after put-down pause');

  // 2. Surface pickup aligns worker Z toward seed Z, waits until within 2.6 mm, and triggers pauseKind=4
  const pickX = entX - 38;
  const pickSeed = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: pickX,
    y: world.getSurfaceYMM(pickX) - FOOD_REST_OFFSET_MM.seeds,
    z: 1.6,
    mass: 1,
    maxMass: 1,
    carbs: 1,
    protein: 0.35,
    water: 0.05,
    ageSec: 0,
    spoilSec: 21 * DAY_SEC,
    evapSec: null,
    spoiled: false,
    stored: false,
    onMidden: false,
    portable: true,
    carriedBy: null,
  };
  colony.food.push(pickSeed);

  const picker = colony.ants.find((a) => a.caste === CASTE.WORKER && a.id !== worker.id);
  picker.energy = 0.9;
  picker.carrying = CARRY.NONE;
  picker.carryingId = null;
  picker.x = pickX + 6.0;
  picker.y = world.getSurfaceYMM(pickX + 6.0) - 0.85;
  picker.z = -1.2;
  picker.angle = Math.PI;
  picker.facingLeft = true;
  picker.state = ANT_STATE.HARVEST;
  picker.targetX = pickSeed.x;
  picker.targetY = pickSeed.y;
  picker.stateTimer = 60;
  picker.pauseTimer = 0;
  picker.pauseKind = 0;
  picker.turnProgress = -1;

  let pickupDist = Infinity;
  let pickPauseKind = 0;
  let pickPauseTimer = 0;
  let zMovedCloser = false;

  for (let i = 0; i < 100; i++) {
    const prevZDiff = Math.abs(picker.z - pickSeed.z);
    colony.step(world, 0.05, rng, env, 1_700_000_010_000 + i * 50);
    if (pickSeed.carriedBy === null && Math.abs(picker.z - pickSeed.z) < prevZDiff - 0.01) {
      zMovedCloser = true;
    }
    if (pickSeed.carriedBy === picker.id) {
      pickupDist = Math.abs(picker.x - pickX);
      pickPauseKind = picker.pauseKind;
      pickPauseTimer = picker.pauseTimer;
      break;
    }
  }

  assert.equal(pickSeed.carriedBy, picker.id, 'picker should pick up target surface seed');
  assert.equal(zMovedCloser, true, 'picker must smoothly drift z toward seed z before pickup');
  assert.ok(pickupDist <= 2.75, `expected pickup within mandible reach (<= 2.75 mm), got ${pickupDist.toFixed(2)} mm`);
  assert.equal(pickPauseKind, 4, 'pickup must trigger natural grasp pauseKind=4');
  assert.ok(pickPauseTimer > 0.2, `expected pauseTimer > 0.2s on pickup, got ${pickPauseTimer}`);
});

test('Outward pheromone trail following uses Deneubourg choice, walks to far tip without reversing, and gates non-food trail laying', () => {
  const { rng, world, colony } = makeStarter(12001);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 32, 4.0, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 32, 14, 6.0, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  // 1. Place seed patch 55 mm right of entrance (beyond 15 mm direct seed odor range) & lay trail from entrance to patch
  const patchX = entX + 55;
  const [seed] = colony.addFood(world, FOOD_TYPE.SEEDS, patchX, rng);
  for (let dx = 2; dx <= 52; dx += 2) {
    world.depositPheromone('trail', entX + dx, world.getSurfaceYMM(entX + dx), 0.72);
  }
  // Weak competing trail on the left
  for (let dx = 2; dx <= 20; dx += 2) {
    world.depositPheromone('trail', entX - dx, world.getSurfaceYMM(entX - dx), 0.08);
  }

  // Verify Deneubourg nonlinear choice overwhelmingly selects the stronger right trail
  let choseRight = 0;
  for (let i = 0; i < 60; i++) {
    if (colony._chooseTrailDirectionFromEntrance(world, rng) === 1) choseRight++;
  }
  assert.ok(choseRight >= 48, `expected strong Deneubourg preference for right trail, got ${choseRight}/60`);

  // Naive outgoing forager at entrance follows the trail outward all the way to the distant patch
  const scout = colony.ants.find((a) => a.caste === CASTE.WORKER);
  scout.x = entX + 1.0;
  scout.y = world.getSurfaceYMM(entX + 1.0) - 0.8;
  scout.z = 0;
  scout.angle = 0;
  scout.facingLeft = false;
  scout.state = ANT_STATE.FORAGE;
  scout.memoryFoodX = null;
  scout.memoryFoodStrength = 0;
  scout._trailFollowDir = 0;
  scout.targetX = scout.x;
  scout.targetY = scout.y;
  scout.stateTimer = 0;
  scout.greetCooldown = 999;

  for (const a of colony.ants) {
    if (a.id === scout.id || a.caste === CASTE.QUEEN) continue;
    a.x = entX - 75;
    a.y = world.getSurfaceYMM(entX - 75) - 0.8;
    a.state = ANT_STATE.REST;
    a.stateTimer = 999;
  }

  // Without trail, food at +55 mm must NOT be directly telepathically detected at entrance
  world.pheromoneTrail.fill(0);
  assert.equal(colony._findBestFood(scout, world), null, 'distant seed at +55 mm must be outside direct odor range');
  // Restore right trail and walk outward
  for (let dx = 2; dx <= 52; dx += 2) {
    world.depositPheromone('trail', entX + dx, world.getSurfaceYMM(entX + dx), 0.72);
  }

  let reachedPatch = false;
  let maxX = scout.x;
  let minXAfterLaunch = Infinity;
  for (let i = 0; i < 400; i++) {
    colony.step(world, 0.1, rng, env);
    if (scout.x > maxX) maxX = scout.x;
    if (maxX > entX + 14 && scout.state === ANT_STATE.FORAGE && scout.x < minXAfterLaunch) {
      minXAfterLaunch = scout.x;
    }
    if (scout.state === ANT_STATE.HARVEST || scout.carrying === CARRY.SEED || Math.abs(scout.x - patchX) < 16) {
      reachedPatch = true;
      break;
    }
  }
  assert.ok(colony.stats.trailRecruits >= 1, 'expected trailRecruits stat to increment');
  assert.ok(reachedPatch, `expected forager to follow trail outward to distant seed patch (+55 mm), maxX=${maxX.toFixed(1)}, entX=${entX.toFixed(1)}`);
  assert.ok(minXAfterLaunch >= entX + 10, `forager reversed toward entrance peak during outward trail following (minX=${minXAfterLaunch.toFixed(1)})`);
  assert.ok(seed, 'seed fixture exists');

  // 2. Non-food returns (water drinking & royal-chamber housekeeping) must NOT lay pheromoneTrail
  scout.x = entX - 75;
  scout.y = world.getSurfaceYMM(entX - 75) - 0.8;
  scout.state = ANT_STATE.REST;
  scout.carrying = CARRY.NONE;
  scout.carryingId = null;
  scout._layFoodTrail = false;
  scout.stateTimer = 999;
  world.pheromoneTrail.fill(0);
  const drinker = colony.ants.find((a) => a.caste === CASTE.WORKER && a.id !== scout.id);
  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = world.getChamberFloorYMM(royal, royal.x) - 0.95;
  queen.hydration = 0.45;
  drinker.x = world.waterDish.x + world.waterDish.widthMM * 0.5;
  drinker.y = world.getWaterDishRimYMM() - 0.8;
  drinker.hydration = 0.4;
  drinker.state = ANT_STATE.DRINK;
  drinker.targetX = drinker.x;
  drinker.targetY = drinker.y;
  drinker.carrying = CARRY.NONE;
  drinker._layFoodTrail = false;
  drinker.stateTimer = 40;
  for (let i = 0; i < 40; i++) {
    colony.step(world, 0.1, rng, env);
  }
  assert.equal(drinker.state, ANT_STATE.RETURN_FOOD, 'thirsty queen should prompt returning water carrier');
  assert.equal(drinker._layFoodTrail, false, 'water return must not set _layFoodTrail');
  let maxWaterTrail = 0;
  for (let i = 0; i < world.pheromoneTrail.length; i++) {
    if (world.pheromoneTrail[i] > maxWaterTrail) maxWaterTrail = world.pheromoneTrail[i];
  }
  assert.equal(maxWaterTrail, 0, `water carrier must not deposit recruitment trail, got max=${maxWaterTrail}`);
});

test('Home pheromone biases exploration and brood pheromone guides nurses to brood chamber', () => {
  const { rng, world, colony } = makeStarter(12002);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 42, 4.0, rng, false);
  const chLeft = world.carveChamber('living', entX - 24, entY + 42, 13, 5.6, false);
  const chRight = world.carveChamber('nursery', entX + 24, entY + 42, 13, 5.6, false);
  world._carveTunnelSegment(entX, entY + 42, chLeft.x + 8, chLeft.y, 4.0, rng, false);
  world._carveTunnelSegment(entX, entY + 42, chRight.x - 8, chRight.y, 4.0, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'shaft_bot', x: entX, y: entY + 42, parentId: 'surface_entry' },
    { id: 'node_ch_1', x: chLeft.x, y: chLeft.y, parentId: 'shaft_bot' },
    { id: 'node_ch_2', x: chRight.x, y: chRight.y, parentId: 'shaft_bot' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  world.moisture.fill(0.7);

  // Surface home odor directional bias
  world.pheromoneHome.fill(0);
  world.depositPheromone('home', entX - 8, world.getSurfaceYMM(entX - 8), 0.6);
  assert.equal(colony._sampleSurfaceHomeDir(world, entX), -1, 'home odor peak left should bias direction -1');

  // Brood pheromone in chRight attracts young resting nurse & guides brood tending
  world.pheromoneBrood.fill(0);
  const larvaLeft = {
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.EGG,
    x: chLeft.x,
    y: world.getChamberFloorYMM(chLeft, chLeft.x) - 0.55,
    progress: 0.1,
    nutrition: 1,
    drySec: 0,
    carriedBy: null,
  };
  const larvaRight = {
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.EGG,
    x: chRight.x,
    y: world.getChamberFloorYMM(chRight, chRight.x) - 0.55,
    progress: 0.1,
    nutrition: 1,
    drySec: 0,
    carriedBy: null,
  };
  colony.brood = [larvaLeft, larvaRight];
  world._paintFieldDisk(world.pheromoneBrood, chRight.x, chRight.y, 16, 0.85);

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const [nurse, retinueA, retinueB] = workers;
  const queen = colony.getQueen();
  queen.x = chLeft.x - 40;
  queen.y = chLeft.y;
  // Fill queen's retinue so the unassigned nurse tends brood guided by brood pheromone
  for (const r of [retinueA, retinueB]) {
    r.state = ANT_STATE.NURSE;
    r.x = queen.x + 2.5;
    r.y = queen.y;
    r.stateTimer = 999;
  }
  nurse.ageSec = 6 * DAY_SEC;
  nurse.x = entX;
  nurse.y = entY + 42;
  nurse.state = ANT_STATE.NURSE;
  nurse.stateTimer = 0;
  nurse.targetX = nurse.x;
  nurse.targetY = nurse.y;
  nurse.queenTendCooldown = 999;

  let choseRightBrood = 0;
  for (let i = 0; i < 12; i++) {
    nurse.x = entX;
    nurse.y = entY + 42;
    nurse.targetX = nurse.x;
    nurse.targetY = nurse.y;
    nurse.state = ANT_STATE.NURSE;
    nurse.stateTimer = 0;
    nurse.pauseTimer = 0;
    colony.step(world, 0.1, rng, env);
    if (nurse.targetX > entX + 6) choseRightBrood++;
  }
  assert.ok(choseRightBrood >= 1, `expected brood pheromone in chRight to attract nurse, got ${choseRightBrood}`);
});

test('Tactile communication: antennation, queen-scent relay, tactile alarm, allogrooming, brood grooming, and liquid trophallaxis', () => {
  const { rng, world, colony } = makeStarter(12003);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 34, 15, 6.2, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  world.moisture.fill(0.7);
  const floorY = world.getChamberFloorYMM(royal, royal.x);

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const queen = colony.getQueen();
  queen.x = royal.x + 8;
  queen.y = floorY - 0.95;
  queen.z = 2.0;
  queen.speed = 0;
  queen.state = ANT_STATE.REST;
  queen.pauseTimer = 0;
  queen.turnProgress = -1;

  // Park unused workers on surface
  for (const a of workers.slice(4)) {
    a.x = entX + 75;
    a.y = world.getSurfaceYMM(entX + 75) - 0.8;
    a.state = ANT_STATE.REST;
    a.stateTimer = 999;
  }

  // 1. Returning food-laden worker antennates resting worker, raising forageStimulus & relaying queen scent
  const [retW, waitW, alarmW, groomW] = workers;
  retW.x = royal.x - 4.0;
  retW.y = floorY - 0.8;
  retW.z = 2.0;
  retW.angle = 0;
  retW.facingLeft = false;
  retW.state = ANT_STATE.RETURN_FOOD;
  retW.carrying = CARRY.SEED;
  retW.cropCarbs = 0.7;
  retW.greetCooldown = 0;
  retW.pauseTimer = 0;
  retW.turnProgress = -1;
  retW.queenContactAgeSec = 10; // freshly touched queen
  retW.targetX = royal.x + 4;
  retW.targetY = floorY - 0.8;

  waitW.x = royal.x - 1.5;
  waitW.y = floorY - 0.8;
  waitW.z = 1.6;
  waitW.angle = 0;
  waitW.facingLeft = false;
  waitW.state = ANT_STATE.REST;
  waitW.speed = 0;
  waitW.greetCooldown = 0;
  waitW.pauseTimer = 0;
  waitW.turnProgress = -1;
  waitW.forageStimulus = 0;
  waitW.queenContactAgeSec = 9999;

  for (let i = 0; i < 12; i++) {
    colony.step(world, 0.05, rng, env);
    if (colony.stats.antennationCount >= 1) break;
  }
  assert.ok(colony.stats.antennationCount >= 1, 'expected returning worker to antennate resting worker');
  assert.equal(retW.pauseKind, 2, 'antennating worker should enter pauseKind=2');
  assert.ok(waitW.forageStimulus >= 0.5, `expected antennation to raise waitW forageStimulus, got ${waitW.forageStimulus}`);
  assert.ok(waitW.queenContactAgeSec < 300, `expected queen cuticular scent relay, got ${waitW.queenContactAgeSec}`);

  // 2. Tactile alarm propagation with ZERO alarm pheromone in the air
  world.pheromoneAlarm.fill(0);
  alarmW.x = royal.x - 9.0;
  alarmW.y = floorY - 0.8;
  alarmW.z = 1.8;
  alarmW.angle = 0;
  alarmW.facingLeft = false;
  alarmW.alarmTimer = 3.0;
  alarmW.pauseTimer = 0;
  alarmW.turnProgress = -1;
  alarmW.targetX = royal.x - 2.0;
  alarmW.targetY = floorY - 0.8;
  waitW.x = royal.x - 7.0;
  waitW.y = floorY - 0.8;
  waitW.z = 1.8;
  waitW.alarmTimer = 0;
  waitW.pauseTimer = 0;
  colony._tryAntennationEncounter(alarmW, world, rng, queen);
  assert.ok(waitW.alarmTimer > 1.0, `expected tactile alarm contact transfer, got ${waitW.alarmTimer}`);

  // 3. Allogrooming (callow worker receives grooming: pauseKind=6 / pauseKind=7)
  groomW.x = royal.x - 6.0;
  groomW.y = floorY - 0.8;
  groomW.z = 1.5;
  groomW.angle = 0;
  groomW.headAngle = 0;
  groomW.gasterAngle = 0;
  groomW.facingLeft = false;
  groomW.speed = 0;
  groomW.carrying = CARRY.NONE;
  groomW.alarmTimer = 0;
  groomW.pauseTimer = 0;
  groomW.turnProgress = -1;
  groomW.allogroomCooldown = 0;
  groomW.queenContactAgeSec = 20;

  waitW.x = royal.x - 3.6;
  waitW.y = floorY - 0.8;
  waitW.z = 1.5;
  waitW.ageSec = 3600; // callow worker!
  waitW.speed = 0;
  waitW.pauseTimer = 0;
  waitW.turnProgress = -1;
  waitW.alarmTimer = 0;

  let groomed = false;
  for (let i = 0; i < 20; i++) {
    groomW.allogroomCooldown = 0;
    if (colony._tryAllogrooming(groomW, world, rng)) {
      groomed = true;
      break;
    }
  }
  assert.equal(groomed, true, 'expected worker to allogroom nearby callow nestmate');
  assert.equal(groomW.pauseKind, 6);
  assert.equal(waitW.pauseKind, 7);
  assert.ok(colony.stats.allogroomCount >= 1);

  // 4. Brood grooming reduces drySec and increments broodGroomCount
  const dryEgg = {
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.EGG,
    x: royal.x - 5.2,
    y: floorY - 0.55,
    progress: 0.2,
    nutrition: 1.0,
    drySec: 1200,
    carriedBy: null,
  };
  colony.brood = [dryEgg];
  waitW.x = entX + 75;
  waitW.y = world.getSurfaceYMM(entX + 75) - 0.8;
  waitW.state = ANT_STATE.REST;
  waitW.stateTimer = 999;
  retW.x = entX + 72;
  retW.y = world.getSurfaceYMM(entX + 72) - 0.8;
  retW.state = ANT_STATE.REST;
  retW.stateTimer = 999;
  alarmW.x = entX + 69;
  alarmW.y = world.getSurfaceYMM(entX + 69) - 0.8;
  alarmW.state = ANT_STATE.REST;
  alarmW.alarmTimer = 0;
  alarmW.stateTimer = 999;
  groomW.state = ANT_STATE.NURSE;
  groomW.pauseTimer = 0;
  groomW.pauseKind = 0;
  groomW.allogroomCooldown = 0;
  groomW.cropProtein = 0;
  groomW.cropCarbs = 0;
  groomW.hydration = 0.7;
  queen.cropProtein = 0.9;
  queen.energy = 0.9;
  queen.hydration = 0.9;
  for (let i = 0; i < 25; i++) {
    groomW.allogroomCooldown = 0;
    groomW.pauseTimer = 0;
    colony.step(world, 0.05, rng, env);
    if (colony.stats.broodGroomCount >= 1) break;
  }
  assert.ok(colony.stats.broodGroomCount >= 1, 'expected nurse to groom nearby brood');
  assert.ok(dryEgg.drySec < 1200, `expected brood grooming to reduce drySec, got ${dryEgg.drySec}`);

  // 5. Liquid crop (CARRY.NONE) routes in front of thirsty queen & hydrates her progressively via jaw contact; solid wall blocks through-wall trophallaxis
  queen.x = royal.x - 2;
  queen.y = world.getChamberFloorYMM(royal, queen.x) - 0.95;
  queen.z = 2.0;
  queen.targetX = queen.x;
  queen.targetY = queen.y;
  queen.targetZ = queen.z;
  queen.angle = 0;
  queen.headAngle = 0;
  queen.gasterAngle = 0;
  queen.facingLeft = false;
  queen.hydration = 0.42;
  queen.state = ANT_STATE.REST;
  queen.turnProgress = -1;
  queen.speed = 0;
  queen.pauseTimer = 0;
  retW.carrying = CARRY.NONE;
  retW.carryingId = null;
  retW.hydration = 0.96;
  retW.x = queen.x + 6.5;
  retW.y = world.getChamberFloorYMM(royal, retW.x) - 0.8;
  retW.z = 2.0;
  retW.angle = Math.PI;
  retW.headAngle = Math.PI;
  retW.gasterAngle = Math.PI;
  retW.facingLeft = true;
  retW.speed = 0;
  retW.pauseTimer = 0;
  retW.greetCooldown = 999;
  retW._trophCooldown = 0;
  retW.state = ANT_STATE.RETURN_FOOD;
  retW.turnProgress = -1;
  colony._routeReturnFoodToChamber(retW, world, null, rng, queen);
  colony.step(world, 0.05, rng, env);
  assert.equal(queen.hydration < 0.45, true, `expected hydration not to jump before mouth contact, got ${queen.hydration}`);
  for (let i = 0; i < 120; i++) {
    colony.step(world, 0.05, rng, env);
    if (queen.hydration > 0.55 && queen.state !== ANT_STATE.TROPHALLAXIS) break;
  }
  assert.ok(queen.hydration > 0.55, `expected liquid carrier to hydrate thirsty queen via gradual trophallaxis, got ${queen.hydration}`);

  // Solid stone barrier between worker and queen blocks _findTrophallaxisPartner and _canEngageTrophallaxis
  const wallX = Math.round(queen.x + 2.5);
  for (let gy = world.mmToCellY(floorY - 4); gy <= world.mmToCellY(floorY + 1); gy++) {
    world._setCell(world.mmToCellX(wallX), gy, SOIL.STONE, 100, false);
  }
  queen.state = ANT_STATE.REST;
  queen.hydration = 0.40;
  queen.angle = 0;
  queen.facingLeft = false;
  queen.turnProgress = -1;
  retW.state = ANT_STATE.REST;
  retW.x = queen.x + 5.28;
  retW.y = world.getChamberFloorYMM(royal, retW.x) - 0.8;
  retW.z = queen.z;
  retW.angle = Math.PI;
  retW.facingLeft = true;
  retW.hydration = 0.95;
  retW.turnProgress = -1;
  assert.equal(
    colony._findTrophallaxisPartner(retW, queen, world),
    null,
    'solid stone wall must block through-wall trophallaxis'
  );
});

test('Queen tending: royal retinue grooms/antennates, feeds proactively, places fresh egg at gaster, guards during tap, and round-trips serialization', () => {
  const { rng, world, colony } = makeStarter(12004);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 34, 15, 6.2, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  world.moisture.fill(0.72);
  const floorY = world.getChamberFloorYMM(royal, royal.x);

  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = floorY - 0.95;
  queen.z = 2.0;
  queen.angle = 0;
  queen.facingLeft = false;
  queen.speed = 0;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 999;
  queen.energy = 0.88;
  queen.cropProtein = 0.82;
  queen.hydration = 0.88;
  queen.pauseTimer = 0;
  queen.turnProgress = -1;

  // 1. Retinue nurse near queen grooms/antennates her and resets queenContactAgeSec
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const [attendant, feeder] = workers;
  for (const a of workers.slice(2)) {
    a.x = entX + 75;
    a.y = world.getSurfaceYMM(entX + 75) - 0.8;
    a.state = ANT_STATE.REST;
    a.stateTimer = 999;
  }
  attendant.x = queen.x + 3.0;
  attendant.y = floorY - 0.8;
  attendant.z = 2.0;
  attendant.angle = Math.PI;
  attendant.facingLeft = true;
  attendant.state = ANT_STATE.NURSE;
  attendant.carrying = CARRY.NONE;
  attendant.pauseTimer = 0;
  attendant.turnProgress = -1;
  attendant.queenTendCooldown = 0;
  attendant.queenContactAgeSec = 800;
  attendant.stateTimer = 20;

  let tended = false;
  for (let i = 0; i < 30; i++) {
    attendant.queenTendCooldown = 0;
    attendant.pauseTimer = 0;
    colony.step(world, 0.05, rng, env);
    if (colony.stats.queenTendCount >= 1) {
      tended = true;
      break;
    }
  }
  assert.equal(tended, true, 'expected retinue nurse to groom the queen (queenTendCount >= 1)');
  assert.ok(attendant.queenContactAgeSec < 5, `expected queen contact to reset queenContactAgeSec, got ${attendant.queenContactAgeSec}`);

  // 2. Nurse ALREADY holding >= 0.25 cropProtein proactively brings it to a protein-hungry queen
  queen.cropProtein = 0.35;
  queen.state = ANT_STATE.REST;
  feeder.x = queen.x - 8.5;
  feeder.y = floorY - 0.8;
  feeder.z = 2.0;
  feeder.angle = 0;
  feeder.facingLeft = false;
  feeder.state = ANT_STATE.NURSE;
  feeder.carrying = CARRY.NONE;
  feeder.cropProtein = 0.65;
  feeder.pauseTimer = 0;
  feeder.turnProgress = -1;
  feeder.stateTimer = 0;
  colony.step(world, 0.1, rng, env);
  assert.ok(
    Math.abs(feeder.targetX - queen.x) <= 6.0 && (feeder.targetX - queen.x) > 4.0,
    `expected feeder already holding protein to target in front of queen, targetX=${feeder.targetX.toFixed(2)}, qx=${queen.x.toFixed(2)}`
  );

  // 3. Fresh egg spawns near queen's gaster tip and emits brood pheromone immediately
  world.pheromoneBrood.fill(0);
  colony.brood = [];
  colony._queenEggTimer = BIO.QUEEN_EGG_INTERVAL_SEC + 10;
  queen.energy = 0.90;
  queen.cropProtein = 0.85;
  const pts = colony.getAntSegmentPoints(queen);
  colony._stepQueen(queen, world, 1.0, rng, Date.now());
  assert.equal(colony.brood.length, 1, 'queen should lay a fresh egg');
  const egg = colony.brood[0];
  assert.equal(egg.freshLaid, true);
  assert.ok(Math.abs(egg.x - pts.gasterX) < 3.0, `expected egg near gasterX=${pts.gasterX.toFixed(1)}, got ${egg.x.toFixed(1)}`);
  assert.ok(world.getPheromone('brood', egg.x, egg.y) > 0.15, 'freshly laid egg should emit brood pheromone');

  // 4. Glass tap near queen keeps retinue nurse guarding instead of hopping away
  attendant.x = queen.x + 3.2;
  attendant.y = floorY - 0.8;
  attendant.state = ANT_STATE.NURSE;
  attendant.targetX = attendant.x;
  attendant.targetY = attendant.y;
  colony.applyStimulus(world, { type: 'tap', x: queen.x, y: queen.y }, rng, env);
  assert.ok(attendant.alarmTimer > 0, 'retinue nurse should feel alarm from tap');
  assert.ok(Math.abs(attendant.targetX - queen.x) <= 5.0, `retinue nurse should hold near queen during tap, targetX=${attendant.targetX.toFixed(1)}, qx=${queen.x.toFixed(1)}`);

  // 5. Backward-compatible serialization/deserialization preserves new stats & handles legacy checkpoints
  const saved = JSON.parse(JSON.stringify(colony.serialize()));
  const restored = new Colony();
  restored.deserialize(saved);
  assert.equal(restored.stats.queenTendCount, colony.stats.queenTendCount);
  assert.equal(typeof restored.ants[0].queenContactAgeSec, 'number');

  // Legacy checkpoint without new fields loads safely
  delete saved.stats.antennationCount;
  delete saved.stats.allogroomCount;
  delete saved.stats.queenTendCount;
  delete saved.stats.broodGroomCount;
  delete saved.stats.trailRecruits;
  for (const a of saved.ants) {
    delete a.queenContactAgeSec;
    delete a.allogroomCooldown;
    delete a.queenTendCooldown;
    delete a._trailFollowDir;
    delete a._trailSearchTimer;
    delete a._trailEndSearchX;
    delete a._layFoodTrail;
  }
  const legacy = new Colony();
  legacy.deserialize(saved);
  assert.equal(legacy.stats.antennationCount, 0);
  assert.equal(legacy.stats.queenTendCount, 0);
  assert.equal(typeof legacy.ants[0].queenContactAgeSec, 'number');
  assert.equal(legacy.ants[0]._trailFollowDir, 0);
  assert.equal(legacy.ants[0]._layFoodTrail, false);
});

test('Realistic nest expansion scales target space, unlocks >7 chambers across both wings, respects MAX_CHAMBERS, and keeps nodes out of rock', () => {
  const { rng, world, colony } = makeStarter(4242);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);

  // Target open cells scale with living ants + brood and cap at MAX_EXCAVATED_CELLS
  const tStarter = colony._getTargetOpenCells();
  colony.brood.push({ id: 900, stage: BROOD_STAGE.EGG, x: entX, y: entY, progress: 0, nutrition: 1, drySec: 0, carriedBy: null });
  assert.equal(colony._getTargetOpenCells(), tStarter + BIO.NEST_OPEN_CELLS_PER_BROOD);
  colony.ants[1].state = ANT_STATE.DEAD;
  assert.equal(colony._getTargetOpenCells(), tStarter + BIO.NEST_OPEN_CELLS_PER_BROOD - BIO.NEST_OPEN_CELLS_PER_ANT);
  colony.ants[1].state = ANT_STATE.REST;
  assert.equal(colony._getDesiredActiveDigTips(), 1);

  // Grow to a mature colony (~140 workers) and confirm parallel tips & MAX_EXCAVATED_CELLS cap
  for (let i = 0; i < 40; i++) {
    colony.ants.push(colony._createAnt(CASTE.WORKER, entX, entY - 0.8, 0, 35 * DAY_SEC, rng));
  }
  assert.equal(colony._getDesiredActiveDigTips(), 2);
  for (let i = 0; i < 90; i++) {
    colony.ants.push(colony._createAnt(CASTE.WORKER, entX, entY - 0.8, 0, 35 * DAY_SEC, rng));
  }
  assert.equal(colony._getDesiredActiveDigTips(), 3);
  assert.ok(colony._getTargetOpenCells() <= BIO.MAX_EXCAVATED_CELLS, 'target open cells should cap at MAX_EXCAVATED_CELLS');

  // Carve a founding shaft + royal chamber so expansion proceeds directly through _maintainDigTips + _excavateAtTip
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 38, 4.0, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 38, 14.5, 6.0, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'shaft_mid', x: entX, y: entY + 19, parentId: 'surface_entry' },
    { id: 'node_ch_1', x: royal.x, y: royal.y + royal.ry * 0.2, parentId: 'shaft_mid' },
  ];
  world.recomputeSurfaceProfile();
  world.recountOpenCells();
  colony.digTips = [];

  let maxParallelTips = 0;
  for (let step = 0; step < 8000; step++) {
    if (step % 15 === 0) {
      colony._maintainDigTips(world, rng);
    }
    if (colony.digTips.length > maxParallelTips) maxParallelTips = colony.digTips.length;
    if (colony.digTips.length === 0) {
      colony._maintainDigTips(world, rng);
      if (colony.digTips.length === 0) break;
    }
    const active = [...colony.digTips];
    for (const tip of active) {
      if (colony.digTips.includes(tip)) {
        colony._excavateAtTip(world, tip, rng, 1_700_000_000_000 + step * 1000);
      }
    }
    if (world.getSubterraneanOpenCells() >= colony._getTargetOpenCells() && world.chambers.length >= 10) {
      break;
    }
  }

  assert.ok(maxParallelTips >= 2, `expected parallel dig tips for mature colony, got max=${maxParallelTips}`);
  assert.ok(world.chambers.length > 7, `expected expansion past old 7-chamber cap, got ${world.chambers.length}`);
  assert.ok(world.chambers.length <= BIO.MAX_CHAMBERS, `expected chambers <= ${BIO.MAX_CHAMBERS}, got ${world.chambers.length}`);

  const leftCh = world.chambers.filter((c) => c.x < entX - 10).length;
  const rightCh = world.chambers.filter((c) => c.x > entX + 10).length;
  assert.ok(leftCh >= 1 && rightCh >= 1, `expected chambers on both wings of entranceX=${entX}, got left=${leftCh}, right=${rightCh}`);
  for (const n of world.shaftNodes) {
    const s = world.getSoilMM(n.x, n.y);
    assert.ok(s !== SOIL.STONE && s !== SOIL.GRAVEL, `node ${n.id} placed inside rock (soil=${s})`);
  }
});

test('Chamber enlargement grows existing chamber, connecting tunnel shortens graph path, and sanitizeLoadedState cleans invalid tips', () => {
  const { rng, world, colony } = makeStarter(5151);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);

  // Clean loam canvas so enlargement and connector geometry are deterministic
  for (let gy = world.mmToCellY(entY + 12); gy <= world.mmToCellY(190); gy++) {
    for (let gx = world.mmToCellX(25); gx <= world.mmToCellX(295); gx++) {
      world._setCell(gx, gy, SOIL.LOAM, 80, false);
    }
  }
  world.recomputeSurfaceProfile();

  // 1. Chamber enlargement grows rx/ry without adding a chamber
  const ch1 = world.carveChamber('royal', entX, entY + 42, 13.0, 5.5, false);
  const ch2 = world.carveChamber('granary', entX - 65, entY + 42, 13.0, 5.5, false);
  const ch3 = world.carveChamber('nursery', entX + 65, entY + 42, 13.0, 5.5, false);
  world._carveTunnelSegment(entX, entY - 0.5, entX, ch1.y, 4.0, rng, false);
  world._carveTunnelSegment(ch1.x, ch1.y, ch2.x, ch2.y, 4.0, rng, false);
  world._carveTunnelSegment(ch1.x, ch1.y, ch3.x, ch3.y, 4.0, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: ch1.x, y: ch1.y, parentId: 'surface_entry' },
    { id: 'node_ch_2', x: ch2.x, y: ch2.y, parentId: 'node_ch_1' },
    { id: 'node_ch_3', x: ch3.x, y: ch3.y, parentId: 'node_ch_1' },
  ];
  world.recountOpenCells();
  colony.digTips = [];

  const origRx = ch1.rx;
  const origRy = ch1.ry;
  const spawnedEnlarge = colony._spawnChamberEnlargement(world, rng);
  assert.equal(spawnedEnlarge, true, 'expected _spawnChamberEnlargement to succeed with 3 clear chambers');
  const enlargeTip = colony.digTips[0];
  assert.ok(enlargeTip.enlargeChamberId, 'enlargement tip should set enlargeChamberId');
  const targetCh = world.chambers.find((c) => c.id === enlargeTip.enlargeChamberId);
  const targetOrigRx = targetCh.rx;
  const targetOrigRy = targetCh.ry;
  for (let i = 0; i < 600 && colony.digTips.length > 0; i++) {
    colony._excavateAtTip(world, enlargeTip, rng, 1_700_000_000_000 + i * 500);
  }
  assert.equal(world.chambers.length, 3, 'enlargement must not add a duplicate chamber');
  assert.ok(targetCh.rx > targetOrigRx && targetCh.rx <= BIO.MAX_CHAMBER_RX, `expected enlarged rx (${targetOrigRx} -> ${targetCh.rx})`);
  assert.ok(targetCh.ry > targetOrigRy && targetCh.ry <= BIO.MAX_CHAMBER_RY, `expected enlarged ry (${targetOrigRy} -> ${targetCh.ry})`);
  assert.equal(origRx, 13.0);
  assert.equal(origRy, 5.5);

  // 2. Connecting tunnel links spatially close, graph-distant chambers in a U-shape
  const ch4 = world.carveChamber('living', entX - 24, entY + 86, 12.5, 5.5, false);
  const ch5 = world.carveChamber('living', entX + 24, entY + 86, 12.5, 5.5, false);
  world._carveTunnelSegment(ch2.x, ch2.y, ch4.x, ch4.y, 4.0, rng, false);
  world._carveTunnelSegment(ch3.x, ch3.y, ch5.x, ch5.y, 4.0, rng, false);
  world.shaftNodes.push(
    { id: 'node_ch_4', x: ch4.x, y: ch4.y, parentId: 'node_ch_2' },
    { id: 'node_ch_5', x: ch5.x, y: ch5.y, parentId: 'node_ch_3' }
  );
  world.recountOpenCells();

  const pathDistOf = () => {
    const { byId } = colony._buildNodeGraph(world);
    const p = colony._findNodePath(world, 'node_ch_4', 'node_ch_5');
    if (!p) return Infinity;
    let sum = 0;
    for (let k = 0; k < p.length - 1; k++) {
      const a = byId.get(p[k]);
      const b = byId.get(p[k + 1]);
      sum += Math.hypot(b.x - a.x, b.y - a.y);
    }
    return sum;
  };
  const beforePathDist = pathDistOf();
  const spawnedConn = colony._spawnConnectingTunnel(world, rng);
  assert.equal(spawnedConn, true, 'expected _spawnConnectingTunnel to link ch_4 and ch_5');
  const connTip = colony.digTips[0];
  assert.equal(connTip.isConnector, true);
  for (let i = 0; i < 600 && colony.digTips.length > 0; i++) {
    colony._excavateAtTip(world, connTip, rng, 1_700_000_000_000 + i * 500);
  }
  const afterPathDist = pathDistOf();
  assert.ok(afterPathDist < beforePathDist * 0.65, `expected connecting tunnel to shorten path (${beforePathDist.toFixed(1)} -> ${afterPathDist.toFixed(1)})`);

  // 3. sanitizeLoadedState removes invalid enlargeChamberId / goalChamberId tips
  colony.digTips = [
    { id: 901, mode: 'chamber', enlargeChamberId: 'ch_nonexistent', x: ch1.x, y: ch1.y, angle: 0, parentNodeId: 'node_ch_1' },
    { id: 902, mode: 'tunnel', isConnector: true, goalChamberId: 'ch_gone', x: ch1.x, y: ch1.y, angle: 0, parentNodeId: 'node_ch_1' },
  ];
  colony.sanitizeLoadedState(world);
  assert.equal(colony.digTips.length, 0, 'invalid enlargeChamberId/goalChamberId tips should be removed on load');
});

test('Spoil apron widens with excavated volume while avoiding dish and midden, and _selectRestChamber distributes workers', () => {
  const { rng, world, colony } = makeStarter(6262);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);

  world._subterraneanOpenCells = 3000;
  let smallSum = 0;
  for (let i = 0; i < 120; i++) {
    const dx = colony._chooseSpoilDumpX(world, rng);
    assert.ok(Math.abs(dx - world.waterDish.x) >= world.waterDish.widthMM * 0.5 + 2.0, `dumpX ${dx} too close to water dish`);
    assert.ok(Math.abs(dx - world.middenX) >= 16, `dumpX ${dx} too close to midden`);
    smallSum += Math.abs(dx - entX);
  }

  world._subterraneanOpenCells = 32000;
  let largeSum = 0;
  for (let i = 0; i < 120; i++) {
    const dx = colony._chooseSpoilDumpX(world, rng);
    assert.ok(Math.abs(dx - world.waterDish.x) >= world.waterDish.widthMM * 0.5 + 2.0, `dumpX ${dx} too close to water dish`);
    assert.ok(Math.abs(dx - world.middenX) >= 16, `dumpX ${dx} too close to midden`);
    largeSum += Math.abs(dx - entX);
  }
  assert.ok(largeSum / 120 > smallSum / 120 + 8, `expected wider crater apron for large burrow: small=${(smallSum / 120).toFixed(1)}, large=${(largeSum / 120).toFixed(1)}`);

  // Distribute 40 workers (mix of nurses and older workers) across living, nursery, and royal chambers, avoiding granary
  world.chambers = [
    { id: 'ch_1', type: 'royal', x: entX, y: entY + 60, rx: 14, ry: 6, floorY: entY + 63.5 },
    { id: 'ch_2', type: 'granary', x: entX - 45, y: entY + 35, rx: 14, ry: 5.5, floorY: entY + 38.2 },
    { id: 'ch_3', type: 'nursery', x: entX + 45, y: entY + 70, rx: 14, ry: 6, floorY: entY + 73.5 },
    { id: 'ch_4', type: 'living', x: entX - 50, y: entY + 80, rx: 14, ry: 6, floorY: entY + 83.5 },
  ];
  colony.ants = [];
  const distCounts = new Map();
  for (let i = 0; i < 40; i++) {
    const age = i < 16 ? 10 * DAY_SEC : 45 * DAY_SEC;
    const w = colony._createAnt(CASTE.WORKER, entX, entY + 60, 0, age, rng);
    colony.ants.push(w);
    const chosen = colony._selectRestChamber(w, world, rng);
    assert.notEqual(chosen.type, 'granary', 'workers should avoid resting in granary when other chambers exist');
    distCounts.set(chosen.id, (distCounts.get(chosen.id) || 0) + 1);
  }
  assert.ok((distCounts.get('ch_3') || 0) >= 5, `expected workers in nursery, got ${distCounts.get('ch_3') || 0}`);
  assert.ok((distCounts.get('ch_4') || 0) >= 5, `expected workers in living chamber, got ${distCounts.get('ch_4') || 0}`);
  assert.ok((distCounts.get('ch_1') || 0) < 28, `expected resting workers distributed out of royal chamber, got ${distCounts.get('ch_1') || 0}`);
});

test('Tight-circle U-turns move continuously along a circular arc, pack tr, and round-trip legacy checkpoints', () => {
  const { rng, world, colony } = makeStarter(13001);
  const engine = new SimulationEngine({ seed: 13001 });
  const worker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  const x0 = world.entranceX + 35;
  worker.x = x0;
  worker.y = world.getSurfaceYMM(x0) - 0.8;
  worker.z = -1.6;
  worker.angle = 0;
  worker.headAngle = 0;
  worker.gasterAngle = 0;
  worker.facingLeft = false;
  worker.surfacePlane = 0;
  worker.turnProgress = -1;
  worker.carrying = CARRY.NONE;
  worker.alarmTimer = 0;

  assert.equal(colony._startPivotTurn(worker, Math.PI, world, rng, { toFacingLeft: true }), true);
  assert.ok(worker.turnRadius >= 1.3, `expected worker turnRadius >= 1.3, got ${worker.turnRadius}`);
  const packed = engine._packAnt(worker);
  assert.equal(typeof packed.tr, 'number');
  assert.ok(packed.tr >= 1.3, `expected packed tr >= 1.3, got ${packed.tr}`);

  const startZ = worker.z;
  let maxX = worker.x;
  let prevZ = worker.z;
  let zReversals = 0;
  let minSpeed = Infinity;
  for (let i = 0; i < 40 && worker.turnProgress >= 0; i++) {
    colony._stepPivotTurn(worker, 0.05, world);
    maxX = Math.max(maxX, worker.x);
    if (worker.z < prevZ - 1e-4) zReversals++;
    prevZ = worker.z;
    if (worker.turnProgress >= 0) minSpeed = Math.min(minSpeed, worker.speed);
  }
  assert.equal(worker.turnProgress, -1, 'expected turn to complete');
  assert.ok(maxX - x0 >= 1.0, `expected forward X excursion >= 1.0 mm at apex, got ${(maxX - x0).toFixed(2)}`);
  assert.ok(Math.abs(worker.x - x0) < 0.6, `expected return near x0=${x0.toFixed(2)}, got ${worker.x.toFixed(2)}`);
  assert.ok(worker.z - startZ >= 2.5, `expected lateral Z displacement >= 2.5 mm, got ${(worker.z - startZ).toFixed(2)}`);
  assert.equal(zReversals, 0, `expected monotonic Z arc with 0 backward reversals, got ${zReversals}`);
  assert.ok(minSpeed > 0.5, `expected continuous speed > 0.5 mm/s during turn, got ${minSpeed.toFixed(2)}`);

  // Legacy checkpoint without turnRadius/turnFwdRadius/turnOnSurface/turnSurfacePlane loads cleanly
  const saved = JSON.parse(JSON.stringify(colony.serialize()));
  for (const a of saved.ants) {
    delete a.turnRadius;
    delete a.turnFwdRadius;
    delete a.turnOnSurface;
    delete a.turnSurfacePlane;
  }
  const legacy = new Colony();
  legacy.deserialize(saved);
  assert.ok(legacy.ants[0].turnRadius >= 0.55);
  assert.ok(legacy.ants[0].turnFwdRadius >= 0.45);
  assert.equal(legacy.ants[0].turnOnSurface, false);
  assert.equal(legacy.ants[0].turnSurfacePlane, 0);
});

test('Queen stability & worker posture in crowded royal chamber: no Z ping-pong, floor pop, trophallaxis pitch-over, or facing-away head-down poses', () => {
  const { rng, world, colony } = makeStarter(13002);
  const env = { light: 0.1, phase: 'night', tempC: 21.5 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 42, 4.0, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 42, 15.0, 6.2, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  world.moisture.fill(0.7);
  const floorY = world.getChamberFloorYMM(royal, royal.x);

  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = floorY - 0.95;
  queen.z = 2.45;
  queen.angle = 0;
  queen.headAngle = 0;
  queen.gasterAngle = 0;
  queen.facingLeft = false;
  queen.speed = 0;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 999;
  queen.energy = 0.85;
  queen.cropProtein = 0.80;
  queen.hydration = 0.85;
  queen.targetX = queen.x;
  queen.targetY = queen.y;
  queen.pauseTimer = 0;
  queen.turnProgress = -1;

  // 1. Repeated trophallaxis with worker facing AWAY must never pitch angle downward or invert facingLeft
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const giver = workers[0];
  giver.x = queen.x - 4.0;
  giver.y = world.getChamberFloorYMM(royal, giver.x) - 0.8;
  giver.z = 2.4;
  giver.angle = Math.PI;
  giver.headAngle = Math.PI;
  giver.gasterAngle = Math.PI;
  giver.facingLeft = true;
  giver.cropCarbs = 0.9;
  giver.cropProtein = 0.9;
  for (let i = 0; i < 6; i++) {
    queen.energy = 0.6;
    queen.cropProtein = 0.4;
    giver.cropCarbs = 0.9;
    giver.cropProtein = 0.9;
    colony._performTrophallaxis(giver, queen, world, rng);
    const cosAlign = Math.cos(giver.angle) * (giver.facingLeft ? -1 : 1);
    assert.ok(cosAlign > 0.85, `trophallaxis #${i} inverted/pitched giver angle=${giver.angle.toFixed(2)} fl=${giver.facingLeft}`);
    assert.ok(Math.abs(angleDiffRad(giver.angle, giver.headAngle)) <= 0.46);
  }

  // 2. Crowd 10 workers around queen inside royal chamber; verify zero Z ping-pong, floor pop, or bad worker poses
  workers.slice(0, 10).forEach((w, i) => {
    const off = (i - 4.5) * 2.1;
    w.x = royal.x + off;
    w.y = world.getChamberFloorYMM(royal, w.x) - 0.8;
    w.z = 2.0 + ((i % 3) - 1) * 0.5;
    w.angle = off < 0 ? 0 : Math.PI;
    w.headAngle = w.angle;
    w.gasterAngle = w.angle;
    w.facingLeft = off >= 0;
    w.state = i < 5 ? ANT_STATE.NURSE : ANT_STATE.REST;
    w.stateTimer = 25;
    w.targetX = w.x;
    w.targetY = w.y;
    w.waypointIds = null;
    w.detourPoints = null;
    w.pauseTimer = 0;
    w.pauseKind = 0;
    w.queenTendCooldown = 0;
    w.allogroomCooldown = 0;
    w.greetCooldown = 0;
    w.turnProgress = -1;
  });
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 999;
  queen.pauseTimer = 0;
  queen.pauseKind = 0;

  let minQY = queen.y;
  let maxQY = queen.y;
  let prevQZ = queen.z;
  let lastDz = 0;
  let flipsZ = 0;
  for (let t = 0; t < 300; t++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + t * 50);
    minQY = Math.min(minQY, queen.y);
    maxQY = Math.max(maxQY, queen.y);
    const dz = queen.z - prevQZ;
    if (Math.abs(dz) > 0.02) {
      if (lastDz && dz * lastDz < 0) flipsZ++;
      lastDz = dz;
    }
    prevQZ = queen.z;

    for (const w of workers.slice(0, 10)) {
      if (Math.hypot(w.x - queen.x, w.y - queen.y) > 10) continue;
      if (w.pauseKind === 3 || w.pauseKind === 6 || w.pauseKind === 7) {
        const flex = Math.abs(angleDiffRad(w.angle, w.headAngle));
        assert.ok(flex <= 0.45, `excessive head bend (${flex.toFixed(2)}) on worker #${w.id} pa=${w.pauseKind}`);
      }
      if (w.speed < 0.25 && w.turnProgress < 0 && Math.abs(Math.sin(w.angle)) < 0.65) {
        const align = Math.cos(w.angle) * (w.facingLeft ? -1 : 1);
        assert.ok(align >= -0.4, `worker #${w.id} upside-down near queen: angle=${w.angle.toFixed(2)} fl=${w.facingLeft}`);
      }
    }
  }
  assert.ok(flipsZ <= 2, `expected calm stationary queen with flipsZ <= 2, got ${flipsZ}`);
  assert.ok(maxQY - minQY < 0.35, `expected queen grounded without floor popping, dy=${(maxQY - minQY).toFixed(2)}`);
});

test('Queen 3D gaster envelope: dual-sphere collision, curved-wall/ceiling clearance, and live-style royal margins', () => {
  const { rng, world, colony } = makeStarter(14004);
  const env = { light: 0.15, phase: 'night', tempC: 21.5 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 50, 4.0, rng, false);
  const royal = world.carveChamber('royal', entX + 20, entY + 49, 13.5, 5.6, false);
  world._carveTunnelSegment(entX, entY + 49, royal.x - royal.rx * 0.5, royal.y, 4.0, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  world.moisture.fill(0.7);

  // 1. Dual gaster spheres scale with physogastry and reach >= 5.8 mm behind queen.x when fed
  const queen = colony.getQueen();
  const floorY = world.getChamberFloorYMM(royal, royal.x);
  queen.x = royal.x - 1.15;
  queen.y = floorY - 0.95;
  queen.z = 2.8;
  queen.angle = Math.PI;
  queen.headAngle = Math.PI;
  queen.gasterAngle = Math.PI;
  queen.facingLeft = true;
  queen.surfacePlane = 0;
  queen.turnProgress = -1;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 999;
  queen.targetX = queen.x;
  queen.targetY = queen.y;
  queen.cropCarbs = 0;
  queen.cropProtein = 0;
  const unfedSpheres = getAntBodySpheres(queen);
  assert.equal(unfedSpheres.length, 4, 'expected 4 spheres for queen (head, thorax, gaster, gasterTip)');
  assert.deepEqual(unfedSpheres.map((s) => s.part), ['head', 'thorax', 'gaster', 'gasterTip']);

  queen.cropCarbs = 0.6;
  queen.cropProtein = 0.5;
  const fedSpheres = getAntBodySpheres(queen);
  assert.equal(fedSpheres.length, 4);
  assert.ok(fedSpheres[2].r > unfedSpheres[2].r, 'expected main gaster sphere to grow with physogastry');
  assert.ok(fedSpheres[3].r > unfedSpheres[3].r, 'expected tip gaster sphere to grow with physogastry');
  const rearExtent = Math.max(...fedSpheres.map((s) => s.x + s.r - queen.x));
  assert.ok(rearExtent >= 5.8, `expected fed queen rear sphere reach >= 5.8 mm, got ${rearExtent.toFixed(2)}`);

  // Turning pose also emits 4 finite spheres
  queen.turnProgress = 0.35;
  queen.turnFromAngle = Math.PI;
  queen.turnToAngle = 0;
  queen.turnFromFacingLeft = true;
  queen.turnToFacingLeft = false;
  queen.turnDir = 1;
  const turnSpheres = getAntBodySpheres(queen);
  assert.equal(turnSpheres.length, 4);
  for (const sp of turnSpheres) {
    assert.ok(Number.isFinite(sp.x) && Number.isFinite(sp.y) && Number.isFinite(sp.z));
  }
  queen.turnProgress = -1;

  // 2. Place engorged queen facing left near the curved right wall (matching live slot-b.antfarm)
  queen.x = royal.x + royal.rx - 4.2;
  queen.y = world.getChamberFloorYMM(royal, queen.x) - 0.95;
  queen.targetX = queen.x;
  queen.targetY = queen.y;
  colony.sanitizeLoadedState(world);
  for (let i = 0; i < 40; i++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
  }
  const s = 4.45;
  const cropFull = Math.min(1, (queen.cropCarbs || 0) + (queen.cropProtein || 0));
  const physo = 1 + cropFull * 0.26;
  const gRx = 0.54 * physo * s;
  const gRy = 0.36 * physo * s;
  const dir = queen.facingLeft ? -1 : 1;
  const ga = queen.gasterAngle ?? queen.angle;
  const upX = Math.sin(queen.angle) * dir;
  const upY = -Math.cos(queen.angle) * dir;
  const gcX = queen.x - Math.cos(ga) * (0.65 * s) + upX * (0.2665 * s);
  const gcY = queen.y - Math.sin(ga) * (0.65 * s) + upY * (0.2665 * s);
  let hits = 0;
  let samples = 0;
  for (let u = -1; u <= 1; u += 0.1) {
    for (let v = -1; v <= 1; v += 0.1) {
      if (u * u + v * v > 1) continue;
      samples++;
      if (world.isSolidMM(gcX + u * gRx, gcY + v * gRy)) hits++;
    }
  }
  assert.equal(hits, 0, `expected 0 solid hits across fed queen 3D gaster ellipse (${hits}/${samples})`);

  // 3. Workers and stored food placed 4.5-5.5 mm behind the queen are resolved with 0 sphere overlaps
  queen.x = royal.x - 1.0;
  queen.y = world.getChamberFloorYMM(royal, queen.x) - 0.95;
  queen.z = 2.0;
  queen.angle = Math.PI;
  queen.headAngle = Math.PI;
  queen.gasterAngle = Math.PI;
  queen.facingLeft = true;
  queen.cropCarbs = 0.6;
  queen.cropProtein = 0.5;
  queen.targetX = queen.x;
  queen.targetY = queen.y;
  const wBehind = colony.ants.find((a) => a.caste === CASTE.WORKER);
  wBehind.x = queen.x + 4.8;
  wBehind.y = world.getChamberFloorYMM(royal, wBehind.x) - 0.80;
  wBehind.z = 2.0;
  wBehind.angle = Math.PI;
  wBehind.facingLeft = true;
  wBehind.state = ANT_STATE.REST;
  wBehind.stateTimer = 999;
  wBehind.turnProgress = -1;
  colony.food = [{
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: queen.x + 5.2,
    y: world.getChamberFloorYMM(royal, queen.x + 5.2) - FOOD_REST_OFFSET_MM.seeds,
    z: 2.0,
    mass: 1.0, maxMass: 1.0, carbs: 1.0, protein: 0.35, water: 0.05,
    ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
  }];
  resolvePhysicalCollisions(colony, world, 0.05, { iterations: 36 });
  assert.equal(antsOverlap(queen, wBehind, 0), false, 'worker behind queen should not overlap dual gaster spheres');
  const seedObj = collectSolidObjects(colony).find((o) => o.ref === colony.food[0]);
  assert.ok(seedObj, 'expected stored seed solid object');
  assert.equal(antOverlapsObject(queen, seedObj, 0), false, 'stored food behind queen should not overlap dual gaster spheres');
});

test('Granary separation: side-branch retry, upper-granary priority, role promotion, rerouting, housekeeping, and queen food avoidance', () => {
  const env = { light: 0.85, phase: 'day', tempC: 22.0 };

  // 1a. Starter side-branch granary tries opposite side when one side is blocked by SOIL.STONE
  {
    const { rng, world, colony } = makeStarter(7101);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    // Clean loam underground so only our placed stone blocks the left side
    for (let gy = world.mmToCellY(entY + 12); gy <= world.mmToCellY(160); gy++) {
      for (let gx = world.mmToCellX(entX - 60); gx <= world.mmToCellX(entX + 60); gx++) {
        world._setCell(gx, gy, SOIL.LOAM, 80, false);
      }
    }
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 24, 4.0, rng, false);
    const blockY0 = entY + 16;
    const blockY1 = entY + 32;
    for (let gy = world.mmToCellY(blockY0); gy <= world.mmToCellY(blockY1); gy++) {
      for (let gx = world.mmToCellX(entX - 18); gx <= world.mmToCellX(entX - 2.5); gx++) {
        world._setCell(gx, gy, SOIL.STONE, 100, false);
      }
    }
    const shaftTip = colony.digTips[0];
    shaftTip.x = entX;
    shaftTip.y = entY + 23.5;
    shaftTip.branchLenMM = 23.5;
    shaftTip.lastNodeX = entX;
    shaftTip.lastNodeY = entY + 13;
    shaftTip.angle = Math.PI * 0.5;
    shaftTip.sideGranarySpawned = false;
    for (let i = 0; i < 60 && !shaftTip.sideGranarySpawned; i++) {
      colony._excavateAtTip(world, shaftTip, rng, 1_700_000_000_000 + i * 200);
    }
    const granTip = colony.digTips.find((t) => t.chamberType === 'granary');
    assert.ok(granTip, 'expected starter side-branch granary to spawn on the open right side when left is stone-blocked');
    assert.ok(Math.cos(granTip.angle) > 0.5, `expected right-side granary branch, angle=${granTip.angle.toFixed(2)}`);
  }

  // 1b. When both sides are rock-blocked at depth 24, sideGranarySpawned stays false and retries deeper
  {
    const { rng, world, colony } = makeStarter(7102);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    for (let gy = world.mmToCellY(entY + 12); gy <= world.mmToCellY(160); gy++) {
      for (let gx = world.mmToCellX(entX - 60); gx <= world.mmToCellX(entX + 60); gx++) {
        world._setCell(gx, gy, SOIL.LOAM, 80, false);
      }
    }
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 38, 4.0, rng, false);
    // Block both sides at depth 22..29, leaving depth 30+ open
    for (let gy = world.mmToCellY(entY + 22); gy <= world.mmToCellY(entY + 29); gy++) {
      for (let gx = world.mmToCellX(entX - 18); gx <= world.mmToCellX(entX - 3.5); gx++) {
        world._setCell(gx, gy, SOIL.STONE, 100, false);
      }
      for (let gx = world.mmToCellX(entX + 3.5); gx <= world.mmToCellX(entX + 18); gx++) {
        world._setCell(gx, gy, SOIL.STONE, 100, false);
      }
    }
    const shaftTip = colony.digTips[0];
    shaftTip.x = entX;
    shaftTip.y = entY + 24.5;
    shaftTip.branchLenMM = 24.5;
    shaftTip.lastNodeX = entX;
    shaftTip.lastNodeY = entY + 15;
    shaftTip.angle = Math.PI * 0.5;
    shaftTip.targetLenMM = 60;
    shaftTip.sideGranarySpawned = false;
    // First node at ~25 mm depth is blocked on both sides -> must NOT mark sideGranarySpawned
    for (let i = 0; i < 40 && shaftTip.y < entY + 28; i++) {
      colony._excavateAtTip(world, shaftTip, rng, 1_700_000_000_000 + i * 200);
    }
    assert.equal(shaftTip.sideGranarySpawned, false, 'both-sides stone block should leave sideGranarySpawned=false');
    // Continue deeper past the rock band -> retries and spawns granary
    for (let i = 0; i < 200 && !shaftTip.sideGranarySpawned; i++) {
      colony._excavateAtTip(world, shaftTip, rng, 1_700_000_010_000 + i * 200);
    }
    assert.equal(shaftTip.sideGranarySpawned, true, 'expected granary retry to succeed deeper past rock band');
    assert.ok(colony.digTips.some((t) => t.chamberType === 'granary'));
  }

  // 2. _maintainDigTips prioritizes granary when 1-chamber colony has only royal; _reconcileChamberRoles promotes shallow non-royal
  {
    const { rng, world, colony } = makeStarter(7103);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    for (let gy = world.mmToCellY(entY + 12); gy <= world.mmToCellY(170); gy++) {
      for (let gx = world.mmToCellX(entX - 80); gx <= world.mmToCellX(entX + 80); gx++) {
        world._setCell(gx, gy, SOIL.LOAM, 80, false);
      }
    }
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 56, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 56, 14.0, 5.8, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'shaft_upper', x: entX, y: entY + 26, parentId: 'surface_entry' },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'shaft_upper' },
    ];
    world.recomputeSurfaceProfile();
    world.recountOpenCells();
    colony.digTips = [];
    colony._maintainDigTips(world, rng);
    assert.ok(colony.digTips.some((t) => t.chamberType === 'granary'), 'expected _maintainDigTips to prioritize upper granary tip');

    // Deep royal (> 48 mm) + shallow living chamber (< 58 mm) -> promote shallow living to granary
    const shallowLiving = world.carveChamber('living', entX + 34, entY + 32, 13.0, 5.4, false);
    colony._reconcileChamberRoles(world);
    assert.equal(royal.type, 'royal', 'deep royal chamber should stay royal');
    assert.equal(shallowLiving.type, 'granary', 'shallow non-royal chamber should promote to granary when none exists');
  }

  // 3. RETURN_FOOD reroutes stale royal target to granary; Stage 2 loop recovery never redirects solid food into royal
  {
    const { rng, world, colony } = makeStarter(7104);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 54, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 54, 14.5, 6.0, false);
    const granary = world.carveChamber('granary', entX + 32, entY + 30, 13.5, 5.6, false);
    world._carveTunnelSegment(entX, entY + 30, granary.x - granary.rx * 0.5, granary.y, 4.0, rng, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'shaft_mid', x: entX, y: entY + 30, parentId: 'surface_entry' },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'shaft_mid' },
      { id: 'node_ch_2', x: granary.x, y: granary.y, parentId: 'shaft_mid' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];

    const seed = {
      id: colony._nextFoodId++, type: FOOD_TYPE.SEEDS, x: entX, y: entY + 12, z: 1.5,
      mass: 1, maxMass: 1, carbs: 1, protein: 0.35, water: 0.05,
      ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: false, onMidden: false, portable: true, carriedBy: null,
    };
    colony.food = [seed];
    const w = colony.ants.find((a) => a.caste === CASTE.WORKER);
    w.x = entX;
    w.y = entY + 12;
    w.carrying = CARRY.SEED;
    w.carryingId = seed.id;
    seed.carriedBy = w.id;
    w.state = ANT_STATE.RETURN_FOOD;
    w.targetX = royal.x;
    w.targetY = royal.y;
    w.stateTimer = 80;
    colony.step(world, 0.05, rng, env);
    assert.ok(
      Math.abs(w.targetX - granary.x) <= granary.rx && Math.abs(w.targetY - granary.y) <= granary.ry + 4,
      `expected stale royal RETURN_FOOD target to reroute to granary, got (${w.targetX.toFixed(1)}, ${w.targetY.toFixed(1)})`
    );

    // Stage 2 recovery with only royal + granary (currently targeting granary): must NOT redirect into royal
    w._loopStage = 1;
    w.targetX = granary.x;
    w.targetY = granary.y;
    colony._resolveMovementLoop(w, world, rng);
    assert.ok(
      Math.hypot(w.targetX - royal.x, w.targetY - royal.y) > 4.0,
      'Stage 2 RETURN_FOOD recovery must never redirect solid food into royal chamber'
    );
  }

  // 4. Proactive housekeeping relocates 4 stray food items out of royal into granary with 0 leaks
  {
    const { rng, world, colony } = makeStarter(7105);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    for (let gy = world.mmToCellY(entY + 10); gy <= world.mmToCellY(entY + 72); gy++) {
      for (let gx = world.mmToCellX(entX - 24); gx <= world.mmToCellX(entX + 52); gx++) {
        world._setCell(gx, gy, SOIL.LOAM, 80, false);
      }
    }
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 54, 4.4, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 54, 15.0, 6.2, false);
    const granary = world.carveChamber('granary', entX + 30, entY + 30, 14.0, 5.8, false);
    world._carveTunnelSegment(entX, entY + 30, granary.x - granary.rx * 0.5, granary.y, 4.2, rng, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'shaft_junc', x: entX, y: entY + 30, parentId: 'surface_entry' },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'shaft_junc' },
      { id: 'node_ch_2', x: granary.x, y: granary.y, parentId: 'shaft_junc' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];

    const queen = colony.getQueen();
    queen.x = royal.x - 5;
    queen.y = world.getChamberFloorYMM(royal, queen.x) - 0.95;
    queen.z = 2.0;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 999;
    queen.targetX = queen.x;
    queen.targetY = queen.y;

    const strayOffsets = [1.0, 3.0, 5.0, 7.0];
    colony.food = strayOffsets.map((dx, idx) => {
      const fx = royal.x + dx;
      const t = idx % 2 === 0 ? FOOD_TYPE.SEEDS : FOOD_TYPE.PROTEIN;
      return {
        id: colony._nextFoodId++,
        type: t,
        x: fx,
        y: world.getChamberFloorYMM(royal, fx) - FOOD_REST_OFFSET_MM[t],
        z: 1.7,
        mass: 1, maxMass: 1, carbs: t === FOOD_TYPE.SEEDS ? 1 : 0.2, protein: t === FOOD_TYPE.SEEDS ? 0.35 : 1, water: 0.1,
        ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
      };
    });

    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    for (let i = 0; i < workers.length; i++) {
      const w = workers[i];
      w.energy = 0.95;
      w.hydration = 0.95;
      w.cropCarbs = 0.6;
      w.cropProtein = 0.5;
      w.x = royal.x + (i < 6 ? -8 + i * 2.5 : 4);
      w.y = world.getChamberFloorYMM(royal, w.x) - 0.80;
      w.z = ((i % 3) - 1) * 1.1;
      w.state = i % 2 === 0 ? ANT_STATE.REST : ANT_STATE.NURSE;
      w.stateTimer = i < 4 ? 0.1 : 0.5;
      w.waypointIds = null;
    }

    for (let step = 0; step < 900; step++) {
      colony.step(world, 0.1, rng, env, 1_700_000_000_000 + step * 100);
      const leftInRoyal = colony.food.filter((f) => Math.hypot(f.x - royal.x, f.y - royal.y) <= royal.rx + 2);
      if (leftInRoyal.length === 0 && colony.food.every((f) => f.type === FOOD_TYPE.CHAFF || f.type === FOOD_TYPE.BREAD || f.carriedBy === null)) break;
    }

    const leftInRoyal = colony.food.filter((f) => Math.hypot(f.x - royal.x, f.y - royal.y) <= royal.rx + 2);
    const inGranary = colony.food.filter((f) => Math.hypot(f.x - granary.x, f.y - granary.y) <= granary.rx + 2);
    assert.equal(leftInRoyal.length, 0, `expected 0 stray food left in royal chamber, found ${leftInRoyal.length}`);
    const originalInGranary = inGranary.filter((f) => f.type !== FOOD_TYPE.BREAD && f.type !== FOOD_TYPE.CHAFF);
    assert.equal(originalInGranary.length, 4, `expected all 4 items relocated to granary, found ${originalInGranary.length}`);
    for (const f of colony.food) {
      if (f.carriedBy !== null) {
        const holder = colony.ants.find((a) => a.id === f.carriedBy);
        assert.ok(holder && holder.carryingId === f.id, `carriedBy leak on food #${f.id}`);
      }
    }
  }

  // 5. Queen food avoidance (_findQueenRestSpot, _stepQueen shift, Z-drift block) & shared-chamber hitFallbackCap
  {
    const { rng, world, colony } = makeStarter(7106);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    for (let gy = world.mmToCellY(entY + 24); gy <= world.mmToCellY(entY + 60); gy++) {
      for (let gx = world.mmToCellX(entX - 24); gx <= world.mmToCellX(entX + 24); gx++) {
        world._setCell(gx, gy, SOIL.LOAM, 80, false);
      }
    }
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 42, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 42, 16.5, 6.2, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];

    const queen = colony.getQueen();
    queen.x = royal.x;
    queen.y = world.getChamberFloorYMM(royal, royal.x) - 0.95;
    queen.z = 0.0;
    queen.angle = 0;
    queen.facingLeft = false;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 80;
    queen.targetX = queen.x;
    queen.targetY = queen.y;

    // Park workers far away on surface
    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    for (const w of workers) {
      w.x = entX + 70;
      w.y = world.getSurfaceYMM(entX + 70) - 0.8;
      w.state = ANT_STATE.REST;
      w.stateTimer = 999;
    }

    // Place seeds at royal.x in the front layer
    colony.food = [-0.5, 0.5].map((dx) => ({
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: royal.x + dx,
      y: world.getChamberFloorYMM(royal, royal.x + dx) - FOOD_REST_OFFSET_MM.seeds,
      z: 2.0,
      mass: 1, maxMass: 1, carbs: 1, protein: 0.35, water: 0.05,
      ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
    }));

    const restSpot = colony._findQueenRestSpot(queen, world, royal, null);
    assert.ok(Math.abs(restSpot.x - royal.x) >= 3.5, `expected queen rest spot clear of food at royal.x, got dx=${(restSpot.x - royal.x).toFixed(2)}`);

    // Resting queen facing front-layer food at royal.x must NOT drift forward into it before moving aside
    colony.step(world, 0.25, rng, env);
    assert.ok(queen.z < 1.2, `expected resting queen Z-drift blocked by front-layer food, got z=${queen.z.toFixed(2)}`);
    assert.ok(queen.stateTimer <= 1.1, `expected _stepQueen to shorten stateTimer when sitting near food, got ${queen.stateTimer.toFixed(2)}`);

    for (let i = 0; i < 80; i++) {
      colony.step(world, 0.1, rng, env);
    }
    assert.ok(Math.abs(queen.x - royal.x) >= 3.0, `expected queen to shift onto bare royal floor away from food, x=${queen.x.toFixed(2)} royal.x=${royal.x.toFixed(2)}`);

    // Shared-chamber hitFallbackCap must drop away from the queen
    queen.x = royal.x;
    queen.y = world.getChamberFloorYMM(royal, royal.x) - 0.95;
    queen.z = 2.0;
    queen.angle = 0;
    queen.facingLeft = false;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 999;
    queen.targetX = queen.x;
    queen.targetY = queen.y;
    const fbSeed = {
      id: colony._nextFoodId++, type: FOOD_TYPE.SEEDS, x: royal.x + 1.5, y: royal.y, z: 2.0,
      mass: 1, maxMass: 1, carbs: 1, protein: 0.35, water: 0.05,
      ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: false, onMidden: false, portable: true, carriedBy: null,
    };
    colony.food = [fbSeed];
    const dropper = workers[0];
    dropper.x = royal.x + 1.5;
    dropper.y = world.getChamberFloorYMM(royal, dropper.x) - 0.80;
    dropper.z = 2.0;
    dropper.angle = Math.PI;
    dropper.facingLeft = true;
    dropper.carrying = CARRY.SEED;
    dropper.carryingId = fbSeed.id;
    fbSeed.carriedBy = dropper.id;
    dropper.state = ANT_STATE.RETURN_FOOD;
    dropper.targetX = dropper.x;
    dropper.targetY = dropper.y;
    dropper.stateTimer = 2.0;
    dropper._retargetDropCount = 3;
    colony.step(world, 0.05, rng, env);
    assert.equal(fbSeed.carriedBy, null, 'expected hitFallbackCap carrier to deposit seed');
    assert.ok(fbSeed.x >= dropper.x + 2.0, `expected hitFallbackCap drop to push away from queen (${queen.x.toFixed(1)}), dropped at ${fbSeed.x.toFixed(2)} (dropper=${dropper.x.toFixed(2)})`);
  }
});

test('Ant bread milling, nursery routing, chaff midden disposal, spoilage, dehydrated fallback, and checkpoint round-trip', () => {
  const { rng, world, colony } = makeStarter(202607);
  const env = { light: 0.9, tempC: 24.0, phase: 'day', hour: 13 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 54, 4.2, rng, false);
  const granary = world.carveChamber('granary', entX + 20, entY + 34, 13, 5.4, false);
  const nursery = world.carveChamber('nursery', entX - 20, entY + 46, 13, 5.4, false);
  const royal = world.carveChamber('royal', entX, entY + 60, 14, 5.6, false);
  world._carveTunnelSegment(entX, entY + 34, granary.x, granary.y, 4.0, rng, false);
  world._carveTunnelSegment(entX, entY + 46, nursery.x, nursery.y, 4.0, rng, false);
  world._carveTunnelSegment(entX, entY + 60, royal.x, royal.y, 4.0, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_g', x: granary.x, y: granary.y, parentId: 'surface_entry' },
    { id: 'node_n', x: nursery.x, y: nursery.y, parentId: 'surface_entry' },
    { id: 'node_r', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = world.getChamberFloorYMM(royal, royal.x) - 0.95;
  queen.z = 2.0;
  queen.energy = 0.85;
  queen.cropProtein = 0.80;
  queen.hydration = 0.90;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 999;

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  for (const w of workers) {
    w.x = entX + 70;
    w.y = world.getSurfaceYMM(entX + 70) - 0.8;
    w.state = ANT_STATE.REST;
    w.stateTimer = 999;
    w.energy = 0.9;
    w.hydration = 0.9;
  }

  // Place a larva in the nursery
  colony.brood = [{
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.LARVA,
    x: nursery.x,
    y: world.getChamberFloorYMM(nursery, nursery.x) - 0.55,
    z: 1.5,
    progress: 0.25,
    nutrition: 0.45,
    drySec: 0,
    carriedBy: null,
  }];

  // Place a stored dry seed in granary
  const granaryFloor = world.getChamberFloorYMM(granary, granary.x);
  const seed = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: granary.x,
    y: granaryFloor - FOOD_REST_OFFSET_MM.seeds,
    z: 1.6,
    mass: 1.0,
    maxMass: 1.0,
    carbs: 1.0,
    protein: 0.35,
    water: 0.05,
    ageSec: 0,
    spoilSec: 21 * DAY_SEC,
    evapSec: null,
    spoiled: false,
    stored: true,
    onMidden: false,
    husked: false,
    middenAgeSec: 0,
    portable: true,
    carriedBy: null,
  };
  colony.food = [seed];

  // 1. Storage routing: bread goes to nursery with larvae, granary when nursery full or no larvae
  assert.equal(colony._selectFoodStorageChamber(world, CARRY.BREAD).id, nursery.id, 'bread should route to nursery with larvae');
  assert.equal(colony._selectFoodStorageChamber(world, CARRY.SEED).id, granary.id, 'raw seeds should route to granary');

  // 2. Hydrated worker mills seed into bread + chaff and spends hydration
  const miller = workers[0];
  miller.x = granary.x - 1.6;
  miller.y = granaryFloor - 0.80;
  miller.z = 1.6;
  miller.hydration = 0.85;
  miller.energy = 0.85;
  colony._assignSeedMilling(miller, seed, world);
  const hydBefore = miller.hydration;
  for (let i = 0; i < 12; i++) {
    colony.step(world, 0.25, rng, env);
    if (colony.stats.breadMilled >= 1) break;
  }
  assert.equal(colony.stats.breadMilled, 1, 'hydrated worker should complete milling a stored seed into ant bread');
  assert.ok(miller.hydration <= hydBefore - BIO.MILL_HYDRATION_COST + 0.002, 'milling should consume worker hydration (saliva)');
  assert.equal(seed.husked, true, 'milled seed should be marked husked');
  assert.equal(miller.carrying, CARRY.BREAD, 'miller should carry freshly kneaded bread bolus');

  const bread = colony.food.find((f) => f.type === FOOD_TYPE.BREAD);
  const chaff = colony.food.find((f) => f.type === FOOD_TYPE.CHAFF);
  assert.ok(bread, 'ant bread food item should exist');
  assert.ok(chaff, 'seed chaff refuse item should exist');
  assert.equal(bread.carriedBy, miller.id);
  assert.equal(chaff.onMidden, false);
  assert.equal(chaff.stored, false);

  // 3. Chaff is excluded from edible summary counts and _findBestFood
  const summaryWithChaff = colony.getSummary(world);
  assert.equal(summaryWithChaff.storedFood, 1, 'only the raw stored seed counts as storedFood (not chaff)');
  assert.equal(summaryWithChaff.surfaceFood, 1, 'bread counts as non-stored edible food while carried, chaff does not');
  const seeker = workers[1];
  seeker.x = chaff.x;
  seeker.y = chaff.y;
  assert.equal(colony._findBestFood(seeker, world), null, 'chaff must not be selected as edible food');
  assert.equal(colony._findNearestFoodNear(chaff.x, chaff.y, 0.8, false), null, 'chaff must not be harvested as food');
  assert.notEqual(colony._findNearestFoodNear(chaff.x, chaff.y, 10, false)?.type, FOOD_TYPE.CHAFF, 'chaff must be skipped even when nearby seed exists');

  // 4. NECROPHORESIS carries chaff to surface midden and updates chaffCleared + midden cap
  const undertaker = workers[2];
  undertaker.x = chaff.x;
  undertaker.y = granaryFloor - 0.80;
  undertaker.z = chaff.z;
  undertaker.state = ANT_STATE.NECROPHORESIS;
  undertaker.carrying = CARRY.NONE;
  undertaker._refuseFoodId = chaff.id;
  undertaker.stateTimer = 80;
  for (let i = 0; i < 600; i++) {
    colony.step(world, 0.25, rng, env);
    if (chaff.onMidden) break;
  }
  assert.equal(chaff.onMidden, true, 'undertaker should carry chaff to surface midden');
  assert.ok(colony.stats.chaffCleared >= 1, 'stats.chaffCleared should increment on midden drop');

  // Midden chaff cap pruning
  for (let i = 0; i < BIO.MAX_MIDDEN_CHAFF + 5; i++) {
    colony.food.push({
      id: colony._nextFoodId++,
      type: FOOD_TYPE.CHAFF,
      x: world.middenX + (i % 5) * 0.4,
      y: world.getSurfaceYMM(world.middenX) - FOOD_REST_OFFSET_MM.chaff,
      z: 0,
      mass: 0.45,
      maxMass: 0.45,
      carbs: 0,
      protein: 0,
      water: 0,
      ageSec: 100 + i,
      spoilSec: null,
      evapSec: null,
      spoiled: false,
      stored: false,
      onMidden: true,
      middenAgeSec: 1000 - i * 10,
      portable: true,
      carriedBy: null,
    });
  }
  colony._pruneMiddenChaff();
  const middenChaffCount = colony.food.filter((f) => f.type === FOOD_TYPE.CHAFF && f.onMidden).length;
  assert.equal(middenChaffCount, BIO.MAX_MIDDEN_CHAFF, 'midden chaff should be capped at BIO.MAX_MIDDEN_CHAFF');

  // 5. Bread spoils faster than stored dry seeds; chaff decays on midden
  if (!colony.food.includes(seed) || seed.mass < 0.2) {
    seed.mass = 0.5;
    seed.spoiled = false;
    seed.stored = true;
    seed.carriedBy = null;
    if (!colony.food.includes(seed)) colony.food.push(seed);
  }
  bread.carriedBy = null;
  bread.stored = true;
  miller.carrying = CARRY.NONE;
  miller.carryingId = null;
  colony._stepFood(2.6 * DAY_SEC, world, rng, Date.now());
  assert.equal(bread.spoiled, true, 'stored ant bread should spoil after ~2.5 days');
  assert.equal(seed.spoiled, false, 'stored dry seed should still be unspoiled at 2.6 days');
  colony._stepFood(BIO.CHAFF_MIDDEN_DECAY_SEC + 60, world, rng, Date.now());
  assert.equal(
    colony.food.filter((f) => f.type === FOOD_TYPE.CHAFF && f.onMidden).length,
    0,
    'midden chaff should decay after BIO.CHAFF_MIDDEN_DECAY_SEC'
  );

  // 6. Dehydrated fallback: hungry worker with hydration < MILL_MIN_HYDRATION still eats raw stored seed
  const dryWorker = workers[3];
  for (const w of workers) {
    if (w.id !== dryWorker.id && Math.hypot(w.x - granary.x, w.y - granary.y) < 8) {
      w.x = royal.x;
      w.y = world.getChamberFloorYMM(royal, royal.x) - 0.80;
      w.targetX = w.x;
      w.targetY = w.y;
    }
  }
  dryWorker.x = granary.x;
  dryWorker.y = granaryFloor - 0.80;
  dryWorker.z = 1.6;
  dryWorker.hydration = 0.20;
  dryWorker.energy = 0.25;
  dryWorker.cropCarbs = 0;
  dryWorker.carrying = CARRY.NONE;
  dryWorker.state = ANT_STATE.REST;
  dryWorker.stateTimer = 0;
  const seedMassBefore = seed.mass;
  for (let i = 0; i < 20; i++) {
    colony.step(world, 0.2, rng, env);
    if (dryWorker.energy > 0.30 || seed.mass < seedMassBefore) break;
  }
  assert.ok(
    dryWorker.energy > 0.30 || seed.mass < seedMassBefore,
    'dehydrated hungry worker must still be able to eat raw stored seed without starvation deadlock'
  );
  assert.equal(dryWorker._millSeedId, null, 'dehydrated worker must not initiate milling');

  // 7. Checkpoint serialize / deserialize round-trip preserves bread, chaff, husked, middenAgeSec, stats
  const rtBread = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.BREAD,
    x: nursery.x,
    y: world.getChamberFloorYMM(nursery, nursery.x) - FOOD_REST_OFFSET_MM.bread,
    z: 1.5,
    mass: 0.75,
    maxMass: 0.75,
    carbs: 1.25,
    protein: 0.55,
    water: 0.32,
    ageSec: 120,
    spoilSec: BIO.BREAD_SPOIL_SEC,
    evapSec: null,
    spoiled: false,
    stored: true,
    onMidden: false,
    husked: false,
    middenAgeSec: 0,
    portable: true,
    carriedBy: null,
  };
  const rtChaff = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.CHAFF,
    x: world.middenX,
    y: world.getSurfaceYMM(world.middenX) - FOOD_REST_OFFSET_MM.chaff,
    z: 0,
    mass: 0.45,
    maxMass: 0.45,
    carbs: 0,
    protein: 0,
    water: 0,
    ageSec: 300,
    spoilSec: null,
    evapSec: null,
    spoiled: false,
    stored: false,
    onMidden: true,
    husked: false,
    middenAgeSec: 45,
    portable: true,
    carriedBy: null,
  };
  colony.food.push(rtBread, rtChaff);
  workers[4].carrying = CARRY.BREAD;
  workers[4].carryingId = rtBread.id;
  workers[4].carryingMeta = 3;
  workers[4].state = ANT_STATE.RETURN_FOOD;
  rtBread.carriedBy = workers[4].id;
  workers[5].carrying = CARRY.CHAFF;
  workers[5].carryingId = rtChaff.id;
  workers[5].carryingMeta = 4;
  workers[5].state = ANT_STATE.NECROPHORESIS;
  rtChaff.carriedBy = workers[5].id;

  const saved = JSON.parse(JSON.stringify(colony.serialize()));
  const restored = new Colony();
  restored.deserialize(saved);
  restored.sanitizeLoadedState(world);
  assert.ok(restored.stats.breadMilled >= 1, 'breadMilled stat should survive checkpoint round-trip');
  assert.ok(restored.stats.chaffCleared >= 1, 'chaffCleared stat should survive checkpoint round-trip');
  assert.equal(restored.food.find((f) => f.id === seed.id)?.husked, true, 'husked flag should survive round-trip');
  assert.equal(restored.food.find((f) => f.id === rtChaff.id)?.middenAgeSec, 45, 'middenAgeSec should survive round-trip');
  assert.equal(restored.ants.find((a) => a.id === workers[4].id)?.carrying, CARRY.BREAD);
  assert.equal(restored.ants.find((a) => a.id === workers[5].id)?.carrying, CARRY.CHAFF);
});

test('Lodged steep-angle queen recovers cleanly in irregular rock-crowded chamber, ceiling/floor pinch, mismatched facing, pre-chamber shelter, and checkpoint load', () => {
  const env = { light: 0.5, phase: 'day', tempC: 21.5 };

  const assertQueenClear = (colony, world, queen, label) => {
    const pts = colony.getAntSegmentPoints(queen);
    assert.equal(world.isSolidMM(queen.x, queen.y), false, `${label}: queen center hit solid soil`);
    assert.equal(world.isSolidMM(pts.headX, pts.headY), false, `${label}: queen head hit solid soil`);
    for (let i = 0; i < pts.gasterProbes.length; i++) {
      const p = pts.gasterProbes[i];
      assert.equal(world.isSolidMM(p.x, p.y), false, `${label}: queen gaster probe ${i} hit solid soil`);
    }
    const solids = collectSolidObjects(colony);
    for (const obj of solids) {
      assert.equal(antOverlapsObject(queen, obj, 0), false, `${label}: queen overlapped solid object ${obj.kind}`);
    }
    for (const other of colony.ants) {
      if (other.id === queen.id || other.state === ANT_STATE.DEAD) continue;
      assert.equal(antsOverlap(queen, other, 0), false, `${label}: queen overlapped ant #${other.id}`);
    }
  };

  const buildIrregularRoyal = (seed) => {
    const { rng, world, colony } = makeStarter(seed);
    const cx = 160;
    const cy = 95;
    const carveDisk = (x, y, rx, ry) => {
      for (let gy = world.mmToCellY(y - ry - 1); gy <= world.mmToCellY(y + ry + 1); gy++) {
        for (let gx = world.mmToCellX(x - rx - 1); gx <= world.mmToCellX(x + rx + 1); gx++) {
          const dx = (gx / 2 - x) / rx;
          const dy = (gy / 2 - y) / ry;
          if (dx * dx + dy * dy <= 1) world._setCell(gx, gy, SOIL.AIR, 0, false);
        }
      }
    };
    const setStone = (x, y, rx, ry) => {
      for (let gy = world.mmToCellY(y - ry - 1); gy <= world.mmToCellY(y + ry + 1); gy++) {
        for (let gx = world.mmToCellX(x - rx - 1); gx <= world.mmToCellX(x + rx + 1); gx++) {
          const dx = (gx / 2 - x) / rx;
          const dy = (gy / 2 - y) / ry;
          if (dx * dx + dy * dy <= 1) world._setCell(gx, gy, SOIL.STONE, 100, false);
        }
      }
    };
    const royal = world.carveChamber('royal', cx, cy, 13.5, 6.0, false);
    carveDisk(cx - 10, cy - 2.5, 5.5, 3.2);
    carveDisk(cx - 5, cy + 5.5, 4.8, 3.5);
    setStone(cx + 2.5, cy + 6.5, 4.2, 3.2);
    setStone(cx + 12.0, cy - 3.5, 5.0, 3.5);
    for (let gy = world.mmToCellY(cy + 0.5); gy <= world.mmToCellY(cy + 5.5); gy++) {
      for (let gx = world.mmToCellX(cx - 16); gx <= world.mmToCellX(cx - 8.5); gx++) {
        const dx = (gx / 2 - (cx - 12)) / 3.8;
        const dy = (gy / 2 - (cy + 3.0)) / 2.6;
        if (dx * dx + dy * dy <= 1) world._setCell(gx, gy, SOIL.LOAM, 80, false);
      }
    }
    world.shaftNodes.push({ id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' });
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    for (let i = 0; i < 16; i++) {
      const fx = cx + 1.5 + (i % 6) * 1.4;
      const fy = world.getChamberFloorYMM(royal, fx) - FOOD_REST_OFFSET_MM.protein - Math.floor(i / 6) * 1.1;
      if (!world.isSolidMM(fx, fy)) {
        colony.food.push({
          id: colony._nextFoodId++,
          type: FOOD_TYPE.PROTEIN,
          x: fx,
          y: fy,
          z: 1.5 + ((i % 3) - 1) * 0.6,
          mass: 1,
          maxMass: 1,
          carbs: 0.2,
          protein: 1,
          water: 0.35,
          ageSec: 0,
          spoilSec: 5 * DAY_SEC,
          evapSec: null,
          spoiled: false,
          stored: true,
          onMidden: false,
          portable: true,
          carriedBy: null,
        });
      }
    }
    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    const queen = colony.getQueen();
    colony.ants = [queen, ...workers.slice(0, 5)];
    const wPos = [
      [cx - 9.5, cy - 2.0, 0],
      [cx - 1.5, cy + 1.5, -0.6],
      [cx - 4.0, cy + 5.5, Math.PI],
      [cx - 2.5, cy + 4.0, -0.8],
      [cx + 3.0, cy - 2.0, 1.2],
    ];
    wPos.forEach(([wx, wy, wa], idx) => {
      const w = colony.ants[idx + 1];
      w.x = wx;
      w.y = wy;
      w.angle = wa;
      w.headAngle = wa;
      w.gasterAngle = wa;
      w.state = ANT_STATE.NURSE;
      w.stateTimer = 60;
      w.targetX = wx;
      w.targetY = wy;
    });
    return { rng, world, colony, royal, queen, cx, cy };
  };

  // 1. Screenshot-like irregular rock-intruded, food-crowded royal chamber
  {
    const { rng, world, colony, queen, cx, cy } = buildIrregularRoyal(4242);
    queen.x = cx - 4.5;
    queen.y = cy - 0.5;
    queen.z = -4.2;
    queen.angle = -1.2;
    queen.headAngle = -1.2;
    queen.gasterAngle = -1.2;
    queen.facingLeft = false;
    queen.surfacePlane = 1;
    queen.cropCarbs = 0.8;
    queen.cropProtein = 0.8;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 40;
    queen.targetX = queen.x;
    queen.targetY = queen.y;
    queen.waypointIds = null;
    queen.detourPoints = null;

    for (let i = 0; i < 320; i++) {
      colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
      assertQueenClear(colony, world, queen, `irregular t=${((i + 1) * 0.05).toFixed(2)}`);
    }
    const floorY = world.findFloorYMM(queen.x, queen.y, 16.0);
    assert.equal(
      world.hasSoilFootSupport(queen.x, queen.y, queen.angle, queen.facingLeft, 0.95, 4.45),
      true,
      'irregular: expected queen resting with soil foot support'
    );
    assert.ok(floorY !== null && floorY - queen.y <= 2.4, `irregular: expected settled on floor, got floorDist=${floorY === null ? 'null' : (floorY - queen.y).toFixed(2)}`);
    assert.ok(Math.abs(Math.sin(queen.angle)) < 0.28, `irregular: expected horizontal angle, got ${((queen.angle * 180) / Math.PI).toFixed(1)} deg`);
    assert.equal(queen.surfacePlane, 0, 'irregular: expected queen detached from glass plane');
  }

  // 2. Ceiling + floor hBlk && gBlk pinch (Seed 1 pattern)
  {
    const { rng, world, colony } = makeStarter(9990);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 46, 13.5, 5.6, false);
    for (let gy = world.mmToCellY(royal.y - royal.ry); gy <= world.mmToCellY(royal.y + royal.ry); gy++) {
      for (let gx = world.mmToCellX(royal.x - royal.rx); gx <= world.mmToCellX(royal.x + royal.rx); gx++) {
        const dx = (gx / 2 - royal.x) / royal.rx;
        const dy = (gy / 2 - royal.y) / royal.ry;
        if (dx * dx + dy * dy <= 0.92) world._setCell(gx, gy, SOIL.AIR, 0, false);
      }
    }
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    const queen = colony.getQueen();
    colony.ants = [queen];
    const floorY = world.getChamberFloorYMM(royal, royal.x - 1.8);
    queen.x = royal.x - 1.8;
    queen.y = floorY - 0.95;
    queen.z = -1.07;
    queen.angle = 0.689;
    queen.headAngle = 0.189;
    queen.gasterAngle = 0.689;
    queen.facingLeft = false;
    queen.surfacePlane = 0;
    queen.cropCarbs = 0.7;
    queen.cropProtein = 0.7;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 40;
    queen.targetX = queen.x;
    queen.targetY = queen.y;
    queen.waypointIds = null;
    queen.detourPoints = null;

    for (let i = 0; i < 60; i++) {
      colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
      assertQueenClear(colony, world, queen, `pinch t=${((i + 1) * 0.05).toFixed(2)}`);
    }
    assert.ok(Math.abs(Math.sin(queen.angle)) < 0.28, `pinch: expected leveled within 3s, got ${((queen.angle * 180) / Math.PI).toFixed(1)} deg`);
  }

  // 3. Steep facingLeft-mismatched queen on back wall (Seed 15 pattern)
  {
    const { rng, world, colony } = makeStarter(14015);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 46, 15.0, 6.2, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    const queen = colony.getQueen();
    colony.ants = [queen];
    const floorY = world.getChamberFloorYMM(royal, royal.x + 7.5);
    queen.x = royal.x + 7.5;
    queen.y = floorY - 2.6;
    queen.z = -4.4;
    queen.angle = 0.809;
    queen.headAngle = 0.809;
    queen.gasterAngle = 0.809;
    queen.facingLeft = true;
    queen.surfacePlane = 1;
    queen.cropCarbs = 0.7;
    queen.cropProtein = 0.7;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 40;
    queen.targetX = queen.x;
    queen.targetY = floorY - 0.95;
    queen.waypointIds = null;
    queen.detourPoints = null;

    for (let i = 0; i < 160; i++) {
      colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
      assert.ok(Math.abs(Math.sin(queen.angle)) <= 0.85, `mismatch: queen rotated toward vertical (${((queen.angle * 180) / Math.PI).toFixed(1)} deg)`);
      assertQueenClear(colony, world, queen, `mismatch t=${((i + 1) * 0.05).toFixed(2)}`);
    }
    assert.equal(queen.facingLeft, false, 'mismatch: expected facingLeft reconciled to false');
    assert.equal(queen.surfacePlane, 0, 'mismatch: expected queen detached to surfacePlane=0');
    assert.ok(Math.abs(Math.sin(queen.angle)) < 0.28, `mismatch: expected horizontal angle, got ${((queen.angle * 180) / Math.PI).toFixed(1)} deg`);
  }

  // 4. Pre-chamber shelter with stale waypointIds (world.chambers.length === 0)
  {
    const { rng, world, colony } = makeStarter(7777);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX - 8, entY + 52, 4.0, rng, false);
    for (let k = 0; k < 250; k++) {
      world.excavateChamberPellet(entX - 16, entY + 54, 15, 6.2, 2, entX - 8, entY + 52);
    }
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'n1', x: entX - 4, y: entY + 25, parentId: 'surface_entry' },
      { id: 'n2', x: entX - 8, y: entY + 52, parentId: 'n1' },
    ];
    world.recomputeSurfaceProfile();
    const queen = colony.getQueen();
    colony.ants = [queen];
    queen.x = entX - 10;
    queen.y = entY + 49;
    queen.z = -4.0;
    queen.angle = -1.25;
    queen.headAngle = -1.25;
    queen.gasterAngle = -1.25;
    queen.facingLeft = false;
    queen.surfacePlane = 1;
    queen.cropCarbs = 0.7;
    queen.cropProtein = 0.7;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 40;
    queen.waypointIds = ['n1'];
    queen.detourPoints = [{ x: entX - 6, y: entY + 38 }];

    const startY = queen.y;
    for (let i = 0; i < 160; i++) {
      colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
    }
    assert.equal(queen.waypointIds, null, 'pre-chamber: expected stale waypointIds cleared');
    assert.equal(queen.detourPoints, null, 'pre-chamber: expected stale detourPoints cleared');
    assert.ok(queen.y >= startY - 2.0, `pre-chamber: queen should not creep upward, startY=${startY.toFixed(2)} y=${queen.y.toFixed(2)}`);
    assert.ok(Math.abs(Math.sin(queen.angle)) < 0.35, `pre-chamber: expected queen leveled, got ${((queen.angle * 180) / Math.PI).toFixed(1)} deg`);
  }

  // 5. sanitizeLoadedState checkpoint rescue (no teleport, smooth recovery)
  {
    const { rng, world, colony, royal, queen, cx, cy } = buildIrregularRoyal(4243);
    queen.x = cx - 4.5;
    queen.y = cy - 0.5;
    queen.z = -4.2;
    queen.angle = -1.2;
    queen.headAngle = -1.2;
    queen.gasterAngle = -1.2;
    queen.facingLeft = false;
    queen.surfacePlane = 1;
    queen.cropCarbs = 0.8;
    queen.cropProtein = 0.8;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 90;
    queen.targetX = queen.x;
    queen.targetY = queen.y;
    const preX = queen.x;
    const preY = queen.y;

    colony.sanitizeLoadedState(world);
    assert.ok(Math.hypot(queen.x - preX, queen.y - preY) <= 3.5, 'checkpoint rescue must not teleport queen');
    assert.ok(queen.stateTimer <= 10, `checkpoint rescue should cap stateTimer <= 10, got ${queen.stateTimer}`);
    assert.ok(Math.hypot(queen.targetX - preX, queen.targetY - preY) > 1.0, 'checkpoint rescue should route queen to a rest spot');
    assert.ok(Math.hypot(queen.targetX - royal.x, queen.targetY - royal.y) <= royal.rx, 'checkpoint rescue target must lie inside royal chamber');

    for (let i = 0; i < 320; i++) {
      colony.step(world, 0.05, rng, env, 1_700_000_000_000 + i * 50);
      assertQueenClear(colony, world, queen, `checkpoint t=${((i + 1) * 0.05).toFixed(2)}`);
    }
    const floorY = world.findFloorYMM(queen.x, queen.y, 16.0);
    assert.equal(
      world.hasSoilFootSupport(queen.x, queen.y, queen.angle, queen.facingLeft, 0.95, 4.45),
      true,
      'checkpoint: expected queen resting with soil foot support'
    );
    assert.ok(floorY !== null && floorY - queen.y <= 2.2, `checkpoint: expected settled on floor, got floorDist=${floorY === null ? 'null' : (floorY - queen.y).toFixed(2)}`);
    assert.ok(Math.abs(Math.sin(queen.angle)) < 0.28, `checkpoint: expected horizontal angle, got ${((queen.angle * 180) / Math.PI).toFixed(1)} deg`);
    assert.equal(queen.surfacePlane, 0, 'checkpoint: expected queen detached to surfacePlane=0');
  }
});

test('Smooth 20 Hz locomotion: no resting pile vibration, stable obstacle avoidance, safe trophallaxis Z, vertical shaft stability, and entrance-mouth stop', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const dt = 0.05;

  const parkOthers = (colony, world, keepIds) => {
    const keep = new Set(keepIds);
    let slot = 0;
    for (const a of colony.ants) {
      if (keep.has(a.id)) continue;
      const px = Math.max(210, Math.min(308, 304 - slot * 5));
      a.x = px;
      a.y = world.getSurfaceYMM(px) - (a.caste === CASTE.QUEEN ? 0.95 : 0.80);
      a.z = slot % 2 === 0 ? -2.0 : 2.0;
      a.state = ANT_STATE.REST;
      a.targetX = a.x;
      a.targetY = a.y;
      a.waypointIds = null;
      a.detourPoints = null;
      a.stateTimer = 9999;
      a.greetCooldown = 9999;
      a.pauseTimer = 0;
      a.turnProgress = -1;
      slot++;
    }
  };

  const assertNoOverlaps = (colony, label) => {
    const solids = collectSolidObjects(colony);
    const live = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);
    for (const a of live) {
      for (const obj of solids) {
        assert.equal(
          antOverlapsObject(a, obj, 0),
          false,
          `${label}: ant #${a.id} (${a.x.toFixed(2)},${a.y.toFixed(2)},${a.z.toFixed(2)}) overlapped ${obj.kind}#${obj.ref?.id}`
        );
      }
    }
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        assert.equal(
          antsOverlap(live[i], live[j], 0),
          false,
          `${label}: ant #${live[i].id} overlapped ant #${live[j].id}`
        );
      }
    }
  };

  const countSignFlips = (deltas, thresh) => {
    let flips = 0;
    let prevSign = 0;
    for (const v of deltas) {
      if (Math.abs(v) < thresh) continue;
      const s = Math.sign(v);
      if (prevSign !== 0 && s !== prevSign) flips++;
      prevSign = s;
    }
    return flips;
  };

  const hasWindowReversals = (deltas, thresh, win = 8, minFlips = 3) => {
    for (let i = 0; i <= deltas.length - win; i++) {
      if (countSignFlips(deltas.slice(i, i + win), thresh) >= minFlips) return true;
    }
    return false;
  };

  // 1a. Resting & walking on surface seed mound
  {
    const { rng, world, colony } = makeStarter(8101);
    colony.digTips = [];
    const pileX = world.entranceX + 36;
    for (let i = 0; i < 6; i++) {
      colony.addFood(world, FOOD_TYPE.SEEDS, pileX + ((i % 3) - 1) * 0.9, rng);
    }
    for (let i = 0; i < 10; i++) colony.step(world, dt, rng, env);
    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    const rester = workers[0];
    const walker = workers[1];
    parkOthers(colony, world, [rester.id, walker.id]);
    const topSeedY = Math.min(...colony.food.map((f) => f.y - 0.5));
    rester.x = pileX;
    rester.y = Math.min(world.getSurfaceYMM(pileX) - 0.80, topSeedY - 0.85);
    rester.z = 0;
    rester.angle = 0;
    rester.facingLeft = false;
    rester.state = ANT_STATE.REST;
    rester.targetX = rester.x;
    rester.targetY = rester.y;
    rester.stateTimer = 999;
    rester.greetCooldown = 999;

    walker.x = pileX - 14;
    walker.y = world.getSurfaceYMM(walker.x) - 0.80;
    walker.z = 0.2;
    walker.angle = 0;
    walker.facingLeft = false;
    walker.state = ANT_STATE.FORAGE;
    walker.stateTimer = 60;
    walker.greetCooldown = 999;
    colony._setDestination(walker, pileX + 16, world.getSurfaceYMM(pileX + 16) - 0.80, world);

    const restDy = [];
    const walkDy = [];
    const walkDz = [];
    for (let t = 0; t < 80; t++) {
      const prY = rester.y;
      const pwY = walker.y;
      const pwZ = walker.z;
      colony.step(world, dt, rng, env);
      assertNoOverlaps(colony, `surf-mound t=${t}`);
      restDy.push(rester.y - prY);
      walkDy.push(walker.y - pwY);
      walkDz.push(walker.z - pwZ);
    }
    assert.ok(countSignFlips(restDy, 0.06) <= 2, `surface mound rester Y flips=${countSignFlips(restDy, 0.06)}`);
    assert.equal(hasWindowReversals(walkDy, 0.06, 8, 3), false, 'surface mound walker showed rapid Y vibration');
    assert.equal(hasWindowReversals(walkDz, 0.08, 8, 3), false, 'surface mound walker zigzagged in Z');
  }

  // 1b. Resting & walking in underground food-crowded royal chamber
  {
    const { rng, world, colony } = makeStarter(8102);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 36, 4.4, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 36, 15, 6.2, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    const floorY = world.getChamberFloorYMM(royal, royal.x);
    for (let i = 0; i < 6; i++) {
      const fx = royal.x - 2.0 + (i % 3) * 1.6;
      const fy = world.getChamberFloorYMM(royal, fx) - FOOD_REST_OFFSET_MM.seeds - Math.floor(i / 3) * 0.9;
      colony.food.push({
        id: colony._nextFoodId++,
        type: FOOD_TYPE.SEEDS,
        x: fx,
        y: fy,
        z: ((i % 2) - 0.5) * 1.2,
        mass: 1,
        maxMass: 1,
        carbs: 1,
        protein: 0.35,
        water: 0.1,
        ageSec: 0,
        spoilSec: 21 * DAY_SEC,
        evapSec: null,
        spoiled: false,
        stored: true,
        onMidden: false,
        portable: true,
        carriedBy: null,
      });
    }
    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    const rester = workers[0];
    const walker = workers[1];
    parkOthers(colony, world, [rester.id, walker.id]);
    rester.x = royal.x - 0.4;
    rester.y = floorY - 2.4;
    rester.z = 0;
    rester.angle = 0;
    rester.facingLeft = false;
    rester.state = ANT_STATE.REST;
    rester.targetX = rester.x;
    rester.targetY = rester.y;
    rester.stateTimer = 999;
    rester.greetCooldown = 999;

    walker.x = royal.x - 9.0;
    walker.y = world.getChamberFloorYMM(royal, royal.x - 9.0) - 0.80;
    walker.z = 0.2;
    walker.angle = 0;
    walker.facingLeft = false;
    walker.state = ANT_STATE.FORAGE;
    walker.stateTimer = 60;
    walker.greetCooldown = 999;
    colony._setDestination(walker, royal.x + 9.0, world.getChamberFloorYMM(royal, royal.x + 9.0) - 0.80, world);

    const restDy = [];
    const walkDy = [];
    for (let t = 0; t < 80; t++) {
      const prY = rester.y;
      const pwY = walker.y;
      colony.step(world, dt, rng, env);
      assertNoOverlaps(colony, `ug-royal t=${t}`);
      restDy.push(rester.y - prY);
      walkDy.push(walker.y - pwY);
    }
    assert.ok(countSignFlips(restDy, 0.06) <= 2, `underground royal rester Y flips=${countSignFlips(restDy, 0.06)}`);
    assert.ok(countSignFlips(walkDy, 0.06) <= 2, `underground royal walker Y flips=${countSignFlips(walkDy, 0.06)}`);
  }

  // 2. Staggered obstacle avoidance Z-stability
  {
    const { rng, world, colony } = makeStarter(8103);
    colony.digTips = [];
    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    const walker = workers[0];
    const blockers = workers.slice(1, 4);
    parkOthers(colony, world, [walker.id, ...blockers.map((b) => b.id)]);
    const baseX = world.entranceX + 20;
    const zOffsets = [-0.8, 0.6, -0.4];
    blockers.forEach((b, idx) => {
      b.x = baseX + 10 + idx * 6.5;
      b.y = world.getSurfaceYMM(b.x) - 0.80;
      b.z = zOffsets[idx];
      b.angle = idx % 2 === 0 ? 0 : Math.PI;
      b.facingLeft = idx % 2 !== 0;
      b.state = ANT_STATE.REST;
      b.targetX = b.x;
      b.targetY = b.y;
      b.stateTimer = 999;
      b.greetCooldown = 999;
    });
    const honeyX = baseX + 30;
    colony.food.push({
      id: colony._nextFoodId++,
      type: FOOD_TYPE.HONEY,
      x: honeyX,
      y: world.getSurfaceYMM(honeyX) - FOOD_REST_OFFSET_MM.honey,
      z: 0.7,
      mass: 1,
      maxMass: 1,
      carbs: 1,
      protein: 0,
      water: 0.5,
      ageSec: 0,
      spoilSec: null,
      evapSec: null,
      spoiled: false,
      stored: false,
      onMidden: false,
      portable: false,
      carriedBy: null,
    });

    walker.x = baseX;
    walker.y = world.getSurfaceYMM(baseX) - 0.80;
    walker.z = 0;
    walker.angle = 0;
    walker.facingLeft = false;
    walker.state = ANT_STATE.FORAGE;
    walker.stateTimer = 60;
    walker.greetCooldown = 999;
    colony._setDestination(walker, baseX + 44, world.getSurfaceYMM(baseX + 44) - 0.80, world);

    const dzs = [];
    for (let t = 0; t < 120; t++) {
      const pz = walker.z;
      colony.step(world, dt, rng, env);
      assertNoOverlaps(colony, `staggered-avoid t=${t}`);
      dzs.push(walker.z - pz);
    }
    assert.equal(
      hasWindowReversals(dzs, 0.08, 8, 3),
      false,
      `staggered obstacle avoidance showed 3+ Z reversals in 0.4s: ${dzs.map((v) => v.toFixed(2)).join(',')}`
    );
  }

  // 3. Close-XY trophallaxis (0.8 mm X apart)
  {
    const { rng, world, colony } = makeStarter(8104);
    colony.digTips = [];
    const [giver, receiver] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    parkOthers(colony, world, [giver.id, receiver.id]);
    const tx = world.entranceX + 30;
    const ty = world.getSurfaceYMM(tx) - 0.80;
    giver.x = tx;
    giver.y = ty;
    giver.z = 0;
    giver.angle = 0;
    giver.facingLeft = false;
    giver.cropCarbs = 0.9;
    giver.cropProtein = 0.7;
    giver.hydration = 0.9;
    giver.state = ANT_STATE.REST;
    giver.targetX = giver.x;
    giver.targetY = giver.y;
    giver.greetCooldown = 999;

    receiver.x = tx + 0.8;
    receiver.y = world.getSurfaceYMM(tx + 0.8) - 0.80;
    receiver.z = 0.2;
    receiver.angle = Math.PI;
    receiver.facingLeft = true;
    receiver.energy = 0.3;
    receiver.cropCarbs = 0.05;
    receiver.cropProtein = 0.05;
    receiver.hydration = 0.4;
    receiver.state = ANT_STATE.REST;
    receiver.targetX = receiver.x;
    receiver.targetY = receiver.y;
    receiver.greetCooldown = 999;

    colony._performTrophallaxis(giver, receiver, world, rng);
    let maxDz = 0;
    for (let t = 0; t < 60; t++) {
      const pg = giver.z;
      const pr = receiver.z;
      colony.step(world, dt, rng, env);
      assertNoOverlaps(colony, `trophallaxis t=${t}`);
      if (t >= 1) {
        maxDz = Math.max(maxDz, Math.abs(giver.z - pg), Math.abs(receiver.z - pr));
      }
    }
    assert.ok(maxDz < 0.35, `close-XY trophallaxis max |dz|=${maxDz.toFixed(3)} mm/tick should be < 0.35`);
  }

  // 4. Vertical shaft with 0.5 mm stair-steps (soil sf=0 & glass sf=±1)
  {
    const { rng, world, colony } = makeStarter(8105);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    for (let yOff = 0; yOff <= 42; yOff += 6) {
      const xShift = (Math.floor(yOff / 6) % 2 === 0 ? 0.5 : -0.5);
      world._carveTunnelSegment(entX + xShift, entY + yOff - 0.5, entX - xShift, entY + yOff + 6.5, 4.0, rng, false);
    }
    world.recomputeSurfaceProfile();
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'mid_1', x: entX, y: entY + 14, parentId: 'surface_entry' },
      { id: 'mid_2', x: entX, y: entY + 28, parentId: 'mid_1' },
      { id: 'bot', x: entX, y: entY + 40, parentId: 'mid_2' },
    ];
    colony.digTips = [];
    const [soilWalker, frontGlass, backGlass] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    parkOthers(colony, world, [soilWalker.id, frontGlass.id, backGlass.id]);

    soilWalker.x = entX;
    soilWalker.y = entY + 34;
    soilWalker.z = 0;
    soilWalker.surfacePlane = 0;
    soilWalker.angle = -Math.PI * 0.5;
    soilWalker.state = ANT_STATE.CARRY_SPOIL;
    soilWalker.carrying = CARRY.SOIL;
    soilWalker.stateTimer = 120;
    soilWalker.greetCooldown = 999;
    colony._setDestination(soilWalker, entX, entY + 6, world);

    frontGlass.x = entX;
    frontGlass.y = entY + 8;
    frontGlass.z = 4.4;
    frontGlass.surfacePlane = -1;
    frontGlass.angle = Math.PI * 0.5;
    frontGlass.facingLeft = false;
    frontGlass.state = ANT_STATE.REST;
    frontGlass.stateTimer = 120;
    frontGlass.greetCooldown = 999;
    colony._setDestination(frontGlass, entX, entY + 38, world);

    backGlass.x = entX;
    backGlass.y = entY + 38;
    backGlass.z = -4.4;
    backGlass.surfacePlane = 1;
    backGlass.angle = -Math.PI * 0.5;
    backGlass.facingLeft = true;
    backGlass.state = ANT_STATE.CARRY_SPOIL;
    backGlass.carrying = CARRY.SOIL;
    backGlass.stateTimer = 120;
    backGlass.greetCooldown = 999;
    colony._setDestination(backGlass, entX, entY + 6, world);

    const tracked = [soilWalker, frontGlass, backGlass];
    const dxs = new Map(tracked.map((a) => [a.id, []]));
    const crabStreak = new Map(tracked.map((a) => [a.id, 0]));
    let glassFlips = 0;

    for (let t = 0; t < 100; t++) {
      const prev = new Map(
        tracked.map((a) => [a.id, { x: a.x, y: a.y, sf: a.surfacePlane, fl: a.facingLeft }])
      );
      colony.step(world, dt, rng, env);
      assertNoOverlaps(colony, `stair-shaft t=${t}`);
      for (const a of tracked) {
        const p = prev.get(a.id);
        const dx = a.x - p.x;
        const dy = a.y - p.y;
        dxs.get(a.id).push(dx);
        if (
          (a.id === frontGlass.id || a.id === backGlass.id) &&
          p.sf !== 0 &&
          a.surfacePlane === p.sf &&
          (a.turnProgress ?? -1) < 0 &&
          a.facingLeft !== p.fl
        ) {
          glassFlips++;
        }
        const mag = Math.hypot(dx, dy);
        if ((a.turnProgress ?? -1) < 0 && Math.abs(Math.sin(a.angle)) > 0.7 && mag > 0.05) {
          const fwd = Math.abs(dx * Math.cos(a.angle) + dy * Math.sin(a.angle));
          const lat = Math.abs(-dx * Math.sin(a.angle) + dy * Math.cos(a.angle));
          const nextStreak = lat >= 0.45 * fwd ? crabStreak.get(a.id) + 1 : 0;
          crabStreak.set(a.id, nextStreak);
          assert.ok(nextStreak < 4, `stair-shaft ant #${a.id} crab-walked for ${nextStreak} ticks at t=${t}`);
        } else {
          crabStreak.set(a.id, 0);
        }
      }
    }
    for (const a of tracked) {
      assert.equal(
        hasWindowReversals(dxs.get(a.id), 0.12, 8, 3),
        false,
        `stair-shaft ant #${a.id} showed X-vibration`
      );
    }
    assert.equal(glassFlips, 0, `expected 0 facingLeft flips while on glass, got ${glassFlips}`);
  }

  // 5. Stopping inside open entrance shaft mouth does not levitate upward to bridged horizon
  {
    const { rng, world, colony } = makeStarter(8106);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 30, 4.0, rng, true);
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    const [w] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    parkOthers(colony, world, [w.id]);
    w.x = entX;
    w.y = entY + 1.5;
    w.z = 4.2;
    w.surfacePlane = -1;
    w.angle = Math.PI * 0.5;
    w.state = ANT_STATE.REST;
    w.targetX = entX;
    w.targetY = entY + 1.5;
    w.waypointIds = null;
    w.detourPoints = null;
    w.stateTimer = 999;
    w.greetCooldown = 999;

    for (let t = 0; t < 60; t++) {
      colony.step(world, dt, rng, env);
      assertNoOverlaps(colony, `mouth-stop t=${t}`);
      assert.ok(w.y > entY + 0.2, `mouth-stop t=${t}: worker levitated to y=${w.y.toFixed(2)} (entY=${entY.toFixed(2)})`);
    }
  }
});

test('Nighttime resting stays calm with minimal retargeting and migrates older workers out of royal chamber', () => {
  const darkEnv = { light: 0.08, phase: 'night', tempC: 22.0 };
  const dt = 0.05;

  // 1. Dark-mode stillness & calm retinue (royal + granary, 14 workers, queen, brood)
  {
    const { rng, world, colony } = makeStarter(15001);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX - 24, entY + 34, 13.5, 5.6, false);
    const granary = world.carveChamber('granary', entX + 26, entY + 26, 13.5, 5.4, false);
    world._carveTunnelSegment(entX, entY + 34, royal.x + 8, royal.y, 4.0, rng, false);
    world._carveTunnelSegment(entX, entY + 26, granary.x - 8, granary.y, 4.0, rng, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'shaft_j', x: entX, y: entY + 26, parentId: 'surface_entry' },
      { id: 'shaft_b', x: entX, y: entY + 34, parentId: 'shaft_j' },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'shaft_b' },
      { id: 'node_ch_2', x: granary.x, y: granary.y, parentId: 'shaft_j' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    world.moisture.fill(0.7);

    const queen = colony.getQueen();
    queen.x = royal.x + 1.5;
    queen.y = world.getChamberFloorYMM(royal, queen.x) - 0.95;
    queen.z = 2.45;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 999;

    colony.brood = [];
    for (let i = 0; i < 4; i++) {
      colony.brood.push({
        id: colony._nextBroodId++,
        stage: i % 2 === 0 ? BROOD_STAGE.EGG : BROOD_STAGE.LARVA,
        x: royal.x - 4 + i * 2.2,
        y: world.getChamberFloorYMM(royal, royal.x - 4 + i * 2.2) - 0.55,
        z: 1.0,
        ageSec: 0,
        nutrition: 0.85,
        drySec: 0,
        carriedBy: null,
      });
    }

    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    workers.forEach((w, i) => {
      const rx = royal.x - 9.0 + (i % 7) * 3.0;
      w.x = rx;
      w.y = world.getChamberFloorYMM(royal, rx) - 0.8;
      w.z = i < 7 ? -1.8 : 1.2;
      w.angle = i % 2 === 0 ? 0 : Math.PI;
      w.headAngle = w.angle;
      w.gasterAngle = w.angle;
      w.facingLeft = i % 2 !== 0;
      w.ageSec = i < 2 ? 15 * DAY_SEC : (30 + i * 3) * DAY_SEC;
      w.homeChamberId = royal.id;
      w.energy = 0.85;
      w.hydration = 0.85;
      w.state = i === 0 ? ANT_STATE.NURSE : ANT_STATE.REST;
      w.stateTimer = 2 + (i % 5);
      w.targetX = w.x;
      w.targetY = w.y;
      w.waypointIds = null;
      w.detourPoints = null;
      w.turnProgress = -1;
      w.pauseTimer = 0;
    });

    let nurseSetDestCalls = 0;
    let measureActive = false;
    const origSetDest = colony._setDestination.bind(colony);
    colony._setDestination = function (ant, x, y, w, ...rest) {
      if (measureActive && ant.state === ANT_STATE.NURSE) nurseSetDestCalls++;
      return origSetDest(ant, x, y, w, ...rest);
    };

    const distMoved = new Map();
    const prevPos = new Map();
    let movingInRoyalSum = 0;
    const totalSteps = 3600; // 180s
    const settleSteps = 1200; // measure over last 120s

    for (let t = 0; t < totalSteps; t++) {
      measureActive = t >= settleSteps;
      colony.step(world, dt, rng, darkEnv, 1_700_000_000_000 + t * 50);
      if (measureActive) {
        const live = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);
        for (let i = 0; i < live.length; i++) {
          for (let j = i + 1; j < live.length; j++) {
            assert.equal(antsOverlap(live[i], live[j], 0), false, `overlap at t=${t} between #${live[i].id} and #${live[j].id}`);
          }
        }
        for (const w of workers) {
          if (w.state === ANT_STATE.DEAD) continue;
          const p = prevPos.get(w.id);
          if (p) distMoved.set(w.id, (distMoved.get(w.id) || 0) + Math.hypot(w.x - p.x, w.y - p.y));
          if (Math.hypot(w.x - royal.x, w.y - royal.y) <= royal.rx + 2 && w.speed > 0.4) {
            movingInRoyalSum++;
          }
        }
      }
      for (const w of workers) {
        prevPos.set(w.id, { x: w.x, y: w.y });
      }
    }

    const sampleTicks = totalSteps - settleSteps;
    const avgMovingInRoyal = movingInRoyalSum / sampleTicks;
    const avgDistMM = [...distMoved.values()].reduce((a, b) => a + b, 0) / workers.length;
    const inGranary = workers.filter(
      (w) => w.state === ANT_STATE.REST && Math.hypot(w.x - granary.x, w.y - granary.y) <= granary.rx + 2
    ).length;

    assert.equal(inGranary, 0, `expected 0 resting workers in granary, got ${inGranary}`);
    assert.ok(avgMovingInRoyal < 2.0, `expected avg moving workers in royal < 2.0, got ${avgMovingInRoyal.toFixed(2)}`);
    assert.ok(avgDistMM < 22, `expected avg distance walked per worker in 120s dark < 22 mm, got ${avgDistMM.toFixed(1)}`);
    assert.ok(nurseSetDestCalls < 30, `expected NURSE _setDestination calls over 120s < 30, got ${nurseSetDestCalls}`);
  }

  // 2. Multi-chamber night distribution & migration of older workers out of royal chamber
  {
    const { rng, world, colony } = makeStarter(15002);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 60, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 46, 13.5, 5.6, false);
    const granary = world.carveChamber('granary', entX - 42, entY + 26, 13.5, 5.4, false);
    const living = world.carveChamber('living', entX + 42, entY + 48, 13.5, 5.6, false);
    const nursery = world.carveChamber('nursery', entX - 42, entY + 56, 13.5, 5.6, false);
    world._carveTunnelSegment(entX, entY + 26, granary.x + 8, granary.y, 4.0, rng, false);
    world._carveTunnelSegment(entX, entY + 48, living.x - 8, living.y, 4.0, rng, false);
    world._carveTunnelSegment(entX, entY + 56, nursery.x + 8, nursery.y, 4.0, rng, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 's1', x: entX, y: entY + 26, parentId: 'surface_entry' },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 's1' },
      { id: 'node_ch_2', x: granary.x, y: granary.y, parentId: 's1' },
      { id: 'node_ch_3', x: living.x, y: living.y, parentId: 'node_ch_1' },
      { id: 'node_ch_4', x: nursery.x, y: nursery.y, parentId: 'node_ch_1' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    world.moisture.fill(0.7);

    const queen = colony.getQueen();
    queen.x = royal.x;
    queen.y = world.getChamberFloorYMM(royal, royal.x) - 0.95;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 999;

    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    const olderWorkers = [];
    workers.forEach((w, i) => {
      const rx = royal.x - 9.0 + (i % 7) * 3.0;
      w.x = rx;
      w.y = world.getChamberFloorYMM(royal, rx) - 0.8;
      w.ageSec = i < 3 ? 12 * DAY_SEC : (40 + i * 3) * DAY_SEC;
      if (w.ageSec >= BIO.NURSE_MAX_AGE_SEC) olderWorkers.push(w);
      w.homeChamberId = royal.id;
      w.state = ANT_STATE.REST;
      w.stateTimer = 0;
      w.energy = 0.85;
      w.hydration = 0.85;
    });

    const movedToLivingOrNursery = olderWorkers.filter((w) => {
      const chosen = colony._selectRestChamber(w, world, rng);
      assert.notEqual(chosen.type, 'granary', `worker #${w.id} should never pick granary for rest`);
      return chosen.id === living.id || chosen.id === nursery.id;
    }).length;
    assert.ok(
      movedToLivingOrNursery > olderWorkers.length * 0.5,
      `expected majority of older workers to migrate out of royal to living/nursery, got ${movedToLivingOrNursery}/${olderWorkers.length}`
    );

    // Reset homeChamberId to royal and verify dark stepping sends older workers out of royal
    for (const w of workers) {
      w.homeChamberId = royal.id;
      w.state = ANT_STATE.REST;
      w.stateTimer = 0;
    }
    colony.step(world, dt, rng, darkEnv, 1_700_000_000_000);
    const olderTargetedOutside = olderWorkers.filter(
      (w) =>
        Math.hypot(w.targetX - living.x, w.targetY - living.y) <= living.rx + 2 ||
        Math.hypot(w.targetX - nursery.x, w.targetY - nursery.y) <= nursery.rx + 2
    ).length;
    assert.ok(
      olderTargetedOutside > olderWorkers.length * 0.5,
      `expected majority of older workers to target living/nursery during dark rest, got ${olderTargetedOutside}/${olderWorkers.length}`
    );
  }
});

test('Physically realistic trophallaxis: strict mandible-contact gating, behind-to-front approach, gradual mass-conserving transfer, abort safety, and read-only checkpoint sweep', async () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const dt = 0.05;

  const setupRoyal = (seed) => {
    const { rng, world, colony } = makeStarter(seed);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 34, 15.0, 6.2, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    world.moisture.fill(0.72);
    const queen = colony.getQueen();
    queen.x = royal.x - 2.0;
    queen.y = world.getChamberFloorYMM(royal, queen.x) - 0.95;
    queen.z = 2.45;
    queen.targetX = queen.x;
    queen.targetY = queen.y;
    queen.targetZ = queen.z;
    queen.angle = 0;
    queen.headAngle = 0;
    queen.gasterAngle = 0;
    queen.facingLeft = false;
    queen.speed = 0;
    queen.surfacePlane = 0;
    queen.turnProgress = -1;
    queen.pauseTimer = 0;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 999;
    queen.energy = 0.55;
    queen.cropCarbs = 0.25;
    queen.cropProtein = 0.30;
    queen.hydration = 0.50;
    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    for (const w of workers.slice(1)) {
      w.x = entX + 75;
      w.y = world.getSurfaceYMM(entX + 75) - 0.80;
      w.z = (w.id % 5) * 0.6 - 1.2;
      w.state = ANT_STATE.REST;
      w.stateTimer = 999;
    }
    const giver = workers[0];
    giver.carrying = CARRY.NONE;
    giver.carryingId = null;
    giver.cropCarbs = 0.80;
    giver.cropProtein = 0.70;
    giver.hydration = 0.95;
    giver.surfacePlane = 0;
    giver.turnProgress = -1;
    giver.pauseTimer = 0;
    giver.greetCooldown = 999;
    giver._trophCooldown = 0;
    return { rng, world, colony, royal, queen, giver };
  };

  // 1. Strict rejection of physically impossible transfers
  {
    const { rng, world, colony, royal, queen, giver } = setupRoyal(9401);
    const invalidCases = [
      { label: 'behind queen', x: queen.x - 5.28, z: queen.z, fl: false, sf: 0 },
      { label: 'facing away', x: queen.x + 5.28, z: queen.z, fl: false, sf: 0 },
      { label: 'off-Z (1.5 mm)', x: queen.x + 5.28, z: queen.z - 1.5, fl: true, sf: 0 },
      { label: 'on glass plane', x: queen.x + 5.28, z: queen.z, fl: true, sf: -1 },
      { label: 'too far (7.0 mm)', x: queen.x + 7.0, z: queen.z, fl: true, sf: 0 },
    ];
    for (const c of invalidCases) {
      giver.x = c.x;
      giver.y = world.getChamberFloorYMM(royal, giver.x) - 0.80;
      giver.z = c.z;
      giver.facingLeft = c.fl;
      giver.angle = c.fl ? Math.PI : 0;
      giver.headAngle = giver.angle;
      giver.gasterAngle = giver.angle;
      giver.surfacePlane = c.sf;
      giver.state = ANT_STATE.REST;
      giver._frameSync = undefined;
      assert.equal(colony._canEngageTrophallaxis(giver, queen, world), false, `must reject ${c.label}`);
      const qP0 = queen.cropProtein;
      assert.equal(colony._performTrophallaxis(giver, queen, world, rng), false, `_performTrophallaxis must reject ${c.label}`);
      assert.equal(queen.cropProtein, qP0, `must transfer zero protein for ${c.label}`);
      assert.notEqual(queen.state, ANT_STATE.TROPHALLAXIS, `must not enter TROPHALLAXIS for ${c.label}`);
    }
  }

  // 2. Full behind-to-front approach, 3D pivot U-turn, Z alignment, and gradual mass-conserving jaw-to-jaw transfer
  {
    const engine = new SimulationEngine({ seed: 9402 });
    const { rng, world, colony } = engine;
    world.generateInitialTerrain(rng);
    colony.initStarterColony(world, rng, 1_700_000_000_000);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 34, 15.0, 6.2, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    world.moisture.fill(0.72);
    const queen = colony.getQueen();
    queen.x = royal.x - 2.0;
    queen.y = world.getChamberFloorYMM(royal, queen.x) - 0.95;
    queen.z = 2.45;
    queen.targetX = queen.x;
    queen.targetY = queen.y;
    queen.targetZ = queen.z;
    queen.angle = 0;
    queen.headAngle = 0;
    queen.gasterAngle = 0;
    queen.facingLeft = false;
    queen.speed = 0;
    queen.surfacePlane = 0;
    queen.turnProgress = -1;
    queen.pauseTimer = 0;
    queen.state = ANT_STATE.REST;
    queen.stateTimer = 999;
    queen.energy = 0.55;
    queen.cropCarbs = 0.25;
    queen.cropProtein = 0.30;
    queen.hydration = 0.50;
    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    for (const w of workers.slice(1)) {
      w.x = entX + 75;
      w.y = world.getSurfaceYMM(entX + 75) - 0.80;
      w.z = (w.id % 5) * 0.6 - 1.2;
      w.state = ANT_STATE.REST;
      w.stateTimer = 999;
    }
    const giver = workers[0];
    giver.x = queen.x - 6.0;
    giver.y = world.getChamberFloorYMM(royal, giver.x) - 0.80;
    giver.z = -1.2;
    giver.angle = 0;
    giver.headAngle = 0;
    giver.gasterAngle = 0;
    giver.facingLeft = false;
    giver.carrying = CARRY.NONE;
    giver.cropCarbs = 0.80;
    giver.cropProtein = 0.70;
    giver.hydration = 0.95;
    giver.surfacePlane = 0;
    giver.turnProgress = -1;
    giver.pauseTimer = 0;
    giver.greetCooldown = 999;
    giver._trophCooldown = 0;
    giver.state = ANT_STATE.RETURN_FOOD;
    colony._routeReturnFoodToChamber(giver, world, null, rng, queen);

    const startQProt = queen.cropProtein;
    const startQCarb = queen.cropCarbs;
    const startQHyd = queen.hydration;
    let sawTroph = false;
    let sawMidTransfer = false;
    let completed = false;
    let prevTfp = -1;
    let sumStartCarbs = null;
    let sumStartProt = null;

    for (let t = 0; t < 260; t++) {
      colony.step(world, dt, rng, env, 1_700_000_000_000 + t * 50);
      assert.equal(antsOverlap(giver, queen), false, `tick ${t}: giver and queen overlapped during approach/feeding`);
      if (queen.state === ANT_STATE.TROPHALLAXIS) {
        const { giverPitch, receiverPitch } = colony._getTrophallaxisHeadPitches(giver, queen);
        const mG = getAntMouthPos(giver, { headPitch: giverPitch, headYaw: 0 });
        const mQ = getAntMouthPos(queen, { headPitch: receiverPitch, headYaw: 0 });
        const mDist = Math.hypot(mG.x - mQ.x, mG.y - mQ.y, mG.z - mQ.z);
        const dz = Math.abs((giver.z ?? 0) - (queen.z ?? 0));
        const pG = engine._packAnt(giver);
        const pQ = engine._packAnt(queen);
        assert.equal(pG.tfr, 1, `tick ${t}: giver packed tfr must be 1`);
        assert.equal(pQ.tfr, 2, `tick ${t}: queen packed tfr must be 2`);
        assert.ok(pG.tfp >= prevTfp - 1e-4, `tick ${t}: packed tfp must be monotonic (${prevTfp} -> ${pG.tfp})`);
        prevTfp = pG.tfp;
        if (!sawTroph) {
          sawTroph = true;
          sumStartCarbs = giver.cropCarbs + queen.cropCarbs;
          sumStartProt = giver.cropProtein + queen.cropProtein;
          assert.ok(mDist <= 0.90, `start tick ${t}: mouthDist3D=${mDist.toFixed(3)} > 0.90`);
          assert.ok(dz <= 0.50, `start tick ${t}: |dz|=${dz.toFixed(3)} > 0.50`);
          assert.ok((giver.x - queen.x) > 4.4, `start tick ${t}: giver must be in front of queen`);
          assert.equal(giver.facingLeft, true, `start tick ${t}: giver must face queen`);
        } else {
          assert.ok(mDist <= 1.20, `tick ${t}: mouthDist3D=${mDist.toFixed(3)} > 1.20`);
          assert.ok(dz <= 0.70, `tick ${t}: |dz|=${dz.toFixed(3)} > 0.70`);
          const curProtDelta = queen.cropProtein - startQProt;
          if (pG.tfp > 0.25 && pG.tfp < 0.75 && curProtDelta > 0.01 && curProtDelta < 0.45) {
            sawMidTransfer = true;
          }
          // Account for tiny basal metabolic burn (~1e-5/s)
          assert.ok(Math.abs((giver.cropCarbs + queen.cropCarbs) - sumStartCarbs) < 0.02, `tick ${t}: carbs mass conserved`);
          assert.ok(Math.abs((giver.cropProtein + queen.cropProtein) - sumStartProt) < 0.02, `tick ${t}: protein mass conserved`);
        }
      } else if (sawTroph) {
        completed = true;
        break;
      }
    }
    assert.equal(sawTroph, true, 'worker behind queen at different Z should pass, turn, align Z, and feed her');
    assert.equal(sawMidTransfer, true, 'transfer must be gradual over ~3s, not instantaneous on tick 0');
    assert.equal(completed, true, 'both ants should exit TROPHALLAXIS cleanly when transfer completes');
    assert.ok(queen.cropProtein > startQProt + 0.35, `queen protein should rise significantly (${startQProt.toFixed(2)} -> ${queen.cropProtein.toFixed(2)})`);
    assert.ok(queen.cropCarbs > startQCarb + 0.20, `queen carbs should rise significantly (${startQCarb.toFixed(2)} -> ${queen.cropCarbs.toFixed(2)})`);
    assert.ok(queen.hydration > startQHyd + 0.15, `queen hydration should rise significantly (${startQHyd.toFixed(2)} -> ${queen.hydration.toFixed(2)})`);
  }

  // 3. Contact-break abort (alarm or displacement) preserves partial transfer & clears state cleanly
  {
    const { rng, world, colony, royal, queen, giver } = setupRoyal(9403);
    giver.x = queen.x + 5.28;
    giver.y = world.getChamberFloorYMM(royal, giver.x) - 0.80;
    giver.z = queen.z;
    giver.angle = Math.PI;
    giver.headAngle = Math.PI;
    giver.gasterAngle = Math.PI;
    giver.facingLeft = true;
    giver.state = ANT_STATE.REST;
    giver._frameSync = undefined;
    assert.equal(colony._performTrophallaxis(giver, queen, world, rng), true);
    const startProt = queen.cropProtein;
    for (let t = 0; t < 25; t++) colony.step(world, dt, rng, env);
    assert.equal(queen.state, ANT_STATE.TROPHALLAXIS);
    const midProt = queen.cropProtein;
    assert.ok(midProt > startProt + 0.05 && midProt < startProt + 0.48, `expected partial protein transfer mid-bout, got ${midProt}`);

    giver.alarmTimer = 2.0;
    colony.step(world, dt, rng, env);
    assert.notEqual(queen.state, ANT_STATE.TROPHALLAXIS, 'alarm should abort active trophallaxis cleanly');
    assert.notEqual(giver.state, ANT_STATE.TROPHALLAXIS, 'giver should exit TROPHALLAXIS on abort');
    assert.equal(queen.partnerId, null);
    assert.equal(giver.partnerId, null);
    assert.ok(queen.cropProtein >= midProt - 0.01, 'aborted transfer must preserve already-delivered nutrients');

    // Displacement abort
    giver.alarmTimer = 0;
    giver._trophCooldown = 0;
    giver.cropProtein = 0.70;
    giver.x = queen.x + 5.28;
    giver.y = world.getChamberFloorYMM(royal, giver.x) - 0.80;
    giver.z = queen.z;
    giver.angle = Math.PI;
    giver.facingLeft = true;
    giver._frameSync = undefined;
    assert.equal(colony._performTrophallaxis(giver, queen, world, rng), true);
    giver.x += 2.5;
    giver._frameSync = undefined;
    colony.step(world, dt, rng, env);
    assert.notEqual(queen.state, ANT_STATE.TROPHALLAXIS, 'displacement out of mandible contact must abort trophallaxis');
    assert.notEqual(giver.state, ANT_STATE.TROPHALLAXIS, 'displaced giver must exit TROPHALLAXIS');
  }

  // 4. Real saved checkpoint (read-only) sweep: queen trophallaxis is 100% physically valid
  {
    const pm = new PersistenceManager('./data');
    const loaded = await pm.loadLatest();
    if (loaded) {
      const eng = new SimulationEngine();
      eng.importSnapshot(loaded.snapshot, loaded.generation);
      const q = eng.colony.getQueen();
      if (q && eng.world.chambers.length > 0) {
        const startQProt = 0.40;
        const startQHyd = 0.55;
        q.energy = 0.60;
        q.cropProtein = startQProt;
        q.hydration = startQHyd;
        let qTrophTicks = 0;
        let completedQ = false;
        const prevTrophCount = eng.colony.stats.trophallaxisCount;
        const fixedDate = new Date('2026-06-15T13:00:00Z');
        for (let t = 0; t < 1200; t++) {
          eng.step(dt, fixedDate);
          if (q.state === ANT_STATE.TROPHALLAXIS) {
            qTrophTicks++;
            const partner = eng.colony.ants.find((a) => a.id === q.partnerId);
            assert.ok(partner, `checkpoint tick ${t}: queen in TROPHALLAXIS has live partner`);
            assert.equal(q.surfacePlane || 0, 0, `checkpoint tick ${t}: queen must be on soil`);
            assert.equal(partner.surfacePlane || 0, 0, `checkpoint tick ${t}: feeder must be on soil`);
            assert.equal(antsOverlap(partner, q), false, `checkpoint tick ${t}: zero overlap during queen trophallaxis`);
            const qDir = q.facingLeft ? -1 : 1;
            const pDir = partner.facingLeft ? -1 : 1;
            assert.ok((partner.x - q.x) * qDir > 4.0, `checkpoint tick ${t}: feeder must be in front of queen`);
            assert.ok((q.x - partner.x) * pDir > 4.0, `checkpoint tick ${t}: feeder must face queen`);
            const dz = Math.abs((partner.z ?? 0) - (q.z ?? 0));
            assert.ok(dz <= 0.70, `checkpoint tick ${t}: |dz|=${dz.toFixed(3)} > 0.70`);
            const { giverPitch, receiverPitch } =
              partner._trophRole === 1
                ? eng.colony._getTrophallaxisHeadPitches(partner, q)
                : eng.colony._getTrophallaxisHeadPitches(q, partner);
            const mP = getAntMouthPos(partner, { headPitch: partner._trophRole === 1 ? giverPitch : receiverPitch, headYaw: 0 });
            const mQ = getAntMouthPos(q, { headPitch: partner._trophRole === 1 ? receiverPitch : giverPitch, headYaw: 0 });
            const mDist = Math.hypot(mP.x - mQ.x, mP.y - mQ.y, mP.z - mQ.z);
            assert.ok(mDist <= 1.20, `checkpoint tick ${t}: mouthDist3D=${mDist.toFixed(3)} > 1.20`);
          } else if (qTrophTicks > 0) {
            completedQ = true;
          }
        }
        assert.ok(
          eng.colony.stats.trophallaxisCount > prevTrophCount && qTrophTicks > 0 && completedQ,
          `expected >= 1 completed queen trophallaxis event on saved checkpoint (ticks=${qTrophTicks}, completed=${completedQ})`
        );
        assert.ok(
          q.cropProtein > startQProt || q.hydration > startQHyd,
          `expected checkpoint queen to receive food/water (prot=${q.cropProtein.toFixed(3)}, hyd=${q.hydration.toFixed(3)})`
        );
      }
    }
  }
});
