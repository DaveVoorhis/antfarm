import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  computeBufsize,
  parseRtspConfig,
  buildCameraPageUrl,
  buildChromeArgs,
  buildFfmpegArgs,
  createRtspStreamer,
} from '../src/rtsp-streamer.mjs';

const execFileAsync = promisify(execFile);

const silentLogger = {
  log: () => {},
  warn: () => {},
  error: () => {},
};

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'antfarm-rtsp-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('parseRtspConfig parses defaults, env vars, CLI overrides, clamping, and even rounding', () => {
  const defaults = parseRtspConfig([], {});
  assert.equal(defaults.antfarmUrl, 'http://127.0.0.1:3000');
  assert.equal(defaults.rtspUrl, 'rtsp://127.0.0.1:8554/antfarm');
  assert.equal(defaults.subRtspUrl, '');
  assert.equal(defaults.width, 960);
  assert.equal(defaults.height, 630);
  assert.equal(defaults.subWidth, 640);
  assert.equal(defaults.subHeight, 420);
  assert.equal(defaults.fps, 10);
  assert.equal(defaults.gopSec, 2);
  assert.equal(defaults.crf, 23);
  assert.equal(defaults.maxrate, '1800k');
  assert.equal(defaults.subMaxrate, '600k');
  assert.equal(defaults.preset, 'veryfast');
  assert.equal(defaults.light, 'auto');
  assert.equal(defaults.shadowSize, 1024);
  assert.equal(defaults.shadowSizeExplicit, false);
  assert.equal(defaults.samples, 2);
  assert.equal(defaults.samplesExplicit, false);
  assert.equal(defaults.gl, 'auto');

  const fromEnv = parseRtspConfig([], {
    ANTFARM_URL: 'http://127.0.0.1:3100/',
    ANTFARM_RTSP_WIDTH: '961',
    ANTFARM_RTSP_HEIGHT: '631',
    ANTFARM_RTSP_FPS: '99',
    ANTFARM_RTSP_CRF: '10',
    ANTFARM_RTSP_LIGHT: 'auto-red',
    ANTFARM_RTSP_SHADOW_SIZE: '512',
    ANTFARM_RTSP_SAMPLES: '0',
    ANTFARM_RTSP_SUB_URL: 'rtsp://127.0.0.1:8554/antfarm_sub',
  });
  assert.equal(fromEnv.antfarmUrl, 'http://127.0.0.1:3100');
  assert.equal(fromEnv.width, 960);
  assert.equal(fromEnv.height, 630);
  assert.equal(fromEnv.fps, 30);
  assert.equal(fromEnv.crf, 14);
  assert.equal(fromEnv.light, 'auto-red');
  assert.equal(fromEnv.shadowSize, 512);
  assert.equal(fromEnv.shadowSizeExplicit, true);
  assert.equal(fromEnv.samples, 0);
  assert.equal(fromEnv.samplesExplicit, true);
  assert.equal(fromEnv.subRtspUrl, 'rtsp://127.0.0.1:8554/antfarm_sub');

  const fromCli = parseRtspConfig(
    [
      '--width', '1281',
      '--height', '841',
      '--fps', '0',
      '--crf', '40',
      '--light', 'invalid',
      '--gl', 'swiftshader',
      '--zoom', '2.5',
      '--pan-x', '-12',
      '--pan-y', '8',
      '--tilt-x', '25',
      '--tilt-y', '-20',
      '--output-file', '/tmp/test.ts',
      '--duration', '5',
    ],
    { ANTFARM_RTSP_LIGHT: 'red' }
  );
  assert.equal(fromCli.width, 1280);
  assert.equal(fromCli.height, 840);
  assert.equal(fromCli.fps, 1);
  assert.equal(fromCli.crf, 35);
  assert.equal(fromCli.light, 'red');
  assert.equal(fromCli.gl, 'swiftshader');
  assert.equal(fromCli.zoom, 2.5);
  assert.equal(fromCli.panX, -12);
  assert.equal(fromCli.panY, 8);
  assert.equal(fromCli.tiltX, 16);
  assert.equal(fromCli.tiltY, -11);
  assert.equal(fromCli.outputFile, '/tmp/test.ts');
  assert.equal(fromCli.durationSec, 5);

  const glesAlias = parseRtspConfig(['--gl', 'gles-egl'], {});
  assert.equal(glesAlias.gl, 'egl');
  const vulkanMode = parseRtspConfig([], { ANTFARM_RTSP_GL: 'vulkan' });
  assert.equal(vulkanMode.gl, 'vulkan');
});

test('computeBufsize doubles k and M bitrates cleanly', () => {
  assert.equal(computeBufsize('1800k'), '3600k');
  assert.equal(computeBufsize('600k'), '1200k');
  assert.equal(computeBufsize('2M'), '4M');
  assert.equal(computeBufsize('1.5m'), '3M');
  assert.equal(computeBufsize('invalid'), '3600k');
});

