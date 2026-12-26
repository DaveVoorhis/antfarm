import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PersistenceManager } from '../src/persistence.mjs';
import { SimulationEngine } from '../src/sim/engine.mjs';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'antfarm-persist-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('A/B persistence alternates slots, preserves full state, and recovers from corrupted slot', async () => {
  await withTempDir(async (dir) => {
    const pm = new PersistenceManager(dir);
    const engine = new SimulationEngine({ seed: 4242 });
    engine.initNewColony(4242);
    engine.feed('seeds', 140);
    engine.step(2.5);

    const soilAtGen1 = Buffer.from(engine.world.soilType);
    const r1 = await pm.save(engine.exportSnapshot());
    assert.equal(r1.slot, 'slot-a.antfarm');
    assert.equal(r1.generation, 1);

    engine.step(4.0);
    engine.feed('water', 180);
    const r2 = await pm.save(engine.exportSnapshot());
    assert.equal(r2.slot, 'slot-b.antfarm');
    assert.equal(r2.generation, 2);

    // Corrupt slot-b (the newer slot) to simulate a mid-write power loss
    const slotBPath = path.join(dir, 'slot-b.antfarm');
    const badBuf = await fs.readFile(slotBPath);
    badBuf[badBuf.length - 12] ^= 0xff; // flip a byte inside gzipped payload
    await fs.writeFile(slotBPath, badBuf);

    // New PersistenceManager should cleanly detect checksum mismatch and fall back to slot-a (gen 1)
    const pm2 = new PersistenceManager(dir);
    const recovered = await pm2.loadLatest();
    assert.ok(recovered, 'should recover valid sibling slot');
    assert.equal(recovered.slot, 'slot-a.antfarm');
    assert.equal(recovered.generation, 1);

    const restored = new SimulationEngine();
    restored.importSnapshot(recovered.snapshot, recovered.generation);
    assert.equal(restored.colony.ants.length, engine.colony.ants.length);
    assert.deepEqual(Buffer.from(restored.world.soilType), soilAtGen1);
    assert.ok(restored.simTimeSec > 0);
  });
});

test('Concurrent save calls serialize cleanly without clobbering temp files', async () => {
  await withTempDir(async (dir) => {
    const pm = new PersistenceManager(dir);
    const engine = new SimulationEngine({ seed: 9001 });
    engine.initNewColony(9001);

    const results = await Promise.all([
      pm.save(engine.exportSnapshot()),
      pm.save(engine.exportSnapshot()),
      pm.save(engine.exportSnapshot()),
      pm.save(engine.exportSnapshot()),
    ]);

    assert.deepEqual(
      results.map((r) => r.generation),
      [1, 2, 3, 4]
    );
    const loaded = await new PersistenceManager(dir).loadLatest();
    assert.equal(loaded.generation, 4);
    assert.equal(loaded.slot, 'slot-b.antfarm');
  });
});
