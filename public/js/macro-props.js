import * as THREE from './vendor/three.module.js';
import { createLoftX, mergeGeometries, displaceGeometryNoise } from './geo-utils.js';
import { getChitinAssets } from './chitin-materials.js';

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
  const count = 11;
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const x = -1.0 + t * 2.0;
    const env = Math.sin(t * Math.PI);
    const profile = Math.pow(Math.max(0.03, env), 0.62);
    // Slightly pointed tapered oat tips + gentle curvature
    const yCurve = -Math.sin(t * Math.PI) * 0.08;
    rings.push({
      x,
      y: yCurve,
      ry: Math.max(0.05, profile * 1.02),
      rz: Math.max(0.05, profile * 1.0),
      grooveBot: 0.36 * env,
      flattenTop: 0.12 * env,
      u: t,
    });
  }
  return createLoftX(rings, 20, { caps: true, capInset: 0.01 });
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
  const base = new THREE.IcosahedronGeometry(0.92, 2);
  displaceGeometryNoise(base, 0.24, 1.9, seed);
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

function createEggGeometry() {
  const rings = [];
  const count = 10;
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const x = -0.86 + t * 1.72;
    const env = Math.sin(Math.pow(t, 0.90) * Math.PI);
    const r = Math.max(0.025, Math.pow(env, 0.78) * 0.54);
    rings.push({ x, y: 0, ry: r, rz: r, u: t });
  }
  return createLoftX(rings, 18, { caps: true, capInset: 0.008 });
}

/**
 * C-curved 11-segment annulated larva grub with plump posterior & narrow anterior head.
 */