test('buildCameraPageUrl encodes tight-crop parameters and optional view overrides', () => {
  const baseCfg = parseRtspConfig([], {});
  const urlStr = buildCameraPageUrl(baseCfg, 'http://127.0.0.1:41234', 'abc123');
  const url = new URL(urlStr);
  assert.equal(url.origin, 'http://127.0.0.1:3000');
  assert.equal(url.searchParams.get('camera'), '1');
  assert.equal(url.searchParams.get('width'), '960');
  assert.equal(url.searchParams.get('height'), '630');
  assert.equal(url.searchParams.get('fps'), '10');
  assert.equal(url.searchParams.get('light'), 'auto');
  assert.equal(url.searchParams.get('shadowSize'), '1024');
  assert.equal(url.searchParams.get('samples'), '2');
  assert.equal(url.searchParams.get('grain'), '0');
  assert.equal(url.searchParams.get('dpr'), '1');
  assert.equal(url.searchParams.get('ingest'), 'http://127.0.0.1:41234');
  assert.equal(url.searchParams.get('token'), 'abc123');
  assert.equal(url.searchParams.has('zoom'), false);

  const zoomedCfg = parseRtspConfig(['--zoom', '2', '--pan-x', '10', '--tilt-y', '-4'], {});
  const zoomedUrl = new URL(
    buildCameraPageUrl(zoomedCfg, 'http://127.0.0.1:41234', 'tok', { shadowSize: 512, samples: 0 })
  );
  assert.equal(zoomedUrl.searchParams.get('shadowSize'), '512');
  assert.equal(zoomedUrl.searchParams.get('samples'), '0');
  assert.equal(zoomedUrl.searchParams.get('zoom'), '2');
  assert.equal(zoomedUrl.searchParams.get('panX'), '10');
  assert.equal(zoomedUrl.searchParams.get('tiltY'), '-4');
});

test('buildChromeArgs handles Linux egl/swiftshader, root --no-sandbox, and macOS modes', () => {
  const cfg = parseRtspConfig(['--width', '960', '--height', '630'], {});
  const linuxEgl = buildChromeArgs(cfg, '/tmp/prof', 'egl', 'http://127.0.0.1:3000/?camera=1', {
    platform: 'linux',
    isRoot: false,
  });
  assert.ok(linuxEgl.includes('--headless=new'));
  assert.ok(linuxEgl.includes('--ozone-platform=headless'));
  assert.ok(linuxEgl.includes('--disable-software-rasterizer'));
  assert.ok(linuxEgl.includes('--use-angle=gles-egl'));
  assert.ok(linuxEgl.includes('--enable-webgl'));
  assert.ok(!linuxEgl.includes('--no-sandbox'));
  assert.equal(linuxEgl[linuxEgl.length - 1], 'http://127.0.0.1:3000/?camera=1');

  const linuxVulkan = buildChromeArgs(cfg, '/tmp/prof', 'vulkan', 'http://127.0.0.1:3000/?camera=1', {
    platform: 'linux',
    isRoot: false,
  });
  assert.ok(linuxVulkan.includes('--ozone-platform=headless'));
  assert.ok(linuxVulkan.includes('--disable-software-rasterizer'));
  assert.ok(linuxVulkan.includes('--use-angle=vulkan'));
  assert.ok(linuxVulkan.includes('--enable-features=Vulkan'));
  assert.ok(linuxVulkan.includes('--enable-webgl'));

  const linuxRootSwift = buildChromeArgs(cfg, '/tmp/prof', 'swiftshader', 'http://127.0.0.1:3000/?camera=1', {
    platform: 'linux',
    isRoot: true,
  });
  assert.ok(linuxRootSwift.includes('--ozone-platform=headless'));
  assert.ok(linuxRootSwift.includes('--no-sandbox'));
  assert.ok(linuxRootSwift.includes('--use-angle=swiftshader'));
  assert.ok(linuxRootSwift.includes('--enable-unsafe-swiftshader'));

  const macAuto = buildChromeArgs(cfg, '/tmp/prof', 'auto', 'http://127.0.0.1:3000/?camera=1', {
    platform: 'darwin',
    isRoot: false,
  });
  assert.ok(macAuto.includes('--ignore-gpu-blocklist'));
  assert.ok(!macAuto.includes('--use-angle=gles-egl'));
});

