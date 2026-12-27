import * as THREE from './vendor/three.module.js';
import { createAntRig } from './ant-3d.js';
import { getFoodDimensionsMM, FOOD_REST_OFFSET_MM } from './food-visuals.js';
import { getMacroPropAssets, createBorosilicateWaterDish } from './macro-props.js';
import { getSoilMicroTextures, applySoilMicroDetail, SoilDetritusLayer } from './soil-detail.js';
import { TunnelWallMesh } from './tunnel-mesh.js';
import { MacroCameraPipeline } from './camera-optics.js';

const WORLD_W = 320;
const WORLD_H = 210;
const HALF_W = WORLD_W * 0.5;
const HALF_H = WORLD_H * 0.5;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function hash2(x, y, seed = 7) {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Richer procedural study/studio HDR environment with overhead LED bar + soft halo,
 * 4-pane mullioned daylight window, warm desk-lamp rim bounce, and walnut desk bounce.
 */
function createProceduralRoomEnv(renderer) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color('#221c17');

  // Subtle dark study room enclosing walls
  const roomBox = new THREE.Mesh(
    new THREE.BoxGeometry(36, 26, 32),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.08, 0.068, 0.058), side: THREE.BackSide })
  );
  envScene.add(roomBox);

  // Diffused overhead LED light bar + wider soft halo
  const topHalo = new THREE.Mesh(
    new THREE.PlaneGeometry(22, 11),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.85, 0.78, 0.68), side: THREE.DoubleSide })
  );
  topHalo.position.set(0, 11.2, 4);
  topHalo.rotation.x = Math.PI * 0.5;
  envScene.add(topHalo);

  const topPanel = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 3.2),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(3.4, 3.15, 2.75), side: THREE.DoubleSide })
  );
  topPanel.position.set(0, 10.6, 5.2);
  topPanel.rotation.x = Math.PI * 0.5;
  envScene.add(topPanel);

  // 4-pane mullioned cool daylight window on left (gives crisp multi-pane reflections in eyes & chitin)
  const winGroup = new THREE.Group();
  winGroup.position.set(-14.5, 2.8, 6.5);
  winGroup.rotation.y = Math.PI * 0.36;
  const paneMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(1.9, 2.15, 2.55), side: THREE.DoubleSide });
  for (const px of [-2.4, 2.4]) {
    for (const py of [-2.1, 2.1]) {
      const pane = new THREE.Mesh(new THREE.PlaneGeometry(3.8, 3.3), paneMat);
      pane.position.set(px, py, 0);
      winGroup.add(pane);
    }
  }
  envScene.add(winGroup);

  // Wide soft warm upper-right bounce panel (replaces small hot sphere to prevent pinpoint glare)
  const rimPanel = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 6),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(1.4, 1.05, 0.72), side: THREE.DoubleSide })
  );
  rimPanel.position.set(15, 7, 7);
  rimPanel.lookAt(0, 0, 0);
  envScene.add(rimPanel);

  // Warm walnut desk bounce below
  const desk = new THREE.Mesh(
    new THREE.PlaneGeometry(32, 30),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.42, 0.28, 0.17), side: THREE.DoubleSide })
  );
  desk.position.set(0, -11, 2);
  desk.rotation.x = -Math.PI * 0.5;
  envScene.add(desk);

  const target = pmrem.fromScene(envScene, 0.035);
  pmrem.dispose();
  return target.texture;
}

/**
 * Generates whisper-subtle optical front-glass roughness + normal imperfections (1024x1024):
 * clean 0.03 base glass, sparse hairline micro-scratches, tiny dust motes, and subtle
 * lower-zone humid micro-condensation catching glancing lamp highlights.
 */
function createGlassImperfectionMaps() {
  const size = 1024;
  const rCanvas = document.createElement('canvas');
  rCanvas.width = size;
  rCanvas.height = size;
  const rCtx = rCanvas.getContext('2d');
  rCtx.fillStyle = 'rgb(42,42,42)'; // ~0.16 soft base roughness to avoid pinpoint lamp orbs
  rCtx.fillRect(0, 0, size, size);

  const nCanvas = document.createElement('canvas');
  nCanvas.width = size;
  nCanvas.height = size;
  const nCtx = nCanvas.getContext('2d');
  nCtx.fillStyle = 'rgb(128,128,255)';
  nCtx.fillRect(0, 0, size, size);

  // Sparse faint hairline micro-scratches
  rCtx.strokeStyle = 'rgba(72,72,72,0.38)';
  for (let i = 0; i < 24; i++) {
    const x0 = hash2(i, 1, 901) * size;
    const y0 = hash2(i, 2, 901) * size;
    const ang = hash2(i, 3, 901) * Math.PI * 2;
    const len = 18 + hash2(i, 4, 901) * 76;
    rCtx.lineWidth = 0.6 + hash2(i, 5, 901) * 0.6;
    rCtx.beginPath();
    rCtx.moveTo(x0, y0);
    rCtx.lineTo(x0 + Math.cos(ang) * len, y0 + Math.sin(ang) * len);
    rCtx.stroke();
  }

  // Tiny sparse floating dust motes adhering outside glass
  for (let i = 0; i < 190; i++) {
    const x = hash2(i, 1, 1423) * size;
    const y = hash2(i, 2, 1423) * size;
    const rad = 0.5 + hash2(i, 3, 1423) * 1.1;
    rCtx.fillStyle = 'rgba(130,130,130,0.42)';
    rCtx.beginPath();
    rCtx.arc(x, y, rad, 0, Math.PI * 2);
    rCtx.fill();
  }

  // Whisper-subtle lower-zone humid micro-condensation near deep chambers
  for (let i = 0; i < 220; i++) {
    const u = hash2(i, 1, 2719);
    const v = 0.62 + hash2(i, 2, 2719) * 0.36;
    const x = u * size;
    const y = v * size;
    const rad = 1.0 + hash2(i, 3, 2719) * 2.4;
    const grad = rCtx.createRadialGradient(x, y, 0, x, y, rad);
    grad.addColorStop(0, 'rgba(34,34,34,0.28)');
    grad.addColorStop(0.7, 'rgba(56,56,56,0.18)');
    grad.addColorStop(1, 'rgba(42,42,42,0.0)');
    rCtx.fillStyle = grad;
    rCtx.beginPath();
    rCtx.arc(x, y, rad, 0, Math.PI * 2);
    rCtx.fill();

    // Very soft refractive dome normal hint
    const nGrad = nCtx.createRadialGradient(x - rad * 0.25, y - rad * 0.25, 0, x, y, rad);
    nGrad.addColorStop(0, 'rgba(116,116,255,0.45)');
    nGrad.addColorStop(0.6, 'rgba(140,140,255,0.22)');
    nGrad.addColorStop(1, 'rgba(128,128,255,0.0)');
    nCtx.fillStyle = nGrad;
    nCtx.beginPath();
    nCtx.arc(x, y, rad, 0, Math.PI * 2);
    nCtx.fill();
  }

  const rTex = new THREE.CanvasTexture(rCanvas);
  rTex.colorSpace = THREE.NoColorSpace;
  rTex.generateMipmaps = true;
  const nTex = new THREE.CanvasTexture(nCanvas);
  nTex.colorSpace = THREE.NoColorSpace;
  nTex.generateMipmaps = true;
  return { roughnessMap: rTex, normalMap: nTex };
}

function createTopSandTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#c8a36e';
  ctx.fillRect(0, 0, 512, 128);
  for (let i = 0; i < 11000; i++) {
    const u = hash2(i, 1, 313) * 512;
    const v = hash2(i, 2, 313) * 128;
    const shade = (i % 19) - 9;
    ctx.fillStyle = `rgb(${200 + shade * 2.2}, ${163 + shade * 1.9}, ${110 + shade * 1.6})`;
    ctx.fillRect(u, v, 1.5, 1.5);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(12, 0.8);
  return tex;
}