function createLarvaGeometry() {
  const segCount = 34;
  const radSegs = 16;
  const rings = [];
  for (let i = 0; i < segCount; i++) {
    const t = i / (segCount - 1);
    // Sweep C-curve arc around center
    const ang = -0.35 + t * Math.PI * 1.18;
    const arcR = 0.72;
    const x = Math.cos(ang) * arcR;
    const y = Math.sin(ang) * arcR;
    // Sinusoidal segmental constrictions (11 body rings)
    const segPinch = 1.0 + 0.12 * Math.cos(t * 11.0 * Math.PI * 2.0);
    // Taper narrower anteriorly (t=0) and plump posteriorly (t=0.68..0.88)
    const env = Math.sin(Math.pow(t, 0.72) * Math.PI);
    const baseR = (0.14 + 0.28 * t) * Math.pow(Math.max(0.08, env), 0.45) * segPinch;
    rings.push({
      x,
      y,
      z: 0,
      r: baseR,
      ang,
      u: t,
    });
  }

  const stride = radSegs + 1;
  const sideVerts = segCount * stride;
  const positions = new Float32Array((sideVerts + 2) * 3);
  const uvs = new Float32Array((sideVerts + 2) * 2);

  for (let i = 0; i < segCount; i++) {
    const rg = rings[i];
    // Radial normal in X-Y plane pointing outward from C-arc center
    const outX = Math.cos(rg.ang);
    const outY = Math.sin(rg.ang);
    for (let j = 0; j <= radSegs; j++) {
      const v = j / radSegs;
      const theta = v * Math.PI * 2;
      const cT = Math.cos(theta) * rg.r;
      const sT = Math.sin(theta) * rg.r;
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

  // Verify outward winding against arc ring centers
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
  geo.translate(-0.08, -0.22, 0);
  geo.scale(0.92, 0.92, 0.92);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Naked exarate ant pupa (Pogonomyrmex do not spin cocoons) with tucked head,
 * arched thorax, segmented gaster, and folded ventral legs & antennae.
 */
function createExaratePupaGeometry() {
  const parts = [];

  // Arched ventral-curled body profile (head +X -> thorax -> waist -> gaster -X)
  const head = createLoftX([
    { x: 0.62, y: -0.02, ry: 0.12, rz: 0.14 },
    { x: 0.78, y: -0.10, ry: 0.28, rz: 0.30, flattenBot: 0.15 },
    { x: 1.00, y: -0.16, ry: 0.32, rz: 0.32 },
    { x: 1.18, y: -0.22, ry: 0.18, rz: 0.20 },
  ], 14);
  parts.push(head);

  const thorax = createLoftX([
    { x: -0.20, y: 0.10, ry: 0.18, rz: 0.20 },
    { x: 0.08, y: 0.24, ry: 0.28, rz: 0.29 },
    { x: 0.38, y: 0.22, ry: 0.30, rz: 0.30 },
    { x: 0.64, y: 0.08, ry: 0.20, rz: 0.22 },
  ], 14);
  parts.push(thorax);

  const waist = new THREE.SphereGeometry(0.18, 10, 8);
  waist.scale(1.2, 0.9, 0.85);
  waist.translate(-0.28, 0.06, 0);
  parts.push(waist);

  const gaster = createLoftX([
    { x: -1.32, y: -0.26, ry: 0.08, rz: 0.09 },
    { x: -1.10, y: -0.12, ry: 0.30, rz: 0.32 },
    { x: -0.82, y: 0.04, ry: 0.44, rz: 0.46 },
    { x: -0.52, y: 0.06, ry: 0.36, rz: 0.38 },
    { x: -0.34, y: 0.05, ry: 0.16, rz: 0.17 },
  ], 16);
  parts.push(gaster);

  // 3 pairs of folded ventral leg buds tucked tightly beneath thorax/gaster
  for (const side of [-1, 1]) {
    const legCurves = [
      [[0.46, 0.04, side * 0.22], [0.34, -0.34, side * 0.28], [0.06, -0.44, side * 0.18]],
      [[0.20, 0.02, side * 0.25], [0.06, -0.40, side * 0.30], [-0.26, -0.48, side * 0.20]],
      [[-0.08, 0.00, side * 0.24], [-0.24, -0.38, side * 0.30], [-0.62, -0.46, side * 0.22]],
    ];
    for (const pts of legCurves) {
      const curve = new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(p[0], p[1], p[2])));
      parts.push(new THREE.TubeGeometry(curve, 8, 0.075, 7, false));
    }
    // Folded antennal loop tucked under chin
    const antCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.95, -0.12, side * 0.22),
      new THREE.Vector3(0.84, -0.38, side * 0.20),
      new THREE.Vector3(0.56, -0.42, side * 0.12),
    ]);
    parts.push(new THREE.TubeGeometry(antCurve, 8, 0.052, 6, false));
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
  const honeyGeo = createSessileDropGeometry(1.16, 0.28);
  const waterDropGeo = createSessileDropGeometry(1.22, 0.58);
  const soilPelletGeo = displaceGeometryNoise(new THREE.IcosahedronGeometry(0.165, 1), 0.042, 9.5, 31);

  const eggGeo = createEggGeometry();
  const larvaGeo = createLarvaGeometry();
  const pupaGeo = createExaratePupaGeometry();
  const pupaEyeGeo = new THREE.SphereGeometry(0.115, 12, 10);

  const wetHaloGeo = new THREE.PlaneGeometry(2.0, 2.0);
  wetHaloGeo.rotateX(-Math.PI * 0.5);

  cachedPropAssets = {
    geo: {
      oat: oatGeo,
      millet: milletGeo,
      protein: proteinGeos,
      honey: honeyGeo,
      waterDrop: waterDropGeo,
      soilPellet: soilPelletGeo,
      egg: eggGeo,
      larva: larvaGeo,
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
        normalScale: new THREE.Vector2(1.05, 1.05),
        roughnessMap: propMaps.proteinMaps.roughnessMap,
        roughness: 1.0,
        clearcoat: 0.32,
        clearcoatRoughness: 0.34,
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
      egg: new THREE.MeshPhysicalMaterial({
        color: '#fcf6e8',
        roughness: 0.18,
        clearcoat: 0.85,
        clearcoatRoughness: 0.14,
        sheen: 0.35,
        sheenColor: new THREE.Color('#fff9ee'),
      }),
      larva: new THREE.MeshPhysicalMaterial({
        map: propMaps.larvaMaps.map,
        normalMap: propMaps.larvaMaps.normalMap,
        normalScale: new THREE.Vector2(0.75, 0.75),
        roughness: 0.34,
        clearcoat: 0.28,
        clearcoatRoughness: 0.24,
        sheen: 0.30,
        sheenColor: new THREE.Color('#fff4d8'),
      }),
      pupaEarly: new THREE.MeshPhysicalMaterial({
        color: '#f3ead6',
        roughness: 0.38,
        clearcoat: 0.32,
        sheen: 0.25,
        sheenColor: new THREE.Color('#fff6e2'),
      }),
      pupaMid: new THREE.MeshPhysicalMaterial({
        color: '#e4c798',
        roughness: 0.36,
        clearcoat: 0.38,
        sheen: 0.22,
        sheenColor: new THREE.Color('#fce2b6'),
      }),
      pupaLate: new THREE.MeshPhysicalMaterial({
        color: '#d4a260',
        roughness: 0.32,
        clearcoat: 0.48,
        sheen: 0.20,
        sheenColor: new THREE.Color('#f4c884'),
      }),
      pupaEye: new THREE.MeshPhysicalMaterial({
        color: '#1b0b08',
        roughness: 0.06,
        clearcoat: 1.0,
        clearcoatRoughness: 0.04,
      }),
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

  function updateMeniscusCurve(innerW, timeSec) {
    const pos = meniscusGeo.attributes.position;
    const hw = 0.5;
    const hd = 3.1;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const edgeX = Math.pow(Math.min(1, Math.abs(x) / hw), 4.0);
      const edgeZ = Math.pow(Math.min(1, Math.abs(z) / hd), 3.6);
      // Capillary climb against left cotton pad and glass walls
      const cottonClimb = Math.max(0, 1.0 - Math.abs(x + 0.14) / 0.18) * 0.22;
      const wave = Math.sin(timeSec * 1.5 + x * 6.0 + z * 0.8) * 0.024;
      pos.setY(i, (edgeX * 0.18 + edgeZ * 0.24 + cottonClimb) + wave);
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
        updateMeniscusCurve(innerW, timeSec);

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
