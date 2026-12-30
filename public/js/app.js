import { TerrainMaps } from './terrain-maps.js';
import { FormicariumScene } from './scene-world.js';

const WORLD_W = 320;
const WORLD_H = 210;
const TOOL_HINTS = {
  seeds: 'Click on the arena to drop millet & oat seeds (Esc to cancel)',
  protein: 'Click on the arena to drop insect protein morsels (Esc to cancel)',
  honey: 'Click on the arena to place a honeydew droplet (Esc to cancel)',
  water: 'Click the water dish to refill drinking water, or click bare sand to mist & moisten the soil (Esc to cancel)',
  tap: 'Click anywhere on the glass to tap gently and observe colony vibration response (Esc to cancel)',
};

const LIGHT_MODES = ['auto', 'on', 'red', 'off'];
const VALID_CAMERA_LIGHT_MODES = new Set(['auto', 'auto-red', 'on', 'red', 'off']);
const LIGHT_LABELS = {
  auto: 'Lamp: Auto',
  on: 'Lamp: On',
  red: 'Lamp: Red',
  off: 'Lamp: Off',
};

function parseEvenDim(raw) {
  if (raw === null || raw === '') return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 64) return null;
  return n - (n % 2);
}

function parseFiniteNum(raw, fallback) {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function parseLoopbackIngestUrl(raw) {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:') return null;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return null;
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function parseCameraConfig() {
  const params = new URLSearchParams(window.location.search);
  const cameraMode = params.get('camera') === '1' || params.get('camera') === 'true';
  if (!cameraMode) {
    return {
      cameraMode: false,
      forcedWidth: null,
      forcedHeight: null,
      targetFps: null,
      ingestUrl: null,
      ingestToken: '',
      light: null,
      zoom: 1.0,
      panX: 0,
      panY: 0,
      tiltX: 0,
      tiltY: 0,
      shadowSize: 2048,
      samples: 4,
      disableGrain: false,
      dpr: null,
    };
  }
  const ingestUrl = parseLoopbackIngestUrl(params.get('ingest'));
  const rawFps = params.get('fps');
  let targetFps = null;
  if (rawFps !== null && rawFps !== '') {
    const parsedFps = Number(rawFps);
    if (Number.isFinite(parsedFps) && parsedFps > 0) {
      targetFps = Math.max(1, Math.min(30, parsedFps));
    }
  } else if (ingestUrl) {
    targetFps = 10;
  }
  const rawLight = (params.get('light') || '').toLowerCase();
  const light = VALID_CAMERA_LIGHT_MODES.has(rawLight) ? rawLight : 'auto';
  const rawShadow = parseFiniteNum(params.get('shadowSize'), 1024);
  const shadowSize = Math.max(0, Math.round(rawShadow));
  const rawSamples = parseFiniteNum(params.get('samples'), 2);
  const samples = Math.max(0, Math.min(4, Math.round(rawSamples)));
  const rawDpr = parseFiniteNum(params.get('dpr'), 1);
  const dpr = rawDpr > 0 ? Math.min(2, rawDpr) : 1;

  return {
    cameraMode: true,
    forcedWidth: parseEvenDim(params.get('width')),
    forcedHeight: parseEvenDim(params.get('height')),
    targetFps,
    ingestUrl,
    ingestToken: params.get('token') || '',
    light,
    zoom: Math.max(1.0, Math.min(6.0, parseFiniteNum(params.get('zoom'), 1.0))),
    panX: parseFiniteNum(params.get('panX'), 0),
    panY: parseFiniteNum(params.get('panY'), 0),
    tiltX: Math.max(-16, Math.min(16, parseFiniteNum(params.get('tiltX'), 0))),
    tiltY: Math.max(-11, Math.min(11, parseFiniteNum(params.get('tiltY'), 0))),
    shadowSize,
    samples,
    disableGrain: params.get('grain') !== '1',
    dpr,
  };
}

const camConfig = parseCameraConfig();

if (camConfig.cameraMode) {
  document.documentElement.classList.add('camera-mode');
  document.body.classList.add('camera-mode');
}

const state = {
  world: { widthMM: WORLD_W, heightMM: WORLD_H, surfaceYMM: 46, gridW: 640, gridH: 420, fieldW: 160, fieldH: 105 },
  terrainVersion: 0,
  terrainReady: false,
  env: { light: 0.85, phase: 'day', tempC: 21.5 },

  // Entity snapshots for smooth 60fps interpolation
  prevAnts: new Map(),
  currAnts: new Map(),
  lastFrameAt: performance.now(),
  frameIntervalMs: 50,
  lastTickCount: -1,

  brood: [],
  food: [],
  pendingFood: new Map(),
  corpses: [],
  waterDish: null,

  // View state
  tool: null, // null = pan/zoom viewing; or 'seeds' | 'protein' | 'honey' | 'water' | 'tap'
  lightMode: camConfig.light || 'auto',
  zoom: camConfig.zoom,
  panX: camConfig.panX,
  panY: camConfig.panY,
  tiltX: camConfig.tiltX,
  tiltY: camConfig.tiltY,
  hoverMM: null,

  // Drag state
  dragging: false,
  dragTilt: false,
  dragMoved: false,
  dragStartX: 0,
  dragStartY: 0,
  dragStartPanX: 0,
  dragStartPanY: 0,
  dragStartTiltX: 0,
  dragStartTiltY: 0,

  connected: false,
};

// DOM references
const canvas = document.getElementById('sceneCanvas');
const viewport = document.getElementById('viewport');
const connNotice = document.getElementById('connNotice');
const toolHint = document.getElementById('toolHint');
const lightBtn = document.getElementById('lightBtn');
const zoomResetBtn = document.getElementById('zoomResetBtn');
const resetModal = document.getElementById('resetModal');

let terrainMaps = null;
let sceneWorld = null;
let eventSource = null;
let canvasCssW = 960;
let canvasCssH = 630;
let resizeBound = false;
let lastRenderAt = performance.now();
let readySignaled = false;
let framePostInFlight = false;
let captureBuf = null;
let nextCameraTickAt = 0;

function getWebGLInfo() {
  if (!sceneWorld || !sceneWorld.renderer) {
    return { webgl2: false, renderer: 'unknown' };
  }
  const gl = sceneWorld.renderer.getContext();
  let rendererName = 'unknown';
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
      rendererName = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
    }
    if (!rendererName) {
      rendererName = String(gl.getParameter(gl.RENDERER) || 'unknown');
    }
  } catch {
    rendererName = 'unknown';
  }
  return {
    webgl2: Boolean(sceneWorld.renderer.capabilities?.isWebGL2),
    renderer: rendererName,
  };
}

