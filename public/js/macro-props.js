import * as THREE from './vendor/three.module.js';
import { createLoftX, mergeGeometries, displaceGeometryNoise, createCurvedBristleGeometry } from './geo-utils.js';
import { getChitinAssets, applyChitinSubsurface } from './chitin-materials.js';

function createSessileDropGeometry(bulge = 1.12, capFlat = 0.0) {
  const pts = [];
  // Flat contact circle on bottom y=0
  pts.push(new THREE.Vector2(0.0, 0.0));
  pts.push(new THREE.Vector2(0.76, 0.0));
  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const ang = t * Math.PI * 0.5;
    // Lower surface-tension overhang cheek bulging outward before curving into smooth crown
    const cheek = Math.sin(t * Math.PI) * Math.pow(1 - t, 0.7) * (bulge - 0.76);
    const r = Math.max(0.001, Math.cos(ang) * 0.76 + cheek);
    const y = Math.pow(Math.sin(ang), 1.0 - capFlat * 0.35);
    pts.push(new THREE.Vector2(i === steps ? 0.0 : r, y));
  }
  const geo = new THREE.LatheGeometry(pts, 28);
  geo.computeVertexNormals();
  return geo;
}

function createOatGeometry() {
  const rings = [];
  const count = 13;
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const x = -0.98 + t * 1.88; // leave room for pale apical chaff tuft within [-1, 1]
    const env = Math.sin(t * Math.PI);
    const profile = Math.pow(Math.max(0.03, env), 0.62);
    // Slightly pointed tapered oat tips + gentle curvature
    const yCurve = -Math.sin(t * Math.PI) * 0.08;
    rings.push({
      x,
      y: yCurve,
      ry: Math.max(0.05, profile * 1.02),
      rz: Math.max(0.05, profile),
      grooveBot: 0.36 * env,
      flattenTop: 0.12 * env,
      u: t,
    });
  }
  const grain = createLoftX(rings, 22, { caps: true, capInset: 0.01 });
  const parts = [grain];
  // Tiny apical chaff tuft staying strictly inside [-1, 1] bounds
  for (let k = 0; k < 5; k++) {
    const ang = (k / 5) * Math.PI * 2;
    const tuft = new THREE.ConeGeometry(0.055, 0.14, 5);
    tuft.rotateZ(-Math.PI * 0.5 + Math.sin(ang) * 0.25);
    tuft.rotateX(Math.cos(ang) * 0.2);
    tuft.translate(0.92, Math.sin(ang) * 0.04, Math.cos(ang) * 0.04);
    parts.push(tuft);
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function createMilletGeometry() {
  const rings = [];
  const count = 10;
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const x = -1.0 + t * 2.0;
    // Plump basal end near u=0.35, subtly pointed tip at u=1.0
    const env = Math.sin(Math.pow(t, 0.85) * Math.PI);
    const r = Math.max(0.04, Math.pow(env, 0.72));
    rings.push({
      x,
      y: 0,
      ry: r,
      rz: r * 1.02,
      u: t,
    });
  }
  return createLoftX(rings, 20, { caps: true, capInset: 0.008 });
}

function createProteinChunkGeometry(seed) {
  // Sculpted segmented insect thorax/abdomen chunk with ringed chitinous tergite ridges & organic cut end
  const segCount = seed % 3 === 0 ? 4 : seed % 2 === 0 ? 3 : 5;
  const ringCount = 24;
  const rings = [];
  for (let i = 0; i < ringCount; i++) {
    const t = i / (ringCount - 1);
    const x = -1.0 + t * 2.0;
    const arcY = Math.sin(t * Math.PI) * (seed === 53 ? 0.16 : 0.10);
    const endEnv =
      t < 0.12
        ? 0.68 + (t / 0.12) * 0.32
        : t > 0.88
        ? 0.62 + ((1.0 - t) / 0.12) * 0.38
        : 1.0;
    const ridge = 1.0 + 0.065 * Math.sin(t * segCount * Math.PI * 2.0);
    const baseR = endEnv * ridge * (0.94 + Math.sin(t * Math.PI) * 0.10);
    rings.push({
      x,
      y: arcY,
      ry: Math.max(0.28, baseR * 0.88),
      rz: Math.max(0.30, baseR * 0.94),
      flattenBot: 0.22,
      u: t,
    });
  }
  const base = createLoftX(rings, 20, { caps: true, capInset: 0.01 });
  displaceGeometryNoise(base, 0.14, 2.2, seed);
  base.computeBoundingBox();
  const bb = base.boundingBox;
  const cx = (bb.min.x + bb.max.x) * 0.5;
  const cy = (bb.min.y + bb.max.y) * 0.5;
  const cz = (bb.min.z + bb.max.z) * 0.5;
  const sx = 2.0 / Math.max(0.1, bb.max.x - bb.min.x);
  const sy = 2.0 / Math.max(0.1, bb.max.y - bb.min.y);
  const sz = 2.0 / Math.max(0.1, bb.max.z - bb.min.z);
  base.translate(-cx, -cy, -cz);
  base.scale(sx, sy, sz);
  base.computeVertexNormals();
  return base;
}

