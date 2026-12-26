import * as THREE from './vendor/three.module.js';

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function hash2(ix, iy, seed) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise2(x, y, seed, periodX = 0, periodY = 0) {
  let ix = Math.floor(x);
  let iy = Math.floor(y);
  let fx = x - ix;
  let fy = y - iy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const wx = (v) => (periodX > 0 ? ((v % periodX) + periodX) % periodX : v);
  const wy = (v) => (periodY > 0 ? ((v % periodY) + periodY) % periodY : v);
  const v00 = hash2(wx(ix), wy(iy), seed);
  const v10 = hash2(wx(ix + 1), wy(iy), seed);
  const v01 = hash2(wx(ix), wy(iy + 1), seed);
  const v11 = hash2(wx(ix + 1), wy(iy + 1), seed);
  return lerp(lerp(v00, v10, fx), lerp(v01, v11, fx), fy);
}

function parseHexRGB(hex) {
  const c = new THREE.Color(hex);
  return [c.r * 255, c.g * 255, c.b * 255];
}

function buildNormalFromHeight(height, w, h, strength, wrapX = true, wrapY = true) {
  const data = new Uint8Array(w * h * 4);
  const sample = (x, y) => {
    const sx = wrapX ? ((x % w) + w) % w : Math.max(0, Math.min(w - 1, x));
    const sy = wrapY ? ((y % h) + h) % h : Math.max(0, Math.min(h - 1, y));
    return height[sy * w + sx];
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // 3x3 Sobel filter
      const tl = sample(x - 1, y - 1);
      const t = sample(x, y - 1);
      const tr = sample(x + 1, y - 1);
      const l = sample(x - 1, y);
      const r = sample(x + 1, y);
      const bl = sample(x - 1, y + 1);
      const b = sample(x, y + 1);
      const br = sample(x + 1, y + 1);

      const dx = (tr + 2 * r + br) - (tl + 2 * l + bl);
      const dy = (bl + 2 * b + br) - (tl + 2 * t + tr);
      // Tangent-space +Y points upward in OpenGL/Three.js DataTexture (flipY=false -> top row is v=0)
      const nx = -dx * strength;
      const ny = -dy * strength;
      const nz = 1.0;
      const inv = 1.0 / (Math.hypot(nx, ny, nz) || 1);
      const o = (y * w + x) * 4;
      data[o] = clampByte((nx * inv * 0.5 + 0.5) * 255);
      data[o + 1] = clampByte((ny * inv * 0.5 + 0.5) * 255);
      data[o + 2] = clampByte((nz * inv * 0.5 + 0.5) * 255);
      data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = wrapX ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = wrapY ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function makeDataTex(data, w, h, isColor, wrapS = THREE.RepeatWrapping, wrapT = THREE.RepeatWrapping) {
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = wrapS;
  tex.wrapT = wrapT;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates shared 512x512 rugose heightfield, normalMap, and roughnessMap for a chitin mode,
 * plus helpers to tint albedo per caste cleanly.
 */
function buildRugoseHeightfield(mode, size = 512) {
  const h = new Float32Array(size * size);
  const ao = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      let val = 0.5;
      let occ = 1.0;

      if (mode === 'head') {
        // Wavy parallel longitudinal rugae/striae characteristic of Pogonomyrmex barbatus
        const warp =
          (valueNoise2(u * 10, v * 12, 11, 10, 12) - 0.5) * 0.14 +
          (valueNoise2(u * 22, v * 24, 29, 22, 24) - 0.5) * 0.04;
        const ridgeFreq = 58.0;
        const primary = Math.sin((v + warp) * Math.PI * 2 * ridgeFreq);
        const secondary = Math.sin((v + warp * 1.4) * Math.PI * 2 * 116.0) * 0.25;
        // Smoother glossy transition along anterior clypeal lip (u > 0.85)
        const smoothLip = u > 0.82 ? Math.min(1, (u - 0.82) / 0.16) : 0;
        val = 0.5 + (primary * 0.32 + secondary * 0.08) * (1 - smoothLip * 0.65);

        // Micro-punctures in rugal valleys
        if (primary < -0.55) {
          const p = hash2(Math.floor(x * 0.5), Math.floor(y * 0.5), 733);
          if (p > 0.90) {
            val -= 0.24;
            occ *= 0.72;
          }
        }
        // Subtle darker median frontal sulcus
        const sulcus = Math.exp(-Math.pow((v - 0.25) / 0.025, 2)) + Math.exp(-Math.pow((v - 0.75) / 0.025, 2));
        val -= sulcus * 0.12 * (1 - smoothLip);
        occ *= 1 - (0.5 - Math.min(0.5, val)) * 0.55;
      } else if (mode === 'thorax') {
        // Coarser oblique/transverse pronotal & propodeal rugae with suture grooves
        const warp = (valueNoise2(u * 12, v * 12, 107, 12, 12) - 0.5) * 0.18;
        const phase = (u * 0.82 + Math.sin(v * Math.PI * 2) * 0.20 + warp) * Math.PI * 2 * 40.0;
        const primary = Math.sin(phase);
        const cross = (valueNoise2(u * 38, v * 38, 193, 38, 38) - 0.5) * 0.18;
        val = 0.5 + primary * 0.34 + cross;

        // Transverse suture darkening bands (promesonotal & metanotal grooves)
        const s1 = Math.exp(-Math.pow((u - 0.36) / 0.022, 2));
        const s2 = Math.exp(-Math.pow((u - 0.68) / 0.020, 2));
        val -= (s1 * 0.34 + s2 * 0.32);
        occ = 1.0 - (s1 * 0.26 + s2 * 0.24) - Math.max(0, 0.5 - val) * 0.42;
      } else {
        // Legs & antennae: fine longitudinal micro-striae + setigerous pore dimples
        const stria = Math.sin(v * Math.PI * 2 * 48.0 + (valueNoise2(u * 12, v * 12, 317, 12, 12) - 0.5) * 0.8);
        const micro = (valueNoise2(u * 40, v * 40, 419, 40, 40) - 0.5) * 0.14;
        val = 0.5 + stria * 0.16 + micro;
        const p = hash2(Math.floor(x * 0.25), Math.floor(y * 0.25), 881);
        if (p > 0.965) {
          val -= 0.18;
          occ *= 0.80;
        }
        occ *= 1 - Math.max(0, 0.5 - val) * 0.25;
      }

      h[row + x] = clamp01(val);
      ao[row + x] = clamp01(occ);
    }
  }

  const normalMap = buildNormalFromHeight(h, size, size, mode === 'leg' ? 0.55 : 0.95, mode !== 'head', true);
  const roughData = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    // Glossy ridges (~0.20), satiny grooves (~0.46)
    const r = lerp(0.46, 0.20, h[i]);
    const rb = clampByte(r * 255);
    roughData[i * 4] = rb;
    roughData[i * 4 + 1] = rb;
    roughData[i * 4 + 2] = rb;
    roughData[i * 4 + 3] = 255;
  }
  const roughnessMap = makeDataTex(
    roughData,
    size,
    size,
    false,
    mode === 'head' ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping,
    THREE.RepeatWrapping
  );

  return { h, ao, normalMap, roughnessMap, size };
}

