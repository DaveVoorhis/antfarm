import * as THREE from './vendor/three.module.js';
import { variantBaseRGB } from './textures.js';
import { getFoodDimensionsMM } from './food-visuals.js';
import {
  createLoftX,
  createLoftY,
  createCurvedMandibleGeometry,
  createCurvedBristleGeometry,
  mergeGeometries,
} from './geo-utils.js';
import { getChitinAssets } from './chitin-materials.js';
import { getMacroPropAssets } from './macro-props.js';

const CARRY = {
  NONE: 0,
  SOIL: 1,
  SEED: 2,
  PROTEIN: 3,
  EGG: 4,
  LARVA: 5,
  PUPA: 6,
  CORPSE: 7,
};

// Orientation hysteresis & continuous turn framing per ant (zero pop across 0/0.5/1.0)
const facingLeftById = new Map();
const turnCacheById = new Map();
const visStateById = new Map();

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(t) {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

function turnEase(tp) {
  const c = clamp(tp, 0, 1);
  return 0.70 * c + 0.30 * (c * c * (3 - 2 * c));
}

function wrapAngleLocal(a) {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function angleDiff(a, b) {
  return wrapAngleLocal(b - a);
}

function lerpAngleLocal(a, b, t) {
  return a + angleDiff(a, b) * t;
}

// --- Shared Sculpted Anatomical Geometries & PBR Chitin Assets ---
let shared = null;

function buildCraniumGeometry(isQueen, detail) {
  const radSegs = detail === 'macro' ? 22 : 12;
  const hRx = isQueen ? 0.225 : 0.21;
  const hRy = isQueen ? 0.228 : 0.205;
  const hRz = isQueen ? 0.235 : 0.215;

  const rings = [
    { x: -hRx * 0.96, y: hRy * 0.04, ry: hRy * 0.34, rz: hRz * 0.42, heartTop: 0.24, u: 0.0 },
    { x: -hRx * 0.72, y: hRy * 0.10, ry: hRy * 0.88, rz: hRz * 0.92, heartTop: 0.34, flattenBot: 0.16, u: 0.16 },
    { x: -hRx * 0.36, y: hRy * 0.06, ry: hRy * 1.04, rz: hRz * 1.06, heartTop: 0.28, flattenBot: 0.22, u: 0.36 },
    { x: 0.0, y: 0.02, ry: hRy * 0.98, rz: hRz * 0.98, heartTop: 0.12, flattenBot: 0.24, u: 0.56 },
    { x: hRx * 0.38, y: -hRy * 0.06, ry: hRy * 0.82, rz: hRz * 0.84, flattenBot: 0.26, u: 0.74 },
    { x: hRx * 0.72, y: -hRy * 0.16, ry: hRy * 0.58, rz: hRz * 0.68, flattenBot: 0.32, u: 0.89 },
    { x: hRx * 0.96, y: -hRy * 0.24, ry: hRy * 0.24, rz: hRz * 0.48, flattenBot: 0.25, u: 1.0 },
  ];
  const skull = createLoftX(rings, radSegs, { caps: true, capInset: 0.002 });
  if (detail !== 'macro') return skull;

  // Raised frontal carinae ridges flanking antennal sockets + clypeal front rim
  const parts = [skull];
  for (const side of [-1, 1]) {
    const ridge = new THREE.CapsuleGeometry(0.016, hRx * 0.42, 4, 6);
    ridge.rotateZ(Math.PI * 0.5 - 0.35);
    ridge.translate(hRx * 0.44, hRy * 0.20, side * hRz * 0.26);
    parts.push(ridge);
  }
  const clypeus = new THREE.SphereGeometry(0.068, 10, 7);
  clypeus.scale(0.85, 0.55, 1.85);
  clypeus.translate(hRx * 0.78, -hRy * 0.24, 0);
  parts.push(clypeus);

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function buildMesosomaGeometry(isQueen, detail) {
  const radSegs = detail === 'macro' ? 20 : 12;
  const parts = [];

  if (isQueen) {
    // Vaulted high-convex queen flight-muscle mesosoma (pronotum -> scutum -> scutellum -> propodeum)
    const rings = [
      { x: -0.22, y: 0.04, ry: 0.085, rz: 0.095, u: 0.0 },
      { x: -0.14, y: 0.09, ry: 0.145, rz: 0.155, flattenBot: 0.24, u: 0.14 },
      { x: -0.02, y: 0.15, ry: 0.205, rz: 0.195, flattenBot: 0.22, u: 0.34 },
      { x: 0.10, y: 0.18, ry: 0.240, rz: 0.215, flattenBot: 0.20, u: 0.54 },
      { x: 0.22, y: 0.16, ry: 0.220, rz: 0.205, flattenBot: 0.22, u: 0.74 },
      { x: 0.31, y: 0.11, ry: 0.150, rz: 0.155, flattenBot: 0.22, u: 0.90 },
      { x: 0.37, y: 0.075, ry: 0.072, rz: 0.080, u: 1.0 },
    ];
    parts.push(createLoftX(rings, radSegs, { caps: true, capInset: 0.002 }));

    // Blunt queen propodeal teeth
    for (const side of [-1, 1]) {
      const tooth = createLoftY([
        { y: 0, rx: 0.036, rz: 0.028 },
        { y: 0.55, x: -0.008, rx: 0.020, rz: 0.018 },
        { y: 1.0, x: -0.018, rx: 0.006, rz: 0.006 },
      ], 6);
      tooth.scale(1, 0.072, 1);
      tooth.rotateZ(0.85);
      tooth.rotateX(side * 0.26);
      tooth.translate(-0.15, 0.15, side * 0.068);
      parts.push(tooth);
    }
  } else {
    // Continuous worker mesosoma (propodeum -> metanotal groove -> mesonotum -> broad pronotum -> collar)
    const rings = [
      { x: -0.185, y: 0.04, ry: 0.062, rz: 0.068, u: 0.0 },
      { x: -0.115, y: 0.085, ry: 0.112, rz: 0.112, flattenBot: 0.26, u: 0.14 },
      { x: -0.035, y: 0.090, ry: 0.102, rz: 0.104, flattenBot: 0.24, u: 0.30 }, // metanotal groove dip
      { x: 0.050, y: 0.105, ry: 0.116, rz: 0.114, flattenBot: 0.22, u: 0.48 },
      { x: 0.150, y: 0.115, ry: 0.136, rz: 0.134, flattenBot: 0.22, u: 0.66 },
      { x: 0.245, y: 0.110, ry: 0.138, rz: 0.138, flattenBot: 0.24, u: 0.82 },
      { x: 0.320, y: 0.085, ry: 0.090, rz: 0.096, u: 0.94 },
      { x: 0.355, y: 0.070, ry: 0.054, rz: 0.058, u: 1.0 },
    ];
    parts.push(createLoftX(rings, radSegs, { caps: true, capInset: 0.002 }));

    // Curved tapered propodeal spines (signature of Pogonomyrmex barbatus)
    for (const side of [-1, 1]) {
      const spine = createLoftY([
        { y: 0, rx: 0.030, rz: 0.026 },
        { y: 0.45, x: -0.012, rx: 0.018, rz: 0.016 },
        { y: 0.82, x: -0.030, rx: 0.009, rz: 0.008 },
        { y: 1.0, x: -0.044, rx: 0.003, rz: 0.003 },
      ], detail === 'macro' ? 8 : 5);
      spine.scale(1, 0.135, 1);
      spine.rotateZ(0.76);
      spine.rotateX(side * 0.26);
      spine.translate(-0.125, 0.135, side * 0.056);
      parts.push(spine);
    }
  }

  // Subtle coxal socket swellings in macro detail
  if (detail === 'macro') {
    const sockets = [
      [0.22, -0.015, 0.095],
      [0.01, -0.022, 0.110],
      [-0.14, -0.012, 0.095],
    ];
    for (const [sx, sy, sz] of sockets) {
      for (const side of [-1, 1]) {
        const s = new THREE.SphereGeometry(0.048, 8, 6);
        s.scale(1.15, 0.85, 0.85);
        s.translate(sx, sy, side * sz);
        parts.push(s);
      }
    }
  }

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function buildPetioleGeometry() {
  // Pedunculate petiole with peaked triangular dorsal node
  const rings = [
    { x: -0.105, y: 0.0, ry: 0.048, rz: 0.052, u: 0.0 },
    { x: -0.055, y: 0.015, ry: 0.092, rz: 0.072, u: 0.35 },
    { x: -0.025, y: 0.032, ry: 0.116, rz: 0.078, flattenBot: 0.28, u: 0.56 },
    { x: 0.018, y: 0.008, ry: 0.068, rz: 0.062, u: 0.82 },
    { x: 0.045, y: 0.0, ry: 0.042, rz: 0.046, u: 1.0 },
  ];
  return createLoftX(rings, 14, { caps: true, capInset: 0.001 });
}

function buildPostPetioleGeometry() {
  // Bell-shaped postpetiole joining seamlessly into gaster socket
  const rings = [
    { x: -0.085, y: 0.005, ry: 0.092, rz: 0.098, u: 0.0 },
    { x: -0.025, y: 0.020, ry: 0.118, rz: 0.108, flattenBot: 0.26, u: 0.42 },
    { x: 0.025, y: 0.008, ry: 0.082, rz: 0.076, u: 0.78 },
    { x: 0.055, y: 0.0, ry: 0.052, rz: 0.052, u: 1.0 },
  ];
  return createLoftX(rings, 14, { caps: true, capInset: 0.001 });
}

/**
 * Teardrop-ovate overlapping-plate gaster along X (u=0 anterior socket -> u=1 tapered sting apex).
 */
function buildGasterGeometry(detail) {
  const radSegs = detail === 'macro' ? 24 : 12;
  // Subtle physical stepped ridges at tergite borders (T1..T5 along u)
  const rings = [
    { x: 0.96, y: 0.0, ry: 0.24, rz: 0.26, u: 0.0 },
    { x: 0.76, y: 0.04, ry: 0.78, rz: 0.80, flattenBot: 0.16, u: 0.14 },
    { x: 0.36, y: 0.05, ry: 0.99, rz: 1.00, flattenBot: 0.18, u: 0.32 },
    { x: 0.10, y: 0.04, ry: 1.02, rz: 1.02, flattenBot: 0.18, u: 0.44 }, // T1 posterior lip
    { x: 0.07, y: 0.035, ry: 0.97, rz: 0.97, flattenBot: 0.18, u: 0.45 },
    { x: -0.26, y: 0.00, ry: 0.92, rz: 0.93, flattenBot: 0.15, u: 0.64 }, // T2 lip
    { x: -0.29, y: -0.005, ry: 0.87, rz: 0.88, flattenBot: 0.15, u: 0.65 },
    { x: -0.58, y: -0.04, ry: 0.74, rz: 0.74, u: 0.79 }, // T3 lip
    { x: -0.61, y: -0.045, ry: 0.69, rz: 0.69, u: 0.80 },
    { x: -0.82, y: -0.08, ry: 0.48, rz: 0.48, u: 0.90 }, // T4 lip
    { x: -0.98, y: -0.11, ry: 0.16, rz: 0.16, u: 0.98 },
    { x: -1.04, y: -0.12, ry: 0.04, rz: 0.04, u: 1.0 }, // tapered sting tip
  ];
  return createLoftX(rings, radSegs, { caps: true, capInset: 0.002 });
}

function buildCoxaGeometry() {
  return createLoftY([
    { y: 0.0, rx: 0.62, rz: 0.62 },
    { y: 0.35, rx: 1.25, rz: 1.15 },
    { y: 0.72, rx: 1.05, rz: 0.98 },
    { y: 1.0, rx: 0.68, rz: 0.68 },
  ], 10);
}

function buildFemurGeometry(detail) {
  const segs = detail === 'macro' ? 12 : 7;
  // Unit height (y=0..1), arches dorsally along local +X with swollen muscular belly
  return createLoftY([
    { y: 0.0, x: 0.0, rx: 0.62, rz: 0.62 }, // basal trochanter
    { y: 0.14, x: 0.18, rx: 0.78, rz: 0.72 },
    { y: 0.38, x: 0.42, rx: 1.26, rz: 1.05 }, // swollen mid-belly
    { y: 0.64, x: 0.38, rx: 1.18, rz: 0.98 },
    { y: 0.86, x: 0.16, rx: 0.88, rz: 0.82 },
    { y: 1.0, x: 0.0, rx: 0.80, rz: 0.80 }, // distal knee condyle
  ], segs);
}

function buildTibiaGeometry(detail) {
  const segs = detail === 'macro' ? 10 : 7;
  const shaft = createLoftY([
    { y: 0.0, rx: 0.72, rz: 0.72 },
    { y: 0.25, x: -0.06, rx: 0.78, rz: 0.76 },
    { y: 0.65, x: -0.08, rx: 0.98, rz: 0.92 },
    { y: 0.92, x: -0.02, rx: 1.15, rz: 1.08 },
    { y: 1.0, rx: 0.82, rz: 0.82 },
  ], segs);
  if (detail !== 'macro') return shaft;

  // Curved distal apical tibial spur protruding toward local -X
  const spur = new THREE.ConeGeometry(0.32, 0.24, 5);
  spur.translate(0, 0.12, 0);
  spur.rotateZ(Math.PI * 0.76);
  spur.translate(-0.78, 0.94, 0);
  const merged = mergeGeometries([shaft, spur]);
  shaft.dispose();
  spur.dispose();
  return merged;
}

function buildTarsusGeometry(detail) {
  if (detail !== 'macro') {
    return createLoftY([
      { y: 0.0, rx: 0.95, rz: 0.95 },
      { y: 0.55, x: 0.14, rx: 0.82, rz: 0.82 },
      { y: 1.0, x: 0.0, rx: 0.55, rz: 0.55 },
    ], 6);
  }
  const parts = [];
  // 5-bead arched tarsomere chain ending in tiny paired pretarsal claws
  const beads = [
    { y0: 0.00, y1: 0.28, x0: 0.00, x1: 0.16, r: 0.95 },
    { y0: 0.26, y1: 0.48, x0: 0.16, x1: 0.22, r: 0.86 },
    { y0: 0.46, y1: 0.66, x0: 0.22, x1: 0.20, r: 0.82 },
    { y0: 0.64, y1: 0.82, x0: 0.20, x1: 0.10, r: 0.78 },
    { y0: 0.80, y1: 0.96, x0: 0.10, x1: 0.00, r: 0.88 },
  ];
  for (const b of beads) {
    parts.push(createLoftY([
      { y: b.y0, x: b.x0, rx: b.r * 0.65, rz: b.r * 0.65 },
      { y: (b.y0 + b.y1) * 0.5, x: (b.x0 + b.x1) * 0.5, rx: b.r, rz: b.r },
      { y: b.y1, x: b.x1, rx: b.r * 0.62, rz: b.r * 0.62 },
    ], 7));
  }
  for (const side of [-1, 1]) {
    const claw = new THREE.ConeGeometry(0.32, 0.16, 4);
    claw.translate(0, 0.08, 0);
    claw.rotateZ(0.85);
    claw.rotateX(side * 0.62);
    claw.translate(-0.08, 0.94, side * 0.24);
    parts.push(claw);
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function buildScapeGeometry(detail) {
  return createLoftY([
    { y: 0.0, rx: 0.65, rz: 0.65 }, // basal radicle bulb
    { y: 0.08, rx: 1.05, rz: 1.05 },
    { y: 0.22, x: 0.14, rx: 0.78, rz: 0.78 },
    { y: 0.58, x: 0.22, rx: 0.88, rz: 0.88 },
    { y: 0.92, x: 0.06, rx: 1.15, rz: 1.15 },
    { y: 1.0, rx: 0.82, rz: 0.82 },
  ], detail === 'macro' ? 10 : 6);
}

function buildFuniculusGeometry(detail) {
  if (detail !== 'macro') {
    return createLoftY([
      { y: 0.0, rx: 0.72, rz: 0.72 },
      { y: 0.68, rx: 1.05, rz: 1.05 },
      { y: 1.0, rx: 0.55, rz: 0.55 },
    ], 6);
  }
  // 11-bead segmented flagellum thickening into a 4-segment apical sensory club
  const parts = [];
  const segs = 11;
  for (let i = 0; i < segs; i++) {
    const t0 = i / segs;
    const t1 = (i + 1) / segs;
    const f = i / (segs - 1);
    const club = f > 0.60 ? 1.0 + Math.pow((f - 0.60) / 0.40, 0.85) * 0.58 : 0.78 + f * 0.18;
    const r = (i === segs - 1 ? club * 0.95 : club);
    parts.push(createLoftY([
      { y: t0, rx: r * 0.62, rz: r * 0.62 },
      { y: (t0 + t1) * 0.5, rx: r, rz: r },
      { y: t1, rx: i === segs - 1 ? 0.18 : r * 0.68, rz: i === segs - 1 ? 0.18 : r * 0.68 },
    ], 7));
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function buildPsammophoreGeometry(isQueen) {
  const hRx = isQueen ? 0.225 : 0.21;
  const hRy = isQueen ? 0.228 : 0.205;
  const hRz = isQueen ? 0.235 : 0.215;
  const hairs = [];
  // ~20 graceful forward-curving golden-amber ventral beard hairs beneath the cranium
  for (const side of [-1, 1]) {
    for (let i = 0; i < 10; i++) {
      const f = i / 9;
      const x = hRx * (-0.52 + f * 1.04);
      const z = side * hRz * (0.30 + Math.sin(f * Math.PI) * 0.34);
      hairs.push({
        pos: [x, -hRy * 0.72, z],
        dir: [0.36 + f * 0.12, -0.92, -side * 0.16],
        bend: [0.46, 0.36, -side * 0.18],
        len: 0.13 + Math.sin(f * Math.PI) * 0.055,
        baseR: 0.0085,
        segments: 4,
      });
    }
  }
  return createCurvedBristleGeometry(hairs);
}

function buildHeadSetaeGeometry(isQueen) {
  const hRx = isQueen ? 0.225 : 0.21;
  const hRy = isQueen ? 0.228 : 0.205;
  const hRz = isQueen ? 0.235 : 0.215;
  const hairs = [];
  for (const side of [-1, 1]) {
    const pts = [
      [-0.58, 0.86, 0.42], [-0.30, 0.94, 0.34], [0.05, 0.92, 0.26],
      [0.36, 0.74, 0.32], [-0.42, 0.56, 0.78], [0.18, 0.44, 0.82],
    ];
    for (const [bx, by, bz] of pts) {
      hairs.push({
        pos: [hRx * bx, hRy * by, side * hRz * bz],
        dir: [bx * 0.28 + 0.12, by * 0.88, side * bz * 0.65],
        bend: [-0.22, -0.10, side * 0.06],
        len: 0.085,
        baseR: 0.0068,
        segments: 3,
      });
    }
  }
  return createCurvedBristleGeometry(hairs);
}

function buildThoraxSetaeGeometry(isQueen) {
  const hairs = [];
  const rows = isQueen
    ? [
        [0.24, 0.30, 0.11], [0.14, 0.39, 0.12], [0.02, 0.38, 0.11],
        [-0.08, 0.28, 0.09], [0.18, 0.34, 0.03], [0.04, 0.37, 0.03],
      ]
    : [
        [0.26, 0.22, 0.08], [0.18, 0.24, 0.09], [0.09, 0.22, 0.07],
        [0.01, 0.20, 0.06], [-0.08, 0.19, 0.06], [0.22, 0.23, 0.02],
      ];
  for (const [x, y, z] of rows) {
    for (const side of z > 0.03 ? [-1, 1] : [1]) {
      hairs.push({
        pos: [x, y, side * z],
        dir: [-0.15, 0.94, side * 0.28],
        bend: [-0.24, -0.06, 0],
        len: 0.078,
        baseR: 0.0064,
        segments: 3,
      });
    }
  }
  return createCurvedBristleGeometry(hairs);
}

function buildGasterSetaeGeometry() {
  const hairs = [];
  // Concentric rings of fine pale-amber setae rising from posterior tergite borders
  const rings = [
    { x: 0.16, r: 0.99, count: 10 },
    { x: -0.22, r: 0.91, count: 10 },
    { x: -0.54, r: 0.72, count: 8 },
    { x: -0.80, r: 0.48, count: 6 },
  ];
  for (const rg of rings) {
    for (let i = 0; i < rg.count; i++) {
      const ang = (i / rg.count) * Math.PI * 2 + 0.2;
      const sy = Math.sin(ang);
      const sz = Math.cos(ang);
      hairs.push({
        pos: [rg.x, sy * rg.r, sz * rg.r],
        dir: [-0.45, sy * 0.85, sz * 0.85],
        bend: [-0.36, -0.12 * sy, 0],
        len: 0.165,
        baseR: 0.0105,
        segments: 3,
      });
    }
  }
  return createCurvedBristleGeometry(hairs);
}

function buildQueenOcelliGeometry() {
  const parts = [];
  const o = new THREE.SphereGeometry(0.022, 10, 8);
  const pos = [
    [-0.04, 0.215, 0.0],
    [-0.09, 0.205, 0.046],
    [-0.09, 0.205, -0.046],
  ];
  for (const [x, y, z] of pos) {
    const c = o.clone();
    c.translate(x, y, z);
    parts.push(c);
  }
  o.dispose();
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function getSharedAssets() {
  if (shared) return shared;
  const chitin = getChitinAssets();
  const props = getMacroPropAssets();

  shared = {
    geo: {
      workerHeadHigh: buildCraniumGeometry(false, 'macro'),
      workerHeadStd: buildCraniumGeometry(false, 'standard'),
      queenHeadHigh: buildCraniumGeometry(true, 'macro'),
      queenHeadStd: buildCraniumGeometry(true, 'standard'),

      workerThoraxHigh: buildMesosomaGeometry(false, 'macro'),
      workerThoraxStd: buildMesosomaGeometry(false, 'standard'),
      queenThoraxHigh: buildMesosomaGeometry(true, 'macro'),
      queenThoraxStd: buildMesosomaGeometry(true, 'standard'),

      petiole: buildPetioleGeometry(),
      postPetiole: buildPostPetioleGeometry(),

      gasterHigh: buildGasterGeometry('macro'),
      gasterStd: buildGasterGeometry('standard'),

      coxa: buildCoxaGeometry(),
      femurHigh: buildFemurGeometry('macro'),
      femurStd: buildFemurGeometry('standard'),
      tibiaHigh: buildTibiaGeometry('macro'),
      tibiaStd: buildTibiaGeometry('standard'),
      tarsusHigh: buildTarsusGeometry('macro'),
      tarsusStd: buildTarsusGeometry('standard'),

      scapeHigh: buildScapeGeometry('macro'),
      scapeStd: buildScapeGeometry('standard'),
      funiculusHigh: buildFuniculusGeometry('macro'),
      funiculusStd: buildFuniculusGeometry('standard'),

      mandWorkerLHigh: createCurvedMandibleGeometry(-1, false, 'macro'),
      mandWorkerRHigh: createCurvedMandibleGeometry(1, false, 'macro'),
      mandWorkerLStd: createCurvedMandibleGeometry(-1, false, 'standard'),
      mandWorkerRStd: createCurvedMandibleGeometry(1, false, 'standard'),

      mandQueenLHigh: createCurvedMandibleGeometry(-1, true, 'macro'),
      mandQueenRHigh: createCurvedMandibleGeometry(1, true, 'macro'),
      mandQueenLStd: createCurvedMandibleGeometry(-1, true, 'standard'),
      mandQueenRStd: createCurvedMandibleGeometry(1, true, 'standard'),

      eye: new THREE.SphereGeometry(1, 16, 12),
      jointBead: new THREE.SphereGeometry(1, 10, 8),
      wingScar: new THREE.SphereGeometry(1, 10, 8),
      queenOcelli: buildQueenOcelliGeometry(),

      psammophoreWorker: buildPsammophoreGeometry(false),
      psammophoreQueen: buildPsammophoreGeometry(true),
      headSetaeWorker: buildHeadSetaeGeometry(false),
      headSetaeQueen: buildHeadSetaeGeometry(true),
      thoraxSetaeWorker: buildThoraxSetaeGeometry(false),
      thoraxSetaeQueen: buildThoraxSetaeGeometry(true),
      gasterSetae: buildGasterSetaeGeometry(),

      droplet: new THREE.SphereGeometry(1, 12, 10),
      soilPellet: props.geo.soilPellet,
      cargoSeed: props.geo.millet,
      cargoProtein: props.geo.protein[0],
      cargoEgg: props.geo.egg,
      cargoLarva: props.geo.larva,
      cargoPupa: props.geo.pupa,
      cargoCorpse: new THREE.SphereGeometry(1, 10, 8),
    },
    mat: {
      ...chitin.mat,
      droplet: new THREE.MeshPhysicalMaterial({
        color: '#ffcf58',
        emissive: '#6e4206',
        emissiveIntensity: 0.28,
        roughness: 0.05,
        clearcoat: 1.0,
        transparent: true,
        opacity: 0.92,
      }),
      cargoSeed: props.mat.millet,
      cargoProtein: props.mat.protein,
      cargoEgg: props.mat.egg,
      cargoLarva: props.mat.larva,
      cargoPupa: props.mat.pupaMid,
      cargoCorpse: new THREE.MeshStandardMaterial({ color: '#33120c', roughness: 0.58 }),
    },
  };
  return shared;
}

const _tmpX = new THREE.Vector3();
const _tmpY = new THREE.Vector3();
const _tmpZ = new THREE.Vector3();
const _tmpMat4 = new THREE.Matrix4();
const _defaultUp = new THREE.Vector3(0, 1, 0);
const _fallbackUp = new THREE.Vector3(1, 0, 0);

/**
 * Twist-free anatomical limb orientation: +Y runs p0 -> p1; local +X stays aligned toward refUp
 * so curved femora always arch dorsally, tibial spurs point naturally, and claws hug the substrate.
 */
function orientAnatomicalLimb(mesh, p0, p1, radius, refUp = _defaultUp) {
  _tmpY.subVectors(p1, p0);
  const len = _tmpY.length();
  if (len < 1e-4) {
    mesh.visible = false;
    return;
  }
  mesh.visible = true;
  _tmpY.divideScalar(len);

  let up = refUp;
  if (Math.abs(_tmpY.dot(up)) > 0.92) up = _fallbackUp;
  _tmpX.copy(up).addScaledVector(_tmpY, -up.dot(_tmpY)).normalize();
  _tmpZ.crossVectors(_tmpX, _tmpY).normalize();

  _tmpMat4.makeBasis(_tmpX, _tmpY, _tmpZ);
  mesh.position.copy(p0);
  mesh.quaternion.setFromRotationMatrix(_tmpMat4);
  mesh.scale.set(radius, len, radius);
}

/**
 * Create a fully articulated sculpted 3D PBR Pogonomyrmex barbatus ant rig with zoom-adaptive LOD.
 * Local 3D coordinates (before scale by sizeMM): +X forward, -Y ventral (ground), +Z viewer right.
 */
export function createAntRig(caste, isCallow = false, isDead = false) {
  const assets = getSharedAssets();
  const isQueen = caste === 0;
  const sizeMM = isQueen ? 4.45 : 2.75;

  const headMat = isCallow ? assets.mat.callowHead : isQueen ? assets.mat.queenHead : assets.mat.workerHead;
  const thoraxMat = isCallow ? assets.mat.callowThorax : isQueen ? assets.mat.queenThorax : assets.mat.workerThorax;
  const legMat = isCallow ? assets.mat.callowLeg : isQueen ? assets.mat.queenLeg : assets.mat.workerLeg;
  const gasterMats = isCallow ? assets.mat.callowGaster : isQueen ? assets.mat.queenGaster : assets.mat.workerGaster;

  const root = new THREE.Group();
  root.scale.setScalar(sizeMM);

  const postureGroup = new THREE.Group();
  root.add(postureGroup);

  const thoraxPivot = new THREE.Group();
  thoraxPivot.position.y = isQueen ? 0.1265 : 0;
  postureGroup.add(thoraxPivot);

  const lodSwaps = [];
  const macroOnlyNodes = [];
  let currentMacro = true;

  const mkPart = (geo, mat, cast = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = cast;
    m.receiveShadow = true;
    return m;
  };
  const registerLod = (mesh, highGeo, stdGeo) => {
    lodSwaps.push({ mesh, highGeo, stdGeo });
    return mesh;
  };

  // --- Sculpted Continuous Mesosoma (Thorax) ---
  const thoraxHigh = isQueen ? assets.geo.queenThoraxHigh : assets.geo.workerThoraxHigh;
  const thoraxStd = isQueen ? assets.geo.queenThoraxStd : assets.geo.workerThoraxStd;
  const thoraxMesh = registerLod(mkPart(thoraxHigh, thoraxMat, true), thoraxHigh, thoraxStd);
  thoraxPivot.add(thoraxMesh);

  if (isQueen) {
    for (const side of [-1, 1]) {
      const scar = mkPart(assets.geo.wingScar, assets.mat.wingScar, false);
      scar.position.set(0.05, 0.21, side * 0.20);
      scar.scale.set(0.082, 0.042, 0.025);
      scar.rotation.z = 0.28;
      thoraxPivot.add(scar);
    }
  }

  const thoraxSetae = mkPart(isQueen ? assets.geo.thoraxSetaeQueen : assets.geo.thoraxSetaeWorker, assets.mat.seta, false);
  thoraxPivot.add(thoraxSetae);
  macroOnlyNodes.push(thoraxSetae);

  // --- 6 Anatomical Multi-Jointed 3D Legs (Coxa + Curved Femur + Knee + Tibia w/ Spur + 5-Bead Tarsus w/ Claws) ---
  const groundY = isQueen ? -0.33 : -0.29;
  const sFront = isQueen ? 0.15 : 0.135;
  const sMid = isQueen ? 0.16 : 0.145;
  const sRear = isQueen ? 0.19 : 0.16;
  const legDefs = [
    { side: 1, coxa: [0.22, -0.02, 0.10], knee: [0.36, 0.16, 0.32], foot: [0.52, groundY, 0.40], tarsus: [0.59, groundY - 0.01, 0.45], stride: sFront, phaseOff: 0 },
    { side: -1, coxa: [0.22, -0.02, -0.10], knee: [0.36, 0.16, -0.32], foot: [0.52, groundY, -0.40], tarsus: [0.59, groundY - 0.01, -0.45], stride: sFront, phaseOff: Math.PI },
    { side: 1, coxa: [0.01, -0.03, 0.12], knee: [0.01, 0.18, 0.38], foot: [0.00, groundY, 0.48], tarsus: [0.04, groundY - 0.01, 0.53], stride: sMid, phaseOff: Math.PI },
    { side: -1, coxa: [0.01, -0.03, -0.12], knee: [0.01, 0.18, -0.38], foot: [0.00, groundY, -0.48], tarsus: [0.04, groundY - 0.01, -0.53], stride: sMid, phaseOff: 0 },
    { side: 1, coxa: [-0.17, -0.02, 0.11], knee: [-0.36, 0.22, 0.34], foot: [-0.62, groundY, 0.42], tarsus: [-0.69, groundY - 0.01, 0.47], stride: sRear, phaseOff: 0 },
    { side: -1, coxa: [-0.17, -0.02, -0.11], knee: [-0.36, 0.22, -0.34], foot: [-0.62, groundY, -0.42], tarsus: [-0.69, groundY - 0.01, -0.47], stride: sRear, phaseOff: Math.PI },
  ];

  const legs = legDefs.map((def) => {
    const coxa = mkPart(assets.geo.coxa, legMat, false);
    const femur = registerLod(mkPart(assets.geo.femurHigh, legMat, true), assets.geo.femurHigh, assets.geo.femurStd);
    const tibia = registerLod(mkPart(assets.geo.tibiaHigh, legMat, true), assets.geo.tibiaHigh, assets.geo.tibiaStd);
    const tarsus = registerLod(mkPart(assets.geo.tarsusHigh, legMat, false), assets.geo.tarsusHigh, assets.geo.tarsusStd);
    const kneeCap = mkPart(assets.geo.jointBead, legMat, false);
    kneeCap.scale.setScalar(0.031);
    thoraxPivot.add(coxa, femur, tibia, tarsus, kneeCap);
    return {
      def,
      coxa,
      femur,
      tibia,
      tarsus,
      kneeCap,
      pC: new THREE.Vector3(),
      pS: new THREE.Vector3(),
      pK: new THREE.Vector3(),
      pF: new THREE.Vector3(),
      pT: new THREE.Vector3(),
    };
  });

  // --- Articulated Neck & Sculpted Heart-Shaped Cranium ---
  const neckSocket = mkPart(assets.geo.jointBead, assets.mat.mandible, false);
  neckSocket.position.set(0.34, 0.07, 0);
  neckSocket.scale.set(0.068, 0.062, 0.068);
  thoraxPivot.add(neckSocket);

  const neckPivot = new THREE.Group();
  neckPivot.position.set(0.34, 0.07, 0);
  thoraxPivot.add(neckPivot);

  const headRig = new THREE.Group();
  neckPivot.add(headRig);

  const hX0 = isQueen ? 0.18 : 0.15;
  const hY0 = isQueen ? 0.03 : 0.01;
  const hRx = isQueen ? 0.225 : 0.21;
  const hRy = isQueen ? 0.228 : 0.205;
  const hRz = isQueen ? 0.235 : 0.215;

  const craniumGroup = new THREE.Group();
  craniumGroup.position.set(hX0, hY0, 0);
  craniumGroup.rotation.z = -0.28; // hypognathous tilt downward
  headRig.add(craniumGroup);

  const headHigh = isQueen ? assets.geo.queenHeadHigh : assets.geo.workerHeadHigh;
  const headStd = isQueen ? assets.geo.queenHeadStd : assets.geo.workerHeadStd;
  const headCore = registerLod(mkPart(headHigh, headMat, true), headHigh, headStd);
  craniumGroup.add(headCore);

  // Faceted hexagonal compound eyes nestled into lateral head sockets
  for (const side of [-1, 1]) {
    const eye = mkPart(assets.geo.eye, assets.mat.eye, false);
    eye.position.set(hRx * 0.16, hRy * 0.15, side * hRz * 0.87);
    eye.scale.set(isQueen ? 0.068 : 0.056, isQueen ? 0.082 : 0.070, 0.052);
    craniumGroup.add(eye);
  }

  // Queen 3-dome dorsal ocelli
  if (isQueen) {
    const ocelli = mkPart(assets.geo.queenOcelli, assets.mat.eye, false);
    craniumGroup.add(ocelli);
    macroOnlyNodes.push(ocelli);
  }

  // Curved Psammophore beard & erect head setae (macro detail)
  if (!isDead) {
    const psammo = mkPart(isQueen ? assets.geo.psammophoreQueen : assets.geo.psammophoreWorker, assets.mat.beard, false);
    craniumGroup.add(psammo);
    macroOnlyNodes.push(psammo);
  }
  const headSetae = mkPart(isQueen ? assets.geo.headSetaeQueen : assets.geo.headSetaeWorker, assets.mat.seta, false);
  craniumGroup.add(headSetae);
  macroOnlyNodes.push(headSetae);

  // Bilateral curved serrated mandibles (6–7 biting teeth)
  const mandibles = [-1, 1].map((side) => {
    const pivot = new THREE.Group();
    pivot.position.set(hRx * 0.62, -hRy * 0.44, side * hRz * 0.36);
    const highGeo = isQueen
      ? (side < 0 ? assets.geo.mandQueenLHigh : assets.geo.mandQueenRHigh)
      : (side < 0 ? assets.geo.mandWorkerLHigh : assets.geo.mandWorkerRHigh);
    const stdGeo = isQueen
      ? (side < 0 ? assets.geo.mandQueenLStd : assets.geo.mandQueenRStd)
      : (side < 0 ? assets.geo.mandWorkerLStd : assets.geo.mandWorkerRStd);
    const blade = registerLod(mkPart(highGeo, assets.mat.mandible, false), highGeo, stdGeo);
    pivot.add(blade);
    craniumGroup.add(pivot);
    return { side, pivot };
  });

  // Bilateral 12-segment elbowed antennae (scape -> elbow socket -> 11-bead flagellum w/ club)
  const antennae = [-1, 1].map((side) => {
    const scape = registerLod(mkPart(assets.geo.scapeHigh, legMat, false), assets.geo.scapeHigh, assets.geo.scapeStd);
    const funiculus = registerLod(mkPart(assets.geo.funiculusHigh, legMat, false), assets.geo.funiculusHigh, assets.geo.funiculusStd);
    const elbowBead = mkPart(assets.geo.jointBead, legMat, false);
    elbowBead.scale.setScalar(0.022);
    headRig.add(scape, funiculus, elbowBead);
    if (isDead) {
      scape.visible = false;
      funiculus.visible = false;
      elbowBead.visible = false;
    }
    return { side, scape, funiculus, elbowBead };
  });

  // 3D Cargo anchor tucked cleanly between curved serrated mandible tips
  const cargoGroup = new THREE.Group();
  cargoGroup.position.set(hRx * 1.24, -hRy * 0.56, 0);
  craniumGroup.add(cargoGroup);

  const cargoSoilMat = new THREE.MeshStandardMaterial({ color: '#c4a068', roughness: 0.90 });
  const cargoMeshes = {
    [CARRY.SOIL]: mkPart(assets.geo.soilPellet, cargoSoilMat),
    [CARRY.SEED]: mkPart(assets.geo.cargoSeed, assets.mat.cargoSeed),
    [CARRY.PROTEIN]: mkPart(assets.geo.cargoProtein, assets.mat.cargoProtein),
    [CARRY.EGG]: mkPart(assets.geo.cargoEgg, assets.mat.cargoEgg),
    [CARRY.LARVA]: mkPart(assets.geo.cargoLarva, assets.mat.cargoLarva),
    [CARRY.PUPA]: mkPart(assets.geo.cargoPupa, assets.mat.cargoPupa),
    [CARRY.CORPSE]: mkPart(assets.geo.cargoCorpse, assets.mat.cargoCorpse),
  };
  const fallbackSeedDims = getFoodDimensionsMM('seeds', 1, 1, 1);
  const fallbackProtDims = getFoodDimensionsMM('protein', 1, 1, 1);
  const seedRxLocal = fallbackSeedDims.rx / sizeMM;
  const protRxLocal = fallbackProtDims.rx / sizeMM;
  cargoMeshes[CARRY.SOIL].scale.setScalar(1.0);
  cargoMeshes[CARRY.SEED].scale.set(
    seedRxLocal,
    fallbackSeedDims.ry / sizeMM,
    fallbackSeedDims.rz / sizeMM
  );
  cargoMeshes[CARRY.SEED].position.set(
    Math.max(hRx * 1.24, hRx * 0.96 + seedRxLocal) - hRx * 1.24,
    0.06 * hRy,
    0
  );
  cargoMeshes[CARRY.PROTEIN].scale.set(
    protRxLocal,
    fallbackProtDims.ry / sizeMM,
    fallbackProtDims.rz / sizeMM
  );
  cargoMeshes[CARRY.PROTEIN].position.set(
    Math.max(hRx * 1.24, hRx * 0.96 + protRxLocal) - hRx * 1.24,
    0.06 * hRy,
    0
  );
  cargoMeshes[CARRY.EGG].scale.setScalar(0.22);
  cargoMeshes[CARRY.LARVA].scale.setScalar(0.24);
  cargoMeshes[CARRY.PUPA].scale.setScalar(0.22);
  cargoMeshes[CARRY.CORPSE].scale.set(0.30, 0.20, 0.20);
  for (const m of Object.values(cargoMeshes)) {
    m.visible = false;
    cargoGroup.add(m);
  }

  const dropletMesh = new THREE.Mesh(assets.geo.droplet, assets.mat.droplet);
  dropletMesh.scale.setScalar(0.095);
  dropletMesh.visible = false;
  cargoGroup.add(dropletMesh);

  // --- Sculpted 2-Node Myrmicine Waist (Petiole + Postpetiole) & Overlapping-Plate Gaster ---
  const waistPivot = new THREE.Group();
  waistPivot.position.set(-0.14, 0.06, 0);
  thoraxPivot.add(waistPivot);

  const petiole = mkPart(assets.geo.petiole, thoraxMat);
  petiole.position.set(-0.04, 0.0, 0);
  petiole.rotation.z = -0.10;
  waistPivot.add(petiole);

  const postPetiolePivot = new THREE.Group();
  postPetiolePivot.position.set(-0.12, 0, 0);
  waistPivot.add(postPetiolePivot);

  const postPetiole = mkPart(assets.geo.postPetiole, thoraxMat);
  postPetiole.position.set(-0.01, 0.01, 0);
  postPetiole.rotation.z = 0.14;
  postPetiolePivot.add(postPetiole);

  const gasterHolder = new THREE.Group();
  gasterHolder.position.set(isQueen ? -0.39 : -0.34, isQueen ? 0.08 : 0.02, 0);
  gasterHolder.rotation.z = isQueen ? -0.06 : -0.08;
  postPetiolePivot.add(gasterHolder);

  // No 90° rotation needed: createLoftX already puts u=0..1 anterior -> posterior along X!
  const gasterMesh = registerLod(
    mkPart(assets.geo.gasterHigh, gasterMats[0], true),
    assets.geo.gasterHigh,
    assets.geo.gasterStd
  );
  gasterHolder.add(gasterMesh);

  const gasterSetae = mkPart(assets.geo.gasterSetae, assets.mat.seta, false);
  gasterHolder.add(gasterSetae);
  macroOnlyNodes.push(gasterSetae);

  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();
  const pC = new THREE.Vector3();
  const _carryLocal = new THREE.Vector3();
  let lastSoilVariant = -1;
  let lastTimeSec = null;
  let lastPa = -1;
  let paElapsed = 0;

  function setDetailLevel(isMacro) {
    if (isMacro === currentMacro) return;
    currentMacro = isMacro;
    for (let i = 0; i < lodSwaps.length; i++) {
      const s = lodSwaps[i];
      s.mesh.geometry = isMacro ? s.highGeo : s.stdGeo;
    }
    for (let i = 0; i < macroOnlyNodes.length; i++) {
      macroOnlyNodes[i].visible = isMacro;
    }
  }

  function getMandibleCarryPose(pieceRxMM, outPos, outQuat) {
    root.updateMatrixWorld(true);
    const rxLocal = pieceRxMM / sizeMM;
    const localX = Math.max(hRx * 1.24, hRx * 0.98 + rxLocal * 0.92);
    const localY = -hRy * 0.56;
    _carryLocal.set(localX, localY, 0);
    outPos.copy(_carryLocal).applyMatrix4(craniumGroup.matrixWorld);
    craniumGroup.getWorldQuaternion(outQuat);
  }

  function update(ant, timeSec, hasExternalFoodCargo = false, carriedFoodDims = null) {
    const dt = lastTimeSec === null ? 0.016 : clamp(timeSec - lastTimeSec, 0.001, 0.1);
    lastTimeSec = timeSec;
    const angle = ant.a || 0;
    const lp = ant.lp || 0;
    const pa = ant.pa || 0;
    if (pa === lastPa) {
      paElapsed += dt;
    } else {
      lastPa = pa;
      paElapsed = 0;
    }
    const isTurning = !isDead && (ant.tp ?? -1) >= 0 && ant.tp <= 1;
    const moving = !isDead && ((ant.sp || 0) > 0.25 || isTurning);
    const alarmed = !isDead && ant.al === 1;

    if (facingLeftById.size > 600) facingLeftById.clear();
    if (turnCacheById.size > 600) turnCacheById.clear();
    if (visStateById.size > 600) visStateById.clear();

    let facingLeft;
    let fromFacingLeft;
    let simRoll;
    let yawHead;
    let yawThorax;
    let yawGaster;
    let turnYawDir = 0;
    let activeTurnR = isQueen ? 2.2 : 2.0;
    let localTurnActive = false;

    if (isTurning) {
      const tp = clamp(ant.tp, 0, 1);
      const fromA = ant.tf ?? angle;
      const toA = ant.tt ?? wrapAngleLocal(fromA + Math.PI);
      const turnSign = ant.td === 1 ? 1 : -1;

      let cached = turnCacheById.get(ant.id);
      if (ant.tfl === 0 || ant.tfl === 1) {
        fromFacingLeft = ant.tfl === 1;
        cached = { fromFacingLeft };
        turnCacheById.set(ant.id, cached);
      } else if (cached) {
        fromFacingLeft = cached.fromFacingLeft;
      } else {
        const cosFrom = Math.cos(fromA);
        let fLeft = facingLeftById.get(ant.id) ?? (ant.fl !== undefined ? ant.fl === 1 : cosFrom < 0);
        if (ant.fl === undefined) {
          if (cosFrom < -0.14) fLeft = true;
          else if (cosFrom > 0.14) fLeft = false;
        }
        fromFacingLeft = fLeft;
        cached = { fromFacingLeft };
        turnCacheById.set(ant.id, cached);
      }
      const toFacingLeft = !fromFacingLeft;
      facingLeft = tp >= 0.5 ? toFacingLeft : fromFacingLeft;

      const fromRoll = fromFacingLeft ? wrapAngleLocal(fromA - Math.PI) : fromA;
      const toRoll = toFacingLeft ? wrapAngleLocal(toA - Math.PI) : toA;
      const u = turnEase(tp);
      simRoll = lerpAngleLocal(fromRoll, toRoll, u);

      const yawStart = fromFacingLeft ? turnSign * Math.PI : 0;
      const yawEnd = fromFacingLeft ? 0 : turnSign * Math.PI;
      yawThorax = yawStart + (yawEnd - yawStart) * u;
      turnYawDir = Math.sign(yawEnd - yawStart);

      const turnR = Math.max(0.55, ant.tr ?? (isQueen ? 2.2 : 2.0) * clamp(ant.ta ?? 1.0, 0.35, 1.0));
      activeTurnR = turnR;
      const dHead = (isQueen ? 0.51 : 0.48) * sizeMM;
      const dGaster = (isQueen ? 0.64 : 0.60) * sizeMM;
      const envHead = Math.pow(Math.sin(clamp(u * 1.12, 0, 1) * Math.PI), 0.6);
      const envGaster = Math.pow(Math.sin(clamp((u - 0.08) / 0.92, 0, 1) * Math.PI), 0.6);
      const headLead = Math.min(0.55, Math.atan2(dHead, turnR)) * envHead;
      const gasterLag = Math.min(0.68, Math.atan2(dGaster, turnR)) * envGaster;
      yawHead = yawThorax + turnYawDir * headLead;
      yawGaster = yawThorax - turnYawDir * gasterLag;

      visStateById.set(ant.id, {
        yaw: yawThorax,
        roll: simRoll,
        fl: facingLeft,
        surfBlend: visStateById.get(ant.id)?.surfBlend ?? (ant.sf || 0),
        localTurn: null,
      });
    } else {
      const cached = turnCacheById.get(ant.id);
      if (cached) {
        facingLeft = ant.fl === 0 || ant.fl === 1 ? ant.fl === 1 : !cached.fromFacingLeft;
        turnCacheById.delete(ant.id);
      } else if (ant.fl === 0 || ant.fl === 1) {
        facingLeft = ant.fl === 1;
      } else {
        const cosA = Math.cos(angle);
        facingLeft = facingLeftById.get(ant.id) ?? cosA < 0;
        if (cosA < -0.14) facingLeft = true;
        else if (cosA > 0.14) facingLeft = false;
      }
      facingLeftById.set(ant.id, facingLeft);
      fromFacingLeft = facingLeft;
      const targetRoll = facingLeft ? wrapAngleLocal(angle - Math.PI) : angle;
      const baseYaw = facingLeft ? Math.PI : 0;

      let vis = visStateById.get(ant.id);
      if (!vis) {
        vis = { yaw: baseYaw, roll: targetRoll, fl: facingLeft, surfBlend: ant.sf || 0, localTurn: null };
        visStateById.set(ant.id, vis);
      } else if (vis.fl !== facingLeft && !isDead) {
        const ltSign = (ant.z ?? 0) > 0 ? 1 : -1;
        vis.localTurn = {
          t: 0,
          dur: isQueen ? 1.15 : 0.72,
          fromFl: vis.fl,
          fromRoll: vis.roll,
          toRoll: targetRoll,
          turnSign: ltSign,
        };
        vis.fl = facingLeft;
      }

      if (vis.localTurn && !isDead) {
        const lt = vis.localTurn;
        lt.t += dt / lt.dur;
        lt.toRoll = targetRoll;
        const u = turnEase(clamp(lt.t, 0, 1));
        const ltStartYaw = lt.fromFl ? lt.turnSign * Math.PI : 0;
        const ltEndYaw = lt.fromFl ? 0 : lt.turnSign * Math.PI;
        yawThorax = ltStartYaw + (ltEndYaw - ltStartYaw) * u;
        simRoll = lerpAngleLocal(lt.fromRoll, lt.toRoll, u);
        turnYawDir = Math.sign(ltEndYaw - ltStartYaw);
        const turnR = isQueen ? 2.2 : 2.0;
        activeTurnR = turnR;
        const dHead = (isQueen ? 0.51 : 0.48) * sizeMM;
        const dGaster = (isQueen ? 0.64 : 0.60) * sizeMM;
        const envHead = Math.pow(Math.sin(clamp(u * 1.12, 0, 1) * Math.PI), 0.6);
        const envGaster = Math.pow(Math.sin(clamp((u - 0.08) / 0.92, 0, 1) * Math.PI), 0.6);
        const headLead = Math.min(0.55, Math.atan2(dHead, turnR)) * envHead;
        const gasterLag = Math.min(0.68, Math.atan2(dGaster, turnR)) * envGaster;
        yawHead = yawThorax + turnYawDir * headLead;
        yawGaster = yawThorax - turnYawDir * gasterLag;
        vis.yaw = yawThorax;
        vis.roll = simRoll;
        localTurnActive = true;
        if (lt.t >= 1) {
          vis.yaw = baseYaw;
          vis.roll = targetRoll;
          vis.localTurn = null;
        }
      } else {
        const k = Math.min(1, dt * 9.0);
        vis.yaw = lerpAngleLocal(vis.yaw, baseYaw, k);
        vis.roll = lerpAngleLocal(vis.roll, targetRoll, k);
        vis.fl = facingLeft;
        simRoll = vis.roll;

        const scanAmp = pa === 1 ? 0.42 : pa === 2 ? (isQueen ? 0.04 : 0.08) : !moving && !isDead ? 0.06 : 0;
        const scanRate = pa === 1 ? 4.2 : pa === 2 ? (isQueen ? 3.5 : 7.5) : 1.05;
        const idleScan = !isDead && scanAmp > 0 ? Math.sin(timeSec * scanRate + ant.id * 1.9) * scanAmp : 0;
        const thoraxScan = !isDead && pa === 1 ? Math.sin(timeSec * 2.1 + ant.id * 1.9) * 0.08 : 0;
        yawThorax = vis.yaw + thoraxScan;
        yawGaster = vis.yaw;
        yawHead = vis.yaw + idleScan;
      }
    }

    const activeTurning = isTurning || localTurnActive;
    const isMoving = moving || localTurnActive;

    const visRef = visStateById.get(ant.id);
    const targetSurf = isDead ? 0 : (ant.sf || 0);
    if (visRef) {
      const prevSurf = visRef.surfBlend ?? targetSurf;
      visRef.surfBlend = prevSurf + (targetSurf - prevSurf) * Math.min(1, dt * 7.0);
    }
    const surfBlend = visRef ? visRef.surfBlend : targetSurf;
    const surfRollX = isDead ? 0 : surfBlend * (Math.PI * 0.5);
    const wSurf = Math.abs(surfBlend);
    const footOffsetMM = isQueen ? 0.906 : 0.80;
    const wallTargetZ = surfBlend >= 0 ? -5.6 + footOffsetMM : 6.0 - footOffsetMM;
    const renderZ = clamp((ant.z ?? 0) * (1 - wSurf) + wallTargetZ * wSurf, -4.4, 4.4);

    // World placement (sim Y-down -> Three.js Y-up)
    root.position.set(ant.x - 160, 105 - ant.y, renderZ);
    root.rotation.set(0, 0, -simRoll);

    const gaitFreq = alarmed ? lp * 1.25 : lp;
    const bodyBob = !isDead && isMoving && !activeTurning ? Math.abs(Math.sin(gaitFreq)) * 0.014 : 0;
    if (isDead) {
      postureGroup.rotation.set(0, 0, 0);
      postureGroup.position.set(0, -0.06, 0);
      postureGroup.scale.set(1, -0.92, 1);
      thoraxPivot.position.y = isQueen ? 0.1265 : 0;
    } else {
      postureGroup.rotation.set(surfRollX, 0, 0);
      postureGroup.position.set(0, 0, 0);
      postureGroup.scale.set(1, 1, 1);
      thoraxPivot.position.y = (isQueen ? 0.1265 : 0) + bodyBob;
    }

    thoraxPivot.rotation.set(0, yawThorax, 0);

    const flipSign = fromFacingLeft ? -1 : 1;
    let headBend = isDead ? 0.18 : isTurning ? 0 : clamp(angleDiff(angle, ant.ha ?? angle) * flipSign, -0.62, 0.62);
    let gasterBend = isDead ? -0.22 : isTurning ? 0 : clamp(angleDiff(angle, ant.ga ?? angle) * flipSign, -0.78, 0.78);

    const isGrooming = !isDead && !isMoving && pa === 3;
    const groomIdx = ant.id % 2;
    const groomStroke = isGrooming ? (Math.sin(timeSec * 2.4 * Math.PI * 2 + ant.id) * 0.5 + 0.5) : 0;
    const groomSide = legs[groomIdx].def.side;

    const carryingFoodPiece = ant.ca === CARRY.SEED || ant.ca === CARRY.PROTEIN;
    const rzLocal = carriedFoodDims ? carriedFoodDims.rz / sizeMM : 0.21;
    const gripAperture = clamp(-(rzLocal * 2.85 + 0.16), -0.92, -0.40);
    let animMandOpen = null;

    if (!isDead) {
      if (pa === 4) {
        // Natural pickup grasp (0..0.40s): dip + open -> clamp onto flanks -> lift into carry posture
        const t = clamp(paElapsed, 0, 0.40);
        if (t < 0.13) {
          const u = smoothstep(t / 0.13);
          headBend = headBend + (0.34 - headBend) * u;
          animMandOpen = 0.05 + (-0.95 - 0.05) * u;
        } else if (t < 0.27) {
          const u = smoothstep((t - 0.13) / 0.14);
          headBend = 0.34;
          animMandOpen = -0.95 + (gripAperture - (-0.95)) * u;
        } else {
          const u = smoothstep((t - 0.27) / 0.13);
          headBend = 0.34 + (-0.24 - 0.34) * u;
          animMandOpen = gripAperture;
        }
      } else if (pa === 5) {
        // Natural deposit put-down (0..0.44s): lower closed -> open wide -> lift clear + relax
        const t = clamp(paElapsed, 0, 0.44);
        if (t < 0.19) {
          const u = smoothstep(t / 0.19);
          headBend = -0.24 + (0.34 - (-0.24)) * u;
          animMandOpen = gripAperture;
        } else if (t < 0.31) {
          const u = smoothstep((t - 0.19) / 0.12);
          headBend = 0.34;
          animMandOpen = gripAperture + (-0.95 - gripAperture) * u;
        } else {
          const u = smoothstep((t - 0.31) / 0.13);
          headBend = 0.34 + (0.0 - 0.34) * u;
          animMandOpen = -0.95 + (0.05 - (-0.95)) * u;
        }
      } else if (ant.st === 'EXCAVATE_DIG') {
        const thrustRaw = Math.sin(timeSec * 7.0 + ant.id * 1.7);
        const thrust = thrustRaw > 0 ? Math.pow(thrustRaw, 0.65) : thrustRaw * 0.6;
        headBend = clamp(headBend + thrust * 0.16 + 0.10, -0.62, 0.62);
      } else if (isGrooming) {
        headBend = clamp(headBend * 0.35 + 0.10 + groomStroke * 0.07, -0.45, 0.32);
        yawHead += groomSide * 0.14;
        gasterBend = clamp(gasterBend - 0.06, -0.78, 0.78);
      } else if (pa === 6) {
        // Allogrooming / queen & brood tending: gentle dipping + lateral licking motion
        headBend = clamp(headBend * 0.45 + 0.09 + Math.sin(timeSec * 5.2 + ant.id) * 0.05, -0.42, 0.30);
        yawHead += Math.sin(timeSec * 3.8 + ant.id) * 0.12;
      } else if (pa === 7) {
        // Being groomed: calm, slightly lowered head, still body
        headBend = clamp(headBend * 0.5 + 0.03, -0.35, 0.25);
      } else if (ant.st === 'HARVEST' || ant.st === 'DRINK') {
        headBend = clamp(headBend + Math.sin(timeSec * 3.8 + ant.id) * 0.06 + 0.12, -0.62, 0.62);
      } else if (pa === 1) {
        headBend = clamp(headBend + Math.sin(timeSec * 3.8 + ant.id * 2.1) * 0.07 + 0.02, -0.45, 0.35);
      } else if (!moving) {
        headBend = clamp(headBend + Math.sin(timeSec * 1.6 + ant.id * 2.1) * 0.025, -0.62, 0.62);
      }
      if (carryingFoodPiece && pa !== 4 && pa !== 5) {
        headBend = clamp(headBend - 0.24, -0.62, 0.62);
      }
      gasterBend = clamp(gasterBend + Math.sin(timeSec * 1.45 + ant.id * 1.3) * (isQueen ? 0.03 : 0.02), -0.78, 0.78);
    }

    neckPivot.rotation.set(0, yawHead - yawThorax, -headBend);
    waistPivot.rotation.set(0, (yawGaster - yawThorax) * 0.45, -gasterBend * 0.45);
    postPetiolePivot.rotation.set(0, (yawGaster - yawThorax) * 0.55, -gasterBend * 0.55);

    // Gaster physogastry swelling & 3-tier overlapping-plate translucent membrane switching
    const cropFull = Math.min(1, (ant.cc || 0) + (ant.cp || 0));
    const physo = 1.0 + cropFull * 0.26;
    const gRx = (isQueen ? 0.54 : 0.39) * physo;
    const gRy = (isQueen ? 0.36 : 0.25) * physo;
    const gRz = (isQueen ? 0.39 : 0.27) * physo;
    gasterHolder.scale.set(gRx, gRy, gRz);
    const tierIdx = isDead ? 0 : cropFull > 0.60 ? 2 : cropFull > 0.25 ? 1 : 0;
    gasterMesh.material = gasterMats[tierIdx];

    // 62% Duty-Factor Zero-Slip Tripod Gait, Foreleg Excavation Raking & Antenna Grooming
    const SWING = 0.38;
    const DUTY = 0.62;
    const isDigging = !isDead && ant.st === 'EXCAVATE_DIG';

    for (let legIdx = 0; legIdx < legs.length; legIdx++) {
      const leg = legs[legIdx];
      const l = leg.def;
      leg.pS.set(l.coxa[0] * 0.85, l.coxa[1] + 0.02, l.coxa[2] * 0.85);
      leg.pC.set(l.coxa[0], l.coxa[1], l.coxa[2]);

      if (isDead) {
        leg.pK.set(l.coxa[0] + (l.foot[0] - l.coxa[0]) * 0.32, l.coxa[1] + 0.30, l.coxa[2] + l.side * 0.14);
        leg.pF.set(leg.pK.x - (l.foot[0] - l.coxa[0]) * 0.16, leg.pK.y - 0.22, leg.pK.z * 0.85);
        leg.pT.copy(leg.pF);
        orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.032);
        orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.027);
        orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.021);
        leg.tarsus.visible = false;
        leg.kneeCap.position.copy(leg.pK);
      } else if (isDigging && (legIdx === 0 || legIdx === 1)) {
        const rakePhase = timeSec * 11.0 + ant.id * 1.9 + legIdx * Math.PI;
        const rake = Math.sin(rakePhase);
        const rakeLift = Math.max(0, Math.cos(rakePhase));
        leg.pK.set(l.knee[0] + 0.08 + rake * 0.06, l.knee[1] + rakeLift * 0.08, l.knee[2] * 0.72);
        leg.pF.set(l.foot[0] + 0.04 + rake * 0.14, l.foot[1] + 0.18 + rakeLift * 0.12, l.foot[2] * 0.55);
        leg.pT.set(l.tarsus[0] + rake * 0.16, leg.pF.y - 0.04, leg.pF.z * 0.92);
        orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.032);
        orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.028);
        orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.022);
        orientAnatomicalLimb(leg.tarsus, leg.pF, leg.pT, 0.015);
        leg.kneeCap.position.copy(leg.pK);
      } else if (isGrooming && legIdx === groomIdx) {
        leg.pK.set(l.knee[0] + 0.10, l.knee[1] + 0.16 - groomStroke * 0.04, l.knee[2] * 0.7);
        leg.pF.set(l.foot[0] + 0.06 + groomStroke * 0.14, 0.16 - groomStroke * 0.14, l.side * 0.22);
        leg.pT.set(leg.pF.x + 0.07, leg.pF.y - 0.04, leg.pF.z * 0.85);
        orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.032);
        orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.028);
        orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.022);
        orientAnatomicalLimb(leg.tarsus, leg.pF, leg.pT, 0.015);
        leg.kneeCap.position.copy(leg.pK);
      } else if (!isMoving) {
        leg.pK.set(l.knee[0], l.knee[1], l.knee[2]);
        leg.pF.set(l.foot[0], l.foot[1], l.foot[2]);
        leg.pT.set(l.tarsus[0], l.tarsus[1], l.tarsus[2]);
        orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.032);
        orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.028);
        orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.022);
        orientAnatomicalLimb(leg.tarsus, leg.pF, leg.pT, 0.015);
        leg.kneeCap.position.copy(leg.pK);
      } else {
        const u = (((gaitFreq + l.phaseOff) / (Math.PI * 2)) % 1 + 1) % 1;
        let stridePos;
        let lift;
        if (u < SWING) {
          const s = u / SWING;
          stridePos = -1 + 2 * smoothstep(s);
          lift = Math.sin(s * Math.PI) * (alarmed ? 0.115 : 0.088);
        } else {
          const s = (u - SWING) / DUTY;
          stridePos = 1 - 2 * s;
          lift = 0;
        }
        const isOuter = activeTurning && turnYawDir !== 0 && l.side * turnYawDir > 0;
        const halfSpan = 0.44 * sizeMM;
        const turnRatio = activeTurning ? clamp((activeTurnR - halfSpan) / (activeTurnR + halfSpan), activeTurnR < halfSpan * 0.85 ? 0.0 : 0.14, 0.72) : 1.0;
        const strideScale = activeTurning && turnYawDir !== 0 ? (isOuter ? 1.0 : turnRatio) : 1.0;
        const latGain = activeTurning && turnYawDir !== 0 ? clamp(halfSpan / (activeTurnR + halfSpan), 0.15, 0.50) : 0;
        const pairBias = legIdx < 2 ? -1 : legIdx >= 4 ? 1 : 0;
        const sx = stridePos * l.stride * strideScale;
        const sz = activeTurning ? stridePos * 0.12 * latGain * (pairBias !== 0 ? pairBias * turnYawDir : l.side * 0.35) : 0;
        leg.pK.set(l.knee[0] + sx * 0.45, l.knee[1] + lift * 0.55, l.knee[2] + sz * 0.5);
        leg.pF.set(l.foot[0] + sx, l.foot[1] + lift, l.foot[2] + sz);
        leg.pT.set(l.tarsus[0] + sx, l.tarsus[1], l.tarsus[2] + sz);
        orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.032);
        orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.028);
        orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.022);
        orientAnatomicalLimb(leg.tarsus, leg.pF, leg.pT, 0.015);
        leg.kneeCap.position.copy(leg.pK);
      }
    }

    // Mandibles dynamic aperture (right-handed R_y: negative opens outward, positive closes inward)
    const mandOpen =
      animMandOpen !== null
        ? animMandOpen
        : ant.st === 'EXCAVATE_DIG'
        ? -0.28 + Math.sin(timeSec * 14 + ant.id) * 0.22
        : carryingFoodPiece
        ? gripAperture
        : ant.ca !== CARRY.NONE
        ? -0.34
        : ant.st === 'TROPHALLAXIS'
        ? -0.28
        : pa === 6
        ? -0.16 + Math.sin(timeSec * 9.0 + ant.id) * 0.09
        : alarmed
        ? -0.36
        : 0.04;
    for (const m of mandibles) {
      m.pivot.rotation.y = m.side * mandOpen;
    }

    // Alive, mode-dependent asymmetric 12-segment elbowed antennae
    if (!isDead) {
      const antScale = isQueen ? 1.05 : 1.0;
      const isScan = pa === 1 || ant.st === 'FORAGE' || ant.st === 'PATROL';
      const isGreet = pa === 2 || ant.st === 'TROPHALLAXIS';
      const isAllogroom = pa === 6;
      const isGroomed = pa === 7;
      const isResting = !isMoving && pa === 0 && !isDigging && !isGreet && !isAllogroom && !isGroomed;

      for (let i = 0; i < antennae.length; i++) {
        const a = antennae[i];
        const seed = ant.id * 1.7 + (a.side === 1 ? 1.1 : 0);
        if (isGrooming && a.side === groomSide) {
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set(0.32 * antScale, (0.28 - groomStroke * 0.12) * antScale, a.side * 0.20 * antScale);
          pC.set(0.50 * antScale, (0.04 - groomStroke * 0.16) * antScale, a.side * 0.24 * antScale);
        } else if (isDigging) {
          const j = Math.sin(timeSec * 9.0 + seed) * 0.025;
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set(0.24 * antScale, (0.40 + j) * antScale, a.side * 0.26 * antScale);
          pC.set(0.38 * antScale, (0.34 + j * 1.4) * antScale, a.side * 0.42 * antScale);
        } else if (isAllogroom) {
          const sweep = Math.sin(timeSec * 10.5 + seed);
          const stroke = Math.cos(timeSec * 7.2 + seed * 1.2);
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set((0.39 + stroke * 0.03) * antScale, (0.30 + sweep * 0.04) * antScale, a.side * 0.20 * antScale);
          pC.set((0.68 + stroke * 0.04) * antScale, (0.06 + sweep * 0.06) * antScale, a.side * 0.26 * antScale);
        } else if (isGreet || alarmed) {
          const rate = isGreet ? 16.5 : 15.0;
          const w1 = Math.sin(timeSec * rate + seed);
          const w2 = Math.cos(timeSec * (rate * 1.23) + seed * 1.4);
          const flick = Math.pow(Math.max(0, Math.sin(timeSec * 9.5 + seed * 0.7)), 3) * 0.09;
          const reachX = pa === 2 ? 0.76 : 0.72;
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set((0.40 + w2 * 0.04) * antScale, (0.34 + w1 * 0.08) * antScale, a.side * 0.22 * antScale);
          pC.set((reachX + flick) * antScale, (0.16 + w1 * 0.12 - flick) * antScale, a.side * 0.30 * antScale);
        } else if (isScan) {
          const w1 = Math.sin(timeSec * 12.0 + seed);
          const w2 = Math.sin(timeSec * 7.3 + seed * 1.6);
          const dip = Math.pow(Math.max(0, Math.sin(timeSec * 4.2 + seed * 0.9)), 4) * (pa === 1 ? 0.14 : 0.09);
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set((0.36 + w2 * 0.03) * antScale, (0.34 + w1 * 0.05 - dip * 0.45) * antScale, a.side * 0.24 * antScale);
          pC.set((0.64 + w2 * 0.05) * antScale, (0.17 + w1 * 0.08 - dip) * antScale, a.side * (0.36 - dip * 0.25) * antScale);
        } else if (isResting || isGroomed) {
          const drift = Math.sin(timeSec * (isGroomed ? 1.0 : 1.3) + seed) * (isGroomed ? 0.015 : 0.02);
          const twitch = isGroomed ? 0 : Math.pow(Math.max(0, Math.sin(timeSec * 1.9 + seed * 2.1)), 12) * 0.08;
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set(0.35 * antScale, (0.33 + drift + twitch * 0.3) * antScale, a.side * 0.24 * antScale);
          pC.set(0.62 * antScale, (0.18 + drift * 1.5 - twitch) * antScale, a.side * 0.38 * antScale);
        } else {
          const w1 = Math.sin(timeSec * 6.5 + seed);
          const w2 = Math.cos(timeSec * 4.9 + seed * 1.3);
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set(0.36 * antScale, (0.34 + w1 * 0.04) * antScale, a.side * 0.24 * antScale);
          pC.set((0.64 + w2 * 0.035) * antScale, (0.18 + w1 * 0.065) * antScale, a.side * 0.38 * antScale);
        }
        if (activeTurning && turnYawDir !== 0 && !isGrooming && !isDigging) {
          pC.z += -turnYawDir * 0.14 * antScale;
        }
        orientAnatomicalLimb(a.scape, pA, pB, 0.020);
        orientAnatomicalLimb(a.funiculus, pB, pC, 0.0155);
        a.elbowBead.position.copy(pB);
      }
    }

    // 3D Carried cargo & trophallaxis droplet
    for (const [key, mesh] of Object.entries(cargoMeshes)) {
      const kNum = Number(key);
      const suppressed = hasExternalFoodCargo && (kNum === CARRY.SEED || kNum === CARRY.PROTEIN);
      mesh.visible = !isDead && !suppressed && kNum === (ant.ca || CARRY.NONE);
    }
    if (!isDead && ant.ca === CARRY.SOIL) {
      const v = ant.cm || 28;
      if (v !== lastSoilVariant) {
        lastSoilVariant = v;
        const [r, g, b] = variantBaseRGB(v);
        cargoSoilMat.color.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
      }
    }
    dropletMesh.visible = !isDead && ant.st === 'TROPHALLAXIS';
  }

  function dispose() {
    cargoSoilMat.dispose();
  }

  return { root, update, getMandibleCarryPose, setDetailLevel, dispose };
}
