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
        // Fine silky wavy longitudinal rugae/striae characteristic of Pogonomyrmex barbatus
        const warp =
          (valueNoise2(u * 10, v * 12, 11, 10, 12) - 0.5) * 0.11 +
          (valueNoise2(u * 22, v * 24, 29, 22, 24) - 0.5) * 0.03;
        const ridgeFreq = 76.0;
        const primary = Math.sin((v + warp) * Math.PI * 2 * ridgeFreq);
        const secondary = Math.sin((v + warp * 1.4) * Math.PI * 2 * 152.0) * 0.18;
        // Smoother glossy darker transition along anterior clypeal front margin (u > 0.86)
        const smoothLip = u > 0.86 ? Math.min(1, (u - 0.86) / 0.12) : 0;
        val = 0.5 + (primary * 0.22 + secondary * 0.06) * (1 - smoothLip * 0.72);

        // Delicate micro-punctures in rugal valleys
        if (primary < -0.58) {
          const p = hash2(Math.floor(x * 0.5), Math.floor(y * 0.5), 733);
          if (p > 0.91) {
            val -= 0.16;
            occ *= 0.84;
          }
        }
        // Subtle darker median frontal sulcus
        const sulcus = Math.exp(-Math.pow((v - 0.25) / 0.025, 2)) + Math.exp(-Math.pow((v - 0.75) / 0.025, 2));
        val -= sulcus * 0.09 * (1 - smoothLip);
        occ *= (1 - (0.5 - Math.min(0.5, val)) * 0.26) * (1 - smoothLip * 0.34);
      } else if (mode === 'thorax') {
        // Fine oblique/longitudinal pronotal & propodeal rugae with clean suture grooves
        const warp = (valueNoise2(u * 12, v * 12, 107, 12, 12) - 0.5) * 0.14;
        const phase = (u * 0.86 + Math.sin(v * Math.PI * 2) * 0.18 + warp) * Math.PI * 2 * 58.0;
        const primary = Math.sin(phase);
        const cross = (valueNoise2(u * 40, v * 40, 193, 40, 40) - 0.5) * 0.12;
        val = 0.5 + primary * 0.24 + cross;

        // Subtle suture darkening bands
        const s1 = Math.exp(-Math.pow((u - 0.34) / 0.022, 2));
        const s2 = Math.exp(-Math.pow((u - 0.68) / 0.020, 2));
        val -= (s1 * 0.24 + s2 * 0.22);
        occ = 1.0 - (s1 * 0.20 + s2 * 0.18) - Math.max(0, 0.5 - val) * 0.24;
      } else {
        // Legs & antennae: fine longitudinal micro-striae + setigerous pore dimples
        const stria = Math.sin(v * Math.PI * 2 * 48.0 + (valueNoise2(u * 12, v * 12, 317, 12, 12) - 0.5) * 0.8);
        const micro = (valueNoise2(u * 40, v * 40, 419, 40, 40) - 0.5) * 0.12;
        val = 0.5 + stria * 0.12 + micro;
        const p = hash2(Math.floor(x * 0.25), Math.floor(y * 0.25), 881);
        if (p > 0.965) {
          val -= 0.14;
          occ *= 0.86;
        }
        occ *= 1 - Math.max(0, 0.5 - val) * 0.18;
      }

      h[row + x] = clamp01(val);
      ao[row + x] = clamp01(occ);
    }
  }

  const normalMap = buildNormalFromHeight(h, size, size, mode === 'leg' ? 0.42 : mode === 'head' ? 0.62 : 0.58, mode !== 'head', true);
  const roughData = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    // Satin-matte striated head/thorax vs smoother amber-satin legs
    const r =
      mode === 'head'
        ? lerp(0.56, 0.34, h[i])
        : mode === 'thorax'
        ? lerp(0.58, 0.36, h[i])
        : lerp(0.42, 0.24, h[i]);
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

  // 5 imbricated tergite plates along u (broad glossy T1 matching P. barbatus photo)
  const plateStarts = [0.0, 0.55, 0.72, 0.84, 0.93];
  const plateEnds = [0.55, 0.72, 0.84, 0.93, 1.0];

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
        hData[row + x] = clamp01(0.55 + edgeStep * 0.28 * frontCrease + ret);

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

        const rough = clampByte(clamp01(0.16 + edgeMix * 0.10 + (1 - frontCrease) * 0.16 - ret * 0.25) * 255);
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
      const shade = 0.35 + dome * 0.65;
      aData[o] = clampByte(10 * shade);
      aData[o + 1] = clampByte(8 * shade);
      aData[o + 2] = clampByte(8 * shade);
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
 * Organic procedural PBR maps for food, brood, cotton pad, and wet halos.
 */