function buildRugoseAlbedoMap(field, baseHex, darkHex, hiHex, mode) {
  const { h, ao, size } = field;
  const base = parseHexRGB(baseHex);
  const dark = parseHexRGB(darkHex);
  const hi = parseHexRGB(hiHex);
  const data = new Uint8Array(size * size * 4);

  for (let i = 0; i < size * size; i++) {
    const hv = h[i];
    const t = clamp01((hv - 0.18) / 0.64);
    const r = (t < 0.5 ? lerp(dark[0], base[0], t * 2) : lerp(base[0], hi[0], (t - 0.5) * 2)) * ao[i];
    const g = (t < 0.5 ? lerp(dark[1], base[1], t * 2) : lerp(base[1], hi[1], (t - 0.5) * 2)) * ao[i];
    const b = (t < 0.5 ? lerp(dark[2], base[2], t * 2) : lerp(base[2], hi[2], (t - 0.5) * 2)) * ao[i];
    data[i * 4] = clampByte(r);
    data[i * 4 + 1] = clampByte(g);
    data[i * 4 + 2] = clampByte(b);
    data[i * 4 + 3] = 255;
  }
  return makeDataTex(
    data,
    size,
    size,
    true,
    mode === 'head' ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping,
    THREE.RepeatWrapping
  );
}

