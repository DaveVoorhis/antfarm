import test from 'node:test';
import assert from 'node:assert/strict';
import { CASTE, FOOD_TYPE, ANT_STATE, CARRY, SOIL } from '../src/config.mjs';
import { Mulberry32 } from '../src/sim/prng.mjs';
import { World } from '../src/sim/world.mjs';
import { Colony } from '../src/sim/colony.mjs';
import { SimulationEngine } from '../src/sim/engine.mjs';
import {
  getAntSensoryProfile,
  perceiveNearbyAnts,
} from '../src/sim/sensing.mjs';
import {
  getAntBodySpheres,
  getWaterDishBox,
  collectSolidObjects,
  antOverlapsObject,
  antsOverlap,
  antOverlapsWaterDish,
  isAntGasterSoilBlocked,
} from '../src/sim/collision.mjs';
import {
  quatToThreeBasis,
  localToSimWithFrame,
  hasValidSyncedFrame,
} from '../src/sim/frame3d.mjs';

function makeStarter(seed = 9101) {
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
    const x = Math.max(210, Math.min(308, 304 - slot * 5));
    a.x = x;
    a.y = world.getSurfaceYMM(x) - (a.caste === CASTE.QUEEN ? 0.95 : 0.80);
    a.z = slot % 2 === 0 ? -2.4 : 2.4;
    a.surfacePlane = 0;
    a.state = ANT_STATE.REST;
    a.targetX = a.x;
    a.targetY = a.y;
    a.waypointIds = null;
    a.detourPoints = null;
    a.stateTimer = 9999;
    a.greetCooldown = 9999;
    a.pauseTimer = 0;
    a.turnProgress = -1;
    delete a._frameSync;
    slot++;
  }
}

function checkNoOverlaps(colony, world, tick, label) {
  const solids = collectSolidObjects(colony);
  const dishBox = getWaterDishBox(world);
  const live = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);
  for (const a of live) {
    if (dishBox && antOverlapsWaterDish(a, dishBox, 0)) {
      return `${label} t=${tick}: ant #${a.id} overlaps water dish`;
    }
    for (const obj of solids) {
      if (antOverlapsObject(a, obj, 0)) {
        return `${label} t=${tick}: ant #${a.id} overlaps ${obj.kind}#${obj.ref?.id}`;
      }
    }
  }
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      if (antsOverlap(live[i], live[j], 0)) {
        return `${label} t=${tick}: ant #${live[i].id} overlaps ant #${live[j].id}`;
      }
    }
  }
  return null;
}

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

test('Sensory profile & occlusion: light-gated sight, darkness-independent feelers, FOV, and soil LOS', () => {
  const { world, rng } = makeStarter(9101);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 55, 4.0, rng, false);
  world.recomputeSurfaceProfile();

  const surfAnt = { id: 1, caste: CASTE.WORKER, x: entX + 20, y: world.getSurfaceYMM(entX + 20) - 0.8, z: 0, angle: 0, surfacePlane: 0, speed: 3.0 };
  const deepAnt = { id: 2, caste: CASTE.WORKER, x: entX, y: entY + 50, z: 0, angle: 0, surfacePlane: 0, speed: 3.0 };

  const pBright = getAntSensoryProfile(surfAnt, world, { light: 1.0 }, 'auto');
  const pNight = getAntSensoryProfile(surfAnt, world, { light: 0.0 }, 'auto');
  const pRed = getAntSensoryProfile(surfAnt, world, { light: 1.0 }, 'red');
  const pDeep = getAntSensoryProfile(deepAnt, world, { light: 1.0 }, 'auto');
  const pDeepWhite = getAntSensoryProfile(deepAnt, world, { light: 0.2 }, 'white');

  assert.ok(pBright.sightRangeMM > pNight.sightRangeMM + 6.0, 'bright surface sight must exceed dark night sight');
  assert.ok(pBright.sightRangeMM > pRed.sightRangeMM + 6.0, 'bright surface sight must exceed red-light sight');
  assert.ok(pBright.sightRangeMM > pDeep.sightRangeMM + 4.0, 'bright surface sight must exceed deep dark sight');
  assert.ok(pDeepWhite.sightRangeMM > pDeep.sightRangeMM + 2.0, 'white observation light should boost underground sight');
  assert.equal(pNight.feelerRangeMM, pBright.feelerRangeMM, 'feelers must stay full range at night');
  assert.equal(pRed.feelerRangeMM, pBright.feelerRangeMM, 'feelers must stay full range in red light');
  assert.equal(pDeep.feelerRangeMM, pBright.feelerRangeMM, 'feelers must stay full range deep underground');

  // Feelers detect close ant in total darkness; compound eyes reject ant behind gaster; solid soil occludes both
  const aheadClose = { id: 3, caste: CASTE.WORKER, x: surfAnt.x + 4.0, y: surfAnt.y, z: 0, angle: Math.PI, surfacePlane: 0, speed: 0 };
  const behindFar = { id: 4, caste: CASTE.WORKER, x: surfAnt.x - 10.0, y: surfAnt.y, z: 0, angle: 0, surfacePlane: 0, speed: 2.0 };
  const behindClose = { id: 5, caste: CASTE.WORKER, x: surfAnt.x - 4.0, y: surfAnt.y, z: 0, angle: 0, surfacePlane: 0, speed: 2.0 };
  const occludedBySoil = { id: 6, caste: CASTE.WORKER, x: surfAnt.x + 3.0, y: surfAnt.y + 4.5, z: 0, angle: 0, surfacePlane: 0, speed: 0 };

  const seenDark = perceiveNearbyAnts(surfAnt, 1, 0, [surfAnt, aheadClose, behindFar, behindClose, occludedBySoil], world, pRed);
  const byIdDark = new Map(seenDark.map((d) => [d.other.id, d]));
  assert.equal(byIdDark.get(3)?.byFeelers, true, 'feelers must detect close ant ahead in red/dark light');
  assert.equal(byIdDark.has(4), false, 'ant far behind gaster must be outside FOV and feeler reach');
  assert.equal(byIdDark.has(5), false, 'ant directly behind gaster must be outside FOV and feeler window');
  assert.equal(byIdDark.has(6), false, 'solid soil wall must occlude both sight and feelers');

  const seenBright = perceiveNearbyAnts(surfAnt, 1, 0, [surfAnt, aheadClose], world, pBright);
  assert.equal(seenBright[0]?.bySight, true, 'bright surface ant should see nestmate ahead');
  assert.equal(seenBright[0]?.byFeelers, true, 'close ant should also be sensed by feelers');
});

