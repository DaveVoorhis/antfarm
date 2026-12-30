import test from 'node:test';
import assert from 'node:assert/strict';
import { BROOD_STAGE, CASTE, FOOD_TYPE, ANT_STATE, CARRY } from '../src/config.mjs';
import { Mulberry32 } from '../src/sim/prng.mjs';
import { World } from '../src/sim/world.mjs';
import { Colony } from '../src/sim/colony.mjs';
import { DAY_SEC } from '../src/sim/biology.mjs';
import { SimulationEngine } from '../src/sim/engine.mjs';
import { PersistenceManager } from '../src/persistence.mjs';
import { quatToThreeBasis } from '../src/sim/frame3d.mjs';
import { FOOD_REST_OFFSET_MM } from '../public/js/food-visuals.js';
import {
  getAntBodySpheres,
  getFoodBounds,
  getFoodZLimits,
  getBroodBounds,
  getCorpseBounds,
  getWaterDishBox,
  collectSolidObjects,
  sphereSphereOverlap,
  isAntGasterSoilBlocked,
  antOverlapsObject,
  antsOverlap,
  antOverlapsWaterDish,
  foodPiecesOverlap,
  computeFoodSupportAt,
  evaluateFoodStability,
  settleFoodGrainOnPile,
  resolveFoodCollisions,
  resolvePhysicalCollisions,
} from '../src/sim/collision.mjs';

function makeStarter(seed = 4242) {
  const rng = new Mulberry32(seed);
  const world = new World();
  world.generateInitialTerrain(rng);
  const colony = new Colony();
  colony.initStarterColony(world, rng, 1_700_000_000_000);
  return { rng, world, colony };
}

function parkUnused(colony, world, keepIds) {
  const keep = new Set(keepIds);
  let slot = 0;
  for (const a of colony.ants) {
    if (keep.has(a.id)) continue;
    const x = world.WIDTH_MM ? world.WIDTH_MM - 20 - slot * 6 : 296 - slot * 5;
    a.x = Math.max(200, Math.min(308, x));
    a.y = world.getSurfaceYMM(a.x) - (a.caste === CASTE.QUEEN ? 0.95 : 0.80);
    a.z = slot % 2 === 0 ? -2.0 : 2.0;
    a.state = ANT_STATE.REST;
    a.targetX = a.x;
    a.targetY = a.y;
    a.waypointIds = null;
    a.detourPoints = null;
    a.stateTimer = 9999;
    a.pauseTimer = 0;
    a.turnProgress = -1;
    slot++;
  }
}

function checkAllOverlaps(colony, world, tick, label) {
  const solidObjects = collectSolidObjects(colony);
  const dishBox = getWaterDishBox(world);
  const ants = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);

  for (const ant of ants) {
    if (dishBox && antOverlapsWaterDish(ant, dishBox, 0)) {
      return `${label} t=${tick}: ant #${ant.id} (${ant.x.toFixed(2)},${ant.y.toFixed(2)},${ant.z.toFixed(2)}) overlaps water dish`;
    }
    for (const obj of solidObjects) {
      if (antOverlapsObject(ant, obj, 0)) {
        return `${label} t=${tick}: ant #${ant.id} (${ant.x.toFixed(2)},${ant.y.toFixed(2)},${ant.z.toFixed(2)}) overlaps ${obj.kind}#${obj.ref?.id} (${obj.x.toFixed(2)},${obj.y.toFixed(2)},${obj.z.toFixed(2)})`;
      }
    }
  }
  for (let i = 0; i < ants.length; i++) {
    for (let j = i + 1; j < ants.length; j++) {
      if (antsOverlap(ants[i], ants[j], 0)) {
        return `${label} t=${tick}: ant #${ants[i].id} (${ants[i].x.toFixed(2)},${ants[i].y.toFixed(2)},${ants[i].z.toFixed(2)}) overlaps ant #${ants[j].id} (${ants[j].x.toFixed(2)},${ants[j].y.toFixed(2)},${ants[j].z.toFixed(2)})`;
      }
    }
  }
  const looseFood = (colony.food || []).filter(
    (f) => (f.carriedBy === null || f.carriedBy === undefined) && f.type !== FOOD_TYPE.WATER && (f.mass ?? 0) > 0.01
  );
  for (let i = 0; i < looseFood.length; i++) {
    for (let j = i + 1; j < looseFood.length; j++) {
      if (foodPiecesOverlap(looseFood[i], looseFood[j], 0)) {
        const a = looseFood[i];
        const b = looseFood[j];
        return `${label} t=${tick}: food #${a.id} (${a.type} ${a.x.toFixed(2)},${a.y.toFixed(2)},${(a.z ?? 0).toFixed(2)}) overlaps food #${b.id} (${b.type} ${b.x.toFixed(2)},${b.y.toFixed(2)},${(b.z ?? 0).toFixed(2)})`;
      }
    }
  }
  return null;
}

test('Surface seeds & protein non-penetration at 20 Hz and 0.25s anti-tunneling steps', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };

  for (const dt of [0.05, 0.25]) {
    const { rng, world, colony } = makeStarter(dt === 0.05 ? 2001 : 2002);
    const baseX = world.entranceX + 35;
    colony.digTips = [];

    // Place a line of seeds and protein directly at z = 0 in the walker's path
    const seed = {
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: baseX,
      y: world.getSurfaceYMM(baseX) - FOOD_REST_OFFSET_MM.seeds,
      z: 0,
      mass: 1.0,
      maxMass: 1.0,
      carbs: 1.0,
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
    const protein = {
      id: colony._nextFoodId++,
      type: FOOD_TYPE.PROTEIN,
      x: baseX + 10,
      y: world.getSurfaceYMM(baseX + 10) - FOOD_REST_OFFSET_MM.protein,
      z: 0,
      mass: 1.0,
      maxMass: 1.0,
      carbs: 0.2,
      protein: 1.0,
      water: 0.35,
      ageSec: 0,
      spoilSec: 5 * DAY_SEC,
      evapSec: null,
      spoiled: false,
      stored: false,
      onMidden: false,
      portable: true,
      carriedBy: null,
    };
    colony.food = [seed, protein];

    const [walker, harvester] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    parkUnused(colony, world, [walker.id, harvester.id]);

    // Walker carries soil across both seeds & protein at z = 0 (will NOT harvest them)
    walker.x = baseX - 10;
    walker.y = world.getSurfaceYMM(walker.x) - 0.80;
    walker.z = 0;
    walker.targetZ = 0;
    walker.angle = 0;
    walker.facingLeft = false;
    walker.carrying = CARRY.SOIL;
    walker.state = ANT_STATE.CARRY_SPOIL;
    walker.stateTimer = 80;
    colony._setDestination(walker, baseX + 24, world.getSurfaceYMM(baseX + 24) - 0.80, world);

    // Harvester approaches the seed from the right side to pick it up intact
    harvester.x = baseX + 22;
    harvester.y = world.getSurfaceYMM(harvester.x) - 0.80;
    harvester.z = 0;
    harvester.targetZ = 0;
    harvester.angle = Math.PI;
    harvester.facingLeft = true;
    harvester.energy = 0.9;
    harvester.carrying = CARRY.NONE;
    harvester.state = ANT_STATE.HARVEST;
    harvester.stateTimer = 80;
    colony._setDestination(harvester, protein.x, protein.y, world);

    const ticks = Math.round(14 / dt);
    let picked = false;
    for (let t = 0; t < ticks; t++) {
      colony.step(world, dt, rng, env, 1_700_000_000_000 + t * Math.round(dt * 1000));
      const err = checkAllOverlaps(colony, world, t, `surface-food dt=${dt}`);
      assert.equal(err, null, err || '');
      if (harvester.carrying === CARRY.PROTEIN && harvester.carryingId === protein.id) {
        picked = true;
      }
    }
    assert.ok(walker.x > baseX + 12, `dt=${dt}: expected walker to pass food cleanly, x=${walker.x.toFixed(2)}`);
    assert.equal(picked, true, `dt=${dt}: expected harvester to pick up protein cleanly without overlapping`);
  }
});

test('Honeydew droplet non-penetration: passers skirt in Z without climbing, harvesters sip at rim', () => {
  const { rng, world, colony } = makeStarter(3003);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  colony.digTips = [];
  const hx = world.entranceX + 36;
  const honey = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.HONEY,
    x: hx,
    y: world.getSurfaceYMM(hx) - FOOD_REST_OFFSET_MM.honey,
    z: 0,
    mass: 2.2,
    maxMass: 2.2,
    carbs: 1.0,
    protein: 0.0,
    water: 0.75,
    ageSec: 0,
    spoilSec: 3 * DAY_SEC,
    evapSec: null,
    spoiled: false,
    stored: false,
    onMidden: false,
    portable: false,
    carriedBy: null,
  };
  colony.food = [honey];
  const honeyBounds = getFoodBounds(honey);

  const [passer, sipper] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [passer.id, sipper.id]);

  // Passer walks straight across hx at z=0 -> must skirt in Z, NEVER climb on top of honey
  passer.x = hx - 12;
  passer.y = world.getSurfaceYMM(passer.x) - 0.80;
  passer.z = 0;
  passer.targetZ = 0;
  passer.angle = 0;
  passer.facingLeft = false;
  passer.carrying = CARRY.SOIL;
  passer.state = ANT_STATE.CARRY_SPOIL;
  passer.stateTimer = 80;
  colony._setDestination(passer, hx + 16, world.getSurfaceYMM(hx + 16) - 0.80, world);

  // Sipper approaches from the right at z=0 to sip honeydew
  sipper.x = hx + 10;
  sipper.y = world.getSurfaceYMM(hx + 10) - 0.80;
  sipper.z = 0;
  sipper.targetZ = 0;
  sipper.angle = Math.PI;
  sipper.facingLeft = true;
  sipper.energy = 0.85;
  sipper.cropCarbs = 0.05;
  sipper.carrying = CARRY.NONE;
  sipper.state = ANT_STATE.HARVEST;
  sipper.stateTimer = 80;
  colony._setDestination(sipper, hx, honey.y, world);

  let climbedOnHoney = false;
  const startCarbs = sipper.cropCarbs;
  let sipperSipped = false;

  for (let t = 0; t < 240; t++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + t * 50);
    const err = checkAllOverlaps(colony, world, t, 'honeydew');
    assert.equal(err, null, err || '');
    if (Math.abs(passer.x - hx) < honeyBounds.rx * 0.7 && passer.y < honeyBounds.topY - 0.1) {
      climbedOnHoney = true;
    }
    if (sipper.cropCarbs > startCarbs + 0.15) {
      sipperSipped = true;
    }
  }

  assert.equal(climbedOnHoney, false, 'non-harvester must skirt around honeydew in Z, never climbing on top');
  assert.ok(passer.x > hx + 8, `expected passer to skirt past honeydew, ended at x=${passer.x.toFixed(2)}`);
  assert.equal(sipperSipped, true, `expected sipper to fill cropCarbs from honeydew rim (carbs=${sipper.cropCarbs.toFixed(2)})`);
});

