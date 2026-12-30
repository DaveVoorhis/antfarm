/**
 * Procedural high-resolution (1280 x 840) photorealistic mineral-grain textures
 * for the glass-and-walnut formicarium. Generated deterministically once at startup.
 */

export const TEX_W = 1280;
export const TEX_H = 840;

function hash2(x, y, seed = 1337) {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function valueNoise(x, y, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  let fx = x - ix;
  let fy = y - iy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const v00 = hash2(ix, iy, seed);
  const v10 = hash2(ix + 1, iy, seed);
  const v01 = hash2(ix, iy + 1, seed);
  const v11 = hash2(ix + 1, iy + 1, seed);
  return lerp(lerp(v00, v10, fx), lerp(v01, v11, fx), fy);
}

/**
 * Returns base mineral RGB [r, g, b] for a given soilVariant (0..255)
 * matching strata:
 *   0..63   -> Golden Arizona desert sand
 *   64..127 -> Rich sandy sienna loam
 *   128..191-> Warm terracotta clay-loam
 *   192..255-> River gravel / slate stone tones
 */
export const VARIANT_RGB_LUT = new Float32Array(256 * 3);
for (let i = 0; i < 256; i++) {
  let r;
  let g;
  let b;
  if (i < 64) {
    const t = i / 63;
    r = lerp(184, 224, t); g = lerp(148, 194, t); b = lerp(103, 146, t);
  } else if (i < 128) {
    const t = (i - 64) / 63;
    r = lerp(122, 168, t); g = lerp(84, 121, t); b = lerp(52, 79, t);
  } else if (i < 192) {
    const t = (i - 128) / 63;
    r = lerp(108, 148, t); g = lerp(64, 92, t); b = lerp(44, 63, t);
  } else {
    const t = (i - 192) / 63;
    r = lerp(96, 152, t); g = lerp(92, 143, t); b = lerp(86, 132, t);
  }
  VARIANT_RGB_LUT[i * 3] = r;
  VARIANT_RGB_LUT[i * 3 + 1] = g;
  VARIANT_RGB_LUT[i * 3 + 2] = b;
}

export function variantBaseRGB(variant) {
  const v = Math.max(0, Math.min(255, variant | 0)) * 3;
  return [VARIANT_RGB_LUT[v], VARIANT_RGB_LUT[v + 1], VARIANT_RGB_LUT[v + 2]];
}

/**
 * Precomputes per-pixel grain delta & mineral speck arrays (size TEX_W * TEX_H)
 * plus a dedicated pebble gravel height/shade map for ultra-crisp drainage layer.
 */
export function generateMineralTextures() {
  const total = TEX_W * TEX_H;
  const microGrain = new Float32Array(total); // signed luminance modulation (-42..+42)
  const warmShift = new Float32Array(total); // subtle chroma variation (-16..+16)
  const pebbles = new Uint8Array(total * 3); // pre-rendered RGB river gravel texture
  const backNoise = new Float32Array(total); // subtle recessed back-wall roughness

  // 1. Multi-frequency mineral grain & sedimentary striations
  for (let y = 0; y < TEX_H; y++) {
    const strataWave = Math.sin(y * 0.115) * 4.5 + Math.sin(y * 0.043 + 1.2) * 6.0;
    const row = y * TEX_W;
    for (let x = 0; x < TEX_W; x++) {
      const idx = row + x;
      const nFine = hash2(x, y, 701) - 0.5;
      const nMed = valueNoise(x * 0.18, y * 0.22, 313) - 0.5;
      const nMacro = valueNoise(x * 0.032, (y + strataWave) * 0.065, 977) - 0.5;

      let g = nFine * 26 + nMed * 24 + nMacro * 28;
      let w = nMed * 18 + nMacro * 14;

      // Occasional sparkling quartz highlights & dark biotite/humus specks
      const sp = hash2(x, y, 5003);
      if (sp > 0.986) {
        g += 34 + (sp - 0.986) * 1400; // bright translucent quartz grain
        w += 8;
      } else if (sp < 0.015) {
        g -= 32 + (0.015 - sp) * 1100; // dark mica / humus fleck
        w -= 8;
      } else if (sp > 0.94 && sp < 0.955) {
        g += 12;
        w += 14; // warm feldspar / iron grain
      }

      microGrain[idx] = g;
      warmShift[idx] = w;
      backNoise[idx] = nFine * 10 + nMed * 14 + nMacro * 18;
    }
  }

  // 2. Crisp rounded river pebbles in lower drainage gravel zone (only bottom ~110px rendered densely,
  //    or full tileable pattern for speed)
  const pebbleStartY = TEX_H - 96;
  // Dark damp drainage cavity mortar base
  for (let y = pebbleStartY; y < TEX_H; y++) {
    const row = y * TEX_W;
    for (let x = 0; x < TEX_W; x++) {
      const idx = row + x;
      const n = (hash2(x, y, 811) - 0.5) * 16;
      pebbles[idx * 3] = clampByte(34 + n);
      pebbles[idx * 3 + 1] = clampByte(29 + n);
      pebbles[idx * 3 + 2] = clampByte(24 + n);
    }
  }

  // Stamp ~1,350 overlapping shaded river pebbles for true photographic drainage bed
  const pebblePalettes = [
    [138, 131, 121], // granite gray
    [156, 141, 122], // buff quartzite
    [108, 102, 96],  // slate
    [164, 126, 98],  // warm jasper/rust
    [82, 78, 74],    // basalt
    [176, 165, 148], // pale quartz pebble
    [122, 102, 86],  // brown river stone
  ];

  const pebbleCount = 1400;
  for (let i = 0; i < pebbleCount; i++) {
    const cx = hash2(i, 1, 2027) * TEX_W;
    const cy = pebbleStartY + 2 + hash2(i, 2, 2027) * 94;
    const rx = 5.5 + hash2(i, 3, 2027) * 9.5;
    const ry = rx * (0.58 + hash2(i, 4, 2027) * 0.28);
    const rot = (hash2(i, 5, 2027) - 0.5) * 0.9;
    const cosR = Math.cos(rot);
    const sinR = Math.sin(rot);
    const pal = pebblePalettes[Math.floor(hash2(i, 6, 2027) * pebblePalettes.length)];
    const tint = 0.86 + hash2(i, 7, 2027) * 0.28;

    const minX = Math.max(0, Math.floor(cx - rx - 2));
    const maxX = Math.min(TEX_W - 1, Math.ceil(cx + rx + 2));
    const minY = Math.max(pebbleStartY, Math.floor(cy - rx - 2));
    const maxY = Math.min(TEX_H - 1, Math.ceil(cy + rx + 2));

    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const dx = px - cx;
        const dy = py - cy;
        const lx = dx * cosR + dy * sinR;
        const ly = -dx * sinR + dy * cosR;
        const d2 = (lx * lx) / (rx * rx) + (ly * ly) / (ry * ry);
        if (d2 > 1.0) continue;

        const z = Math.sqrt(Math.max(0, 1 - d2));
        // Normal pointing gently toward top-left key light (-0.42, -0.58, 0.7)
        const nx = lx / rx;
        const ny = ly / ry;
        const dot = Math.max(0, nx * -0.46 + ny * -0.58 + z * 0.68);
        const rim = Math.max(0.28, 1 - Math.pow(d2, 2.2) * 0.62);
        const spec = Math.pow(Math.max(0, nx * -0.35 + ny * -0.45 + z * 0.82), 14) * 0.28;
        const grain = (hash2(px, py, 3301) - 0.5) * 14;
        const shade = (0.42 + dot * 0.72) * rim * tint;

        const o = (py * TEX_W + px) * 3;
        pebbles[o] = clampByte(pal[0] * shade + spec * 255 + grain);
        pebbles[o + 1] = clampByte(pal[1] * shade + spec * 245 + grain);
        pebbles[o + 2] = clampByte(pal[2] * shade + spec * 228 + grain);
      }
    }
  }

  return {
    width: TEX_W,
    height: TEX_H,
    microGrain,
    warmShift,
    pebbles,
    pebbleStartY,
    backNoise,
  };
}