function postIngestEvent(endpoint, bodyObj) {
  if (!camConfig.ingestUrl) return;
  const qs = camConfig.ingestToken ? `?token=${encodeURIComponent(camConfig.ingestToken)}` : '';
  fetch(`${camConfig.ingestUrl}${endpoint}${qs}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(bodyObj),
  }).catch(() => {});
}

function decodeBase64Bytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function resizeCanvas() {
  if (camConfig.cameraMode) {
    if (camConfig.forcedWidth && camConfig.forcedHeight) {
      canvasCssW = camConfig.forcedWidth;
      canvasCssH = camConfig.forcedHeight;
    } else {
      canvasCssW = Math.max(64, Math.floor(window.innerWidth));
      canvasCssH = Math.max(64, Math.floor(window.innerHeight));
    }
    canvas.style.width = `${canvasCssW}px`;
    canvas.style.height = `${canvasCssH}px`;
    if (sceneWorld) {
      sceneWorld.resize(canvasCssW, canvasCssH);
    }
    return;
  }

  const vw = Math.max(320, viewport.clientWidth - 60);
  const vh = Math.max(220, viewport.clientHeight - 50);
  const aspect = WORLD_W / WORLD_H;

  let w = vw;
  let h = w / aspect;
  if (h > vh) {
    h = vh;
    w = h * aspect;
  }

  canvasCssW = Math.floor(w);
  canvasCssH = Math.floor(h);
  canvas.style.width = `${canvasCssW}px`;
  canvas.style.height = `${canvasCssH}px`;
  if (sceneWorld) {
    sceneWorld.resize(canvasCssW, canvasCssH);
  }
}

function setConnected(isLive, message = 'Reconnecting…') {
  state.connected = isLive;
  if (isLive) {
    connNotice.classList.add('hidden');
  } else {
    connNotice.textContent = message;
    connNotice.classList.remove('hidden');
  }
}

async function fetchTerrainBinary() {
  const res = await fetch('/api/terrain', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Terrain fetch failed: ${res.status}`);
  const ver = Number.parseInt(res.headers.get('X-Terrain-Version') || '0', 10);
  const buf = await res.arrayBuffer();
  terrainMaps.loadBinary(buf);
  if (sceneWorld) sceneWorld.syncTerrainTextures();
  state.terrainVersion = Number.isFinite(ver) ? ver : state.terrainVersion;
}

