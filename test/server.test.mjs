import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'antfarm-srv-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('Server runs continuously with zero browsers, streams SSE, feeds, and preserves state across restart', async () => {
  await withTempDir(async (dataDir) => {
    const app1 = createApp({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      saveIntervalSec: 60,
      timeScale: 2.0,
    });
    const url1 = await app1.start();

    try {
      // Wait briefly with ZERO browser clients connected — simulation must advance!
      await new Promise((r) => setTimeout(r, 450));

      const healthRes = await fetch(`${url1}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.viewers, 0);
      assert.ok(health.simTimeSec > 0.3, `expected background simTimeSec to advance, got ${health.simTimeSec}`);

      // Binary terrain endpoint
      const terrRes = await fetch(`${url1}/api/terrain`);
      assert.equal(terrRes.status, 200);
      const terrBuf = await terrRes.arrayBuffer();
      assert.equal(terrBuf.byteLength, 640 * 420 * 2 + 160 * 105);

      // Feed endpoint
      const feedRes = await fetch(`${url1}/api/feed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'honey', x: 145 }),
      });
      assert.equal(feedRes.status, 201);
      const feedData = await feedRes.json();
      assert.equal(feedData.ok, true);
      assert.equal(feedData.count, 1);

      // Seeds and protein return tickCount and packedItems matching created pieces
      for (const [foodType, expectedCount] of [['seeds', 6], ['protein', 3]]) {
        const res = await fetch(`${url1}/api/feed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: foodType, x: 185 }),
        });
        assert.equal(res.status, 201);
        const data = await res.json();
        assert.equal(data.ok, true);
        assert.equal(data.count, expectedCount);
        assert.equal(typeof data.tickCount, 'number');
        assert.ok(Array.isArray(data.packedItems) && data.packedItems.length === expectedCount);
        for (let i = 0; i < expectedCount; i++) {
          const item = data.items[i];
          const packed = data.packedItems[i];
          assert.equal(packed.id, item.id);
          assert.equal(packed.t, foodType);
          assert.equal(packed.m, packed.mm);
          assert.equal(packed.cb, null);
        }
      }

      // Invalid and simulation-only food types rejected cleanly
      for (const rejectedType of ['pizza', 'bread', 'chaff']) {
        const badFeed = await fetch(`${url1}/api/feed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: rejectedType, x: 145 }),
        });
        assert.equal(badFeed.status, 400, `expected ${rejectedType} to be rejected by /api/feed`);
      }

      // Reset requires confirm: true
      const badReset = await fetch(`${url1}/api/colony/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: false }),
      });
      assert.equal(badReset.status, 400);

      // Stimulus endpoint accepts valid tap/light and rejects invalid payloads
      const tapRes = await fetch(`${url1}/api/stimulus`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'tap', x: 160, y: 80 }),
      });
      assert.equal(tapRes.status, 200);
      assert.equal((await tapRes.json()).ok, true);

      const lightRes = await fetch(`${url1}/api/stimulus`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'light', mode: 'red' }),
      });
      assert.equal(lightRes.status, 200);

      const badStim = await fetch(`${url1}/api/stimulus`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'laser', x: 10 }),
      });
      assert.equal(badStim.status, 400);

      // Offline vendored Three.js assets served cleanly
      const threeRes = await fetch(`${url1}/js/vendor/three.module.js`);
      assert.equal(threeRes.status, 200);
      const threeCoreRes = await fetch(`${url1}/js/vendor/three.core.js`);
      assert.equal(threeCoreRes.status, 200);

      // SSE stream receives live updates with strictly monotonic tickCount (no duplicate frames)
      const ctrl = new AbortController();
      const sseRes = await fetch(`${url1}/api/stream`, { signal: ctrl.signal });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      let sseText = '';
      const seenTicks = [];
      const decoder = new TextDecoder();
      const deadline = Date.now() + 2000;
      while (seenTicks.length < 4 && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
        let sepIdx;
        while ((sepIdx = sseText.indexOf('\n\n')) !== -1) {
          const chunk = sseText.slice(0, sepIdx);
          sseText = sseText.slice(sepIdx + 2);
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const parsed = JSON.parse(dataLine.slice(6));
          assert.ok(Array.isArray(parsed.ants), 'SSE stream should deliver live ant frames');
          seenTicks.push(parsed.tickCount);
        }
      }
      ctrl.abort();
      assert.ok(seenTicks.length >= 3, `expected >= 3 SSE frames, got ${seenTicks.length}`);
      for (let i = 1; i < seenTicks.length; i++) {
        assert.ok(seenTicks[i] > seenTicks[i - 1], `SSE tickCount must be strictly increasing, got ${seenTicks}`);
      }

      const stateBefore = await (await fetch(`${url1}/api/state`)).json();
      const savedSimTime = stateBefore.simTimeSec;
      const savedFoodCount = stateBefore.food.length;

      // Clean stop triggers final atomic checkpoint
      await app1.stop();

      // Relaunch server from same dataDir — state must resume from checkpoint!
      const app2 = createApp({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        saveIntervalSec: 60,
        timeScale: 1.0,
      });
      const url2 = await app2.start();
      try {
        const stateAfter = await (await fetch(`${url2}/api/state`)).json();
        assert.ok(stateAfter.simTimeSec >= savedSimTime, 'simTimeSec must persist and continue forward');
        assert.equal(stateAfter.food.length, savedFoodCount, 'honey drop must persist across restart');
        assert.ok(stateAfter.saveGeneration >= 2, 'save generation should increment');
      } finally {
        await app2.stop();
      }
    } finally {
      await app1.stop().catch(() => {});
    }
  });
});