function createPropMaps() {
  const size = 512;

  // 1. Oat grain (512x512 fibrous golden-tan hull + dark ventral crease)
  const oatH = new Float32Array(size * size);
  const oatA = new Uint8Array(size * size * 4);
  const oatR = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const fiber = Math.sin(v * Math.PI * 2 * 44 + (valueNoise2(u * 10, v * 10, 12, 10, 10) - 0.5) * 2.4) * 0.13;
      const micro = (valueNoise2(u * 38, v * 26, 23, 38, 26) - 0.5) * 0.08;
      const mottle = (valueNoise2(u * 14, v * 10, 41, 14, 10) - 0.5) * 0.16;
      const crease = Math.exp(-Math.pow((v - 0.75) / 0.042, 2)); // ventral seam at theta = 3PI/2
      const tipDark = Math.pow(Math.max(0, 1 - u * 5.0), 2) * 0.35 + Math.pow(Math.max(0, (u - 0.85) * 6.5), 2) * 0.28;
      const h = clamp01(0.55 + fiber + micro + mottle - crease * 0.44);
      const idx = y * size + x;
      oatH[idx] = h;
      const shade = clamp01(1.0 - crease * 0.50 - tipDark + fiber * 0.62 + mottle * 0.52 + micro * 0.35);
      oatA[idx * 4] = clampByte(192 * shade);
      oatA[idx * 4 + 1] = clampByte(150 * shade);
      oatA[idx * 4 + 2] = clampByte(84 * shade);
      oatA[idx * 4 + 3] = 255;
      const rb = clampByte((0.68 + crease * 0.20 - fiber * 0.28) * 255);
      oatR[idx * 4] = rb; oatR[idx * 4 + 1] = rb; oatR[idx * 4 + 2] = rb; oatR[idx * 4 + 3] = 255;
    }
  }

  // 2. Millet seed (512x512 glossy cream-gold veined husk + dark basal hilum)
  const milH = new Float32Array(size * size);
  const milA = new Uint8Array(size * size * 4);
  const milR = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const vein = Math.sin(v * Math.PI * 2 * 22) * 0.045 + (valueNoise2(u * 14, v * 14, 88, 14, 14) - 0.5) * 0.09;
      const speck = (valueNoise2(u * 46, v * 46, 113, 46, 46) - 0.5) * 0.05;
      const hilum = Math.exp(-Math.pow(u / 0.10, 2));
      const idx = y * size + x;
      milH[idx] = clamp01(0.55 + vein + speck - hilum * 0.25);
      const rr = lerp(230, 72, hilum) + (vein + speck) * 45;
      const gg = lerp(190, 48, hilum) + (vein + speck) * 36;
      const bb = lerp(98, 26, hilum) + (vein + speck) * 20;
      milA[idx * 4] = clampByte(rr);
      milA[idx * 4 + 1] = clampByte(gg);
      milA[idx * 4 + 2] = clampByte(bb);
      milA[idx * 4 + 3] = 255;
      const rb = clampByte((0.26 + hilum * 0.50 - vein * 0.30) * 255);
      milR[idx * 4] = rb; milR[idx * 4 + 1] = rb; milR[idx * 4 + 2] = rb; milR[idx * 4 + 3] = 255;
    }
  }

  // 3. Protein insect morsel (512x512 segmented chestnut-russet chitinous tergite bands + fibrous cut-end tissue)
  const proH = new Float32Array(size * size);
  const proA = new Uint8Array(size * size * 4);
  const proR = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n1 = valueNoise2(u * 16, v * 16, 211, 16, 16) - 0.5;
      const n2 = (valueNoise2(u * 44, v * 22, 227, 44, 22) - 0.5) * 0.55;
      // Cut-end exposed tissue near u=0 and u=1; ringed exoskeleton across u=0.14..0.86
      const cutMask =
        clamp01((0.18 - u) / 0.14) + clamp01((u - 0.82) / 0.14);
      const cutClamped = Math.min(1, cutMask);
      const segWave = Math.sin(u * Math.PI * 2 * 5.0 + n1 * 0.45);
      const segGroove = Math.exp(-Math.pow((segWave + 1.0) * 2.2, 2));
      const stria = Math.sin(v * Math.PI * 2 * 28 + n1 * 3.0) * 0.08;
      const hShell = clamp01(0.62 + segWave * 0.18 - segGroove * 0.34 + n1 * 0.18 + stria);
      const hTissue = clamp01(0.45 + n1 * 0.44 + n2 * 0.35);
      const h = lerp(hShell, hTissue, cutClamped);
      const idx = y * size + x;
      proH[idx] = h;
      // Glossy chestnut-russet chitin shell vs paler fibrous inner flesh at cut ends
      const shellR = lerp(58, 134, clamp01(hShell - segGroove * 0.32));
      const shellG = lerp(24, 62, clamp01(hShell - segGroove * 0.32));
      const shellB = lerp(12, 28, clamp01(hShell - segGroove * 0.32));
      const tisR = lerp(96, 158, hTissue);
      const tisG = lerp(52, 92, hTissue);
      const tisB = lerp(34, 58, hTissue);
      proA[idx * 4] = clampByte(lerp(shellR, tisR, cutClamped));
      proA[idx * 4 + 1] = clampByte(lerp(shellG, tisG, cutClamped));
      proA[idx * 4 + 2] = clampByte(lerp(shellB, tisB, cutClamped));
      proA[idx * 4 + 3] = 255;
      const rb = clampByte(lerp(lerp(0.24, 0.56, segGroove), 0.72, cutClamped) * 255);
      proR[idx * 4] = rb; proR[idx * 4 + 1] = rb; proR[idx * 4 + 2] = rb; proR[idx * 4 + 3] = 255;
    }
  }

  // 4. Spoiled / moldy organic texture (256x256)
  const spSize = 256;
  const spA = new Uint8Array(spSize * spSize * 4);
  for (let y = 0; y < spSize; y++) {
    const v = y / spSize;
    for (let x = 0; x < spSize; x++) {
      const u = x / spSize;
      const m = valueNoise2(u * 12, v * 12, 541, 12, 12);
      const fuzz = valueNoise2(u * 36, v * 36, 569, 36, 36);
      const moldPatch = m > 0.58 ? (m - 0.58) / 0.42 : 0;
      const idx = (y * spSize + x) * 4;
      spA[idx] = clampByte(lerp(86, 152, moldPatch) + (fuzz - 0.5) * 32);
      spA[idx + 1] = clampByte(lerp(78, 154, moldPatch) + (fuzz - 0.5) * 30);
      spA[idx + 2] = clampByte(lerp(62, 134, moldPatch) + (fuzz - 0.5) * 28);
      spA[idx + 3] = 255;
    }
  }

  // 5. Annulated larva (512x512: 13 somites, milky-ivory translucent skin, fat-body granules, amber head tint & central gut shadow)
  const larH = new Float32Array(size * size);
  const larA = new Uint8Array(size * size * 4);
  const larR = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const ring = Math.sin(u * Math.PI * 2 * 13.0) * 0.5 + 0.5;
      const crease = Math.pow(1.0 - ring, 2.2);
      const headTint = u < 0.10 ? Math.pow(1.0 - u / 0.10, 1.6) : 0;
      // Subtle warm brownish-amber central gut shadow visible through translucent skin (u=0.42..0.76)
      const gutMask =
        Math.exp(-Math.pow((u - 0.59) / 0.145, 2)) *
        (Math.exp(-Math.pow((v - 0.25) / 0.18, 2)) * 0.58 + 0.42) *
        (1.0 - headTint);
      // Delicate snowy-white subcuticular fat-body granules
      const fbRaw = valueNoise2(u * 42, v * 32, 677, 42, 32);
      const fatBody = fbRaw > 0.60 ? (fbRaw - 0.60) / 0.40 : 0;
      const idx = y * size + x;
      larH[idx] = clamp01(0.30 + ring * 0.52 - crease * 0.16 + fatBody * 0.08);
      let rr = lerp(236, 178, gutMask * 0.50) - crease * 18 + fatBody * 8;
      let gg = lerp(226, 138, gutMask * 0.58) - crease * 20 + fatBody * 8;
      let bb = lerp(206, 96, gutMask * 0.64) - crease * 22 + fatBody * 9;
      // Slight amber-tinted sclerotized head capsule
      rr = lerp(rr, 224, headTint * 0.55);
      gg = lerp(gg, 186, headTint * 0.55);
      bb = lerp(bb, 132, headTint * 0.55);
      larA[idx * 4] = clampByte(rr);
      larA[idx * 4 + 1] = clampByte(gg);
      larA[idx * 4 + 2] = clampByte(bb);
      larA[idx * 4 + 3] = 255;
      const rb = clampByte(clamp01(0.28 + crease * 0.18 - fatBody * 0.04) * 255);
      larR[idx * 4] = rb; larR[idx * 4 + 1] = rb; larR[idx * 4 + 2] = rb; larR[idx * 4 + 3] = 255;
    }
  }

  // 6. Egg (256x256 opalescent pearly cream-ivory chorion, brighter translucent poles, warm soft yolk center)
  const eggSize = 256;
  const eggH = new Float32Array(eggSize * eggSize);
  const eggA = new Uint8Array(eggSize * eggSize * 4);
  const eggR = new Uint8Array(eggSize * eggSize * 4);
  for (let y = 0; y < eggSize; y++) {
    const v = y / eggSize;
    for (let x = 0; x < eggSize; x++) {
      const u = x / eggSize;
      const pole = Math.pow(Math.abs(u - 0.5) * 2.0, 1.8);
      const yolk = 1.0 - pole;
      const micro = (valueNoise2(u * 26, v * 26, 761, 26, 26) - 0.5) * 0.035;
      const idx = y * eggSize + x;
      eggH[idx] = clamp01(0.5 + micro);
      const rr = lerp(228, 244, pole) + micro * 16;
      const gg = lerp(208, 236, pole) + micro * 14;
      const bb = lerp(172, 218, pole) + micro * 12;
      eggA[idx * 4] = clampByte(rr);
      eggA[idx * 4 + 1] = clampByte(gg);
      eggA[idx * 4 + 2] = clampByte(bb);
      eggA[idx * 4 + 3] = 255;
      const rb = clampByte(clamp01(0.10 + yolk * 0.08 + micro * 0.4) * 255);
      eggR[idx * 4] = rb; eggR[idx * 4 + 1] = rb; eggR[idx * 4 + 2] = rb; eggR[idx * 4 + 3] = 255;
    }
  }

  // 7. Pupa waxy micro-cuticle (512x512 fine wax ridges + gentle intersegmental creases)
  const pupH = new Float32Array(size * size);
  const pupR = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const wax = Math.sin(u * Math.PI * 2 * 5.0) * 0.14;
      const micro = (valueNoise2(u * 48, v * 48, 829, 48, 48) - 0.5) * 0.12;
      const crease = Math.exp(-Math.pow(Math.sin(u * Math.PI * 5.0) * 3.8, 2));
      const h = clamp01(0.58 + wax + micro - crease * 0.28);
      const idx = y * size + x;
      pupH[idx] = h;
      const rb = clampByte(clamp01(0.28 + crease * 0.20 - micro * 0.20) * 255);
      pupR[idx * 4] = rb; pupR[idx * 4 + 1] = rb; pupR[idx * 4 + 2] = rb; pupR[idx * 4 + 3] = 255;
    }
  }

  // 8. Fibrous cotton pad (256x256 crisscrossing soft white fibers)
  const cotSize = 256;
  const cotH = new Float32Array(cotSize * cotSize);
  const cotA = new Uint8Array(cotSize * cotSize * 4);
  for (let y = 0; y < cotSize; y++) {
    const v = y / cotSize;
    for (let x = 0; x < cotSize; x++) {
      const u = x / cotSize;
      const w1 = Math.sin((u * 18 + v * 11 + valueNoise2(u * 8, v * 8, 701, 8, 8) * 1.8) * Math.PI * 2) * 0.5 + 0.5;
      const w2 = Math.sin((u * -13 + v * 21 + valueNoise2(u * 10, v * 10, 719, 10, 10) * 1.6) * Math.PI * 2) * 0.5 + 0.5;
      const fluff = valueNoise2(u * 26, v * 26, 733, 26, 26);
      const h = clamp01(w1 * 0.32 + w2 * 0.32 + fluff * 0.36);
      const idx = y * cotSize + x;
      cotH[idx] = h;
      const shade = 0.80 + h * 0.24;
      cotA[idx * 4] = clampByte(242 * shade);
      cotA[idx * 4 + 1] = clampByte(246 * shade);
      cotA[idx * 4 + 2] = clampByte(250 * shade);
      cotA[idx * 4 + 3] = 255;
    }
  }

  // 9. Ant bread dough bolus (256x256 warm creamy-tan masticated seed paste + fine bran flecks + damp sheen)
  const brSize = 256;
  const brH = new Float32Array(brSize * brSize);
  const brA = new Uint8Array(brSize * brSize * 4);
  const brR = new Uint8Array(brSize * brSize * 4);
  for (let y = 0; y < brSize; y++) {
    const v = y / brSize;
    for (let x = 0; x < brSize; x++) {
      const u = x / brSize;
      const knead = valueNoise2(u * 10, v * 10, 911, 10, 10);
      const crumb = valueNoise2(u * 26, v * 26, 929, 26, 26);
      const pore = valueNoise2(u * 44, v * 44, 947, 44, 44);
      const fleckNoise = valueNoise2(u * 42, v * 42, 971, 42, 42);
      const isBran = fleckNoise > 0.90;
      const isLightStarch = pore > 0.78 && !isBran;
      const h = clamp01(0.45 + knead * 0.24 + crumb * 0.18 - (pore < 0.24 ? 0.16 : 0) + (isBran ? 0.05 : 0));
      const idx = y * brSize + x;
      brH[idx] = h;
      let rr = lerp(196, 226, knead * 0.6 + crumb * 0.4);
      let gg = lerp(168, 206, knead * 0.6 + crumb * 0.4);
      let bb = lerp(118, 162, knead * 0.6 + crumb * 0.4);
      if (isBran) {
        rr = 148 + (crumb - 0.5) * 20;
        gg = 114 + (crumb - 0.5) * 16;
        bb = 72 + (crumb - 0.5) * 12;
      } else if (isLightStarch) {
        rr = Math.min(242, rr + 12);
        gg = Math.min(224, gg + 10);
        bb = Math.min(184, bb + 8);
      } else if (pore < 0.24) {
        rr *= 0.89;
        gg *= 0.87;
        bb *= 0.83;
      }
      brA[idx * 4] = clampByte(rr);
      brA[idx * 4 + 1] = clampByte(gg);
      brA[idx * 4 + 2] = clampByte(bb);
      brA[idx * 4 + 3] = 255;
      const rough = isBran ? 0.64 : clamp01(0.40 + (1.0 - knead) * 0.15 + (pore < 0.24 ? 0.12 : 0) + (crumb - 0.5) * 0.08);
      const rb = clampByte(rough * 255);
      brR[idx * 4] = rb; brR[idx * 4 + 1] = rb; brR[idx * 4 + 2] = rb; brR[idx * 4 + 3] = 255;
    }
  }

  // 10. Seed chaff husk (256x256 dry papery pale straw-parchment with longitudinal veins)
  const chSize = 256;
  const chH = new Float32Array(chSize * chSize);
  const chA = new Uint8Array(chSize * chSize * 4);
  const chR = new Uint8Array(chSize * chSize * 4);
  for (let y = 0; y < chSize; y++) {
    const v = y / chSize;
    for (let x = 0; x < chSize; x++) {
      const u = x / chSize;
      const warp = (valueNoise2(u * 8, v * 8, 991, 8, 8) - 0.5) * 0.9;
      const vein = Math.sin((v * 22 + warp * 0.7) * Math.PI * 2) * 0.5 + 0.5;
      const fineFiber = (valueNoise2(u * 14, v * 46, 1009, 14, 46) - 0.5) * 0.12;
      const dryMottle = (valueNoise2(u * 12, v * 12, 1021, 12, 12) - 0.5) * 0.14;
      const edgeFade = Math.sin(u * Math.PI);
      const h = clamp01(0.45 + vein * 0.18 + fineFiber + dryMottle * 0.3);
      const idx = y * chSize + x;
      chH[idx] = h;
      const tCol = clamp01(vein * 0.38 + dryMottle * 0.5 + 0.28);
      const tipTone = 0.84 + edgeFade * 0.18;
      chA[idx * 4] = clampByte(lerp(181, 224, tCol) * tipTone);
      chA[idx * 4 + 1] = clampByte(lerp(159, 208, tCol) * tipTone);
      chA[idx * 4 + 2] = clampByte(lerp(118, 174, tCol) * tipTone);
      chA[idx * 4 + 3] = 255;
      const rb = clampByte(clamp01(0.84 + (1.0 - vein) * 0.10 + fineFiber * 0.12) * 255);
      chR[idx * 4] = rb; chR[idx * 4 + 1] = rb; chR[idx * 4 + 2] = rb; chR[idx * 4 + 3] = 255;
    }
  }

  // 11. Smooth radial Gaussian wet halo alpha map (128x128)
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
      normalMap: buildNormalFromHeight(oatH, size, size, 0.90, false, true),
      roughnessMap: makeDataTex(oatR, size, size, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    },
    milletMaps: {
      map: makeDataTex(milA, size, size, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
      normalMap: buildNormalFromHeight(milH, size, size, 0.68, false, true),
      roughnessMap: makeDataTex(milR, size, size, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    },
    proteinMaps: {
      map: makeDataTex(proA, size, size, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
      normalMap: buildNormalFromHeight(proH, size, size, 1.25, false, true),
      roughnessMap: makeDataTex(proR, size, size, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    },
    spoiledMaps: {
      map: makeDataTex(spA, spSize, spSize, true),
    },
    eggMaps: {
      map: makeDataTex(eggA, eggSize, eggSize, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
      normalMap: buildNormalFromHeight(eggH, eggSize, eggSize, 0.25, false, true),
      roughnessMap: makeDataTex(eggR, eggSize, eggSize, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    },
    larvaMaps: {
      map: makeDataTex(larA, size, size, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
      normalMap: buildNormalFromHeight(larH, size, size, 0.92, false, true),
      roughnessMap: makeDataTex(larR, size, size, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    },
    pupaMaps: {
      normalMap: buildNormalFromHeight(pupH, size, size, 0.52, false, true),
      roughnessMap: makeDataTex(pupR, size, size, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
    },
    cottonMaps: {
      map: makeDataTex(cotA, cotSize, cotSize, true),
      normalMap: buildNormalFromHeight(cotH, cotSize, cotSize, 0.90, true, true),
    },
    breadMaps: {
      map: makeDataTex(brA, brSize, brSize, true),
      normalMap: buildNormalFromHeight(brH, brSize, brSize, 1.05, true, true),
      roughnessMap: makeDataTex(brR, brSize, brSize, false),
    },
    chaffMaps: {
      map: makeDataTex(chA, chSize, chSize, true, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
      normalMap: buildNormalFromHeight(chH, chSize, chSize, 0.52, false, true),
      roughnessMap: makeDataTex(chR, chSize, chSize, false, THREE.ClampToEdgeWrapping, THREE.RepeatWrapping),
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
    const nScale = mode === 'head' ? 0.55 : mode === 'thorax' ? 0.50 : 0.42;
    const mat = new THREE.MeshPhysicalMaterial({
      map: buildRugoseAlbedoMap(field, baseHex, darkHex, hiHex, mode),
      normalMap: field.normalMap,
      normalScale: new THREE.Vector2(nScale, nScale),
      roughnessMap: field.roughnessMap,
      roughness: 1.0,
      metalness: 0.03,
      clearcoat: mode === 'leg' ? 0.62 : 0.36,
      clearcoatRoughness: mode === 'leg' ? 0.22 : 0.32,
      sheen: 0.10,
      sheenColor: new THREE.Color(sheenHex),
    });
    applyChitinSubsurface(mat, sssHex, sssStrength);
    return mat;
  };

  const makeGasterMat = (maps, sheenHex, sssHex, sssStrength, emissiveIntensity = 0) => {
    const mat = new THREE.MeshPhysicalMaterial({
      map: maps.map,
      normalMap: maps.normalMap,
      normalScale: new THREE.Vector2(0.75, 0.75),
      roughnessMap: maps.roughnessMap,
      roughness: 1.0,
      metalness: 0.04,
      clearcoat: 0.92,
      clearcoatRoughness: 0.12,
      sheen: 0.10,
      sheenColor: new THREE.Color(sheenHex),
      emissive: emissiveIntensity > 0 ? new THREE.Color('#ffffff') : new THREE.Color('#000000'),
      emissiveMap: emissiveIntensity > 0 ? maps.emissiveMap : null,
      emissiveIntensity,
    });
    applyChitinSubsurface(mat, sssHex, sssStrength);
    return mat;
  };

  const workerPalette = { gasterBase: '#a84214', gasterBand: '#561b06', gasterHi: '#d06224', membrane: '#f0b858' };
  const queenPalette = { gasterBase: '#b64a16', gasterBand: '#642208', gasterHi: '#dc6e2c', membrane: '#f6c86e' };
  const callowPalette = { gasterBase: '#cf883a', gasterBand: '#7a4416', gasterHi: '#eaae64', membrane: '#f6da92' };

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
    normalScale: new THREE.Vector2(1.0, 1.0),
    roughnessMap: ommatidia.roughnessMap,
    roughness: 1.0,
    metalness: 0.04,
    clearcoat: 0.92,
    clearcoatRoughness: 0.05,
  });

  const mandibleMat = new THREE.MeshPhysicalMaterial({
    color: '#220c05',
    normalMap: legField.normalMap,
    normalScale: new THREE.Vector2(0.35, 0.35),
    roughness: 0.24,
    metalness: 0.08,
    clearcoat: 0.78,
    clearcoatRoughness: 0.18,
  });

  const clypealRimMat = new THREE.MeshPhysicalMaterial({
    color: '#321409',
    roughness: 0.30,
    metalness: 0.05,
    clearcoat: 0.55,
    clearcoatRoughness: 0.22,
  });

  const palpMat = new THREE.MeshStandardMaterial({
    color: '#a87634',
    roughness: 0.52,
    metalness: 0.0,
  });

  const beardMat = new THREE.MeshStandardMaterial({
    color: '#dbb682',
    emissive: '#2c1e0c',
    emissiveIntensity: 0.06,
    roughness: 0.44,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });

  const setaMat = new THREE.MeshStandardMaterial({
    color: '#e8cda4',
    emissive: '#342410',
    emissiveIntensity: 0.06,
    roughness: 0.40,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });

  const wingScarMat = new THREE.MeshStandardMaterial({
    color: '#200c05',
    roughness: 0.48,
    metalness: 0.04,
  });

  const tegulaMat = new THREE.MeshPhysicalMaterial({
    color: '#a85a24',
    roughness: 0.32,
    metalness: 0.03,
    clearcoat: 0.55,
    clearcoatRoughness: 0.22,
  });

  cachedAssets = {
    mat: {
      workerHead: makeChitinMat(headField, '#ba4f1a', '#863510', '#d86e2e', 'head', '#f0c49c', '#de5e1a', 0.24),
      workerThorax: makeChitinMat(thoraxField, '#c2561d', '#8c3811', '#de7634', 'thorax', '#f0c49c', '#e4621c', 0.26),
      workerLeg: makeChitinMat(legField, '#b44e1c', '#742e0e', '#d67436', 'leg', '#ecba8e', '#ea7222', 0.32),
      workerGaster: [
        makeGasterMat(workerG0, '#f0c49c', '#cc5014', 0.20, 0.0),
        makeGasterMat(workerG1, '#f2c68e', '#dc7822', 0.26, 0.40),
        makeGasterMat(workerG2, '#f6d892', '#ea9a30', 0.34, 0.64),
      ],

      queenHead: makeChitinMat(headField, '#c85c20', '#923c12', '#e67e38', 'head', '#f4cca2', '#e6681e', 0.26),
      queenThorax: makeChitinMat(thoraxField, '#ce6224', '#964014', '#ea843e', 'thorax', '#f4cca2', '#e86a20', 0.26),
      queenLeg: makeChitinMat(legField, '#c05820', '#803410', '#e0803e', 'leg', '#f0c094', '#ee7826', 0.34),
      queenGaster: [
        makeGasterMat(queenG0, '#f2ca9e', '#d25618', 0.22, 0.0),
        makeGasterMat(queenG1, '#f4ca92', '#e07c26', 0.28, 0.38),
        makeGasterMat(queenG2, '#f8dc98', '#ee9c34', 0.36, 0.62),
      ],

      callowHead: makeChitinMat(headField, '#d9954c', '#965c22', '#f0b670', 'head', '#fce5ba', '#f2ac48', 0.42),
      callowThorax: makeChitinMat(thoraxField, '#e3a258', '#9e6426', '#f5c482', 'thorax', '#fce5ba', '#f6b450', 0.44),
      callowLeg: makeChitinMat(legField, '#c47e38', '#824d1a', '#e4a45e', 'leg', '#f4cd8c', '#f2ae4c', 0.50),
      callowGaster: [
        makeGasterMat(callowG0, '#fce5ba', '#eb9e3e', 0.44, 0.0),
        makeGasterMat(callowG0, '#fce5ba', '#eb9e3e', 0.44, 0.0),
        makeGasterMat(callowG0, '#fce5ba', '#eb9e3e', 0.44, 0.0),
      ],

      eye: eyeMat,
      mandible: mandibleMat,
      clypealRim: clypealRimMat,
      palp: palpMat,
      beard: beardMat,
      seta: setaMat,
      wingScar: wingScarMat,
      tegula: tegulaMat,
    },
    propMaps: createPropMaps(),
  };

  return cachedAssets;
}