test('Same-direction overtaking on surface and underground horizontal tunnel with 0 overlaps', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };

  // Surface overtake
  {
    const { rng, world, colony } = makeStarter(9102);
    colony.digTips = [];
    const [fast, slow] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    parkUnused(colony, world, [fast.id, slow.id]);

    const x0 = world.entranceX + 18;
    fast.x = x0; fast.y = world.getSurfaceYMM(x0) - 0.8; fast.z = 0; fast.targetZ = 0;
    fast.angle = 0; fast.facingLeft = false; fast.carrying = CARRY.NONE; fast.state = ANT_STATE.FORAGE; fast.stateTimer = 80; fast.greetCooldown = 999;
    colony._setDestination(fast, x0 + 50, world.getSurfaceYMM(x0 + 50) - 0.8, world);

    slow.x = x0 + 8; slow.y = world.getSurfaceYMM(x0 + 8) - 0.8; slow.z = 0; slow.targetZ = 0;
    slow.angle = 0; slow.facingLeft = false; slow.carrying = CARRY.SOIL; slow.state = ANT_STATE.CARRY_SPOIL; slow.stateTimer = 80; slow.greetCooldown = 999;
    colony._setDestination(slow, x0 + 48, world.getSurfaceYMM(x0 + 48) - 0.8, world);

    let overtook = false;
    for (let t = 0; t < 240; t++) {
      colony.step(world, 0.05, rng, env);
      const err = checkNoOverlaps(colony, world, t, 'surface-overtake');
      assert.equal(err, null, err || '');
      if (fast.x > slow.x + 2.5) overtook = true;
    }
    assert.equal(overtook, true, `expected fast worker to overtake slow carrier on surface (fast=${fast.x.toFixed(1)}, slow=${slow.x.toFixed(1)})`);
  }

  // Underground tunnel overtake
  {
    const { rng, world, colony } = makeStarter(9103);
    const entX = world.entranceX;
    const entY = world.getNaturalSurfaceYMM(entX);
    world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
    world._carveTunnelSegment(entX - 35, entY + 34, entX + 35, entY + 34, 4.2, rng, false);
    world.recomputeSurfaceProfile();
    colony.digTips = [];
    const [fast, slow] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
    parkUnused(colony, world, [fast.id, slow.id]);

    const fy = world.findFloorYMM(entX - 24, entY + 34, 8.0);
    const ty = (fy !== null ? fy : entY + 38) - 0.8;
    fast.x = entX - 24; fast.y = ty; fast.z = 0; fast.targetZ = 0; fast.surfacePlane = 0;
    fast.angle = 0; fast.facingLeft = false; fast.carrying = CARRY.NONE; fast.state = ANT_STATE.PATROL; fast.patrolPhase = 1; fast.stateTimer = 80; fast.greetCooldown = 999;
    fast.targetX = entX + 28; fast.targetY = ty; fast.waypointIds = null; fast.detourPoints = null;

    const sy = world.findFloorYMM(entX - 16, entY + 34, 8.0);
    const sty = (sy !== null ? sy : entY + 38) - 0.8;
    slow.x = entX - 16; slow.y = sty; slow.z = 0; slow.targetZ = 0; slow.surfacePlane = 0;
    slow.angle = 0; slow.facingLeft = false; slow.carrying = CARRY.SOIL; slow.state = ANT_STATE.PATROL; slow.patrolPhase = 1; slow.stateTimer = 80; slow.greetCooldown = 999;
    slow.targetX = entX + 26; slow.targetY = sty; slow.waypointIds = null; slow.detourPoints = null;

    let overtook = false;
    for (let t = 0; t < 240; t++) {
      colony.step(world, 0.05, rng, env);
      const err = checkNoOverlaps(colony, world, t, 'tunnel-overtake');
      assert.equal(err, null, err || '');
      assert.equal(world.isSolidMM(fast.x, fast.y), false, `t=${t} fast ant in soil`);
      if (fast.x > slow.x + 2.5) overtook = true;
    }
    assert.equal(overtook, true, `expected fast worker to overtake slow carrier underground (fast=${fast.x.toFixed(1)}, slow=${slow.x.toFixed(1)})`);
  }
});

test('Opposing surface streams (6 vs 6) pass cleanly with < 6% blocked ticks and 0 overlaps', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const { rng, world, colony } = makeStarter(9104);
  colony.digTips = [];
  const ws = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const left = ws.slice(0, 6);
  const right = ws.slice(6, 12);
  parkUnused(colony, world, [...left, ...right].map((w) => w.id));

  for (let i = 0; i < 6; i++) {
    const l = left[i];
    l.x = 180 + i * 4.2; l.y = world.getSurfaceYMM(l.x) - 0.8; l.z = 0; l.targetZ = 0;
    l.angle = 0; l.facingLeft = false; l.state = ANT_STATE.FORAGE; l.stateTimer = 120; l.greetCooldown = 999;
    colony._setDestination(l, 270, world.getSurfaceYMM(270) - 0.8, world);

    const r = right[i];
    r.x = 260 - i * 4.2; r.y = world.getSurfaceYMM(r.x) - 0.8; r.z = 0; r.targetZ = 0;
    r.angle = Math.PI; r.facingLeft = true; r.state = ANT_STATE.FORAGE; r.stateTimer = 120; r.greetCooldown = 999;
    colony._setDestination(r, 170, world.getSurfaceYMM(170) - 0.8, world);
  }

  const activeSet = [...left, ...right];
  const everReached = new Set();
  let activeTicks = 0;
  let blockedTicks = 0;
  for (let t = 0; t < 500; t++) {
    const prev = new Map(activeSet.map((a) => [a.id, { x: a.x, y: a.y }]));
    colony.step(world, 0.05, rng, env);
    const err = checkNoOverlaps(colony, world, t, 'surface-6v6');
    assert.equal(err, null, err || '');
    for (const l of left) if (l.x >= 262) everReached.add(l.id);
    for (const r of right) if (r.x <= 178) everReached.add(r.id);
    for (const a of activeSet) {
      assert.equal(world.isSolidMM(a.x, a.y), false);
      if (Math.hypot(a.x - a.targetX, a.y - a.targetY) <= 4.0) continue;
      if ((a.turnProgress ?? -1) >= 0 || (a.pauseTimer || 0) > 0) continue;
      activeTicks++;
      const p = prev.get(a.id);
      const moved = Math.hypot(a.x - p.x, a.y - p.y);
      const ca = Math.cos(a.angle), sa = Math.sin(a.angle);
      const hasAhead = activeSet.some(
        (o) => o.id !== a.id && Math.hypot(o.x - a.x, o.y - a.y) < 5.5 && (o.x - a.x) * ca + (o.y - a.y) * sa > -0.5
      );
      if (moved < 0.04 && hasAhead) blockedTicks++;
    }
  }

  const reached = everReached.size;
  const blockedPct = blockedTicks / Math.max(1, activeTicks);
  assert.ok(reached >= 10, `expected >= 10/12 surface stream ants to reach opposite goal, got ${reached}/12`);
  assert.ok(blockedPct < 0.06, `expected < 6% blocked ticks on surface, got ${(blockedPct * 100).toFixed(1)}%`);
});

