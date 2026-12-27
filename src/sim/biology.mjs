import { FOOD_TYPE } from '../config.mjs';

export const DAY_SEC = 86400;

export const BIO = Object.freeze({
  CARRYING_CAPACITY: 200, // max ants + brood

  // Nest architecture & expansion bounds (calibrated to 320x210x12 mm formicarium)
  MAX_CHAMBERS: 14,
  NEST_BASE_OPEN_CELLS: 2400,
  NEST_OPEN_CELLS_PER_ANT: 165,
  NEST_OPEN_CELLS_PER_BROOD: 40,
  MAX_EXCAVATED_CELLS: 35000, // ~24% of diggable soil cross-section
  MAX_CHAMBER_RX: 19.5,
  MAX_CHAMBER_RY: 7.6,

  // Excavation realism: mandible-sized soil pellets, per-pellet loosening time, and narrow-face capacity
  // (Gravish et al. 2013; Monaenkova et al. 2015; Aguilar et al. 2018; Tschinkel 2004)
  EXCAVATE_TUNNEL_CELLS: 2, // 0.50 mm² per bite (1:1 match with 2-cell deposited spoil pellet)
  EXCAVATE_CHAMBER_CELLS: 2, // 0.50 mm² per chamber-wall bite (consistent mandible load)
  EXCAVATE_DIG_MIN_SEC: 6.5, // seconds to loosen, rake, and compact a single soil pellet in moist sand
  EXCAVATE_DIG_MAX_SEC: 13.0,
  EXCAVATE_MAX_DIGGERS_TUNNEL: 2, // narrow 8 mm tunnel face fits at most 2 workers
  EXCAVATE_MAX_DIGGERS_CHAMBER: 3, // wider chamber face fits up to 3 workers

  // Thermal reference & exponential Q10 coefficients (Lighton 1993, 1994)
  REF_TEMP_C: 21.5,
  METABOLIC_Q10: 2.1,
  BROOD_Q10: 2.2,
  LOCOMOTION_Q10: 1.6,

  // Basal energy burn per real second (reserve life if completely unfed)
  WORKER_BASAL_ENERGY_PER_SEC: 1.0 / (8.5 * DAY_SEC), // ~8.5 days base reserve
  QUEEN_ENERGY_PER_SEC: 1.0 / (19.0 * DAY_SEC), // ~19 days base reserve
  QUEEN_PROTEIN_PER_EGG: 0.24,
  QUEEN_ENERGY_PER_EGG: 0.14,

  // Activity metabolic multipliers
  MULT_REST: 0.75,
  MULT_NURSE: 1.0,
  MULT_ACTIVE: 1.35, // foraging / patrolling / digging / carrying
  MULT_STARVING: 0.6, // energy conservation when energy < 0.30

  // Crop digestion rate (fraction per second when own energy < 0.85)
  DIGEST_CARBS_PER_SEC: 0.00018,
  DIGEST_PROTEIN_PER_SEC: 0.00009,
  // Endogenous metabolic water gained from lipid/carb oxidation (Lighton 1993; Gordon et al. 2013)
  METABOLIC_WATER_PER_CARB: 0.22,

  // Hydration loss per real second in dry air; scaled by 0.25 inside humid chambers (moisture >= 0.5)
  HYDRATION_LOSS_DRY_PER_SEC: 1.0 / (5.5 * DAY_SEC),
  HYDRATION_HUMID_FACTOR: 0.25,
  HYDRATION_HUMID_THRESHOLD: 0.5,
  HYDRATION_ACTIVE_MULT: 1.35,
  HYDRATION_REST_MULT: 0.72,

  // Brood development durations (real seconds; Pogonomyrmex ~30-50d total cycle at warm temps)
  EGG_DURATION_SEC: 6.5 * DAY_SEC,
  LARVA_DURATION_SEC: 12.0 * DAY_SEC,
  PUPA_DURATION_SEC: 10.0 * DAY_SEC,
  CALLOW_HARDEN_SEC: 36 * 3600,
  LARVA_HUNGER_PER_SEC: 1.0 / (2.8 * DAY_SEC),

  // Stage-specific hygroregulation tolerances (Tschinkel 1999, 2004; Roces & Núñez 1989)
  BROOD_MOISTURE: Object.freeze({
    0: Object.freeze({ min: 0.36, optMin: 0.58, optMax: 0.85, maxDrySec: 2.0 * DAY_SEC }), // EGG
    1: Object.freeze({ min: 0.30, optMin: 0.52, optMax: 0.82, maxDrySec: 2.4 * DAY_SEC }), // LARVA
    2: Object.freeze({ min: 0.16, optMin: 0.30, optMax: 0.58, maxDrySec: 4.5 * DAY_SEC }), // PUPA
  }),

  // Queen egg laying
  QUEEN_EGG_INTERVAL_SEC: 7.5 * 3600,
  QUEEN_EGG_MIN_ENERGY: 0.55,
  QUEEN_EGG_MIN_PROTEIN: 0.35,
  QUEEN_EGG_MIN_MOISTURE: 0.35,

  // Lifespans (real seconds)
  WORKER_MIN_LIFESPAN_SEC: 95 * DAY_SEC,
  WORKER_MAX_LIFESPAN_SEC: 180 * DAY_SEC,
  QUEEN_MIN_LIFESPAN_SEC: 3650 * DAY_SEC, // ~10 years
  QUEEN_MAX_LIFESPAN_SEC: 5400 * DAY_SEC,

  // Corpses, necromones & refuse decay (Wilson et al. 1958; Choe et al. 2009)
  NECROMONE_ONSET_SEC: 4 * 3600, // 4 hours: cuticular life-cue fade & oleic acid buildup
  CORPSE_DECAY_SEC: 14 * DAY_SEC,
  SPOILED_FOOD_DECAY_SEC: 7 * DAY_SEC,
  BREAD_SPOIL_SEC: 2.5 * DAY_SEC,
  CHAFF_MIDDEN_DECAY_SEC: 5 * DAY_SEC,
  MAX_MIDDEN_CHAFF: 18,

  // Demand-driven seed husking & salivary ant-bread milling
  MILL_SEED_CHUNK: 0.50,
  MILL_HYDRATION_COST: 0.045,
  MILL_MIN_HYDRATION: 0.35,
  MILL_DURATION_SEC: 2.2,

  // Collective foraging regulation & site fidelity (Gordon 1983, 2002; Greene & Gordon 2003, 2007; Beverly et al. 2009; Prabhakar et al. 2012)
  FORAGE_STIMULUS_DECAY_SEC: 210,
  FORAGE_STIMULUS_THRESHOLD: 0.55,
  PATROL_FRESHNESS_SEC: 420,
  SITE_MEMORY_DECAY_SEC: 900,
  DIURNAL_NIGHT_LIGHT: 0.22,

  // Age polyethism thresholds (seconds)
  NURSE_MAX_AGE_SEC: 25 * DAY_SEC,
  EXCAVATOR_MAX_AGE_SEC: 58 * DAY_SEC,

  // Movement speeds (mm/s)
  WORKER_SPEED_MM_S: 7.8,
  WORKER_CARRY_SPEED_MM_S: 5.2,
  QUEEN_SPEED_MM_S: 2.3,

  // Physical radii (mm)
  TROPHALLAXIS_DIST_MM: 4.8,
  QUEEN_TROPHALLAXIS_DIST_MM: 5.6,
  ANTENNATION_DIST_MM: 4.2,
  QUEEN_ANTENNATION_DIST_MM: 5.4,
  ALLOGROOM_DIST_MM: 4.2,
  QUEEN_TEND_DIST_MM: 5.8,
  FOOD_SENSE_DIST_MM: 22.0,
  WATER_DISH_SENSE_DIST_MM: 120.0,
  CORPSE_SENSE_DIST_MM: 26.0,

  // Cuticular hydrocarbon queen-signal decay & Deneubourg nonlinear trail-choice law
  QUEEN_SIGNAL_DECAY_SEC: 900,
  TRAIL_CHOICE_K: 0.04,
  TRAIL_CHOICE_ALPHA: 2.0,
  TRAIL_FOLLOW_THRESHOLD: 0.022,
});