function createAntBreadGeometry(seed) {
  // Soft lumpy kneaded dough bolus using indexed smooth spheres + gentle displacement, normalized to [-1, 1]
  const lobeCount = seed % 2 === 0 ? 4 : 3;
  const parts = [];
  for (let i = 0; i < lobeCount; i++) {
    const ang = (i / lobeCount) * Math.PI * 2 + (seed % 7) * 0.42;
    const rad = i === 0 ? 0.60 : 0.44 + ((seed * (i + 3)) % 9) * 0.012;
    const sp = new THREE.SphereGeometry(rad, 20, 14);
    const ox = i === 0 ? 0 : Math.cos(ang) * 0.30;
    const oz = i === 0 ? 0 : Math.sin(ang) * 0.25;
    const oy = i === 0 ? 0.01 : (i % 2 === 0 ? 0.04 : -0.04);
    sp.scale(1.12, 0.78, 0.95);
    sp.translate(ox, oy, oz);
    parts.push(sp);
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  displaceGeometryNoise(merged, 0.075, 2.1, seed);

  // Softly flatten underside where moist dough rests on chamber floor
  const pos = merged.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    if (y < -0.22) {
      pos.setY(i, -0.22 + (y + 0.22) * 0.35);
    }
  }
  pos.needsUpdate = true;

  merged.computeBoundingBox();
  const bb = merged.boundingBox;
  const cx = (bb.min.x + bb.max.x) * 0.5;
  const cy = (bb.min.y + bb.max.y) * 0.5;
  const cz = (bb.min.z + bb.max.z) * 0.5;
  const sx = 2.0 / Math.max(0.1, bb.max.x - bb.min.x);
  const sy = 2.0 / Math.max(0.1, bb.max.y - bb.min.y);
  const sz = 2.0 / Math.max(0.1, bb.max.z - bb.min.z);
  merged.translate(-cx, -cy, -cz);
  merged.scale(sx, sy, sz);
  merged.computeVertexNormals();
  return merged;
}