test('Granary stored-food non-penetration during traversal, deposit, and eating', () => {
  const { rng, world, colony } = makeStarter(4004);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const granary = world.carveChamber('granary', entX + 20, entY + 34, 15, 6.4, false);
  world._carveTunnelSegment(entX, entY + 34, granary.x - granary.rx * 0.5, entY + 34, 4.2, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'shaft_junc', x: entX, y: entY + 34, parentId: 'surface_entry' },
    { id: 'node_ch_1', x: granary.x, y: granary.y, parentId: 'shaft_junc' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  colony.food = [];
  for (let i = 0; i < 6; i++) {
    const cx = granary.x - 3 + i * 1.4;
    const fy = world.getChamberFloorYMM(granary, cx) - FOOD_REST_OFFSET_MM.seeds;
    colony.food.push({
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: cx,
      y: fy,
      z: 1.7,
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
      portable: true,
      carriedBy: null,
    });
  }
  const carriedSeed = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: granary.x - 8,
    y: granary.y,
    z: 1.7,
    mass: 1.0,
    maxMass: 1.0,
    carbs: 1.0,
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

  const [carrier, eater, traverser] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [carrier.id, eater.id, traverser.id]);

  // 1. Carrier deposits seed into granary
  carrier.x = granary.x - 8;
  carrier.y = world.getChamberFloorYMM(granary, carrier.x) - 0.80;
  carrier.z = -1.2;
  carrier.cropCarbs = 0;
  carrier.cropProtein = 0;
  carrier.hydration = 0.7;
  carrier.carrying = CARRY.SEED;
  carrier.carryingId = carriedSeed.id;
  carriedSeed.carriedBy = carrier.id;
  colony._routeReturnFoodToChamber(carrier, world, granary, rng, null);

  // 2. Eater eats a stored seed
  const targetSeed = colony.food[0];
  eater.x = targetSeed.x - 3.5;
  eater.y = world.getChamberFloorYMM(granary, eater.x) - 0.80;
  eater.z = 1.7;
  eater.energy = 0.4;
  eater.cropCarbs = 0.0;
  eater.cropProtein = 0.0;
  eater.hydration = 0.7;
  eater.state = ANT_STATE.HARVEST;
  eater.stateTimer = 80;
  colony._setDestination(eater, targetSeed.x, targetSeed.y, world);

  // 3. Traverser walks right across the chamber past the stored pile
  traverser.x = granary.x - 10.5;
  traverser.y = world.getChamberFloorYMM(granary, traverser.x) - 0.80;
  traverser.z = 0.2;
  traverser.cropCarbs = 0;
  traverser.cropProtein = 0;
  traverser.hydration = 0.7;
  traverser.carrying = CARRY.NONE;
  traverser.state = ANT_STATE.REST;
  traverser.stateTimer = 80;
  colony._setDestination(traverser, granary.x + 9, world.getChamberFloorYMM(granary, granary.x + 9) - 0.80, world);

  const startMass = targetSeed.mass;
  for (let t = 0; t < 240; t++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + t * 50);
    const err = checkAllOverlaps(colony, world, t, 'granary');
    assert.equal(err, null, err || '');
  }

  assert.equal(carriedSeed.carriedBy, null, 'carrier should have deposited carried seed in granary');
  assert.equal(carriedSeed.stored, true, 'deposited seed should be marked stored');
  assert.ok(targetSeed.mass < startMass, `eater should have eaten from stored seed (${startMass} -> ${targetSeed.mass})`);
  assert.ok(traverser.x > granary.x + 3, `traverser should pass stored pile cleanly, x=${traverser.x.toFixed(2)}`);
});

test('Ant-vs-Ant non-penetration: head-on surface, vertical shaft, queen retinue, and 3D pivot U-turns', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };

  // (a) Head-on surface workers at identical Z pass cleanly in Z with 0 overlaps
  {
    const { rng, world, colony } = makeStarter(5001);
    colony.digTips = [];
    const [wA, wB] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    parkUnused(colony, world, [wA.id, wB.id]);

    wA.x = world.entranceX + 20; wA.y = world.getSurfaceYMM(wA.x) - 0.80; wA.z = 0; wA.targetZ = 0;
    wA.angle = 0; wA.facingLeft = false; wA.state = ANT_STATE.FORAGE; wA.greetCooldown = 999; wA.stateTimer = 80;
    colony._setDestination(wA, world.entranceX + 46, world.getSurfaceYMM(world.entranceX + 46) - 0.80, world);

    wB.x = world.entranceX + 42; wB.y = world.getSurfaceYMM(wB.x) - 0.80; wB.z = 0; wB.targetZ = 0;
    wB.angle = Math.PI; wB.facingLeft = true; wB.state = ANT_STATE.FORAGE; wB.greetCooldown = 999; wB.stateTimer = 80;
    colony._setDestination(wB, world.entranceX + 16, world.getSurfaceYMM(world.entranceX + 16) - 0.80, world);

    for (let t = 0; t < 160; t++) {
      colony.step(world, 0.05, rng, env);
      const err = checkAllOverlaps(colony, world, t, 'head-on-surface');
      assert.equal(err, null, err || '');
    }
    assert.ok(wA.x > world.entranceX + 35 && wB.x < world.entranceX + 25, 'head-on workers should pass cleanly');
  }

  // (b) Opposing vertical-shaft streams pass with 0 overlaps
  {
    const { rng, world, colony } = makeStarter(5002);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.0, rng, true);
    world.recomputeSurfaceProfile();
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'mid_1', x: entX, y: entY + 15, parentId: 'surface_entry' },
      { id: 'mid_2', x: entX, y: entY + 30, parentId: 'mid_1' },
      { id: 'bot', x: entX, y: entY + 44, parentId: 'mid_2' },
    ];
    colony.digTips = [];
    const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    const climbers = workers.slice(0, 3);
    const descenders = workers.slice(3, 6);
    parkUnused(colony, world, [...climbers, ...descenders].map((w) => w.id));

    for (let i = 0; i < 3; i++) {
      const c = climbers[i];
      c.x = entX; c.y = entY + 36 + i * 3; c.z = 0; c.angle = -Math.PI * 0.5;
      c.state = ANT_STATE.CARRY_SPOIL; c.carrying = CARRY.SOIL; c.stateTimer = 120;
      colony._setDestination(c, entX + 18, world.getSurfaceYMM(entX + 18) - 0.80, world);

      const d = descenders[i];
      d.x = entX; d.y = entY + 6 + i * 3; d.z = 0; d.angle = Math.PI * 0.5;
      d.state = ANT_STATE.REST; d.carrying = CARRY.NONE; d.stateTimer = 120;
      colony._setDestination(d, entX, entY + 42, world);
    }

    for (let t = 0; t < 240; t++) {
      colony.step(world, 0.05, rng, env);
      const err = checkAllOverlaps(colony, world, t, 'vertical-shaft');
      assert.equal(err, null, err || '');
    }
    assert.ok(climbers.filter((c) => c.y < entY + 14).length >= 2, 'climbers should ascend shaft');
    assert.ok(descenders.filter((d) => d.y > entY + 28).length >= 2, 'descenders should descend shaft');
  }

  // (c) Queen surrounded by retinue tending & feeding has 0 overlaps while queen tends/feeds succeed
  {
    const { rng, world, colony } = makeStarter(5003);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
    const royal = world.carveChamber('royal', entX, entY + 34, 15, 6.4, false);
    world.shaftNodes = [
      { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
      { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
    ];
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    const floorY = world.getChamberFloorYMM(royal, royal.x);
    const queen = colony.getQueen();
    queen.x = royal.x; queen.y = floorY - 0.95; queen.z = 2.0; queen.angle = 0; queen.facingLeft = false;
    queen.energy = 0.55; queen.cropProtein = 0.30; queen.hydration = 0.8; queen.state = ANT_STATE.REST; queen.stateTimer = 999;
    queen.targetX = queen.x; queen.targetY = queen.y; queen.targetZ = queen.z;

    const retinue = colony.ants.filter((a) => a.caste === CASTE.WORKER).slice(0, 4);
    parkUnused(colony, world, [queen.id, ...retinue.map((r) => r.id)]);
    const starts = [-5.5, -4.2, 4.2, 5.5];
    retinue.forEach((w, i) => {
      w.x = queen.x + starts[i];
      w.y = world.getChamberFloorYMM(royal, w.x) - 0.80;
      w.z = 2.0;
      w.angle = starts[i] > 0 ? Math.PI : 0;
      w.facingLeft = starts[i] > 0;
      w.cropProtein = 0.7;
      w.cropCarbs = 0.7;
      w.state = ANT_STATE.NURSE;
      w.queenTendCooldown = 0;
      w.stateTimer = 25;
      colony._setDestination(w, queen.x + (starts[i] > 0 ? 4.4 : -4.4), world.getChamberFloorYMM(royal, queen.x) - 0.80, world);
    });

    const startQProt = queen.cropProtein;
    for (let t = 0; t < 200; t++) {
      colony.step(world, 0.05, rng, env);
      const err = checkAllOverlaps(colony, world, t, 'queen-retinue');
      assert.equal(err, null, err || '');
    }
    assert.ok(queen.cropProtein > startQProt || colony.stats.queenTendCount > 0 || colony.stats.trophallaxisCount > 0,
      'retinue should tend or feed queen without overlapping');
  }

  // (d) 3D pivot U-turns next to another ant and food maintain 0 overlaps throughout turn
  {
    const { rng, world, colony } = makeStarter(5004);
    colony.digTips = [];
    const [wTurn, wStill] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    parkUnused(colony, world, [wTurn.id, wStill.id]);
    const x0 = world.entranceX + 30;
    const surfY = world.getSurfaceYMM(x0);
    wTurn.x = x0; wTurn.y = surfY - 0.80; wTurn.z = 0; wTurn.angle = 0; wTurn.facingLeft = false;
    wStill.x = x0 + 2.8; wStill.y = surfY - 0.80; wStill.z = 0.4; wStill.angle = Math.PI; wStill.facingLeft = true;
    wStill.state = ANT_STATE.REST; wStill.stateTimer = 999; wStill.speed = 0;
    colony.food = [{
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: x0 - 1.2,
      y: surfY - FOOD_REST_OFFSET_MM.seeds,
      z: 0.6,
      mass: 1.0, maxMass: 1.0, carbs: 1.0, protein: 0.35, water: 0.05,
      ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: false, onMidden: false, portable: true, carriedBy: null,
    }];
    colony._startPivotTurn(wTurn, Math.PI, world, rng, { toFacingLeft: true });
    let sawTurning = false;
    for (let t = 0; t < 40; t++) {
      colony.step(world, 0.05, rng, env);
      if (wTurn.turnProgress > 0 && wTurn.turnProgress < 1) sawTurning = true;
      const err = checkAllOverlaps(colony, world, t, 'pivot-turn');
      assert.equal(err, null, err || '');
    }
    assert.equal(sawTurning, true, 'expected to verify overlaps during an active 3D pivot U-turn');
  }
});

