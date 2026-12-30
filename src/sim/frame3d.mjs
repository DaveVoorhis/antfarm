function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(a) {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function angleDiff(a, b) {
  return wrapAngle(b - a);
}

function lerpAngle(a, b, t) {
  return a + angleDiff(a, b) * t;
}

function turnEase(tp) {
  const c = clamp(tp, 0, 1);
  return 0.70 * c + 0.30 * (c * c * (3 - 2 * c));
}

export function orthonormalizeFrame(nx, ny, nz, fx, fy, fz) {
  let upX = Number.isFinite(nx) ? nx : 0;
  let upY = Number.isFinite(ny) ? ny : -1;
  let upZ = Number.isFinite(nz) ? nz : 0;
  let upLen = Math.sqrt(upX * upX + upY * upY + upZ * upZ);
  if (upLen < 1e-6) {
    upX = 0;
    upY = -1;
    upZ = 0;
    upLen = 1;
  }
  upX /= upLen;
  upY /= upLen;
  upZ /= upLen;

  let fwX = Number.isFinite(fx) ? fx : 1;
  let fwY = Number.isFinite(fy) ? fy : 0;
  let fwZ = Number.isFinite(fz) ? fz : 0;
  const d = fwX * upX + fwY * upY + fwZ * upZ;
  fwX -= upX * d;
  fwY -= upY * d;
  fwZ -= upZ * d;
  let fwLen = Math.sqrt(fwX * fwX + fwY * fwY + fwZ * fwZ);
  if (fwLen < 1e-6) {
    // Deterministic orthogonal fallback perpendicular to up
    if (Math.abs(upX) < 0.8) {
      // up x (1, 0, 0) = (0, upZ, -upY)
      fwX = 0;
      fwY = upZ;
      fwZ = -upY;
    } else {
      // up x (0, 1, 0) = (-upZ, 0, upX)
      fwX = -upZ;
      fwY = 0;
      fwZ = upX;
    }
    fwLen = Math.sqrt(fwX * fwX + fwY * fwY + fwZ * fwZ) || 1;
  }
  fwX /= fwLen;
  fwY /= fwLen;
  fwZ /= fwLen;

  // right = up x fwd (matches Three.js right-handed basis under Y-flip)
  const rx = upY * fwZ - upZ * fwY;
  const ry = upZ * fwX - upX * fwZ;
  const rz = upX * fwY - upY * fwX;

  return {
    nx: upX,
    ny: upY,
    nz: upZ,
    fx: fwX,
    fy: fwY,
    fz: fwZ,
    rx,
    ry,
    rz,
  };
}

export function rotateVecFromTo(vx, vy, vz, ax, ay, az, bx, by, bz) {
  const aLen = Math.hypot(ax, ay, az);
  const bLen = Math.hypot(bx, by, bz);
  if (aLen < 1e-8 || bLen < 1e-8) return { x: vx, y: vy, z: vz };
  const a0 = ax / aLen;
  const a1 = ay / aLen;
  const a2 = az / aLen;
  const b0 = bx / bLen;
  const b1 = by / bLen;
  const b2 = bz / bLen;

  const dot = a0 * b0 + a1 * b1 + a2 * b2;
  if (dot > 0.999999) {
    return { x: vx, y: vy, z: vz };
  }

  let qx;
  let qy;
  let qz;
  let qw;
  if (dot < -0.999999) {
    // 180-degree rotation around any unit axis orthogonal to a
    if (Math.abs(a0) < 0.8) {
      qx = 0;
      qy = a2;
      qz = -a1;
    } else {
      qx = -a2;
      qy = 0;
      qz = a0;
    }
    const qLen = Math.hypot(qx, qy, qz) || 1;
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw = 0;
  } else {
    qx = a1 * b2 - a2 * b1;
    qy = a2 * b0 - a0 * b2;
    qz = a0 * b1 - a1 * b0;
    qw = 1 + dot;
    const qLen = Math.hypot(qx, qy, qz, qw) || 1;
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw /= qLen;
  }

  // v' = v + 2*w*(q x v) + 2*(q x (q x v))
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return {
    x: vx + qw * tx + (qy * tz - qz * ty),
    y: vy + qw * ty + (qz * tx - qx * tz),
    z: vz + qw * tz + (qx * ty - qy * tx),
  };
}

export function rotateVecAroundAxis(vx, vy, vz, ux, uy, uz, rad) {
  const uLen = Math.hypot(ux, uy, uz);
  if (uLen < 1e-8 || Math.abs(rad) < 1e-12) return { x: vx, y: vy, z: vz };
  const kx = ux / uLen;
  const ky = uy / uLen;
  const kz = uz / uLen;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dot = kx * vx + ky * vy + kz * vz;
  const cx = ky * vz - kz * vy;
  const cy = kz * vx - kx * vz;
  const cz = kx * vy - ky * vx;
  const oneMinusC = 1 - c;
  return {
    x: vx * c + cx * s + kx * dot * oneMinusC,
    y: vy * c + cy * s + ky * dot * oneMinusC,
    z: vz * c + cz * s + kz * dot * oneMinusC,
  };
}

export function steerForwardToward(fx, fy, fz, nx, ny, nz, gx, gy, gz, maxRad) {
  const fr = orthonormalizeFrame(nx, ny, nz, fx, fy, fz);
  const gn = gx * fr.nx + gy * fr.ny + gz * fr.nz;
  const tx = gx - fr.nx * gn;
  const ty = gy - fr.ny * gn;
  const tz = gz - fr.nz * gn;
  const tLen = Math.hypot(tx, ty, tz);
  if (tLen < 1e-6) {
    return { fx: fr.fx, fy: fr.fy, fz: fr.fz, turnAngle: 0 };
  }
  const dotFwd = (tx * fr.fx + ty * fr.fy + tz * fr.fz) / tLen;
  const dotRight = (tx * fr.rx + ty * fr.ry + tz * fr.rz) / tLen;
  const delta = Math.atan2(dotRight, dotFwd);
  const step = clamp(delta, -Math.max(0, maxRad), Math.max(0, maxRad));
  const rot = rotateVecAroundAxis(fr.fx, fr.fy, fr.fz, fr.nx, fr.ny, fr.nz, step);
  const next = orthonormalizeFrame(fr.nx, fr.ny, fr.nz, rot.x, rot.y, rot.z);
  return { fx: next.fx, fy: next.fy, fz: next.fz, turnAngle: delta };
}

export function frameToThreeQuat(fx, fy, fz, nx, ny, nz) {
  const fr = orthonormalizeFrame(nx, ny, nz, fx, fy, fz);
  // Three.js right-handed basis (sim Y-down -> Three.js Y-up):
  // col0 (X) = (fx, -fy, fz), col1 (Y) = (nx, -ny, nz), col2 (Z) = (rx, -ry, rz)
  const m00 = fr.fx;
  const m01 = fr.nx;
  const m02 = fr.rx;
  const m10 = -fr.fy;
  const m11 = -fr.ny;
  const m12 = -fr.ry;
  const m20 = fr.fz;
  const m21 = fr.nz;
  const m22 = fr.rz;

  const trace = m00 + m11 + m22;
  let qx;
  let qy;
  let qz;
  let qw;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (m21 - m12) * s;
    qy = (m02 - m20) * s;
    qz = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }
  const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) || 1;
  return [qx / len, qy / len, qz / len, qw / len];
}

