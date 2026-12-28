import test from 'node:test';
import assert from 'node:assert/strict';
import { WORLD, SOIL } from '../src/config.mjs';
import { Mulberry32 } from '../src/sim/prng.mjs';
import { World } from '../src/sim/world.mjs';

test('World generates virgin stratified terrain with gravel base and zero pre-dug burrows', () => {
  const rng = new Mulberry32(42);
  const world = new World();
  world.generateInitialTerrain(rng);

  // Open sky above surface
  assert.equal(world.getSoilMM(100, 10), SOIL.AIR);
  // Stratified soil below surface
  assert.equal(world.getSoilMM(40, 62), SOIL.SAND);
  assert.equal(world.getSoilMM(40, 118), SOIL.LOAM);
  assert.equal(world.getSoilMM(40, 175), SOIL.CLAY);
  assert.equal(world.getSoilMM(40, 205), SOIL.GRAVEL);

  // Virgin unbroken soil: no chambers, no subterranean air cells, single surface root node
  assert.equal(world.chambers.length, 0);
  assert.equal(world.getSubterraneanOpenCells(), 0);
  assert.equal(world.shaftNodes.length, 1);
  assert.equal(world.shaftNodes[0].id, 'surface_entry');
  assert.equal(world.isSolidMM(world.entranceX, world.getNaturalSurfaceYMM(world.entranceX) + 5), true);
  assert.ok(world.getAverageNestMoisture() > 0.3 && world.getAverageNestMoisture() < 0.8);
});

test('excavatePellet returns remaining count & soilVariant, excavateChamberPellet carves incrementally', () => {
  const rng = new Mulberry32(101);
  const world = new World();
  world.generateInitialTerrain(rng);

  // Pick a solid loam coordinate
  const x = 60;
  const y = 115;
  assert.equal(world.getSoilMM(x, y), SOIL.LOAM);
  const pellet = world.excavatePellet(x, y, 6.2, 8);
  assert.ok(pellet && pellet.count === 8, 'should excavate up to maxTake cells');
  assert.ok(pellet.variant >= 64 && pellet.variant <= 127, 'loam variant should fall in 64..127');
  assert.ok(pellet.remaining > 0, 'full-width cross section should still have remaining cells');

  const dirty = world.flushDirtyCells();
  assert.ok(dirty && dirty.length === pellet.count * 3);

  const beforeSurf = world.getSurfaceYMM(90);
  const placed = world.depositSpoilGrain(90, pellet.variant);
  assert.ok(placed >= 1);
  const afterSurf = world.getSurfaceYMM(90);
  assert.ok(afterSurf <= beforeSurf, 'depositing spoil should raise surface (smaller y) or settle along slope');

  // Grain-by-grain chamber excavation
  const c1 = world.excavateChamberPellet(230, 118, 12, 5.2, 9);
  assert.ok(c1 && c1.count === 9 && c1.remaining > 100);
});

test('Moisture rises when watered and pheromones decay over time', () => {
  const rng = new Mulberry32(7);
  const world = new World();
  world.generateInitialTerrain(rng);

  const x = 220;
  const y = world.getSurfaceYMM(x) + 4;
  const before = world.getMoistureMM(x, y);
  world.addWater(x, 0.9);
  const after = world.getMoistureMM(x, y);
  assert.ok(after > before + 0.15, `expected moisture jump, got ${before} -> ${after}`);

  world.depositPheromone('trail', 161, 45, 0.9);
  const p0 = world.getPheromone('trail', 161, 45);
  assert.ok(p0 > 0.7, `expected trail peak > 0.7, got ${p0}`);
  for (let i = 0; i < 60; i++) {
    world.stepEnvironment(10, 22);
  }
  const p1 = world.getPheromone('trail', 161, 45);
  assert.ok(p1 < p0 * 0.45, `expected trail pheromone to decay significantly (${p0} -> ${p1})`);
});