test('Water dish solid non-penetration during approach, rim crossing, and drinking', () => {
  const { rng, world, colony } = makeStarter(6006);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  colony.digTips = [];
  const dish = world.waterDish;
  const halfW = dish.widthMM * 0.5;
  const rimY = world.getWaterDishRimYMM();
  const [drinker, crosser] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [drinker.id, crosser.id]);

  drinker.x = dish.x + halfW + 4.5;
  drinker.y = world.getSurfaceYMM(drinker.x) - 0.80;
  drinker.z = 0;
  drinker.hydration = 0.25;
  drinker.state = ANT_STATE.FORAGE;
  drinker.stateTimer = 80;

  crosser.x = dish.x - halfW - 6;
  crosser.y = world.getSurfaceYMM(crosser.x) - 0.80;
  crosser.z = 0;
  crosser.carrying = CARRY.NONE;
  crosser.hydration = 0.95;
  crosser.state = ANT_STATE.FORAGE;
  crosser.stateTimer = 80;
  colony._setDestination(crosser, dish.x + halfW + 10, world.getSurfaceYMM(dish.x + halfW + 10) - 0.80, world);

  let drank = false;
  let crosserCrossed = false;
  let crosserMinY = crosser.y;
  let crosserMaxDy = 0;
  let crosserPrevY = crosser.y;
  let drinkerMinY = drinker.y;
  for (let t = 0; t < 260; t++) {
    colony.step(world, 0.05, rng, env);
    const err = checkAllOverlaps(colony, world, t, 'water-dish');
    assert.equal(err, null, err || '');
    if (drinker.hydration > 0.55) drank = true;
    if (drinker.y < drinkerMinY) drinkerMinY = drinker.y;
    if (crosser.x > dish.x + halfW + 4) crosserCrossed = true;
    if (crosser.y < crosserMinY) crosserMinY = crosser.y;
    const dy = Math.abs(crosser.y - crosserPrevY);
    if (dy > crosserMaxDy) crosserMaxDy = dy;
    crosserPrevY = crosser.y;
  }
  assert.equal(drank, true, `expected thirsty ant to drink from dish rim (hydration=${drinker.hydration.toFixed(2)})`);
  assert.ok(drinkerMinY <= rimY + 0.15, `expected drinker to climb to rim height (minY=${drinkerMinY.toFixed(2)}, rimY=${rimY.toFixed(2)})`);
  assert.ok(crosserMinY <= rimY - 0.5, `expected L->R crosser to climb onto dish rim (minY=${crosserMinY.toFixed(2)}, rimY=${rimY.toFixed(2)})`);
  assert.equal(crosserCrossed, true, `expected L->R crosser to cross dish (x=${crosser.x.toFixed(2)})`);
  assert.ok(crosserMaxDy < 0.8, `expected smooth L->R crossing at 20 Hz (maxDy=${crosserMaxDy.toFixed(2)})`);

  // R->L crossing across the water dish at both 20 Hz (dt=0.05s) and 4 Hz (dt=0.25s)
  for (const [dt, maxTicks, dyLimit] of [[0.05, 160, 0.8], [0.25, 32, 1.2]]) {
    const s = makeStarter(6006);
    s.colony.digTips = [];
    const d = s.world.waterDish;
    const hw = d.widthMM * 0.5;
    const rY = s.world.getWaterDishRimYMM();
    const w = s.colony.ants.find((a) => a.caste === CASTE.WORKER);
    s.colony.ants = [w];
    w.x = d.x + hw + 6;
    w.y = s.world.getSurfaceYMM(w.x) - 0.80;
    w.z = 0.2;
    w.angle = Math.PI;
    w.headAngle = Math.PI;
    w.gasterAngle = Math.PI;
    w.facingLeft = true;
    w.carrying = CARRY.NONE;
    w.hydration = 0.95;
    w.energy = 0.95;
    let reachedRim = false;
    let crossed = false;
    let maxDy = 0;
    let prevY = w.y;
    for (let t = 0; t < maxTicks; t++) {
      w.state = ANT_STATE.FORAGE;
      w.stateTimer = 100;
      w.pauseTimer = 0;
      w.pauseKind = 0;
      w.targetX = d.x - hw - 6;
      w.targetY = s.world.getSurfaceYMM(w.targetX) - 0.80;
      s.colony.step(s.world, dt, s.rng, env);
      const err = checkAllOverlaps(s.colony, s.world, t, `water-dish-rl-${dt}`);
      assert.equal(err, null, err || '');
      if (Math.abs(w.x - d.x) < hw && w.y <= rY - 0.5) reachedRim = true;
      const dy = Math.abs(w.y - prevY);
      if (dy > maxDy) maxDy = dy;
      prevY = w.y;
      if (w.x < d.x - hw - 3) {
        crossed = true;
        break;
      }
    }
    assert.equal(reachedRim, true, `expected R->L crosser (dt=${dt}) to reach dish rim`);
    assert.equal(crossed, true, `expected R->L crosser (dt=${dt}) to cross dish within 8s (x=${w.x.toFixed(2)})`);
    assert.ok(maxDy < dyLimit, `expected smooth R->L crossing (dt=${dt}, maxDy=${maxDy.toFixed(2)})`);
  }
});

test('Brood and corpse solid non-penetration during nursing and necrophoresis', () => {
  const { rng, world, colony } = makeStarter(7007);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  const nursery = world.carveChamber('nursery', entX, entY + 34, 15, 6.4, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: nursery.x, y: nursery.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  const floorY = world.getChamberFloorYMM(nursery, nursery.x);

  const larva = {
    id: colony._nextBroodId++,
    stage: BROOD_STAGE.LARVA,
    x: nursery.x,
    y: floorY - 0.55,
    z: 0,
    progress: 0.3,
    nutrition: 0.35,
    drySec: 0,
    carriedBy: null,
  };
  colony.brood = [larva];

  const corpseX = entX + 36;
  const corpse = {
    id: colony._nextCorpseId++,
    caste: CASTE.WORKER,
    x: corpseX,
    y: world.getSurfaceYMM(corpseX) - 0.60,
    z: 0,
    angle: 0,
    deadSec: 16000,
    onMidden: false,
    carriedBy: null,
  };
  colony.corpses = [corpse];

  const [nurse, undertaker] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [nurse.id, undertaker.id]);

  nurse.x = nursery.x - 6;
  nurse.y = floorY - 0.80;
  nurse.z = 0;
  nurse.cropProtein = 0.6;
  nurse.state = ANT_STATE.NURSE;
  nurse.stateTimer = 80;
  colony._setDestination(nurse, larva.x, larva.y, world);

  undertaker.x = corpseX - 8;
  undertaker.y = world.getSurfaceYMM(corpseX - 8) - 0.80;
  undertaker.z = 0;
  undertaker.state = ANT_STATE.NECROPHORESIS;
  undertaker.carrying = CARRY.NONE;
  undertaker.stateTimer = 80;
  colony._setDestination(undertaker, corpse.x, corpse.y, world);

  let fedLarva = false;
  let grabbedCorpse = false;
  for (let t = 0; t < 200; t++) {
    colony.step(world, 0.05, rng, env);
    const err = checkAllOverlaps(colony, world, t, 'brood-corpse');
    assert.equal(err, null, err || '');
    if (larva.nutrition > 0.45) fedLarva = true;
    if (corpse.carriedBy === undertaker.id || corpse.onMidden) grabbedCorpse = true;
  }
  assert.equal(fedLarva, true, `expected nurse to feed larva without overlapping (nutrition=${larva.nutrition.toFixed(2)})`);
  assert.equal(grabbedCorpse, true, 'expected undertaker to pick up corpse cleanly without overlapping');
});

test('Reverse direction: falling objects deflect off ants and addFood dropped onto an ant has 0 overlaps', () => {
  const { rng, world, colony } = makeStarter(8008);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 42, 5.0, rng, false);
  const ch = world.carveChamber('royal', entX, entY + 42, 15, 6.4, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: ch.x, y: ch.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  const floorY = world.getChamberFloorYMM(ch, ch.x);

  const [stillW, surfW] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [stillW.id, surfW.id]);
  stillW.x = ch.x; stillW.y = floorY - 0.80; stillW.z = 0; stillW.angle = 0; stillW.facingLeft = false;
  stillW.speed = 0; stillW.state = ANT_STATE.REST; stillW.stateTimer = 9999;

  // Drop seed, protein, egg, and corpse directly above stillW at z = 0
  colony.food = [
    {
      id: colony._nextFoodId++, type: FOOD_TYPE.SEEDS, x: ch.x - 0.2, y: floorY - 12, z: 0,
      mass: 1, maxMass: 1, carbs: 1, protein: 0.35, water: 0.05,
      ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
    },
    {
      id: colony._nextFoodId++, type: FOOD_TYPE.PROTEIN, x: ch.x + 0.6, y: floorY - 18, z: 0,
      mass: 1, maxMass: 1, carbs: 0.2, protein: 1, water: 0.35,
      ageSec: 0, spoilSec: 5 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
    },
  ];
  colony.brood = [{
    id: colony._nextBroodId++, stage: BROOD_STAGE.EGG, x: ch.x - 0.8, y: floorY - 15, z: 0,
    progress: 0.1, nutrition: 1, drySec: 0, carriedBy: null,
  }];
  colony.corpses = [{
    id: colony._nextCorpseId++, caste: CASTE.WORKER, x: ch.x + 0.2, y: floorY - 22, z: 0,
    angle: 0, deadSec: 0, onMidden: false, carriedBy: null,
  }];

  for (let t = 0; t < 60; t++) {
    colony.step(world, 0.05, rng, env);
    const err = checkAllOverlaps(colony, world, t, 'falling-onto-ant');
    assert.equal(err, null, err || '');
  }
  for (const f of colony.food) {
    assert.ok(f.y > floorY - 2.0, `falling food #${f.id} should reach floor, y=${f.y.toFixed(2)}, floor=${floorY.toFixed(2)}`);
  }
  assert.ok(colony.brood[0].y > floorY - 2.0, 'falling egg should reach floor');
  assert.ok(colony.corpses[0].y > floorY - 2.0, 'falling corpse should reach floor');

  // Drop food directly onto a living surface ant via addFood -> 0 overlaps immediately & afterward
  surfW.x = entX + 60;
  surfW.y = world.getSurfaceYMM(surfW.x) - 0.80;
  surfW.z = 0;
  surfW.speed = 0;
  surfW.state = ANT_STATE.REST;
  surfW.stateTimer = 9999;

  for (const type of [FOOD_TYPE.SEEDS, FOOD_TYPE.PROTEIN, FOOD_TYPE.HONEY]) {
    colony.addFood(world, type, surfW.x, rng);
    const immErr = checkAllOverlaps(colony, world, 0, `addFood-${type}-imm`);
    assert.equal(immErr, null, immErr || '');
    for (let t = 1; t <= 20; t++) {
      colony.step(world, 0.05, rng, env);
      const err = checkAllOverlaps(colony, world, t, `addFood-${type}`);
      assert.equal(err, null, err || '');
    }
  }
});