async function refreshMoisture() {
  try {
    const res = await fetch('/api/overlays', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (terrainMaps.updateOverlays(null, decodeBase64Bytes(data.moisture)) && sceneWorld) {
      sceneWorld.syncTerrainTextures();
    }
  } catch {
    // ignore transient poll error
  }
}

async function bootstrap() {
  resizeCanvas();
  if (!resizeBound) {
    resizeBound = true;
    window.addEventListener('resize', resizeCanvas);
  }

  const handleBootstrapFailure = (err) => {
    console.error('[antfarm] Bootstrap failed:', err);
    if (camConfig.ingestUrl) {
      postIngestEvent('/error', { message: String(err?.message || err) });
    }
    setConnected(false);
    setTimeout(bootstrap, 2000);
  };

  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) {
      handleBootstrapFailure(new Error(`State fetch failed: ${res.status}`));
      return;
    }
    const snap = await res.json();
    state.world = snap.world || state.world;
    state.terrainVersion = snap.terrainVersion || 0;
    state.env = snap.env || state.env;
    state.brood = snap.brood || [];
    state.food = snap.food || [];
    state.pendingFood.clear();
    state.corpses = snap.corpses || [];
    state.waterDish = snap.world?.waterDish || state.waterDish;
    state.lastTickCount = typeof snap.tickCount === 'number' ? snap.tickCount : -1;
    ingestAnts(snap.ants || []);

    if (!terrainMaps) {
      terrainMaps = new TerrainMaps(state.world.gridW, state.world.gridH, state.world.fieldW, state.world.fieldH);
    }
    terrainMaps.setEntranceX(state.world.entranceX);
    if (!sceneWorld) {
      const sceneOpts = camConfig.cameraMode
        ? {
            pixelRatio: camConfig.dpr,
            shadowMapSize: camConfig.shadowSize,
            samples: camConfig.samples,
            disableGrain: camConfig.disableGrain,
          }
        : undefined;
      sceneWorld = new FormicariumScene(canvas, terrainMaps, sceneOpts);
      sceneWorld.resize(canvasCssW, canvasCssH);
      if (camConfig.cameraMode) {
        clampPan();
        sceneWorld.setViewTarget(
          {
            zoom: state.zoom,
            panX: state.panX,
            panY: state.panY,
            tiltX: state.tiltX,
            tiltY: state.tiltY,
            hoverTiltX: 0,
            hoverTiltY: 0,
          },
          true
        );
      }
    } else {
      sceneWorld.resetFoodSync();
    }

    await fetchTerrainBinary();
    await refreshMoisture();
    state.terrainReady = true;
    setConnected(true);
    connectSSE();

    if (camConfig.ingestUrl && !readySignaled) {
      readySignaled = true;
      const glInfo = getWebGLInfo();
      const gl = sceneWorld.renderer.getContext();
      postIngestEvent('/ready', {
        width: gl.drawingBufferWidth,
        height: gl.drawingBufferHeight,
        webgl2: glInfo.webgl2,
        renderer: glInfo.renderer,
      });
    }
  } catch (err) {
    handleBootstrapFailure(err);
  }
}

function ingestAnts(list) {
  const now = performance.now();
  const dt = now - state.lastFrameAt;
  if (dt > 15 && dt < 300) {
    state.frameIntervalMs = state.frameIntervalMs * 0.75 + dt * 0.25;
  }
  state.lastFrameAt = now;
  state.prevAnts = state.currAnts;
  const next = new Map();
  for (const a of list) {
    next.set(a.id, a);
  }
  state.currAnts = next;
}