export function quatToThreeBasis(q) {
  const qLen = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  const x = q[0] / qLen;
  const y = q[1] / qLen;
  const z = q[2] / qLen;
  const w = q[3] / qLen;

  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;

  // Invert Y-flip back into Sim coordinates (+Y down)
  return {
    fx: 1 - 2 * (yy + zz),
    fy: -(2 * (xy + wz)),
    fz: 2 * (xz - wy),
    nx: 2 * (xy - wz),
    ny: -(1 - 2 * (xx + zz)),
    nz: 2 * (yz + wx),
    rx: 2 * (xz + wy),
    ry: -(2 * (yz - wx)),
    rz: 1 - 2 * (xx + yy),
  };
}

export function slerpQuat(q0, q1, t) {
  const u = clamp(t, 0, 1);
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
    const theta0 = Math.acos(clamp(dot, -1, 1));
    const sin0 = Math.sin(theta0);
    const theta = theta0 * u;
    const s0 = Math.sin(theta0 - theta) / sin0;
    const s1 = Math.sin(theta) / sin0;
    qx = q0[0] * s0 + x1 * s1;
    qy = q0[1] * s0 + y1 * s1;
    qz = q0[2] * s0 + z1 * s1;
    qw = q0[3] * s0 + w1 * s1;
  }
  const len = Math.hypot(qx, qy, qz, qw) || 1;
  return [qx / len, qy / len, qz / len, qw / len];
}

export function localToSimWithFrame(ox, oy, oz, frame, lx, ly, lz) {
  return {
    x: ox + lx * frame.fx + ly * frame.nx + lz * frame.rx,
    y: oy + lx * frame.fy + ly * frame.ny + lz * frame.ry,
    z: oz + lx * frame.fz + ly * frame.nz + lz * frame.rz,
  };
}