test('World binary serialization round-trips losslessly', () => {
  const rng = new Mulberry32(2026);
  const world = new World();
  world.generateInitialTerrain(rng);
  world.excavatePellet(50, 80, 3.0, 8);
  world.depositSpoilGrain(210, 95);
  world.depositPheromone('trail', 140, 44, 0.77);

  const bin = world.serializeBinary();
  const meta = world.getMetadata();

  const restored = new World();
  restored.deserializeBinary(bin);
  restored.setMetadata(meta);

  assert.equal(restored.soilType.length, WORLD.GRID_W * WORLD.GRID_H);
  assert.deepEqual(Buffer.from(restored.soilType), Buffer.from(world.soilType));
  assert.deepEqual(Buffer.from(restored.soilVariant), Buffer.from(world.soilVariant));
  assert.deepEqual(Buffer.from(restored.moisture.buffer), Buffer.from(world.moisture.buffer));
  assert.deepEqual(Buffer.from(restored.pheromoneTrail.buffer), Buffer.from(world.pheromoneTrail.buffer));
  assert.equal(restored.chambers.length, world.chambers.length);
  assert.equal(restored.entranceX, world.entranceX);
});

test('depositSpoilGrain never plugs open shaft and purgeUndergroundSpoil clears mid-shaft spoil', () => {
  const rng = new Mulberry32(99);
  const world = new World();
  world.generateInitialTerrain(rng);

  // Carve an open vertical entrance shaft beneath entranceX
  const entX = world.entranceX;
  const entY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, entY - 0.5, entX, entY + 34, 3.8, rng, true);
  world.recomputeSurfaceProfile();

  // Attempt to drop spoil directly over & around the shaft mouth
  for (let dx = -12; dx <= 12; dx += 0.5) {
    world.depositSpoilGrain(entX + dx, 32);
  }

  let undergroundSpoil = 0;
  for (let gy = 0; gy < WORLD.GRID_H; gy++) {
    const yMM = gy / WORLD.CELLS_PER_MM;
    for (let gx = 0; gx < WORLD.GRID_W; gx++) {
      if (world.soilType[gy * WORLD.GRID_W + gx] !== SOIL.SPOIL) continue;
      const xMM = gx / WORLD.CELLS_PER_MM;
      if (yMM > world.getNaturalSurfaceYMM(xMM) + 1.5 || Math.abs(xMM - entX) < 5.5) {
        undergroundSpoil++;
      }
    }
  }
  assert.equal(undergroundSpoil, 0, `expected 0 underground/shaft spoil cells, got ${undergroundSpoil}`);

  // Inject floating mid-shaft spoil cells and verify purgeUndergroundSpoil removes them
  const gxMid = world.mmToCellX(entX);
  const gyMid = world.mmToCellY(entY + 14);
  world._setCell(gxMid, gyMid, SOIL.SPOIL, 24, false);
  world._setCell(gxMid + 1, gyMid, SOIL.SPOIL, 24, false);
  const removed = world.purgeUndergroundSpoil(false);
  assert.equal(removed, 2);
  assert.equal(world.getSoilMM(entX, entY + 14), SOIL.AIR);
});

test('waterDish evaporates gradually over days and persists in metadata', () => {
  const rng = new Mulberry32(314);
  const world = new World();
  world.generateInitialTerrain(rng);

  const initialLevel = world.waterDish.level;
  assert.ok(initialLevel > 0.5 && initialLevel <= 1.0);

  // Advance 24 hours at 22°C
  for (let i = 0; i < 24; i++) {
    world.stepEnvironment(3600, 22);
  }
  assert.ok(world.waterDish.level < initialLevel - 0.15, `expected dish level drop, ${initialLevel} -> ${world.waterDish.level}`);
  assert.ok(world.waterDish.level > 0, 'dish should last multiple days before emptying');

  const meta = world.getMetadata();
  const restored = new World();
  restored.setMetadata(meta);
  assert.equal(restored.waterDish.x, world.waterDish.x);
  assert.equal(restored.waterDish.level, world.waterDish.level);
});