function connectSSE() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const url = `/api/stream?terrainVersion=${state.terrainVersion}&delta=1`;
  eventSource = new EventSource(url);

  eventSource.onopen = () => {
    setConnected(true);
  };

  eventSource.onmessage = (ev) => {
    if (!ev.data) return;
    let payload;
    try {
      payload = JSON.parse(ev.data);
    } catch {
      return;
    }

    setConnected(true);
    state.env = payload.env || state.env;
    if (payload.brood !== undefined) state.brood = payload.brood;
    const payloadTick = typeof payload.tickCount === 'number' ? payload.tickCount : state.lastTickCount;
    if (payload.food !== undefined) {
      const incomingFood = payload.food;
      if (state.pendingFood.size > 0) {
        const seenIds = new Set(incomingFood.map((f) => f.id));
        const merged = incomingFood.slice();
        for (const [id, entry] of state.pendingFood) {
          if (seenIds.has(id) || payloadTick > entry.createdAtTick) {
            state.pendingFood.delete(id);
          } else {
            merged.push(entry.item);
          }
        }
        state.food = merged;
      } else {
        state.food = incomingFood;
      }
    } else if (state.pendingFood.size > 0) {
      for (const [id, entry] of state.pendingFood) {
        if (payloadTick > entry.createdAtTick + 4) {
          state.pendingFood.delete(id);
        }
      }
    }
    if (payload.corpses !== undefined) state.corpses = payload.corpses;
    if (payload.waterDish) state.waterDish = payload.waterDish;
    if (typeof payload.tickCount === 'number' && payload.tickCount === state.lastTickCount) {
      return;
    }
    if (typeof payload.tickCount === 'number') {
      state.lastTickCount = payload.tickCount;
    }
    ingestAnts(payload.ants || []);

    if (payload.resyncTerrain) {
      fetchTerrainBinary().catch(() => {});
    } else if (payload.diffs && payload.diffs.length > 0 && terrainMaps) {
      const dirtyRange = terrainMaps.updateDirtyCells(payload.diffs);
      if (sceneWorld) sceneWorld.syncTerrainTextures(dirtyRange);
      state.terrainVersion = payload.terrainVersion;
    }
  };

  eventSource.onerror = () => {
    setConnected(false);
  };
}

// --- Camera Controls (Zoom / Pan / 3D Parallax Tilt) ---
function clampPan() {
  const halfVisW = WORLD_W / (2 * state.zoom);
  const halfVisH = WORLD_H / (2 * state.zoom);
  const maxPanX = Math.max(0, WORLD_W / 2 - halfVisW);
  const maxPanY = Math.max(0, WORLD_H / 2 - halfVisH);
  state.panX = Math.max(-maxPanX, Math.min(maxPanX, state.panX));
  state.panY = Math.max(-maxPanY, Math.min(maxPanY, state.panY));
}

function setZoom(nextZoom, anchorClientX = null, anchorClientY = null) {
  const clamped = Math.max(1.0, Math.min(6.0, nextZoom));
  if (anchorClientX !== null && anchorClientY !== null && sceneWorld) {
    const before = sceneWorld.clientToWorldMM(anchorClientX, anchorClientY);
    state.zoom = clamped;
    sceneWorld.setViewTarget({ zoom: state.zoom });
    const after = sceneWorld.clientToWorldMM(anchorClientX, anchorClientY);
    state.panX += before.x - after.x;
    state.panY += before.y - after.y;
  } else {
    state.zoom = clamped;
  }
  clampPan();
  if (sceneWorld) {
    sceneWorld.setViewTarget({ zoom: state.zoom, panX: state.panX, panY: state.panY });
  }
  zoomResetBtn.textContent = `${Math.round(state.zoom * 100)}%`;
}

function resetView() {
  state.zoom = 1.0;
  state.panX = 0;
  state.panY = 0;
  state.tiltX = 0;
  state.tiltY = 0;
  if (sceneWorld) {
    sceneWorld.setViewTarget({ zoom: 1.0, panX: 0, panY: 0, tiltX: 0, tiltY: 0, hoverTiltX: 0, hoverTiltY: 0 });
  }
  zoomResetBtn.textContent = '100%';
}

