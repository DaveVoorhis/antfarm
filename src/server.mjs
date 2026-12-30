import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const gzipAsync = promisify(zlib.gzip);
import { FOOD_TYPE, SIM_DEFAULTS, WORLD, parseConfig } from './config.mjs';
import { SimulationEngine } from './sim/engine.mjs';
import { PersistenceManager } from './persistence.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});

const VALID_FOOD_TYPES = new Set([
  FOOD_TYPE.SEEDS,
  FOOD_TYPE.PROTEIN,
  FOOD_TYPE.HONEY,
  FOOD_TYPE.WATER,
]);
const VALID_LIGHT_MODES = new Set(['auto', 'on', 'red', 'off']);
const staticGzipCache = new Map();
const MAX_STATIC_GZIP_CACHE = 64;

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createApp(options = {}) {
  const config = {
    host: options.host ?? '0.0.0.0',
    port: options.port ?? 3000,
    dataDir: path.resolve(options.dataDir ?? './data'),
    saveIntervalSec: options.saveIntervalSec ?? 30,
    timeScale: options.timeScale ?? 1.0,
    reset: Boolean(options.reset),
    autoTick: options.autoTick !== false,
  };

  const persistence = new PersistenceManager(config.dataDir);
  const engine = new SimulationEngine({ timeScale: config.timeScale });

  /** @type {Set<{res: {destroyed: boolean, writableEnded: boolean, write: (chunk: string) => boolean, end: () => void}, lastTerrainVersion: number, lastEventId: number}>} */
  const sseClients = new Set();
  let tickTimer = null;
  let streamTimer = null;
  let saveTimer = null;
  let keepaliveTimer = null;
  let debouncedSaveTimer = null;
  let lastTickWallMs = Date.now();
  let lastBroadcastTick = -1;
  let started = false;
  let stopping = false;

  async function saveCheckpointNow() {
    const snap = engine.exportSnapshot();
    const res = await persistence.save(snap);
    engine.lastSavedWallMs = res.savedAtWallMs;
    engine.saveGeneration = res.generation;
    engine._dirtySinceSave = false;
    return res;
  }

  function scheduleImmediateSave(delayMs = 400) {
    if (debouncedSaveTimer) clearTimeout(debouncedSaveTimer);
    debouncedSaveTimer = setTimeout(() => {
      debouncedSaveTimer = null;
      if (stopping) return;
      saveCheckpointNow().catch((err) => {
        console.error('[server] Immediate checkpoint failed:', err.message);
      });
    }, delayMs);
  }

  function broadcastTick(force = false) {
    if (sseClients.size === 0) return;
    if (!force && engine.tickCount === lastBroadcastTick) return;
    lastBroadcastTick = engine.tickCount;

    const viewerCount = sseClients.size;
    // Share entity serialization once per tick across all connected clients
    const fullBase = engine.getClientTickPayload(engine.terrainVersion, viewerCount, false);
    const packVers = engine.getPackVersions();
    const events = engine.colony.events;
    const latestTerrainVersion = engine.terrainVersion;

    let fullBaseMsg = null;
    let deltaBaseObj = null;
    let deltaBaseMsg = null;

    for (const client of sseClients) {
      if (client.res.destroyed || client.res.writableEnded) {
        sseClients.delete(client);
        continue;
      }

      const diffInfo = engine.getTerrainDiffsSince(client.lastTerrainVersion);
      const newEvents = events.filter((e) => e.id > client.lastEventId);
      const hasDiffs = diffInfo.resync || diffInfo.diffs.length > 0;
      const hasEvents = newEvents.length > 0;

      let msg;
      if (client.delta) {
        const needFood = !client.sentInitial || client.lastFoodVer !== packVers.food;
        const needBrood = !client.sentInitial || client.lastBroodVer !== packVers.brood;
        const needCorpses = !client.sentInitial || client.lastCorpsesVer !== packVers.corpses;
        const needChambers = !client.sentInitial || client.lastChambersVer !== packVers.chambers;

        if (!hasDiffs && !hasEvents && !needFood && !needBrood && !needCorpses && !needChambers) {
          if (deltaBaseMsg === null) {
            if (deltaBaseObj === null) {
              deltaBaseObj = {
                t: fullBase.t,
                simTimeSec: fullBase.simTimeSec,
                tickCount: fullBase.tickCount,
                terrainVersion: latestTerrainVersion,
                resyncTerrain: false,
                viewerCount: fullBase.viewerCount,
                env: fullBase.env,
                lastSavedWallMs: fullBase.lastSavedWallMs,
                saveGeneration: fullBase.saveGeneration,
                summary: fullBase.summary,
                ants: fullBase.ants,
                waterDish: fullBase.waterDish,
              };
            }
            deltaBaseMsg = `data: ${JSON.stringify(deltaBaseObj)}\n\n`;
          }
          msg = deltaBaseMsg;
        } else {
          if (deltaBaseObj === null) {
            deltaBaseObj = {
              t: fullBase.t,
              simTimeSec: fullBase.simTimeSec,
              tickCount: fullBase.tickCount,
              terrainVersion: latestTerrainVersion,
              resyncTerrain: false,
              viewerCount: fullBase.viewerCount,
              env: fullBase.env,
              lastSavedWallMs: fullBase.lastSavedWallMs,
              saveGeneration: fullBase.saveGeneration,
              summary: fullBase.summary,
              ants: fullBase.ants,
              waterDish: fullBase.waterDish,
            };
          }
          const payload = {
            ...deltaBaseObj,
            resyncTerrain: diffInfo.resync,
            diffs: diffInfo.diffs.length > 0 ? diffInfo.diffs : undefined,
            newEvents: hasEvents ? newEvents : undefined,
          };
          if (needFood) payload.food = fullBase.food;
          if (needBrood) payload.brood = fullBase.brood;
          if (needCorpses) payload.corpses = fullBase.corpses;
          if (needChambers) payload.chambers = fullBase.chambers;
          msg = `data: ${JSON.stringify(payload)}\n\n`;
        }
      } else if (!hasDiffs && !hasEvents) {
        if (fullBaseMsg === null) {
          fullBaseMsg = `data: ${JSON.stringify(fullBase)}\n\n`;
        }
        msg = fullBaseMsg;
      } else {
        const payload = {
          ...fullBase,
          resyncTerrain: diffInfo.resync,
          diffs: diffInfo.diffs.length > 0 ? diffInfo.diffs : undefined,
          newEvents: hasEvents ? newEvents : undefined,
        };
        msg = `data: ${JSON.stringify(payload)}\n\n`;
      }

      try {
        client.res.write(msg);
        client.lastTerrainVersion = diffInfo.latestVersion;
        if (client.delta) {
          client.sentInitial = true;
          client.lastFoodVer = packVers.food;
          client.lastBroodVer = packVers.brood;
          client.lastCorpsesVer = packVers.corpses;
          client.lastChambersVer = packVers.chambers;
        }
        if (hasEvents) {
          client.lastEventId = newEvents[newEvents.length - 1].id;
        }
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function handleRequestError(res, err) {
    console.error('[server] Request error:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Internal server error' });
    } else {
      res.end();
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = decodeURIComponent(urlObj.pathname);

      // --- API routes ---
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.round((Date.now() - engine.startWallMs) / 1000),
          simTimeSec: Math.round(engine.simTimeSec * 100) / 100,
          tickCount: engine.tickCount,
          timeScale: engine.timeScale,
          viewers: sseClients.size,
          saveGeneration: engine.saveGeneration,
          lastSavedWallMs: engine.lastSavedWallMs,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, engine.getStateSnapshot(sseClients.size));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/terrain') {
        const raw = engine.world.serializeClientTerrain();
        const acceptEncoding = String(req.headers['accept-encoding'] || '');
        const headers = {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-Grid-Width': String(WORLD.GRID_W),
          'X-Grid-Height': String(WORLD.GRID_H),
          'X-Field-Width': String(WORLD.FIELD_W),
          'X-Field-Height': String(WORLD.FIELD_H),
          'X-Terrain-Version': String(engine.terrainVersion),
        };
        if (acceptEncoding.includes('gzip')) {
          const gz = await gzipAsync(raw, { level: 3 });
          headers['Content-Encoding'] = 'gzip';
          headers['Content-Length'] = gz.length;
          res.writeHead(200, headers);
          res.end(gz);
        } else {
          headers['Content-Length'] = raw.length;
          res.writeHead(200, headers);
          res.end(raw);
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/overlays') {
        sendJson(res, 200, {
          fieldW: WORLD.FIELD_W,
          fieldH: WORLD.FIELD_H,
          ...engine.world.getQuantizedOverlays(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const clientVersionParam = Number.parseInt(urlObj.searchParams.get('terrainVersion') || '', 10);
        const lastEventParam = Number.parseInt(urlObj.searchParams.get('lastEventId') || '', 10);
        const client = {
          res,
          delta: urlObj.searchParams.get('delta') === '1',
          sentInitial: false,
          lastFoodVer: -1,
          lastBroodVer: -1,
          lastCorpsesVer: -1,
          lastChambersVer: -1,
          lastTerrainVersion: Number.isFinite(clientVersionParam) ? clientVersionParam : engine.terrainVersion,
          lastEventId: Number.isFinite(lastEventParam)
            ? lastEventParam
            : engine.colony.events.length > 0
            ? engine.colony.events[engine.colony.events.length - 1].id
            : 0,
        };
        sseClients.add(client);
        res.write(`: connected\n\n`);

        req.on('close', () => {
          sseClients.delete(client);
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/feed') {
        const body = await readJsonBody(req);
        const type = String(body.type || '');
        const x = Number(body.x);
        if (!VALID_FOOD_TYPES.has(type)) {
          sendJson(res, 400, { error: 'Invalid food type. Expected seeds, protein, honey, or water.' });
          return;
        }
        if (!Number.isFinite(x) || x < 2 || x > WORLD.WIDTH_MM - 2) {
          sendJson(res, 400, { error: `Invalid x position. Expected 2..${WORLD.WIDTH_MM - 2} mm.` });
          return;
        }
        const items = engine.feed(type, x);
        scheduleImmediateSave(400);
        sendJson(res, 201, {
          ok: true,
          type,
          x,
          count: items.length,
          tickCount: engine.tickCount,
          items: items.map((f) => ({ id: f.id, type: f.type, x: f.x, y: f.y })),
          packedItems: items.map((f) => engine._packFood(f)),
          waterDish: engine.world.waterDish ? { ...engine.world.waterDish } : null,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/stimulus') {
        const body = await readJsonBody(req);
        const type = String(body.type || '');
        if (type === 'tap') {
          const x = Number(body.x);
          const y = Number(body.y);
          if (!Number.isFinite(x) || x < 0 || x > WORLD.WIDTH_MM || !Number.isFinite(y) || y < 0 || y > WORLD.HEIGHT_MM) {
            sendJson(res, 400, { error: 'Invalid tap coordinates.' });
            return;
          }
          const affected = engine.applyStimulus({ type: 'tap', x, y });
          sendJson(res, 200, { ok: true, affected });
          return;
        }
        if (type === 'light') {
          const mode = String(body.mode || '');
          if (!VALID_LIGHT_MODES.has(mode)) {
            sendJson(res, 400, { error: 'Invalid light mode. Expected auto, on, red, or off.' });
            return;
          }
          const affected = engine.applyStimulus({ type: 'light', mode });
          sendJson(res, 200, { ok: true, affected });
          return;
        }
        sendJson(res, 400, { error: 'Invalid stimulus type. Expected tap or light.' });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/colony/reset') {
        const body = await readJsonBody(req);
        if (!body || body.confirm !== true) {
          sendJson(res, 400, { error: 'Reset requires { "confirm": true }.' });
          return;
        }
        engine.initNewColony();
        const saved = await saveCheckpointNow();
        sendJson(res, 200, {
          ok: true,
          saveGeneration: saved.generation,
          terrainVersion: engine.terrainVersion,
        });
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      // --- Static assets ---
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const fullPath = path.resolve(PUBLIC_DIR, relPath);
      if (fullPath !== PUBLIC_DIR && !fullPath.startsWith(PUBLIC_DIR + path.sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      try {
        const stat = await fs.stat(fullPath);
        if (!stat.isFile()) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const ext = path.extname(fullPath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        const isVendor = pathname.startsWith('/js/vendor/');
        const cacheControl = isVendor ? 'public, max-age=31536000, immutable' : 'no-cache';
        const acceptEncoding = String(req.headers['accept-encoding'] || '');
        const rawData = await fs.readFile(fullPath);

        let body = rawData;
        const headers = {
          'Content-Type': contentType,
          'Cache-Control': cacheControl,
        };
        if (rawData.length > 8192 && acceptEncoding.includes('gzip') && (ext === '.js' || ext === '.mjs' || ext === '.css' || ext === '.html' || ext === '.json' || ext === '.svg')) {
          let cached = staticGzipCache.get(fullPath);
          if (!cached || cached.mtimeMs !== stat.mtimeMs) {
            if (staticGzipCache.size >= MAX_STATIC_GZIP_CACHE) {
              const firstKey = staticGzipCache.keys().next().value;
              staticGzipCache.delete(firstKey);
            }
            cached = { mtimeMs: stat.mtimeMs, buf: await gzipAsync(rawData, { level: 6 }) };
            staticGzipCache.set(fullPath, cached);
          }
          body = cached.buf;
          headers['Content-Encoding'] = 'gzip';
        }
        headers['Content-Length'] = body.length;
        res.writeHead(200, headers);
        if (req.method === 'HEAD') res.end();
        else res.end(body);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        handleRequestError(res, err);
      }
    } catch (err) {
      handleRequestError(res, err);
    }
  });

  async function start() {
    if (started) return;
    started = true;
    stopping = false;

    if (!config.reset) {
      const loaded = await persistence.loadLatest();
      if (loaded) {
        engine.importSnapshot(loaded.snapshot, loaded.generation);
        console.log(
          `[antfarm] Loaded ${loaded.slot} (gen ${loaded.generation}, simTime=${engine.simTimeSec.toFixed(1)}s, living=${engine.colony.ants.length})`
        );
      } else {
        engine.initNewColony();
        const saved = await saveCheckpointNow();
        console.log(`[antfarm] Created new starter colony and saved ${saved.slot} (gen ${saved.generation}).`);
      }
    } else {
      engine.initNewColony();
      const saved = await saveCheckpointNow();
      console.log(`[antfarm] Reset requested — created new starter colony in ${saved.slot} (gen ${saved.generation}).`);
    }

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    lastTickWallMs = Date.now();
    if (config.autoTick) {
      tickTimer = setInterval(() => {
        const now = Date.now();
        const realDt = Math.min(SIM_DEFAULTS.MAX_DT_SEC, Math.max(0.001, (now - lastTickWallMs) / 1000));
        lastTickWallMs = now;
        engine.step(realDt * engine.timeScale, new Date(now));
        broadcastTick();
      }, SIM_DEFAULTS.TICK_MS);
    } else {
      streamTimer = setInterval(() => {
        broadcastTick();
      }, SIM_DEFAULTS.STREAM_INTERVAL_MS);
    }

    keepaliveTimer = setInterval(() => {
      for (const client of sseClients) {
        if (!client.res.destroyed && !client.res.writableEnded) {
          client.res.write(': keepalive\n\n');
        }
      }
    }, 15000);

    saveTimer = setInterval(() => {
      if (engine._dirtySinceSave && !stopping) {
        saveCheckpointNow().catch((err) => {
          console.error('[antfarm] Periodic checkpoint failed:', err.message);
        });
      }
    }, config.saveIntervalSec * 1000);

    const addr = server.address();
    const displayHost = config.host === '0.0.0.0' ? 'localhost' : config.host;
    return `http://${displayHost}:${addr.port}`;
  }

  async function stop() {
    if (stopping) return;
    stopping = true;

    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (streamTimer) {
      clearInterval(streamTimer);
      streamTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (saveTimer) {
      clearInterval(saveTimer);
      saveTimer = null;
    }
    if (debouncedSaveTimer) {
      clearTimeout(debouncedSaveTimer);
      debouncedSaveTimer = null;
    }

    for (const client of sseClients) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();

    await new Promise((resolve) => server.close(() => resolve()));
    const saved = await saveCheckpointNow();
    console.log(`[antfarm] Clean shutdown checkpoint saved to ${saved.slot} (gen ${saved.generation}).`);
  }

  return {
    config,
    server,
    engine,
    persistence,
    start,
    stop,
    saveCheckpointNow,
    getAddress: () => server.address(),
  };
}

// CLI entrypoint
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const config = parseConfig();
  const app = createApp(config);

  const shutdown = async (signal) => {
    console.log(`\n[antfarm] Received ${signal}, saving state and exiting...`);
    try {
      await app.stop();
      process.exit(0);
    } catch (err) {
      console.error('[antfarm] Error during shutdown:', err);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  app
    .start()
    .then((url) => {
      console.log(`[antfarm] Formicarium running continuously at ${url}`);
      console.log(`[antfarm] Data directory: ${config.dataDir} (save interval: ${config.saveIntervalSec}s, timeScale: ${config.timeScale}x)`);
    })
    .catch((err) => {
      console.error('[antfarm] Failed to start:', err);
      process.exit(1);
    });
}