test('getWalkSurfaceYMM returns flat dish rim height matching getWaterDishRimYMM across dish width', () => {
  const rng = new Mulberry32(424);
  const world = new World();
  world.generateInitialTerrain(rng);

  // Force a sloped sand contour beneath the water dish
  const dish = world.waterDish;
  const startGx = world.mmToCellX(dish.x - dish.widthMM * 0.6);
  const endGx = world.mmToCellX(dish.x + dish.widthMM * 0.6);
  for (let gx = startGx; gx <= endGx; gx++) {
    const slopeOffset = Math.round(((gx - startGx) / Math.max(1, endGx - startGx)) * 4);
    const targetTopGy = 90 + slopeOffset;
    for (let gy = 0; gy < WORLD.GRID_H; gy++) {
      if (gy < targetTopGy) world._setCell(gx, gy, SOIL.AIR, 0, false);
      else if (world.soilType[gy * WORLD.GRID_W + gx] === SOIL.AIR) world._setCell(gx, gy, SOIL.SAND, 20, false);
    }
    world.recomputeSurfaceColumn(gx);
  }

  const expectedRim = world.getWaterDishRimYMM();
  assert.ok(Number.isFinite(expectedRim));
  for (let dx = -dish.widthMM * 0.45; dx <= dish.widthMM * 0.45; dx += 1.0) {
    assert.equal(
      world.getWalkSurfaceYMM(dish.x + dx),
      expectedRim,
      `expected flat rim height at dx=${dx}`
    );
  }
});

test('findFloorYMM, findSideWallXMM, hasClearLine, findAirPath, and repairNavigationNodes handle stone obstacles', () => {
  const rng = new Mulberry32(515);
  const world = new World();
  world.generateInitialTerrain(rng);

  // Carve an open horizontal loop around a solid stone block in the middle (strictly right of entranceX)
  const cx = Math.round(world.entranceX) + 28;
  const cy = 110;
  // Clear any random pre-existing stone along the test fixture access corridor before carving
  const natEntY = world.getNaturalSurfaceYMM(world.entranceX);
  for (let gy = world.mmToCellY(natEntY); gy <= world.mmToCellY(112); gy++) {
    for (let gx = world.mmToCellX(world.entranceX - 5); gx <= world.mmToCellX(world.entranceX + 5); gx++) {
      if (world.soilType[gy * WORLD.GRID_W + gx] === SOIL.STONE) world._setCell(gx, gy, SOIL.LOAM, 80, false);
    }
  }
  const minCorridorX = world.entranceX - 4;
  const maxCorridorX = cx - 8;
  for (let gy = world.mmToCellY(104); gy <= world.mmToCellY(112); gy++) {
    for (let gx = world.mmToCellX(minCorridorX); gx <= world.mmToCellX(maxCorridorX); gx++) {
      if (world.soilType[gy * WORLD.GRID_W + gx] === SOIL.STONE) world._setCell(gx, gy, SOIL.LOAM, 80, false);
    }
  }
  // Carve an open air access shaft connecting surface_entry to open_left
  world._carveTunnelSegment(world.entranceX, natEntY - 0.5, world.entranceX, 108, 4.0, rng, false);
  world._carveTunnelSegment(world.entranceX, 108, cx - 12, 108, 4.0, rng, false);
  world.carveChamber('living', cx, cy, 22, 16, false);
  // Insert a solid stone pillar spanning (cx-4..cx+4, 102..114) AFTER corridor clearing/carving
  for (let gy = world.mmToCellY(102); gy <= world.mmToCellY(114); gy++) {
    for (let gx = world.mmToCellX(cx - 4); gx <= world.mmToCellX(cx + 4); gx++) {
      world._setCell(gx, gy, SOIL.STONE, 100, false);
    }
  }
  world.recomputeSurfaceProfile();

  const floorY = world.findFloorYMM(cx - 14, 108, 22);
  assert.ok(floorY !== null && floorY > 114 && floorY < 126, `unexpected floorY=${floorY}`);
  const rightWall = world.findSideWallXMM(cx - 10, 108, 1, 10);
  assert.ok(rightWall !== null && rightWall >= cx - 4.5 && rightWall <= cx - 3.5, `unexpected rightWall=${rightWall}`);

  // Direct line crosses stone pillar
  assert.equal(world.hasClearLine(cx - 12, 108, cx + 12, 108), false);
  const path = world.findAirPath(cx - 12, 108, cx + 12, 108);
  assert.ok(Array.isArray(path) && path.length >= 2, 'expected A* detour path around stone pillar');
  let prev = { x: cx - 12, y: 108 };
  for (const pt of path) {
    assert.equal(world.hasClearLine(prev.x, prev.y, pt.x, pt.y), true, `detour segment blocked: ${JSON.stringify(prev)} -> ${JSON.stringify(pt)}`);
    prev = pt;
  }

  // Repair removes solid-rock nodes and re-parents blocked children to air-connected nodes
  world.shaftNodes = [
    { id: 'surface_entry', x: world.entranceX, y: world.getNaturalSurfaceYMM(world.entranceX) - 0.8, parentId: null },
    { id: 'shaft_bend', x: world.entranceX, y: 108, parentId: 'surface_entry' },
    { id: 'open_left', x: cx - 12, y: 108, parentId: 'shaft_bend' },
    { id: 'rock_mid', x: cx, y: 108, parentId: 'open_left' },
    { id: 'open_bot', x: cx, y: 118, parentId: 'rock_mid' },
  ];
  world.repairNavigationNodes();
  assert.equal(world.shaftNodes.some((n) => n.id === 'rock_mid'), false, 'rock node should be purged');
  const openBot = world.shaftNodes.find((n) => n.id === 'open_bot');
  assert.ok(openBot, 'open node below rock should survive');
  assert.equal(openBot.parentId, 'open_left', `open_bot should re-parent across open air to open_left, got ${openBot.parentId}`);
});