test('Opposing vertical shaft streams (6 up vs 6 down) traverse cleanly with 0 overlaps or glass glitches', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const engine = new SimulationEngine({ seed: 9105 });
  engine.initNewColony(9105);
  const { world, colony, rng } = engine;
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 52, 4.0, rng, true);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'm1', x: entX, y: entY + 18, parentId: 'surface_entry' },
    { id: 'm2', x: entX, y: entY + 36, parentId: 'm1' },
    { id: 'bot', x: entX, y: entY + 50, parentId: 'm2' },
  ];
  colony.digTips = [];
  const ws = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const climbers = ws.slice(0, 6);
  const descenders = ws.slice(6, 12);
  parkUnused(colony, world, [...climbers, ...descenders].map((w) => w.id));

  for (let i = 0; i < 6; i++) {
    const u = climbers[i];
    u.x = entX; u.y = entY + 36 + i * 2.2; u.z = ((i % 3) - 1) * 1.5; u.angle = -Math.PI * 0.5;
    u.surfacePlane = 0; u.state = ANT_STATE.CARRY_SPOIL; u.carrying = CARRY.SOIL; u.stateTimer = 120; u.greetCooldown = 999;
    colony._setDestination(u, entX + 25, world.getSurfaceYMM(entX + 25) - 0.8, world);

    const d = descenders[i];
    d.x = entX; d.y = entY + 5 + i * 2.2; d.z = ((i % 3) - 1) * 1.5; d.angle = Math.PI * 0.5;
    d.surfacePlane = 0; d.state = ANT_STATE.REST; d.carrying = CARRY.NONE; d.stateTimer = 120; d.greetCooldown = 999;
    colony._setDestination(d, entX, entY + 48, world);
  }

  const tracked = [...climbers, ...descenders];
  const glassLatStreak = new Map();
  let glassFlips = 0;
  let climbedDone = new Set();
  let descendedDone = new Set();

  for (let t = 0; t < 600; t++) {
    const prev = new Map(
      tracked.map((a) => [a.id, { x: a.x, y: a.y, z: a.z ?? 0, sf: a.surfacePlane || 0, fl: a.facingLeft }])
    );
    colony.step(world, 0.05, rng, env);
    const err = checkNoOverlaps(colony, world, t, 'vertical-6v6');
    assert.equal(err, null, err || '');

    for (const a of tracked) {
      if (a.surfacePlane === 1 || a.surfacePlane === -1) {
        assert.ok(Math.abs(Math.abs(a.z ?? 0) - 4.4) <= 0.05, `t=${t} ant #${a.id} floating off glass z=${a.z}`);
      }
      const p = prev.get(a.id);
      if (p.sf !== 0 && a.surfacePlane === p.sf && (a.turnProgress ?? -1) < 0 && a.facingLeft !== p.fl) {
        glassFlips++;
      }
      const packed = engine._packAnt(a);
      const b = quatToThreeBasis(packed.q);
      const dx = a.x - p.x;
      const dy = a.y - p.y;
      const dz = (a.z ?? 0) - p.z;
      const d3 = Math.hypot(dx, dy, dz);
      const lat = dx * b.rx + dy * b.ry + dz * b.rz;
      const isGlassLat =
        (packed.tp ?? -1) < 0 &&
        Math.abs(b.nz) > 0.85 &&
        Math.abs(dz) < 0.25 &&
        d3 > 0.08 &&
        Math.abs(lat) > 0.85 * d3;
      const prevSt = glassLatStreak.get(a.id) || { streak: 0, cum: 0, sign: 0 };
      let st;
      if (isGlassLat) {
        const sign = Math.sign(lat);
        st =
          sign === prevSt.sign
            ? { streak: prevSt.streak + 1, cum: prevSt.cum + Math.abs(lat), sign }
            : { streak: 1, cum: Math.abs(lat), sign };
      } else {
        st = { streak: 0, cum: 0, sign: 0 };
      }
      glassLatStreak.set(a.id, st);
      assert.ok(
        st.streak < 4 && st.cum < 0.85,
        `t=${t} ant #${a.id} glass lateral glide streak=${st.streak} cum=${st.cum.toFixed(3)}`
      );
    }
    for (const u of climbers) if (u.y <= entY + 6) climbedDone.add(u.id);
    for (const d of descenders) if (d.y >= entY + 38) descendedDone.add(d.id);
  }

  const traversed = climbedDone.size + descendedDone.size;
  assert.ok(traversed >= 10, `expected >= 10/12 shaft stream ants to traverse, got ${traversed}/12 (up=${climbedDone.size}, down=${descendedDone.size})`);
  assert.equal(glassFlips, 0, `expected 0 glass facingLeft flips, got ${glassFlips}`);
});

test('Opposing horizontal tunnel streams (5 vs 5) pass cleanly with < 10% glass blocking and 0 gaster piercings', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const { rng, world, colony } = makeStarter(9106);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 4.0, rng, false);
  world._carveTunnelSegment(entX - 35, entY + 34, entX + 35, entY + 34, 4.0, rng, false);
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  const ws = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const left = ws.slice(0, 5);
  const right = ws.slice(5, 10);
  parkUnused(colony, world, [...left, ...right].map((w) => w.id));

  for (let i = 0; i < 5; i++) {
    const l = left[i];
    l.x = entX - 28 + i * 4.2; l.y = entY + 34; l.z = i % 2 === 0 ? 4.4 : -4.4;
    l.surfacePlane = i % 2 === 0 ? -1 : 1; l.surfaceHoldTimer = 0.45;
    l.angle = 0; l.facingLeft = false; l.state = ANT_STATE.PATROL; l.patrolPhase = 1; l.stateTimer = 120; l.greetCooldown = 999;
    l.targetX = entX + 30; l.targetY = entY + 34; l.waypointIds = null; l.detourPoints = null;

    const r = right[i];
    r.x = entX + 28 - i * 4.2; r.y = entY + 34; r.z = i % 2 === 0 ? 4.4 : -4.4;
    r.surfacePlane = i % 2 === 0 ? -1 : 1; r.surfaceHoldTimer = 0.45;
    r.angle = Math.PI; r.facingLeft = true; r.state = ANT_STATE.PATROL; r.patrolPhase = 1; r.stateTimer = 120; r.greetCooldown = 999;
    r.targetX = entX - 30; r.targetY = entY + 34; r.waypointIds = null; r.detourPoints = null;
  }

  const tracked = [...left, ...right];
  let glassActive = 0;
  let glassBlocked = 0;
  for (let t = 0; t < 500; t++) {
    const prev = new Map(tracked.map((a) => [a.id, { x: a.x, y: a.y }]));
    colony.step(world, 0.05, rng, env);
    const err = checkNoOverlaps(colony, world, t, 'horiz-5v5');
    assert.equal(err, null, err || '');
    for (const a of tracked) {
      assert.equal(isAntGasterSoilBlocked(a, world, undefined, undefined, null, { useLiveFrame: true }), false, `t=${t} ant #${a.id} gaster pierced soil`);
      if ((a.surfacePlane || 0) !== 0 && Math.hypot(a.x - a.targetX, a.y - a.targetY) > 4.0 && (a.turnProgress ?? -1) < 0 && (a.pauseTimer || 0) <= 0) {
        glassActive++;
        const p = prev.get(a.id);
        const moved = Math.hypot(a.x - p.x, a.y - p.y);
        const ca = Math.cos(a.angle), sa = Math.sin(a.angle);
        const ahead = tracked.some(
          (o) => o.id !== a.id && o.surfacePlane === a.surfacePlane && Math.hypot(o.x - a.x, o.y - a.y) < 5.5 && (o.x - a.x) * ca + (o.y - a.y) * sa > -0.5
        );
        if (moved < 0.04 && ahead) glassBlocked++;
      }
    }
  }
  const glassPct = glassBlocked / Math.max(1, glassActive);
  assert.ok(glassPct < 0.10, `expected < 10% glass blocked ticks in horiz tunnel, got ${(glassPct * 100).toFixed(1)}% (${glassBlocked}/${glassActive})`);
});

