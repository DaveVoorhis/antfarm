import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { WORLD, SOIL } from '../src/config.mjs';
import { Mulberry32 } from '../src/sim/prng.mjs';
import { World } from '../src/sim/world.mjs';
import { PersistenceManager } from '../src/persistence.mjs';
import { TunnelWallMesh } from '../public/js/tunnel-mesh.js';
import { TerrainMaps } from '../public/js/terrain-maps.js';

function createStubCanvas(w = 1280, h = 840) {
  const data = new Uint8ClampedArray(w * h * 4);
  const img = { data, width: w, height: h };
  return {
    width: w,
    height: h,
    _img: img,
    getContext() {
      return {
        createImageData(cw, ch) {
          return { data: new Uint8ClampedArray(cw * ch * 4), width: cw, height: ch };
        },
        putImageData(src, dx, dy, dirtyX = 0, dirtyY = 0, dirtyW = src.width, dirtyH = src.height) {
          for (let y = dirtyY; y < dirtyY + dirtyH; y++) {
            const srcStart = (y * src.width + dirtyX) * 4;
            const dstStart = ((dy + y) * w + dx + dirtyX) * 4;
            data.set(src.data.subarray(srcStart, srcStart + dirtyW * 4), dstStart);
          }
        },
      };
    },
  };
}

function withCanvasStub(fn) {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      if (tag === 'canvas') return createStubCanvas();
      throw new Error(`Unexpected element: ${tag}`);
    },
  };
  try {
    return fn();
  } finally {
    globalThis.document = prevDoc;
  }
}

function makeTerrainMapsFromWorld(world) {
  const tm = withCanvasStub(() => new TerrainMaps(WORLD.GRID_W, WORLD.GRID_H, WORLD.FIELD_W, WORLD.FIELD_H));
  tm.setEntranceX(world.entranceX);
  const bin = world.serializeBinary();
  const u8 = new Uint8Array(bin);
  const cellCount = WORLD.GRID_W * WORLD.GRID_H;
  const fieldCount = WORLD.FIELD_W * WORLD.FIELD_H;
  tm.soilType.set(u8.subarray(0, cellCount));
  tm.soilVariant.set(u8.subarray(cellCount, cellCount * 2));
  const f32 = new Float32Array(bin.buffer, bin.byteOffset + cellCount * 2, fieldCount);
  for (let i = 0; i < fieldCount; i++) {
    tm.moisture[i] = Math.max(0, Math.min(255, Math.round(f32[i] * 255)));
  }
  tm._recomputeSurfaceProfile();
  tm.fullRender();
  return tm;
}

function collectTriangles(tunnelMesh) {
  const tris = [];
  for (const mesh of tunnelMesh.chunks) {
    if (!mesh) continue;
    const pos = mesh.geometry.attributes.position;
    const norm = mesh.geometry.attributes.normal;
    const col = mesh.geometry.attributes.color;
    const idx = mesh.geometry.index;
    for (let i = 0; i < idx.count; i += 3) {
      const a = idx.getX(i);
      const b = idx.getX(i + 1);
      const c = idx.getX(i + 2);
      const ax = pos.getX(a), ay = pos.getY(a), az = pos.getZ(a);
      const bx = pos.getX(b), by = pos.getY(b), bz = pos.getZ(b);
      const cx = pos.getX(c), cy = pos.getY(c), cz = pos.getZ(c);
      const minX = Math.min(ax, bx, cx), maxX = Math.max(ax, bx, cx);
      const minY = Math.min(ay, by, cy), maxY = Math.max(ay, by, cy);
      const minZ = Math.min(az, bz, cz);
      const maxZ = Math.max(az, bz, cz);
      const avgNx = (norm.getX(a) + norm.getX(b) + norm.getX(c)) / 3;
      const avgNy = (norm.getY(a) + norm.getY(b) + norm.getY(c)) / 3;
      const avgLuma = (
        (col.getX(a) + col.getY(a) + col.getZ(a)) +
        (col.getX(b) + col.getY(b) + col.getZ(b)) +
        (col.getX(c) + col.getY(c) + col.getZ(c))
      ) / 9;
      tris.push({
        ax, ay, az, bx, by, bz, cx, cy, cz,
        minX, maxX, minY, maxY, minZ, maxZ,
        midX: (ax + bx + cx) / 3,
        midY: (ay + by + cy) / 3,
        midZ: (az + bz + cz) / 3,
        nx: avgNx,
        ny: avgNy,
        luma: avgLuma,
      });
    }
  }
  return tris;
}