/**
 * Exponential Q10 thermal rate scaling relative to BIO.REF_TEMP_C, clamped to [0.45, 2.4].
 */
export function thermalScale(tempC, q10 = BIO.METABOLIC_Q10, refTempC = BIO.REF_TEMP_C) {
  const t = Number.isFinite(tempC) ? tempC : refTempC;
  const s = Math.pow(q10, (t - refTempC) / 10);
  return s < 0.45 ? 0.45 : s > 2.4 ? 2.4 : s;
}

export const FOOD_PRESETS = Object.freeze({
  [FOOD_TYPE.SEEDS]: {
    count: 6,
    spreadMM: 7.5,
    carbs: 1.0,
    protein: 0.35,
    water: 0.05,
    mass: 1.0,
    spoilSec: 21 * DAY_SEC,
    evapSec: null,
    portable: true,
    odorRangeMM: 15,
    label: 'millet and oat seeds',
  },
  [FOOD_TYPE.PROTEIN]: {
    count: 3,
    spreadMM: 5.5,
    carbs: 0.2,
    protein: 1.0,
    water: 0.35,
    mass: 1.0,
    spoilSec: 5 * DAY_SEC,
    evapSec: null,
    portable: true,
    odorRangeMM: 24,
    label: 'insect protein morsels',
  },
  [FOOD_TYPE.HONEY]: {
    count: 1,
    spreadMM: 0,
    carbs: 1.0,
    protein: 0.0,
    water: 0.75,
    mass: 2.2,
    spoilSec: 3 * DAY_SEC,
    evapSec: null,
    portable: false,
    odorRangeMM: 28,
    label: 'a honeydew droplet',
  },
  [FOOD_TYPE.WATER]: {
    count: 1,
    spreadMM: 0,
    carbs: 0.0,
    protein: 0.0,
    water: 1.0,
    mass: 1.0,
    spoilSec: null,
    evapSec: 28,
    portable: false,
    odorRangeMM: 18,
    label: 'fresh water',
  },
  [FOOD_TYPE.BREAD]: {
    count: 1,
    spreadMM: 0,
    carbs: 1.25,
    protein: 0.55,
    water: 0.32,
    mass: 0.75,
    spoilSec: 2.5 * DAY_SEC,
    evapSec: null,
    portable: true,
    odorRangeMM: 16,
    label: 'ant bread',
  },
  [FOOD_TYPE.CHAFF]: {
    count: 1,
    spreadMM: 0,
    carbs: 0.0,
    protein: 0.0,
    water: 0.0,
    mass: 0.45,
    spoilSec: null,
    evapSec: null,
    portable: true,
    odorRangeMM: 0,
    label: 'seed chaff',
  },
});