test('Tactile yielding: 4 resting workers blocking all Z-lanes yield to approaching walker with packed.fe === 1', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const engine = new SimulationEngine({ seed: 9107 });
  engine.initNewColony(9107);
  const { world, colony, rng } = engine;
  colony.digTips = [];
  const ws = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const walker = ws[0];
  const wall = ws.slice(1, 5);
  parkUnused(colony, world, [walker.id, ...wall.map((w) => w.id)]);

  const wx = world.entranceX + 32;
  const zSlots = [-3.0, -1.0, 1.0, 3.0];
  wall.forEach((w, idx) => {
    w.x = wx;
    w.y = world.getSurfaceYMM(wx) - 0.8;
    w.z = zSlots[idx];
    w.targetZ = zSlots[idx];
    w.angle = Math.PI;
    w.facingLeft = true;
    w.state = ANT_STATE.REST;
    w.targetX = w.x;
    w.targetY = w.y;
    w.stateTimer = 999;
    w.greetCooldown = 999;
    w.speed = 0;
  });

  walker.x = wx - 14;
  walker.y = world.getSurfaceYMM(wx - 14) - 0.8;
  walker.z = 0;
  walker.targetZ = 0;
  walker.angle = 0;
  walker.facingLeft = false;
  walker.state = ANT_STATE.FORAGE;
  walker.stateTimer = 120;
  walker.greetCooldown = 999;
  colony._setDestination(walker, wx + 22, world.getSurfaceYMM(wx + 22) - 0.8, world);

  let sawFeeler = false;
  for (let t = 0; t < 240; t++) {
    colony.step(world, 0.05, rng, env);
    const err = checkNoOverlaps(colony, world, t, 'resting-wall');
    assert.equal(err, null, err || '');
    if (engine._packAnt(walker).fe === 1) sawFeeler = true;
  }

  assert.equal(sawFeeler, true, 'expected approaching walker to emit packed.fe === 1 when sensing resting wall');
  assert.ok(walker.x > wx + 12, `expected walker to pass through yielding resting wall, ended at x=${walker.x.toFixed(2)} vs wall=${wx.toFixed(2)}`);
});

test('Live colony invariant & parity sweep (seed 1337 + food): 0 overlaps, 0 piercings, parity < 0.02, fe === 1, reduced clumping', () => {
  const fixedDate = new Date('2025-06-15T12:00:00Z');
  const engine = new SimulationEngine({ seed: 1337 });
  engine.initNewColony(1337);
  for (let i = 0; i < 240; i++) engine.step(0.25, fixedDate);
  engine.feed(FOOD_TYPE.SEEDS, engine.world.entranceX + 22);
  engine.feed(FOOD_TYPE.PROTEIN, engine.world.entranceX - 24);

  const { world, colony } = engine;
  let activeTicks = 0;
  let blockedTicks = 0;
  let sawFeeler = false;
  let sawNonZeroHy = false;
  let maxParityErr = 0;

  for (let t = 0; t < 800; t++) {
    const prev = new Map(colony.ants.map((a) => [a.id, { x: a.x, y: a.y, z: a.z ?? 0 }]));
    engine.step(0.05, fixedDate);
    const err = checkNoOverlaps(colony, world, t, 'live-1337');
    assert.equal(err, null, err || '');

    const live = colony.ants.filter((a) => a.state !== ANT_STATE.DEAD);
    for (const a of live) {
      assert.equal(world.isSolidMM(a.x, a.y), false, `t=${t} ant #${a.id} center in soil`);
      assert.equal(isAntGasterSoilBlocked(a, world, undefined, undefined, null, { useLiveFrame: true }), false, `t=${t} ant #${a.id} gaster in soil`);
      assert.equal(hasValidSyncedFrame(a), true, `t=${t} ant #${a.id} invalid synced frame`);

      const packed = engine._packAnt(a);
      if (packed.fe === 1) sawFeeler = true;
      if (Number.isFinite(packed.hy) && Math.abs(packed.hy) > 0.01) sawNonZeroHy = true;

      const simS = getAntBodySpheres(a);
      const visS = packedSpheres(a, packed);
      for (let k = 0; k < 4; k++) {
        const pErr = Math.hypot(simS[k].x - visS[k].x, simS[k].y - visS[k].y, simS[k].z - visS[k].z);
        if (pErr > maxParityErr) maxParityErr = pErr;
        assert.ok(pErr < 0.02, `t=${t} ant #${a.id} part ${simS[k].part} parity err=${pErr.toFixed(4)}`);
      }

      const dGoal = Math.hypot(a.x - a.targetX, a.y - a.targetY);
      const trying =
        a.state !== ANT_STATE.REST &&
        a.state !== ANT_STATE.EXCAVATE_DIG &&
        a.state !== ANT_STATE.TROPHALLAXIS &&
        (a.pauseTimer || 0) <= 0 &&
        (a.turnProgress ?? -1) < 0 &&
        dGoal > 3.5;
      if (trying) {
        activeTicks++;
        const p = prev.get(a.id);
        const moved3D = Math.hypot(a.x - p.x, a.y - p.y, (a.z ?? 0) - p.z);
        const ca = Math.cos(a.angle), sa = Math.sin(a.angle);
        const ahead = live.some(
          (o) =>
            o.id !== a.id &&
            Math.hypot(o.x - a.x, o.y - a.y) < 5.5 &&
            Math.abs((o.z ?? 0) - (a.z ?? 0)) < 2.6 &&
            (o.x - a.x) * ca + (o.y - a.y) * sa > -0.5
        );
        if (moved3D < 0.04 && ahead) blockedTicks++;
      }
    }
  }

  const blockedPct = blockedTicks / Math.max(1, activeTicks);
  assert.equal(sawFeeler, true, 'expected packed.fe === 1 during live colony sweep');
  assert.equal(sawNonZeroHy, true, 'expected nonzero packed.hy during live colony sweep');
  assert.ok(maxParityErr < 0.02, `expected quaternion render parity < 0.02, got ${maxParityErr.toFixed(4)}`);
  assert.ok(blockedPct < 0.15, `expected live colony blocked ratio < 15%, got ${(blockedPct * 100).toFixed(1)}% (${blockedTicks}/${activeTicks})`);
});

