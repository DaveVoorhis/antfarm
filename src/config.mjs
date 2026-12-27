import path from 'node:path';

export const WORLD = Object.freeze({
  WIDTH_MM: 320,
  HEIGHT_MM: 210,
  SURFACE_Y_MM: 46,
  CELLS_PER_MM: 2,
  GRID_W: 640, // WIDTH_MM * CELLS_PER_MM
  GRID_H: 420, // HEIGHT_MM * CELLS_PER_MM
  FIELD_SCALE: 4, // 4 terrain cells = 2 mm per field cell
  FIELD_W: 160,
  FIELD_H: 105,
  CELL_MM: 0.5,
  FIELD_MM: 2.0,
  DEPTH_MM: 12,
  WALL_MARGIN_MM: 6,
});

export const SOIL = Object.freeze({
  AIR: 0,
  SAND: 1,
  LOAM: 2,
  CLAY: 3,
  GRAVEL: 4,
  STONE: 5,
  SPOIL: 6,
});

export const CASTE = Object.freeze({
  QUEEN: 0,
  WORKER: 1,
});

export const BROOD_STAGE = Object.freeze({
  EGG: 0,
  LARVA: 1,
  PUPA: 2,
});

export const FOOD_TYPE = Object.freeze({
  SEEDS: 'seeds',
  PROTEIN: 'protein',
  HONEY: 'honey',
  WATER: 'water',
  BREAD: 'bread',
  CHAFF: 'chaff',
});

export const ANT_STATE = Object.freeze({
  REST: 'REST',
  NURSE: 'NURSE',
  PATROL: 'PATROL',
  FORAGE: 'FORAGE',
  HARVEST: 'HARVEST',
  RETURN_FOOD: 'RETURN_FOOD',
  TROPHALLAXIS: 'TROPHALLAXIS',
  EXCAVATE_SEEK: 'EXCAVATE_SEEK',
  EXCAVATE_DIG: 'EXCAVATE_DIG',
  CARRY_SPOIL: 'CARRY_SPOIL',
  NECROPHORESIS: 'NECROPHORESIS',
  DRINK: 'DRINK',
  DEAD: 'DEAD',
});

export const CARRY = Object.freeze({
  NONE: 0,
  SOIL: 1,
  SEED: 2,
  PROTEIN: 3,
  EGG: 4,
  LARVA: 5,
  PUPA: 6,
  CORPSE: 7,
  BREAD: 8,
  CHAFF: 9,
});

export const SIM_DEFAULTS = Object.freeze({
  TICK_MS: 50, // 20 Hz smooth headless step
  STREAM_INTERVAL_MS: 50, // 20 Hz lockstep SSE updates to connected browsers
  DIFF_LOG_MAX: 2000,
  EVENT_LOG_MAX: 80,
  MAX_DT_SEC: 2.0,
});

function parsePositiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parsePort(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : fallback;
}

export function parseConfig(argv = process.argv.slice(2), env = process.env) {
  let host = env.ANTFARM_HOST || '0.0.0.0';
  let port = parsePort(env.ANTFARM_PORT, 3000);
  let dataDir = env.ANTFARM_DATA_DIR || './data';
  let saveIntervalSec = parsePositiveNumber(env.ANTFARM_SAVE_INTERVAL, 30);
  let timeScale = parsePositiveNumber(env.ANTFARM_TIME_SCALE, 1.0);
  let reset = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--reset') {
      reset = true;
    } else if (arg === '--host' && i + 1 < argv.length) {
      host = argv[++i];
    } else if (arg === '--port' && i + 1 < argv.length) {
      port = parsePort(argv[++i], port);
    } else if (arg === '--data-dir' && i + 1 < argv.length) {
      dataDir = argv[++i];
    } else if (arg === '--save-interval' && i + 1 < argv.length) {
      saveIntervalSec = parsePositiveNumber(argv[++i], saveIntervalSec);
    } else if (arg === '--time-scale' && i + 1 < argv.length) {
      timeScale = parsePositiveNumber(argv[++i], timeScale);
    }
  }

  return {
    host,
    port,
    dataDir: path.resolve(dataDir),
    saveIntervalSec,
    timeScale,
    reset,
  };
}