test('Full multi-seed live colony invariant sweep: 0 soil, dish, food, brood, corpse, or ant-ant overlaps', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  for (const seed of [1337, 9001]) {
    const { rng, world, colony } = makeStarter(seed);
    // Warm up excavation briefly so there is a real shaft/entrance mouth, then add seeds, protein, honey, and brood
    for (let i = 0; i < 60; i++) {
      colony.step(world, 0.25, rng, env, 1_700_000_000_000 + i * 250);
    }
    colony.addFood(world, FOOD_TYPE.SEEDS, world.entranceX + 18, rng);
    colony.addFood(world, FOOD_TYPE.PROTEIN, world.entranceX - 20, rng);
    colony.addFood(world, FOOD_TYPE.HONEY, world.entranceX + 36, rng);
    const eggX = world.entranceX - 10;
    colony.brood.push({
      id: colony._nextBroodId++,
      stage: BROOD_STAGE.EGG,
      x: eggX,
      y: world.getSurfaceYMM(eggX) - 0.55,
      z: 0,
      progress: 0.1,
      nutrition: 1,
      drySec: 0,
      carriedBy: null,
    });
    colony.step(world, 0.05, rng, env, 1_700_000_020_000);

    for (let t = 0; t < 600; t++) {
      colony.step(world, 0.05, rng, env, 1_700_000_020_050 + t * 50);
      const err = checkAllOverlaps(colony, world, t, `live-seed-${seed}`);
      assert.equal(err, null, err || '');

      for (const a of colony.ants) {
        if (a.state === ANT_STATE.DEAD) continue;
        const pts = colony.getAntSegmentPoints(a);
        assert.equal(world.isSolidMM(a.x, a.y), false, `seed ${seed} t=${t} ant #${a.id} center in solid soil`);
        assert.equal(world.isSolidMM(pts.headX, pts.headY), false, `seed ${seed} t=${t} ant #${a.id} head in solid soil`);
        assert.equal(world.isSolidMM(pts.gasterX, pts.gasterY), false, `seed ${seed} t=${t} ant #${a.id} gaster in solid soil`);
        // Sanity check spheres are valid finite numbers
        for (const sp of getAntBodySpheres(a)) {
          assert.ok(Number.isFinite(sp.x) && Number.isFinite(sp.y) && Number.isFinite(sp.z));
        }
      }
    }
    assert.ok(getBroodBounds(colony.brood[0]) || colony.brood.length === 0 || colony.brood[0].carriedBy !== null);
    assert.equal(getCorpseBounds(null), null);
  }
});

test('Queen vs food resolves in Z/X on chamber floor with 0 overlaps instead of lifting atop pile', () => {
  const { rng, world, colony } = makeStarter(9191);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 42, 4.4, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 42, 15.5, 6.2, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const floorY = world.getChamberFloorYMM(royal, royal.x);
  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = floorY - 0.95;
  queen.z = 1.6;
  queen.angle = 0;
  queen.facingLeft = false;
  queen.surfacePlane = 0;
  queen.turnProgress = -1;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 999;
  queen.targetX = queen.x;
  queen.targetY = queen.y;

  parkUnused(colony, world, [queen.id]);

  // Place overlapping seed and protein right under the queen's footprint in Z/X
  colony.food = [
    {
      id: colony._nextFoodId++, type: FOOD_TYPE.SEEDS, x: royal.x + 0.2, y: floorY - FOOD_REST_OFFSET_MM.seeds, z: 1.6,
      mass: 1, maxMass: 1, carbs: 1, protein: 0.35, water: 0.05,
      ageSec: 0, spoilSec: 21 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
    },
    {
      id: colony._nextFoodId++, type: FOOD_TYPE.PROTEIN, x: royal.x - 0.8, y: floorY - FOOD_REST_OFFSET_MM.protein, z: 1.6,
      mass: 1, maxMass: 1, carbs: 0.2, protein: 1, water: 0.35,
      ageSec: 0, spoilSec: 5 * DAY_SEC, evapSec: null, spoiled: false, stored: true, onMidden: false, portable: true, carriedBy: null,
    },
  ];

  resolvePhysicalCollisions(colony, world, 0.05, { iterations: 36 });
  const err = checkAllOverlaps(colony, world, 0, 'queen-vs-food');
  assert.equal(err, null, err || '');
  assert.ok(
    Math.abs(queen.y - (floorY - 0.95)) < 0.25,
    `expected queen grounded on chamber floor (y=${(floorY - 0.95).toFixed(2)}), got y=${queen.y.toFixed(2)}`
  );
});

test('Ant bread and chaff collision bounds, queen avoidance, and live milling zero-overlap invariant', () => {
  const { rng, world, colony } = makeStarter(202608);
  const env = { light: 0.9, tempC: 24.0, phase: 'day', hour: 13 };
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 52, 4.2, rng, false);
  const granary = world.carveChamber('granary', entX + 18, entY + 34, 13, 5.4, false);
  const royal = world.carveChamber('royal', entX, entY + 52, 14, 5.6, false);
  world._carveTunnelSegment(entX, entY + 34, granary.x, granary.y, 4.0, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_g', x: granary.x, y: granary.y, parentId: 'surface_entry' },
    { id: 'node_r', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const royalFloor = world.getChamberFloorYMM(royal, royal.x);
  const granaryFloor = world.getChamberFloorYMM(granary, granary.x);
  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = royalFloor - 0.95;
  queen.z = 1.6;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 999;

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const miller = workers[0];
  parkUnused(colony, world, [queen.id, miller.id]);

  // 1. Bread and chaff return valid climbable bounds & queen resolves off them in Z/X without climbing
  const bread = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.BREAD,
    x: royal.x + 0.1,
    y: royalFloor - FOOD_REST_OFFSET_MM.bread,
    z: 1.6,
    mass: 0.75,
    maxMass: 0.75,
    carbs: 1.25,
    protein: 0.55,
    water: 0.32,
    ageSec: 0,
    spoilSec: 2.5 * DAY_SEC,
    evapSec: null,
    spoiled: false,
    stored: true,
    onMidden: false,
    portable: true,
    carriedBy: null,
  };
  const chaff = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.CHAFF,
    x: royal.x - 0.7,
    y: royalFloor - FOOD_REST_OFFSET_MM.chaff,
    z: 1.6,
    mass: 0.45,
    maxMass: 0.45,
    carbs: 0,
    protein: 0,
    water: 0,
    ageSec: 0,
    spoilSec: null,
    evapSec: null,
    spoiled: false,
    stored: false,
    onMidden: false,
    portable: true,
    carriedBy: null,
  };
  assert.equal(getFoodBounds(bread)?.kind, FOOD_TYPE.BREAD);
  assert.equal(getFoodBounds(chaff)?.kind, FOOD_TYPE.CHAFF);
  colony.food = [bread, chaff];
  resolvePhysicalCollisions(colony, world, 0.05, { iterations: 36 });
  assert.equal(checkAllOverlaps(colony, world, 0, 'queen-vs-bread-chaff'), null);
  assert.ok(Math.abs(queen.y - (royalFloor - 0.95)) < 0.25, 'queen should stay grounded rather than climbing onto bread/chaff');

  // 2. Live milling -> carry -> deposit maintains zero physical overlaps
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
  miller.x = granary.x - 1.8;
  miller.y = granaryFloor - 0.80;
  miller.z = 1.6;
  miller.hydration = 0.9;
  miller.energy = 0.9;
  colony._assignSeedMilling(miller, seed, world);
  for (let i = 0; i < 40; i++) {
    colony.step(world, 0.2, rng, env);
    const err = checkAllOverlaps(colony, world, i, 'live-milling');
    assert.equal(err, null, err || '');
  }
  assert.ok(colony.stats.breadMilled >= 1, 'live milling step should produce ant bread');
});

test('Surface seed piling: repeated drops form multi-layer non-overlapping mound without floating', () => {
  const { rng, world, colony } = makeStarter(202611);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  colony.digTips = [];
  colony.ants = [];

  const dropX = world.entranceX + 40;
  for (let d = 0; d < 8; d++) {
    colony.addFood(world, FOOD_TYPE.SEEDS, dropX, rng);
    const immErr = checkAllOverlaps(colony, world, d, `seed-pile-drop-${d}`);
    assert.equal(immErr, null, immErr || '');
  }
  assert.equal(colony.food.length, 48, 'expected 8 batches * 6 seeds = 48 seeds');

  for (let t = 0; t < 80; t++) {
    colony.step(world, 0.05, rng, env);
    const err = checkAllOverlaps(colony, world, t, 'seed-pile-settle');
    assert.equal(err, null, err || '');
  }

  let maxHeight = 0;
  let elevatedCount = 0;
  let highCount = 0;
  let baseCount = 0;
  const allBounds = colony.food.map((f) => ({ f, b: getFoodBounds(f) }));
  const rawBounds = allBounds.map((e) => e.b);
  const dishBox = getWaterDishBox(world);

  for (const { f, b } of allBounds) {
    assert.ok(b, `missing bounds for seed #${f.id}`);
    const surfY = world.getSurfaceYMM(f.x);
    const heightAboveSand = surfY - FOOD_REST_OFFSET_MM.seeds - f.y;
    assert.equal(world.isSolidMM(b.x, b.y), false, `seed #${f.id} penetrated solid soil`);
    if (world.waterDish) {
      assert.ok(
        Math.abs(f.x - world.waterDish.x) > world.waterDish.widthMM * 0.5 + b.rx + 1.0,
        `seed #${f.id} encroached on water dish`
      );
    }
    if (heightAboveSand > maxHeight) maxHeight = heightAboveSand;
    if (heightAboveSand > 0.5) elevatedCount++;
    if (heightAboveSand > 0.8) highCount++;
    if (Math.abs(heightAboveSand) <= 0.12) baseCount++;

    // Every elevated seed must be stably cradled by >= 2 grains (no floating, no 1-on-1 columns, no overhangs)
    if (heightAboveSand > 0.15) {
      const others = rawBounds.filter((o) => o.ref?.id !== f.id);
      const sup = computeFoodSupportAt(f, b, b.x, b.z, b.bottomY, null, others, world, dishBox, {
        forceSurfaceFloor: true,
      });
      assert.ok(
        sup && sup.supportedBy !== null,
        `elevated seed #${f.id} (h=${heightAboveSand.toFixed(2)}mm at x=${f.x.toFixed(2)},y=${f.y.toFixed(2)},z=${f.z.toFixed(2)}) is floating without support`
      );
      const stab = evaluateFoodStability(f, b, { x: b.x, cy: b.y, z: b.z, supportedBy: sup.supportedBy }, others, world, 0.10);
      assert.ok(
        stab.grainCount >= 2,
        `elevated seed #${f.id} (h=${heightAboveSand.toFixed(2)}mm) sits on only ${stab.grainCount} grain(s) (vertical column)`
      );
      assert.equal(
        stab.stable,
        true,
        `elevated seed #${f.id} (h=${heightAboveSand.toFixed(2)}mm) is not stably cradled (grainCount=${stab.grainCount}, maxGap=${stab.maxGap?.toFixed(2)})`
      );
    }
  }

  assert.ok(baseCount >= 10, `expected base seeds resting on sand, got ${baseCount}`);
  assert.ok(elevatedCount >= 8, `expected multiple elevated piled seeds (>0.5mm), got ${elevatedCount}`);
  assert.ok(highCount >= 6, `expected multiple upper piled seeds (>0.8mm), got ${highCount}`);
  assert.ok(maxHeight >= 1.35, `expected mound peak height >= 1.35mm above sand, got ${maxHeight.toFixed(2)}mm`);
});