test('Open entrance mouth crossing with occupied glass & resting neighbor succeeds with 0 reverts', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const { rng, world, colony } = makeStarter(9201);
  const entX = world.entranceX;
  const natY = world.getNaturalSurfaceYMM(entX);
  for (let i = 0; i < 8; i++) world.excavatePellet(entX, natY + 1.5, 8.0, 2);
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const [glassAnt, lipRester, forager] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [glassAnt.id, lipRester.id, forager.id]);

  glassAnt.x = entX;
  glassAnt.y = world.getSurfaceYMM(entX) - 0.8;
  glassAnt.z = -4.4;
  glassAnt.surfacePlane = 1;
  glassAnt.surfaceHoldTimer = 10;
  glassAnt.state = ANT_STATE.REST;
  glassAnt.targetX = glassAnt.x;
  glassAnt.targetY = glassAnt.y;
  glassAnt.stateTimer = 999;
  glassAnt.greetCooldown = 999;

  const lipX = entX - 4.0;
  lipRester.x = lipX;
  lipRester.y = world.getSurfaceYMM(lipX) - 0.8;
  lipRester.z = 0;
  lipRester.targetZ = 0;
  lipRester.surfacePlane = 0;
  lipRester.state = ANT_STATE.REST;
  lipRester.targetX = lipRester.x;
  lipRester.targetY = lipRester.y;
  lipRester.stateTimer = 999;
  lipRester.greetCooldown = 999;

  const startX = entX - 12;
  forager.x = startX;
  forager.y = world.getSurfaceYMM(startX) - 0.8;
  forager.z = 0;
  forager.targetZ = 0;
  forager.surfacePlane = 0;
  forager.angle = 0;
  forager.facingLeft = false;
  forager.state = ANT_STATE.FORAGE;
  forager.stateTimer = 120;
  forager.greetCooldown = 999;
  colony._setDestination(forager, entX + 45, world.getSurfaceYMM(entX + 45) - 0.8, world);

  let attachReverts = 0;
  let unsupportedFloating = 0;
  const origAttach = colony._updateSurfaceAttachment.bind(colony);
  colony._updateSurfaceAttachment = function (ant, w, moveDt, solids, allowRevert) {
    const preX = ant.x;
    const preZ = ant.z;
    origAttach(ant, w, moveDt, solids, allowRevert);
    if (
      ant._stepStart &&
      Math.abs(ant.x - ant._stepStart.x) < 1e-6 &&
      Math.abs(ant.z - ant._stepStart.z) < 1e-6 &&
      Math.hypot(preX - ant._stepStart.x, preZ - ant._stepStart.z) > 1e-4
    ) {
      attachReverts++;
    }
  };

  let cleared = false;
  for (let t = 0; t < 320; t++) {
    colony.step(world, 0.05, rng, env);
    const err = checkNoOverlaps(colony, world, t, 'mouth-cross');
    assert.equal(err, null, err || '');
    assert.equal(
      isAntGasterSoilBlocked(forager, world, undefined, undefined, null, { useLiveFrame: true }),
      false,
      `t=${t} forager gaster pierced soil`
    );
    const hasSoil = world.hasSoilFootSupport(forager.x, forager.y, forager.angle, forager.facingLeft, 0.8, 2.75);
    if (!hasSoil && ((forager.surfacePlane !== 1 && forager.surfacePlane !== -1) || Math.abs(forager.z) < 3.2)) {
      unsupportedFloating++;
    }
    if (forager.x > entX + 15) {
      cleared = true;
      assert.equal(forager.state, ANT_STATE.FORAGE, `forager changed state to ${forager.state} while crossing mouth`);
      break;
    }
  }

  assert.equal(cleared, true, `expected forager to cross past entX+15 (${(entX + 15).toFixed(1)}), ended at x=${forager.x.toFixed(2)} st=${forager.state}`);
  assert.equal(attachReverts, 0, `expected 0 _updateSurfaceAttachment reverts, got ${attachReverts}`);
  assert.equal(unsupportedFloating, 0, `expected 0 unsupported floating ticks, got ${unsupportedFloating}`);
});

test('Surface glass crosser vs climbing shaft ants at entrance lip clear cleanly with 0 glass glitches', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const engine = new SimulationEngine({ seed: 9202 });
  engine.initNewColony(9202);
  const { world, colony, rng } = engine;
  const entX = world.entranceX;
  const natY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, natY - 0.5, entX, natY + 34, 4.0, rng, true);
  world.recomputeSurfaceProfile();
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: natY - 0.8, parentId: null },
    { id: 'mid', x: entX, y: natY + 18, parentId: 'surface_entry' },
    { id: 'bot', x: entX, y: natY + 32, parentId: 'mid' },
  ];
  colony.digTips = [];

  const [crosser, climber1, climber2] = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  parkUnused(colony, world, [crosser.id, climber1.id, climber2.id]);

  crosser.x = entX - 6.0;
  crosser.y = world.getSurfaceYMM(crosser.x) - 0.8;
  crosser.z = 4.4;
  crosser.surfacePlane = -1;
  crosser.surfaceHoldTimer = 0.6;
  crosser.angle = 0;
  crosser.facingLeft = false;
  crosser.state = ANT_STATE.FORAGE;
  crosser.stateTimer = 120;
  crosser.greetCooldown = 999;
  colony._setDestination(crosser, entX + 35, world.getSurfaceYMM(entX + 35) - 0.8, world);

  climber1.x = entX - 0.8;
  climber1.y = natY + 5.5;
  climber1.z = 4.4;
  climber1.surfacePlane = -1;
  climber1.surfaceHoldTimer = 0.6;
  climber1.angle = -Math.PI * 0.5;
  climber1.facingLeft = false;
  climber1.state = ANT_STATE.FORAGE;
  climber1.stateTimer = 120;
  climber1.greetCooldown = 999;
  colony._setDestination(climber1, entX - 35, world.getSurfaceYMM(entX - 35) - 0.8, world);

  climber2.x = entX + 1.4;
  climber2.y = natY + 10.5;
  climber2.z = 4.4;
  climber2.surfacePlane = -1;
  climber2.surfaceHoldTimer = 0.6;
  climber2.angle = -Math.PI * 0.5;
  climber2.facingLeft = true;
  climber2.state = ANT_STATE.FORAGE;
  climber2.stateTimer = 120;
  climber2.greetCooldown = 999;
  colony._setDestination(climber2, entX + 35, world.getSurfaceYMM(entX + 35) - 0.8, world);

  const tracked = [crosser, climber1, climber2];
  const glassLatStreak = new Map();
  let glassFlips = 0;
  const clearedSet = new Set();

  for (let t = 0; t < 400; t++) {
    const prev = new Map(
      tracked.map((a) => [a.id, { x: a.x, y: a.y, z: a.z ?? 0, sf: a.surfacePlane || 0, fl: a.facingLeft }])
    );
    colony.step(world, 0.05, rng, env);
    const err = checkNoOverlaps(colony, world, t, 'lip-glass');
    assert.equal(err, null, err || '');

    for (const a of tracked) {
      const p = prev.get(a.id);
      if (p.sf !== 0 && a.surfacePlane === p.sf && (a.turnProgress ?? -1) < 0 && a.facingLeft !== p.fl) {
        glassFlips++;
      }
      const packed = engine._packAnt(a);
      const b = quatToThreeBasis(packed.q);
      const dx = a.x - p.x;
      const dy = a.y - p.y;
      const dz = (a.z ?? 0) - p.z;
      const d3 = Math.hypot(dx, dy, dz);
      const lat = dx * b.rx + dy * b.ry + dz * b.rz;
      const isGlassLat =
        (packed.tp ?? -1) < 0 &&
        Math.abs(b.nz) > 0.85 &&
        Math.abs(dz) < 0.25 &&
        d3 > 0.08 &&
        Math.abs(lat) > 0.85 * d3;
      const prevSt = glassLatStreak.get(a.id) || { streak: 0, cum: 0, sign: 0 };
      const st = isGlassLat
        ? Math.sign(lat) === prevSt.sign
          ? { streak: prevSt.streak + 1, cum: prevSt.cum + Math.abs(lat), sign: Math.sign(lat) }
          : { streak: 1, cum: Math.abs(lat), sign: Math.sign(lat) }
        : { streak: 0, cum: 0, sign: 0 };
      glassLatStreak.set(a.id, st);
      assert.ok(
        st.streak < 4 && st.cum < 0.85,
        `t=${t} ant #${a.id} glass lateral glide streak=${st.streak} cum=${st.cum.toFixed(3)}`
      );
      if (a.y <= world.getSurfaceYMM(a.x) + 2.5 && Math.abs(a.x - entX) > 10 && a.state === ANT_STATE.FORAGE) {
        clearedSet.add(a.id);
      }
    }
  }

  assert.ok(
    clearedSet.size >= 2,
    `expected >= 2/3 lip-glass ants to clear |x - entX| > 10 in FORAGE, got ${clearedSet.size}/3`
  );
  assert.equal(glassFlips, 0, `expected 0 glass facingLeft flips, got ${glassFlips}`);
});