function createChaffGeometry(seed) {
  // Thin curved boat-shaped split seed husk tapering to pointed lemma/palea tips, normalized to [-1, 1]
  const uSegs = 16;
  const vSegs = 10;
  const twistAmp = seed === 71 ? -0.34 : 0.26;
  const curlDepth = seed === 71 ? 0.44 : 0.38;
  const positions = new Float32Array((uSegs + 1) * (vSegs + 1) * 3);
  const uvs = new Float32Array((uSegs + 1) * (vSegs + 1) * 2);
  const indices = [];

  for (let i = 0; i <= uSegs; i++) {
    const u = i / uSegs;
    const x = -1.0 + u * 2.0;
    const env = Math.pow(Math.max(0.0, Math.sin(u * Math.PI)), 0.72);
    const width = Math.max(0.03, env * 0.96);
    const twist = (u - 0.5) * twistAmp;
    const archY = Math.sin(u * Math.PI) * 0.14;
    const ct = Math.cos(twist);
    const st = Math.sin(twist);

    for (let j = 0; j <= vSegs; j++) {
      const v = j / vSegs;
      const s = v * 2.0 - 1.0; // -1..1 across open boat husk
      const zLocal = s * width;
      const cupY = (s * s - 0.35) * curlDepth * env + Math.sin(u * Math.PI * 2 + seed) * 0.03;
      const ry = cupY * ct - zLocal * st + archY;
      const rz = cupY * st + zLocal * ct;
      const idx = i * (vSegs + 1) + j;
      positions[idx * 3] = x;
      positions[idx * 3 + 1] = ry;
      positions[idx * 3 + 2] = rz;
      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = v;
    }
  }

  for (let i = 0; i < uSegs; i++) {
    for (let j = 0; j < vSegs; j++) {
      const a = i * (vSegs + 1) + j;
      const b = (i + 1) * (vSegs + 1) + j;
      const c = (i + 1) * (vSegs + 1) + (j + 1);
      const d = i * (vSegs + 1) + (j + 1);
      indices.push(a, b, d);
      indices.push(b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const cx = (bb.min.x + bb.max.x) * 0.5;
  const cy = (bb.min.y + bb.max.y) * 0.5;
  const cz = (bb.min.z + bb.max.z) * 0.5;
  const sx = 2.0 / Math.max(0.05, bb.max.x - bb.min.x);
  const sy = 2.0 / Math.max(0.05, bb.max.y - bb.min.y);
  const sz = 2.0 / Math.max(0.05, bb.max.z - bb.min.z);
  geo.translate(-cx, -cy, -cz);
  geo.scale(sx, sy, sz);
  geo.computeVertexNormals();
  return geo;
}

function createEggGeometry() {
  // Smooth 24-radial x 14-ring subtly asymmetrical pearly-ivory ovoid with gentle organic curve
  const rings = [];
  const count = 14;
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const x = -0.88 + t * 1.76;
    const env = Math.sin(Math.pow(t, 0.86) * Math.PI);
    const r = Math.max(0.02, Math.pow(env, 0.72) * 0.54);
    const curveY = Math.sin(t * Math.PI) * 0.045;
    rings.push({ x, y: curveY, ry: r * 0.98, rz: r * 1.02, u: t });
  }
  return createLoftX(rings, 24, { caps: true, capInset: 0.008 });
}

/**
 * Authentic Pogonomyrmex larva: bulbous swollen posterior abdomen (ventrally slightly flattened),
 * narrowed ventrally-curved 3-segment thoracic neck, distinct small anterior head capsule, and 13 somites.
 */
function buildLarvaSpineRings() {
  const segCount = 48;
  const rings = [];
  for (let i = 0; i < segCount; i++) {
    const t = i / (segCount - 1);
    // Open gentle J/C-curve so inner bend stays completely smooth with zero self-intersection
    const ang = -0.35 + t * Math.PI * 1.12;
    const arcR = 0.78;
    const x = Math.cos(ang) * arcR;
    const y = Math.sin(ang) * arcR * 0.88;
    // Subtle 13-somite annulations (no accordion pinching!)
    const somite = 1.0 + 0.048 * Math.cos(t * 13.0 * Math.PI * 2.0);
    // Small rounded head capsule -> slender curved neck -> plump smooth abdomen
    let baseProfile;
    if (t < 0.09) {
      const u = t / 0.09;
      baseProfile = 0.095 + Math.sin(u * Math.PI) * 0.045 + u * 0.03;
    } else if (t < 0.30) {
      const u = (t - 0.09) / 0.21;
      baseProfile = 0.125 + u * 0.105;
    } else {
      const u = (t - 0.30) / 0.70;
      baseProfile = 0.23 + Math.sin(Math.pow(u, 0.74) * Math.PI) * 0.145;
    }
    const endCap = t < 0.04 ? Math.max(0.28, t / 0.04) : t > 0.94 ? Math.max(0.24, (1 - t) / 0.06) : 1.0;
    const r = baseProfile * somite * endCap;
    rings.push({ x, y, z: 0, r, ang, u: t });
  }
  return rings;
}

function createLarvaGeometry() {
  const rings = buildLarvaSpineRings();
  const segCount = rings.length;
  const radSegs = 22;
  const stride = radSegs + 1;
  const sideVerts = segCount * stride;
  const positions = new Float32Array((sideVerts + 2) * 3);
  const uvs = new Float32Array((sideVerts + 2) * 2);

  for (let i = 0; i < segCount; i++) {
    const rg = rings[i];
    const outX = Math.cos(rg.ang);
    const outY = Math.sin(rg.ang);
    for (let j = 0; j <= radSegs; j++) {
      const v = j / radSegs;
      const theta = v * Math.PI * 2;
      const cT = Math.cos(theta) * rg.r;
      let sT = Math.sin(theta) * rg.r;
      // Slightly flatten ventral inner face of abdomen for realistic grub posture
      if (sT < 0 && rg.u > 0.35) {
        sT *= 0.80;
      }
      const vi = i * stride + j;
      positions[vi * 3] = rg.x + outX * sT;
      positions[vi * 3 + 1] = rg.y + outY * sT;
      positions[vi * 3 + 2] = cT;
      uvs[vi * 2] = rg.u;
      uvs[vi * 2 + 1] = v;
    }
  }

  const startCenter = sideVerts;
  const endCenter = sideVerts + 1;
  positions[startCenter * 3] = rings[0].x;
  positions[startCenter * 3 + 1] = rings[0].y;
  positions[startCenter * 3 + 2] = 0;
  uvs[startCenter * 2] = 0; uvs[startCenter * 2 + 1] = 0.5;
  positions[endCenter * 3] = rings[segCount - 1].x;
  positions[endCenter * 3 + 1] = rings[segCount - 1].y;
  positions[endCenter * 3 + 2] = 0;
  uvs[endCenter * 2] = 1; uvs[endCenter * 2 + 1] = 0.5;

  const indices = [];
  for (let i = 0; i < segCount - 1; i++) {
    for (let j = 0; j < radSegs; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      const c = (i + 1) * stride + (j + 1);
      const d = i * stride + (j + 1);
      indices.push(a, d, b);
      indices.push(b, d, c);
    }
  }
  for (let j = 0; j < radSegs; j++) {
    indices.push(startCenter, j, j + 1);
    const a1 = (segCount - 1) * stride + j;
    indices.push(endCenter, a1 + 1, a1);
  }

  let score = 0;
  for (let i = 0; i < (segCount - 1) * radSegs * 6; i += 3) {
    const a = indices[i], b = indices[i + 1], c = indices[i + 2];
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const e1x = positions[b * 3] - ax, e1y = positions[b * 3 + 1] - ay, e1z = positions[b * 3 + 2] - az;
    const e2x = positions[c * 3] - ax, e2y = positions[c * 3 + 1] - ay, e2z = positions[c * 3 + 2] - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const ringIdx = Math.floor(a / stride);
    const rg = rings[ringIdx];
    score += nx * (ax - rg.x) + ny * (ay - rg.y) + nz * az;
  }
  if (score < 0) {
    for (let i = 0; i < indices.length; i += 3) {
      const tmp = indices[i + 1];
      indices[i + 1] = indices[i + 2];
      indices[i + 2] = tmp;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.translate(0.06, -0.02, 0);
  geo.scale(0.84, 0.84, 0.84);
  geo.computeVertexNormals();
  return geo;
}

function createLarvaMouthGeometry() {
  const rings = buildLarvaSpineRings();
  const h = rings[0];
  const parts = [];
  for (const side of [-1, 1]) {
    const pt = new THREE.ConeGeometry(0.032, 0.088, 5);
    pt.rotateZ(Math.PI * 0.62);
    pt.rotateX(side * 0.25);
    pt.translate(h.x - 0.04, h.y - 0.07, side * 0.042);
    parts.push(pt);
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  merged.translate(0.06, -0.02, 0);
  merged.scale(0.84, 0.84, 0.84);
  return merged;
}

function createLarvaSetaeGeometry() {
  // Whisper-fine, short, sparse pale-ivory Wheeler setae fringing somite ridges
  const rings = buildLarvaSpineRings();
  const hairs = [];
  const somiteCount = 10;
  for (let s = 1; s <= somiteCount; s++) {
    const idx = Math.min(rings.length - 2, Math.round((s / (somiteCount + 1)) * (rings.length - 1)));
    const rg = rings[idx];
    const outX = Math.cos(rg.ang);
    const outY = Math.sin(rg.ang);
    const angles = [0.0, 0.65, -0.65];
    for (const phi of angles) {
      const sp = Math.sin(phi);
      const cp = Math.cos(phi);
      const nx = outX * cp;
      const ny = outY * cp;
      const nz = sp;
      hairs.push({
        pos: [rg.x + nx * rg.r * 0.96, rg.y + ny * rg.r * 0.96, nz * rg.r * 0.96],
        dir: [nx * 0.86, ny * 0.86, nz * 0.86],
        bend: [-outY * 0.30, outX * 0.30, nz * 0.08],
        len: 0.062 + (s < 4 ? 0.014 : 0),
        baseR: 0.0048,
        segments: 3,
      });
    }
  }
  const geo = createCurvedBristleGeometry(hairs);
  geo.translate(0.06, -0.02, 0);
  geo.scale(0.84, 0.84, 0.84);
  return geo;
}

/**
 * High-res naked exarate P. barbatus pupa (no cocoon) with deflexed cranium + folded mandibles,
 * arched mesosoma + propodeal spine buds, distinct 2-node waist (petiole + postpetiole),
 * 5-tergite segmented gaster, folded elbowed antennae, and 3 pairs of tapered jointed legs.
 */
function createExaratePupaGeometry() {
  const parts = [];

  // 1. Deflexed harvester cranium
  const head = createLoftX([
    { x: 0.62, y: -0.02, ry: 0.13, rz: 0.15, u: 0.0 },
    { x: 0.78, y: -0.10, ry: 0.30, rz: 0.31, flattenBot: 0.16, u: 0.35 },
    { x: 1.00, y: -0.17, ry: 0.33, rz: 0.33, u: 0.72 },
    { x: 1.18, y: -0.24, ry: 0.18, rz: 0.20, u: 1.0 },
  ], 20, { caps: true, capInset: 0.002 });
  parts.push(head);

  // Tucked folded triangular mandibles
  for (const side of [-1, 1]) {
    const mand = createLoftX([
      { x: 0.88, y: -0.34, z: side * 0.16, ry: 0.08, rz: 0.05 },
      { x: 0.74, y: -0.44, z: side * 0.09, ry: 0.075, rz: 0.045 },
      { x: 0.60, y: -0.46, z: side * 0.02, ry: 0.04, rz: 0.03 },
    ], 10);
    parts.push(mand);
  }

  // 2. Arched mesosoma with pronotal shoulder & mesonotum
  const thorax = createLoftX([
    { x: -0.18, y: 0.09, ry: 0.17, rz: 0.19, u: 0.0 },
    { x: 0.06, y: 0.23, ry: 0.27, rz: 0.27, flattenBot: 0.18, u: 0.32 },
    { x: 0.30, y: 0.26, ry: 0.31, rz: 0.30, flattenBot: 0.18, u: 0.62 },
    { x: 0.52, y: 0.18, ry: 0.28, rz: 0.28, u: 0.84 },
    { x: 0.66, y: 0.06, ry: 0.19, rz: 0.20, u: 1.0 },
  ], 20, { caps: true, capInset: 0.002 });
  parts.push(thorax);

  // Small paired propodeal spine buds
  for (const side of [-1, 1]) {
    const sp = new THREE.ConeGeometry(0.052, 0.15, 7);
    sp.rotateZ(0.82);
    sp.rotateX(side * 0.24);
    sp.translate(-0.10, 0.27, side * 0.10);
    parts.push(sp);
  }

  // 3. Distinct 2-node waist (petiole + postpetiole)
  const petiole = createLoftX([
    { x: -0.34, y: 0.06, ry: 0.09, rz: 0.09 },
    { x: -0.25, y: 0.14, ry: 0.16, rz: 0.13 },
    { x: -0.16, y: 0.08, ry: 0.10, rz: 0.10 },
  ], 16);
  parts.push(petiole);

  const postPetiole = createLoftX([
    { x: -0.50, y: 0.06, ry: 0.14, rz: 0.15 },
    { x: -0.40, y: 0.11, ry: 0.18, rz: 0.17 },
    { x: -0.31, y: 0.06, ry: 0.11, rz: 0.11 },
  ], 16);
  parts.push(postPetiole);

  // 4. Curved 5-tergite segmented gaster
  const gaster = createLoftX([
    { x: -1.36, y: -0.28, ry: 0.08, rz: 0.09, u: 1.0 },
    { x: -1.20, y: -0.18, ry: 0.25, rz: 0.26, u: 0.90 },
    { x: -1.16, y: -0.16, ry: 0.29, rz: 0.30, u: 0.87 },
    { x: -1.00, y: -0.06, ry: 0.39, rz: 0.40, u: 0.74 },
    { x: -0.96, y: -0.04, ry: 0.42, rz: 0.43, u: 0.71 },
    { x: -0.78, y: 0.05, ry: 0.46, rz: 0.47, u: 0.50 },
    { x: -0.74, y: 0.06, ry: 0.44, rz: 0.45, u: 0.46 },
    { x: -0.56, y: 0.07, ry: 0.34, rz: 0.35, u: 0.18 },
    { x: -0.44, y: 0.06, ry: 0.16, rz: 0.17, u: 0.0 },
  ], 20, { caps: true, capInset: 0.002 });
  parts.push(gaster);

  // 5. Folded elbowed antennae & 3 pairs of tapered jointed legs (coxa -> femur -> knee -> tibia -> tarsus)
  for (const side of [-1, 1]) {
    const legSpecs = [
      // [coxa, femur/knee, tibia/ankle, tarsus tip]
      [[0.48, 0.04, side * 0.20], [0.42, -0.22, side * 0.30], [0.22, -0.40, side * 0.26], [0.00, -0.44, side * 0.18]],
      [[0.24, 0.02, side * 0.23], [0.16, -0.26, side * 0.32], [-0.08, -0.44, side * 0.28], [-0.34, -0.47, side * 0.20]],
      [[-0.04, 0.00, side * 0.22], [-0.14, -0.26, side * 0.32], [-0.44, -0.44, side * 0.28], [-0.74, -0.46, side * 0.20]],
    ];
    for (const [p0, p1, p2, p3] of legSpecs) {
      const cA = new THREE.CatmullRomCurve3([new THREE.Vector3(...p0), new THREE.Vector3(...p1)]);
      const cB = new THREE.CatmullRomCurve3([new THREE.Vector3(...p1), new THREE.Vector3(...p2)]);
      const cC = new THREE.CatmullRomCurve3([new THREE.Vector3(...p2), new THREE.Vector3(...p3)]);
      parts.push(new THREE.TubeGeometry(cA, 6, 0.082, 8, false));
      parts.push(new THREE.TubeGeometry(cB, 6, 0.064, 8, false));
      parts.push(new THREE.TubeGeometry(cC, 6, 0.046, 7, false));
      const knee = new THREE.SphereGeometry(0.072, 8, 6);
      knee.translate(...p1);
      parts.push(knee);
    }
    // Folded elbowed antenna: scape along cheek -> elbow -> beaded funiculus down chest
    const scape = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.96, -0.10, side * 0.24),
      new THREE.Vector3(0.86, -0.28, side * 0.26),
    ]);
    parts.push(new THREE.TubeGeometry(scape, 5, 0.048, 7, false));
    const elbow = new THREE.SphereGeometry(0.052, 7, 5);
    elbow.translate(0.86, -0.28, side * 0.26);
    parts.push(elbow);
    const fPts = [
      new THREE.Vector3(0.86, -0.28, side * 0.26),
      new THREE.Vector3(0.68, -0.40, side * 0.19),
      new THREE.Vector3(0.46, -0.44, side * 0.13),
    ];
    const funCurve = new THREE.CatmullRomCurve3(fPts);
    for (let k = 1; k <= 6; k++) {
      const pt = funCurve.getPoint(k / 6);
      const bead = new THREE.SphereGeometry(0.036 + (k / 6) * 0.014, 7, 5);
      bead.translate(pt.x, pt.y, pt.z);
      parts.push(bead);
    }
  }

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

let cachedPropAssets = null;

/**
 * Lazily constructs and caches sculpted macro food, brood, and cargo geometries + PBR materials.
 */
export function getMacroPropAssets() {
  if (cachedPropAssets) return cachedPropAssets;
  const { propMaps } = getChitinAssets();

  const oatGeo = createOatGeometry();
  const milletGeo = createMilletGeometry();
  const proteinGeos = [
    createProteinChunkGeometry(17),
    createProteinChunkGeometry(53),
    createProteinChunkGeometry(97),
  ];
  const breadGeos = [
    createAntBreadGeometry(23),
    createAntBreadGeometry(67),
  ];
  const chaffGeos = [
    createChaffGeometry(19),
    createChaffGeometry(71),
  ];
  const honeyGeo = createSessileDropGeometry(1.16, 0.28);
  const waterDropGeo = createSessileDropGeometry(1.22, 0.58);
  const soilPelletGeo = displaceGeometryNoise(new THREE.IcosahedronGeometry(0.165, 1), 0.042, 9.5, 31);

  const eggGeo = createEggGeometry();
  const larvaGeo = createLarvaGeometry();
  const larvaMouthGeo = createLarvaMouthGeometry();
  const larvaSetaeGeo = createLarvaSetaeGeometry();
  const pupaGeo = createExaratePupaGeometry();
  const pupaEyeGeo = new THREE.SphereGeometry(1, 14, 10);

  const eggMat = applyChitinSubsurface(
    new THREE.MeshPhysicalMaterial({
      map: propMaps.eggMaps.map,
      normalMap: propMaps.eggMaps.normalMap,
      normalScale: new THREE.Vector2(0.35, 0.35),
      roughnessMap: propMaps.eggMaps.roughnessMap,
      roughness: 1.0,
      clearcoat: 0.88,
      clearcoatRoughness: 0.10,
      sheen: 0.22,
      sheenColor: new THREE.Color('#fff5e0'),
    }),
    '#f2dfb2',
    0.14
  );

  const larvaMat = applyChitinSubsurface(
    new THREE.MeshPhysicalMaterial({
      map: propMaps.larvaMaps.map,
      normalMap: propMaps.larvaMaps.normalMap,
      normalScale: new THREE.Vector2(0.95, 0.95),
      roughnessMap: propMaps.larvaMaps.roughnessMap,
      roughness: 1.0,
      clearcoat: 0.28,
      clearcoatRoughness: 0.26,
      sheen: 0.16,
      sheenColor: new THREE.Color('#f5e8ce'),
    }),
    '#edd09e',
    0.16
  );

  const larvaMouthMat = new THREE.MeshStandardMaterial({
    color: '#6b3818',
    roughness: 0.42,
    metalness: 0.04,
  });

  const larvaSetaeMat = new THREE.MeshStandardMaterial({
    color: '#e8dcc2',
    roughness: 0.48,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });

  const makePupaMat = (colorHex, sheenHex, sssHex, sssStr, clearcoat, clearRough) =>
    applyChitinSubsurface(
      new THREE.MeshPhysicalMaterial({
        color: colorHex,
        normalMap: propMaps.pupaMaps.normalMap,
        normalScale: new THREE.Vector2(0.65, 0.65),
        roughnessMap: propMaps.pupaMaps.roughnessMap,
        roughness: 1.0,
        clearcoat,
        clearcoatRoughness: clearRough,
        sheen: 0.12,
        sheenColor: new THREE.Color(sheenHex),
      }),
      sssHex,
      sssStr
    );

  const pupaStage0 = makePupaMat('#e6dec9', '#f5ecda', '#edd8b0', 0.14, 0.24, 0.30);
  const pupaStage1 = makePupaMat('#dec9a2', '#f2e0be', '#e8c892', 0.16, 0.30, 0.26);
  const pupaStage2 = makePupaMat('#d2a266', '#edd0a0', '#e0a250', 0.18, 0.38, 0.24);
  const pupaStage3 = makePupaMat('#be7234', '#eab886', '#d87e28', 0.20, 0.48, 0.20);

  const pupaEyeEarly = new THREE.MeshPhysicalMaterial({
    color: '#6e4e38',
    roughness: 0.16,
    clearcoat: 0.90,
    clearcoatRoughness: 0.10,
  });
  const pupaEyeMid = new THREE.MeshPhysicalMaterial({
    color: '#361e12',
    roughness: 0.10,
    clearcoat: 0.96,
    clearcoatRoughness: 0.06,
  });
  const pupaEyeLate = new THREE.MeshPhysicalMaterial({
    color: '#100806',
    roughness: 0.04,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
  });

  const wetHaloGeo = new THREE.PlaneGeometry(2.0, 2.0);
  wetHaloGeo.rotateX(-Math.PI * 0.5);

  cachedPropAssets = {
    geo: {
      oat: oatGeo,
      millet: milletGeo,
      protein: proteinGeos,
      bread: breadGeos,
      chaff: chaffGeos,
      honey: honeyGeo,
      waterDrop: waterDropGeo,
      soilPellet: soilPelletGeo,
      egg: eggGeo,
      larva: larvaGeo,
      larvaMouth: larvaMouthGeo,
      larvaSetae: larvaSetaeGeo,
      pupa: pupaGeo,
      pupaEye: pupaEyeGeo,
      wetHalo: wetHaloGeo,
    },
    mat: {
      oat: new THREE.MeshStandardMaterial({
        map: propMaps.oatMaps.map,
        normalMap: propMaps.oatMaps.normalMap,
        normalScale: new THREE.Vector2(0.85, 0.85),
        roughnessMap: propMaps.oatMaps.roughnessMap,
        roughness: 1.0,
        metalness: 0.0,
      }),
      millet: new THREE.MeshPhysicalMaterial({
        map: propMaps.milletMaps.map,
        normalMap: propMaps.milletMaps.normalMap,
        normalScale: new THREE.Vector2(0.6, 0.6),
        roughnessMap: propMaps.milletMaps.roughnessMap,
        roughness: 1.0,
        clearcoat: 0.54,
        clearcoatRoughness: 0.22,
      }),
      protein: new THREE.MeshPhysicalMaterial({
        map: propMaps.proteinMaps.map,
        normalMap: propMaps.proteinMaps.normalMap,
        normalScale: new THREE.Vector2(1.15, 1.15),
        roughnessMap: propMaps.proteinMaps.roughnessMap,
        roughness: 1.0,
        clearcoat: 0.42,
        clearcoatRoughness: 0.28,
      }),
      seedSpoiled: new THREE.MeshStandardMaterial({
        map: propMaps.spoiledMaps.map,
        color: '#9c947e',
        roughness: 0.96,
      }),
      proteinSpoiled: new THREE.MeshStandardMaterial({
        map: propMaps.spoiledMaps.map,
        color: '#7d7a64',
        roughness: 0.96,
      }),
      bread: applyChitinSubsurface(
        new THREE.MeshPhysicalMaterial({
          map: propMaps.breadMaps.map,
          normalMap: propMaps.breadMaps.normalMap,
          normalScale: new THREE.Vector2(0.58, 0.58),
          roughnessMap: propMaps.breadMaps.roughnessMap,
          roughness: 1.0,
          metalness: 0.0,
          clearcoat: 0.22,
          clearcoatRoughness: 0.42,
          sheen: 0.14,
          sheenColor: new THREE.Color('#f0e2c0'),
        }),
        '#e8d0a0',
        0.10
      ),
      breadSpoiled: new THREE.MeshStandardMaterial({
        map: propMaps.spoiledMaps.map,
        normalMap: propMaps.breadMaps.normalMap,
        normalScale: new THREE.Vector2(0.52, 0.52),
        color: '#ece6cc',
        roughness: 0.96,
      }),
      chaff: new THREE.MeshStandardMaterial({
        map: propMaps.chaffMaps.map,
        normalMap: propMaps.chaffMaps.normalMap,
        normalScale: new THREE.Vector2(0.45, 0.45),
        roughnessMap: propMaps.chaffMaps.roughnessMap,
        roughness: 1.0,
        metalness: 0.0,
        side: THREE.DoubleSide,
      }),
      honey: new THREE.MeshPhysicalMaterial({
        color: '#f0a020',
        roughness: 0.04,
        metalness: 0.0,
        clearcoat: 1.0,
        clearcoatRoughness: 0.03,
        transmission: 0.62,
        ior: 1.49,
        thickness: 2.0,
        attenuationColor: new THREE.Color('#c85a00'),
        attenuationDistance: 3.5,
        emissive: '#381800',
        emissiveIntensity: 0.14,
      }),
      honeySpoiled: new THREE.MeshStandardMaterial({
        color: '#7a6234',
        roughness: 0.68,
        transparent: true,
        opacity: 0.84,
      }),
      wetHalo: new THREE.MeshBasicMaterial({
        map: propMaps.wetHaloTex,
        transparent: true,
        opacity: 0.48,
        depthWrite: false,
      }),
      egg: eggMat,
      larva: larvaMat,
      larvaMouth: larvaMouthMat,
      larvaSetae: larvaSetaeMat,
      pupaStage0,
      pupaStage1,
      pupaStage2,
      pupaStage3,
      pupaEarly: pupaStage0,
      pupaMid: pupaStage2,
      pupaLate: pupaStage3,
      pupaEyeEarly,
      pupaEyeMid,
      pupaEyeLate,
      pupaEye: pupaEyeLate,
    },
    cottonMaps: propMaps.cottonMaps,
  };
  return cachedPropAssets;
}

function makeRoundedRectShape(w, h, r) {
  const hw = w * 0.5;
  const hh = h * 0.5;
  const rad = Math.min(r, hw * 0.45, hh * 0.45);
  const s = new THREE.Shape();
  s.moveTo(-hw + rad, -hh);
  s.lineTo(hw - rad, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + rad);
  s.lineTo(hw, hh - rad);
  s.quadraticCurveTo(hw, hh, hw - rad, hh);
  s.lineTo(-hw + rad, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - rad);
  s.lineTo(-hw, -hh + rad);
  s.quadraticCurveTo(-hw, -hh, -hw + rad, -hh);
  return s;
}

/**
 * Rounded fire-polished borosilicate glass water dish with multi-tuft fibrous cotton pad,
 * curved capillary meniscus surface, animated refill ripple, and inner condensation micro-beads.
 * Uses clearcoat-Fresnel transparent glass (no transmission on outer walls) so water & cotton stay crisp.
 */
export function createBorosilicateWaterDish() {
  const assets = getMacroPropAssets();
  const group = new THREE.Group();
  group.visible = false;

  const glassWallMat = new THREE.MeshPhysicalMaterial({
    color: '#dff2fa',
    transparent: true,
    opacity: 0.26,
    roughness: 0.04,
    metalness: 0.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
    reflectivity: 0.96,
    depthWrite: false,
  });

  const glassBaseMat = new THREE.MeshPhysicalMaterial({
    color: '#b6deec',
    transparent: true,
    opacity: 0.56,
    roughness: 0.06,
    metalness: 0.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
  });

  const glassRimMat = new THREE.MeshPhysicalMaterial({
    color: '#e8f7fc',
    transparent: true,
    opacity: 0.68,
    roughness: 0.04,
    metalness: 0.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
  });

  const cottonMat = new THREE.MeshStandardMaterial({
    map: assets.cottonMaps.map,
    normalMap: assets.cottonMaps.normalMap,
    normalScale: new THREE.Vector2(0.95, 0.95),
    color: '#f2f0ec',
    roughness: 0.94,
    metalness: 0.0,
  });

  const waterMat = new THREE.MeshPhysicalMaterial({
    color: '#72b8e6',
    transparent: true,
    opacity: 0.48,
    roughness: 0.04,
    metalness: 0.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    depthWrite: false,
  });

  const meniscusMat = new THREE.MeshPhysicalMaterial({
    color: '#d8f1ff',
    transparent: true,
    opacity: 0.62,
    roughness: 0.03,
    metalness: 0.0,
    clearcoat: 1.0,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  const rippleMat = new THREE.MeshBasicMaterial({
    color: '#ffffff',
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  const condMat = new THREE.MeshPhysicalMaterial({
    color: '#eef8ff',
    transparent: true,
    opacity: 0.58,
    roughness: 0.03,
    clearcoat: 1.0,
    depthWrite: false,
  });

  // Dynamic meshes rebuilt only when dish physical width/height changes
  const shellGroup = new THREE.Group();
  const baseMesh = new THREE.Mesh(new THREE.BufferGeometry(), glassBaseMat);
  const wallBackMesh = new THREE.Mesh(new THREE.BufferGeometry(), glassWallMat);
  const wallFrontMesh = new THREE.Mesh(new THREE.BufferGeometry(), glassWallMat);
  wallFrontMesh.renderOrder = 10;
  const rimMesh = new THREE.Mesh(new THREE.BufferGeometry(), glassRimMat);
  rimMesh.renderOrder = 11;
  shellGroup.add(baseMesh, wallBackMesh, wallFrontMesh, rimMesh);

  // Multi-tuft fibrous cotton drinking pad (3 overlapping organic puffs)
  const cottonGroup = new THREE.Group();
  const puffGeoA = displaceGeometryNoise(new THREE.SphereGeometry(1.0, 18, 14), 0.16, 2.9, 13);
  const puffGeoB = displaceGeometryNoise(new THREE.SphereGeometry(0.86, 16, 12), 0.18, 3.3, 47);
  const puffGeoC = displaceGeometryNoise(new THREE.SphereGeometry(0.76, 16, 12), 0.15, 3.1, 89);
  const puffA = new THREE.Mesh(puffGeoA, cottonMat);
  const puffB = new THREE.Mesh(puffGeoB, cottonMat);
  const puffC = new THREE.Mesh(puffGeoC, cottonMat);
  puffA.castShadow = true; puffA.receiveShadow = true;
  puffB.castShadow = true; puffB.receiveShadow = true;
  puffC.castShadow = true; puffC.receiveShadow = true;
  puffB.position.set(-0.42, 0.06, 0.25);
  puffC.position.set(0.38, -0.05, -0.22);
  cottonGroup.add(puffA, puffB, puffC);

  // Standing water volume + curved concave capillary meniscus surface
  const waterVol = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 6.2), waterMat);
  waterVol.renderOrder = 6;

  const meniscusGeo = new THREE.PlaneGeometry(1, 6.2, 16, 12);
  meniscusGeo.rotateX(-Math.PI * 0.5);
  const meniscusMesh = new THREE.Mesh(meniscusGeo, meniscusMat);
  meniscusMesh.renderOrder = 7;

  const rippleMesh = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.85, 28), rippleMat);
  rippleMesh.rotation.x = -Math.PI * 0.5;
  rippleMesh.renderOrder = 8;

  const condensationMesh = new THREE.Mesh(new THREE.BufferGeometry(), condMat);
  condensationMesh.renderOrder = 9;

  group.add(shellGroup, cottonGroup, waterVol, meniscusMesh, rippleMesh, condensationMesh);

  let builtW = -1;
  let builtH = -1;
  let rippleAge = 99;
  const DEPTH = 7.4;
  const WALL_T = 0.58;

  function rebuildShell(w, h) {
    builtW = w;
    builtH = h;

    // 1. Thick rounded beveled borosilicate glass base
    baseMesh.geometry.dispose();
    const baseShape = makeRoundedRectShape(w, DEPTH, 1.35);
    const bGeo = new THREE.ExtrudeGeometry(baseShape, {
      depth: 0.62,
      bevelEnabled: true,
      bevelThickness: 0.14,
      bevelSize: 0.14,
      bevelSegments: 3,
      curveSegments: 8,
    });
    bGeo.rotateX(-Math.PI * 0.5);
    bGeo.translate(0, 0.14, 0);
    baseMesh.geometry = bGeo;

    // 2. Smooth rounded-corner glass wall ring split into back/sides and front for clean alpha sorting
    const innerW = w - WALL_T * 2;
    const innerD = DEPTH - WALL_T * 2;
    const outerShape = makeRoundedRectShape(w, DEPTH, 1.35);
    const hole = makeRoundedRectShape(innerW, innerD, 0.92);
    outerShape.holes.push(hole);

    const wallGeo = new THREE.ExtrudeGeometry(outerShape, {
      depth: Math.max(0.8, h - 0.82),
      bevelEnabled: true,
      bevelThickness: 0.10,
      bevelSize: 0.08,
      bevelSegments: 2,
      curveSegments: 10,
    });
    wallGeo.rotateX(-Math.PI * 0.5);
    wallGeo.translate(0, 0.76, 0);

    wallBackMesh.geometry.dispose();
    wallBackMesh.geometry = wallGeo;
    wallFrontMesh.geometry.dispose();
    wallFrontMesh.geometry = new THREE.BufferGeometry(); // wallGeo already renders full continuous rim cleanly

    // 3. Fire-polished rounded top lip torus/tube rail following rounded perimeter
    const hw = (w - WALL_T) * 0.5;
    const hd = (DEPTH - WALL_T) * 0.5;
    const cr = 1.08;
    const rimPts = [];
    const addArc = (cx, cz, a0, a1) => {
      for (let i = 0; i <= 6; i++) {
        const a = a0 + (a1 - a0) * (i / 6);
        rimPts.push(new THREE.Vector3(cx + Math.cos(a) * cr, h - 0.04, cz + Math.sin(a) * cr));
      }
    };
    addArc(hw - cr, hd - cr, 0, Math.PI * 0.5);
    addArc(-hw + cr, hd - cr, Math.PI * 0.5, Math.PI);
    addArc(-hw + cr, -hd + cr, Math.PI, Math.PI * 1.5);
    addArc(hw - cr, -hd + cr, Math.PI * 1.5, Math.PI * 2.0);
    const rimCurve = new THREE.CatmullRomCurve3(rimPts, true);
    rimMesh.geometry.dispose();
    rimMesh.geometry = new THREE.TubeGeometry(rimCurve, 56, WALL_T * 0.50, 10, true);

    // 4. Merged inner condensation micro-beads clinging to front/back inner glass walls
    const beads = [];
    const baseBead = new THREE.SphereGeometry(1, 7, 5);
    for (let i = 0; i < 48; i++) {
      const u = ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1;
      const v = ((Math.sin(i * 78.233) * 43758.5453) % 1 + 1) % 1;
      const front = i % 2 === 0;
      const bx = -innerW * 0.46 + u * innerW * 0.92;
      const by = 1.2 + v * Math.max(0.8, h - 1.9);
      const bz = (front ? 1 : -1) * (innerD * 0.5 - 0.06);
      const rad = 0.08 + (i % 5) * 0.032;
      const b = baseBead.clone();
      b.scale(rad * 1.15, rad * 1.25, rad * 0.55);
      b.translate(bx, by, bz);
      beads.push(b);
    }
    baseBead.dispose();
    condensationMesh.geometry.dispose();
    condensationMesh.geometry = mergeGeometries(beads);
    for (const b of beads) b.dispose();
  }

  const meniscusPos = meniscusGeo.attributes.position;
  const meniscusBaseY = new Float32Array(meniscusPos.count);
  const meniscusWaveX = new Float32Array(meniscusPos.count);
  const meniscusWaveZ = new Float32Array(meniscusPos.count);
  {
    const hw = 0.5;
    const hd = 3.1;
    for (let i = 0; i < meniscusPos.count; i++) {
      const x = meniscusPos.getX(i);
      const z = meniscusPos.getZ(i);
      const edgeX = Math.pow(Math.min(1, Math.abs(x) / hw), 4.0);
      const edgeZ = Math.pow(Math.min(1, Math.abs(z) / hd), 3.6);
      const cottonClimb = Math.max(0, 1.0 - Math.abs(x + 0.14) / 0.18) * 0.22;
      meniscusBaseY[i] = edgeX * 0.18 + edgeZ * 0.24 + cottonClimb;
      meniscusWaveX[i] = x * 6.0;
      meniscusWaveZ[i] = z * 0.8;
    }
  }
  let lastMeniscusUpdateSec = -1;

  function updateMeniscusCurve(timeSec) {
    if (lastMeniscusUpdateSec >= 0 && timeSec - lastMeniscusUpdateSec < 0.066) return;
    lastMeniscusUpdateSec = timeSec;
    const pos = meniscusGeo.attributes.position;
    const t = timeSec * 1.5;
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, meniscusBaseY[i] + Math.sin(t + meniscusWaveX[i] + meniscusWaveZ[i]) * 0.024);
    }
    pos.needsUpdate = true;
    meniscusGeo.computeVertexNormals();
  }

  return {
    group,
    triggerRipple() {
      rippleAge = 0;
    },
    update(dish, terrainMaps, timeSec, dt) {
      if (!dish) {
        group.visible = false;
        return;
      }
      group.visible = true;
      const w = dish.widthMM;
      const h = dish.heightMM;
      if (Math.abs(w - builtW) > 0.05 || Math.abs(h - builtH) > 0.05) {
        rebuildShell(w, h);
      }

      const surfMM = terrainMaps.getSurfaceYMM(dish.x);
      const baseY = 105 - (surfMM + 0.45);
      const level = Math.max(0, Math.min(1, dish.level / Math.max(0.01, dish.capacity || 1.0)));

      group.position.set(dish.x - 160, baseY, 0);

      // Damp cotton appearance when standing water is present
      const wet = level > 0.04;
      cottonMat.color.set(wet ? '#ccdce6' : '#f4f0e8');
      cottonMat.roughness = wet ? 0.68 : 0.94;
      cottonGroup.position.set(-w * 0.21, 0.78 + h * 0.22, 0);
      cottonGroup.scale.set(w * 0.19, h * (0.24 + level * 0.05), 2.15);

      if (level > 0.015) {
        const innerW = w - WALL_T * 2 - 0.16;
        const innerH = h - 1.02;
        const waterH = Math.max(0.18, innerH * level);
        waterVol.visible = true;
        meniscusMesh.visible = true;
        condensationMesh.visible = true;

        waterVol.scale.set(innerW, waterH, 1);
        waterVol.position.set(0, 0.76 + waterH * 0.5, 0);

        meniscusMesh.scale.set(innerW, 1, 1);
        meniscusMesh.position.set(0, 0.76 + waterH, 0);
        updateMeniscusCurve(timeSec);

        if (rippleAge < 1.25) {
          rippleAge += dt;
          const p = rippleAge / 1.25;
          rippleMesh.visible = true;
          rippleMesh.position.set(w * 0.14, 0.80 + waterH, 0);
          const s = 0.55 + p * 3.8;
          rippleMesh.scale.set(s, s, 1);
          rippleMat.opacity = Math.max(0, (1 - p) * 0.75);
        } else {
          rippleMesh.visible = false;
        }
      } else {
        waterVol.visible = false;
        meniscusMesh.visible = false;
        rippleMesh.visible = false;
        condensationMesh.visible = false;
      }
    },
    dispose() {
      baseMesh.geometry.dispose();
      wallBackMesh.geometry.dispose();
      wallFrontMesh.geometry.dispose();
      rimMesh.geometry.dispose();
      condensationMesh.geometry.dispose();
      puffGeoA.dispose();
      puffGeoB.dispose();
      puffGeoC.dispose();
      waterVol.geometry.dispose();
      meniscusGeo.dispose();
      rippleMesh.geometry.dispose();
      glassWallMat.dispose();
      glassBaseMat.dispose();
      glassRimMat.dispose();
      cottonMat.dispose();
      waterMat.dispose();
      meniscusMat.dispose();
      rippleMat.dispose();
      condMat.dispose();
    },
  };
}