function createSkyCanvas() {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 256;
  return c;
}

/**
 * Full hybrid Three.js r188 3D macro formicarium scene with:
 * - Chunked Marching Squares 3D carved tunnel walls & triplanar micro-grain sand crystal shaders
 * - Instanced 3D mineral detritus (surface granules, floor crumbs, protruding wall cobbles)
 * - Sculpted clearcoat PBR articulated ants with zoom-adaptive LOD
 * - Sculpted food, brood & rounded fire-polished borosilicate glass water dish
 * - Texel-snapped zoom-tracking PCF shadow frustum & HDR macro camera optics pipeline
 */
export class FormicariumScene {
  constructor(canvas, terrainMaps, options = {}) {
    this.canvas = canvas;
    this.terrainMaps = terrainMaps;
    this._lastMapVersion = -1;
    this._lastDetritusRebuildAt = 0;

    const pixelRatio =
      Number.isFinite(options.pixelRatio) && options.pixelRatio > 0
        ? options.pixelRatio
        : Math.min(2, window.devicePixelRatio || 1);
    const shadowMapSize = Number.isFinite(options.shadowMapSize)
      ? Math.max(0, Math.round(options.shadowMapSize))
      : 2048;
    const samples = Number.isFinite(options.samples) ? options.samples : 4;
    this._disableGrain = Boolean(options.disableGrain);
    this._shadowMapSize = shadowMapSize;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = shadowMapSize > 0;
    this.renderer.shadowMap.type = THREE.PCFShadowMap; // r188: PCFSoftShadowMap removed
    this.renderer.setPixelRatio(pixelRatio);

    const maxAniso = Math.min(8, this.renderer.capabilities.getMaxAnisotropy?.() || 4);
    this._soilMicro = getSoilMicroTextures(maxAniso);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#14100d');
    this.envMap = createProceduralRoomEnv(this.renderer);
    this.scene.environment = this.envMap;

    // Camera (fitted precisely to 320 x 210 mm viewport at zoom = 1.0)
    this.fov = 26;
    this.camera = new THREE.PerspectiveCamera(this.fov, WORLD_W / WORLD_H, 5, 1800);
    this.aspect = WORLD_W / WORLD_H;

    this.zoom = 1.0;
    this.panX = 0;
    this.panY = 0;
    this.tiltX = 0;
    this.tiltY = 0;
    this.hoverTiltX = 0;
    this.hoverTiltY = 0;
    this._camState = { zoom: 1.0, panX: 0, panY: 0, tiltX: 0, tiltY: 0 };

    // Lights + dynamic zoom-tracking shadow target
    this.hemiLight = new THREE.HemisphereLight('#f2efe8', '#6b4d32', 0.85);
    this.scene.add(this.hemiLight);

    this._keyOffset = new THREE.Vector3(-55, 190, 145);
    this.keyLight = new THREE.DirectionalLight('#fff5e4', 2.25);
    this.keyLight.position.copy(this._keyOffset);
    this.keyLight.castShadow = shadowMapSize > 0;
    if (shadowMapSize > 0) {
      this.keyLight.shadow.mapSize.set(shadowMapSize, shadowMapSize);
    }
    this.keyLight.shadow.radius = 1.8;
    this.keyLight.shadow.camera.left = -175;
    this.keyLight.shadow.camera.right = 175;
    this.keyLight.shadow.camera.top = 120;
    this.keyLight.shadow.camera.bottom = -120;
    this.keyLight.shadow.camera.near = 20;
    this.keyLight.shadow.camera.far = 420;
    this.keyLight.shadow.bias = -0.0004;
    this.keyLight.shadow.normalBias = 0.08;
    this.scene.add(this.keyLight);
    this.scene.add(this.keyLight.target);

    this.fillLight = new THREE.DirectionalLight('#e8edf2', 0.88);
    this.fillLight.position.set(110, 65, 95);
    this.scene.add(this.fillLight);

    // 1. Dynamic Diurnal Sky Backdrop behind the formicarium glass
    this._skyCanvas = createSkyCanvas();
    this._skyCtx = this._skyCanvas.getContext('2d');
    this._skyTex = new THREE.CanvasTexture(this._skyCanvas);
    this._skyTex.colorSpace = THREE.SRGBColorSpace;
    this._skyLastKey = '';
    const skyMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(420, 96),
      new THREE.MeshBasicMaterial({ map: this._skyTex, depthWrite: false })
    );
    skyMesh.position.set(0, 74, -20);
    this.scene.add(skyMesh);

    // 2. Synchronized PBR Soil Textures + Triplanar World-Space Micro-Grain Detail
    const makeTex = (canvas, isColor) => {
      const t = new THREE.CanvasTexture(canvas);
      t.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.generateMipmaps = true;
      t.anisotropy = maxAniso;
      return t;
    };
    this.frontAlbedoTex = makeTex(terrainMaps.frontAlbedoCanvas, true);
    this.frontNormalTex = makeTex(terrainMaps.frontNormalCanvas, false);
    this.frontRoughnessTex = makeTex(terrainMaps.frontRoughnessCanvas, false);
    this.backAlbedoTex = makeTex(terrainMaps.backAlbedoCanvas, true);
    this.backNormalTex = makeTex(terrainMaps.backNormalCanvas, false);

    const planeGeo = new THREE.PlaneGeometry(WORLD_W, WORLD_H);

    // Back recessed cavity wall (Z = -5.6)
    const backMat = applySoilMicroDetail(
      new THREE.MeshStandardMaterial({
        map: this.backAlbedoTex,
        normalMap: this.backNormalTex,
        normalScale: new THREE.Vector2(0.45, 0.45),
        transparent: true,
        alphaTest: 0.05,
        roughness: 0.96,
        metalness: 0.0,
      }),
      { microTextures: this._soilMicro, tileScale: 1 / 16, detailStrength: 0.50, normalStrength: 0.48, sparkleStrength: 0.30, cacheTag: 'back_wall' }
    );
    const backWall = new THREE.Mesh(planeGeo, backMat);
    backWall.position.set(0, 0, -5.6);
    backWall.receiveShadow = true;
    this.scene.add(backWall);

    // True 3D carved Marching Squares tunnel walls (replaces flat stacked depth slices!)
    this.tunnelMesh = new TunnelWallMesh(terrainMaps, this._soilMicro);
    this.scene.add(this.tunnelMesh.group);