test('buildFfmpegArgs builds single RTSP, dual RTSP, and file output pipelines', () => {
  const singleCfg = parseRtspConfig([], {});
  const singleArgs = buildFfmpegArgs(singleCfg);
  assert.ok(singleArgs.includes('vflip,format=yuv420p'));
  assert.ok(singleArgs.includes('libx264'));
  assert.ok(singleArgs.includes('-bf') && singleArgs[singleArgs.indexOf('-bf') + 1] === '0');
  assert.ok(singleArgs.includes('-g') && singleArgs[singleArgs.indexOf('-g') + 1] === '20');
  assert.ok(singleArgs.includes('repeat-headers=1'));
  assert.deepEqual(singleArgs.slice(-7), ['-pkt_size', '1400', '-f', 'rtsp', '-rtsp_transport', 'tcp', 'rtsp://127.0.0.1:8554/antfarm']);

  const dualCfg = parseRtspConfig(['--sub-rtsp-url', 'rtsp://127.0.0.1:8554/antfarm_sub'], {});
  const dualArgs = buildFfmpegArgs(dualCfg);
  assert.ok(dualArgs.includes('-filter_complex'));
  const filterIdx = dualArgs.indexOf('-filter_complex');
  assert.match(dualArgs[filterIdx + 1], /vflip,split=2/);
  assert.match(dualArgs[filterIdx + 1], /scale=640:420:flags=bilinear/);
  assert.ok(dualArgs.includes('-pkt_size') && dualArgs[dualArgs.indexOf('-pkt_size') + 1] === '1400');
  assert.deepEqual(dualArgs.slice(-7), ['-pkt_size', '1400', '-f', 'rtsp', '-rtsp_transport', 'tcp', 'rtsp://127.0.0.1:8554/antfarm_sub']);
  assert.ok(dualArgs.includes('rtsp://127.0.0.1:8554/antfarm'));
  assert.ok(dualArgs.includes('rtsp://127.0.0.1:8554/antfarm_sub'));

  const fileCfg = parseRtspConfig(['--output-file', '/tmp/out.ts'], {});
  const fileArgs = buildFfmpegArgs(fileCfg);
  assert.ok(fileArgs.includes('-y'));
  assert.equal(fileArgs[fileArgs.length - 1], '/tmp/out.ts');
  assert.ok(!fileArgs.includes('rtsp'));
});

test('createRtspStreamer enforces token/CORS/size validation and encodes valid H.264 stream', async () => {
  await withTempDir(async (dir) => {
    const outFile = path.join(dir, 'sample.ts');
    const width = 128;
    const height = 84;
    const fps = 10;
    const cfg = parseRtspConfig([
      '--width', String(width),
      '--height', String(height),
      '--fps', String(fps),
      '--output-file', outFile,
    ]);
    const streamer = createRtspStreamer(cfg, { spawnBrowser: false, logger: silentLogger });
    const { ingestUrl, token } = await streamer.start();

    try {
      // CORS preflight
      const optRes = await fetch(`${ingestUrl}/frame`, { method: 'OPTIONS' });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

      // Auth rejection
      const badTokRes = await fetch(`${ingestUrl}/frame?token=wrong&w=${width}&h=${height}`, {
        method: 'POST',
        body: new Uint8Array(width * height * 4),
      });
      assert.equal(badTokRes.status, 403);

      // Invalid byte length rejection
      const badSizeRes = await fetch(`${ingestUrl}/frame?token=${token}&w=${width}&h=${height}`, {
        method: 'POST',
        body: new Uint8Array(100),
      });
      assert.equal(badSizeRes.status, 400);

      // Invalid dimension query param rejection
      const badDimRes = await fetch(`${ingestUrl}/frame?token=${token}&w=${width + 2}&h=${height}`, {
        method: 'POST',
        body: new Uint8Array(width * height * 4),
      });
      assert.equal(badDimRes.status, 400);

      // Ready endpoint accepted
      const readyRes = await fetch(`${ingestUrl}/ready?token=${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ width, height, webgl2: true, renderer: 'synthetic-test' }),
      });
      assert.equal(readyRes.status, 204);

      // Feed synthetic RGBA frames for ~1.5s; CFR pacer writes steady stream to ffmpeg
      const frame = new Uint8Array(width * height * 4);
      for (let i = 0; i < 6; i++) {
        for (let p = 0; p < frame.length; p += 4) {
          frame[p] = (40 + i * 30) & 0xff;
          frame[p + 1] = 120;
          frame[p + 2] = 80;
          frame[p + 3] = 255;
        }
        const res = await fetch(`${ingestUrl}/frame?token=${token}&w=${width}&h=${height}`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: frame,
        });
        assert.equal(res.status, 204);
        await new Promise((r) => setTimeout(r, 250));
      }
    } finally {
      await streamer.stop();
    }

    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,pix_fmt,width,height,has_b_frames,avg_frame_rate',
      '-of', 'json',
      outFile,
    ]);
    const info = JSON.parse(stdout);
    assert.ok(Array.isArray(info.streams) && info.streams.length === 1);
    const s = info.streams[0];
    assert.equal(s.codec_name, 'h264');
    assert.equal(s.pix_fmt, 'yuv420p');
    assert.equal(s.width, width);
    assert.equal(s.height, height);
    assert.equal(s.has_b_frames, 0);
    const [num, den] = String(s.avg_frame_rate).split('/').map(Number);
    const measuredFps = den > 0 ? num / den : 0;
    assert.ok(measuredFps >= 8 && measuredFps <= 12, `expected ~${fps} fps, got ${measuredFps}`);
  });
});
