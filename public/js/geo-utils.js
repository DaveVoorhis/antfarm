import * as THREE from './vendor/three.module.js';

/**
 * Deterministic 3D hash returning [0, 1).
 */
function hash3(ix, iy, iz, seed = 1) {
  let h = (Math.imul(ix | 0, 374761393) +
    Math.imul(iy | 0, 668265263) +
    Math.imul(iz | 0, 2147483647) +
    Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function fade(t) {
  return t * t * (3 - 2 * t);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function valueNoise3D(x, y, z, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = fade(x - ix);
  const fy = fade(y - iy);
  const fz = fade(z - iz);

  const c000 = hash3(ix, iy, iz, seed);
  const c100 = hash3(ix + 1, iy, iz, seed);
  const c010 = hash3(ix, iy + 1, iz, seed);
  const c110 = hash3(ix + 1, iy + 1, iz, seed);
  const c001 = hash3(ix, iy, iz + 1, seed);
  const c101 = hash3(ix + 1, iy, iz + 1, seed);
  const c011 = hash3(ix, iy + 1, iz + 1, seed);
  const c111 = hash3(ix + 1, iy + 1, iz + 1, seed);

  const x00 = lerp(c000, c100, fx);
  const x10 = lerp(c010, c110, fx);
  const x01 = lerp(c001, c101, fx);
  const x11 = lerp(c011, c111, fx);

  return lerp(lerp(x00, x10, fy), lerp(x01, x11, fy), fz);
}

/**
 * Merges an array of BufferGeometries into one indexed BufferGeometry
 * without mutating caller geometries.
 */
export function mergeGeometries(geometries) {
  if (!geometries || geometries.length === 0) {
    return new THREE.BufferGeometry();
  }

  let hasColor = false;
  let totalVerts = 0;
  let totalIndices = 0;
  const prepared = geometries.map((raw) => {
    const posAttr = raw.attributes.position;
    if (!posAttr || posAttr.count === 0) return null;
    if (raw.attributes.color) hasColor = true;
    const normAttr = raw.attributes.normal;
    let normals = normAttr;
    if (!normals) {
      const clone = raw.clone();
      clone.computeVertexNormals();
      normals = clone.attributes.normal;
    }
    const idxAttr = raw.index;
    const vCount = posAttr.count;
    const iCount = idxAttr ? idxAttr.count : vCount;
    totalVerts += vCount;
    totalIndices += iCount;
    return {
      pos: posAttr,
      norm: normals,
      uv: raw.attributes.uv || null,
      color: raw.attributes.color || null,
      idx: idxAttr || null,
      vCount,
      iCount,
    };
  }).filter(Boolean);

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const colors = hasColor ? new Float32Array(totalVerts * 3) : null;
  const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;
  for (const g of prepared) {
    const n = g.vCount;
    for (let i = 0; i < n; i++) {
      const vi = (vOffset + i) * 3;
      positions[vi] = g.pos.getX(i);
      positions[vi + 1] = g.pos.getY(i);
      positions[vi + 2] = g.pos.getZ(i);

      normals[vi] = g.norm.getX(i);
      normals[vi + 1] = g.norm.getY(i);
      normals[vi + 2] = g.norm.getZ(i);

      const ui = (vOffset + i) * 2;
      if (g.uv) {
        uvs[ui] = g.uv.getX(i);
        uvs[ui + 1] = g.uv.getY(i);
      }

      if (colors) {
        if (g.color) {
          colors[vi] = g.color.getX(i);
          colors[vi + 1] = g.color.getY(i);
          colors[vi + 2] = g.color.getZ(i);
        } else {
          colors[vi] = 1;
          colors[vi + 1] = 1;
          colors[vi + 2] = 1;
        }
      }
    }

    if (g.idx) {
      for (let i = 0; i < g.iCount; i++) {
        indices[iOffset + i] = g.idx.getX(i) + vOffset;
      }
    } else {
      for (let i = 0; i < g.iCount; i++) {
        indices[iOffset + i] = i + vOffset;
      }
    }

    vOffset += n;
    iOffset += g.iCount;
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  if (colors) {
    out.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  return out;
}

/**
 * Ensures indexed BufferGeometry triangle winding points outward from provided per-vertex centers.
 */
function ensureOutwardWinding(positions, indices, refCenters) {
  let score = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];

    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
    const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    const mx = (ax + bx + cx) / 3 - refCenters[a * 3];
    const my = (ay + by + cy) / 3 - refCenters[a * 3 + 1];
    const mz = (az + bz + cz) / 3 - refCenters[a * 3 + 2];

    score += nx * mx + ny * my + nz * mz;
  }
  if (score < 0) {
    for (let i = 0; i < indices.length; i += 3) {
      const tmp = indices[i + 1];
      indices[i + 1] = indices[i + 2];
      indices[i + 2] = tmp;
    }
  }
}

/**
 * Welds normal vectors along duplicated UV seam columns (j = 0 and j = radialSegs).
 */
function weldSeamNormals(geo, ringCount, stride) {
  const nAttr = geo.attributes.normal;
  for (let i = 0; i < ringCount; i++) {
    const i0 = i * stride;
    const i1 = i0 + (stride - 1);
    const nx = nAttr.getX(i0) + nAttr.getX(i1);
    const ny = nAttr.getY(i0) + nAttr.getY(i1);
    const nz = nAttr.getZ(i0) + nAttr.getZ(i1);
    const len = Math.hypot(nx, ny, nz) || 1;
    nAttr.setXYZ(i0, nx / len, ny / len, nz / len);
    nAttr.setXYZ(i1, nx / len, ny / len, nz / len);
  }
  nAttr.needsUpdate = true;
}

/**
 * Builds an organic closed 3D anatomical shell lofted along the X axis.
 * Each ring: { x, y=0, z=0, ry, rz, tiltZ=0, flattenBot=0, flattenTop=0, heartTop=0, grooveBot=0, grooveTop=0, ridgeAmp=0, u }
 */
export function createLoftX(rings, radialSegs = 20, opts = {}) {
  const ringCount = rings.length;
  const stride = radialSegs + 1;
  const ridgeFreq = opts.ridgeFreq ?? 8;
  const hasCaps = opts.caps !== false;

  const sideVerts = ringCount * stride;
  const totalVerts = hasCaps ? sideVerts + 2 : sideVerts;
  const positions = new Float32Array(totalVerts * 3);
  const refCenters = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);

  for (let i = 0; i < ringCount; i++) {
    const r = rings[i];
    const cx = r.x;
    const cy = r.y ?? 0;
    const cz = r.z ?? 0;
    const ry = r.ry ?? 0.1;
    const rz = r.rz ?? ry;
    const tiltZ = r.tiltZ ?? 0;
    const cosTilt = Math.cos(tiltZ);
    const sinTilt = Math.sin(tiltZ);
    const flattenBot = r.flattenBot ?? 0;
    const flattenTop = r.flattenTop ?? 0;
    const heartTop = r.heartTop ?? 0;
    const grooveBot = r.grooveBot ?? 0;
    const grooveTop = r.grooveTop ?? 0;
    const ridgeAmp = r.ridgeAmp ?? 0;
    const u = r.u !== undefined ? r.u : ringCount > 1 ? i / (ringCount - 1) : 0;

    for (let j = 0; j <= radialSegs; j++) {
      const v = j / radialSegs;
      const theta = v * Math.PI * 2;
      let sy = Math.sin(theta);
      let sz = Math.cos(theta);

      if (flattenBot > 0 && sy < 0) {
        sy *= 1 - flattenBot * Math.abs(sy);
      }
      if (flattenTop > 0 && sy > 0) {
        sy *= 1 - flattenTop * Math.abs(sy);
      }
      if (heartTop > 0 && sy > 0) {
        // Bilobed harvester-ant occipital cheek bulges with median crease
        const absZ = Math.abs(sz);
        const lobe = Math.sin(Math.min(1, absZ) * Math.PI) * sy;
        const notch = Math.exp(-sz * sz * 18) * sy;
        sy += heartTop * (lobe * 0.44 - notch * 0.30);
        sz *= 1 + heartTop * 0.11 * sy;
      }
      if (grooveBot > 0 && sy < 0) {
        sy += grooveBot * Math.exp(-sz * sz * 16) * (-sy);
      }
      if (grooveTop > 0 && sy > 0) {
        sy -= grooveTop * Math.exp(-sz * sz * 16) * sy;
      }

      const rScale = ridgeAmp !== 0 ? 1 + ridgeAmp * Math.cos(theta * ridgeFreq) : 1;
      const ly = sy * ry * rScale;
      const lz = sz * rz * rScale;

      const px = cx - ly * sinTilt;
      const py = cy + ly * cosTilt;
      const pz = cz + lz;

      const vi = i * stride + j;
      positions[vi * 3] = px;
      positions[vi * 3 + 1] = py;
      positions[vi * 3 + 2] = pz;

      refCenters[vi * 3] = cx;
      refCenters[vi * 3 + 1] = cy;
      refCenters[vi * 3 + 2] = cz;

      uvs[vi * 2] = u;
      uvs[vi * 2 + 1] = v;
    }
  }

  const indices = [];
  for (let i = 0; i < ringCount - 1; i++) {
    for (let j = 0; j < radialSegs; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      const c = (i + 1) * stride + (j + 1);
      const d = i * stride + (j + 1);
      indices.push(a, b, d);
      indices.push(b, c, d);
    }
  }

  if (hasCaps) {
    const startCenter = sideVerts;
    const endCenter = sideVerts + 1;
    const r0 = rings[0];
    const rN = rings[ringCount - 1];
    const midX = (r0.x + rN.x) * 0.5;
    const sign0 = r0.x <= rN.x ? -1 : 1;

    positions[startCenter * 3] = r0.x + sign0 * (opts.capInset ?? 0.002);
    positions[startCenter * 3 + 1] = r0.y ?? 0;
    positions[startCenter * 3 + 2] = r0.z ?? 0;
    refCenters[startCenter * 3] = midX;
    refCenters[startCenter * 3 + 1] = r0.y ?? 0;
    refCenters[startCenter * 3 + 2] = r0.z ?? 0;
    uvs[startCenter * 2] = r0.u !== undefined ? r0.u : 0;
    uvs[startCenter * 2 + 1] = 0.5;

    positions[endCenter * 3] = rN.x - sign0 * (opts.capInset ?? 0.002);
    positions[endCenter * 3 + 1] = rN.y ?? 0;
    positions[endCenter * 3 + 2] = rN.z ?? 0;
    refCenters[endCenter * 3] = midX;
    refCenters[endCenter * 3 + 1] = rN.y ?? 0;
    refCenters[endCenter * 3 + 2] = rN.z ?? 0;
    uvs[endCenter * 2] = rN.u !== undefined ? rN.u : 1;
    uvs[endCenter * 2 + 1] = 0.5;

    for (let j = 0; j < radialSegs; j++) {
      // Push with tentative winding; check orientation against start->mid
      const a0 = j;
      const b0 = j + 1;
      indices.push(startCenter, b0, a0);

      const a1 = (ringCount - 1) * stride + j;
      const b1 = a1 + 1;
      indices.push(endCenter, a1, b1);
    }
  }

  // Verify outward winding strictly on the side quads first, then caps match consistently
  const sideIdxCount = (ringCount - 1) * radialSegs * 6;
  const sideIdx = indices.slice(0, sideIdxCount);
  let sideScore = 0;
  for (let i = 0; i < sideIdx.length; i += 3) {
    const a = sideIdx[i], b = sideIdx[i + 1], c = sideIdx[i + 2];
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const e1x = positions[b * 3] - ax, e1y = positions[b * 3 + 1] - ay, e1z = positions[b * 3 + 2] - az;
    const e2x = positions[c * 3] - ax, e2y = positions[c * 3 + 1] - ay, e2z = positions[c * 3 + 2] - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const mx = (ax + positions[b * 3] + positions[c * 3]) / 3 - refCenters[a * 3];
    const my = (ay + positions[b * 3 + 1] + positions[c * 3 + 1]) / 3 - refCenters[a * 3 + 1];
    const mz = (az + positions[b * 3 + 2] + positions[c * 3 + 2]) / 3 - refCenters[a * 3 + 2];
    sideScore += nx * mx + ny * my + nz * mz;
  }
  if (sideScore < 0) {
    for (let i = 0; i < sideIdxCount; i += 3) {
      const t = indices[i + 1];
      indices[i + 1] = indices[i + 2];
      indices[i + 2] = t;
    }
  }
  if (hasCaps) {
    // Check start cap against outward direction from ringN -> ring0
    const r0 = rings[0];
    const rN = rings[ringCount - 1];
    const dir0X = r0.x - rN.x;
    const dir0Y = (r0.y ?? 0) - (rN.y ?? 0);
    const dir0Z = (r0.z ?? 0) - (rN.z ?? 0);
    let capScore = 0;
    const capStartOffset = sideIdxCount;
    for (let i = capStartOffset; i < indices.length; i += 6) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
      const e1x = positions[b * 3] - ax, e1y = positions[b * 3 + 1] - ay, e1z = positions[b * 3 + 2] - az;
      const e2x = positions[c * 3] - ax, e2y = positions[c * 3 + 1] - ay, e2z = positions[c * 3 + 2] - az;
      capScore += (e1y * e2z - e1z * e2y) * dir0X + (e1z * e2x - e1x * e2z) * dir0Y + (e1x * e2y - e1y * e2x) * dir0Z;
    }
    if (capScore < 0) {
      for (let i = capStartOffset; i < indices.length; i += 3) {
        const t = indices[i + 1];
        indices[i + 1] = indices[i + 2];
        indices[i + 2] = t;
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  weldSeamNormals(geo, ringCount, stride);
  return geo;
}

/**
 * Builds a unit-height (y=0 pivot to y=1 tip) curved/tapered limb or antennal geometry.
 * Each ring: { y, x=0, z=0, rx, rz, u }
 */
export function createLoftY(rings, radialSegs = 14, opts = {}) {
  const ringCount = rings.length;
  const stride = radialSegs + 1;
  const hasCaps = opts.caps !== false;

  const sideVerts = ringCount * stride;
  const totalVerts = hasCaps ? sideVerts + 2 : sideVerts;
  const positions = new Float32Array(totalVerts * 3);
  const refCenters = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);

  for (let i = 0; i < ringCount; i++) {
    const r = rings[i];
    const cx = r.x ?? 0;
    const cy = r.y;
    const cz = r.z ?? 0;
    const rx = r.rx ?? 0.5;
    const rz = r.rz ?? rx;
    const u = r.u !== undefined ? r.u : ringCount > 1 ? i / (ringCount - 1) : 0;

    for (let j = 0; j <= radialSegs; j++) {
      const v = j / radialSegs;
      const theta = v * Math.PI * 2;
      const sx = Math.cos(theta);
      const sz = Math.sin(theta);

      const vi = i * stride + j;
      positions[vi * 3] = cx + sx * rx;
      positions[vi * 3 + 1] = cy;
      positions[vi * 3 + 2] = cz + sz * rz;

      refCenters[vi * 3] = cx;
      refCenters[vi * 3 + 1] = cy;
      refCenters[vi * 3 + 2] = cz;

      uvs[vi * 2] = u;
      uvs[vi * 2 + 1] = v;
    }
  }

  const indices = [];
  for (let i = 0; i < ringCount - 1; i++) {
    for (let j = 0; j < radialSegs; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      const c = (i + 1) * stride + (j + 1);
      const d = i * stride + (j + 1);
      indices.push(a, d, b);
      indices.push(b, d, c);
    }
  }

  const sideIdxCount = (ringCount - 1) * radialSegs * 6;
  if (hasCaps) {
    const startCenter = sideVerts;
    const endCenter = sideVerts + 1;
    const r0 = rings[0];
    const rN = rings[ringCount - 1];
    positions[startCenter * 3] = r0.x ?? 0;
    positions[startCenter * 3 + 1] = r0.y;
    positions[startCenter * 3 + 2] = r0.z ?? 0;
    uvs[startCenter * 2] = 0;
    uvs[startCenter * 2 + 1] = 0.5;

    positions[endCenter * 3] = rN.x ?? 0;
    positions[endCenter * 3 + 1] = rN.y;
    positions[endCenter * 3 + 2] = rN.z ?? 0;
    uvs[endCenter * 2] = 1;
    uvs[endCenter * 2 + 1] = 0.5;

    for (let j = 0; j < radialSegs; j++) {
      indices.push(startCenter, j, j + 1);
      const a1 = (ringCount - 1) * stride + j;
      indices.push(endCenter, a1 + 1, a1);
    }
  }

  // Check outward winding on side quads
  let sideScore = 0;
  for (let i = 0; i < sideIdxCount; i += 3) {
    const a = indices[i], b = indices[i + 1], c = indices[i + 2];
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const e1x = positions[b * 3] - ax, e1y = positions[b * 3 + 1] - ay, e1z = positions[b * 3 + 2] - az;
    const e2x = positions[c * 3] - ax, e2y = positions[c * 3 + 1] - ay, e2z = positions[c * 3 + 2] - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const mx = (ax + positions[b * 3] + positions[c * 3]) / 3 - refCenters[a * 3];
    const my = (ay + positions[b * 3 + 1] + positions[c * 3 + 1]) / 3 - refCenters[a * 3 + 1];
    const mz = (az + positions[b * 3 + 2] + positions[c * 3 + 2]) / 3 - refCenters[a * 3 + 2];
    sideScore += nx * mx + ny * my + nz * mz;
  }
  if (sideScore < 0) {
    for (let i = 0; i < sideIdxCount; i += 3) {
      const t = indices[i + 1];
      indices[i + 1] = indices[i + 2];
      indices[i + 2] = t;
    }
  }
  if (hasCaps) {
    const dir0Y = rings[0].y <= rings[ringCount - 1].y ? -1 : 1;
    let capScore = 0;
    for (let i = sideIdxCount; i < indices.length; i += 6) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      const ax = positions[a * 3], az = positions[a * 3 + 2];
      const e1x = positions[b * 3] - ax, e1z = positions[b * 3 + 2] - az;
      const e2x = positions[c * 3] - ax, e2z = positions[c * 3 + 2] - az;
      capScore += (e1z * e2x - e1x * e2z) * dir0Y;
    }
    if (capScore < 0) {
      for (let i = sideIdxCount; i < indices.length; i += 3) {
        const t = indices[i + 1];
        indices[i + 1] = indices[i + 2];
        indices[i + 2] = t;
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  weldSeamNormals(geo, ringCount, stride);
  return geo;
}

/**
 * Builds a sculpted falcate/triangular Pogonomyrmex mandible anchored at condyle (0,0,0),
 * curving forward (+X), slightly downward (-Y), and inward (-side * Z) with 7 masticatory teeth.
 */
export function createCurvedMandibleGeometry(side, isQueen = false, detail = 'macro') {
  const isMacro = detail === 'macro';
  const len = isQueen ? 0.222 : 0.200;
  const ringCount = isMacro ? 14 : 7;
  const radSegs = isMacro ? 12 : 8;
  const rings = [];

  for (let i = 0; i < ringCount; i++) {
    const t = i / (ringCount - 1);
    const x = t * len;
    const y = -len * (0.04 * t + 0.23 * t * t);
    const z = -side * len * (0.06 * t + 0.42 * t * t);

    // Broad triangular harvester blade: thick condyle -> wide spooned blade -> hooked apex
    const bladeProfile = t < 0.18
      ? lerp(0.58, 0.94, t / 0.18)
      : t < 0.72
      ? lerp(0.94, 1.0, (t - 0.18) / 0.54)
      : lerp(1.0, 0.16, (t - 0.72) / 0.28);

    const ry = len * 0.28 * bladeProfile;
    const rz = len * 0.13 * (1 - t * 0.48);

    rings.push({
      x,
      y,
      z,
      ry,
      rz,
      flattenBot: 0.25,
      u: t,
    });
  }

  const blade = createLoftX(rings, radSegs, { caps: true, capInset: 0.001 });
  const parts = [blade];

  // Add 7 sculpted masticatory biting teeth along the inner curved edge (macro detail)
  if (isMacro) {
    const toothCount = 7;
    for (let k = 0; k < toothCount; k++) {
      const f = k / (toothCount - 1);
      const t = 0.28 + f * 0.66;
      const bx = t * len;
      const by = -len * (0.04 * t + 0.23 * t * t) - len * 0.055;
      const bz = -side * len * (0.06 * t + 0.42 * t * t) - side * len * 0.065;

      // Apical tooth largest, proximal denticles smaller
      const tLen = len * (0.115 + 0.135 * Math.pow(f, 1.4));
      const tBase = len * (0.050 + 0.026 * f);
      const tooth = new THREE.ConeGeometry(tBase, tLen, 6);
      tooth.translate(0, tLen * 0.5, 0);
      // Point tooth inward toward midline (-side * Z) and slightly forward/down
      const dir = new THREE.Vector3(0.28 + f * 0.35, -0.35, -side * 0.92).normalize();
      const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
      tooth.applyQuaternion(quat);
      tooth.translate(bx, by, bz);
      parts.push(tooth);
    }
  } else {
    // Simplified triangular apical fang in standard LOD
    const tooth = new THREE.ConeGeometry(len * 0.068, len * 0.21, 5);
    tooth.translate(0, len * 0.105, 0);
    const dir = new THREE.Vector3(0.55, -0.35, -side * 0.85).normalize();
    tooth.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir));
    tooth.translate(len * 0.86, -len * 0.22, -side * len * 0.36);
    parts.push(tooth);
  }

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Merges multiple curved, needle-tapered 3-sided hair bristles into ONE indexed BufferGeometry.
 * Placement: { pos:[x,y,z], dir:[dx,dy,dz], bend:[bx,by,bz], len, baseR, segments=3 }
 */
export function createCurvedBristleGeometry(placements) {
  const parts = [];
  const upRef = new THREE.Vector3(0, 1, 0);
  const altRef = new THREE.Vector3(1, 0, 0);

  const positions = [];
  const indices = [];
  const uvs = [];
  let vBase = 0;

  for (const p of placements) {
    const segs = p.segments ?? 3;
    const len = p.len;
    const baseR = p.baseR;
    const px = p.pos[0], py = p.pos[1], pz = p.pos[2];
    const dir = new THREE.Vector3(p.dir[0], p.dir[1], p.dir[2]).normalize();
    const bend = p.bend ? new THREE.Vector3(p.bend[0], p.bend[1], p.bend[2]) : new THREE.Vector3();

    // Build stable orthonormal cross-section frame
    const ref = Math.abs(dir.dot(upRef)) > 0.9 ? altRef : upRef;
    const uVec = new THREE.Vector3().crossVectors(dir, ref).normalize();
    const vVec = new THREE.Vector3().crossVectors(uVec, dir).normalize();

    for (let s = 0; s < segs; s++) {
      const t = s / segs;
      const r = baseR * Math.pow(1 - t, 0.85);
      const cx = px + dir.x * len * t + bend.x * len * t * t;
      const cy = py + dir.y * len * t + bend.y * len * t * t;
      const cz = pz + dir.z * len * t + bend.z * len * t * t;

      for (let k = 0; k < 3; k++) {
        const ang = (k / 3) * Math.PI * 2;
        const ca = Math.cos(ang) * r;
        const sa = Math.sin(ang) * r;
        positions.push(
          cx + uVec.x * ca + vVec.x * sa,
          cy + uVec.y * ca + vVec.y * sa,
          cz + uVec.z * ca + vVec.z * sa
        );
        uvs.push(t, k / 3);
      }
    }

    // Sharp tip vertex
    const tipX = px + dir.x * len + bend.x * len;
    const tipY = py + dir.y * len + bend.y * len;
    const tipZ = pz + dir.z * len + bend.z * len;
    const tipIdx = vBase + segs * 3;
    positions.push(tipX, tipY, tipZ);
    uvs.push(1, 0.5);

    for (let s = 0; s < segs - 1; s++) {
      const row0 = vBase + s * 3;
      const row1 = vBase + (s + 1) * 3;
      for (let k = 0; k < 3; k++) {
        const kn = (k + 1) % 3;
        indices.push(row0 + k, row1 + k, row0 + kn);
        indices.push(row0 + kn, row1 + k, row1 + kn);
      }
    }
    const lastRow = vBase + (segs - 1) * 3;
    for (let k = 0; k < 3; k++) {
      const kn = (k + 1) % 3;
      indices.push(lastRow + k, tipIdx, lastRow + kn);
    }

    vBase += segs * 3 + 1;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Deterministic 3D smooth value-noise displacement along vertex normals.
 * Coincident UV seam vertices receive identical offsets so zero cracks appear.
 */
export function displaceGeometryNoise(geo, amp, freq, seed = 1) {
  if (!geo.attributes.normal) geo.computeVertexNormals();
  const pos = geo.attributes.position;
  const norm = geo.attributes.normal;
  const offsetMap = new Map();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const key = `${Math.round(x * 10000)},${Math.round(y * 10000)},${Math.round(z * 10000)}`;
    let disp = offsetMap.get(key);
    if (disp === undefined) {
      const n1 = valueNoise3D(x * freq, y * freq, z * freq, seed) - 0.5;
      const n2 = (valueNoise3D(x * freq * 2.13, y * freq * 2.13, z * freq * 2.13, seed + 19) - 0.5) * 0.45;
      disp = (n1 + n2) * 2.0 * amp;
      offsetMap.set(key, disp);
    }
    pos.setXYZ(
      i,
      x + norm.getX(i) * disp,
      y + norm.getY(i) * disp,
      z + norm.getZ(i) * disp
    );
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}