test('Volatile alarm pheromone (4-methyl-3-heptanone) fades rapidly while home pheromone persists', () => {
  const rng = new Mulberry32(626);
  const world = new World();
  world.generateInitialTerrain(rng);

  world.depositPheromone('alarm', 160, 80, 0.9);
  world.depositPheromone('home', 160, 80, 0.9);
  const sumField = (arr) => arr.reduce((s, v) => s + v, 0);
  const a0 = sumField(world.pheromoneAlarm);
  const h0 = sumField(world.pheromoneHome);

  for (let i = 0; i < 40; i++) {
    world.stepEnvironment(1, 22);
  }
  const a1 = sumField(world.pheromoneAlarm);
  const h1 = sumField(world.pheromoneHome);

  assert.ok(a1 < a0 * 0.25, `expected volatile alarm pheromone <25% total mass after 40s, got ${a0} -> ${a1}`);
  assert.ok(h1 > h0 * 0.90, `expected home pheromone total mass to persist after 40s, got ${h0} -> ${h1}`);
});

test('getSoilDigFactor ranks cohesive moist sand faster than dense clay and dry loose sand', () => {
  const rng = new Mulberry32(737);
  const world = new World();
  world.generateInitialTerrain(rng);

  const sandX = 40;
  const sandY = 62;
  const clayX = 40;
  const clayY = 175;
  assert.equal(world.getSoilMM(sandX, sandY), SOIL.SAND);
  assert.equal(world.getSoilMM(clayX, clayY), SOIL.CLAY);

  world.moisture.fill(0.50);
  const moistSand = world.getSoilDigFactor(sandX, sandY);
  const moistClay = world.getSoilDigFactor(clayX, clayY);

  world.moisture.fill(0.10);
  const drySand = world.getSoilDigFactor(sandX, sandY);

  assert.ok(moistSand < drySand, `expected moist sand (${moistSand}) faster than dry loose sand (${drySand})`);
  assert.ok(moistSand < moistClay, `expected moist sand (${moistSand}) faster than dense clay (${moistClay})`);
});