/**
 * Overlapping-tergite gaster PBR maps (512x512).
 * UV.x (u) runs anterior -> posterior (0..1); UV.y (v) wraps radially around gaster.
 */
function createGasterPBRMaps(palette, physoLevel) {
  const size = 512;
  const base = parseHexRGB(palette.gasterBase);
  const band = parseHexRGB(palette.gasterBand);
  const hi = parseHexRGB(palette.gasterHi);
  const mem = parseHexRGB(palette.membrane || '#f4be5e');

  const hData = new Float32Array(size * size);
  const aData = new Uint8Array(size * size * 4);
  const rData = new Uint8Array(size * size * 4);
  const eData = new Uint8Array(size * size * 4);

  // 5 imbricated tergite plates along u (T1..T5)
  const plateStarts = [0.0, 0.44, 0.64, 0.79, 0.90];
  const plateEnds = [0.44, 0.64, 0.79, 0.90, 1.0];

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const o = (row + x) * 4;

      // Determine plate index or stretched intersegmental membrane gap
      let inMembrane = false;
      let memT = 0;
      let plateLocalU = 0;
      let plateIdx = 0;

      for (let p = 0; p < 5; p++) {
        const s0 = plateStarts[p];
        const e0 = plateEnds[p];
        const span = e0 - s0;
        // Shrink plate slightly anteriorly when physogastric to expose translucent amber membrane
        const memGap = p === 0 ? 0 : (physoLevel * (p <= 2 ? 0.085 : 0.055));
        const plateStartShifted = s0 + memGap * 0.5;
        const plateEndShifted = p === 4 ? 1.0 : e0 - (physoLevel * (p < 2 ? 0.042 : 0.025));

        if (u >= plateStartShifted && u <= plateEndShifted) {
          plateIdx = p;
          plateLocalU = (u - plateStartShifted) / Math.max(0.01, plateEndShifted - plateStartShifted);
          break;
        }
        if (p > 0 && u >= e0 - physoLevel * (p <= 2 ? 0.042 : 0.025) && u < plateStartShifted) {
          inMembrane = true;
          const mStart = e0 - physoLevel * (p <= 2 ? 0.042 : 0.025);
          memT = (u - mStart) / Math.max(0.001, plateStartShifted - mStart);
          break;
        }
      }

      if (inMembrane) {
        const micro = (valueNoise2(u * 40, v * 40, 613, 40, 40) - 0.5) * 0.04;
        const bulge = Math.sin(memT * Math.PI);
        const shade = 0.72 + bulge * 0.34;
        hData[row + x] = 0.14 + bulge * 0.06 + micro;
        aData[o] = clampByte(mem[0] * shade);
        aData[o + 1] = clampByte(mem[1] * shade);
        aData[o + 2] = clampByte(mem[2] * shade);
        aData[o + 3] = 255;

        const rough = clampByte((0.10 + (1 - bulge) * 0.06) * 255);
        rData[o] = rough; rData[o + 1] = rough; rData[o + 2] = rough; rData[o + 3] = 255;

        // Subtle warm translucent glow on stretched honey-filled membrane
        const glow = bulge * physoLevel * 0.24;
        eData[o] = clampByte(mem[0] * glow);
        eData[o + 1] = clampByte(mem[1] * glow * 0.85);
        eData[o + 2] = clampByte(mem[2] * glow * 0.45);
        eData[o + 3] = 255;
      } else {
        // Micro-reticulated (shagreened) chitin texture on tergite plates
        const ret =
          (valueNoise2(u * 85, v * 85, 709, 85, 85) - 0.5) * 0.08 +
          Math.sin(v * Math.PI * 2 * 64 + u * 20) * 0.02;
        // Imbricated step: plate rises slightly toward posterior lip, drops sharply at border
        const edgeStep = plateLocalU > 0.90 ? 1.0 - (plateLocalU - 0.90) * 2.5 : 0.82 + plateLocalU * 0.18;
        const frontCrease = plateLocalU < 0.06 ? 0.55 + (plateLocalU / 0.06) * 0.45 : 1.0;
        const hVal = clamp01(0.55 + edgeStep * 0.28 * frontCrease + ret);
        hData[row + x] = hVal;

        // Darken posterior plate margins & apical tergites naturally
        const apDark = 1.0 - plateIdx * 0.085;
        const edgeMix = plateLocalU > 0.84 ? (plateLocalU - 0.84) / 0.16 : 0;
        const crownMix = plateLocalU > 0.18 && plateLocalU < 0.56 ? Math.sin(((plateLocalU - 0.18) / 0.38) * Math.PI) : 0;
        const pore = hash2(Math.floor(x * 0.5), Math.floor(y * 0.5), 997) > 0.975 ? 0.78 : 1.0;

        let rr = lerp(base[0], hi[0], crownMix * 0.45);
        let gg = lerp(base[1], hi[1], crownMix * 0.45);
        let bb = lerp(base[2], hi[2], crownMix * 0.45);
        rr = lerp(rr, band[0], edgeMix * 0.72) * apDark * frontCrease * pore;
        gg = lerp(gg, band[1], edgeMix * 0.72) * apDark * frontCrease * pore;
        bb = lerp(bb, band[2], edgeMix * 0.72) * apDark * frontCrease * pore;

        aData[o] = clampByte(rr);
        aData[o + 1] = clampByte(gg);
        aData[o + 2] = clampByte(bb);
        aData[o + 3] = 255;

        const rough = clampByte(clamp01(0.20 + edgeMix * 0.12 + (1 - frontCrease) * 0.22 - ret * 0.3) * 255);
        rData[o] = rough; rData[o + 1] = rough; rData[o + 2] = rough; rData[o + 3] = 255;

        eData[o] = 0; eData[o + 1] = 0; eData[o + 2] = 0; eData[o + 3] = 255;
      }
    }
  }

  return {
    map: makeDataTex(aData, size, size, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    normalMap: buildNormalFromHeight(hData, size, size, 1.15, false, true),
    roughnessMap: makeDataTex(rData, size, size, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    emissiveMap: physoLevel > 0 ? makeDataTex(eData, size, size, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping) : null,
  };
}

/**
 * Hexagonal close-packed compound-eye ommatidia facet PBR maps (256x256).
 */
function createOmmatidiaMaps() {
  const size = 256;
  const cols = 22;
  const rows = 26;
  const hData = new Float32Array(size * size);
  const aData = new Uint8Array(size * size * 4);
  const rData = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const gy = v * rows;
    const iy0 = Math.floor(gy);
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const gx = u * cols;
      const ix0 = Math.floor(gx);

      let minD2 = 99;
      for (let dy = -1; dy <= 1; dy++) {
        const ry = iy0 + dy;
        const offX = (ry & 1) === 0 ? 0.0 : 0.5;
        for (let dx = -1; dx <= 1; dx++) {
          const rx = ix0 + dx;
          const cx = rx + offX + 0.5;
          const cy = ry + 0.5;
          const ddx = (gx - cx) / 0.54;
          const ddy = (gy - cy) / 0.54;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 < minD2) minD2 = d2;
        }
      }
      const dome = Math.sqrt(Math.max(0, 1.0 - Math.min(1.0, minD2)));
      const idx = y * size + x;
      hData[idx] = dome;

      const o = idx * 4;
      const shade = 0.45 + dome * 0.65;
      aData[o] = clampByte(24 * shade);
      aData[o + 1] = clampByte(8 * shade);
      aData[o + 2] = clampByte(10 * shade);
      aData[o + 3] = 255;

      const rough = clampByte(lerp(0.28, 0.04, dome) * 255);
      rData[o] = rough; rData[o + 1] = rough; rData[o + 2] = rough; rData[o + 3] = 255;
    }
  }

  return {
    map: makeDataTex(aData, size, size, true),
    normalMap: buildNormalFromHeight(hData, size, size, 1.65, true, true),
    roughnessMap: makeDataTex(rData, size, size, false),
  };
}