test('Falling food non-penetration (CCD): stacked mid-air drops never pass through each other and collapse when base removed', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  for (const dt of [0.05, 0.25]) {
    const { rng, world, colony } = makeStarter(dt === 0.05 ? 202612 : 202613);
    colony.digTips = [];
    colony.ants = [];
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.4, rng, false);
    const ch = world.carveChamber('granary', entX, entY + 48, 14, 6.2, false);
    world.recomputeSurfaceProfile();
    const floorY = world.getChamberFloorYMM(ch, entX);

    const makeSeed = (y) => ({
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: entX,
      y,
      z: 1.5,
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
      portable: true,
      carriedBy: null,
    });
    const seedA = makeSeed(floorY - 12);
    const seedB = makeSeed(floorY - 16);
    const seedC = makeSeed(floorY - 20);
    colony.food = [seedA, seedB, seedC];

    const ticks = Math.round(3.0 / dt);
    for (let t = 0; t < ticks; t++) {
      colony.step(world, dt, rng, env);
      const err = checkAllOverlaps(colony, world, t, `falling-ccd dt=${dt}`);
      assert.equal(err, null, err || '');
      // Check that no seed overtakes a lower seed while still aligned horizontally in the column
      const pairs = [[seedC, seedB], [seedB, seedA], [seedC, seedA]];
      for (const [upper, lower] of pairs) {
        if (Math.abs(upper.x - lower.x) < 0.8 && Math.abs((upper.z ?? 0) - (lower.z ?? 0)) < 0.8) {
          assert.ok(
            upper.y < lower.y,
            `dt=${dt} t=${t}: upper seed #${upper.id} (${upper.y.toFixed(2)}) passed through lower seed #${lower.id} (${lower.y.toFixed(2)})`
          );
        }
      }
    }

    // Remove bottom seed -> upper seeds fall cleanly with 0 overlaps
    colony.food = [seedB, seedC];
    const bBefore = seedB.y;
    const cBefore = seedC.y;
    for (let t = 0; t < ticks; t++) {
      colony.step(world, dt, rng, env);
      const err = checkAllOverlaps(colony, world, t, `falling-collapse dt=${dt}`);
      assert.equal(err, null, err || '');
    }
    assert.ok(seedB.y > bBefore + 0.3 || Math.abs(seedB.y - (floorY - FOOD_REST_OFFSET_MM.seeds)) < 0.2,
      `dt=${dt}: expected seedB to fall toward floor after removing base (${bBefore.toFixed(2)} -> ${seedB.y.toFixed(2)})`);
    assert.ok(seedC.y >= cBefore, `dt=${dt}: expected seedC to drop or stay grounded (${cBefore.toFixed(2)} -> ${seedC.y.toFixed(2)})`);
  }
});

test('Mixed food types and honeydew non-penetration: seeds/protein/bread/chaff stack cleanly, honey stays clear', () => {
  const { rng, world, colony } = makeStarter(202614);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  colony.digTips = [];
  colony.ants = [];

  const dropX = world.entranceX + 45;
  const h1 = colony.addFood(world, FOOD_TYPE.HONEY, dropX, rng)[0];
  const h2 = colony.addFood(world, FOOD_TYPE.HONEY, dropX, rng)[0];
  assert.equal(checkAllOverlaps(colony, world, 0, 'mixed-honey'), null);

  colony.addFood(world, FOOD_TYPE.SEEDS, dropX, rng);
  colony.addFood(world, FOOD_TYPE.PROTEIN, dropX, rng);
  colony.addFood(world, FOOD_TYPE.BREAD, dropX, rng);
  colony.addFood(world, FOOD_TYPE.CHAFF, dropX, rng);
  assert.equal(checkAllOverlaps(colony, world, 1, 'mixed-imm'), null);

  for (let t = 0; t < 60; t++) {
    colony.step(world, 0.05, rng, env);
    const err = checkAllOverlaps(colony, world, t, 'mixed-step');
    assert.equal(err, null, err || '');
  }

  // Honey droplets must sit side-by-side on ground, never stacked vertically
  for (const h of [h1, h2]) {
    const expectedY = world.getSurfaceYMM(h.x) - FOOD_REST_OFFSET_MM.honey;
    assert.ok(Math.abs(h.y - expectedY) < 0.15, `honey #${h.id} should rest on ground (y=${h.y.toFixed(2)}, expected=${expectedY.toFixed(2)})`);
  }
  assert.equal(foodPiecesOverlap(h1, h2, 0), false);
});

test('Surface ants traverse and harvest from a tall seed pile with zero overlaps', () => {
  const { rng, world, colony } = makeStarter(202615);
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  colony.digTips = [];

  const pileX = world.entranceX + 42;
  for (let d = 0; d < 6; d++) {
    colony.addFood(world, FOOD_TYPE.SEEDS, pileX, rng);
  }
  assert.equal(colony.food.length, 36);

  const [passer, forager] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [passer.id, forager.id]);

  passer.x = pileX - 16;
  passer.y = world.getSurfaceYMM(passer.x) - 0.80;
  passer.z = 0;
  passer.targetZ = 0;
  passer.angle = 0;
  passer.facingLeft = false;
  passer.carrying = CARRY.SOIL;
  passer.state = ANT_STATE.CARRY_SPOIL;
  passer.stateTimer = 80;
  colony._setDestination(passer, pileX + 20, world.getSurfaceYMM(pileX + 20) - 0.80, world);

  forager.x = pileX + 14;
  forager.y = world.getSurfaceYMM(forager.x) - 0.80;
  forager.z = 0;
  forager.targetZ = 0;
  forager.angle = Math.PI;
  forager.facingLeft = true;
  forager.energy = 0.9;
  forager.carrying = CARRY.NONE;
  forager.state = ANT_STATE.FORAGE;
  forager.stateTimer = 80;

  let picked = false;
  let passerMaxX = passer.x;
  for (let t = 0; t < 200; t++) {
    colony.step(world, 0.05, rng, env, 1_700_000_000_000 + t * 50);
    const err = checkAllOverlaps(colony, world, t, 'ant-on-pile');
    assert.equal(err, null, err || '');
    if (passer.x > passerMaxX) passerMaxX = passer.x;
    if (forager.carrying === CARRY.SEED) picked = true;
  }

  assert.ok(
    passerMaxX > pileX + 10,
    `expected passer to cross seed pile cleanly, maxX=${passerMaxX.toFixed(2)}, endX=${passer.x.toFixed(2)}`
  );
  assert.equal(picked, true, 'expected forager to pick up a seed from the pile with zero overlaps');
});

test('Checkpoint sanitizeLoadedState preserves surface seed pile height with zero overlaps', () => {
  const { rng, world, colony } = makeStarter(202616);
  colony.digTips = [];
  colony.ants = [];

  const pileX = world.entranceX + 40;
  for (let d = 0; d < 8; d++) {
    colony.addFood(world, FOOD_TYPE.SEEDS, pileX, rng);
  }
  const peakBefore = Math.max(
    ...colony.food.map((f) => world.getSurfaceYMM(f.x) - FOOD_REST_OFFSET_MM.seeds - f.y)
  );
  assert.ok(peakBefore >= 1.35, `expected pre-save pile peak >= 1.35mm, got ${peakBefore.toFixed(2)}mm`);

  const saved = colony.serialize();
  const restored = new Colony();
  restored.deserialize(saved);
  restored.sanitizeLoadedState(world);

  assert.equal(checkAllOverlaps(restored, world, 0, 'pile-roundtrip'), null);
  const peakAfter = Math.max(
    ...restored.food.map((f) => world.getSurfaceYMM(f.x) - FOOD_REST_OFFSET_MM.seeds - f.y)
  );
  assert.ok(
    Math.abs(peakAfter - peakBefore) < 0.05,
    `expected sanitized pile peak preserved (${peakBefore.toFixed(2)}mm vs ${peakAfter.toFixed(2)}mm)`
  );
  const dishBox = getWaterDishBox(world);
  const restoredBounds = restored.food.map((f) => getFoodBounds(f));
  for (const b of restoredBounds) {
    const f = b.ref;
    const h = world.getSurfaceYMM(f.x) - FOOD_REST_OFFSET_MM.seeds - f.y;
    if (h <= 0.15) continue;
    const others = restoredBounds.filter((o) => o.ref.id !== f.id);
    const sup = computeFoodSupportAt(f, b, b.x, b.z, b.bottomY, null, others, world, dishBox, {
      forceSurfaceFloor: true,
    });
    const stab = evaluateFoodStability(f, b, { x: b.x, cy: b.y, z: b.z, supportedBy: sup?.supportedBy || null }, others, world, 0.10);
    assert.equal(stab.stable, true, `sanitized elevated seed #${f.id} must remain stably cradled`);
    assert.ok(stab.grainCount >= 2, `sanitized elevated seed #${f.id} must rest on >= 2 grains`);
  }
});

