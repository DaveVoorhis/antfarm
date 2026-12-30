import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const VALID_LIGHT_MODES = new Set(['auto', 'auto-red', 'on', 'red', 'off']);
const VALID_GL_MODES = new Set(['auto', 'egl', 'vulkan', 'swiftshader', 'default']);
const VALID_SHADOW_SIZES = new Set([0, 512, 1024, 2048]);

const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Stream-Token',
  'Access-Control-Max-Age': '86400',
  'Access-Control-Allow-Private-Network': 'true',
});

function toEvenDim(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n) || n < 64) return fallback;
  return n - (n % 2);
}

function toClampedNumber(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function toFiniteNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toShadowSize(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number.parseInt(String(value), 10);
  if (VALID_SHADOW_SIZES.has(n)) return n;
  return fallback;
}

export function computeBufsize(maxrate) {
  const match = /^(\d+(?:\.\d+)?)([kKmM])$/.exec(String(maxrate || '').trim());
  if (!match) return '3600k';
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) return '3600k';
  const doubled = Math.round(amount * 2);
  return `${doubled}${unit === 'm' ? 'M' : 'k'}`;
}

export function parseRtspConfig(argv = process.argv.slice(2), env = process.env) {
  let antfarmUrl = String(env.ANTFARM_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  let rtspUrl = String(env.ANTFARM_RTSP_URL || 'rtsp://127.0.0.1:8554/antfarm');
  let subRtspUrl = String(env.ANTFARM_RTSP_SUB_URL || '').trim();
  let width = toEvenDim(env.ANTFARM_RTSP_WIDTH, 960);
  let height = toEvenDim(env.ANTFARM_RTSP_HEIGHT, 630);
  let subWidth = toEvenDim(env.ANTFARM_RTSP_SUB_WIDTH, 640);
  let subHeight = toEvenDim(env.ANTFARM_RTSP_SUB_HEIGHT, 420);
  let fps = Math.round(toClampedNumber(env.ANTFARM_RTSP_FPS, 1, 30, 10));
  let gopSec = toClampedNumber(env.ANTFARM_RTSP_GOP_SEC, 0.5, 10, 2);
  let crf = Math.round(toClampedNumber(env.ANTFARM_RTSP_CRF, 14, 35, 23));
  let maxrate = String(env.ANTFARM_RTSP_MAXRATE || '1800k');
  let subMaxrate = String(env.ANTFARM_RTSP_SUB_MAXRATE || '600k');
  let preset = String(env.ANTFARM_RTSP_PRESET || 'veryfast');

  const rawEnvLight = String(env.ANTFARM_RTSP_LIGHT || 'auto').toLowerCase();
  let light = VALID_LIGHT_MODES.has(rawEnvLight) ? rawEnvLight : 'auto';

  let shadowSizeExplicit = env.ANTFARM_RTSP_SHADOW_SIZE !== undefined && env.ANTFARM_RTSP_SHADOW_SIZE !== '';
  let shadowSize = toShadowSize(env.ANTFARM_RTSP_SHADOW_SIZE, 1024);

  let samplesExplicit = env.ANTFARM_RTSP_SAMPLES !== undefined && env.ANTFARM_RTSP_SAMPLES !== '';
  let samples = Math.round(toClampedNumber(env.ANTFARM_RTSP_SAMPLES, 0, 4, 2));

  let zoom = toClampedNumber(env.ANTFARM_RTSP_ZOOM, 1, 6, 1);
  let panX = toFiniteNumber(env.ANTFARM_RTSP_PAN_X, 0);
  let panY = toFiniteNumber(env.ANTFARM_RTSP_PAN_Y, 0);
  let tiltX = toClampedNumber(env.ANTFARM_RTSP_TILT_X, -16, 16, 0);
  let tiltY = toClampedNumber(env.ANTFARM_RTSP_TILT_Y, -11, 11, 0);

  let chromeBin = String(env.ANTFARM_CHROME_BIN || '').trim();
  let ffmpegBin = String(env.ANTFARM_FFMPEG_BIN || 'ffmpeg').trim();

  const rawEnvGl = String(env.ANTFARM_RTSP_GL || 'auto').toLowerCase();
  const normalizedEnvGl = rawEnvGl === 'gles-egl' ? 'egl' : rawEnvGl;
  let gl = VALID_GL_MODES.has(normalizedEnvGl) ? normalizedEnvGl : 'auto';

  let outputFile = '';
  let durationSec = 0;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = i + 1 < argv.length ? argv[i + 1] : undefined;
    if (arg === '--antfarm-url' && next !== undefined) {
      antfarmUrl = String(argv[++i]).replace(/\/+$/, '');
    } else if (arg === '--rtsp-url' && next !== undefined) {
      rtspUrl = String(argv[++i]);
    } else if (arg === '--sub-rtsp-url' && next !== undefined) {
      subRtspUrl = String(argv[++i]).trim();
    } else if (arg === '--width' && next !== undefined) {
      width = toEvenDim(argv[++i], width);
    } else if (arg === '--height' && next !== undefined) {
      height = toEvenDim(argv[++i], height);
    } else if (arg === '--sub-width' && next !== undefined) {
      subWidth = toEvenDim(argv[++i], subWidth);
    } else if (arg === '--sub-height' && next !== undefined) {
      subHeight = toEvenDim(argv[++i], subHeight);
    } else if (arg === '--fps' && next !== undefined) {
      fps = Math.round(toClampedNumber(argv[++i], 1, 30, fps));
    } else if (arg === '--gop-sec' && next !== undefined) {
      gopSec = toClampedNumber(argv[++i], 0.5, 10, gopSec);
    } else if (arg === '--crf' && next !== undefined) {
      crf = Math.round(toClampedNumber(argv[++i], 14, 35, crf));
    } else if (arg === '--maxrate' && next !== undefined) {
      maxrate = String(argv[++i]);
    } else if (arg === '--sub-maxrate' && next !== undefined) {
      subMaxrate = String(argv[++i]);
    } else if (arg === '--preset' && next !== undefined) {
      preset = String(argv[++i]);
    } else if (arg === '--light' && next !== undefined) {
      const candidate = String(argv[++i]).toLowerCase();
      if (VALID_LIGHT_MODES.has(candidate)) light = candidate;
    } else if (arg === '--shadow-size' && next !== undefined) {
      shadowSizeExplicit = true;
      shadowSize = toShadowSize(argv[++i], shadowSize);
    } else if (arg === '--samples' && next !== undefined) {
      samplesExplicit = true;
      samples = Math.round(toClampedNumber(argv[++i], 0, 4, samples));
    } else if (arg === '--zoom' && next !== undefined) {
      zoom = toClampedNumber(argv[++i], 1, 6, zoom);
    } else if (arg === '--pan-x' && next !== undefined) {
      panX = toFiniteNumber(argv[++i], panX);
    } else if (arg === '--pan-y' && next !== undefined) {
      panY = toFiniteNumber(argv[++i], panY);
    } else if (arg === '--tilt-x' && next !== undefined) {
      tiltX = toClampedNumber(argv[++i], -16, 16, tiltX);
    } else if (arg === '--tilt-y' && next !== undefined) {
      tiltY = toClampedNumber(argv[++i], -11, 11, tiltY);
    } else if (arg === '--chrome' && next !== undefined) {
      chromeBin = String(argv[++i]).trim();
    } else if (arg === '--ffmpeg' && next !== undefined) {
      ffmpegBin = String(argv[++i]).trim();
    } else if (arg === '--gl' && next !== undefined) {
      const candidate = String(argv[++i]).toLowerCase();
      const normalized = candidate === 'gles-egl' ? 'egl' : candidate;
      if (VALID_GL_MODES.has(normalized)) gl = normalized;
    } else if (arg === '--output-file' && next !== undefined) {
      outputFile = String(argv[++i]).trim();
    } else if (arg === '--duration' && next !== undefined) {
      durationSec = Math.max(0, toFiniteNumber(argv[++i], 0));
    }
  }

  return {
    antfarmUrl,
    rtspUrl,
    subRtspUrl,
    width,
    height,
    subWidth,
    subHeight,
    fps,
    gopSec,
    crf,
    maxrate,
    subMaxrate,
    preset,
    light,
    shadowSize,
    shadowSizeExplicit,
    samples,
    samplesExplicit,
    zoom,
    panX,
    panY,
    tiltX,
    tiltY,
    chromeBin,
    ffmpegBin,
    gl,
    outputFile,
    durationSec,
  };
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function findInPath(binName, envPath = process.env.PATH || '') {
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function findChromeBinary(explicitPath = '', platform = process.platform, envPath = process.env.PATH || '') {
  if (explicitPath) {
    if (explicitPath.includes(path.sep)) {
      return isExecutableFile(explicitPath) ? explicitPath : null;
    }
    return findInPath(explicitPath, envPath);
  }

  const candidates =
    platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          'chromium',
          'google-chrome',
        ]
      : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'];

  for (const candidate of candidates) {
    if (candidate.includes(path.sep)) {
      if (isExecutableFile(candidate)) return candidate;
    } else {
      const found = findInPath(candidate, envPath);
      if (found) return found;
    }
  }
  return null;
}

export function buildCameraPageUrl(config, ingestUrl, token, overrides = {}) {
  const base = String(config.antfarmUrl).replace(/\/+$/, '');
  const shadowSize = overrides.shadowSize !== undefined ? overrides.shadowSize : config.shadowSize;
  const samples = overrides.samples !== undefined ? overrides.samples : config.samples;
  const params = new URLSearchParams({
    camera: '1',
    width: String(config.width),
    height: String(config.height),
    fps: String(config.fps),
    light: String(config.light),
    shadowSize: String(shadowSize),
    samples: String(samples),
    grain: '0',
    dpr: '1',
    ingest: ingestUrl,
    token,
  });
  if (config.zoom && config.zoom !== 1) params.set('zoom', String(config.zoom));
  if (config.panX) params.set('panX', String(config.panX));
  if (config.panY) params.set('panY', String(config.panY));
  if (config.tiltX) params.set('tiltX', String(config.tiltX));
  if (config.tiltY) params.set('tiltY', String(config.tiltY));
  return `${base}/?${params.toString()}`;
}

export function buildChromeArgs(config, profileDir, glMode, pageUrl, options = {}) {
  const platform = options.platform ?? process.platform;
  const isRoot =
    options.isRoot !== undefined
      ? Boolean(options.isRoot)
      : typeof process.getuid === 'function' && process.getuid() === 0;

  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-translate',
    '--disable-default-apps',
    '--disable-component-update',
    '--metrics-recording-only',
    '--mute-audio',
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${config.width},${config.height}`,
    `--user-data-dir=${profileDir}`,
  ];

  if (platform === 'linux' && isRoot) {
    args.push('--no-sandbox');
  }

  if (platform === 'linux' && glMode === 'egl') {
    args.push(
      '--ozone-platform=headless',
      '--ignore-gpu-blocklist',
      '--disable-software-rasterizer',
      '--use-gl=angle',
      '--use-angle=gles-egl',
      '--enable-webgl'
    );
  } else if (platform === 'linux' && glMode === 'vulkan') {
    args.push(
      '--ozone-platform=headless',
      '--ignore-gpu-blocklist',
      '--disable-software-rasterizer',
      '--use-gl=angle',
      '--use-angle=vulkan',
      '--enable-features=Vulkan',
      '--enable-webgl'
    );
  } else if (glMode === 'swiftshader') {
    if (platform === 'linux') {
      args.push('--ozone-platform=headless');
    }
    args.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');
    if (platform === 'linux') {
      args.push('--enable-webgl');
    }
  } else if (platform === 'darwin' && (glMode === 'auto' || glMode === 'default')) {
    args.push('--ignore-gpu-blocklist');
  } else if (glMode !== 'default') {
    args.push('--ignore-gpu-blocklist');
  }

  args.push(pageUrl);
  return args;
}

function buildEncodeArgs(config, gopFrames, maxrate) {
  return [
    '-an',
    '-c:v', 'libx264',
    '-preset', config.preset,
    '-tune', 'zerolatency',
    '-profile:v', 'main',
    '-level', '4.0',
    '-bf', '0',
    '-g', String(gopFrames),
    '-keyint_min', String(gopFrames),
    '-sc_threshold', '0',
    '-crf', String(config.crf),
    '-maxrate', maxrate,
    '-bufsize', computeBufsize(maxrate),
    '-x264-params', 'repeat-headers=1',
  ];
}

export function buildFfmpegArgs(config) {
  const gopFrames = Math.max(1, Math.round(config.fps * config.gopSec));
  const args = ['-hide_banner', '-loglevel', 'warning'];
  if (config.outputFile) {
    args.push('-y');
  }
  args.push(
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    '-s', `${config.width}x${config.height}`,
    '-r', String(config.fps),
    '-i', 'pipe:0'
  );

  if (config.subRtspUrl && !config.outputFile) {
    const filter =
      `[0:v]vflip,split=2[main_in][sub_in];` +
      `[main_in]format=yuv420p[main_out];` +
      `[sub_in]scale=${config.subWidth}:${config.subHeight}:flags=bilinear,format=yuv420p[sub_out]`;
    args.push(
      '-filter_complex', filter,
      '-map', '[main_out]',
      ...buildEncodeArgs(config, gopFrames, config.maxrate),
      '-pkt_size', '1400', '-f', 'rtsp', '-rtsp_transport', 'tcp', config.rtspUrl,
      '-map', '[sub_out]',
      ...buildEncodeArgs(config, gopFrames, config.subMaxrate),
      '-pkt_size', '1400', '-f', 'rtsp', '-rtsp_transport', 'tcp', config.subRtspUrl
    );
  } else {
    args.push('-vf', 'vflip,format=yuv420p', ...buildEncodeArgs(config, gopFrames, config.maxrate));
    if (config.outputFile) {
      args.push(config.outputFile);
    } else {
      args.push('-pkt_size', '1400', '-f', 'rtsp', '-rtsp_transport', 'tcp', config.rtspUrl);
    }
  }
  return args;
}

function safeTokenEqual(expected, actual) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(actual || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function writeCorsHead(res, statusCode, extraHeaders = {}) {
  res.writeHead(statusCode, { ...CORS_HEADERS, ...extraHeaders });
}

async function readBodyBuffer(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.code = 'ETOOBIG';
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function readBodyIntoBuffer(req, targetBuf, expectedBytes) {
  let offset = 0;
  for await (const chunk of req) {
    if (offset + chunk.length > expectedBytes) {
      const err = new Error('Payload too large');
      err.code = 'ETOOBIG';
      throw err;
    }
    chunk.copy(targetBuf, offset);
    offset += chunk.length;
  }
  return offset;
}

async function waitForAntfarmHealth(antfarmUrl, isStopping, timeoutMs = 60000) {
  const healthUrl = `${antfarmUrl}/api/health`;
  const deadline = Date.now() + timeoutMs;
  while (!isStopping()) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return true;
    } catch {
      // retry
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for antfarm health endpoint at ${healthUrl}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function stopChildProcess(proc, { closeStdin = false, killGroup = false, timeoutMs = 3000 } = {}) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const signalProc = (sig) => {
    if (killGroup && process.platform !== 'win32' && proc.pid) {
      try {
        process.kill(-proc.pid, sig);
        return;
      } catch {
        // fall back to direct child kill
      }
    }
    try {
      proc.kill(sig);
    } catch {
      // ignore
    }
  };

  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      resolve();
    };
    proc.once('exit', finish);
    proc.once('close', finish);

    if (closeStdin && proc.stdin && !proc.stdin.destroyed) {
      try {
        proc.stdin.end();
      } catch {
        // ignore
      }
    } else {
      signalProc('SIGTERM');
    }

    const killTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        signalProc('SIGKILL');
      }
      setTimeout(finish, 300);
    }, timeoutMs);
  });
}

export function createRtspStreamer(config, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnBrowser = options.spawnBrowser !== false;
  const firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? 45000;
  const frameStallTimeoutMs = options.frameStallTimeoutMs ?? 30000;
  const expectedFrameBytes = config.width * config.height * 4;
  const token = crypto.randomBytes(16).toString('hex');
  const logger = options.logger ?? console;

  let server = null;
  let ingestUrl = '';
  let port = 0;
  let activeProfileDir = '';
  const createdProfileDirs = new Set();
  let chromeProc = null;
  let restartingChrome = false;
  let ffmpegProc = null;
  let latestFrame = null;
  const FRAME_RING_SIZE = 3;
  const frameRing = Array.from({ length: FRAME_RING_SIZE }, () => Buffer.allocUnsafe(expectedFrameBytes));
  let frameRingIdx = 0;
  const inFlightBufs = new Set();
  const fillingBufs = new Set();
  let lastFrameWallMs = 0;
  let framesReceived = 0;
  let framesWritten = 0;
  let readyInfo = null;
  let stopping = false;
  let started = false;
  let waitingDrain = false;
  let pacerTimer = null;
  let nextPaceAt = 0;
  let watchdogTimer = null;
  let ffmpegRestartTimer = null;
  let chromeRestartTimer = null;
  let firstFrameTimer = null;
  let durationTimer = null;
  let ffmpegBackoffMs = 2000;
  let chromeBackoffMs = 2000;
  let activeGlMode =
    config.gl === 'auto' ? (platform === 'linux' ? 'egl' : 'auto') : config.gl;
  let activeShadowSize = config.shadowSize;
  let activeSamples = config.samples;
  let chromeSpawnStartedAt = 0;
  let framesSinceChromeSpawn = 0;

  function clearTimer(timer) {
    if (timer) clearTimeout(timer);
    return null;
  }

  function advanceLinuxGlFallback(reason) {
    if (stopping || !spawnBrowser) return false;
    if (platform !== 'linux' || config.gl !== 'auto') {
      return false;
    }
    if (activeGlMode === 'egl') {
      activeGlMode = 'vulkan';
      logger.warn(`[rtsp] Hardware gles-egl WebGL unavailable (${reason}); trying vulkan backend.`);
      restartChromeNow();
      return true;
    }
    if (activeGlMode === 'vulkan') {
      activeGlMode = 'swiftshader';
      if (!config.shadowSizeExplicit) activeShadowSize = 512;
      if (!config.samplesExplicit) activeSamples = 0;
      logger.warn(
        `[rtsp] Hardware vulkan WebGL unavailable (${reason}); falling back to SwiftShader (shadowSize=${activeShadowSize}, samples=${activeSamples}).`
      );
      restartChromeNow();
      return true;
    }
    return false;
  }

  function handleFrameAccepted(buf) {
    latestFrame = buf;
    lastFrameWallMs = Date.now();
    framesReceived++;
    framesSinceChromeSpawn++;
    if (firstFrameTimer) {
      firstFrameTimer = clearTimer(firstFrameTimer);
    }
    if (!stopping) {
      ensureFfmpegRunning();
      ensurePacerRunning();
    }
  }

  function scheduleFfmpegRestart() {
    if (stopping || ffmpegRestartTimer || !latestFrame) return;
    const delay = ffmpegBackoffMs;
    ffmpegBackoffMs = Math.min(15000, ffmpegBackoffMs * 2);
    logger.warn(`[rtsp] Scheduling ffmpeg restart in ${delay}ms...`);
    ffmpegRestartTimer = setTimeout(() => {
      ffmpegRestartTimer = null;
      if (!stopping && latestFrame) ensureFfmpegRunning();
    }, delay);
  }

  function ensureFfmpegRunning() {
    if (stopping || ffmpegProc) return;
    const args = buildFfmpegArgs(config);
    const procStartedAt = Date.now();
    logger.log(`[rtsp] Starting ffmpeg (${config.width}x${config.height}@${config.fps}fps -> ${config.outputFile || config.rtspUrl}${config.subRtspUrl && !config.outputFile ? ` + ${config.subRtspUrl}` : ''})`);

    const proc = spawn(config.ffmpegBin, args, {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    ffmpegProc = proc;
    waitingDrain = false;

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      const text = chunk.trim();
      if (text) logger.warn(`[rtsp][ffmpeg] ${text}`);
    });

    proc.stdin.on('error', () => {
      // handled by close/exit listener
    });

    proc.once('error', (err) => {
      logger.error(`[rtsp] Failed to spawn ffmpeg (${config.ffmpegBin}): ${err.message}`);
      if (ffmpegProc === proc) {
        ffmpegProc = null;
        waitingDrain = false;
        inFlightBufs.clear();
      }
      scheduleFfmpegRestart();
    });

    proc.once('close', (code, signal) => {
      if (ffmpegProc === proc) {
        ffmpegProc = null;
        waitingDrain = false;
        inFlightBufs.clear();
      }
      if (!stopping) {
        logger.warn(`[rtsp] ffmpeg exited (code=${code}, signal=${signal})`);
        if (Date.now() - procStartedAt > 60000) ffmpegBackoffMs = 2000;
        scheduleFfmpegRestart();
      }
    });
  }

  function writePacedFrame() {
    if (stopping || !latestFrame || !ffmpegProc || !ffmpegProc.stdin) return;
    if (ffmpegProc.stdin.destroyed || !ffmpegProc.stdin.writable) return;
    if (waitingDrain) return;

    const frameRef = latestFrame;
    inFlightBufs.add(frameRef);
    const ok = ffmpegProc.stdin.write(frameRef, () => {
      inFlightBufs.delete(frameRef);
    });
    framesWritten++;
    if (!ok) {
      waitingDrain = true;
      ffmpegProc.stdin.once('drain', () => {
        waitingDrain = false;
      });
    }
  }

  function runPaceTick() {
    pacerTimer = null;
    if (stopping) return;
    const intervalMs = 1000 / config.fps;
    writePacedFrame();
    const now = Date.now();
    nextPaceAt += intervalMs;
    if (nextPaceAt < now - intervalMs) {
      nextPaceAt = now + intervalMs;
    }
    pacerTimer = setTimeout(runPaceTick, Math.max(0, nextPaceAt - now));
  }

  function ensurePacerRunning() {
    if (stopping || pacerTimer) return;
    nextPaceAt = Date.now();
    runPaceTick();
  }

  async function cleanupProfileDir(dir) {
    if (!dir) return;
    createdProfileDirs.delete(dir);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  async function spawnChrome() {
    if (stopping || !spawnBrowser || chromeProc) return;
    const chromeBin = findChromeBinary(config.chromeBin, platform);
    if (!chromeBin) {
      throw new Error('Could not locate Chromium/Chrome binary. Install chromium or pass --chrome /path/to/binary.');
    }
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'antfarm-rtsp-chrome-'));
    createdProfileDirs.add(profileDir);
    activeProfileDir = profileDir;

    const pageUrl = buildCameraPageUrl(config, ingestUrl, token, {
      shadowSize: activeShadowSize,
      samples: activeSamples,
    });
    const args = buildChromeArgs(config, profileDir, activeGlMode, pageUrl, { platform });

    logger.log(`[rtsp] Launching Chromium (${chromeBin}, gl=${activeGlMode}, shadowSize=${activeShadowSize}, samples=${activeSamples})`);
    framesSinceChromeSpawn = 0;
    chromeSpawnStartedAt = Date.now();

    const proc = spawn(chromeBin, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    chromeProc = proc;

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (/error|webgl|gpu|fail|fatal|segfault/i.test(trimmed)) {
          logger.warn(`[rtsp][chrome] ${trimmed}`);
        }
      }
    });

    if (firstFrameTimer) clearTimeout(firstFrameTimer);
    firstFrameTimer = setTimeout(() => {
      firstFrameTimer = null;
      if (stopping || chromeProc !== proc || framesSinceChromeSpawn > 0) return;
      if (!advanceLinuxGlFallback(`no frame within ${Math.round(firstFrameTimeoutMs / 1000)}s`)) {
        logger.warn(`[rtsp] No frames received within ${Math.round(firstFrameTimeoutMs / 1000)}s; restarting Chromium.`);
        restartChromeNow();
      }
    }, firstFrameTimeoutMs);

    proc.once('error', (err) => {
      logger.error(`[rtsp] Failed to spawn Chromium: ${err.message}`);
      if (chromeProc !== proc) return;
      chromeProc = null;
      if (activeProfileDir === profileDir) activeProfileDir = '';
      cleanupProfileDir(profileDir);
      if (!restartingChrome) scheduleChromeRestart();
    });

    proc.once('close', (code, signal) => {
      if (chromeProc !== proc) {
        cleanupProfileDir(profileDir);
        return;
      }
      chromeProc = null;
      if (activeProfileDir === profileDir) activeProfileDir = '';
      firstFrameTimer = clearTimer(firstFrameTimer);
      cleanupProfileDir(profileDir);
      if (stopping || restartingChrome) return;
      logger.warn(`[rtsp] Chromium exited (code=${code}, signal=${signal})`);
      if (framesSinceChromeSpawn === 0 && advanceLinuxGlFallback(`exited with code ${code}`)) {
        return;
      }
      if (Date.now() - chromeSpawnStartedAt > 60000) chromeBackoffMs = 2000;
      scheduleChromeRestart();
    });
  }

  function scheduleChromeRestart() {
    if (stopping || !spawnBrowser || chromeRestartTimer || restartingChrome) return;
    const delay = chromeBackoffMs;
    chromeBackoffMs = Math.min(15000, chromeBackoffMs * 2);
    logger.warn(`[rtsp] Restarting Chromium in ${delay}ms...`);
    chromeRestartTimer = setTimeout(() => {
      chromeRestartTimer = null;
      if (!stopping && !chromeProc && !restartingChrome) {
        spawnChrome().catch((err) => {
          logger.error(`[rtsp] Chromium restart error: ${err.message}`);
          scheduleChromeRestart();
        });
      }
    }, delay);
  }

  function restartChromeNow() {
    if (stopping || !spawnBrowser || restartingChrome) return;
    restartingChrome = true;
    const oldProc = chromeProc;
    const oldProfileDir = activeProfileDir;
    chromeProc = null;
    activeProfileDir = '';
    firstFrameTimer = clearTimer(firstFrameTimer);
    chromeRestartTimer = clearTimer(chromeRestartTimer);
    stopChildProcess(oldProc, { closeStdin: false, killGroup: true, timeoutMs: 2000 })
      .then(() => cleanupProfileDir(oldProfileDir))
      .then(() => {
        restartingChrome = false;
        if (!stopping) return spawnChrome();
      })
      .catch((err) => {
        restartingChrome = false;
        logger.error(`[rtsp] Chromium restart failed: ${err.message}`);
        scheduleChromeRestart();
      });
  }

  function createIngestServer() {
    return http.createServer(async (req, res) => {
      if (req.method === 'OPTIONS') {
        writeCorsHead(res, 204);
        res.end();
        return;
      }

      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const providedToken = urlObj.searchParams.get('token') || req.headers['x-stream-token'] || '';
      if (!safeTokenEqual(token, providedToken)) {
        writeCorsHead(res, 403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid stream token' }));
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/ready') {
        try {
          const buf = await readBodyBuffer(req, 64 * 1024);
          readyInfo = buf.length > 0 ? JSON.parse(buf.toString('utf8')) : {};
          logger.log(
            `[rtsp] Camera page ready: ${readyInfo.width}x${readyInfo.height}, webgl2=${readyInfo.webgl2}, renderer="${readyInfo.renderer}"`
          );
          writeCorsHead(res, 204);
          res.end();
          if (
            platform === 'linux' &&
            config.gl === 'auto' &&
            (activeGlMode === 'egl' || activeGlMode === 'vulkan') &&
            /swiftshader|llvmpipe|softpipe/i.test(String(readyInfo.renderer || ''))
          ) {
            advanceLinuxGlFallback(`software renderer reported: ${readyInfo.renderer}`);
          }
        } catch {
          writeCorsHead(res, 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
        }
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/error') {
        try {
          const buf = await readBodyBuffer(req, 64 * 1024);
          const payload = buf.length > 0 ? JSON.parse(buf.toString('utf8')) : {};
          const msg = String(payload.message || 'unknown browser error');
          logger.warn(`[rtsp] Browser reported error: ${msg}`);
          writeCorsHead(res, 204);
          res.end();
          advanceLinuxGlFallback(msg);
        } catch {
          writeCorsHead(res, 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
        }
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/frame') {
        const wParam = urlObj.searchParams.get('w');
        const hParam = urlObj.searchParams.get('h');
        if (wParam !== null && Number.parseInt(wParam, 10) !== config.width) {
          writeCorsHead(res, 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Unexpected frame width ${wParam}; expected ${config.width}` }));
          return;
        }
        if (hParam !== null && Number.parseInt(hParam, 10) !== config.height) {
          writeCorsHead(res, 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Unexpected frame height ${hParam}; expected ${config.height}` }));
          return;
        }
        let targetBuf = null;
        let isRingSlot = false;
        for (let i = 0; i < FRAME_RING_SIZE; i++) {
          const cand = frameRing[(frameRingIdx + i) % FRAME_RING_SIZE];
          if (cand !== latestFrame && !inFlightBufs.has(cand) && !fillingBufs.has(cand)) {
            targetBuf = cand;
            frameRingIdx = (frameRingIdx + i + 1) % FRAME_RING_SIZE;
            isRingSlot = true;
            break;
          }
        }
        if (!targetBuf) {
          targetBuf = Buffer.allocUnsafe(expectedFrameBytes);
        } else {
          fillingBufs.add(targetBuf);
        }
        try {
          const received = await readBodyIntoBuffer(req, targetBuf, expectedFrameBytes);
          if (received !== expectedFrameBytes) {
            writeCorsHead(res, 400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({ error: `Expected ${expectedFrameBytes} RGBA bytes, got ${received}` })
            );
            return;
          }
          handleFrameAccepted(targetBuf);
          writeCorsHead(res, 204);
          res.end();
        } catch (err) {
          if (err && err.code === 'ETOOBIG') {
            writeCorsHead(res, 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Frame exceeds expected ${expectedFrameBytes} bytes` }));
            return;
          }
          writeCorsHead(res, 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal ingest error' }));
        } finally {
          if (isRingSlot) fillingBufs.delete(targetBuf);
        }
        return;
      }

      writeCorsHead(res, 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
  }

  async function start() {
    if (started) return { ingestUrl, token, port };
    started = true;
    stopping = false;

    server = createIngestServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    port = addr.port;
    ingestUrl = `http://127.0.0.1:${port}`;
    logger.log(`[rtsp] Loopback ingest listening at ${ingestUrl}`);

    if (spawnBrowser) {
      await waitForAntfarmHealth(config.antfarmUrl, () => stopping);
      if (stopping) return { ingestUrl, token, port };
      await spawnChrome();

      watchdogTimer = setInterval(() => {
        if (stopping || !chromeProc || framesSinceChromeSpawn === 0) return;
        const staleMs = Date.now() - lastFrameWallMs;
        if (staleMs > frameStallTimeoutMs) {
          logger.warn(`[rtsp] No new browser frame for ${Math.round(staleMs / 1000)}s; restarting Chromium.`);
          restartChromeNow();
        }
      }, 5000);
    }

    if (config.durationSec > 0 && options.onDurationElapsed) {
      durationTimer = setTimeout(() => {
        options.onDurationElapsed();
      }, Math.round(config.durationSec * 1000));
    }

    return { ingestUrl, token, port };
  }

  async function stop() {
    if (stopping) return;
    stopping = true;

    pacerTimer = clearTimer(pacerTimer);
    ffmpegRestartTimer = clearTimer(ffmpegRestartTimer);
    chromeRestartTimer = clearTimer(chromeRestartTimer);
    firstFrameTimer = clearTimer(firstFrameTimer);
    durationTimer = clearTimer(durationTimer);
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }

    const ff = ffmpegProc;
    ffmpegProc = null;
    const ch = chromeProc;
    chromeProc = null;

    await Promise.all([
      stopChildProcess(ff, { closeStdin: true, timeoutMs: 3000 }),
      stopChildProcess(ch, { closeStdin: false, killGroup: true, timeoutMs: 3000 }),
    ]);

    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
      server = null;
    }

    const dirsToClean = Array.from(createdProfileDirs);
    activeProfileDir = '';
    await Promise.all(dirsToClean.map((dir) => cleanupProfileDir(dir)));

    logger.log(`[rtsp] Stopped cleanly (framesReceived=${framesReceived}, framesWritten=${framesWritten}).`);
  }

  return {
    config,
    token,
    get ingestUrl() {
      return ingestUrl;
    },
    getStats: () => ({
      framesReceived,
      framesWritten,
      readyInfo,
      activeGlMode,
      activeShadowSize,
      activeSamples,
    }),
    start,
    stop,
  };
}

// CLI entrypoint
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const config = parseRtspConfig();
  let exited = false;
  const streamer = createRtspStreamer(config, {
    onDurationElapsed: () => shutdown('DURATION'),
  });

  const shutdown = async (signal) => {
    if (exited) return;
    exited = true;
    console.log(`\n[rtsp] Received ${signal}, shutting down streamer...`);
    try {
      await streamer.stop();
      process.exit(0);
    } catch (err) {
      console.error('[rtsp] Shutdown error:', err);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  streamer.start().catch(async (err) => {
    console.error('[rtsp] Fatal startup error:', err.message);
    await streamer.stop().catch(() => {});
    process.exit(1);
  });
}
