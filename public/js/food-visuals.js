function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function hashUnit(seed) {
  let x = Math.imul(seed | 0, 0x27d4eb2d);
  x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
  x ^= x >>> 13;
  return (x >>> 0) / 4294967295;
}

export const FOOD_REST_OFFSET_MM = Object.freeze({
  seeds: 0.56,
  protein: 0.60,
  honey: 0.80,
  water: 0.80,
  bread: 0.48,
  chaff: 0.24,
});

export function getFoodMassScale(mass, maxMass) {
  const frac = clamp((mass ?? 1) / Math.max(0.01, maxMass ?? 1), 0, 1);
  return Math.cbrt(Math.max(0.05, frac));
}

const variantCacheByType = new Map();
const MAX_VARIANT_CACHE_PER_TYPE = 4096;

export function getFoodVisualVariant(type, id = 0) {
  const intId = id | 0;
  const cacheKey = type || 'default';
  let typeCache = variantCacheByType.get(cacheKey);
  if (!typeCache) {
    typeCache = new Map();
    variantCacheByType.set(cacheKey, typeCache);
  }
  const cached = typeCache.get(intId);
  if (cached !== undefined) return cached;

  const u0 = hashUnit(intId + 17);
  const u1 = hashUnit(intId * 3 + 53);
  const u2 = hashUnit(intId * 7 + 97);
  const u3 = hashUnit(intId * 11 + 131);
  const u4 = hashUnit(intId * 13 + 173);
  const u5 = hashUnit(intId * 17 + 211);

  let variant;
  if (type === 'seeds') {
    const isOat = Math.abs(intId) % 3 === 0;
    if (isOat) {
      variant = Object.freeze({
        subtype: 'oat',
        baseRx: 1.04 + u0 * (1.18 - 1.04),
        baseRy: 0.50 + u1 * (0.56 - 0.50),
        baseRz: 0.54 + u2 * (0.60 - 0.54),
        restRotY: -0.55 + u3 * 1.1,
        restRotZ: -0.12 + u4 * 0.24,
        zOff: -1.2 + u5 * 3.2,
        storedZOff: 1.3 + u5 * 1.0,
      });
    } else {
      variant = Object.freeze({
        subtype: 'millet',
        baseRx: 0.86 + u0 * (1.00 - 0.86),
        baseRy: 0.55 + u1 * (0.62 - 0.55),
        baseRz: 0.58 + u2 * (0.66 - 0.58),
        restRotY: -0.55 + u3 * 1.1,
        restRotZ: -0.12 + u4 * 0.24,
        zOff: -1.2 + u5 * 3.2,
        storedZOff: 1.3 + u5 * 1.0,
      });
    }
  } else if (type === 'protein') {
    variant = Object.freeze({
      subtype: 'protein',
      baseRx: 0.96 + u0 * (1.16 - 0.96),
      baseRy: 0.56 + u1 * (0.65 - 0.56),
      baseRz: 0.64 + u2 * (0.78 - 0.64),
      restRotY: -0.7 + u3 * 1.4,
      restRotZ: -0.13 + u4 * 0.26,
      zOff: -1.2 + u5 * 3.2,
      storedZOff: 1.3 + u5 * 1.0,
    });
  } else if (type === 'bread') {
    variant = Object.freeze({
      subtype: 'bread',
      baseRx: 0.78 + u0 * 0.16,
      baseRy: 0.44 + u1 * 0.08,
      baseRz: 0.54 + u2 * 0.10,
      restRotY: -0.9 + u3 * 1.8,
      restRotZ: -0.10 + u4 * 0.20,
      zOff: -1.0 + u5 * 2.8,
      storedZOff: 1.3 + u5 * 1.0,
    });
  } else if (type === 'chaff') {
    variant = Object.freeze({
      subtype: 'chaff',
      baseRx: 0.86 + u0 * 0.20,
      baseRy: 0.22 + u1 * 0.06,
      baseRz: 0.44 + u2 * 0.12,
      restRotY: -1.4 + u3 * 2.8,
      restRotZ: -0.16 + u4 * 0.32,
      zOff: -1.4 + u5 * 3.4,
      storedZOff: 1.2 + u5 * 1.2,
    });
  } else {
    variant = Object.freeze({
      subtype: type || 'default',
      baseRx: 1.0,
      baseRy: 1.0,
      baseRz: 1.0,
      restRotY: 0,
      restRotZ: 0,
      zOff: -1.2 + u5 * 2.4,
      storedZOff: 1.3 + u5 * 1.0,
    });
  }

  if (typeCache.size >= MAX_VARIANT_CACHE_PER_TYPE) {
    typeCache.clear();
  }
  typeCache.set(intId, variant);
  return variant;
}

export function getFoodDimensionsMM(type, id, mass, maxMass) {
  const variant = getFoodVisualVariant(type, id);
  const massScale = getFoodMassScale(mass, maxMass);
  return {
    rx: variant.baseRx * massScale,
    ry: variant.baseRy * massScale,
    rz: variant.baseRz * massScale,
    baseRx: variant.baseRx,
    baseRy: variant.baseRy,
    baseRz: variant.baseRz,
    massScale,
    variant,
  };
}