function pointCoversXZ(tri, qx, qz) {
  const v0x = tri.cx - tri.ax, v0z = tri.cz - tri.az;
  const v1x = tri.bx - tri.ax, v1z = tri.bz - tri.az;
  const v2x = qx - tri.ax, v2z = qz - tri.az;
  const d00 = v0x * v0x + v0z * v0z;
  const d01 = v0x * v1x + v0z * v1z;
  const d11 = v1x * v1x + v1z * v1z;
  const denom = d00 * d11 - d01 * d01;
  if (Math.abs(denom) < 1e-9) return false;
  const d20 = v2x * v0x + v2z * v0z;
  const d21 = v2x * v1x + v2z * v1z;
  const u = (d11 * d20 - d01 * d21) / denom;
  const v = (d00 * d21 - d01 * d20) / denom;
  return u >= -1e-4 && v >= -1e-4 && u + v <= 1 + 1e-4;
}

function checkNoDuplicateTriangles(tris) {
  const seen = new Set();
  let dupes = 0;
  for (const t of tris) {
    const verts = [
      `${Math.round(t.ax * 200)},${Math.round(t.ay * 200)},${Math.round(t.az * 200)}`,
      `${Math.round(t.bx * 200)},${Math.round(t.by * 200)},${Math.round(t.bz * 200)}`,
      `${Math.round(t.cx * 200)},${Math.round(t.cy * 200)},${Math.round(t.cz * 200)}`,
    ].sort();
    const key = verts.join('|');
    if (seen.has(key)) dupes++;
    else seen.add(key);
  }
  return dupes;
}

function makeDummyMicroTextures() {
  return { albedoTex: null, normalTex: null, roughnessTex: null };
}

test('TunnelWallMesh leaves open burrow entrance unobstructed with continuous top sand and seamless chunks', () => {
  const rng = new Mulberry32(4242);
  const world = new World();
  world.generateInitialTerrain(rng);

  const entX = world.entranceX;
  const natY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, natY - 1.0, entX, natY + 34, 3.0, rng, false);
  // Build crater spoil mounds flanking both sides like an active colony
  for (let side of [-1, 1]) {
    for (let dx = 3.5; dx <= 15; dx += 0.5) {
      const gx = world.mmToCellX(entX + side * dx);
      const baseGy = Math.round(world.getNaturalSurfaceYMM(entX + side * dx) * 2);
      const h = Math.round(Math.min(dx - 3.0, 15.5 - dx) * 1.1);
      for (let gy = Math.max(4, baseGy - h); gy < baseGy; gy++) {
        world._setCell(gx, gy, SOIL.SPOIL, 28, false);
      }
    }
  }
  world.recomputeSurfaceProfile();

  const tm = makeTerrainMapsFromWorld(world);
  const mesh = new TunnelWallMesh(tm, makeDummyMicroTextures());
  mesh.rebuildAll();
  const tris = collectTriangles(mesh);

  const entWorldX = entX - 160;
  const entWorldY = 105 - natY;

  // 1. Open mouth interior has zero blocking triangles from above
  const blockers = tris.filter(
    (t) =>
      t.midX > entWorldX - 2.0 &&
      t.midX < entWorldX + 2.0 &&
      t.midY > entWorldY - 26 &&
      t.midY < entWorldY + 10
  );
  assert.equal(blockers.length, 0, `expected 0 blocking triangles across open entrance, found ${blockers.length}`);

  // 2. Solid ground left and right of the entrance has upward-facing top surface spanning [-5.60, +5.39]
  for (const xMM of [entX - 30, entX + 30]) {
    const wx = xMM - 160;
    const hit = tris.filter((t) => t.ny > 0.5 && pointCoversXZ(t, wx, 0));
    assert.ok(hit.length > 0, `expected upward-facing top-surface triangle at x=${xMM}mm`);
    const zMin = Math.min(...tris.filter((t) => t.ny > 0.5 && t.minX <= wx && t.maxX >= wx).map((t) => t.minZ));
    const zMax = Math.max(...tris.filter((t) => t.ny > 0.5 && t.minX <= wx && t.maxX >= wx).map((t) => t.maxZ));
    assert.ok(zMin <= -5.59 && zMax >= 5.38, `expected full cavity Z span at x=${xMM}mm, got [${zMin}, ${zMax}]`);
    assert.ok(hit[0].luma > 0.32, `expected bright open-sky top sand vertex color, got luma=${hit[0].luma}`);
  }

  // 3. Left and right vertical shaft walls descend continuously with inward-facing normals
  const leftWall = tris.filter(
    (t) => t.midX < entWorldX - 1.5 && t.midX > entWorldX - 4.5 && t.midY < entWorldY - 2 && t.midY > entWorldY - 20
  );
  const rightWall = tris.filter(
    (t) => t.midX > entWorldX + 1.5 && t.midX < entWorldX + 4.5 && t.midY < entWorldY - 2 && t.midY > entWorldY - 20
  );
  assert.ok(leftWall.length > 0 && leftWall.every((t) => t.nx > 0.5), 'left shaft wall must face right (+X) into air');
  assert.ok(rightWall.length > 0 && rightWall.every((t) => t.nx < -0.5), 'right shaft wall must face left (-X) into air');

  // 4. Zero duplicate triangles across chunk seams & full edge coverage with no sky-wall artifacts
  assert.equal(checkNoDuplicateTriangles(tris), 0, 'expected 0 duplicate triangles across chunk boundaries');
  const minXAll = Math.min(...tris.map((t) => t.minX));
  const maxXAll = Math.max(...tris.map((t) => t.maxX));
  assert.ok(minXAll <= -159.99, `expected left edge coverage to -160, got ${minXAll}`);
  assert.ok(maxXAll >= 159.99, `expected right edge coverage to +160, got ${maxXAll}`);

  const leftSkyWalls = tris.filter((t) => t.minX < -159.5 && t.midY > (105 - world.getNaturalSurfaceYMM(0)) + 2.0);
  const rightSkyWalls = tris.filter((t) => t.maxX > 159.5 && t.midY > (105 - world.getNaturalSurfaceYMM(319)) + 2.0);
  assert.equal(leftSkyWalls.length, 0, 'expected no fake vertical sky wall on left rail');
  assert.equal(rightSkyWalls.length, 0, 'expected no fake vertical sky wall on right rail');

  mesh.dispose();
});