/**
 * Adds warm backlit grazing-angle rim translucency to chitinous MeshPhysicalMaterial.
 */
export function applyChitinSubsurface(material, tintHex = '#c84a18', strength = 0.34) {
  const sssColor = new THREE.Color(tintHex);
  material.customProgramCacheKey = () => 'chitin_sss_v1';
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uSssColor = { value: sssColor };
    shader.uniforms.uSssStrength = { value: strength };
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>
uniform vec3 uSssColor;
uniform float uSssStrength;`
    );
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `vec3 _sssN = normalize( normal );
vec3 _sssV = normalize( vViewPosition );
float _sssRim = pow( 1.0 - abs( dot( _sssN, _sssV ) ), 2.6 );
float _sssLit = clamp( dot( outgoingLight, vec3( 0.299, 0.587, 0.114 ) ) * 1.4 + 0.12, 0.08, 1.4 );
outgoingLight += uSssColor * ( _sssRim * uSssStrength * _sssLit );
#include <opaque_fragment>`
    );
  };
  return material;
}

/**
 * Organic procedural PBR maps (256x256) for food, brood, cotton pad, and wet halos.
 */
function createPropMaps() {
  const size = 256;

  // 1. Oat grain (fibrous golden-tan hull + dark ventral crease)
  const oatH = new Float32Array(size * size);
  const oatA = new Uint8Array(size * size * 4);
  const oatR = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const fiber = Math.sin(v * Math.PI * 2 * 36 + (valueNoise2(u * 8, v * 8, 12, 8, 8) - 0.5) * 2.2) * 0.12;
      const mottle = (valueNoise2(u * 14, v * 10, 41, 14, 10) - 0.5) * 0.16;
      const crease = Math.exp(-Math.pow((v - 0.75) / 0.045, 2)); // ventral seam at theta = 3PI/2
      const tipDark = Math.pow(Math.max(0, 1 - u * 5.0), 2) * 0.35 + Math.pow(Math.max(0, (u - 0.85) * 6.5), 2) * 0.30;
      const h = clamp01(0.55 + fiber + mottle - crease * 0.42);
      const idx = y * size + x;
      oatH[idx] = h;
      const shade = clamp01(1.0 - crease * 0.48 - tipDark + fiber * 0.6 + mottle * 0.55);
      oatA[idx * 4] = clampByte(206 * shade);
      oatA[idx * 4 + 1] = clampByte(166 * shade);
      oatA[idx * 4 + 2] = clampByte(98 * shade);
      oatA[idx * 4 + 3] = 255;
      const rb = clampByte((0.68 + crease * 0.2 - fiber * 0.3) * 255);
      oatR[idx * 4] = rb; oatR[idx * 4 + 1] = rb; oatR[idx * 4 + 2] = rb; oatR[idx * 4 + 3] = 255;
    }
  }

  // 2. Millet seed (glossy cream-gold veined husk + dark basal hilum)
  const milH = new Float32Array(size * size);
  const milA = new Uint8Array(size * size * 4);
  const milR = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const vein = Math.sin(v * Math.PI * 2 * 18) * 0.04 + (valueNoise2(u * 12, v * 12, 88, 12, 12) - 0.5) * 0.09;
      const hilum = Math.exp(-Math.pow(u / 0.10, 2));
      const idx = y * size + x;
      milH[idx] = clamp01(0.55 + vein - hilum * 0.25);
      const rr = lerp(228, 72, hilum) + vein * 45;
      const gg = lerp(188, 48, hilum) + vein * 36;
      const bb = lerp(96, 26, hilum) + vein * 20;
      milA[idx * 4] = clampByte(rr);
      milA[idx * 4 + 1] = clampByte(gg);
      milA[idx * 4 + 2] = clampByte(bb);
      milA[idx * 4 + 3] = 255;
      const rb = clampByte((0.28 + hilum * 0.48 - vein * 0.3) * 255);
      milR[idx * 4] = rb; milR[idx * 4 + 1] = rb; milR[idx * 4 + 2] = rb; milR[idx * 4 + 3] = 255;
    }
  }

  // 3. Protein insect morsel (fibrous russet chitin/tissue)
  const proH = new Float32Array(size * size);
  const proA = new Uint8Array(size * size * 4);
  const proR = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n1 = valueNoise2(u * 16, v * 16, 211, 16, 16) - 0.5;
      const n2 = (valueNoise2(u * 40, v * 18, 227, 40, 18) - 0.5) * 0.6;
      const stria = Math.sin(u * Math.PI * 2 * 14 + n1 * 4.0) * 0.14;
      const h = clamp01(0.5 + n1 * 0.42 + n2 * 0.25 + stria);
      const idx = y * size + x;
      proH[idx] = h;
      const glossBand = n1 > 0.16 ? 1.15 : 1.0;
      proA[idx * 4] = clampByte(lerp(88, 174, h) * glossBand);
      proA[idx * 4 + 1] = clampByte(lerp(38, 86, h) * glossBand);
      proA[idx * 4 + 2] = clampByte(lerp(24, 52, h) * glossBand);
      proA[idx * 4 + 3] = 255;
      const rb = clampByte(lerp(0.68, 0.34, h) * 255);
      proR[idx * 4] = rb; proR[idx * 4 + 1] = rb; proR[idx * 4 + 2] = rb; proR[idx * 4 + 3] = 255;
    }
  }

  // 4. Spoiled / moldy organic texture
  const spA = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const m = valueNoise2(u * 12, v * 12, 541, 12, 12);
      const fuzz = valueNoise2(u * 36, v * 36, 569, 36, 36);
      const moldPatch = m > 0.58 ? (m - 0.58) / 0.42 : 0;
      const idx = (y * size + x) * 4;
      spA[idx] = clampByte(lerp(86, 152, moldPatch) + (fuzz - 0.5) * 32);
      spA[idx + 1] = clampByte(lerp(78, 154, moldPatch) + (fuzz - 0.5) * 30);
      spA[idx + 2] = clampByte(lerp(62, 134, moldPatch) + (fuzz - 0.5) * 28);
      spA[idx + 3] = 255;
    }
  }

  // 5. Annulated larva (pearlescent ivory rings + soft translucent mid-dorsal gut shadow)
  const larH = new Float32Array(size * size);
  const larA = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const ring = Math.sin(u * Math.PI * 2 * 11) * 0.5 + 0.5;
      const gutMask = Math.exp(-Math.pow((u - 0.52) / 0.24, 2)) *
        (Math.exp(-Math.pow((v - 0.25) / 0.16, 2)) * 0.65 + 0.35);
      const idx = y * size + x;
      larH[idx] = 0.35 + ring * 0.45;
      const rr = lerp(246, 198, gutMask * 0.52) - (1 - ring) * 16;
      const gg = lerp(236, 166, gutMask * 0.58) - (1 - ring) * 18;
      const bb = lerp(208, 128, gutMask * 0.62) - (1 - ring) * 20;
      larA[idx * 4] = clampByte(rr);
      larA[idx * 4 + 1] = clampByte(gg);
      larA[idx * 4 + 2] = clampByte(bb);
      larA[idx * 4 + 3] = 255;
    }
  }

  // 6. Fibrous cotton pad (crisscrossing soft white fibers)
  const cotH = new Float32Array(size * size);
  const cotA = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const w1 = Math.sin((u * 18 + v * 11 + valueNoise2(u * 8, v * 8, 701, 8, 8) * 1.8) * Math.PI * 2) * 0.5 + 0.5;
      const w2 = Math.sin((u * -13 + v * 21 + valueNoise2(u * 10, v * 10, 719, 10, 10) * 1.6) * Math.PI * 2) * 0.5 + 0.5;
      const fluff = valueNoise2(u * 26, v * 26, 733, 26, 26);
      const h = clamp01(w1 * 0.32 + w2 * 0.32 + fluff * 0.36);
      const idx = y * size + x;
      cotH[idx] = h;
      const shade = 0.80 + h * 0.24;
      cotA[idx * 4] = clampByte(242 * shade);
      cotA[idx * 4 + 1] = clampByte(246 * shade);
      cotA[idx * 4 + 2] = clampByte(250 * shade);
      cotA[idx * 4 + 3] = 255;
    }
  }

  // 7. Smooth radial Gaussian wet halo alpha map (128x128)
  const hSize = 128;
  const wetData = new Uint8Array(hSize * hSize * 4);
  for (let y = 0; y < hSize; y++) {
    const dy = (y / (hSize - 1)) * 2 - 1;
    for (let x = 0; x < hSize; x++) {
      const dx = (x / (hSize - 1)) * 2 - 1;
      const d = Math.hypot(dx, dy);
      const edge = clamp01(1.0 - d);
      const alpha = edge * edge * (3 - 2 * edge) * Math.exp(-d * d * 1.35);
      const o = (y * hSize + x) * 4;
      wetData[o] = 26;
      wetData[o + 1] = 17;
      wetData[o + 2] = 10;
      wetData[o + 3] = clampByte(alpha * 255);
    }
  }

  return {
    oatMaps: {
      map: makeDataTex(oatA, size, size, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
      normalMap: buildNormalFromHeight(oatH, size, size, 0.85, false, true),
      roughnessMap: makeDataTex(oatR, size, size, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    },
    milletMaps: {
      map: makeDataTex(milA, size, size, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
      normalMap: buildNormalFromHeight(milH, size, size, 0.65, false, true),
      roughnessMap: makeDataTex(milR, size, size, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    },
    proteinMaps: {
      map: makeDataTex(proA, size, size, true),
      normalMap: buildNormalFromHeight(proH, size, size, 1.15, true, true),
      roughnessMap: makeDataTex(proR, size, size, false),
    },
    spoiledMaps: {
      map: makeDataTex(spA, size, size, true),
    },
    larvaMaps: {
      map: makeDataTex(larA, size, size, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
      normalMap: buildNormalFromHeight(larH, size, size, 0.65, false, true),
    },
    cottonMaps: {
      map: makeDataTex(cotA, size, size, true),
      normalMap: buildNormalFromHeight(cotH, size, size, 0.90, true, true),
    },
    wetHaloTex: makeDataTex(wetData, hSize, hSize, true, THREE.ClampToEdgeWrapping, THREE.ClampToEdgeWrapping),
  };
}

let cachedAssets = null;

/**
 * Lazily creates and caches all high-resolution procedural PBR chitin materials and organic prop maps.
 */
export function getChitinAssets() {
  if (cachedAssets) return cachedAssets;

  const headField = buildRugoseHeightfield('head', 512);
  const thoraxField = buildRugoseHeightfield('thorax', 512);
  const legField = buildRugoseHeightfield('leg', 256);
  const ommatidia = createOmmatidiaMaps();

  const makeChitinMat = (field, baseHex, darkHex, hiHex, mode, sheenHex, sssHex, sssStrength) => {
    const mat = new THREE.MeshPhysicalMaterial({
      map: buildRugoseAlbedoMap(field, baseHex, darkHex, hiHex, mode),
      normalMap: field.normalMap,
      normalScale: new THREE.Vector2(mode === 'leg' ? 0.55 : 0.85, mode === 'leg' ? 0.55 : 0.85),
      roughnessMap: field.roughnessMap,
      roughness: 1.0,
      metalness: 0.04,
      clearcoat: 0.88,
      clearcoatRoughness: 0.14,
      sheen: 0.24,
      sheenColor: new THREE.Color(sheenHex),
    });
    applyChitinSubsurface(mat, sssHex, sssStrength);
    return mat;
  };

  const makeGasterMat = (maps, sheenHex, sssHex, sssStrength, emissiveIntensity = 0) => {
    const mat = new THREE.MeshPhysicalMaterial({
      map: maps.map,
      normalMap: maps.normalMap,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughnessMap: maps.roughnessMap,
      roughness: 1.0,
      metalness: 0.04,
      clearcoat: 0.94,
      clearcoatRoughness: 0.12,
      sheen: 0.22,
      sheenColor: new THREE.Color(sheenHex),
      emissive: emissiveIntensity > 0 ? new THREE.Color('#ffffff') : new THREE.Color('#000000'),
      emissiveMap: emissiveIntensity > 0 ? maps.emissiveMap : null,
      emissiveIntensity,
    });
    applyChitinSubsurface(mat, sssHex, sssStrength);
    return mat;
  };

  const workerPalette = { gasterBase: '#622014', gasterBand: '#200804', gasterHi: '#963822', membrane: '#f2bc5a' };
  const queenPalette = { gasterBase: '#42130d', gasterBand: '#150503', gasterHi: '#742518', membrane: '#fad076' };
  const callowPalette = { gasterBase: '#c67d36', gasterBand: '#6e3d16', gasterHi: '#ebb066', membrane: '#fae09e' };

  const workerG0 = createGasterPBRMaps(workerPalette, 0.0);
  const workerG1 = createGasterPBRMaps(workerPalette, 0.5);
  const workerG2 = createGasterPBRMaps(workerPalette, 1.0);
  const queenG0 = createGasterPBRMaps(queenPalette, 0.0);
  const queenG1 = createGasterPBRMaps(queenPalette, 0.5);
  const queenG2 = createGasterPBRMaps(queenPalette, 1.0);
  const callowG0 = createGasterPBRMaps(callowPalette, 0.0);

  const eyeMat = new THREE.MeshPhysicalMaterial({
    map: ommatidia.map,
    normalMap: ommatidia.normalMap,
    normalScale: new THREE.Vector2(1.15, 1.15),
    roughnessMap: ommatidia.roughnessMap,
    roughness: 1.0,
    metalness: 0.14,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
  });

  const mandibleMat = new THREE.MeshPhysicalMaterial({
    color: '#2c0d07',
    normalMap: legField.normalMap,
    normalScale: new THREE.Vector2(0.35, 0.35),
    roughness: 0.28,
    metalness: 0.08,
    clearcoat: 0.72,
    clearcoatRoughness: 0.20,
  });

  const beardMat = new THREE.MeshStandardMaterial({
    color: '#c98648',
    roughness: 0.56,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });

  const setaMat = new THREE.MeshStandardMaterial({
    color: '#d89b62',
    roughness: 0.48,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });

  const wingScarMat = new THREE.MeshStandardMaterial({
    color: '#b88f74',
    roughness: 0.50,
  });

  cachedAssets = {
    mat: {
      workerHead: makeChitinMat(headField, '#8d2e1b', '#4d140c', '#c25132', 'head', '#f0aa78', '#d44816', 0.32),
      workerThorax: makeChitinMat(thoraxField, '#9c3822', '#52180e', '#cb5a36', 'thorax', '#f0aa78', '#dc501c', 0.34),
      workerLeg: makeChitinMat(legField, '#782b19', '#42140b', '#ac462c', 'leg', '#e4986a', '#e46224', 0.44),
      workerGaster: [
        makeGasterMat(workerG0, '#f2ab7a', '#b83c14', 0.28, 0.0),
        makeGasterMat(workerG1, '#f4ba82', '#d87624', 0.36, 0.48),
        makeGasterMat(workerG2, '#fae09e', '#f09e34', 0.46, 0.78),
      ],

      queenHead: makeChitinMat(headField, '#5e1c14', '#2e0b08', '#8a3224', 'head', '#d88c68', '#a83416', 0.26),
      queenThorax: makeChitinMat(thoraxField, '#732419', '#3a0e09', '#9f3b28', 'thorax', '#d88c68', '#b83c1a', 0.28),
      queenLeg: makeChitinMat(legField, '#551e14', '#2d0c08', '#7f3322', 'leg', '#ca7e5a', '#cc5022', 0.38),
      queenGaster: [
        makeGasterMat(queenG0, '#dca07a', '#962c12', 0.22, 0.0),
        makeGasterMat(queenG1, '#ebb882', '#c86820', 0.32, 0.42),
        makeGasterMat(queenG2, '#f8d288', '#ea922e', 0.42, 0.72),
      ],

      callowHead: makeChitinMat(headField, '#cf8a44', '#8e5420', '#eab06a', 'head', '#fae2b4', '#f2a844', 0.42),
      callowThorax: makeChitinMat(thoraxField, '#dc9a52', '#965d24', '#f2bf7c', 'thorax', '#fae2b4', '#f6b450', 0.44),
      callowLeg: makeChitinMat(legField, '#b27030', '#744418', '#d99854', 'leg', '#f2c886', '#f2ac4a', 0.50),
      callowGaster: [
        makeGasterMat(callowG0, '#fae2b4', '#eb9c3c', 0.44, 0.0),
        makeGasterMat(callowG0, '#fae2b4', '#eb9c3c', 0.44, 0.0),
        makeGasterMat(callowG0, '#fae2b4', '#eb9c3c', 0.44, 0.0),
      ],

      eye: eyeMat,
      mandible: mandibleMat,
      beard: beardMat,
      seta: setaMat,
      wingScar: wingScarMat,
    },
    propMaps: createPropMaps(),
  };

  return cachedAssets;
}