function setTool(tool) {
  state.tool = tool;
  for (const btn of document.querySelectorAll('[data-tool]')) {
    const active = btn.dataset.tool === tool;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  canvas.classList.toggle('mode-drop', tool !== null);
  if (tool && TOOL_HINTS[tool]) {
    toolHint.textContent = TOOL_HINTS[tool];
    toolHint.classList.remove('hidden');
  } else {
    toolHint.classList.add('hidden');
  }
}

function toggleTool(tool) {
  setTool(state.tool === tool ? null : tool);
}

async function cycleLight() {
  const idx = (LIGHT_MODES.indexOf(state.lightMode) + 1) % LIGHT_MODES.length;
  state.lightMode = LIGHT_MODES[idx];
  lightBtn.textContent = LIGHT_LABELS[state.lightMode];
  try {
    await fetch('/api/stimulus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'light', mode: state.lightMode }),
    });
  } catch {
    // ignore transient error
  }
}

async function performFeed(type, xMM) {
  const clampedX = Math.max(8, Math.min(WORLD_W - 8, xMM));
  const overDish =
    type === 'water' && state.waterDish && Math.abs(clampedX - state.waterDish.x) <= state.waterDish.widthMM * 0.8;
  if (type === 'water' && sceneWorld && terrainMaps) {
    const surfY = overDish
      ? terrainMaps.getSurfaceYMM(state.waterDish.x) - state.waterDish.heightMM * 0.65
      : terrainMaps.getSurfaceYMM(clampedX);
    sceneWorld.spawnDropEffect(type, overDish ? state.waterDish.x : clampedX, surfY, overDish);
  }
  try {
    const res = await fetch('/api/feed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, x: clampedX }),
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.waterDish) state.waterDish = data.waterDish;
      if (Array.isArray(data?.packedItems) && data.packedItems.length > 0 && type !== 'water') {
        const createdAtTick = typeof data.tickCount === 'number' ? data.tickCount : state.lastTickCount;
        if (typeof data.tickCount !== 'number' || state.lastTickCount <= data.tickCount) {
          for (const p of data.packedItems) {
            if (!state.food.some((f) => f.id === p.id)) {
              state.pendingFood.set(p.id, { item: p, createdAtTick });
              state.food = [...state.food, p];
            }
          }
        }
      }
      if (type === 'water') {
        setTimeout(refreshMoisture, 200);
        setTimeout(refreshMoisture, 4000);
        setTimeout(refreshMoisture, 10000);
        setTimeout(refreshMoisture, 20000);
      }
    }
  } catch (err) {
    console.error('[antfarm] Feed error:', err);
  }
}

async function performTap(xMM, yMM) {
  const x = Math.max(0, Math.min(WORLD_W, xMM));
  const y = Math.max(0, Math.min(WORLD_H, yMM));
  if (sceneWorld) sceneWorld.spawnTapRipple(x, y);
  try {
    await fetch('/api/stimulus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'tap', x, y }),
    });
  } catch (err) {
    console.error('[antfarm] Tap error:', err);
  }
}

// --- Smooth 60fps Interpolation & Render Loop ---
function angleDiff(a, b) {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function lerpAngle(a, b, t) {
  return a + angleDiff(a, b) * t;
}

const interpAntCache = new Map();
const interpAntList = [];

function slerpQuatInto(out, q0, q1, t) {
  const u = Math.max(0, Math.min(1, t));
  let x1 = q1[0];
  let y1 = q1[1];
  let z1 = q1[2];
  let w1 = q1[3];
  let dot = q0[0] * x1 + q0[1] * y1 + q0[2] * z1 + q0[3] * w1;
  if (dot < 0) {
    dot = -dot;
    x1 = -x1;
    y1 = -y1;
    z1 = -z1;
    w1 = -w1;
  }
  let qx;
  let qy;
  let qz;
  let qw;
  if (dot > 0.9995) {
    qx = q0[0] + (x1 - q0[0]) * u;
    qy = q0[1] + (y1 - q0[1]) * u;
    qz = q0[2] + (z1 - q0[2]) * u;
    qw = q0[3] + (w1 - q0[3]) * u;
  } else {
    const theta0 = Math.acos(Math.max(-1, Math.min(1, dot)));
    const sin0 = Math.sin(theta0);
    const theta = theta0 * u;
    const s0 = Math.sin(theta0 - theta) / sin0;
    const s1 = Math.sin(theta) / sin0;
    qx = q0[0] * s0 + x1 * s1;
    qy = q0[1] * s0 + y1 * s1;
    qz = q0[2] * s0 + z1 * s1;
    qw = q0[3] * s0 + w1 * s1;
  }
  const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) || 1;
  out[0] = qx / len;
  out[1] = qy / len;
  out[2] = qz / len;
  out[3] = qw / len;
}

