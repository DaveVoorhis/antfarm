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
  BREAD: 8,
  CHAFF: 9,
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
  const radSegs = detail === 'macro' ? 28 : 18;
  const hRx = isQueen ? 0.225 : 0.21;
  const hRy = isQueen ? 0.228 : 0.205;
  const hRz = isQueen ? 0.235 : 0.215;

  const rings = [
    { x: -hRx * 0.98, y: hRy * 0.05, ry: hRy * 0.38, rz: hRz * 0.46, heartTop: 0.22, u: 0.0 },
    { x: -hRx * 0.76, y: hRy * 0.11, ry: hRy * 0.90, rz: hRz * 0.94, heartTop: 0.28, flattenBot: 0.14, u: 0.15 },
    { x: -hRx * 0.38, y: hRy * 0.07, ry: hRy * 1.05, rz: hRz * 1.08, heartTop: 0.22, flattenBot: 0.20, u: 0.36 },
    { x: 0.0, y: 0.02, ry: hRy * 1.00, rz: hRz * 1.02, heartTop: 0.10, flattenBot: 0.22, u: 0.56 },
    { x: hRx * 0.38, y: -hRy * 0.06, ry: hRy * 0.85, rz: hRz * 0.88, flattenBot: 0.24, u: 0.74 },
    { x: hRx * 0.72, y: -hRy * 0.16, ry: hRy * 0.62, rz: hRz * 0.72, flattenBot: 0.30, u: 0.89 },
    { x: hRx * 0.96, y: -hRy * 0.24, ry: hRy * 0.27, rz: hRz * 0.52, flattenBot: 0.24, u: 1.0 },
  ];
  const skull = createLoftX(rings, radSegs, { caps: true, capInset: 0.002 });
  if (detail !== 'macro') return skull;

  // Raised frontal lobes/carinae flanking antennal sockets + projecting clypeus
  const parts = [skull];
  for (const side of [-1, 1]) {
    const ridge = new THREE.CapsuleGeometry(0.018, hRx * 0.44, 5, 8);
    ridge.rotateZ(Math.PI * 0.5 - 0.34);
    ridge.translate(hRx * 0.46, hRy * 0.19, side * hRz * 0.25);
    parts.push(ridge);
  }
  const clypeus = new THREE.SphereGeometry(0.072, 12, 8);
  clypeus.scale(0.88, 0.58, 1.92);
  clypeus.translate(hRx * 0.80, -hRy * 0.24, 0);
  parts.push(clypeus);

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function buildMesosomaGeometry(isQueen, detail) {
  const radSegs = isQueen ? (detail === 'macro' ? 28 : 18) : (detail === 'macro' ? 26 : 16);
  const parts = [];

  if (isQueen) {
    // 1. Sloping pronotum & anterior neck collar (lower anterior shoulder)
    parts.push(createLoftX([
      { x: 0.21, y: 0.10, ry: 0.125, rz: 0.145, flattenBot: 0.26, u: 0.68 },
      { x: 0.275, y: 0.10, ry: 0.130, rz: 0.140, flattenBot: 0.28, u: 0.80 },
      { x: 0.335, y: 0.085, ry: 0.095, rz: 0.102, u: 0.92 },
      { x: 0.375, y: 0.072, ry: 0.062, rz: 0.068, u: 1.0 },
    ], radSegs, { caps: true, capInset: 0.002 }));

    // 2. Sturdy lower mesopleuron + metapleuron + steep posterior propodeum box
    parts.push(createLoftX([
      { x: -0.22, y: 0.045, ry: 0.072, rz: 0.082, u: 0.0 },
      { x: -0.165, y: 0.085, ry: 0.128, rz: 0.140, flattenBot: 0.28, flattenTop: 0.14, u: 0.14 },
      { x: -0.07, y: 0.095, ry: 0.135, rz: 0.162, flattenBot: 0.26, u: 0.32 },
      { x: 0.05, y: 0.085, ry: 0.142, rz: 0.174, flattenBot: 0.24, u: 0.52 },
      { x: 0.17, y: 0.078, ry: 0.135, rz: 0.162, flattenBot: 0.26, u: 0.72 },
      { x: 0.28, y: 0.072, ry: 0.102, rz: 0.118, flattenBot: 0.28, u: 0.88 },
    ], radSegs, { caps: true, capInset: 0.002 }));

    // 3. Massive vaulted overhanging mesoscutum dome seated snugly on mesopleuron
    parts.push(createLoftX([
      { x: -0.025, y: 0.205, ry: 0.122, rz: 0.168, flattenBot: 0.34, u: 0.34 },
      { x: 0.025, y: 0.220, ry: 0.148, rz: 0.194, flattenBot: 0.28, u: 0.44 },
      { x: 0.105, y: 0.230, ry: 0.156, rz: 0.200, flattenBot: 0.26, u: 0.56 },
      { x: 0.195, y: 0.214, ry: 0.146, rz: 0.186, flattenBot: 0.26, u: 0.70 },
      { x: 0.262, y: 0.172, ry: 0.108, rz: 0.146, flattenBot: 0.28, u: 0.80 },
      { x: 0.296, y: 0.136, ry: 0.068, rz: 0.098, u: 0.86 },
    ], radSegs, { caps: true, capInset: 0.002 }));

    // 4. Separate rounded posterior scutellum cushion right behind transscutal suture
    parts.push(createLoftX([
      { x: -0.154, y: 0.192, ry: 0.062, rz: 0.096, flattenBot: 0.24, u: 0.16 },
      { x: -0.115, y: 0.210, ry: 0.098, rz: 0.136, flattenBot: 0.24, u: 0.21 },
      { x: -0.062, y: 0.218, ry: 0.108, rz: 0.150, flattenBot: 0.24, u: 0.27 },
      { x: -0.012, y: 0.205, ry: 0.088, rz: 0.128, flattenBot: 0.26, u: 0.33 },
    ], Math.max(16, radSegs - 4), { caps: true, capInset: 0.002 }));

    // 5. Narrow metanotum ridge between scutellum and propodeum declivity
    parts.push(createLoftX([
      { x: -0.175, y: 0.155, ry: 0.044, rz: 0.098, u: 0.10 },
      { x: -0.145, y: 0.168, ry: 0.056, rz: 0.118, u: 0.14 },
      { x: -0.118, y: 0.162, ry: 0.046, rz: 0.104, u: 0.18 },
    ], 14, { caps: true, capInset: 0.001 }));

    // Paired blunt queen propodeal teeth/angles
    for (const side of [-1, 1]) {
      const tooth = createLoftY([
        { y: 0, rx: 0.038, rz: 0.030 },
        { y: 0.55, x: -0.009, rx: 0.022, rz: 0.020 },
        { y: 1.0, x: -0.020, rx: 0.007, rz: 0.007 },
      ], 8);
      tooth.scale(1, 0.078, 1);
      tooth.rotateZ(0.84);
      tooth.rotateX(side * 0.26);
      tooth.translate(-0.155, 0.148, side * 0.074);
      parts.push(tooth);
    }
  } else {
    // Fuller convex worker promesonotum arch with subtle promesonotal/metanotal contour
    const rings = [
      { x: -0.188, y: 0.042, ry: 0.064, rz: 0.070, u: 0.0 },
      { x: -0.118, y: 0.090, ry: 0.118, rz: 0.116, flattenBot: 0.26, u: 0.14 },
      { x: -0.040, y: 0.094, ry: 0.108, rz: 0.108, flattenBot: 0.24, u: 0.30 }, // metanotal groove dip
      { x: 0.046, y: 0.116, ry: 0.128, rz: 0.124, flattenBot: 0.22, u: 0.48 },
      { x: 0.150, y: 0.130, ry: 0.148, rz: 0.144, flattenBot: 0.22, u: 0.66 },
      { x: 0.246, y: 0.120, ry: 0.144, rz: 0.144, flattenBot: 0.24, u: 0.82 },
      { x: 0.322, y: 0.086, ry: 0.092, rz: 0.098, u: 0.94 },
      { x: 0.358, y: 0.070, ry: 0.055, rz: 0.060, u: 1.0 },
    ];
    parts.push(createLoftX(rings, radSegs, { caps: true, capInset: 0.002 }));

    // Curved tapered upward-and-backward propodeal spines (signature of Pogonomyrmex barbatus)
    for (const side of [-1, 1]) {
      const spine = createLoftY([
        { y: 0, rx: 0.032, rz: 0.028 },
        { y: 0.42, x: -0.012, rx: 0.019, rz: 0.017 },
        { y: 0.80, x: -0.032, rx: 0.0095, rz: 0.0085 },
        { y: 1.0, x: -0.048, rx: 0.003, rz: 0.003 },
      ], detail === 'macro' ? 10 : 6);
      spine.scale(1, 0.145, 1);
      spine.rotateZ(0.72);
      spine.rotateX(side * 0.26);
      spine.translate(-0.126, 0.142, side * 0.058);
      parts.push(spine);
    }
  }

  // Pronounced coxal socket swellings in macro detail
  if (detail === 'macro') {
    const sockets = isQueen
      ? [
          [0.22, -0.020, 0.105],
          [0.01, -0.026, 0.125],
          [-0.16, -0.016, 0.108],
        ]
      : [
          [0.22, -0.016, 0.098],
          [0.01, -0.024, 0.114],
          [-0.15, -0.014, 0.098],
        ];
    for (const [sx, sy, sz] of sockets) {
      for (const side of [-1, 1]) {
        const s = new THREE.SphereGeometry(isQueen ? 0.058 : 0.050, 10, 8);
        s.scale(1.18, 0.90, 0.90);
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
  // Slender pedunculate petiole with sharply peaked triangular dorsal node and subpetiolar keel/tooth
  const node = createLoftX([
    { x: -0.108, y: 0.0, ry: 0.044, rz: 0.048, u: 0.0 },
    { x: -0.068, y: 0.018, ry: 0.088, rz: 0.068, u: 0.26 },
    { x: -0.032, y: 0.042, ry: 0.124, rz: 0.082, flattenBot: 0.24, u: 0.48 },
    { x: 0.008, y: 0.014, ry: 0.072, rz: 0.060, u: 0.72 },
    { x: 0.036, y: 0.002, ry: 0.040, rz: 0.042, u: 0.90 },
    { x: 0.056, y: 0.0, ry: 0.034, rz: 0.038, u: 1.0 },
  ], 18, { caps: true, capInset: 0.001 });
  const tooth = new THREE.ConeGeometry(0.022, 0.042, 6);
  tooth.rotateZ(Math.PI - 0.35);
  tooth.translate(0.006, -0.042, 0);
  const merged = mergeGeometries([node, tooth]);
  node.dispose();
  tooth.dispose();
  return merged;
}

function buildPostPetioleGeometry() {
  // Rounded convex bell-shaped postpetiole joining seamlessly into gaster socket
  const rings = [
    { x: -0.090, y: 0.006, ry: 0.098, rz: 0.106, u: 0.0 },
    { x: -0.034, y: 0.028, ry: 0.124, rz: 0.114, flattenBot: 0.24, u: 0.42 },
    { x: 0.024, y: 0.010, ry: 0.086, rz: 0.080, u: 0.78 },
    { x: 0.056, y: 0.0, ry: 0.052, rz: 0.052, u: 1.0 },
  ];
  return createLoftX(rings, 18, { caps: true, capInset: 0.001 });
}

function buildWaistSetaeGeometry() {
  const hairs = [];
  for (const side of [-1, 1]) {
    // Erect pale-golden bristles crowning petiole node peak
    hairs.push(
      { pos: [-0.052, 0.140, side * 0.026], dir: [-0.28, 0.94, side * 0.18], bend: [-0.20, -0.05, 0], len: 0.092, baseR: 0.0062, segments: 3 },
      { pos: [-0.022, 0.132, side * 0.032], dir: [-0.12, 0.96, side * 0.24], bend: [-0.18, -0.04, 0], len: 0.082, baseR: 0.0058, segments: 3 },
      // Postpetiole dome bristles (in postPetiole local space)
      { pos: [-0.155, 0.136, side * 0.042], dir: [-0.30, 0.92, side * 0.24], bend: [-0.22, -0.06, 0], len: 0.095, baseR: 0.0062, segments: 3 },
      { pos: [-0.122, 0.128, side * 0.048], dir: [-0.16, 0.94, side * 0.26], bend: [-0.20, -0.06, 0], len: 0.084, baseR: 0.0058, segments: 3 }
    );
  }
  return createCurvedBristleGeometry(hairs);
}

/**
 * Plump glossy teardrop-ovate overlapping-plate gaster along X (u=0 anterior socket -> u=1 sting apex).
 * Broadly rounded T1 covers u=0..0.55; clean stepped lips at T2..T5; strictly within ry/rz <= 1.02.
 */
function buildGasterGeometry(detail) {
  const radSegs = detail === 'macro' ? 32 : 20;
  const rings = [
    { x: 0.96, y: 0.00, ry: 0.25, rz: 0.27, u: 0.0 },
    { x: 0.80, y: 0.04, ry: 0.72, rz: 0.74, flattenBot: 0.12, u: 0.10 },
    { x: 0.56, y: 0.055, ry: 0.94, rz: 0.95, flattenBot: 0.15, u: 0.22 },
    { x: 0.26, y: 0.055, ry: 1.02, rz: 1.02, flattenBot: 0.16, u: 0.38 },
    { x: -0.06, y: 0.040, ry: 1.01, rz: 1.01, flattenBot: 0.16, u: 0.54 }, // T1 posterior lip
    { x: -0.09, y: 0.036, ry: 0.96, rz: 0.96, flattenBot: 0.16, u: 0.555 },
    { x: -0.26, y: 0.015, ry: 0.94, rz: 0.94, flattenBot: 0.14, u: 0.64 },
    { x: -0.42, y: -0.010, ry: 0.88, rz: 0.88, flattenBot: 0.13, u: 0.715 }, // T2 lip
    { x: -0.45, y: -0.015, ry: 0.83, rz: 0.83, flattenBot: 0.13, u: 0.725 },
    { x: -0.66, y: -0.048, ry: 0.71, rz: 0.71, u: 0.835 }, // T3 lip
    { x: -0.69, y: -0.052, ry: 0.66, rz: 0.66, u: 0.845 },
    { x: -0.84, y: -0.078, ry: 0.49, rz: 0.49, u: 0.925 }, // T4 lip
    { x: -0.86, y: -0.082, ry: 0.44, rz: 0.44, u: 0.935 },
    { x: -0.96, y: -0.102, ry: 0.24, rz: 0.24, u: 0.97 },
    { x: -1.01, y: -0.114, ry: 0.11, rz: 0.11, u: 0.99 },
    { x: -1.04, y: -0.120, ry: 0.04, rz: 0.04, u: 1.0 }, // tapered sting tip
  ];
  return createLoftX(rings, radSegs, { caps: true, capInset: 0.002 });
}

function buildCoxaGeometry() {
  return createLoftY([
    { y: 0.0, rx: 0.65, rz: 0.65 },
    { y: 0.28, rx: 1.32, rz: 1.24 },
    { y: 0.62, rx: 1.22, rz: 1.12 },
    { y: 0.86, rx: 0.92, rz: 0.88 }, // trochanter transition collar
    { y: 1.0, rx: 0.74, rz: 0.74 },
  ], 14);
}

function buildFemurGeometry(detail) {
  const segs = detail === 'macro' ? 14 : 10;
  // Unit height (y=0..1), trochanter neck into chunkier bowed muscular belly
  return createLoftY([
    { y: 0.0, x: 0.0, rx: 0.68, rz: 0.68 },
    { y: 0.10, x: 0.14, rx: 0.86, rz: 0.80 },
    { y: 0.34, x: 0.48, rx: 1.34, rz: 1.14 }, // swollen muscular belly
    { y: 0.62, x: 0.42, rx: 1.24, rz: 1.06 },
    { y: 0.85, x: 0.18, rx: 0.92, rz: 0.86 },
    { y: 1.0, x: 0.0, rx: 0.84, rz: 0.84 }, // distal knee condyle
  ], segs);
}

function buildTibiaGeometry(detail) {
  const segs = detail === 'macro' ? 12 : 8;
  const shaft = createLoftY([
    { y: 0.0, rx: 0.74, rz: 0.74 },
    { y: 0.25, x: -0.07, rx: 0.80, rz: 0.78 },
    { y: 0.65, x: -0.09, rx: 1.02, rz: 0.96 },
    { y: 0.92, x: -0.02, rx: 1.18, rz: 1.10 },
    { y: 1.0, rx: 0.84, rz: 0.84 },
  ], segs);
  if (detail !== 'macro') return shaft;

  // Curved distal apical tibial spur protruding toward local -X
  const spur = new THREE.ConeGeometry(0.34, 0.26, 6);
  spur.translate(0, 0.13, 0);
  spur.rotateZ(Math.PI * 0.76);
  spur.translate(-0.82, 0.93, 0);
  const merged = mergeGeometries([shaft, spur]);
  shaft.dispose();
  spur.dispose();
  return merged;
}

function buildTibiaSetaeGeometry() {
  // Built in UNIFORM length=1.0 space (rendered with uniform scale=len via orientUniformLimb -> zero stretch!)
  const hairs = [];
  const rShaft = 0.066;
  const stations = [0.18, 0.34, 0.50, 0.66, 0.82];
  for (let i = 0; i < stations.length; i++) {
    const y = stations[i];
    const sides = i % 2 === 0 ? [0, Math.PI * 0.66, Math.PI * 1.33] : [Math.PI * 0.33, Math.PI, Math.PI * 1.66];
    for (const a of sides) {
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      hairs.push({
        pos: [ca * rShaft, y, sa * rShaft],
        dir: [ca * 0.72, 0.68, sa * 0.72],
        bend: [ca * 0.10, 0.08, sa * 0.10],
        len: 0.145,
        baseR: 0.010,
        segments: 2,
      });
    }
  }
  return createCurvedBristleGeometry(hairs);
}

function buildTarsusGeometry(detail) {
  if (detail !== 'macro') {
    return createLoftY([
      { y: 0.0, rx: 0.96, rz: 0.96 },
      { y: 0.55, x: 0.14, rx: 0.84, rz: 0.84 },
      { y: 1.0, x: 0.0, rx: 0.56, rz: 0.56 },
    ], 7);
  }
  const parts = [];
  // Longer basal metatarsus (~45% of tarsus) + 4 smaller distal tarsomeres + paired pretarsal claws
  const beads = [
    { y0: 0.00, y1: 0.45, x0: 0.00, x1: 0.16, r: 0.94 },
    { y0: 0.43, y1: 0.58, x0: 0.16, x1: 0.20, r: 0.86 },
    { y0: 0.56, y1: 0.71, x0: 0.20, x1: 0.18, r: 0.82 },
    { y0: 0.69, y1: 0.83, x0: 0.18, x1: 0.10, r: 0.78 },
    { y0: 0.81, y1: 0.96, x0: 0.10, x1: 0.00, r: 0.88 },
  ];
  for (const b of beads) {
    parts.push(createLoftY([
      { y: b.y0, x: b.x0, rx: b.r * 0.66, rz: b.r * 0.66 },
      { y: (b.y0 + b.y1) * 0.5, x: (b.x0 + b.x1) * 0.5, rx: b.r, rz: b.r },
      { y: b.y1, x: b.x1, rx: b.r * 0.64, rz: b.r * 0.64 },
    ], 8));
  }
  for (const side of [-1, 1]) {
    const claw = new THREE.ConeGeometry(0.32, 0.17, 5);
    claw.translate(0, 0.085, 0);
    claw.rotateZ(0.88);
    claw.rotateX(side * 0.62);
    claw.translate(-0.09, 0.94, side * 0.25);
    parts.push(claw);
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function buildScapeGeometry(detail) {
  return createLoftY([
    { y: 0.0, rx: 0.68, rz: 0.68 }, // basal radicle bulb
    { y: 0.08, rx: 1.08, rz: 1.08 },
    { y: 0.22, x: 0.16, rx: 0.80, rz: 0.80 },
    { y: 0.58, x: 0.24, rx: 0.90, rz: 0.90 },
    { y: 0.92, x: 0.06, rx: 1.18, rz: 1.18 },
    { y: 1.0, rx: 0.84, rz: 0.84 },
  ], detail === 'macro' ? 12 : 8);
}

function buildFuniculusGeometry(detail) {
  if (detail !== 'macro') {
    return createLoftY([
      { y: 0.0, rx: 0.72, rz: 0.72 },
      { y: 0.68, rx: 1.02, rz: 1.02 },
      { y: 1.0, rx: 0.58, rz: 0.58 },
    ], 7);
  }
  // 11-bead clubless gradually-thickening ovoid-conical flagellum (authentic P. barbatus)
  const parts = [];
  const segs = 11;
  for (let i = 0; i < segs; i++) {
    const t0 = i / segs;
    const t1 = (i + 1) / segs;
    const f = i / (segs - 1);
    const r = 0.74 + f * 0.42;
    const tipR = i === segs - 1 ? 0.18 : r * 0.72;
    parts.push(createLoftY([
      { y: t0, rx: r * 0.60, rz: r * 0.60 },
      { y: t0 + (t1 - t0) * 0.56, rx: r, rz: r },
      { y: t1, rx: tipR, rz: tipR },
    ], 10));
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function buildPsammophoreGeometry(isQueen) {
  const hRx = isQueen ? 0.225 : 0.21;
  const hRy = isQueen ? 0.228 : 0.205;
  const hRz = isQueen ? 0.235 : 0.215;
  const countPerSide = isQueen ? 9 : 13;
  const hairs = [];
  // Graceful forward-curving pale-gold ventral beard hairs beneath the cranium
  for (const side of [-1, 1]) {
    for (let i = 0; i < countPerSide; i++) {
      const f = i / (countPerSide - 1);
      const x = hRx * (-0.54 + f * 1.08);
      const z = side * hRz * (0.28 + Math.sin(f * Math.PI) * 0.36);
      hairs.push({
        pos: [x, -hRy * 0.72, z],
        dir: [0.34 + f * 0.14, -0.92, -side * 0.15],
        bend: [0.48, 0.38, -side * 0.18],
        len: (isQueen ? 0.135 : 0.145) + Math.sin(f * Math.PI) * 0.062,
        baseR: 0.0084,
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
  // ~32 pale straw-gold erect setae framing vertex, occiput, cheeks, and frons
  const pts = [
    [-0.78, 0.62, 0.32], [-0.66, 0.80, 0.24], [-0.52, 0.90, 0.44], [-0.36, 0.96, 0.22],
    [-0.22, 0.98, 0.50], [-0.04, 0.96, 0.30], [0.14, 0.90, 0.42], [0.30, 0.82, 0.26],
    [0.44, 0.68, 0.34], [0.56, 0.50, 0.28], [-0.62, 0.44, 0.72], [-0.38, 0.56, 0.80],
    [-0.10, 0.62, 0.82], [0.18, 0.46, 0.84], [0.36, 0.28, 0.76], [-0.46, 0.14, 0.90],
  ];
  for (const side of [-1, 1]) {
    for (const [bx, by, bz] of pts) {
      hairs.push({
        pos: [hRx * bx, hRy * by, side * hRz * bz],
        dir: [bx * 0.26 + 0.10, by * 0.88 + 0.12, side * bz * 0.62],
        bend: [-0.22, -0.08, side * 0.05],
        len: 0.092,
        baseR: 0.0066,
        segments: 3,
      });
    }
  }
  return createCurvedBristleGeometry(hairs);
}

function buildThoraxSetaeGeometry(isQueen) {
  const hairs = [];
  // ~30 setae following queen's mesoscutum/scutellum dome or worker's promesonotum
  const rows = isQueen
    ? [
        [0.27, 0.22, 0.06], [0.24, 0.29, 0.11], [0.19, 0.34, 0.07], [0.14, 0.37, 0.12],
        [0.08, 0.37, 0.05], [0.03, 0.36, 0.13], [-0.04, 0.31, 0.06], [-0.08, 0.31, 0.09],
        [-0.12, 0.28, 0.06], [0.22, 0.24, 0.15], [0.06, 0.28, 0.18], [-0.14, 0.21, 0.08],
        [0.16, 0.36, 0.015], [0.01, 0.35, 0.015], [-0.10, 0.31, 0.015],
      ]
    : [
        [0.29, 0.18, 0.05], [0.25, 0.24, 0.08], [0.20, 0.26, 0.11], [0.15, 0.27, 0.06],
        [0.10, 0.26, 0.10], [0.05, 0.24, 0.05], [0.00, 0.21, 0.09], [-0.05, 0.20, 0.05],
        [-0.10, 0.20, 0.08], [-0.14, 0.18, 0.06], [0.22, 0.25, 0.015], [0.12, 0.26, 0.015],
        [0.02, 0.22, 0.015], [-0.08, 0.19, 0.015], [0.16, 0.20, 0.12],
      ];
  for (const [x, y, z] of rows) {
    for (const side of z > 0.03 ? [-1, 1] : [1]) {
      hairs.push({
        pos: [x, y, side * z],
        dir: [-0.16, 0.94, side * 0.28],
        bend: [-0.26, -0.06, 0],
        len: 0.082,
        baseR: 0.0062,
        segments: 3,
      });
    }
  }
  return createCurvedBristleGeometry(hairs);
}

function buildGasterSetaeGeometry() {
  const hairs = [];
  // ~88 finer backward-lying pale straw-amber setae across 6 concentric rings (rear T1 + dense T2..T5 fringes)
  const rings = [
    { x: 0.42, r: 0.98, count: 12, len: 0.115, phase: 0.0 },
    { x: 0.14, r: 1.01, count: 16, len: 0.132, phase: 0.20 },
    { x: -0.10, r: 0.99, count: 18, len: 0.138, phase: 0.10 },
    { x: -0.40, r: 0.87, count: 16, len: 0.142, phase: 0.25 },
    { x: -0.66, r: 0.70, count: 14, len: 0.140, phase: 0.15 },
    { x: -0.84, r: 0.47, count: 12, len: 0.132, phase: 0.30 },
  ];
  for (const rg of rings) {
    for (let i = 0; i < rg.count; i++) {
      const ang = (i / rg.count) * Math.PI * 2 + rg.phase;
      const sy = Math.sin(ang);
      const sz = Math.cos(ang);
      hairs.push({
        pos: [rg.x, sy * rg.r + (rg.x < -0.35 ? -0.03 : 0.03), sz * rg.r],
        dir: [-0.74, sy * 0.58, sz * 0.58],
        bend: [-0.30, -0.10 * sy, -0.05 * sz],
        len: rg.len,
        baseR: 0.0068,
        segments: 3,
      });
    }
  }
  return createCurvedBristleGeometry(hairs);
}

function buildCurledCorpseCargoGeometry() {
  const parts = [];
  const head = new THREE.SphereGeometry(0.11, 8, 6);
  head.scale(1.0, 0.95, 1.05);
  head.translate(0.18, -0.04, 0);
  const thorax = new THREE.SphereGeometry(0.12, 8, 6);
  thorax.scale(1.35, 0.72, 0.78);
  thorax.translate(0.0, 0.02, 0);
  const gaster = new THREE.SphereGeometry(0.16, 10, 8);
  gaster.scale(1.22, 0.86, 0.88);
  gaster.rotateZ(0.55);
  gaster.translate(-0.18, -0.06, 0);
  parts.push(head, thorax, gaster);
  for (const side of [-1, 1]) {
    const leg = new THREE.CapsuleGeometry(0.018, 0.16, 3, 5);
    leg.rotateZ(0.4);
    leg.rotateX(side * 0.45);
    leg.translate(0.04, -0.10, side * 0.08);
    parts.push(leg);
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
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
      tibiaSetae: buildTibiaSetaeGeometry(),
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
      wingScar: new THREE.SphereGeometry(1, 12, 8),
      tegula: new THREE.SphereGeometry(1, 10, 8),
      clypealRim: new THREE.SphereGeometry(1, 12, 8),
      palpTuft: new THREE.SphereGeometry(1, 8, 6),
      queenOcelli: buildQueenOcelliGeometry(),

      psammophoreWorker: buildPsammophoreGeometry(false),
      psammophoreQueen: buildPsammophoreGeometry(true),
      headSetaeWorker: buildHeadSetaeGeometry(false),
      headSetaeQueen: buildHeadSetaeGeometry(true),
      thoraxSetaeWorker: buildThoraxSetaeGeometry(false),
      thoraxSetaeQueen: buildThoraxSetaeGeometry(true),
      waistSetae: buildWaistSetaeGeometry(),
      gasterSetae: buildGasterSetaeGeometry(),

      droplet: new THREE.SphereGeometry(1, 12, 10),
      soilPellet: props.geo.soilPellet,
      cargoSeed: props.geo.millet,
      cargoProtein: props.geo.protein[0],
      cargoBread: props.geo.bread[0],
      cargoChaff: props.geo.chaff[0],
      cargoEgg: props.geo.egg,
      cargoLarva: props.geo.larva,
      cargoPupa: props.geo.pupa,
      cargoCorpse: buildCurledCorpseCargoGeometry(),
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
      cargoBread: props.mat.bread,
      cargoChaff: props.mat.chaff,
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

function orientUniformLimb(mesh, p0, p1, refUp = _defaultUp) {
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
  mesh.scale.set(len, len, len);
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
      // Elongated dark-shadowed axillary wing-scar cleft tucked neatly in the lateral seam
      const scar = mkPart(assets.geo.wingScar, assets.mat.wingScar, false);
      scar.position.set(-0.02, 0.165, side * 0.168);
      scar.scale.set(0.095, 0.020, 0.022);
      scar.rotation.z = 0.06;
      scar.rotation.y = side * 0.08;
      thoraxPivot.add(scar);

      // Subtle glossy amber anterior wing-base tegula scale
      const tegula = mkPart(assets.geo.tegula, assets.mat.tegula, false);
      tegula.position.set(0.08, 0.180, side * 0.178);
      tegula.scale.set(0.036, 0.022, 0.019);
      tegula.rotation.z = 0.16;
      thoraxPivot.add(tegula);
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
    const tibiaBris = mkPart(assets.geo.tibiaSetae, assets.mat.seta, false);
    macroOnlyNodes.push(tibiaBris);
    const tarsus = registerLod(mkPart(assets.geo.tarsusHigh, legMat, false), assets.geo.tarsusHigh, assets.geo.tarsusStd);
    const kneeCap = mkPart(assets.geo.jointBead, legMat, false);
    kneeCap.scale.setScalar(0.036);
    thoraxPivot.add(coxa, femur, tibia, tibiaBris, tarsus, kneeCap);
    return {
      def,
      coxa,
      femur,
      tibia,
      tibiaBris,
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
  craniumGroup.rotation.z = isQueen ? -0.40 : -0.34; // hypognathous tilt downward
  headRig.add(craniumGroup);

  const headHigh = isQueen ? assets.geo.queenHeadHigh : assets.geo.workerHeadHigh;
  const headStd = isQueen ? assets.geo.queenHeadStd : assets.geo.workerHeadStd;
  const headCore = registerLod(mkPart(headHigh, headMat, true), headHigh, headStd);
  craniumGroup.add(headCore);

  // Dark clypeal anterior rim band right above mandible insertions
  const clypealRim = mkPart(assets.geo.clypealRim, assets.mat.clypealRim, false);
  clypealRim.position.set(hRx * 0.80, -hRy * 0.34, 0);
  clypealRim.scale.set(0.062, 0.032, hRz * 0.56);
  clypealRim.rotation.z = -0.25;
  craniumGroup.add(clypealRim);

  // Subtle golden-amber maxillary/labial palp tuft tucked ventrally beneath mandibles
  const palpTuft = mkPart(assets.geo.palpTuft, assets.mat.palp, false);
  palpTuft.position.set(hRx * 0.72, -hRy * 0.62, 0);
  palpTuft.scale.set(0.048, 0.032, 0.068);
  craniumGroup.add(palpTuft);
  macroOnlyNodes.push(palpTuft);

  // Flush oval almond-dome compound eyes conforming smoothly against lateral cheeks
  for (const side of [-1, 1]) {
    const eye = mkPart(assets.geo.eye, assets.mat.eye, false);
    eye.position.set(hRx * 0.14, hRy * 0.12, side * hRz * 0.90);
    eye.scale.set(isQueen ? 0.060 : 0.052, isQueen ? 0.088 : 0.074, isQueen ? 0.036 : 0.034);
    eye.rotation.y = side * -0.16;
    eye.rotation.x = side * 0.14;
    craniumGroup.add(eye);
  }

  // Queen 3-dome dorsal ocelli (visible in both macro and standard LOD)
  if (isQueen) {
    const ocelli = mkPart(assets.geo.queenOcelli, assets.mat.eye, false);
    craniumGroup.add(ocelli);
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
    [CARRY.BREAD]: mkPart(assets.geo.cargoBread, assets.mat.cargoBread),
    [CARRY.CHAFF]: mkPart(assets.geo.cargoChaff, assets.mat.cargoChaff),
    [CARRY.EGG]: mkPart(assets.geo.cargoEgg, assets.mat.cargoEgg),
    [CARRY.LARVA]: mkPart(assets.geo.cargoLarva, assets.mat.cargoLarva),
    [CARRY.PUPA]: mkPart(assets.geo.cargoPupa, assets.mat.cargoPupa),
    [CARRY.CORPSE]: mkPart(assets.geo.cargoCorpse, assets.mat.cargoCorpse),
  };
  const fallbackSeedDims = getFoodDimensionsMM('seeds', 1, 1, 1);
  const fallbackProtDims = getFoodDimensionsMM('protein', 1, 1, 1);
  const fallbackBreadDims = getFoodDimensionsMM('bread', 1, 1, 1);
  const fallbackChaffDims = getFoodDimensionsMM('chaff', 1, 1, 1);
  const seedRxLocal = fallbackSeedDims.rx / sizeMM;
  const protRxLocal = fallbackProtDims.rx / sizeMM;
  const breadRxLocal = fallbackBreadDims.rx / sizeMM;
  const chaffRxLocal = fallbackChaffDims.rx / sizeMM;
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
  cargoMeshes[CARRY.BREAD].scale.set(
    breadRxLocal,
    fallbackBreadDims.ry / sizeMM,
    fallbackBreadDims.rz / sizeMM
  );
  cargoMeshes[CARRY.BREAD].position.set(
    Math.max(hRx * 1.24, hRx * 0.96 + breadRxLocal) - hRx * 1.24,
    0.06 * hRy,
    0
  );
  cargoMeshes[CARRY.CHAFF].scale.set(
    chaffRxLocal,
    fallbackChaffDims.ry / sizeMM,
    fallbackChaffDims.rz / sizeMM
  );
  cargoMeshes[CARRY.CHAFF].position.set(
    Math.max(hRx * 1.24, hRx * 0.96 + chaffRxLocal) - hRx * 1.24,
    0.06 * hRy,
    0
  );
  cargoMeshes[CARRY.EGG].scale.setScalar(0.22);
  cargoMeshes[CARRY.LARVA].scale.setScalar(0.24);
  cargoMeshes[CARRY.PUPA].scale.setScalar(0.22);
  cargoMeshes[CARRY.CORPSE].scale.setScalar(1.0);
  const cargoMeshList = Object.entries(cargoMeshes).map(([k, mesh]) => {
    const kNum = Number(k);
    mesh.visible = false;
    cargoGroup.add(mesh);
    return {
      kNum,
      mesh,
      isFoodPiece:
        kNum === CARRY.SEED ||
        kNum === CARRY.PROTEIN ||
        kNum === CARRY.BREAD ||
        kNum === CARRY.CHAFF,
    };
  });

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

  const waistSetae = mkPart(assets.geo.waistSetae, assets.mat.seta, false);
  waistPivot.add(waistSetae);
  macroOnlyNodes.push(waistSetae);

  const gasterHolder = new THREE.Group();
  gasterHolder.position.set(isQueen ? -0.39 : -0.34, isQueen ? 0.08 : 0.02, 0);
  gasterHolder.rotation.z = isQueen ? -0.15 : -0.11;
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
  let lastLp = null;
  let deadPosed = false;
  let lastDeadX = NaN;
  let lastDeadY = NaN;
  let lastDeadZ = NaN;
  let lastDeadA = NaN;
  let lastDeadFl = undefined;
  let legsAtRestPose = false;
  let legsRestMacro = true;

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

  function getMouthWorldPos(outPos) {
    root.updateMatrixWorld(true);
    return cargoGroup.getWorldPosition(outPos);
  }

  function update(ant, timeSec, hasExternalFoodCargo = false, carriedFoodDims = null, suppressOwnDroplet = false) {
    if (isDead && deadPosed) {
      const deadX = ant.x;
      const deadY = ant.y;
      const deadZ = clamp(ant.z ?? 0, -4.4, 4.4);
      const deadA = ant.a || 0;
      if (
        deadX !== lastDeadX ||
        deadY !== lastDeadY ||
        deadZ !== lastDeadZ ||
        deadA !== lastDeadA ||
        ant.fl !== lastDeadFl
      ) {
        let deadFl;
        if (ant.fl === 0 || ant.fl === 1) {
          deadFl = ant.fl === 1;
        } else {
          const cosA = Math.cos(deadA);
          deadFl = facingLeftById.get(ant.id) ?? cosA < 0;
          if (cosA < -0.14) deadFl = true;
          else if (cosA > 0.14) deadFl = false;
        }
        facingLeftById.set(ant.id, deadFl);
        const deadRoll = deadFl ? wrapAngleLocal(deadA - Math.PI) : deadA;
        root.position.set(deadX - 160, 105 - deadY, deadZ);
        root.rotation.set(0, 0, -deadRoll);
        lastDeadX = deadX;
        lastDeadY = deadY;
        lastDeadZ = deadZ;
        lastDeadA = deadA;
        lastDeadFl = ant.fl;
      }
      return;
    }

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
    const lpDelta = lastLp === null ? 0 : Math.abs(lp - lastLp);
    lastLp = lp;
    const moving = !isDead && ((ant.sp || 0) > 0.16 || isTurning || lpDelta > 0.004);
    const alarmed = !isDead && ant.al === 1;

    if (facingLeftById.size > 600) facingLeftById.clear();
    if (turnCacheById.size > 600) turnCacheById.clear();
    if (visStateById.size > 600) visStateById.clear();

    const useQuat = !isDead && Array.isArray(ant.q) && ant.q.length === 4;
    let facingLeft;
    let fromFacingLeft;
    let simRoll;
    let yawHead;
    let yawThorax;
    let yawGaster;
    let headLead = 0;
    let gasterLag = 0;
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
      headLead = Math.min(0.55, Math.atan2(dHead, turnR)) * envHead;
      gasterLag = Math.min(0.68, Math.atan2(dGaster, turnR)) * envGaster;
      yawHead = yawThorax + turnYawDir * headLead;
      yawGaster = yawThorax - turnYawDir * gasterLag;

      visStateById.set(ant.id, {
        yaw: yawThorax,
        roll: simRoll,
        fl: facingLeft,
        surfBlend: visStateById.get(ant.id)?.surfBlend ?? (ant.sf || 0),
        localTurn: null,
        prevX: ant.x,
        prevY: ant.y,
        prevZ: ant.z ?? 0,
        travelYaw: 0,
      });
    } else if (useQuat) {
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
      simRoll = facingLeft ? wrapAngleLocal(angle - Math.PI) : angle;
      yawThorax = 0;
      yawHead = 0;
      yawGaster = 0;
      let vis = visStateById.get(ant.id);
      if (vis) {
        vis.yaw = facingLeft ? Math.PI : 0;
        vis.roll = simRoll;
        vis.fl = facingLeft;
        vis.surfBlend = ant.sf || 0;
        vis.localTurn = null;
        vis.prevX = ant.x;
        vis.prevY = ant.y;
        vis.prevZ = ant.z ?? 0;
        vis.travelYaw = 0;
      } else {
        visStateById.set(ant.id, {
          yaw: facingLeft ? Math.PI : 0,
          roll: simRoll,
          fl: facingLeft,
          surfBlend: ant.sf || 0,
          localTurn: null,
          prevX: ant.x,
          prevY: ant.y,
          prevZ: ant.z ?? 0,
          travelYaw: 0,
        });
      }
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
        vis = {
          yaw: baseYaw,
          roll: targetRoll,
          fl: facingLeft,
          surfBlend: ant.sf || 0,
          localTurn: null,
          prevX: ant.x,
          prevY: ant.y,
          prevZ: ant.z ?? 0,
          travelYaw: 0,
        };
        visStateById.set(ant.id, vis);
      } else if (vis.fl !== facingLeft && !isDead) {
        const onGlassNow = Math.abs(vis.surfBlend ?? (ant.sf || 0)) > 0.45 && (ant.sf === 1 || ant.sf === -1);
        if (onGlassNow) {
          vis.fl = facingLeft;
          vis.yaw = baseYaw;
          vis.roll = targetRoll;
          vis.localTurn = null;
        } else {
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
      }

      const dxVis = ant.x - (vis.prevX ?? ant.x);
      const dyVis = ant.y - (vis.prevY ?? ant.y);
      const dzVis = (ant.z ?? 0) - (vis.prevZ ?? (ant.z ?? 0));
      vis.prevX = ant.x;
      vis.prevY = ant.y;
      vis.prevZ = ant.z ?? 0;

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
        vis.travelYaw = 0;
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

        let targetTravelYaw = 0;
        if (
          !isDead &&
          Math.abs(vis.surfBlend ?? 0) < 0.25 &&
          dt > 0.002 &&
          dt < 0.09 &&
          Math.hypot(dxVis, dyVis, dzVis) < 4.0
        ) {
          const vx = dxVis / dt;
          const vy = dyVis / dt;
          const vz = dzVis / dt;
          const fwdSpeed = vx * Math.cos(angle) + vy * Math.sin(angle);
          if (fwdSpeed > 0.7 && Math.abs(vz) > 0.22 && Math.abs(ant.z ?? 0) < 3.3) {
            targetTravelYaw = clamp((facingLeft ? 1 : -1) * Math.atan2(vz, Math.max(1.4, fwdSpeed)), -0.42, 0.42);
          }
        }
        vis.travelYaw = (vis.travelYaw ?? 0) + (targetTravelYaw - (vis.travelYaw ?? 0)) * Math.min(1, dt * 8.0);

        const scanAmp =
          ant.st === 'TROPHALLAXIS'
            ? 0.012
            : pa === 1
            ? 0.42
            : pa === 2
            ? isQueen
              ? 0.04
              : 0.08
            : !moving && !isDead
            ? 0.06
            : 0;
        const scanRate = ant.st === 'TROPHALLAXIS' ? 3.5 : pa === 1 ? 4.2 : pa === 2 ? (isQueen ? 3.5 : 7.5) : 1.05;
        const idleScan = !isDead && scanAmp > 0 ? Math.sin(timeSec * scanRate + ant.id * 1.9) * scanAmp : 0;
        const thoraxScan = !isDead && pa === 1 ? Math.sin(timeSec * 2.1 + ant.id * 1.9) * 0.08 : 0;
        yawThorax = vis.yaw + thoraxScan + (isDead ? 0 : vis.travelYaw);
        yawGaster = vis.yaw + (isDead ? 0 : vis.travelYaw * 0.85);
        yawHead = vis.yaw + idleScan + (isDead ? 0 : vis.travelYaw * 1.15);
      }
    }

    const activeTurning = isTurning || localTurnActive;
    const isMoving = moving || localTurnActive;

    const renderZ = clamp(ant.z ?? 0, -4.4, 4.4);
    const gaitFreq = alarmed ? lp * 1.25 : lp;
    const bodyBob = !isDead && isMoving && !activeTurning ? Math.abs(Math.sin(gaitFreq)) * 0.014 : 0;

    if (useQuat) {
      const scanAmp =
        ant.st === 'TROPHALLAXIS'
          ? 0.012
          : pa === 1
          ? 0.42
          : pa === 2
          ? isQueen
            ? 0.04
            : 0.08
          : !moving
          ? 0.06
          : 0;
      const scanRate = ant.st === 'TROPHALLAXIS' ? 3.5 : pa === 1 ? 4.2 : pa === 2 ? (isQueen ? 3.5 : 7.5) : 1.05;
      const idleScan = scanAmp > 0 ? Math.sin(timeSec * scanRate + ant.id * 1.9) * scanAmp : 0;
      const thoraxScan = pa === 1 ? Math.sin(timeSec * 2.1 + ant.id * 1.9) * 0.08 : 0;
      const headRelYaw = Number.isFinite(ant.hy) ? ant.hy : isTurning ? turnYawDir * headLead : 0;
      const gasterRelYaw = Number.isFinite(ant.gy) ? ant.gy : isTurning ? -turnYawDir * gasterLag : 0;
      yawThorax = thoraxScan;
      yawHead = yawThorax + headRelYaw + idleScan;
      yawGaster = yawThorax + gasterRelYaw;

      root.position.set(ant.x - 160, 105 - ant.y, renderZ);
      root.quaternion.set(ant.q[0], ant.q[1], ant.q[2], ant.q[3]).normalize();
      postureGroup.rotation.set(0, 0, 0);
      postureGroup.position.set(0, 0, 0);
      postureGroup.scale.set(1, 1, 1);
      thoraxPivot.position.y = (isQueen ? 0.1265 : 0) + bodyBob;
      thoraxPivot.rotation.set(0, yawThorax, 0);
    } else {
      const visRef = visStateById.get(ant.id);
      const targetSurf = isDead ? 0 : (ant.sf || 0);
      if (visRef) {
        const prevSurf = visRef.surfBlend ?? targetSurf;
        visRef.surfBlend = prevSurf + (targetSurf - prevSurf) * Math.min(1, dt * 14.0);
      }
      const surfBlend = visRef ? visRef.surfBlend : targetSurf;
      const surfRollX = isDead ? 0 : surfBlend * (Math.PI * 0.5);

      // World placement (sim Y-down -> Three.js Y-up)
      root.position.set(ant.x - 160, 105 - ant.y, renderZ);
      root.rotation.set(0, 0, -simRoll);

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
    }

    const flipSign = fromFacingLeft ? -1 : 1;
    let headBend = isDead
      ? 0.18
      : useQuat && Number.isFinite(ant.hb)
      ? clamp(ant.hb, -0.62, 0.62)
      : isTurning
      ? 0
      : clamp(angleDiff(angle, ant.ha ?? angle) * flipSign, -0.62, 0.62);
    let gasterBend = isDead
      ? -0.22
      : useQuat && Number.isFinite(ant.gb)
      ? clamp(ant.gb, -0.78, 0.78)
      : isTurning
      ? 0
      : clamp(angleDiff(angle, ant.ga ?? angle) * flipSign, -0.78, 0.78);

    const isGrooming = !isDead && !isMoving && pa === 3;
    const groomIdx = ant.id % 2;
    const groomStroke = isGrooming ? (Math.sin(timeSec * 2.4 * Math.PI * 2 + ant.id) * 0.5 + 0.5) : 0;
    const groomSide = legs[groomIdx].def.side;

    const carryingFoodPiece =
      ant.ca === CARRY.SEED ||
      ant.ca === CARRY.PROTEIN ||
      ant.ca === CARRY.BREAD ||
      ant.ca === CARRY.CHAFF;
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
      } else if (pa === 8) {
        // Seed husking & ant-bread milling: dipped head with subtle lateral kneading
        headBend = clamp(headBend * 0.35 + 0.24 + Math.sin(timeSec * 6.5 + ant.id) * 0.05, -0.45, 0.42);
        yawHead += Math.sin(timeSec * 8.2 + ant.id) * 0.10;
      } else if (ant.st === 'TROPHALLAXIS') {
        const tfp = Number.isFinite(ant.tfp) ? clamp(ant.tfp, 0, 1) : 0.5;
        const pulseEnv = tfp > 0.15 && tfp < 0.88 ? 1 : 0;
        const pulse = pulseEnv * Math.sin(timeSec * 8.5 + (ant.tfr === 2 ? 0.8 : 0)) * 0.022;
        headBend = clamp(headBend + pulse, -0.62, 0.62);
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
    const isAtRestLegs = !isDead && !isMoving && !isDigging && !isGrooming;

    if (!isAtRestLegs || !legsAtRestPose || legsRestMacro !== currentMacro) {
      for (let legIdx = 0; legIdx < legs.length; legIdx++) {
        const leg = legs[legIdx];
        const l = leg.def;
        leg.pS.set(l.coxa[0] * 0.85, l.coxa[1] + 0.02, l.coxa[2] * 0.85);
        leg.pC.set(l.coxa[0], l.coxa[1], l.coxa[2]);

        if (isDead) {
          leg.pK.set(l.coxa[0] + (l.foot[0] - l.coxa[0]) * 0.32, l.coxa[1] + 0.30, l.coxa[2] + l.side * 0.14);
          leg.pF.set(leg.pK.x - (l.foot[0] - l.coxa[0]) * 0.16, leg.pK.y - 0.22, leg.pK.z * 0.85);
          leg.pT.copy(leg.pF);
          orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.043);
          orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.037);
          orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.0235);
          leg.tibiaBris.visible = false;
          leg.tarsus.visible = false;
          leg.kneeCap.position.copy(leg.pK);
        } else if (isDigging && (legIdx === 0 || legIdx === 1)) {
          const rakePhase = timeSec * 11.0 + ant.id * 1.9 + legIdx * Math.PI;
          const rake = Math.sin(rakePhase);
          const rakeLift = Math.max(0, Math.cos(rakePhase));
          leg.pK.set(l.knee[0] + 0.08 + rake * 0.06, l.knee[1] + rakeLift * 0.08, l.knee[2] * 0.72);
          leg.pF.set(l.foot[0] + 0.04 + rake * 0.14, l.foot[1] + 0.18 + rakeLift * 0.12, l.foot[2] * 0.55);
          leg.pT.set(l.tarsus[0] + rake * 0.16, leg.pF.y - 0.04, leg.pF.z * 0.92);
          orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.043);
          orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.037);
          orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.0235);
          if (currentMacro) orientUniformLimb(leg.tibiaBris, leg.pK, leg.pF);
          orientAnatomicalLimb(leg.tarsus, leg.pF, leg.pT, 0.0175);
          leg.kneeCap.position.copy(leg.pK);
        } else if (isGrooming && legIdx === groomIdx) {
          leg.pK.set(l.knee[0] + 0.10, l.knee[1] + 0.16 - groomStroke * 0.04, l.knee[2] * 0.7);
          leg.pF.set(l.foot[0] + 0.06 + groomStroke * 0.14, 0.16 - groomStroke * 0.14, l.side * 0.22);
          leg.pT.set(leg.pF.x + 0.07, leg.pF.y - 0.04, leg.pF.z * 0.85);
          orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.043);
          orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.037);
          orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.0235);
          if (currentMacro) orientUniformLimb(leg.tibiaBris, leg.pK, leg.pF);
          orientAnatomicalLimb(leg.tarsus, leg.pF, leg.pT, 0.0175);
          leg.kneeCap.position.copy(leg.pK);
        } else if (!isMoving) {
          leg.pK.set(l.knee[0], l.knee[1], l.knee[2]);
          leg.pF.set(l.foot[0], l.foot[1], l.foot[2]);
          leg.pT.set(l.tarsus[0], l.tarsus[1], l.tarsus[2]);
          orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.043);
          orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.037);
          orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.0235);
          if (currentMacro) orientUniformLimb(leg.tibiaBris, leg.pK, leg.pF);
          orientAnatomicalLimb(leg.tarsus, leg.pF, leg.pT, 0.0175);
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
          orientAnatomicalLimb(leg.coxa, leg.pS, leg.pC, 0.043);
          orientAnatomicalLimb(leg.femur, leg.pC, leg.pK, 0.037);
          orientAnatomicalLimb(leg.tibia, leg.pK, leg.pF, 0.0235);
          if (currentMacro) orientUniformLimb(leg.tibiaBris, leg.pK, leg.pF);
          orientAnatomicalLimb(leg.tarsus, leg.pF, leg.pT, 0.0175);
          leg.kneeCap.position.copy(leg.pK);
        }
      }
      legsAtRestPose = isAtRestLegs;
      legsRestMacro = currentMacro;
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
        ? (() => {
            const tfp = Number.isFinite(ant.tfp) ? clamp(ant.tfp, 0, 1) : 0.5;
            if (ant.tfr === 2) {
              if (tfp < 0.12) return 0.04;
              if (tfp < 0.88) return -0.26 + Math.sin(timeSec * 9.0) * 0.04;
              const u = smoothstep((tfp - 0.88) / 0.12);
              return -0.26 + (0.04 - (-0.26)) * u;
            }
            if (tfp < 0.22) {
              const u = smoothstep(tfp / 0.22);
              return 0.04 + (-0.30 - 0.04) * u;
            }
            if (tfp < 0.88) return -0.30 + Math.sin(timeSec * 7.5) * 0.02;
            const u = smoothstep((tfp - 0.88) / 0.12);
            return -0.30 + (0.04 - (-0.30)) * u;
          })()
        : pa === 8
        ? -0.22 + Math.sin(timeSec * 18.0 + ant.id) * 0.24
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
      const isFeelerProbe =
        !isDead &&
        ant.fe === 1 &&
        !isDigging &&
        !isGrooming &&
        !isGreet &&
        !isAllogroom &&
        !isGroomed;
      const isResting = !isMoving && pa === 0 && !isDigging && !isGreet && !isAllogroom && !isGroomed && !isFeelerProbe;

      for (let i = 0; i < antennae.length; i++) {
        const a = antennae[i];
        const seed = ant.id * 1.7 + (a.side === 1 ? 1.1 : 0);
        if (isGrooming && a.side === groomSide) {
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set(0.32 * antScale, (0.28 - groomStroke * 0.12) * antScale, a.side * 0.20 * antScale);
          pC.set(0.50 * antScale, (0.04 - groomStroke * 0.16) * antScale, a.side * 0.24 * antScale);
        } else if (pa === 8) {
          const w = Math.sin(timeSec * 12.0 + seed) * 0.035;
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set(0.34 * antScale, (0.22 + w) * antScale, a.side * 0.19 * antScale);
          pC.set(0.56 * antScale, (-0.06 + w * 1.4) * antScale, a.side * 0.21 * antScale);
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
        } else if (isFeelerProbe) {
          const w1 = Math.sin(timeSec * 13.5 + seed);
          const w2 = Math.cos(timeSec * 9.8 + seed * 1.5);
          const sweep = Math.sin(timeSec * 6.2 + seed * 0.8) * 0.06;
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set((0.39 + w2 * 0.03) * antScale, (0.32 + w1 * 0.06) * antScale, a.side * 0.22 * antScale);
          pC.set((0.70 + w2 * 0.04) * antScale, (0.16 + w1 * 0.09) * antScale, a.side * (0.31 + sweep) * antScale);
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
          pB.set(0.37 * antScale, (0.28 + drift + twitch * 0.3) * antScale, a.side * 0.22 * antScale);
          pC.set(0.60 * antScale, (0.04 + drift * 1.5 - twitch) * antScale, a.side * 0.34 * antScale);
        } else {
          const w1 = Math.sin(timeSec * 6.5 + seed);
          const w2 = Math.cos(timeSec * 4.9 + seed * 1.3);
          pA.set(0.14 * antScale, 0.08 * antScale, a.side * 0.065 * antScale);
          pB.set(0.38 * antScale, (0.30 + w1 * 0.04) * antScale, a.side * 0.23 * antScale);
          pC.set((0.63 + w2 * 0.035) * antScale, (0.08 + w1 * 0.065) * antScale, a.side * 0.35 * antScale);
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
    const ca = ant.ca || CARRY.NONE;
    for (let i = 0; i < cargoMeshList.length; i++) {
      const item = cargoMeshList[i];
      item.mesh.visible = !isDead && !(hasExternalFoodCargo && item.isFoodPiece) && item.kNum === ca;
    }
    if (!isDead && ant.ca === CARRY.SOIL) {
      const v = ant.cm || 28;
      if (v !== lastSoilVariant) {
        lastSoilVariant = v;
        const [r, g, b] = variantBaseRGB(v);
        cargoSoilMat.color.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
      }
    }
    dropletMesh.visible = !isDead && !suppressOwnDroplet && ant.st === 'TROPHALLAXIS' && ant.tfr !== 2;
    if (isDead) {
      deadPosed = true;
      lastDeadX = ant.x;
      lastDeadY = ant.y;
      lastDeadZ = renderZ;
      lastDeadA = angle;
      lastDeadFl = ant.fl;
    }
  }

  function dispose() {
    cargoSoilMat.dispose();
  }

  return { root, update, getMandibleCarryPose, getMouthWorldPos, setDetailLevel, dispose };
}