test('TunnelWallMesh matches virgin unbroken soil across full width with zero holes', () => {
  const rng = new Mulberry32(77);
  const world = new World();
  world.generateInitialTerrain(rng);

  const tm = makeTerrainMapsFromWorld(world);
  const mesh = new TunnelWallMesh(tm, makeDummyMicroTextures());
  mesh.rebuildAll();
  const tris = collectTriangles(mesh);

  assert.equal(checkNoDuplicateTriangles(tris), 0);
  for (let xMM = 1; xMM <= 319; xMM += 4) {
    const wx = xMM - 160;
    const hit = tris.some((t) => t.ny > 0.5 && pointCoversXZ(t, wx, 0.25));
    assert.ok(hit, `expected continuous top sand coverage at x=${xMM}mm`);
  }
  mesh.dispose();
});

test('TunnelWallMesh updateDirtyRange opens entrance identically to rebuildAll', () => {
  const rng = new Mulberry32(123);
  const world = new World();
  world.generateInitialTerrain(rng);

  const tm = makeTerrainMapsFromWorld(world);
  const incMesh = new TunnelWallMesh(tm, makeDummyMicroTextures());
  incMesh.rebuildAll();

  const entX = world.entranceX;
  const natY = world.getNaturalSurfaceYMM(entX);
  world._carveTunnelSegment(entX, natY - 1.0, entX, natY + 26, 3.0, rng, true);
  const flatDiffs = world.flushDirtyCells();
  const dirtyRange = withCanvasStub(() => tm.updateDirtyCells(flatDiffs));
  incMesh.updateDirtyRange(dirtyRange);

  const fullMesh = new TunnelWallMesh(tm, makeDummyMicroTextures());
  fullMesh.rebuildAll();

  const incTris = collectTriangles(incMesh);
  const fullTris = collectTriangles(fullMesh);

  const entWorldX = entX - 160;
  const entWorldY = 105 - natY;
  const incBlockers = incTris.filter(
    (t) =>
      t.midX > entWorldX - 2.0 &&
      t.midX < entWorldX + 2.0 &&
      t.midY > entWorldY - 20 &&
      t.midY < entWorldY + 6
  );
  assert.equal(incBlockers.length, 0, 'incremental updateDirtyRange must leave zero blocking triangles in entrance');
  assert.equal(incTris.length, fullTris.length, 'incremental rebuild triangle count must match full rebuildAll');
  assert.equal(checkNoDuplicateTriangles(incTris), 0);

  incMesh.dispose();
  fullMesh.dispose();
});