test('Food items pile naturally in 3D cradles and never stack in impossible vertical columns', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const makeFood = (colony, type, x, y, z, stored = false) => ({
    id: colony._nextFoodId++,
    type,
    x,
    y,
    z,
    mass: type === FOOD_TYPE.BREAD ? 0.75 : type === FOOD_TYPE.CHAFF ? 0.45 : 1.0,
    maxMass: type === FOOD_TYPE.BREAD ? 0.75 : type === FOOD_TYPE.CHAFF ? 0.45 : 1.0,
    carbs: 1.0,
    protein: 0.35,
    water: 0.05,
    ageSec: 0,
    spoilSec: 21 * DAY_SEC,
    evapSec: null,
    spoiled: false,
    stored,
    onMidden: false,
    portable: true,
    carriedBy: null,
  });

  // 1. 2-, 3-, and 4-high vertical drops at exact same (x, z) collapse onto the floor for all solid food types
  for (const type of [FOOD_TYPE.SEEDS, FOOD_TYPE.PROTEIN, FOOD_TYPE.BREAD, FOOD_TYPE.CHAFF]) {
    for (const count of [2, 3, 4]) {
      const { rng, world, colony } = makeStarter(30300 + count);
      colony.digTips = [];
      colony.ants = [];
      const x = world.entranceX + 40;
      const floorY = world.getSurfaceYMM(x);
      const restOff = FOOD_REST_OFFSET_MM[type];
      colony.food = [];
      for (let i = 0; i < count; i++) {
        colony.food.push(makeFood(colony, type, x, floorY - 3 - i * 3, 0, false));
      }
      for (let t = 0; t < 120; t++) {
        colony.step(world, 0.05, rng, env);
        const err = checkAllOverlaps(colony, world, t, `vertical-${type}-${count}`);
        assert.equal(err, null, err || '');
      }
      for (const f of colony.food) {
        const h = world.getSurfaceYMM(f.x) - restOff - f.y;
        assert.ok(
          h < 0.15,
          `${type} ${count}-high vertical drop item #${f.id} stayed stacked at h=${h.toFixed(2)}mm (x=${f.x.toFixed(2)}, z=${f.z.toFixed(2)})`
        );
      }
    }
  }

  // 2. 2-high 1-on-1 stack pressed against the front glass wall (z = maxZ) still topples sideways onto the floor
  {
    const { rng, world, colony } = makeStarter(30401);
    colony.digTips = [];
    colony.ants = [];
    const x = world.entranceX + 40;
    const surfY = world.getSurfaceYMM(x);
    const base = makeFood(colony, FOOD_TYPE.SEEDS, x, surfY - FOOD_REST_OFFSET_MM.seeds, 0, false);
    const zLim = getFoodZLimits(base);
    base.z = zLim.maxZ;
    const top = makeFood(colony, FOOD_TYPE.SEEDS, x, base.y - (2 * getFoodBounds(base).ry + 0.012), zLim.maxZ, false);
    colony.food = [base, top];
    for (let t = 0; t < 80; t++) {
      colony.step(world, 0.05, rng, env);
      const err = checkAllOverlaps(colony, world, t, 'glass-wall-stack');
      assert.equal(err, null, err || '');
    }
    const hTop = world.getSurfaceYMM(top.x) - FOOD_REST_OFFSET_MM.seeds - top.y;
    assert.ok(hTop < 0.15, `glass-wall 1-on-1 stack must topple sideways onto sand, got h=${hTop.toFixed(2)}mm`);
  }

  // 3. 6 repeated addFood(PROTEIN) batches at the same x: zero overlaps, zero single-grain columns, all elevated pieces cradled
  {
    const { rng, world, colony } = makeStarter(30402);
    colony.digTips = [];
    colony.ants = [];
    const x = world.entranceX + 42;
    for (let d = 0; d < 6; d++) {
      colony.addFood(world, FOOD_TYPE.PROTEIN, x, rng);
      const err = checkAllOverlaps(colony, world, d, `protein-drop-${d}`);
      assert.equal(err, null, err || '');
    }
    for (let t = 0; t < 80; t++) {
      colony.step(world, 0.05, rng, env);
      const err = checkAllOverlaps(colony, world, t, 'protein-settle');
      assert.equal(err, null, err || '');
    }
    const dishBox = getWaterDishBox(world);
    const boundsList = colony.food.map((f) => getFoodBounds(f));
    for (const b of boundsList) {
      const f = b.ref;
      const h = world.getSurfaceYMM(f.x) - FOOD_REST_OFFSET_MM.protein - f.y;
      if (h <= 0.15) continue;
      const others = boundsList.filter((o) => o.ref.id !== f.id);
      const sup = computeFoodSupportAt(f, b, b.x, b.z, b.bottomY, null, others, world, dishBox, {
        forceSurfaceFloor: true,
      });
      const stab = evaluateFoodStability(f, b, { x: b.x, cy: b.y, z: b.z, supportedBy: sup?.supportedBy || null }, others, world, 0.10);
      assert.ok(stab.grainCount >= 2, `protein #${f.id} (h=${h.toFixed(2)}mm) perched on only ${stab.grainCount} grain(s)`);
      assert.equal(stab.stable, true, `protein #${f.id} (h=${h.toFixed(2)}mm) is not stably cradled`);
    }
  }

  // 4. Genuine 3-seed base cradle + 1 upper seed stays elevated; removing ANY ONE base seed collapses upper seed to floor
  for (let removeIdx = 0; removeIdx < 3; removeIdx++) {
    const { rng, world, colony } = makeStarter(30410 + removeIdx);
    colony.digTips = [];
    colony.ants = [];
    const cx = world.entranceX + 40;
    const b1 = makeFood(colony, FOOD_TYPE.SEEDS, cx - 0.95, world.getSurfaceYMM(cx - 0.95) - FOOD_REST_OFFSET_MM.seeds, -0.65, false);
    const b2 = makeFood(colony, FOOD_TYPE.SEEDS, cx + 0.95, world.getSurfaceYMM(cx + 0.95) - FOOD_REST_OFFSET_MM.seeds, -0.65, false);
    const b3 = makeFood(colony, FOOD_TYPE.SEEDS, cx, world.getSurfaceYMM(cx) - FOOD_REST_OFFSET_MM.seeds, 0.72, false);
    const tri = [b1, b2, b3];
    const triBounds = tri.map((s) => getFoodBounds(s));
    const top = makeFood(colony, FOOD_TYPE.SEEDS, cx, world.getSurfaceYMM(cx) - FOOD_REST_OFFSET_MM.seeds, -0.15, false);
    const settled = settleFoodGrainOnPile(
      top,
      getFoodBounds(top),
      world.getSurfaceYMM(cx) - FOOD_REST_OFFSET_MM.seeds,
      null,
      triBounds,
      world,
      getWaterDishBox(world),
      { maxRollSteps: 28, forceSurfaceFloor: true }
    );
    assert.ok(settled && settled.supportedBy !== null, 'expected upper seed cradled on 3-seed triangle');
    top.x = settled.x;
    top.y = settled.simY;
    top.z = settled.z;
    const initY = top.y;
    colony.food = [...tri, top];
    for (let t = 0; t < 20; t++) {
      colony.step(world, 0.05, rng, env);
      assert.equal(checkAllOverlaps(colony, world, t, `cradle-hold-${removeIdx}`), null);
    }
    assert.ok(Math.abs(top.y - initY) < 0.05, `3-seed cradle must hold top seed stably (expected ${initY.toFixed(2)}, got ${top.y.toFixed(2)})`);

    colony.food = [...tri.filter((_, idx) => idx !== removeIdx), top];
    for (let t = 0; t < 60; t++) {
      colony.step(world, 0.05, rng, env);
      assert.equal(checkAllOverlaps(colony, world, t, `cradle-drop-${removeIdx}`), null);
    }
    const hTop = world.getSurfaceYMM(top.x) - FOOD_REST_OFFSET_MM.seeds - top.y;
    assert.ok(hTop < 0.15, `removing base seed #${removeIdx} must collapse top seed to floor, got h=${hTop.toFixed(2)}mm`);
  }

  // 5. Granary chamber with 24 stored seeds at chamber center forms a natural cradled pile with zero single-grain columns
  {
    const { rng, world, colony } = makeStarter(30420);
    colony.digTips = [];
    colony.ants = [];
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
    const granary = world.carveChamber('granary', entX + 20, entY + 34, 15, 6.4, false);
    world.recomputeSurfaceProfile();
    colony.food = [];
    for (let i = 0; i < 24; i++) {
      const fx = granary.x + rng.range(-3.0, 3.0);
      const fy = world.getChamberFloorYMM(granary, fx) - FOOD_REST_OFFSET_MM.seeds;
      colony.food.push(makeFood(colony, FOOD_TYPE.SEEDS, fx, fy, rng.range(-1.5, 2.0), true));
      resolveFoodCollisions(colony, world, {
        settleIds: new Set([colony.food[colony.food.length - 1].id]),
        maxRollSteps: 28,
      });
    }
    for (let t = 0; t < 80; t++) {
      colony.step(world, 0.05, rng, env);
      const err = checkAllOverlaps(colony, world, t, 'granary-pile');
      assert.equal(err, null, err || '');
    }
    const dishBox = getWaterDishBox(world);
    const boundsList = colony.food.map((f) => getFoodBounds(f));
    for (const b of boundsList) {
      const f = b.ref;
      const floorY = world.getChamberFloorYMM(granary, f.x);
      const h = floorY - FOOD_REST_OFFSET_MM.seeds - f.y;
      if (h <= 0.15) continue;
      const ceilY = world.findCeilingYMM(f.x, Math.min(floorY - 0.5, f.y), 24);
      const others = boundsList.filter((o) => o.ref.id !== f.id);
      const sup = computeFoodSupportAt(f, b, b.x, b.z, b.bottomY, ceilY, others, world, dishBox);
      const stab = evaluateFoodStability(f, b, { x: b.x, cy: b.y, z: b.z, supportedBy: sup?.supportedBy || null }, others, world, 0.10);
      assert.ok(stab.grainCount >= 2, `granary seed #${f.id} (h=${h.toFixed(2)}mm) perched on only ${stab.grainCount} grain(s)`);
      assert.equal(stab.stable, true, `granary seed #${f.id} (h=${h.toFixed(2)}mm) is not stably cradled`);
    }
  }
});

test('Glass-plane & turning getAntBodySpheres project exact 3D dorsal Z and stay flat on glass', () => {
  // 1. Non-turning worker and queen on back glass (sf = +1, z = -4.4) and front glass (sf = -1, z = +4.4)
  for (const sf of [1, -1]) {
    const z = sf === 1 ? -4.4 : 4.4;
    const worker = {
      id: 10, caste: CASTE.WORKER, x: 160, y: 40, z, angle: 0, headAngle: 0, gasterAngle: 0,
      facingLeft: false, surfacePlane: sf, turnProgress: -1, cropCarbs: 0, cropProtein: 0,
    };
    const wUnfed = getAntBodySpheres(worker);
    assert.deepEqual(wUnfed.map((s) => s.part), ['head', 'thorax', 'gaster', 'gasterTip']);
    for (const sp of wUnfed) {
      assert.ok((sp.z - z) * sf > 0.15, `worker ${sp.part} on sf=${sf} must protrude inward in Z, got z=${sp.z}`);
      assert.ok(Math.abs(sp.y - 40) < 1e-6, `worker ${sp.part} on sf=${sf} must have zero XY dorsal offset`);
    }

    worker.cropCarbs = 0.6;
    worker.cropProtein = 0.4;
    const wFed = getAntBodySpheres(worker);
    assert.ok(wFed[2].r > wUnfed[2].r, 'worker gaster sphere must scale with physogastry');
    assert.ok(wFed[3].r > wUnfed[3].r, 'worker gasterTip sphere must scale with physogastry');

    const queen = {
      id: 1, caste: CASTE.QUEEN, x: 160, y: 60, z, angle: 0, headAngle: 0, gasterAngle: 0,
      facingLeft: false, surfacePlane: sf, turnProgress: -1, cropCarbs: 0.5, cropProtein: 0.5,
    };
    const qSpheres = getAntBodySpheres(queen);
    assert.deepEqual(qSpheres.map((s) => s.part), ['head', 'thorax', 'gaster', 'gasterTip']);
    for (const sp of qSpheres) {
      assert.ok((sp.z - z) * sf > 0.9, `queen ${sp.part} on sf=${sf} must protrude inward in Z, got z=${sp.z}`);
    }

    // 2. Turning ant at turnProgress=0.5 on glass rotates flat in XY without swinging into mid-cavity Z
    const turningW = {
      ...worker,
      turnProgress: 0.5,
      turnFromAngle: 0,
      turnToAngle: Math.PI,
      turnFromFacingLeft: false,
      turnToFacingLeft: true,
      turnDir: 1,
      turnRadius: 2.0,
    };
    const tSpheres = getAntBodySpheres(turningW);
    assert.equal(tSpheres.length, 4);
    for (const sp of tSpheres) {
      assert.ok((sp.z - z) * sf > 0.15 && (sp.z - z) * sf < 0.45,
        `turning worker ${sp.part} on sf=${sf} must stay on glass plane, got z=${sp.z.toFixed(3)}`);
    }
    const maxYOffset = Math.max(...tSpheres.map((sp) => Math.abs(sp.y - 40)));
    assert.ok(maxYOffset > 1.0, `turning worker on glass must swing in XY plane, maxYOffset=${maxYOffset.toFixed(3)}`);
  }
});

test('Same-plane glass lock keeps vertical-shaft ants flush on +/-4.4 with zero overlaps', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const { rng, world, colony } = makeStarter(5002);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 46, 4.0, rng, true);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'mid_1', x: entX, y: entY + 15, parentId: 'surface_entry' },
    { id: 'mid_2', x: entX, y: entY + 30, parentId: 'mid_1' },
    { id: 'bot', x: entX, y: entY + 44, parentId: 'mid_2' },
  ];
  colony.digTips = [];
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const climbers = workers.slice(0, 3);
  const descenders = workers.slice(3, 6);
  parkUnused(colony, world, [...climbers, ...descenders].map((w) => w.id));

  for (let i = 0; i < 3; i++) {
    const c = climbers[i];
    c.x = entX; c.y = entY + 36 + i * 3; c.z = 0; c.angle = -Math.PI * 0.5;
    c.state = ANT_STATE.CARRY_SPOIL; c.carrying = CARRY.SOIL; c.stateTimer = 120;
    colony._setDestination(c, entX + 18, world.getSurfaceYMM(entX + 18) - 0.80, world);

    const d = descenders[i];
    d.x = entX; d.y = entY + 6 + i * 3; d.z = 0; d.angle = Math.PI * 0.5;
    d.state = ANT_STATE.REST; d.carrying = CARRY.NONE; d.stateTimer = 120;
    colony._setDestination(d, entX, entY + 42, world);
  }

  for (let t = 0; t < 240; t++) {
    colony.step(world, 0.05, rng, env);
    const err = checkAllOverlaps(colony, world, t, 'vertical-shaft-glass-lock');
    assert.equal(err, null, err || '');
    for (const a of colony.ants) {
      if (a.state === ANT_STATE.DEAD) continue;
      if (a.surfacePlane === 1 || a.surfacePlane === -1) {
        assert.ok(
          Math.abs(Math.abs(a.z) - 4.4) < 0.05,
          `t=${t} ant #${a.id} sf=${a.surfacePlane} floating off glass at z=${a.z.toFixed(3)}`
        );
      }
    }
  }
});