export function legacyPoseToFrame(ant) {
  const angle = wrapAngle(ant?.angle || 0);
  const sf = ant?.surfacePlane === 1 || ant?.surfacePlane === -1 ? ant.surfacePlane : 0;
  const isTurning = (ant?.turnProgress ?? -1) >= 0 && ant.turnProgress <= 1;

  if (isTurning) {
    const tp = clamp(ant.turnProgress, 0, 1);
    const fromA = wrapAngle(ant.turnFromAngle ?? angle);
    const toA = wrapAngle(ant.turnToAngle ?? wrapAngle(fromA + Math.PI));
    const turnSign = ant.turnDir === 1 ? 1 : -1;
    const fromFl =
      typeof ant.turnFromFacingLeft === 'boolean'
        ? ant.turnFromFacingLeft
        : Boolean(ant.facingLeft);
    const toFl = !fromFl;
    const fromRoll = fromFl ? wrapAngle(fromA - Math.PI) : fromA;
    const toRoll = toFl ? wrapAngle(toA - Math.PI) : toA;
    const u = turnEase(tp);
    const simRoll = lerpAngle(fromRoll, toRoll, u);
    const yawStart = fromFl ? turnSign * Math.PI : 0;
    const yawEnd = fromFl ? 0 : turnSign * Math.PI;
    const yawThorax = yawStart + (yawEnd - yawStart) * u;

    const cosR = Math.cos(simRoll);
    const sinR = Math.sin(simRoll);
    const cosY = Math.cos(yawThorax);
    const sinY = Math.sin(yawThorax);
    const cx = sf === 0 ? 1 : 0;
    const sx = sf;

    return orthonormalizeFrame(
      cx * sinR,
      -cx * cosR,
      sx,
      cosY * cosR + sinY * sx * sinR,
      cosY * sinR - sinY * sx * cosR,
      -sinY * cx
    );
  }

  const fl = Boolean(ant?.facingLeft);
  const upSign = fl ? -1 : 1;
  if (sf !== 0) {
    return orthonormalizeFrame(0, 0, sf, Math.cos(angle), Math.sin(angle), 0);
  }
  return orthonormalizeFrame(
    Math.sin(angle) * upSign,
    -Math.cos(angle) * upSign,
    0,
    Math.cos(angle),
    Math.sin(angle),
    0
  );
}

function recordFrameSync(ant) {
  ant._frameSync = {
    x: ant.x,
    y: ant.y,
    z: ant.z ?? 0,
    angle: wrapAngle(ant.angle || 0),
    facingLeft: Boolean(ant.facingLeft),
    surfacePlane: ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0,
    turnProgress: ant.turnProgress ?? -1,
  };
}

export function stampFrameSync(ant) {
  recordFrameSync(ant);
}

export function syncLegacyFromFrame(ant) {
  const fr = orthonormalizeFrame(ant.nx, ant.ny, ant.nz, ant.fx, ant.fy, ant.fz);
  ant.nx = fr.nx;
  ant.ny = fr.ny;
  ant.nz = fr.nz;
  ant.fx = fr.fx;
  ant.fy = fr.fy;
  ant.fz = fr.fz;

  let sf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
  if (fr.nz > 0.78) sf = 1;
  else if (fr.nz < -0.78) sf = -1;
  else if (Math.abs(fr.nz) < 0.62) sf = 0;
  ant.surfacePlane = sf;

  if (Math.hypot(fr.fx, fr.fy) > 0.15) {
    ant.angle = wrapAngle(Math.atan2(fr.fy, fr.fx));
  }

  if (sf !== 0) {
    if (Math.abs(fr.fx) > 0.15) {
      ant.facingLeft = fr.fx < 0;
    }
  } else if (Math.abs(fr.rz) > 0.15) {
    ant.facingLeft = fr.rz < 0;
  }

  recordFrameSync(ant);
  return fr;
}

export function hasValidSyncedFrame(ant) {
  if (!ant) return false;
  const hasFrame =
    Number.isFinite(ant.nx) &&
    Number.isFinite(ant.ny) &&
    Number.isFinite(ant.nz) &&
    Number.isFinite(ant.fx) &&
    Number.isFinite(ant.fy) &&
    Number.isFinite(ant.fz);
  if (!hasFrame) return false;
  const sync = ant._frameSync;
  if (!sync) return false;
  const curSf = ant.surfacePlane === 1 || ant.surfacePlane === -1 ? ant.surfacePlane : 0;
  const curAng = wrapAngle(ant.angle || 0);
  const curFl = Boolean(ant.facingLeft);
  const curTp = ant.turnProgress ?? -1;
  const dx = ant.x - sync.x;
  const dy = ant.y - sync.y;
  const dz = (ant.z ?? 0) - sync.z;
  return (
    Math.abs(angleDiff(sync.angle, curAng)) < 1e-4 &&
    sync.facingLeft === curFl &&
    sync.surfacePlane === curSf &&
    Math.abs(sync.turnProgress - curTp) < 1e-4 &&
    dx * dx + dy * dy + dz * dz <= 6.25
  );
}

export function getAntFrameReadOnly(ant) {
  if (hasValidSyncedFrame(ant)) {
    return orthonormalizeFrame(ant.nx, ant.ny, ant.nz, ant.fx, ant.fy, ant.fz);
  }
  return legacyPoseToFrame(ant);
}

export function ensureAntFrame(ant) {
  if (hasValidSyncedFrame(ant)) {
    const fr = orthonormalizeFrame(ant.nx, ant.ny, ant.nz, ant.fx, ant.fy, ant.fz);
    ant.nx = fr.nx;
    ant.ny = fr.ny;
    ant.nz = fr.nz;
    ant.fx = fr.fx;
    ant.fy = fr.fy;
    ant.fz = fr.fz;
    return fr;
  }

  const fr = legacyPoseToFrame(ant);
  ant.nx = fr.nx;
  ant.ny = fr.ny;
  ant.nz = fr.nz;
  ant.fx = fr.fx;
  ant.fy = fr.fy;
  ant.fz = fr.fz;
  recordFrameSync(ant);
  return fr;
}