function getInterpolatedAnt(curr, alpha) {
  const prev = state.prevAnts.get(curr.id);
  if (!prev) return curr;
  if (Math.hypot(curr.x - prev.x, curr.y - prev.y) > 12) return curr;
  const midFlip = Math.abs(angleDiff(prev.a, curr.a)) > 1.8;
  const prevTp = prev.tp ?? -1;
  const currTp = curr.tp ?? -1;
  let tp = -1;
  let td = curr.td;
  let tf = curr.tf;
  let tt = curr.tt;
  let tfl = curr.tfl;
  let ta = curr.ta;
  let tr = curr.tr;
  if (prevTp >= 0 && currTp >= prevTp) {
    tp = prevTp + (currTp - prevTp) * alpha;
  } else if (prevTp >= 0.5 && currTp < 0) {
    tp = prevTp + (1.0 - prevTp) * alpha;
    td = prev.td;
    tf = prev.tf;
    tt = prev.tt;
    tfl = prev.tfl;
    ta = prev.ta;
    tr = prev.tr;
  } else if (prevTp < 0 && currTp >= 0) {
    tp = currTp * alpha;
  }
  const pz = prev.z ?? 0;
  const cz = curr.z ?? 0;
  const zJump =
    Math.abs(cz - pz) > 1.8 ||
    (prev.sf === 1 && curr.sf === -1) ||
    (prev.sf === -1 && curr.sf === 1);

  let slot = interpAntCache.get(curr.id);
  if (!slot) {
    slot = { out: {}, q: [0, 0, 0, 1] };
    interpAntCache.set(curr.id, slot);
  }
  const out = slot.out;
  out.id = curr.id;
  out.c = curr.c;
  out.x = prev.x + (curr.x - prev.x) * alpha;
  out.y = prev.y + (curr.y - prev.y) * alpha;
  out.z = zJump ? cz : pz + (cz - pz) * alpha;
  out.a = midFlip ? curr.a : lerpAngle(prev.a, curr.a, alpha);
  out.fl = curr.fl;
  out.ha = midFlip ? (curr.ha ?? curr.a) : lerpAngle(prev.ha ?? prev.a, curr.ha ?? curr.a, alpha);
  out.ga = midFlip ? (curr.ga ?? curr.a) : lerpAngle(prev.ga ?? prev.a, curr.ga ?? curr.a, alpha);
  out.sp = curr.sp;
  out.lp = prev.lp + (curr.lp - prev.lp) * alpha;
  out.tp = tp;
  out.age = curr.age;
  out.e = curr.e;
  out.cc = curr.cc;
  out.cp = curr.cp;
  out.h = curr.h;
  out.st = curr.st;
  out.ca = curr.ca;
  out.cm = curr.cm;
  out.pid = curr.pid;
  out.isCallow = curr.isCallow;
  out.al = curr.al;
  out.pa = curr.pa;
  out.sf = curr.sf;
  out.fe = curr.fe;
  out.tfr = curr.tfr;
  out.tfk = curr.tfk;

  if (Array.isArray(prev.q) && prev.q.length === 4 && Array.isArray(curr.q) && curr.q.length === 4) {
    if (zJump) {
      out.q = curr.q;
    } else {
      slerpQuatInto(slot.q, prev.q, curr.q, alpha);
      out.q = slot.q;
    }
  } else {
    out.q = curr.q;
  }
  out.hb = Number.isFinite(prev.hb) && Number.isFinite(curr.hb) ? prev.hb + (curr.hb - prev.hb) * alpha : curr.hb;
  out.gb = Number.isFinite(prev.gb) && Number.isFinite(curr.gb) ? prev.gb + (curr.gb - prev.gb) * alpha : curr.gb;
  out.hy = Number.isFinite(prev.hy) && Number.isFinite(curr.hy) ? prev.hy + (curr.hy - prev.hy) * alpha : curr.hy;
  out.gy = Number.isFinite(prev.gy) && Number.isFinite(curr.gy) ? prev.gy + (curr.gy - prev.gy) * alpha : curr.gy;
  if (
    prev.st === 'TROPHALLAXIS' &&
    curr.st === 'TROPHALLAXIS' &&
    prev.pid === curr.pid &&
    Number.isFinite(prev.tfp) &&
    Number.isFinite(curr.tfp)
  ) {
    out.tfp = prev.tfp + (curr.tfp - prev.tfp) * alpha;
  } else {
    out.tfp = curr.tfp;
  }
  if (tp >= 0) {
    out.td = td;
    out.tf = tf;
    out.tt = tt;
    out.tfl = tfl;
    out.ta = ta;
    out.tr = tr;
  } else {
    out.td = undefined;
    out.tf = undefined;
    out.tt = undefined;
    out.tfl = undefined;
    out.ta = undefined;
    out.tr = undefined;
  }
  return out;
}