test('Cross-plane non-penetration separates soil worker from glass-attached queen dorsal volume', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const { rng, world, colony } = makeStarter(6161);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.4, rng, false);
  const ch = world.carveChamber('royal', entX, entY + 34, 15, 7.0, false);
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const floorY = world.getChamberFloorYMM(ch, ch.x);
  const queen = colony.getQueen();
  const worker = colony.ants.find((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [queen.id, worker.id]);

  // Queen attached on back glass (sf=+1, z=-4.4); her dorsal gaster center reaches z=-3.25 and extends past z=-1.5!
  queen.x = ch.x;
  queen.y = ch.y - 0.5;
  queen.z = -4.4;
  queen.surfacePlane = 1;
  queen.angle = 0;
  queen.headAngle = 0;
  queen.gasterAngle = 0;
  queen.facingLeft = false;
  queen.cropCarbs = 0.5;
  queen.cropProtein = 0.5;
  queen.state = ANT_STATE.REST;
  queen.stateTimer = 999;

  // Worker on soil plane (sf=0) near z=-2.0 walking straight across the queen's XY footprint
  worker.x = ch.x - 8;
  worker.y = floorY - 0.80;
  worker.z = -2.0;
  worker.surfacePlane = 0;
  worker.angle = 0;
  worker.facingLeft = false;
  worker.state = ANT_STATE.PATROL;
  worker.stateTimer = 999;
  colony._setDestination(worker, ch.x + 8, floorY - 0.80, world);

  for (let t = 0; t < 120; t++) {
    colony.step(world, 0.05, rng, env);
    assert.equal(antsOverlap(queen, worker, 0), false, `t=${t} cross-plane overlap between queen (sf=${queen.surfacePlane}, z=${queen.z.toFixed(2)}) and worker (sf=${worker.surfacePlane}, z=${worker.z.toFixed(2)})`);
    assert.equal(checkAllOverlaps(colony, world, t, 'cross-plane-queen'), null);
  }
});

test('Zero swept Z-tunneling in live multi-seed sweep', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  for (const seed of [1337, 4242]) {
    const { rng, world, colony } = makeStarter(seed);
    for (let i = 0; i < 60; i++) {
      colony.step(world, 0.25, rng, env, 1_700_000_000_000 + i * 250);
    }
    colony.addFood(world, FOOD_TYPE.SEEDS, world.entranceX + 18, rng);
    colony.addFood(world, FOOD_TYPE.PROTEIN, world.entranceX - 20, rng);
    colony.step(world, 0.05, rng, env, 1_700_000_020_000);

    let prev = new Map(colony.ants.filter((a) => a.state !== ANT_STATE.DEAD).map((a) => [a.id, { ...a }]));
    let zTunnels = 0;

    for (let t = 0; t < 360; t++) {
      colony.step(world, 0.05, rng, env, 1_700_000_020_050 + t * 50);
      const err = checkAllOverlaps(colony, world, t, `swept-seed-${seed}`);
      assert.equal(err, null, err || '');

      const live = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);
      for (const a of live) {
        const pa = prev.get(a.id);
        if (!pa) continue;
        const dz = (a.z ?? 0) - (pa.z ?? 0);
        if (Math.abs(dz) <= 0.6) continue;
        for (const b of live) {
          if (b.id === a.id) continue;
          const pb = prev.get(b.id);
          if (!pb) continue;
          if (Math.abs(a.x - b.x) > 12 && Math.abs(pa.x - pb.x) > 12) continue;
          if (Math.abs(a.y - b.y) > 10 && Math.abs(pa.y - pb.y) > 10) continue;
          const n = 8;
          for (let k = 1; k < n; k++) {
            const u = k / n;
            const sA = getAntBodySpheres(pa, {
              x: pa.x + (a.x - pa.x) * u,
              y: pa.y + (a.y - pa.y) * u,
              z: (pa.z ?? 0) + dz * u,
            });
            const sB = getAntBodySpheres(pb, {
              x: pb.x + (b.x - pb.x) * u,
              y: pb.y + (b.y - pb.y) * u,
              z: (pb.z ?? 0) + ((b.z ?? 0) - (pb.z ?? 0)) * u,
            });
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
            if (hit && (((pa.z ?? 0) - (pb.z ?? 0)) * ((a.z ?? 0) - (b.z ?? 0)) <= 0 || Math.abs((a.z ?? 0) - (pa.z ?? 0)) > 1.2)) {
              zTunnels++;
              break;
            }
          }
        }
      }
      prev = new Map(live.map((a) => [a.id, { ...a }]));
    }
    assert.equal(zTunnels, 0, `seed ${seed} had ${zTunnels} swept Z-tunneling events`);
  }
});

test('Underground granary tall-pile traversal and gravity-respecting seed deposits', () => {
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  const engine = new SimulationEngine({ seed: 202620 });
  engine.initNewColony(202620);
  const { rng, world, colony } = engine;
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.4, rng, false);
  const granary = world.carveChamber('granary', entX + 20, entY + 34, 14.5, 6.2, false);
  world._carveTunnelSegment(entX, entY + 34, granary.x - granary.rx * 0.5, entY + 34, 4.4, rng, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'shaft_junc', x: entX, y: entY + 34, parentId: 'surface_entry' },
    { id: 'node_ch_1', x: granary.x, y: granary.y, parentId: 'shaft_junc' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  // Build a dense 48-seed multi-layer pile spanning the granary floor (3-4 mm tall, ample headroom)
  colony.food = [];
  for (let i = 0; i < 48; i++) {
    const fx = granary.x - 9.0 + ((i * 2.3) % 18.0);
    const fy = world.getChamberFloorYMM(granary, fx) - FOOD_REST_OFFSET_MM.seeds;
    const fz = -2.0 + ((i * 0.87) % 4.2);
    colony.food.push({
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: fx,
      y: fy,
      z: fz,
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
      portable: true,
      carriedBy: null,
    });
    resolveFoodCollisions(colony, world, {
      settleIds: new Set([colony.food[colony.food.length - 1].id]),
      maxRollSteps: 28,
    });
  }

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const carriers = workers.slice(0, 5);
  parkUnused(colony, world, carriers.map((c) => c.id));
  const carriedSeeds = [];

  carriers.forEach((w, i) => {
    const seed = {
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: entX + 1.5,
      y: granary.y,
      z: (i - 2) * 0.6,
      mass: 1.0,
      maxMass: 1.0,
      carbs: 1.0,
      protein: 0.35,
      water: 0.05,
      ageSec: 0,
      spoilSec: 21 * DAY_SEC,
      evapSec: null,
      spoiled: false,
      stored: false,
      onMidden: false,
      portable: true,
      carriedBy: w.id,
    };
    colony.food.push(seed);
    carriedSeeds.push(seed);
    w.x = granary.x - granary.rx - 2.0 + i * 0.8;
    const fl = world.findFloorYMM(w.x, granary.y, 10) ?? granary.floorY;
    w.y = fl - 0.8;
    w.z = (i - 2) * 0.6;
    w.angle = 0;
    w.headAngle = 0;
    w.gasterAngle = 0;
    w.facingLeft = false;
    w.surfacePlane = 0;
    w.turnProgress = -1;
    w.pauseTimer = 0;
    w.pauseKind = 0;
    w.carrying = CARRY.SEED;
    w.carryingId = seed.id;
    w.carryingMeta = 1;
    colony._routeReturnFoodToChamber(w, world, granary, rng, null);
  });

  const droppedReleaseCy = new Map();
  const latStreaks = new Map();
  let prevPos = new Map(carriers.map((a) => [a.id, { x: a.x, y: a.y, z: a.z ?? 0 }]));

  for (let t = 0; t < 350; t++) {
    const preCarried = new Map();
    for (const s of carriedSeeds) {
      if (s.carriedBy !== null) {
        const carrier = carriers.find((c) => c.id === s.carriedBy);
        if (carrier) {
          preCarried.set(s.id, { relCy: colony._getFoodReleasePose(carrier, s).cy });
        }
      }
    }

    engine.step(0.05, fixedDate);
    const err = checkAllOverlaps(colony, world, t, 'granary-tall-pile');
    assert.equal(err, null, err || '');

    for (const a of carriers) {
      assert.equal(world.isSolidMM(a.x, a.y), false, `t=${t}: ant #${a.id} center in solid soil`);
      assert.equal(
        isAntGasterSoilBlocked(a, world, undefined, undefined, null, { useLiveFrame: true }),
        false,
        `t=${t}: ant #${a.id} gaster pierced soil`
      );
      if (
        Math.abs(a.x - granary.x) <= granary.rx - 2.0 &&
        Math.abs(a.y - granary.y) <= granary.ry + 2.0 &&
        (a.surfacePlane || 0) === 0 &&
        (a.turnProgress ?? -1) < 0
      ) {
        const prev = prevPos.get(a.id);
        const dx = a.x - prev.x;
        const dy = a.y - prev.y;
        const dz = (a.z ?? 0) - prev.z;
        const d3 = Math.hypot(dx, dy, dz);
        if (d3 > 0.06 && (a.pauseTimer || 0) <= 0) {
          assert.equal(
            Math.abs(Math.sin(a.angle)) > 0.65 && (Math.abs(dx) > 2.0 * Math.abs(dy) || Math.sin(a.angle) * dy < -0.04),
            false,
            `t=${t}: ant #${a.id} pitched nose-down sliding horizontally (ang=${a.angle.toFixed(2)}, dx=${dx.toFixed(2)}, dy=${dy.toFixed(2)})`
          );
          if (Math.hypot(dx, dz) > 0.03) {
            const p = engine._packAnt(a);
            const b = quatToThreeBasis(p.q);
            const lat = Math.abs(dx * b.rx + dy * b.ry + dz * b.rz);
            const streak = lat > 0.55 * d3 ? (latStreaks.get(a.id) || 0) + 1 : 0;
            latStreaks.set(a.id, streak);
            assert.ok(
              streak < 4,
              `t=${t}: ant #${a.id} sustained lateral crab-walk streak=${streak} (d=[${dx.toFixed(2)},${dy.toFixed(2)},${dz.toFixed(2)}], lat=${lat.toFixed(2)})`
            );
          } else {
            latStreaks.set(a.id, 0);
          }
        } else {
          latStreaks.set(a.id, 0);
        }
      } else {
        latStreaks.set(a.id, 0);
      }
      prevPos.set(a.id, { x: a.x, y: a.y, z: a.z ?? 0 });
    }

    for (const [sid, info] of preCarried) {
      const s = carriedSeeds.find((it) => it.id === sid);
      if (s && s.carriedBy === null) {
        droppedReleaseCy.set(sid, info.relCy);
      }
    }
    for (const [sid, relCy] of droppedReleaseCy) {
      const s = carriedSeeds.find((it) => it.id === sid);
      const sb = getFoodBounds(s);
      assert.ok(sb, `t=${t}: missing bounds for dropped seed #${sid}`);
      assert.ok(
        sb.y >= relCy - 0.20,
        `t=${t}: dropped seed #${sid} rose above mandible release pose (cy=${sb.y.toFixed(2)} < relCy=${relCy.toFixed(2)})`
      );
    }
  }

  for (const s of carriedSeeds) {
    assert.equal(s.carriedBy, null, `seed #${s.id} was never deposited in granary`);
    assert.equal(s.stored, true, `seed #${s.id} should be marked stored`);
  }
});