    // Front solid soil slab (Z = +5.4) with carved cutout depth shadow material
    const frontMat = applySoilMicroDetail(
      new THREE.MeshStandardMaterial({
        map: this.frontAlbedoTex,
        normalMap: this.frontNormalTex,
        normalScale: new THREE.Vector2(0.75, 0.75),
        roughnessMap: this.frontRoughnessTex,
        roughness: 1.0,
        metalness: 0.0,
        alphaTest: 0.45,
      }),
      { microTextures: this._soilMicro, tileScale: 1 / 16, detailStrength: 0.58, normalStrength: 0.54, sparkleStrength: 0.44, cacheTag: 'front_slab' }
    );
    this.frontSlab = new THREE.Mesh(planeGeo, frontMat);
    this.frontSlab.position.set(0, 0, 5.4);
    this.frontSlab.castShadow = true;
    this.frontSlab.receiveShadow = true;
    this.frontSlab.customDepthMaterial = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      map: this.frontAlbedoTex,
      alphaTest: 0.5,
    });
    this.scene.add(this.frontSlab);

    // 3. Contoured 3D Top Sand Surface Floor Ribbon (10 depth segments with granular undulation)
    this._topSandGeo = new THREE.PlaneGeometry(WORLD_W, 11.4, WORLD_W, 10);
    this._topSandGeo.rotateX(-Math.PI * 0.5);
    this._topSandMat = applySoilMicroDetail(
      new THREE.MeshStandardMaterial({
        map: createTopSandTexture(),
        roughness: 0.94,
        metalness: 0.0,
      }),
      { microTextures: this._soilMicro, tileScale: 1 / 14, detailStrength: 0.52, normalStrength: 0.50, sparkleStrength: 0.46, cacheTag: 'top_sand' }
    );
    this._topSandMesh = new THREE.Mesh(this._topSandGeo, this._topSandMat);
    this._topSandMesh.position.set(0, 0, -0.1);
    this._topSandMesh.receiveShadow = true;
    this.scene.add(this._topSandMesh);
    this.updateTopSandSurface();

    // Instanced 3D mineral detritus (surface granules, tunnel floor crumbs, embedded cobbles)
    this.detritusLayer = new SoilDetritusLayer(this._soilMicro);
    this.scene.add(this.detritusLayer.group);

    // 4. Optical Front Glass Pane with subtle dust/scratch/condensation imperfections & Acrylic Edge Bevels
    this._glassMaps = createGlassImperfectionMaps();
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: '#eaf4f8',
      roughnessMap: this._glassMaps.roughnessMap,
      normalMap: this._glassMaps.normalMap,
      normalScale: new THREE.Vector2(0.08, 0.08),
      transparent: true,
      opacity: 0.042,
      roughness: 1.0,
      metalness: 0.0,
      clearcoat: 0.0,
      specularIntensity: 0.25,
      envMapIntensity: 0.45,
      depthWrite: false,
    });
    const frontGlass = new THREE.Mesh(new THREE.PlaneGeometry(WORLD_W, WORLD_H), glassMat);
    frontGlass.position.set(0, 0, 6.0);
    frontGlass.renderOrder = 20;
    this.scene.add(frontGlass);

    const backGlassMat = new THREE.MeshPhysicalMaterial({
      color: '#eaf4f8',
      transparent: true,
      opacity: 0.025,
      roughness: 0.22,
      metalness: 0.0,
      clearcoat: 0.15,
      clearcoatRoughness: 0.18,
      depthWrite: false,
    });
    const backGlass = new THREE.Mesh(new THREE.PlaneGeometry(WORLD_W, WORLD_H), backGlassMat);
    backGlass.position.set(0, 0, -5.75);
    this.scene.add(backGlass);

    const railMat = new THREE.MeshPhysicalMaterial({
      color: '#bcd4dc',
      transparent: true,
      opacity: 0.24,
      roughness: 0.12,
      clearcoat: 0.9,
      depthWrite: false,
    });
    const sideRailGeo = new THREE.BoxGeometry(1.1, WORLD_H, 12.2);
    const leftRail = new THREE.Mesh(sideRailGeo, railMat);
    leftRail.position.set(-HALF_W - 0.5, 0, 0);
    const rightRail = new THREE.Mesh(sideRailGeo, railMat);
    rightRail.position.set(HALF_W + 0.5, 0, 0);
    const botRail = new THREE.Mesh(new THREE.BoxGeometry(WORLD_W + 2, 1.2, 12.2), railMat);
    botRail.position.set(0, -HALF_H - 0.5, 0);
    this.scene.add(leftRail, rightRail, botRail);

    // 5. Rounded Fire-Polished 3D Borosilicate Glass Water Dish
    this.waterDishObj = createBorosilicateWaterDish();
    this.scene.add(this.waterDishObj.group);

    // 6. Entity Pools (living ants, corpses, sculpted food & brood)
    this.entityRoot = new THREE.Group();
    this.scene.add(this.entityRoot);
    this.antRigs = new Map();
    this.corpseRigs = new Map();
    this.foodMeshes = new Map();
    this.broodMeshes = new Map();
    this._hasSyncedFood = false;
    this._carriedFoodAntIds = new Set();
    this._carriedFoodDimsByAntId = new Map();
    this._antStateById = new Map();
    this._tmpCarryPos = new THREE.Vector3();
    this._tmpCarryQuat = new THREE.Quaternion();
    this._tmpRestPos = new THREE.Vector3();
    this._tmpRestQuat = new THREE.Quaternion();
    this._tmpRestEuler = new THREE.Euler();
    this._props = getMacroPropAssets();
    this._initFxMaterials();

    // 7. 3D Drop Reticle (vertical guide + water-dish refill ring)
    this._buildReticle();

    // 8. 3D Dynamic Particles (falling food/splash beads) & Glass Tap Ripples
    this.fxGroup = new THREE.Group();
    this.scene.add(this.fxGroup);
    this._particles = [];
    this._ripples = [];

    // 9. HDR Macro Camera Optics Post-Process Pipeline
    this.optics = new MacroCameraPipeline(this.renderer, { samples });

    // Raycasting plane at Z = 0
    this._raycaster = new THREE.Raycaster();
    this._zPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    this._ndc = new THREE.Vector2();
    this._hit = new THREE.Vector3();
    this._grainAmount = 0.006;
  }

  _initFxMaterials() {
    this._fxGeo = {
      sphereLow: new THREE.SphereGeometry(1, 10, 8),
    };
    this._fxMat = {
      dust: new THREE.MeshBasicMaterial({ color: '#d6ba8b', transparent: true, opacity: 0.72 }),
      splash: new THREE.MeshBasicMaterial({ color: '#b4e0fa', transparent: true, opacity: 0.82 }),
      seedParticle: new THREE.MeshStandardMaterial({ color: '#e0bc72', roughness: 0.6 }),
      proteinParticle: new THREE.MeshStandardMaterial({ color: '#a85334', roughness: 0.5 }),
      honeyParticle: new THREE.MeshBasicMaterial({ color: '#f5b434' }),
    };
  }

  _buildReticle() {
    this._reticleLineMat = new THREE.LineDashedMaterial({
      color: 0xf4d286,
      dashSize: 3,
      gapSize: 3,
      transparent: true,
      opacity: 0.78,
    });
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 105, 1.5),
      new THREE.Vector3(0, 52, 1.5),
    ]);
    this._reticleLine = new THREE.Line(lineGeo, this._reticleLineMat);
    this._reticleLine.computeLineDistances();
    this._reticleLine.visible = false;
    this.scene.add(this._reticleLine);

    this._reticleArc = new THREE.Mesh(
      new THREE.RingGeometry(8.2, 9.1, 24, 1, 0, Math.PI),
      new THREE.MeshBasicMaterial({ color: '#78c6f8', transparent: true, opacity: 0.82, side: THREE.DoubleSide })
    );
    this._reticleArc.visible = false;
    this.scene.add(this._reticleArc);
  }

  syncTerrainTextures(dirtyRange = null) {
    if (this._lastMapVersion !== this.terrainMaps.version) {
      this._lastMapVersion = this.terrainMaps.version;
      this.frontAlbedoTex.needsUpdate = true;
      this.frontNormalTex.needsUpdate = true;
      this.frontRoughnessTex.needsUpdate = true;
      this.backAlbedoTex.needsUpdate = true;
      this.backNormalTex.needsUpdate = true;
      this.updateTopSandSurface(dirtyRange);

      if (dirtyRange) {
        this.tunnelMesh.updateDirtyRange(dirtyRange);
        const now = performance.now();
        if (now - this._lastDetritusRebuildAt > 650) {
          this.detritusLayer.rebuild(this.terrainMaps);
          this._lastDetritusRebuildAt = now;
        }
      } else {
        this.tunnelMesh.rebuildAll();
        this.detritusLayer.rebuild(this.terrainMaps);
        this._lastDetritusRebuildAt = performance.now();
      }
    }
  }

  updateTopSandSurface(dirtyRange = null) {
    const pos = this._topSandGeo.attributes.position;
    const cols = WORLD_W + 1;
    const zSegs = 10;
    const xStart = dirtyRange ? Math.max(0, Math.floor(dirtyRange.gx0 / 2) - 2) : 0;
    const xEnd = dirtyRange ? Math.min(WORLD_W, Math.ceil(dirtyRange.gx1 / 2) + 2) : WORLD_W;
    const entX = this.terrainMaps.entranceX;

    for (let ix = xStart; ix <= xEnd; ix++) {
      const surfMM = this.terrainMaps.getSurfaceYMM(ix);
      const dEnt = Math.abs(ix - entX);
      const dip = dEnt < 3.6 && this.terrainMaps.isOpenShaftAt(ix) ? (1 - (dEnt / 3.6) ** 2) * 0.55 : 0;
      const yBase = HALF_H - surfMM - 0.08;
      for (let iz = 0; iz <= zSegs; iz++) {
        const idx = iz * cols + ix;
        const zFrac = iz / zSegs; // 0..1 across glass gap
        const zMid = Math.sin(zFrac * Math.PI);
        const centerDip = dip * (0.45 + 0.55 * zMid);
        // Subtle deterministic granular height undulation across Z
        const undul = (hash2(ix, iz, 607) - 0.5) * 0.16 * zMid;
        pos.setY(idx, yBase - centerDip + undul);
      }
    }
    pos.needsUpdate = true;
    this._topSandGeo.computeVertexNormals();
  }

  resize(widthCss, heightCss) {
    this.aspect = Math.max(0.5, widthCss / Math.max(1, heightCss));
    this.camera.aspect = this.aspect;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(widthCss, heightCss, false);
    const drawSize = new THREE.Vector2();
    this.renderer.getDrawingBufferSize(drawSize);
    this.optics.resize(drawSize.x, drawSize.y);
  }

  setViewTarget({ zoom, panX, panY, tiltX, tiltY, hoverTiltX, hoverTiltY }, immediate = false) {
    if (zoom !== undefined) this.zoom = clamp(zoom, 1.0, 6.0);
    if (panX !== undefined) this.panX = panX;
    if (panY !== undefined) this.panY = panY;
    if (tiltX !== undefined) this.tiltX = clamp(tiltX, -16, 16);
    if (tiltY !== undefined) this.tiltY = clamp(tiltY, -11, 11);
    if (hoverTiltX !== undefined) this.hoverTiltX = clamp(hoverTiltX, -1.6, 1.6);
    if (hoverTiltY !== undefined) this.hoverTiltY = clamp(hoverTiltY, -1.2, 1.2);
    if (immediate) {
      this._camState.zoom = this.zoom;
      this._camState.panX = this.panX;
      this._camState.panY = this.panY;
      this._camState.tiltX = this.tiltX + this.hoverTiltX;
      this._camState.tiltY = this.tiltY + this.hoverTiltY;
    }
  }

  clientToWorldMM(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    this._ndc.x = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    this._ndc.y = -(((clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1);
    this._raycaster.setFromCamera(this._ndc, this.camera);
    const hit = this._raycaster.ray.intersectPlane(this._zPlane, this._hit);
    if (!hit) return { x: 160, y: 46 };
    return {
      x: hit.x + HALF_W,
      y: HALF_H - hit.y,
    };
  }

  updateReticle(tool, hoverMM, waterDish) {
    if (!tool || !hoverMM) {
      this._reticleLine.visible = false;
      this._reticleArc.visible = false;
      return;
    }
    const hoverX = clamp(hoverMM.x, 8, WORLD_W - 8);
    const overDish =
      tool === 'water' && waterDish && Math.abs(hoverX - waterDish.x) <= waterDish.widthMM * 0.8;
    const xMM = overDish ? waterDish.x : hoverX;
    const wx = xMM - HALF_W;

    if (tool === 'tap') {
      this._reticleLine.visible = false;
      this._reticleArc.visible = false;
      return;
    }

    const colorHex = tool === 'water' ? 0x78c6f8 : 0xf4d286;
    this._reticleLineMat.color.setHex(colorHex);
    const endY = overDish
      ? HALF_H - (this.terrainMaps.getSurfaceYMM(waterDish.x) - waterDish.heightMM)
      : HALF_H - 50;
    const attr = this._reticleLine.geometry.attributes.position;
    attr.setXYZ(0, wx, HALF_H, 2.2);
    attr.setXYZ(1, wx, endY, 2.2);
    attr.needsUpdate = true;
    this._reticleLine.computeLineDistances();
    this._reticleLine.visible = true;

    if (overDish) {
      this._reticleArc.position.set(wx, endY + 0.5, 2.4);
      this._reticleArc.visible = true;
    } else {
      this._reticleArc.visible = false;
    }
  }

  _updateSkyBackdrop(env, lightMode, timeSec) {
    const phase = env?.phase || 'day';
    const isRed = lightMode === 'red';
    const isOff = lightMode === 'off';
    const isOn = lightMode === 'on' || lightMode === 'day';
    const bucket = Math.floor(timeSec * 3);
    const key = `${lightMode}_${phase}_${bucket}`;
    if (key === this._skyLastKey) return;
    this._skyLastKey = key;

    const ctx = this._skyCtx;
    const w = this._skyCanvas.width;
    const h = this._skyCanvas.height;
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    if (isRed) {
      grad.addColorStop(0, '#360c0e');
      grad.addColorStop(0.55, '#591618');
      grad.addColorStop(1, '#3d1012');
    } else if (isOff) {
      grad.addColorStop(0, '#090b11');
      grad.addColorStop(0.6, '#10131c');
      grad.addColorStop(1, '#171516');
    } else if (isOn || phase === 'day') {
      grad.addColorStop(0, '#cfd9df');
      grad.addColorStop(0.5, '#e7e2d3');
      grad.addColorStop(1, '#d8c5a3');
    } else if (phase === 'dawn') {
      grad.addColorStop(0, '#4f5d78');
      grad.addColorStop(0.52, '#c78c6f');
      grad.addColorStop(1, '#d9ab7c');
    } else if (phase === 'dusk') {
      grad.addColorStop(0, '#333b56');
      grad.addColorStop(0.55, '#9d624c');
      grad.addColorStop(1, '#784836');
    } else {
      grad.addColorStop(0, '#101622');
      grad.addColorStop(0.6, '#1a2335');
      grad.addColorStop(1, '#262426');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = isRed ? 'rgba(42, 9, 10, 0.45)' : isOff ? 'rgba(18, 18, 22, 0.45)' : 'rgba(148, 120, 86, 0.36)';
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let x = 0; x <= w; x += 24) {
      const y = h * 0.54 + Math.sin(x * 0.011 + 0.6) * 14 + Math.cos(x * 0.027) * 6;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = isRed ? 'rgba(130,30,30,0.45)' : isOff ? 'rgba(60,56,50,0.4)' : 'rgba(116,96,64,0.48)';
    ctx.lineWidth = 1.6;
    const stalks = [96, 104, 112, 330, 338, 688, 696, 704, 890, 898];
    for (let i = 0; i < stalks.length; i++) {
      const sx = stalks[i];
      const baseY = h * 0.68;
      const tall = 26 + (i % 3) * 18;
      const sway = Math.sin(timeSec * 0.7 + i * 1.4) * 2.4;
      ctx.beginPath();
      ctx.moveTo(sx, baseY);
      ctx.quadraticCurveTo(sx + sway * 0.5, baseY - tall * 0.55, sx + sway + (i % 2 === 0 ? 5 : -6), baseY - tall);
      ctx.stroke();
    }

    this._skyTex.needsUpdate = true;
  }

  updateLighting(env, lightMode, timeSec) {
    const phase = env?.phase || 'day';
    const effectiveMode = lightMode === 'auto-red' ? (phase === 'night' ? 'red' : 'auto') : lightMode;
    const isRed = effectiveMode === 'red';
    const isOff = effectiveMode === 'off';
    const isOn = effectiveMode === 'on' || effectiveMode === 'day';

    if (isRed) {
      this.keyLight.color.set('#e04642');
      this.keyLight.intensity = 1.45;
      this.hemiLight.color.set('#802020');
      this.hemiLight.groundColor.set('#280808');
      this.hemiLight.intensity = 0.72;
      this.fillLight.color.set('#962424');
      this.fillLight.intensity = 0.42;
      this.renderer.toneMappingExposure = 0.92;
      this._grainAmount = 0.014;
    } else if (isOff) {
      this.keyLight.color.set('#6880a8');
      this.keyLight.intensity = 0.42;
      this.hemiLight.color.set('#222e46');
      this.hemiLight.groundColor.set('#14100d');
      this.hemiLight.intensity = 0.34;
      this.fillLight.color.set('#2c3648');
      this.fillLight.intensity = 0.18;
      this.renderer.toneMappingExposure = 0.74;
      this._grainAmount = 0.016;
    } else if (isOn || phase === 'day') {
      this.keyLight.color.set('#fff5e4');
      this.keyLight.intensity = 2.35;
      this.hemiLight.color.set('#f4f0e8');
      this.hemiLight.groundColor.set('#735235');
      this.hemiLight.intensity = 0.88;
      this.fillLight.color.set('#eef1f4');
      this.fillLight.intensity = 0.76;
      this.renderer.toneMappingExposure = 1.06;
      this._grainAmount = 0.0055;
    } else if (phase === 'dawn') {
      this.keyLight.color.set('#ffbf8a');
      this.keyLight.intensity = 1.55;
      this.hemiLight.color.set('#a894a8');
      this.hemiLight.groundColor.set('#5c3e26');
      this.hemiLight.intensity = 0.68;
      this.fillLight.color.set('#b8a49c');
      this.fillLight.intensity = 0.50;
      this.renderer.toneMappingExposure = 0.98;
      this._grainAmount = 0.008;
    } else if (phase === 'dusk') {
      this.keyLight.color.set('#e88f64');
      this.keyLight.intensity = 1.2;
      this.hemiLight.color.set('#665678');
      this.hemiLight.groundColor.set('#422a1b');
      this.hemiLight.intensity = 0.56;
      this.fillLight.color.set('#806c70');
      this.fillLight.intensity = 0.36;
      this.renderer.toneMappingExposure = 0.90;
      this._grainAmount = 0.010;
    } else {
      // night in Auto mode
      this.keyLight.color.set('#7b96be');
      this.keyLight.intensity = 0.58;
      this.hemiLight.color.set('#283650');
      this.hemiLight.groundColor.set('#18120e');
      this.hemiLight.intensity = 0.42;
      this.fillLight.color.set('#3a4860');
      this.fillLight.intensity = 0.24;
      this.renderer.toneMappingExposure = 0.80;
      this._grainAmount = 0.014;
    }

    this._updateSkyBackdrop(env, effectiveMode, timeSec);
  }

  resetFoodSync() {
    this._hasSyncedFood = false;
    for (const entry of this.foodMeshes.values()) {
      this.entityRoot.remove(entry.group);
      if (entry.type === 'water') {
        entry.main.material.dispose();
        if (entry.halo) entry.halo.material.dispose();
      }
    }
    this.foodMeshes.clear();
  }

  _syncFood(foodList, timeSec, dt = 0.016) {
    const alive = new Set();
    let newDropIdx = 0;
    for (const f of foodList) {
      const isSolidPiece =
        f.t === 'seeds' || f.t === 'protein' || f.t === 'bread' || f.t === 'chaff';
      const isCarried = f.cb !== null && f.cb !== undefined;
      if (isCarried && !isSolidPiece) continue;
      alive.add(f.id);
      const dims = getFoodDimensionsMM(f.t, f.id, f.m, f.mm);
      const groundY = HALF_H - f.y;
      let entry = this.foodMeshes.get(f.id);
      if (!entry) {
        const g = new THREE.Group();
        let main;
        let halo = null;
        if (f.t === 'seeds') {
          const isOat = dims.variant.subtype === 'oat';
          const geo = isOat ? this._props.geo.oat : this._props.geo.millet;
          const mat = isOat ? this._props.mat.oat : this._props.mat.millet;
          main = new THREE.Mesh(geo, mat);
          main.castShadow = true;
          main.receiveShadow = true;
        } else if (f.t === 'protein') {
          const chunkGeo = this._props.geo.protein[Math.abs(f.id | 0) % this._props.geo.protein.length];
          main = new THREE.Mesh(chunkGeo, this._props.mat.protein);
          main.castShadow = true;
          main.receiveShadow = true;
        } else if (f.t === 'bread') {
          const breadGeo = this._props.geo.bread[Math.abs(f.id | 0) % this._props.geo.bread.length];
          main = new THREE.Mesh(breadGeo, this._props.mat.bread);
          main.castShadow = true;
          main.receiveShadow = true;
        } else if (f.t === 'chaff') {
          const chaffGeo = this._props.geo.chaff[Math.abs(f.id | 0) % this._props.geo.chaff.length];
          main = new THREE.Mesh(chaffGeo, this._props.mat.chaff);
          main.castShadow = true;
          main.receiveShadow = true;
        } else if (f.t === 'honey') {
          main = new THREE.Mesh(this._props.geo.honey, this._props.mat.honey);
          main.castShadow = true;
        } else {
          main = new THREE.Mesh(
            this._props.geo.waterDrop,
            new THREE.MeshPhysicalMaterial({
              color: '#8ccbf0',
              transparent: true,
              opacity: 0.72,
              roughness: 0.04,
              clearcoat: 1.0,
              depthWrite: false,
            })
          );
          halo = new THREE.Mesh(this._props.geo.wetHalo, this._props.mat.wetHalo.clone());
          halo.position.y = -0.78;
          g.add(halo);
        }
        g.add(main);
        this.entityRoot.add(g);
        let fall = null;
        if (
          this._hasSyncedFood &&
          (f.t === 'seeds' || f.t === 'protein' || f.t === 'honey') &&
          !f.sr &&
          !f.sp &&
          !isCarried
        ) {
          fall = {
            y: Math.max(groundY + 12, HALF_H - 4) + newDropIdx * 3.2,
            vy: -12 - (newDropIdx % 3) * 4,
            bounces: 0,
            maxBounces: f.t === 'honey' ? 0 : 1,
            spinZ: ((Math.abs(f.id | 0) % 2 === 0 ? 1 : -1) * (3.5 + (newDropIdx % 3) * 1.4)),
            rotZ: dims.variant.restRotZ,
          };
          newDropIdx++;
        }
        entry = {
          group: g,
          main,
          halo,
          type: f.t,
          variant: dims.variant,
          fall,
          wasCarried: this._hasSyncedFood ? false : isCarried,
          lastCarrierId: isCarried ? f.cb : null,
          lastWorldPos: new THREE.Vector3(f.x - HALF_W, groundY, Number.isFinite(f.z) ? f.z : (f.sr ? dims.variant.storedZOff : dims.variant.zOff)),
          lastWorldQuat: new THREE.Quaternion(),
          pickupAnim: null,
          placeAnim: null,
        };
        this.foodMeshes.set(f.id, entry);
      }

      const rawFrac = clamp(f.m / Math.max(0.01, f.mm), 0, 1);

      if (isSolidPiece) {
        if (f.t === 'seeds') {
          const freshMat = entry.variant.subtype === 'oat' ? this._props.mat.oat : this._props.mat.millet;
          entry.main.material = f.sp ? this._props.mat.seedSpoiled : freshMat;
        } else if (f.t === 'bread') {
          entry.main.material = f.sp ? this._props.mat.breadSpoiled : this._props.mat.bread;
        } else if (f.t === 'chaff') {
          entry.main.material = this._props.mat.chaff;
        } else {
          entry.main.material = f.sp ? this._props.mat.proteinSpoiled : this._props.mat.protein;
        }
        entry.main.scale.set(dims.rx, dims.ry, dims.rz);
        entry.main.position.set(0, 0, 0);
        entry.main.rotation.set(0, 0, 0);

        const zDepth = Number.isFinite(f.z) ? f.z : (f.sr ? entry.variant.storedZOff : entry.variant.zOff);
        const restOff = FOOD_REST_OFFSET_MM[f.t] ?? 0.56;
        const groundSeatY = (f.sr ? dims.ry + 0.08 : dims.ry - 0.04) - restOff;
        this._tmpRestPos.set(f.x - HALF_W, groundY + groundSeatY, zDepth);
        this._tmpRestEuler.set(0, entry.variant.restRotY, entry.variant.restRotZ);
        this._tmpRestQuat.setFromEuler(this._tmpRestEuler);

        // Detect carry transitions for zero-jump pickup / deposit animations
        if (this._hasSyncedFood && !entry.wasCarried && isCarried) {
          entry.fall = null;
          entry.placeAnim = null;
          entry.pickupAnim = {
            t: 0,
            dur: 0.38,
            startPos: entry.lastWorldPos.clone(),
            startQuat: entry.lastWorldQuat.clone(),
          };
        } else if (this._hasSyncedFood && entry.wasCarried && !isCarried) {
          entry.pickupAnim = null;
          entry.fall = null;
          const prevAnt = entry.lastCarrierId !== null ? this._antStateById.get(entry.lastCarrierId) : null;
          const isNaturalPlace = Boolean(prevAnt && prevAnt.pa === 5);
          entry.placeAnim = {
            t: 0,
            dur: isNaturalPlace ? 0.34 : 0.22,
            carrierId: entry.lastCarrierId,
            startPos: entry.lastWorldPos.clone(),
            startQuat: entry.lastWorldQuat.clone(),
            isNaturalPlace,
            vy: 0,
          };
        }

        if (isCarried) {
          entry.fall = null;
          const carrier = this.antRigs.get(f.cb);
          if (carrier) {
            carrier.rig.getMandibleCarryPose(dims.rx, this._tmpCarryPos, this._tmpCarryQuat);
            if (entry.pickupAnim) {
              entry.pickupAnim.t += dt;
              if (entry.pickupAnim.t <= 0.12) {
                entry.group.position.copy(entry.pickupAnim.startPos);
                entry.group.quaternion.copy(entry.pickupAnim.startQuat);
              } else {
                const rawU = clamp((entry.pickupAnim.t - 0.12) / Math.max(0.01, entry.pickupAnim.dur - 0.12), 0, 1);
                const u = rawU * rawU * rawU * (rawU * (rawU * 6 - 15) + 10);
                entry.group.position.lerpVectors(entry.pickupAnim.startPos, this._tmpCarryPos, u);
                entry.group.quaternion.slerpQuaternions(entry.pickupAnim.startQuat, this._tmpCarryQuat, u);
                if (rawU >= 1) entry.pickupAnim = null;
              }
            } else {
              entry.group.position.copy(this._tmpCarryPos);
              entry.group.quaternion.copy(this._tmpCarryQuat);
            }
          } else {
            entry.pickupAnim = null;
            entry.group.position.copy(this._tmpRestPos);
            entry.group.quaternion.copy(this._tmpRestQuat);
          }
          entry.lastCarrierId = f.cb;
        } else if (entry.placeAnim) {
          const pa = entry.placeAnim;
          pa.t += dt;
          if (pa.isNaturalPlace) {
            // Track releasing ant's lowering jaw over [0..0.20s], then rest cleanly while jaws lift away
            const rawU = clamp(pa.t / 0.20, 0, 1);
            const u = rawU * rawU * (3 - 2 * rawU);
            const carrier = pa.carrierId !== null ? this.antRigs.get(pa.carrierId) : null;
            if (carrier && rawU < 1) {
              carrier.rig.getMandibleCarryPose(dims.rx, this._tmpCarryPos, this._tmpCarryQuat);
              entry.group.position.lerpVectors(this._tmpCarryPos, this._tmpRestPos, u);
              entry.group.quaternion.slerpQuaternions(this._tmpCarryQuat, this._tmpRestQuat, u);
            } else {
              entry.group.position.lerpVectors(pa.startPos, this._tmpRestPos, u);
              entry.group.quaternion.slerpQuaternions(pa.startQuat, this._tmpRestQuat, u);
            }
            if (pa.t >= pa.dur) {
              entry.group.position.copy(this._tmpRestPos);
              entry.group.quaternion.copy(this._tmpRestQuat);
              entry.placeAnim = null;
            }
          } else if (this._tmpRestPos.y < pa.startPos.y - 0.8) {
            // Mid-air / non-placed drop: fall naturally under gravity
            pa.vy -= 210 * dt;
            const nextY = entry.group.position.y + pa.vy * dt;
            const dropU = clamp(pa.t / 0.22, 0, 1);
            entry.group.position.x = pa.startPos.x + (this._tmpRestPos.x - pa.startPos.x) * dropU;
            entry.group.position.z = pa.startPos.z + (this._tmpRestPos.z - pa.startPos.z) * dropU;
            entry.group.quaternion.slerpQuaternions(pa.startQuat, this._tmpRestQuat, dropU);
            if (nextY <= this._tmpRestPos.y) {
              entry.group.position.copy(this._tmpRestPos);
              entry.group.quaternion.copy(this._tmpRestQuat);
              entry.placeAnim = null;
            } else {
              entry.group.position.y = nextY;
            }
          } else {
            const rawU = clamp(pa.t / pa.dur, 0, 1);
            const u = rawU * rawU * (3 - 2 * rawU);
            entry.group.position.lerpVectors(pa.startPos, this._tmpRestPos, u);
            entry.group.quaternion.slerpQuaternions(pa.startQuat, this._tmpRestQuat, u);
            if (rawU >= 1) entry.placeAnim = null;
          }
        } else if (entry.fall) {
          entry.fall.vy -= 210 * dt;
          entry.fall.y += entry.fall.vy * dt;
          entry.fall.rotZ += entry.fall.spinZ * dt;
          if (entry.fall.y <= groundY) {
            entry.fall.y = groundY;
            if (entry.fall.bounces < entry.fall.maxBounces) {
              entry.fall.bounces++;
              entry.fall.vy = Math.abs(entry.fall.vy) * 0.24;
              entry.fall.spinZ *= 0.35;
            } else {
              entry.fall = null;
            }
          }
          entry.group.position.set(
            this._tmpRestPos.x,
            (entry.fall ? entry.fall.y : groundY) + groundSeatY,
            zDepth
          );
          this._tmpRestEuler.set(0, entry.variant.restRotY, entry.fall ? entry.fall.rotZ : entry.variant.restRotZ);
          entry.group.quaternion.setFromEuler(this._tmpRestEuler);
        } else {
          // Smoothly damp uncarried solid food moving between SSE ticks (e.g. gravity drop)
          const dMove = entry.group.position.distanceTo(this._tmpRestPos);
          if (this._hasSyncedFood && dMove > 0.01 && dMove < 10.0) {
            const k = Math.min(1, dt * 24);
            entry.group.position.lerp(this._tmpRestPos, k);
          } else {
            entry.group.position.copy(this._tmpRestPos);
          }
          entry.group.quaternion.copy(this._tmpRestQuat);
        }

        entry.wasCarried = isCarried;
        entry.lastWorldPos.copy(entry.group.position);
        entry.lastWorldQuat.copy(entry.group.quaternion);
      } else if (f.t === 'honey') {
        const s = 0.55 + Math.max(0.35, rawFrac) * 0.45;
        const honeyZ = Number.isFinite(f.z) ? f.z : entry.variant.zOff;
        entry.group.quaternion.identity();
        entry.main.material = f.sp ? this._props.mat.honeySpoiled : this._props.mat.honey;
        // Sessile-drop LatheGeometry base sits at local y=0 -> flush against ground
        entry.main.scale.set(3.2 * s, 2.7 * s, 2.9 * s);
        entry.main.position.y = -0.80;
        if (entry.fall) {
          entry.fall.vy -= 210 * dt;
          entry.fall.y += entry.fall.vy * dt;
          if (entry.fall.y <= groundY) {
            entry.fall.y = groundY;
            entry.fall = null;
          }
          entry.group.position.set(f.x - HALF_W, entry.fall ? entry.fall.y : groundY, honeyZ);
        } else {
          entry.group.position.set(f.x - HALF_W, groundY, honeyZ);
        }
      } else {
        // Bare-sand water puddle flattening, fading, and soaking into soft Gaussian wet halo
        const zOff = ((f.id * 7) % 5 - 2) * 0.85;
        entry.group.position.set(f.x - HALF_W, groundY, zOff);
        entry.main.visible = rawFrac > 0.01;
        if (rawFrac > 0.01) {
          const rx = 3.0 * Math.pow(rawFrac, 0.42);
          const ry = 2.0 * Math.pow(rawFrac, 0.85);
          entry.main.scale.set(rx, ry, rx * 0.9);
          entry.main.material.opacity = Math.min(0.84, 0.12 + rawFrac * 0.72);
          entry.main.position.y = -0.78 + Math.sin(timeSec * 2 + f.id) * 0.02;
        }
        if (entry.halo) {
          entry.halo.scale.setScalar(3.2 * (1.1 + (1 - rawFrac) * 0.85));
          entry.halo.material.opacity = 0.50 * Math.min(1, rawFrac * 1.4);
        }
      }
    }
    this._hasSyncedFood = true;

    for (const [id, entry] of this.foodMeshes) {
      if (!alive.has(id)) {
        this.entityRoot.remove(entry.group);
        if (entry.type === 'water') {
          entry.main.material.dispose();
          if (entry.halo) entry.halo.material.dispose();
        }
        this.foodMeshes.delete(id);
      }
    }
  }

  _syncBrood(broodList, timeSec) {
    const alive = new Set();
    for (const b of broodList) {
      if (b.cb !== null && b.cb !== undefined) continue;
      alive.add(b.id);
      const yaw = (hash2(b.id, 1, 811) - 0.5) * 0.9;
      const pitch = (hash2(b.id, 2, 811) - 0.5) * 0.28;
      let entry = this.broodMeshes.get(b.id);
      if (!entry || entry.stage !== b.s) {
        if (entry) this.entityRoot.remove(entry.group);
        const g = new THREE.Group();
        let main;
        let eyes = null;
        if (b.s === 0) {
          main = new THREE.Mesh(this._props.geo.egg, this._props.mat.egg);
          main.scale.setScalar(0.95);
          main.rotation.set(pitch, yaw, (hash2(b.id, 3, 811) - 0.5) * 0.36);
        } else if (b.s === 1) {
          main = new THREE.Mesh(this._props.geo.larva, this._props.mat.larva);
          const mouth = new THREE.Mesh(this._props.geo.larvaMouth, this._props.mat.larvaMouth);
          const setae = new THREE.Mesh(this._props.geo.larvaSetae, this._props.mat.larvaSetae);
          main.add(mouth, setae);
          main.rotation.set(pitch * 0.65, yaw * 0.85, Math.PI * 0.16);
        } else {
          main = new THREE.Mesh(this._props.geo.pupa, this._props.mat.pupaStage0);
          main.scale.setScalar(1.22);
          main.rotation.set(0, yaw * 0.72, 0);
          eyes = [];
          for (const side of [-1, 1]) {
            const eye = new THREE.Mesh(this._props.geo.pupaEye, this._props.mat.pupaEyeEarly);
            eye.position.set(1.01, -0.09, side * 0.29);
            eye.scale.set(0.085, 0.115, 0.045);
            eye.rotation.y = side * -0.18;
            eye.rotation.x = side * 0.16;
            main.add(eye);
            eyes.push(eye);
          }
        }
        main.castShadow = true;
        main.receiveShadow = true;
        g.add(main);
        this.entityRoot.add(g);
        entry = { group: g, main, eyes, stage: b.s };
        this.broodMeshes.set(b.id, entry);
      }
      const zOff = Number.isFinite(b.z) ? b.z : (((b.id * 11) % 5 - 2) * 0.7);
      entry.group.position.set(b.x - HALF_W, HALF_H - b.y, zOff);
      if (b.s === 1) {
        const sz = 0.85 + b.p * 0.45;
        const peristalsis = 1.0 + Math.sin(timeSec * 1.9 + b.id * 2.3) * 0.024;
        entry.group.scale.set(sz * peristalsis, sz / Math.sqrt(peristalsis), sz);
        entry.group.rotation.z = Math.sin(timeSec * 1.8 + b.id * 2.1) * 0.07;
      } else if (b.s === 2) {
        // Exarate pupa progresses milky-white -> creamy-ivory -> honey-tan -> callow amber-ochre
        entry.main.material =
          b.p >= 0.75
            ? this._props.mat.pupaStage3
            : b.p >= 0.50
            ? this._props.mat.pupaStage2
            : b.p >= 0.25
            ? this._props.mat.pupaStage1
            : this._props.mat.pupaStage0;
        if (entry.eyes) {
          const showEyes = b.p > 0.25;
          const eyeMat =
            b.p > 0.70
              ? this._props.mat.pupaEyeLate
              : b.p > 0.48
              ? this._props.mat.pupaEyeMid
              : this._props.mat.pupaEyeEarly;
          for (const e of entry.eyes) {
            e.visible = showEyes;
            e.material = eyeMat;
          }
        }
      }
    }

    for (const [id, entry] of this.broodMeshes) {
      if (!alive.has(id)) {
        this.entityRoot.remove(entry.group);
        this.broodMeshes.delete(id);
      }
    }
  }

  _syncAntPool(pool, list, timeSec, isDead, carriedFoodAntIds = null, carriedFoodDimsByAntId = null) {
    const alive = new Set();
    const cs = this._camState;
    const halfVisW = (HALF_W / Math.max(1, cs.zoom)) * 1.32;
    const halfVisH = (HALF_H / Math.max(1, cs.zoom)) * 1.32;
    const viewX = cs.panX;
    const viewY = -cs.panY;
    const allowWorkerMacro =
      cs.zoom >= 1.25 || (this.renderer.domElement.width >= 1200 && list.length <= 45);

    if (!isDead) {
      this._antStateById.clear();
    }

    for (const a of list) {
      if (isDead && a.cb !== null && a.cb !== undefined) continue;
      alive.add(a.id);
      if (!isDead) {
        this._antStateById.set(a.id, { pa: a.pa || 0, x: a.x, y: a.y, z: a.z ?? 0 });
      }
      let entry = pool.get(a.id);
      if (!entry || entry.isCallow !== Boolean(a.isCallow)) {
        if (entry) {
          this.entityRoot.remove(entry.rig.root);
          entry.rig.dispose();
        }
        const rig = createAntRig(a.c, Boolean(a.isCallow), isDead);
        this.entityRoot.add(rig.root);
        entry = { rig, isCallow: Boolean(a.isCallow) };
        pool.set(a.id, entry);
      }
      const wx = a.x - HALF_W;
      const wy = HALF_H - a.y;
      const inView = Math.abs(wx - viewX) <= halfVisW && Math.abs(wy - viewY) <= halfVisH;
      const isQueen = a.c === 0;
      entry.rig.setDetailLevel(isQueen || (inView && allowWorkerMacro));
      const carriedDims = !isDead && carriedFoodDimsByAntId ? carriedFoodDimsByAntId.get(a.id) || null : null;
      entry.rig.update(
        isDead
          ? { id: a.id, c: a.c, x: a.x, y: a.y, z: Number.isFinite(a.z) ? a.z : -0.6, a: a.a, lp: 0, sp: 0, ca: 0 }
          : a,
        timeSec,
        Boolean(!isDead && carriedFoodAntIds && carriedFoodAntIds.has(a.id)),
        carriedDims
      );
    }

    for (const [id, entry] of pool) {
      if (!alive.has(id)) {
        this.entityRoot.remove(entry.rig.root);
        entry.rig.dispose();
        pool.delete(id);
      }
    }
  }

  spawnDropEffect(type, xMM, surfaceYMM, overDish = false) {
    if (type === 'water' && overDish) {
      this.waterDishObj.triggerRipple();
    }
    const count = type === 'seeds' ? 5 : type === 'protein' ? 3 : type === 'water' ? 4 : 1;
    const mat =
      type === 'water'
        ? this._fxMat.splash
        : type === 'honey'
        ? this._fxMat.honeyParticle
        : type === 'protein'
        ? this._fxMat.proteinParticle
        : this._fxMat.seedParticle;
    const targetY = HALF_H - surfaceYMM;
    for (let i = 0; i < count; i++) {
      const m = new THREE.Mesh(this._fxGeo.sphereLow, mat);
      const sz = type === 'honey' ? 1.4 : type === 'water' ? 0.95 : 1.05;
      m.scale.setScalar(sz);
      const wx = xMM - HALF_W + (i - (count - 1) / 2) * 1.4;
      const wz = ((i * 3) % 3 - 1) * 0.9;
      m.position.set(wx, HALF_H - 6 + i * 3, wz);
      this.fxGroup.add(m);
      this._particles.push({
        mesh: m,
        vx: (Math.random() - 0.5) * 4,
        vy: -10 - Math.random() * 6,
        vz: (Math.random() - 0.5) * 3,
        groundY: targetY,
        bounces: 0,
        maxBounces: type === 'water' ? 0 : 1,
        life: 0,
        maxLife: 1.4,
        type,
      });
    }
  }

  spawnTapRipple(xMM, yMM) {
    const mat = new THREE.MeshBasicMaterial({
      color: '#e8f4ff',
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(new THREE.RingGeometry(0.9, 1.35, 36), mat);
    mesh.position.set(xMM - HALF_W, HALF_H - yMM, 6.08);
    mesh.renderOrder = 25;
    this.fxGroup.add(mesh);
    this._ripples.push({ mesh, mat, age: 0, duration: 0.72 });
  }

  _stepEffects(dt) {
    for (let i = this._particles.length - 1; i >= 0; i--) {
      const p = this._particles[i];
      p.life += dt;
      p.vy -= 180 * dt;
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y += p.vy * dt;
      p.mesh.position.z += p.vz * dt;
      if (p.mesh.position.y <= p.groundY) {
        p.mesh.position.y = p.groundY;
        if (p.bounces < p.maxBounces) {
          p.bounces++;
          p.vy = Math.abs(p.vy) * 0.28;
          p.vx *= 0.6;
        } else {
          p.life = p.maxLife;
        }
      }
      if (p.life >= p.maxLife) {
        this.fxGroup.remove(p.mesh);
        this._particles.splice(i, 1);
      }
    }

    for (let i = this._ripples.length - 1; i >= 0; i--) {
      const r = this._ripples[i];
      r.age += dt;
      const t = r.age / r.duration;
      if (t >= 1) {
        this.fxGroup.remove(r.mesh);
        r.mesh.geometry.dispose();
        r.mat.dispose();
        this._ripples.splice(i, 1);
        continue;
      }
      const ease = 1 - Math.pow(1 - t, 2);
      const sc = 1 + ease * 26;
      r.mesh.scale.set(sc, sc, 1);
      r.mat.opacity = (1 - t) * 0.52;
    }
  }

  _updateCamera(dt) {
    const k = Math.min(1, dt * 10);
    const cs = this._camState;
    cs.zoom += (this.zoom - cs.zoom) * k;
    cs.panX += (this.panX - cs.panX) * k;
    cs.panY += (this.panY - cs.panY) * k;
    cs.tiltX += (this.tiltX + this.hoverTiltX - cs.tiltX) * k;
    cs.tiltY += (this.tiltY + this.hoverTiltY - cs.tiltY) * k;

    const fovRad = THREE.MathUtils.degToRad(this.fov);
    const distV = HALF_H / Math.tan(fovRad * 0.5);
    const distH = HALF_W / (Math.tan(fovRad * 0.5) * Math.max(0.5, this.aspect));
    const baseDist = Math.max(distV, distH) * 0.992 + 5.4;
    const camDist = baseDist / cs.zoom;
    this._focusDist = camDist;

    const yaw = THREE.MathUtils.degToRad(cs.tiltX);
    const pitch = THREE.MathUtils.degToRad(cs.tiltY);
    const targetX = cs.panX;
    const targetY = -cs.panY;

    this.camera.position.set(
      targetX + Math.sin(yaw) * Math.cos(pitch) * camDist,
      targetY + Math.sin(pitch) * camDist,
      Math.cos(yaw) * Math.cos(pitch) * camDist
    );
    this.camera.lookAt(targetX, targetY, 0);

    // Texel-snapped zoom-tracking directional shadow frustum so tiny ant legs cast razor-crisp contact shadows
    if (this._shadowMapSize > 0) {
      const spanW = 175 / Math.max(1, cs.zoom) * 1.15;
      const spanH = 120 / Math.max(1, cs.zoom) * 1.15;
      const texelW = (spanW * 2) / this._shadowMapSize;
      const texelH = (spanH * 2) / this._shadowMapSize;
      const snapX = Math.round(targetX / texelW) * texelW;
      const snapY = Math.round(targetY / texelH) * texelH;

      const sc = this.keyLight.shadow.camera;
      sc.left = -spanW;
      sc.right = spanW;
      sc.top = spanH;
      sc.bottom = -spanH;
      sc.updateProjectionMatrix();

      this.keyLight.target.position.set(snapX, snapY, 0);
      this.keyLight.position.set(
        snapX + this._keyOffset.x,
        snapY + this._keyOffset.y,
        this._keyOffset.z
      );
      this.keyLight.shadow.bias = -0.0004 / Math.sqrt(Math.max(1, cs.zoom));
      this.keyLight.shadow.normalBias = 0.08 / Math.sqrt(Math.max(1, cs.zoom));
    }
  }

  renderFrame({ ants, brood, food, corpses, waterDish, env, lightMode, timeSec, dt }) {
    this.syncTerrainTextures();
    this.updateLighting(env, lightMode, timeSec);
    this.waterDishObj.update(waterDish, this.terrainMaps, timeSec, dt);
    this._carriedFoodAntIds.clear();
    this._carriedFoodDimsByAntId.clear();
    for (const f of food) {
      if (
        f.cb !== null &&
        f.cb !== undefined &&
        (f.t === 'seeds' || f.t === 'protein' || f.t === 'bread' || f.t === 'chaff')
      ) {
        this._carriedFoodAntIds.add(f.cb);
        this._carriedFoodDimsByAntId.set(f.cb, getFoodDimensionsMM(f.t, f.id, f.m, f.mm));
      }
    }
    this._syncBrood(brood, timeSec);
    this._syncAntPool(this.corpseRigs, corpses, timeSec, true, null, null);
    this._syncAntPool(this.antRigs, ants, timeSec, false, this._carriedFoodAntIds, this._carriedFoodDimsByAntId);
    this._syncFood(food, timeSec, dt);
    this._stepEffects(dt);
    this._updateCamera(dt);
    this.optics.render(this.scene, this.camera, {
      zoom: this._camState.zoom,
      focusDist: this._focusDist,
      grainAmount: this._disableGrain ? 0 : this._grainAmount,
      timeSec,
    });
  }

  dispose() {
    this.tunnelMesh.dispose();
    this.detritusLayer.dispose();
    this.waterDishObj.dispose();
    this.optics.dispose();
    this._glassMaps.roughnessMap.dispose();
    this._glassMaps.normalMap.dispose();
    this.envMap.dispose();
    this.renderer.dispose();
  }
}