test('Founding colony exploration continuity & entrance-mouth smoothness (seed 42, 600s)', () => {
  const nowDay = new Date('2026-12-29T12:12:00Z');
  const engine = new SimulationEngine({ seed: 42 });
  engine.initNewColony(42);
  const { colony, world } = engine;
  const entX = world.entranceX;

  let mouthReverts = 0;
  let surfaceCrosserReverts = 0;
  let stage3ForageOnMouth = 0;
  let stage3ForageNearEnt = 0;
  let maxZeroForageStreakSec = 0;
  let curZeroStreak = 0;
  let farExploreSamples = 0;

  const origAttach = colony._updateSurfaceAttachment.bind(colony);
  colony._updateSurfaceAttachment = function (ant, w, moveDt, solids, allowRevert) {
    const preX = ant.x;
    const preZ = ant.z;
    origAttach(ant, w, moveDt, solids, allowRevert);
    if (
      ant._stepStart &&
      Math.abs(ant.x - ant._stepStart.x) < 1e-6 &&
      Math.abs(ant.z - ant._stepStart.z) < 1e-6 &&
      Math.hypot(preX - ant._stepStart.x, preZ - ant._stepStart.z) > 1e-4
    ) {
      if (w.isOpenShaftMouthAt(preX) || Math.abs(preX - entX) < 10) {
        mouthReverts++;
        if (ant.state !== ANT_STATE.EXCAVATE_SEEK && ant.state !== ANT_STATE.EXCAVATE_DIG) {
          surfaceCrosserReverts++;
        }
      }
    }
  };

  const origResolve = colony._resolveMovementLoop.bind(colony);
  colony._resolveMovementLoop = function (ant, w, rng) {
    const nextStage = (ant._loopStage || 0) + 1;
    const wasForage = ant.state === ANT_STATE.FORAGE;
    const onMouth = w.isOpenShaftMouthAt(ant.x);
    const nearEnt = Math.abs(ant.x - entX) <= 18;
    origResolve(ant, w, rng);
    if (nextStage >= 3 && wasForage && onMouth) {
      stage3ForageOnMouth++;
    }
    if (nextStage >= 3 && wasForage && nearEnt) {
      stage3ForageNearEnt++;
    }
  };

  for (let sec = 1; sec <= 600; sec++) {
    for (let k = 0; k < 10; k++) {
      engine.step(0.1, nowDay);
    }
    const fCount = colony.ants.filter((a) => a.state === ANT_STATE.FORAGE).length;
    if (fCount === 0) {
      curZeroStreak++;
      if (curZeroStreak > maxZeroForageStreakSec) maxZeroForageStreakSec = curZeroStreak;
    } else {
      curZeroStreak = 0;
    }
    if (sec % 10 === 0) {
      const err = checkNoOverlaps(colony, world, sec, 'founding-600s');
      assert.equal(err, null, err || '');
      for (const a of colony.ants) {
        if (a.state === ANT_STATE.DEAD) continue;
        assert.equal(
          isAntGasterSoilBlocked(a, world, undefined, undefined, null, { useLiveFrame: true }),
          false,
          `sec=${sec} ant #${a.id} gaster pierced soil`
        );
        if (a.state === ANT_STATE.FORAGE && Math.abs(a.x - entX) >= 25) {
          farExploreSamples++;
        }
      }
    }
  }

  assert.ok(
    surfaceCrosserReverts < 40,
    `expected surfaceCrosserReverts < 40, got ${surfaceCrosserReverts}`
  );
  assert.ok(mouthReverts < 100, `expected mouthReverts < 100, got ${mouthReverts}`);
  assert.ok(
    stage3ForageOnMouth <= 4,
    `expected stage3ForageOnMouth <= 4, got ${stage3ForageOnMouth}`
  );
  assert.ok(stage3ForageNearEnt <= 8, `expected stage3ForageNearEnt <= 8, got ${stage3ForageNearEnt}`);
  assert.ok(maxZeroForageStreakSec < 25, `expected maxZeroForageStreakSec < 25, got ${maxZeroForageStreakSec}`);
  assert.ok(farExploreSamples > 0, `expected farExploreSamples > 0, got ${farExploreSamples}`);
});