test('TerrainMaps bridges exact entrance lips with smooth back-wall alpha horizon and no black rim halo', () => {
  const rng = new Mulberry32(999);
  const world = new World();
  world.generateInitialTerrain(rng);

  const entX = world.entranceX;
  const entGx = Math.round(entX * 2);
  const natY = world.getNaturalSurfaceYMM(entX);
  // Carve asymmetric spoil mounds: higher right lip, lower left lip
  for (let gx = entGx - 16; gx <= entGx - 6; gx++) {
    const baseGy = Math.round(world.getNaturalSurfaceYMM(gx / 2) * 2);
    for (let gy = baseGy - 2; gy < baseGy; gy++) world._setCell(gx, gy, SOIL.SPOIL, 24, false);
  }
  for (let gx = entGx + 6; gx <= entGx + 16; gx++) {
    const baseGy = Math.round(world.getNaturalSurfaceYMM(gx / 2) * 2);
    for (let gy = baseGy - 8; gy < baseGy; gy++) world._setCell(gx, gy, SOIL.SPOIL, 24, false);
  }
  world._carveTunnelSegment(entX, natY - 1.0, entX, natY + 30, 3.0, rng, false);
  world.recomputeSurfaceProfile();

  const tm = makeTerrainMapsFromWorld(world);

  // Outside mouth: openMouthDip === 0
  assert.equal(tm.openMouthDip[entGx - 20], 0);
  assert.equal(tm.openMouthDip[entGx + 20], 0);
  // Inside mouth center: openMouthDip > 0 and surfaceGy never above natural lip ceiling
  assert.ok(tm.openMouthDip[entGx] > 0.3, `expected positive openMouthDip at center, got ${tm.openMouthDip[entGx]}`);
  const midLip = tm.surfaceGy[entGx];
  const natGy = Math.round(natY * 2);
  assert.ok(Math.abs(midLip - natGy) <= 2, `expected bridged surfaceGy near natural lip (${natGy}), got ${midLip}`);

  // Verify smooth alpha transition & non-black RGB on semi-transparent back-wall horizon pixels
  const ba = tm._baImg.data;
  const texW = tm.backAlbedoCanvas.width;
  const px = entGx * 2;
  let sawZero = false;
  let sawMid = false;
  let sawFull = false;
  for (let py = (midLip - 4) * 2; py <= (midLip + 6) * 2; py++) {
    const o = (py * texW + px) * 4;
    const a = ba[o + 3];
    if (a === 0) sawZero = true;
    else if (a === 255) sawFull = true;
    else {
      sawMid = true;
      assert.ok(ba[o] + ba[o + 1] + ba[o + 2] > 60, `semi-transparent rim pixel at py=${py} must not have black RGB`);
    }
  }
  assert.ok(sawZero && sawFull, `expected back-wall alpha transition from 0 to 255 (zero=${sawZero}, mid=${sawMid}, full=${sawFull})`);
});

test('Real saved checkpoint (read-only) has unobstructed burrow entrance in TunnelWallMesh', async () => {
  try {
    await fs.access('./data/slot-a.antfarm');
  } catch {
    return;
  }
  const pm = new PersistenceManager('./data');
  const latest = await pm.loadLatest();
  if (!latest) return;

  const world = new World();
  world.deserializeBinary(latest.snapshot.worldBinary);
  world.setMetadata(latest.snapshot.meta.worldMeta);

  const tm = makeTerrainMapsFromWorld(world);
  const mesh = new TunnelWallMesh(tm, makeDummyMicroTextures());
  mesh.rebuildAll();
  const tris = collectTriangles(mesh);

  const entWorldX = world.entranceX - 160;
  const entWorldY = 105 - world.getNaturalSurfaceYMM(world.entranceX);
  const lips = world.getEntranceLipsMM();
  const leftOpenX = (lips.leftLipX ?? world.entranceX - 2.5) - 160 + 0.5;
  const rightOpenX = (lips.rightLipX ?? world.entranceX + 2.5) - 160 - 0.5;
  const blockers = tris.filter(
    (t) =>
      t.midX > leftOpenX &&
      t.midX < rightOpenX &&
      t.midY > entWorldY - 8 &&
      t.midY < entWorldY + 10
  );
  assert.equal(blockers.length, 0, `expected 0 blocking triangles in saved colony entrance mouth, found ${blockers.length}`);
  // Also confirm zero cap/roof triangles (ny > 0.5) span the mouth anywhere in the upper 26mm of the shaft
  const roofBlockers = tris.filter(
    (t) =>
      t.ny > 0.5 &&
      t.midX > entWorldX - 1.0 &&
      t.midX < entWorldX + 2.0 &&
      t.midY > entWorldY - 26 &&
      t.midY < entWorldY + 10
  );
  assert.equal(roofBlockers.length, 0, `expected 0 roof/cap triangles in saved colony shaft, found ${roofBlockers.length}`);
  assert.equal(checkNoDuplicateTriangles(tris), 0, 'expected 0 duplicate triangles in saved colony mesh');
  mesh.dispose();
});