test('hasClearCorridor rejects narrow soil-island pinches and findAirPath routes around islands via centerline', () => {
  const rng = new Mulberry32(848);
  const world = new World();
  world.generateInitialTerrain(rng);

  // Carve a wide horizontal chamber and place a 3x4 mm loam island right near the center
  const cx = 160;
  const cy = 110;
  for (let gy = world.mmToCellY(cy - 12); gy <= world.mmToCellY(cy + 12); gy++) {
    for (let gx = world.mmToCellX(cx - 20); gx <= world.mmToCellX(cx + 20); gx++) {
      world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
  }
  for (let gy = world.mmToCellY(cy - 2); gy <= world.mmToCellY(cy + 2); gy++) {
    for (let gx = world.mmToCellX(cx - 1.5); gx <= world.mmToCellX(cx + 1.5); gx++) {
      world._setCell(gx, gy, SOIL.LOAM, 80, false);
    }
  }

  // A zero-width ray grazing 0.5 mm above the island passes hasClearLine, but fails body-width hasClearCorridor
  const grazeY = cy - 2.5;
  assert.equal(world.hasClearLine(cx - 12, grazeY, cx + 12, grazeY), true);
  assert.equal(world.hasClearCorridor(cx - 12, grazeY, cx + 12, grazeY, 1.0), false);

  // Centerline-biased A* should navigate cleanly around the island with clear segments
  const path = world.findAirPath(cx - 12, cy, cx + 12, cy, 28, 4500, 1.0);
  assert.ok(Array.isArray(path) && path.length >= 2, 'expected multi-segment detour around loam island');
  let prev = { x: cx - 12, y: cy };
  for (const pt of path) {
    assert.equal(world.hasClearLine(prev.x, prev.y, pt.x, pt.y), true, `detour segment hits island: ${JSON.stringify(prev)} -> ${JSON.stringify(pt)}`);
    prev = pt;
  }
  // Ensure at least one waypoint clears the island vertically with comfortable margin
  assert.ok(path.some((pt) => Math.abs(pt.y - cy) >= 3.5), `expected detour to swing clear of island, got ${JSON.stringify(path)}`);
});

test('settleDetachedSoilGrains drops tiny crumbs, preserves cohesive soil sections, and settles overhanging spoil stacks', () => {
  const rng = new Mulberry32(959);
  const world = new World();
  world.generateInitialTerrain(rng);

  // Carve an open cavity
  const cx = 120;
  const cy = 96;
  for (let gy = world.mmToCellY(cy - 12); gy <= world.mmToCellY(cy + 12); gy++) {
    for (let gx = world.mmToCellX(cx - 24); gx <= world.mmToCellX(cx + 24); gx++) {
      world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
  }

  // 1. Tiny 6-cell detached sand crumb (should fall to floor)
  const crumbGx = world.mmToCellX(cx - 10);
  const crumbGy = world.mmToCellY(cy - 2);
  for (let dy = 0; dy < 2; dy++) {
    for (let dx = 0; dx < 3; dx++) {
      world._setCell(crumbGx + dx, crumbGy + dy, SOIL.SAND, 24, false);
    }
  }

  // 2. Larger 30-cell cohesive loam section (should remain suspended by cohesion)
  const loamGx = world.mmToCellX(cx + 6);
  const loamGy = world.mmToCellY(cy - 2);
  for (let dy = 0; dy < 5; dy++) {
    for (let dx = 0; dx < 6; dx++) {
      world._setCell(loamGx + dx, loamGy + dy, SOIL.LOAM, 80, false);
    }
  }

  // 3. Small detached STONE pebble (4 cells, should stay in place)
  const stoneGx = world.mmToCellX(cx - 2);
  const stoneGy = world.mmToCellY(cy - 2);
  for (let dy = 0; dy < 2; dy++) {
    for (let dx = 0; dx < 2; dx++) {
      world._setCell(stoneGx + dx, stoneGy + dy, SOIL.STONE, 120, false);
    }
  }

  const settled = world.settleDetachedSoilGrains(true);
  assert.equal(settled, 6, `expected 6 detached sand cells to settle, got ${settled}`);
  for (let dy = 0; dy < 2; dy++) {
    for (let dx = 0; dx < 3; dx++) {
      assert.equal(world.soilType[(crumbGy + dy) * WORLD.GRID_W + (crumbGx + dx)], SOIL.AIR, 'floating sand crumb should leave mid-air');
    }
  }
  assert.equal(world.soilType[loamGy * WORLD.GRID_W + loamGx], SOIL.LOAM, '30-cell cohesive loam section should stay in place');
  assert.equal(world.soilType[stoneGy * WORLD.GRID_W + stoneGx], SOIL.STONE, 'detached stone should stay in place');

  // 4. Multi-cell overhanging surface spoil stack drops down onto surface sand
  const spGx = world.mmToCellX(240);
  const natGy = Math.floor(world.getNaturalSurfaceYMM(240) * WORLD.CELLS_PER_MM);
  for (let gy = natGy - 6; gy <= natGy - 3; gy++) {
    world._setCell(spGx, gy, SOIL.SPOIL, 24, false);
  }
  for (let gy = natGy - 2; gy < natGy; gy++) {
    world._setCell(spGx, gy, SOIL.AIR, 0, false);
  }
  world.recomputeSurfaceColumn(spGx);
  world._stepLooseSpoilSettling();
  assert.equal(world.soilType[(natGy - 6) * WORLD.GRID_W + spGx], SOIL.AIR, 'overhanging spoil top should drop');
  assert.equal(world.soilType[(natGy - 1) * WORLD.GRID_W + spGx], SOIL.SPOIL, 'overhanging spoil should land on surface');
});

test('isAreaClearOfTunnels ignores incoming tunnel corridor with approachAngle and enforces chamber separation', () => {
  const rng = new Mulberry32(909);
  const world = new World();
  world.generateInitialTerrain(rng);

  // Normalize test region to clean loam so random stones do not skew assertions
  for (let gy = world.mmToCellY(85); gy <= world.mmToCellY(140); gy++) {
    for (let gx = world.mmToCellX(150); gx <= world.mmToCellX(245); gx++) {
      world._setCell(gx, gy, SOIL.LOAM, 80, false);
    }
  }
  world._carveTunnelSegment(160, 110, 200, 110, 4.0, rng, false);

  assert.equal(world.isAreaClearOfTunnels(200, 110, 11.0, 191, 110), false, 'without approachAngle, own tunnel air rejects area');
  assert.equal(world.isAreaClearOfTunnels(200, 110, 11.0, 191, 110, 0), true, 'with approachAngle, own incoming shaft should be ignored');

  // Air pocket ahead of the tip (> 5.8 mm) must reject
  for (let gy = world.mmToCellY(108.5); gy <= world.mmToCellY(111.5); gy++) {
    for (let gx = world.mmToCellX(207.5); gx <= world.mmToCellX(210.5); gx++) {
      world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
  }
  assert.equal(world.isAreaClearOfTunnels(200, 110, 11.0, 191, 110, 0), false, 'air pocket ahead of tip must be rejected');

  // Restore ahead pocket, place side pocket (> 6.2 mm perpendicular)
  for (let gy = world.mmToCellY(108.5); gy <= world.mmToCellY(111.5); gy++) {
    for (let gx = world.mmToCellX(207.5); gx <= world.mmToCellX(210.5); gx++) {
      world._setCell(gx, gy, SOIL.LOAM, 80, false);
    }
  }
  for (let gy = world.mmToCellY(117.5); gy <= world.mmToCellY(120.5); gy++) {
    for (let gx = world.mmToCellX(198.5); gx <= world.mmToCellX(201.5); gx++) {
      world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
  }
  assert.equal(world.isAreaClearOfTunnels(200, 110, 11.0, 191, 110, 0), false, 'side air pocket must be rejected');

  // Restore side pocket and verify existing chamber separation check
  for (let gy = world.mmToCellY(117.5); gy <= world.mmToCellY(120.5); gy++) {
    for (let gx = world.mmToCellX(198.5); gx <= world.mmToCellX(201.5); gx++) {
      world._setCell(gx, gy, SOIL.LOAM, 80, false);
    }
  }
  world.chambers.push({ id: 'ch_1', type: 'royal', x: 222, y: 110, rx: 14, ry: 6, floorY: 113.5 });
  assert.equal(world.isAreaClearOfTunnels(200, 110, 11.0, 191, 110, 0), false, 'too-close existing chamber must be rejected');
});

test('getCraterSideBias widens sampled apron with excavated volume and ignores midden', () => {
  const rng = new Mulberry32(919);
  const world = new World();
  world.generateInitialTerrain(rng);
  const entX = world.entranceX;

  // Place a spoil ridge at entranceX + 34..39 (outside the default 24 mm apron)
  for (let x = entX + 34; x <= entX + 39; x += 0.5) {
    const gx = world.mmToCellX(x);
    const natGy = Math.floor(world.getNaturalSurfaceYMM(x) * WORLD.CELLS_PER_MM);
    for (let gy = natGy - 10; gy < natGy; gy++) {
      world._setCell(gx, gy, SOIL.SPOIL, 24, false);
    }
    world.recomputeSurfaceColumn(gx);
  }
  world._subterraneanOpenCells = 0;
  assert.equal(world.getCraterSideBias(), 0, 'outer ridge should be outside small-nest 24 mm apron');

  world._subterraneanOpenCells = 30000;
  assert.equal(world.getCraterSideBias(), -1, 'expanded apron should detect right outer ridge and bias left');

  // Clear ridge, place huge spoil mound right at middenX; bias should remain balanced (0)
  for (let x = entX + 34; x <= entX + 39; x += 0.5) {
    const gx = world.mmToCellX(x);
    const natGy = Math.floor(world.getNaturalSurfaceYMM(x) * WORLD.CELLS_PER_MM);
    for (let gy = natGy - 10; gy < natGy; gy++) {
      world._setCell(gx, gy, SOIL.AIR, 0, false);
    }
    world.recomputeSurfaceColumn(gx);
  }
  for (let x = world.middenX - 6; x <= world.middenX + 6; x += 0.5) {
    const gx = world.mmToCellX(x);
    const natGy = Math.floor(world.getNaturalSurfaceYMM(x) * WORLD.CELLS_PER_MM);
    for (let gy = natGy - 12; gy < natGy; gy++) {
      world._setCell(gx, gy, SOIL.SPOIL, 24, false);
    }
    world.recomputeSurfaceColumn(gx);
  }
  world._subterraneanOpenCells = 35000;
  assert.equal(world.getCraterSideBias(), 0, 'midden mound must be ignored by crater side bias');
});

test('depositSpoilGrain and relaxSpoilSlopes form low-angle rounded sand mounds without steep triangular peaks', () => {
  const countSpoil = (w) => {
    let n = 0;
    for (let i = 0; i < w.soilType.length; i++) {
      if (w.soilType[i] === SOIL.SPOIL) n++;
    }
    return n;
  };
  const measureSpoil = (w) => {
    let maxAdjStep = 0;
    let max2mmSlope = 0;
    let insideMouth = 0;
    const entX = w.entranceX;
    for (let gx = 12; gx < WORLD.GRID_W - 12; gx++) {
      const gy = w._topSolidGy(gx);
      const t = w.soilType[gy * WORLD.GRID_W + gx];
      if (t !== SOIL.SPOIL) continue;
      if (Math.abs(gx / WORLD.CELLS_PER_MM - entX) < 6.5) insideMouth++;
      if (w._isValidSpoilCol(gx + 1) && w.soilType[w._topSolidGy(gx + 1) * WORLD.GRID_W + (gx + 1)] === SOIL.SPOIL) {
        const s1 = Math.abs(w._topSolidGy(gx + 1) - gy);
        if (s1 > maxAdjStep) maxAdjStep = s1;
      }
      if (w._isValidSpoilCol(gx + 4)) {
        const s2 = Math.abs(w._topSolidGy(gx + 4) - gy) / 4;
        if (s2 > max2mmSlope) max2mmSlope = s2;
      }
    }
    return { maxAdjStep, max2mmSlope, insideMouth };
  };

  // 1. Concentrated drops form a rounded low-angle mound with zero steep cliffs
  {
    const rng = new Mulberry32(777);
    const world = new World();
    world.generateInitialTerrain(rng);
    const dropX = world.entranceX + 24;
    for (let i = 0; i < 150; i++) {
      world.depositSpoilGrain(dropX, 28);
    }
    const stats = measureSpoil(world);
    assert.equal(stats.insideMouth, 0, `expected 0 spoil cells within |x - entX| < 6.5mm, got ${stats.insideMouth}`);
    assert.ok(stats.maxAdjStep <= 1, `expected no >=2-cell vertical steps between adjacent spoil cols, got ${stats.maxAdjStep}`);
    assert.ok(
      stats.max2mmSlope <= 0.6,
      `expected max 2mm slope <= 0.60 (~31 deg), got ${stats.max2mmSlope.toFixed(2)}`
    );
  }

  // 2. Legacy steep 63-deg pyramid (including cells inside 5.5..6.5mm) relaxes cleanly & conserves volume
  {
    const rng = new Mulberry32(888);
    const world = new World();
    world.generateInitialTerrain(rng);
    const entX = world.entranceX;
    for (let dx = 5.5; dx <= 16.0; dx += 0.5) {
      const gx = world.mmToCellX(entX + dx);
      const natGy = Math.floor(world.getNaturalSurfaceYMM(entX + dx) * WORLD.CELLS_PER_MM);
      const h = Math.round(Math.min(dx - 5.0, 16.5 - dx) * 2 * WORLD.CELLS_PER_MM);
      for (let gy = natGy - h; gy < natGy; gy++) {
        if (world.soilType[gy * WORLD.GRID_W + gx] === SOIL.AIR) {
          world._setCell(gx, gy, SOIL.SPOIL, 28, false);
        }
      }
      world.recomputeSurfaceColumn(gx);
    }
    const beforeCount = countSpoil(world);
    const beforeStats = measureSpoil(world);
    assert.ok(beforeStats.insideMouth > 0, 'precondition: legacy pyramid includes cells inside 6.5mm');
    assert.ok(beforeStats.max2mmSlope > 0.6, `precondition: legacy pyramid should be steep, got ${beforeStats.max2mmSlope}`);

    world.relaxSpoilSlopes(40, false);
    const afterCount = countSpoil(world);
    const afterStats = measureSpoil(world);
    assert.equal(afterCount, beforeCount, `expected volume conservation (${beforeCount} -> ${afterCount})`);
    assert.equal(afterStats.insideMouth, 0, `expected 0 spoil cells inside |x - entX| < 6.5mm after relax, got ${afterStats.insideMouth}`);
    assert.ok(
      afterStats.max2mmSlope <= 0.6,
      `expected relaxed max 2mm slope <= 0.60 (~31 deg), got ${afterStats.max2mmSlope.toFixed(2)}`
    );
  }
});