test('Curved/disconnected chamber shaftNodes + tall spoil crater: workers leave royal chamber, harvest distant food, and never freeze on sky detours', () => {
  const nowDay = new Date('2026-12-29T16:09:00Z');
  const engine = new SimulationEngine({ seed: 888 });
  engine.initNewColony(888);
  const { world, colony, rng } = engine;
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 58, 4.0, rng, true);
  const royal = world.carveChamber('royal', entX - 24, entY + 34, 15, 5.5, false);
  world._carveTunnelSegment(entX, entY + 28, royal.x + 8, royal.y, 3.8, rng, false);
  const granary = world.carveChamber('granary', entX + 26, entY + 24, 16, 5.5, false);
  world._carveTunnelSegment(entX, entY + 22, granary.x - 8, granary.y, 3.8, rng, false);
  for (let i = 0; i < 900; i++) {
    const side = i % 2 === 0 ? -1 : 1;
    world.depositSpoilGrain(entX + side * (5 + (i % 34) + rng.range(-2, 2)), 24);
  }
  world.relaxSpoilSlopes(40, false);
  world.recomputeSurfaceProfile();
  // Straight-line-broken shaftNodes simulating curved / rock-dodging chamber necks
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 's1', x: entX, y: entY + 14, parentId: 'surface_entry' },
    { id: 's2', x: entX, y: entY + 28, parentId: 's1' },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 's2' },
    { id: 'node_ch_2', x: granary.x, y: granary.y, parentId: 's2' },
  ];
  colony.digTips = [];
  const queen = colony.getQueen();
  queen.x = royal.x;
  queen.y = world.getChamberFloorYMM(royal, royal.x) - 0.95;
  queen.targetX = queen.x;
  queen.targetY = queen.y;
  queen.state = ANT_STATE.REST;
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  workers.forEach((w, i) => {
    w.x = royal.x + ((i % 5) - 2) * 2.5;
    w.y = world.getChamberFloorYMM(royal, w.x) - 0.8;
    w.state = ANT_STATE.REST;
    w.stateTimer = 2 + i;
    w.surfacePlane = 0;
    w.z = ((i % 5) - 2) * 1.4;
  });
  engine.feed(FOOD_TYPE.PROTEIN, entX - 75);
  engine.feed(FOOD_TYPE.PROTEIN, entX - 72);
  engine.feed(FOOD_TYPE.SEEDS, entX - 50);
  colony.sanitizeLoadedState(world);

  const detourAnchor = new Map();
  let frozenDetourAnts = 0;
  let maxLeft = 0;
  let maxRight = 0;
  for (let sec = 1; sec <= 180; sec++) {
    for (let k = 0; k < 10; k++) {
      engine.step(0.1, nowDay);
    }
    const err = checkNoOverlaps(colony, world, sec, 'crater-broken-graph');
    assert.equal(err, null, err || '');
    for (const w of workers) {
      const onSurf = w.y <= world.getSurfaceYMM(w.x) + 2.5;
      if (onSurf) {
        if (entX - w.x > maxLeft) maxLeft = entX - w.x;
        if (w.x - entX > maxRight) maxRight = w.x - entX;
      }
      if (onSurf && w.detourPoints && w.detourPoints.length > 0) {
        const prev = detourAnchor.get(w.id);
        if (!prev || Math.hypot(w.x - prev.x, w.y - prev.y) >= 0.1) {
          detourAnchor.set(w.id, { x: w.x, y: w.y, sec });
        } else if (sec - prev.sec >= 5) {
          frozenDetourAnts++;
        }
      } else {
        detourAnchor.delete(w.id);
      }
    }
  }
  const surfFood = colony.food.filter((f) => !f.stored).length;
  assert.equal(frozenDetourAnts, 0, `expected 0 frozen surface sky-detour ants, got ${frozenDetourAnts}`);
  assert.ok(surfFood <= 6, `expected active foraging to harvest food (surfFood <= 6), got ${surfFood}`);
  assert.ok(maxLeft >= 65, `expected workers to reach left patch (maxLeft >= 65), got ${maxLeft.toFixed(1)}`);
  assert.ok(maxRight >= 35, `expected workers to explore right of crater (maxRight >= 35), got ${maxRight.toFixed(1)}`);
});

test('Entrance trail-end guard: foragers do not trap in local search at entrance when trail is one-sided or fades near entrance', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const { rng, world, colony } = makeStarter(9205);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 24, 4.0, rng, false);
  world.recomputeSurfaceProfile();
  colony.digTips = [];
  // Short trail only on the left side (dx = 2..12 mm)
  for (let dx = 2; dx <= 12; dx += 2) {
    world.depositPheromone('trail', entX - dx, world.getSurfaceYMM(entX - dx), 0.55);
  }
  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const scouts = workers.slice(0, 4);
  parkUnused(colony, world, scouts.map((w) => w.id));
  const startOffsets = [-4, 6, -2, 8];
  scouts.forEach((w, i) => {
    const x = entX + startOffsets[i];
    w.x = x;
    w.y = world.getSurfaceYMM(x) - 0.8;
    w.z = (i - 1.5) * 2.1;
    w.surfacePlane = 0;
    w.angle = i % 2 === 0 ? Math.PI : 0;
    w.facingLeft = i % 2 === 0;
    w.state = ANT_STATE.FORAGE;
    w.stateTimer = 0.2;
    w.memoryFoodX = null;
    w.memoryFoodStrength = 0;
    w._trailFollowDir = 0;
    w._trailEndSearchX = null;
    w._trailSearchTimer = 0;
    w.targetX = w.x;
    w.targetY = w.y;
    w.greetCooldown = 999;
  });

  const maxDist = new Map(scouts.map((w) => [w.id, 0]));
  for (let t = 0; t < 500; t++) {
    colony.step(world, 0.05, rng, env);
    for (const w of scouts) {
      if (w._trailEndSearchX !== null && w._trailEndSearchX !== undefined) {
        assert.ok(
          Math.abs(w._trailEndSearchX - entX) >= 18,
          `t=${t} ant #${w.id} trapped _trailEndSearchX=${w._trailEndSearchX.toFixed(1)} near entX=${entX.toFixed(1)}`
        );
      }
      const d = Math.abs(w.x - entX);
      if (d > maxDist.get(w.id)) maxDist.set(w.id, d);
    }
  }
  for (const w of scouts) {
    assert.ok(
      maxDist.get(w.id) >= 22,
      `expected scout #${w.id} to move clear of entrance (maxDist >= 22), got ${maxDist.get(w.id).toFixed(1)}`
    );
  }
});