/**
 * Compute real-clock indoor ambient light level (0..1), phase name, and room temperature (C).
 */
export function computeEnvironment(wallDate = new Date()) {
  const hour =
    wallDate.getHours() +
    wallDate.getMinutes() / 60 +
    wallDate.getSeconds() / 3600;

  // Daylight curve: dim at night (~0.08), dawn around 6-8, peak midday 12-16, dusk 18-20
  let light;
  let phase;
  if (hour >= 5.5 && hour < 7.8) {
    const t = (hour - 5.5) / 2.3;
    light = 0.08 + smooth01(t) * 0.62;
    phase = 'dawn';
  } else if (hour >= 7.8 && hour < 17.5) {
    const mid = 1 - Math.abs(hour - 12.65) / 6.5;
    light = 0.72 + Math.max(0, mid) * 0.28;
    phase = 'day';
  } else if (hour >= 17.5 && hour < 20.5) {
    const t = (hour - 17.5) / 3.0;
    light = 0.72 - smooth01(t) * 0.64;
    phase = 'dusk';
  } else {
    light = 0.08;
    phase = 'night';
  }

  // Indoor room temperature: ~19.5°C around 5:00 to ~23.5°C around 15:00
  const thermalPhase = ((hour - 5) / 24) * Math.PI * 2;
  const tempC = 21.5 - 2.0 * Math.cos(thermalPhase);

  return {
    light: Number(light.toFixed(3)),
    phase,
    tempC: Number(tempC.toFixed(1)),
    hour: Number(hour.toFixed(2)),
  };
}

function smooth01(t) {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}