function renderOnce(nowMs) {
  if (!sceneWorld || !terrainMaps) return false;
  if (camConfig.cameraMode && !state.terrainReady) return false;

  const dt = Math.min(0.1, Math.max(0.001, (nowMs - lastRenderAt) * 0.001));
  lastRenderAt = nowMs;
  const timeSec = nowMs * 0.001;
  const alpha = Math.max(0, Math.min(1, (nowMs - state.lastFrameAt) / Math.max(25, state.frameIntervalMs)));

  interpAntList.length = 0;
  for (const raw of state.currAnts.values()) {
    interpAntList.push(getInterpolatedAnt(raw, alpha));
  }
  if (interpAntCache.size > state.currAnts.size * 2 + 32) {
    for (const id of interpAntCache.keys()) {
      if (!state.currAnts.has(id)) interpAntCache.delete(id);
    }
  }

  sceneWorld.updateReticle(camConfig.cameraMode ? null : state.tool, state.hoverMM, state.waterDish);
  sceneWorld.renderFrame({
    ants: interpAntList,
    brood: state.brood,
    food: state.food,
    corpses: state.corpses,
    waterDish: state.waterDish,
    env: state.env,
    lightMode: state.lightMode,
    timeSec,
    dt,
  });

  if (camConfig.ingestUrl && state.terrainReady && !framePostInFlight) {
    const gl = sceneWorld.renderer.getContext();
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    if (w > 0 && h > 0) {
      const byteLen = w * h * 4;
      if (!captureBuf || captureBuf.length !== byteLen) {
        captureBuf = new Uint8Array(byteLen);
      }
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, captureBuf);
      framePostInFlight = true;
      const qs = `token=${encodeURIComponent(camConfig.ingestToken)}&w=${w}&h=${h}`;
      fetch(`${camConfig.ingestUrl}/frame?${qs}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: captureBuf,
      })
        .catch(() => {})
        .finally(() => {
          framePostInFlight = false;
        });
    }
  }
  return true;
}

function render(nowMs) {
  requestAnimationFrame(render);
  renderOnce(nowMs);
}

function runCameraTick() {
  const intervalMs = 1000 / camConfig.targetFps;
  const now = performance.now();
  renderOnce(now);
  nextCameraTickAt += intervalMs;
  if (nextCameraTickAt < now - intervalMs) {
    nextCameraTickAt = now + intervalMs;
  }
  const delay = Math.max(0, nextCameraTickAt - performance.now());
  setTimeout(runCameraTick, delay);
}

// --- Event Listeners ---
if (!camConfig.cameraMode) {
  for (const btn of document.querySelectorAll('[data-tool]')) {
    btn.addEventListener('click', () => toggleTool(btn.dataset.tool));
  }

  lightBtn.addEventListener('click', cycleLight);
  document.getElementById('zoomInBtn').addEventListener('click', () => setZoom(state.zoom * 1.35));
  document.getElementById('zoomOutBtn').addEventListener('click', () => setZoom(state.zoom / 1.35));
  zoomResetBtn.addEventListener('click', resetView);

  document.getElementById('settingsBtn').addEventListener('click', () => resetModal.classList.remove('hidden'));
  document.getElementById('modalCancel').addEventListener('click', () => resetModal.classList.add('hidden'));
  document.getElementById('modalConfirmReset').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/colony/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      if (res.ok) {
        resetModal.classList.add('hidden');
        setTool(null);
        resetView();
        await bootstrap();
      }
    } catch (err) {
      console.error('[antfarm] Reset failed:', err);
    }
  });

  // Canvas pointer interactions (wheel zoom, left-drag pan, right/shift-drag 3D tilt, hover parallax, drop/tap)
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.16 : 1 / 1.16;
    setZoom(state.zoom * factor, e.clientX, e.clientY);
  }, { passive: false });

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.button !== 2) return;
    canvas.setPointerCapture(e.pointerId);
    state.dragging = true;
    state.dragTilt = e.button === 2 || e.shiftKey;
    state.dragMoved = false;
    state.dragStartX = e.clientX;
    state.dragStartY = e.clientY;
    state.dragStartPanX = state.panX;
    state.dragStartPanY = state.panY;
    state.dragStartTiltX = state.tiltX;
    state.dragStartTiltY = state.tiltY;
  });

  canvas.addEventListener('pointermove', (e) => {
    if (sceneWorld) {
      state.hoverMM = sceneWorld.clientToWorldMM(e.clientX, e.clientY);
      if (!state.dragging) {
        const rect = canvas.getBoundingClientRect();
        const nx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
        const ny = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
        sceneWorld.setViewTarget({ hoverTiltX: nx * 1.5, hoverTiltY: -ny });
      }
    }
    if (!state.dragging) return;
    const dx = e.clientX - state.dragStartX;
    const dy = e.clientY - state.dragStartY;
    if (Math.hypot(dx, dy) > 4) {
      state.dragMoved = true;
      if (state.dragTilt) {
        state.tiltX = Math.max(-16, Math.min(16, state.dragStartTiltX + dx * 0.08));
        state.tiltY = Math.max(-11, Math.min(11, state.dragStartTiltY - dy * 0.06));
        if (sceneWorld) sceneWorld.setViewTarget({ tiltX: state.tiltX, tiltY: state.tiltY });
      } else {
        const pxPerMM = (canvasCssW / WORLD_W) * state.zoom;
        state.panX = state.dragStartPanX - dx / pxPerMM;
        state.panY = state.dragStartPanY - dy / pxPerMM;
        clampPan();
        if (sceneWorld) sceneWorld.setViewTarget({ panX: state.panX, panY: state.panY });
      }
    }
  });

  canvas.addEventListener('pointerup', (e) => {
    if (!state.dragging) return;
    state.dragging = false;
    if (state.dragMoved || e.button === 2) return;
    if (state.tool !== null && sceneWorld) {
      const pos = sceneWorld.clientToWorldMM(e.clientX, e.clientY);
      if (state.tool === 'tap') {
        performTap(pos.x, pos.y);
      } else {
        performFeed(state.tool, pos.x);
      }
    }
  });

  canvas.addEventListener('pointerleave', () => {
    state.hoverMM = null;
    if (sceneWorld) sceneWorld.setViewTarget({ hoverTiltX: 0, hoverTiltY: 0 });
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.key === '1') toggleTool('seeds');
    else if (e.key === '2') toggleTool('protein');
    else if (e.key === '3') toggleTool('honey');
    else if (e.key === '4') toggleTool('water');
    else if (e.key.toLowerCase() === 't') toggleTool('tap');
    else if (e.key.toLowerCase() === 'l') cycleLight();
    else if (e.key.toLowerCase() === 'r') resetView();
    else if (e.key === '+' || e.key === '=') setZoom(state.zoom * 1.25);
    else if (e.key === '-') setZoom(state.zoom / 1.25);
    else if (e.key === 'Escape') {
      resetModal.classList.add('hidden');
      setTool(null);
    }
  });
}

// Silent moisture polling so watered sand visibly darkens and dries over time
setInterval(() => {
  if (state.connected) refreshMoisture();
}, 10000);

window.addEventListener('beforeunload', () => {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
});

bootstrap();
if (camConfig.cameraMode && camConfig.targetFps) {
  nextCameraTickAt = performance.now();
  setTimeout(runCameraTick, 0);
} else {
  requestAnimationFrame(render);
}