test('Gravity drop from pile edge falls monotonically and _dropCarriedObject never rises onto adjacent higher pile', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const { rng, world, colony } = makeStarter(202621);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.4, rng, false);
  const granary = world.carveChamber('granary', entX + 20, entY + 34, 15.0, 6.5, false);
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  const floorY = world.getChamberFloorYMM(granary, granary.x);

  // Build a ~3.5 mm tall compact mound on the left half of the chamber (open lower pocket on the right)
  colony.food = [];
  for (let i = 0; i < 28; i++) {
    const fx = granary.x - 5.5 + ((i * 1.15) % 4.5);
    const fz = -1.6 + ((i * 0.93) % 3.2);
    colony.food.push({
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: fx,
      y: floorY - FOOD_REST_OFFSET_MM.seeds,
      z: fz,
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
      portable: true,
      carriedBy: null,
    });
    resolveFoodCollisions(colony, world, {
      settleIds: new Set([colony.food[colony.food.length - 1].id]),
      maxRollSteps: 20,
    });
  }
  const moundTopY = Math.min(...colony.food.map((f) => getFoodBounds(f).topY));
  assert.ok(floorY - moundTopY >= 2.2, `expected mound height >= 2.2 mm, got ${(floorY - moundTopY).toFixed(2)}`);

  const [edgeWorker, floorWorker] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [edgeWorker.id, floorWorker.id]);

  // 1. Worker standing on top of the mound releases a seed over the open lower pocket on the right
  const edgeSeed = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: granary.x + 1.0,
    y: moundTopY - 0.8,
    z: 0,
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
    portable: true,
    carriedBy: edgeWorker.id,
  };
  colony.food.push(edgeSeed);
  edgeWorker.x = granary.x - 1.2;
  edgeWorker.y = moundTopY - 0.8;
  edgeWorker.z = 0;
  edgeWorker.angle = 0;
  edgeWorker.headAngle = 0;
  edgeWorker.gasterAngle = 0;
  edgeWorker.facingLeft = false;
  edgeWorker.surfacePlane = 0;
  edgeWorker.turnProgress = -1;
  edgeWorker.carrying = CARRY.SEED;
  edgeWorker.carryingId = edgeSeed.id;
  edgeWorker.carryingMeta = 1;
  colony._dropCarriedObject(edgeWorker, world);
  assert.equal(edgeSeed._falling, true, 'expected seed released over open lower pocket to start falling');
  const yTrace = [edgeSeed.y];
  for (let t = 0; t < 30; t++) {
    colony.step(world, 0.05, rng, env);
    assert.equal(checkAllOverlaps(colony, world, t, 'edge-drop'), null);
    yTrace.push(edgeSeed.y);
  }
  for (let i = 1; i < yTrace.length; i++) {
    assert.ok(yTrace[i] >= yTrace[i - 1] - 1e-4, `falling seed moved upward at step ${i}: ${yTrace[i - 1].toFixed(2)} -> ${yTrace[i].toFixed(2)}`);
  }
  assert.ok(
    edgeSeed.y >= floorY - FOOD_REST_OFFSET_MM.seeds - 0.25,
    `expected edge-dropped seed to land near floor (${(floorY - FOOD_REST_OFFSET_MM.seeds).toFixed(2)}), got ${edgeSeed.y.toFixed(2)}`
  );

  // 2. Worker standing LOW on the floor right beside the tall pile drops food via _dropCarriedObject
  const lowSeed = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.SEEDS,
    x: granary.x - 0.5,
    y: floorY - 0.8,
    z: 0,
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
    portable: true,
    carriedBy: floorWorker.id,
  };
  colony.food.push(lowSeed);
  floorWorker.x = granary.x + 1.0;
  floorWorker.y = floorY - 0.8;
  floorWorker.z = 0;
  floorWorker.angle = Math.PI;
  floorWorker.headAngle = Math.PI;
  floorWorker.gasterAngle = Math.PI;
  floorWorker.facingLeft = true;
  floorWorker.surfacePlane = 0;
  floorWorker.turnProgress = -1;
  floorWorker.carrying = CARRY.SEED;
  floorWorker.carryingId = lowSeed.id;
  floorWorker.carryingMeta = 1;
  const lowRelCy = colony._getFoodReleasePose(floorWorker, lowSeed).cy;
  colony._dropCarriedObject(floorWorker, world);
  const lowBounds0 = getFoodBounds(lowSeed);
  assert.ok(
    lowBounds0.y >= lowRelCy - 0.20,
    `low drop jumped upward onto adjacent pile (cy=${lowBounds0.y.toFixed(2)} < relCy=${lowRelCy.toFixed(2)})`
  );
  for (let t = 0; t < 20; t++) {
    colony.step(world, 0.05, rng, env);
    assert.equal(checkAllOverlaps(colony, world, t, 'low-drop'), null);
    const lb = getFoodBounds(lowSeed);
    assert.ok(
      lb.y >= lowRelCy - 0.20,
      `t=${t}: low drop rose above release pose (cy=${lb.y.toFixed(2)} < relCy=${lowRelCy.toFixed(2)})`
    );
  }
});

test('Real saved checkpoint (read-only) granary deposit and traversal has zero rising drops and clean motion', async (t) => {
  const pm = new PersistenceManager('./data');
  const loaded = await pm.loadLatest();
  if (!loaded) {
    t.skip('No checkpoint in ./data');
    return;
  }
  const engine = new SimulationEngine();
  engine.importSnapshot(loaded.snapshot, loaded.generation);
  const { world, colony, rng } = engine;
  const granary = world.chambers.find((c) => c.type === 'granary');
  if (!granary) {
    t.skip('Checkpoint has no granary chamber');
    return;
  }
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const carriers = workers.slice(0, 3);
  let slot = 0;
  for (const a of colony.ants) {
    if (carriers.includes(a)) continue;
    const x = 16 + (slot % 18) * 5.2;
    a.x = x;
    a.y = world.getSurfaceYMM(x) - (a.caste === CASTE.QUEEN ? 0.95 : 0.80);
    a.z = slot < 18 ? -2.4 : 2.4;
    a.surfacePlane = 0;
    a.angle = 0;
    a.headAngle = 0;
    a.gasterAngle = 0;
    a.facingLeft = false;
    a.state = ANT_STATE.REST;
    a.stateTimer = 9999;
    a.greetCooldown = 9999;
    a.pauseTimer = 0;
    a.turnProgress = -1;
    a.targetX = a.x;
    a.targetY = a.y;
    a.waypointIds = null;
    a.detourPoints = null;
    delete a._frameSync;
    slot++;
  }
  const carriedSeeds = [];
  carriers.forEach((w, i) => {
    const seed = {
      id: colony._nextFoodId++,
      type: FOOD_TYPE.SEEDS,
      x: 162 - i * 2,
      y: 67,
      z: 0,
      mass: 1.0,
      maxMass: 1.0,
      carbs: 1.0,
      protein: 0.35,
      water: 0.05,
      ageSec: 0,
      spoilSec: 21 * DAY_SEC,
      evapSec: null,
      spoiled: false,
      stored: false,
      onMidden: false,
      portable: true,
      carriedBy: w.id,
    };
    colony.food.push(seed);
    carriedSeeds.push(seed);
    w.x = 165.3 - i * 1.5;
    const fl = world.findFloorYMM(w.x, 67.0, 12);
    w.y = fl ? fl - 0.8 : 67.0;
    if (world.isSolidMM(w.x, w.y)) {
      w.x = 165.3;
      w.y = 67.0;
    }
    w.z = (i - 1) * 0.9;
    w.angle = 0;
    w.headAngle = 0;
    w.gasterAngle = 0;
    w.facingLeft = false;
    w.surfacePlane = 0;
    w.turnProgress = -1;
    w.pauseTimer = 0;
    w.pauseKind = 0;
    w.carrying = CARRY.SEED;
    w.carryingId = seed.id;
    w.carryingMeta = 1;
    colony._routeReturnFoodToChamber(w, world, granary, rng, colony.getQueen());
  });

  const droppedReleaseCy = new Map();
  const latStreaks = new Map();
  let prevPos = new Map(carriers.map((a) => [a.id, { x: a.x, y: a.y, z: a.z ?? 0 }]));

  for (let tick = 0; tick < 300; tick++) {
    const preCarried = new Map();
    for (const s of carriedSeeds) {
      if (s.carriedBy !== null) {
        const carrier = carriers.find((c) => c.id === s.carriedBy);
        if (carrier) preCarried.set(s.id, { relCy: colony._getFoodReleasePose(carrier, s).cy });
      }
    }
    engine.step(0.05, fixedDate);
    const err = checkAllOverlaps(colony, world, tick, 'real-checkpoint-granary');
    assert.equal(err, null, err || '');

    for (const a of carriers) {
      assert.equal(world.isSolidMM(a.x, a.y), false, `tick=${tick}: ant #${a.id} center in solid soil`);
      if (Math.hypot(a.x - granary.x, a.y - granary.y) <= granary.rx + 4 && (a.turnProgress ?? -1) < 0) {
        const prev = prevPos.get(a.id);
        const dx = a.x - prev.x;
        const dy = a.y - prev.y;
        const dz = (a.z ?? 0) - prev.z;
        const d3 = Math.hypot(dx, dy, dz);
        if (d3 > 0.06 && (a.pauseTimer || 0) <= 0) {
          assert.equal(
            Math.abs(Math.sin(a.angle)) > 0.65 && (Math.abs(dx) > 2.0 * Math.abs(dy) || Math.sin(a.angle) * dy < -0.04),
            false,
            `tick=${tick}: ant #${a.id} pitched nose-down sliding horizontally`
          );
          const p = engine._packAnt(a);
          const b = quatToThreeBasis(p.q);
          const lat = Math.abs(dx * b.rx + dy * b.ry + dz * b.rz);
          const streak = lat > 0.55 * d3 ? (latStreaks.get(a.id) || 0) + 1 : 0;
          latStreaks.set(a.id, streak);
          assert.ok(streak < 4, `tick=${tick}: ant #${a.id} sustained lateral streak=${streak}`);
        } else {
          latStreaks.set(a.id, 0);
        }
      }
      prevPos.set(a.id, { x: a.x, y: a.y, z: a.z ?? 0 });
    }

    for (const [sid, info] of preCarried) {
      const s = carriedSeeds.find((it) => it.id === sid);
      if (s && s.carriedBy === null) droppedReleaseCy.set(sid, info.relCy);
    }
    for (const [sid, relCy] of droppedReleaseCy) {
      const s = carriedSeeds.find((it) => it.id === sid);
      const sb = getFoodBounds(s);
      assert.ok(sb && sb.y >= relCy - 0.20, `tick=${tick}: seed #${sid} rose above release pose (${sb?.y.toFixed(2)} < ${relCy.toFixed(2)})`);
    }
  }
  for (const s of carriedSeeds) {
    assert.equal(s.carriedBy, null, `seed #${s.id} was not deposited`);
  }
});