test('Spoil deposition keeps honey on surface and sanitizeLoadedState unburies deep spoil-buried honey', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const { rng, world, colony } = makeStarter(9401);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 26, 4.0, rng, false);
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  const honeyX = entX - 18;
  const [honey] = colony.addFood(world, FOOD_TYPE.HONEY, honeyX, rng);
  const initMass = honey.mass;

  // Deposit spoil mound right across and on top of the honey droplet
  for (let i = 0; i < 250; i++) {
    world.depositSpoilGrain(honey.x + rng.range(-10, 10), 28);
  }
  world.relaxSpoilSlopes(30, false);
  world.recomputeSurfaceProfile();

  for (let t = 0; t < 20; t++) {
    colony.step(world, 0.05, rng, env);
  }

  const surfAtHoney = world.getSurfaceYMM(honey.x);
  assert.equal(world.isSolidMM(honey.x, honey.y), false, 'honey must ride on top of rising spoil instead of being buried');
  assert.ok(
    Math.abs(honey.y - (surfAtHoney - 0.8)) < 0.25,
    `expected honey on spoil surface (${(surfAtHoney - 0.8).toFixed(2)}), got ${honey.y.toFixed(2)}`
  );
  assert.equal(checkNoOverlaps(colony, world, 20, 'spoil-honey'), null);

  // Mirror slot-a.antfarm #499: deeply buried honey inside SOIL.SPOIL well below r=6 mm
  const deepSurf = world.getSurfaceYMM(honey.x);
  const deepGy = Math.min(world.surfaceY.length - 1, Math.floor((deepSurf + 8.5) * 2));
  const gx = world.mmToCellX(honey.x);
  for (let gy = Math.floor(deepSurf * 2); gy <= deepGy + 1; gy++) {
    world._setCell(gx, gy, SOIL.SPOIL, 28, false);
  }
  world.recomputeSurfaceProfile();
  honey.y = world.getSurfaceYMM(honey.x) + 8.5;
  honey.stored = false;
  honey.carriedBy = null;
  honey.mass = initMass;
  assert.equal(world.isSolidMM(honey.x, honey.y), true, 'setup: honey should start deeply buried in spoil');

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const foragers = workers.slice(0, 4);
  parkUnused(colony, world, foragers.map((w) => w.id));
  foragers.forEach((w, i) => {
    const x = entX + (i % 2 === 0 ? -4 - i * 1.2 : 4 + i * 1.2);
    w.x = x;
    w.y = world.getSurfaceYMM(x) - 0.8;
    w.z = (i - 1.5) * 2.1;
    w.surfacePlane = 0;
    w.state = ANT_STATE.FORAGE;
    w.stateTimer = 0.2;
    w.memoryFoodX = honey.x;
    w.memoryFoodStrength = 0.95;
    w.targetX = w.x;
    w.targetY = w.y;
    w.greetCooldown = 999;
  });

  colony.sanitizeLoadedState(world);
  const unburiedSurf = world.getSurfaceYMM(honey.x);
  assert.equal(world.isSolidMM(honey.x, honey.y), false, 'sanitizeLoadedState must unbury spoil-buried honey');
  assert.ok(
    Math.abs(honey.y - (unburiedSurf - 0.8)) < 0.25,
    `expected unburied honey at ${(unburiedSurf - 0.8).toFixed(2)}, got ${honey.y.toFixed(2)}`
  );

  let unreachableStalls = 0;
  for (let t = 0; t < 400; t++) {
    colony.step(world, 0.05, rng, env);
    for (const w of foragers) {
      if (w._pathUnreachable) unreachableStalls++;
    }
  }
  assert.equal(unreachableStalls, 0, `expected 0 _pathUnreachable stalls on unburied honey, got ${unreachableStalls}`);
  assert.ok(honey.mass < initMass, `expected workers to climb spoil mound and consume honey (${honey.mass} < ${initMass})`);
});

test('Unreachable food guard prevents entrance clustering and poisoned site memory', () => {
  const env = { light: 0.9, phase: 'day', tempC: 22.0 };
  const { rng, world, colony } = makeStarter(9402);
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 26, 4.0, rng, false);
  const royal = world.carveChamber('royal', entX, entY + 26, 12, 5.5, false);
  // Sealed subterranean pocket completely unreachable from surface (within odor range of entrance)
  const pocket = world.carveChamber('living', entX - 18, entY + 12, 5, 3.5, false);
  world.shaftNodes = [
    { id: 'surface_entry', x: entX, y: entY - 0.8, parentId: null },
    { id: 'node_ch_1', x: royal.x, y: royal.y, parentId: 'surface_entry' },
  ];
  world.recomputeSurfaceProfile();
  colony.digTips = [];

  // Unstored honey inside sealed pocket (not solid soil, but topologically unreachable)
  const trappedHoney = {
    id: colony._nextFoodId++,
    type: FOOD_TYPE.HONEY,
    x: pocket.x,
    y: world.getChamberFloorYMM(pocket, pocket.x) - 0.8,
    z: 0,
    mass: 2.2,
    maxMass: 2.2,
    carbs: 1.0,
    protein: 0.0,
    water: 0.75,
    ageSec: 0,
    spoilSec: null,
    evapSec: null,
    spoiled: false,
    stored: false,
    onMidden: false,
    portable: false,
    carriedBy: null,
  };
  colony.food = [trappedHoney];

  // Place reachable surface seeds further out on both sides so scouts harvest them
  const [leftSeed] = colony.addFood(world, FOOD_TYPE.SEEDS, entX - 42, rng);
  const [rightSeed] = colony.addFood(world, FOOD_TYPE.SEEDS, entX + 42, rng);
  const initialFoodCount = colony.food.length;

  const workers = colony.ants.filter((a) => a.caste === CASTE.WORKER);
  const scouts = workers.slice(0, 4);
  parkUnused(colony, world, scouts.map((w) => w.id));
  scouts.forEach((w, i) => {
    const x = entX + (i % 2 === 0 ? -4 - i : 4 + i);
    w.x = x;
    w.y = world.getSurfaceYMM(x) - 0.8;
    w.z = (i - 1.5) * 2.1;
    w.surfacePlane = 0;
    w.angle = i % 2 === 0 ? Math.PI : 0;
    w.facingLeft = i % 2 === 0;
    w.state = ANT_STATE.FORAGE;
    w.stateTimer = 0.2;
    w.memoryFoodX = pocket.x;
    w.memoryFoodStrength = 0.95;
    w.targetX = w.x;
    w.targetY = w.y;
    w.greetCooldown = 999;
  });

  const maxDist = new Map(scouts.map((w) => [w.id, 0]));
  let clearedMemory = false;
  let blacklistedTrapped = false;
  for (let t = 0; t < 600; t++) {
    colony.step(world, 0.05, rng, env);
    for (const w of scouts) {
      if (w._avoidFoodId === trappedHoney.id && (w._avoidFoodTimer || 0) > 0) {
        blacklistedTrapped = true;
      }
      if (w.memoryFoodX === null || Math.abs(w.memoryFoodX - pocket.x) >= 10) {
        clearedMemory = true;
      }
      const d = Math.abs(w.x - entX);
      if (d > maxDist.get(w.id)) maxDist.set(w.id, d);
    }
  }
  const harvestedCount = colony.food.filter(
    (f) => f.id !== trappedHoney.id && (f.carriedBy !== null || f.stored || f.y > world.getNaturalSurfaceYMM(f.x) + 10)
  ).length;
  const maxAnyDist = Math.max(...maxDist.values());
  assert.equal(blacklistedTrapped, true, 'expected workers to blacklist unreachable trapped honey');
  assert.equal(clearedMemory, true, 'expected poisoned memoryFoodX pointing at trapped honey to be cleared');
  assert.ok(maxAnyDist >= 25, `expected workers to leave entrance and explore outward (maxDist >= 25), got ${maxAnyDist.toFixed(1)}`);
  assert.ok(
    harvestedCount > 0 || colony.food.length < initialFoodCount || leftSeed.carriedBy !== null || rightSeed.carriedBy !== null || colony.ants.some((a) => a.carrying !== CARRY.NONE),
    `expected workers to reach and harvest reachable surface seeds (harvested=${harvestedCount})`
  );
});
