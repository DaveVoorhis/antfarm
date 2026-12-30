import { SIM_DEFAULTS, CASTE, WORLD } from '../config.mjs';
import { Mulberry32 } from './prng.mjs';
import { World } from './world.mjs';
import { Colony } from './colony.mjs';
import { computeEnvironment } from './biology.mjs';
import { getAntFrameReadOnly, frameToThreeQuat } from './frame3d.mjs';

export class SimulationEngine {
  constructor(options = {}) {
    this.timeScale = options.timeScale ?? 1.0;
    this.rng = new Mulberry32(options.seed ?? (Date.now() & 0xffffffff));
    this.world = new World();
    this.colony = new Colony();

    this.tickCount = 0;
    this.simTimeSec = 0;
    this.startWallMs = Date.now();
    this.lastSavedWallMs = null;
    this.saveGeneration = 0;

    // Monotonic versioned ring buffer so multiple SSE viewers never steal each other's terrain diffs
    this.terrainVersion = 0;
    this._diffLog = [];
    this._dirtySinceSave = false;

    this._packedFood = [];
    this._foodPackSig = null;
    this._foodPackVersion = 0;
    this._packedBrood = [];
    this._broodPackSig = null;
    this._broodPackVersion = 0;
    this._packedCorpses = [];
    this._corpsesPackSig = null;
    this._corpsesPackVersion = 0;
    this._chambersSig = null;
    this._chambersPackVersion = 0;
  }

  _resetPackCaches() {
    this._foodPackSig = null;
    this._foodPackVersion++;
    this._broodPackSig = null;
    this._broodPackVersion++;
    this._corpsesPackSig = null;
    this._corpsesPackVersion++;
    this._chambersSig = null;
    this._chambersPackVersion++;
  }

  _getPackedFood() {
    const food = this.colony.food;
    const prev = this._foodPackSig;
    if (prev && prev.length === food.length) {
      let same = true;
      for (let i = 0; i < food.length; i++) {
        const f = food[i];
        const s = prev[i];
        if (
          s.id !== f.id || s.t !== f.type || s.x !== f.x || s.y !== f.y ||
          s.z !== f.z || s.m !== f.mass || s.mm !== f.maxMass ||
          s.sp !== f.spoiled || s.sr !== f.stored || s.cb !== f.carriedBy
        ) {
          same = false;
          break;
        }
      }
      if (same) return this._packedFood;
    }
    const nextPacked = new Array(food.length);
    const nextSig = new Array(food.length);
    for (let i = 0; i < food.length; i++) {
      const f = food[i];
      nextPacked[i] = this._packFood(f);
      nextSig[i] = {
        id: f.id, t: f.type, x: f.x, y: f.y, z: f.z,
        m: f.mass, mm: f.maxMass, sp: f.spoiled, sr: f.stored, cb: f.carriedBy,
      };
    }
    this._packedFood = nextPacked;
    this._foodPackSig = nextSig;
    this._foodPackVersion++;
    return nextPacked;
  }

  _getPackedBrood() {
    const brood = this.colony.brood;
    const prev = this._broodPackSig;
    if (prev && prev.length === brood.length) {
      let same = true;
      for (let i = 0; i < brood.length; i++) {
        const b = brood[i];
        const s = prev[i];
        if (
          s.id !== b.id || s.s !== b.stage || s.x !== b.x || s.y !== b.y ||
          s.z !== b.z || s.p !== b.progress || s.n !== b.nutrition || s.cb !== b.carriedBy
        ) {
          same = false;
          break;
        }
      }
      if (same) return this._packedBrood;
    }
    const nextPacked = new Array(brood.length);
    const nextSig = new Array(brood.length);
    for (let i = 0; i < brood.length; i++) {
      const b = brood[i];
      nextPacked[i] = this._packBrood(b);
      nextSig[i] = {
        id: b.id, s: b.stage, x: b.x, y: b.y, z: b.z,
        p: b.progress, n: b.nutrition, cb: b.carriedBy,
      };
    }
    this._packedBrood = nextPacked;
    this._broodPackSig = nextSig;
    this._broodPackVersion++;
    return nextPacked;
  }

  _getPackedCorpses() {
    const corpses = this.colony.corpses;
    const prev = this._corpsesPackSig;
    if (prev && prev.length === corpses.length) {
      let same = true;
      for (let i = 0; i < corpses.length; i++) {
        const c = corpses[i];
        const s = prev[i];
        if (
          s.id !== c.id || s.c !== c.caste || s.x !== c.x || s.y !== c.y ||
          s.z !== c.z || s.a !== c.angle || s.om !== c.onMidden || s.cb !== c.carriedBy
        ) {
          same = false;
          break;
        }
      }
      if (same) return this._packedCorpses;
    }
    const nextPacked = new Array(corpses.length);
    const nextSig = new Array(corpses.length);
    for (let i = 0; i < corpses.length; i++) {
      const c = corpses[i];
      nextPacked[i] = this._packCorpse(c);
      nextSig[i] = {
        id: c.id, c: c.caste, x: c.x, y: c.y, z: c.z,
        a: c.angle, om: c.onMidden, cb: c.carriedBy,
      };
    }
    this._packedCorpses = nextPacked;
    this._corpsesPackSig = nextSig;
    this._corpsesPackVersion++;
    return nextPacked;
  }

  _refreshChambersVersion() {
    const chs = this.world.chambers;
    const prev = this._chambersSig;
    if (prev && prev.length === chs.length) {
      let same = true;
      for (let i = 0; i < chs.length; i++) {
        const c = chs[i];
        const s = prev[i];
        if (
          s.id !== c.id || s.type !== c.type || s.x !== c.x || s.y !== c.y ||
          s.rx !== c.rx || s.ry !== c.ry || s.floorY !== c.floorY
        ) {
          same = false;
          break;
        }
      }
      if (same) return this._chambersPackVersion;
    }
    this._chambersSig = chs.map((c) => ({
      id: c.id, type: c.type, x: c.x, y: c.y, rx: c.rx, ry: c.ry, floorY: c.floorY,
    }));
    this._chambersPackVersion++;
    return this._chambersPackVersion;
  }

  getPackVersions() {
    this._getPackedFood();
    this._getPackedBrood();
    this._getPackedCorpses();
    this._refreshChambersVersion();
    return {
      food: this._foodPackVersion,
      brood: this._broodPackVersion,
      corpses: this._corpsesPackVersion,
      chambers: this._chambersPackVersion,
    };
  }

  initNewColony(seed = null) {
    if (seed !== null) {
      this.rng = new Mulberry32(seed);
    }
    const now = Date.now();
    this.world.generateInitialTerrain(this.rng);
    this.colony.initStarterColony(this.world, this.rng, now);
    this.tickCount = 0;
    this.simTimeSec = 0;
    this.startWallMs = now;
    this.terrainVersion++;
    this._diffLog = [];
    this._dirtySinceSave = true;
    this._resetPackCaches();
  }

  step(dtSec, wallDate = new Date()) {
    if (!Number.isFinite(dtSec) || dtSec <= 0) return;

    const env = computeEnvironment(wallDate);
    this.world.stepEnvironment(dtSec, env.tempC);
    this.colony.step(this.world, dtSec, this.rng, env, wallDate.getTime());

    this.simTimeSec += dtSec;
    this.tickCount++;
    this._dirtySinceSave = true;

    const dirty = this.world.flushDirtyCells();
    if (dirty && dirty.length > 0) {
      this.terrainVersion++;
      this._diffLog.push({ v: this.terrainVersion, cells: dirty });
      if (this._diffLog.length > SIM_DEFAULTS.DIFF_LOG_MAX) {
        this._diffLog.shift();
      }
    }
  }

  feed(type, xMM, wallMs = Date.now()) {
    const items = this.colony.addFood(this.world, type, xMM, this.rng, wallMs);
    this._dirtySinceSave = true;
    return items;
  }

  applyStimulus(stimulus, wallDate = new Date()) {
    const env = computeEnvironment(wallDate);
    return this.colony.applyStimulus(this.world, stimulus, this.rng, env, wallDate.getTime());
  }

  getEnvironment(wallDate = new Date()) {
    return computeEnvironment(wallDate);
  }

  getTerrainDiffsSince(clientVersion) {
    if (clientVersion >= this.terrainVersion) {
      return { resync: false, diffs: [], latestVersion: this.terrainVersion };
    }
    if (this._diffLog.length === 0) {
      // A full reset/load happened which bumped terrainVersion without populating diffs
      return { resync: true, diffs: [], latestVersion: this.terrainVersion };
    }
    const oldestV = this._diffLog[0].v;
    if (clientVersion < oldestV - 1) {
      return { resync: true, diffs: [], latestVersion: this.terrainVersion };
    }
    const cells = [];
    for (const entry of this._diffLog) {
      if (entry.v > clientVersion) {
        for (let i = 0; i < entry.cells.length; i++) {
          cells.push(entry.cells[i]);
        }
      }
    }
    return { resync: false, diffs: cells, latestVersion: this.terrainVersion };
  }

  getStateSnapshot(viewerCount = 0) {
    const now = new Date();
    return {
      version: 1,
      world: {
        widthMM: WORLD.WIDTH_MM,
        heightMM: WORLD.HEIGHT_MM,
        surfaceYMM: WORLD.SURFACE_Y_MM,
        gridW: WORLD.GRID_W,
        gridH: WORLD.GRID_H,
        fieldW: WORLD.FIELD_W,
        fieldH: WORLD.FIELD_H,
        entranceX: this.world.entranceX,
        middenX: this.world.middenX,
        waterDish: this.world.waterDish ? { ...this.world.waterDish } : null,
        chambers: this.world.chambers,
      },
      simTimeSec: this.simTimeSec,
      tickCount: this.tickCount,
      timeScale: this.timeScale,
      startWallMs: this.startWallMs,
      lastSavedWallMs: this.lastSavedWallMs,
      saveGeneration: this.saveGeneration,
      terrainVersion: this.terrainVersion,
      viewerCount,
      env: computeEnvironment(now),
      summary: this.colony.getSummary(this.world),
      ants: this.colony.ants.map((a) => this._packAnt(a)),
      brood: this.colony.brood.map((b) => this._packBrood(b)),
      food: this.colony.food.map((f) => this._packFood(f)),
      corpses: this.colony.corpses.map((c) => this._packCorpse(c)),
      events: this.colony.events,
    };
  }

  getClientTickPayload(clientTerrainVersion = this.terrainVersion, viewerCount = 0, includeOverlays = false, opts = null) {
    const now = new Date();
    const diffInfo = this.getTerrainDiffsSince(clientTerrainVersion);
    const includeFood = !opts || opts.includeFood !== false;
    const includeBrood = !opts || opts.includeBrood !== false;
    const includeCorpses = !opts || opts.includeCorpses !== false;
    const includeChambers = !opts || opts.includeChambers !== false;
    const packedFood = this._getPackedFood();
    const packedBrood = this._getPackedBrood();
    const packedCorpses = this._getPackedCorpses();
    this._refreshChambersVersion();
    const payload = {
      t: now.getTime(),
      simTimeSec: this.simTimeSec,
      tickCount: this.tickCount,
      terrainVersion: diffInfo.latestVersion,
      resyncTerrain: diffInfo.resync,
      diffs: diffInfo.diffs.length > 0 ? diffInfo.diffs : undefined,
      viewerCount,
      env: computeEnvironment(now),
      lastSavedWallMs: this.lastSavedWallMs,
      saveGeneration: this.saveGeneration,
      summary: this.colony.getSummary(this.world),
      ants: this.colony.ants.map((a) => this._packAnt(a)),
      waterDish: this.world.waterDish ? { ...this.world.waterDish } : null,
    };
    if (includeBrood) payload.brood = packedBrood;
    if (includeFood) payload.food = packedFood;
    if (includeCorpses) payload.corpses = packedCorpses;
    if (includeChambers) payload.chambers = this.world.chambers;
    if (includeOverlays) {
      payload.overlays = this.world.getQuantizedOverlays();
    }
    return payload;
  }

  _packAnt(a) {
    const packed = {
      id: a.id,
      c: a.caste,
      x: Math.round(a.x * 100) / 100,
      y: Math.round(a.y * 100) / 100,
      z: Math.round((a.z ?? 0) * 100) / 100,
      a: Math.round(a.angle * 1000) / 1000,
      fl: a.facingLeft ? 1 : 0,
      ha: Math.round((a.headAngle ?? a.angle) * 1000) / 1000,
      ga: Math.round((a.gasterAngle ?? a.angle) * 1000) / 1000,
      sp: Math.round((Number.isFinite(a._visSpeed) ? a._visSpeed : a.speed) * 100) / 100,
      lp: Math.round(a.legPhase * 100) / 100,
      tp: a.turnProgress >= 0 ? Math.round(a.turnProgress * 1000) / 1000 : -1,
      age: Math.round(a.ageSec),
      e: Math.round(a.energy * 1000) / 1000,
      cc: Math.round(a.cropCarbs * 1000) / 1000,
      cp: Math.round(a.cropProtein * 1000) / 1000,
      h: Math.round(a.hydration * 1000) / 1000,
      st: a.state,
      ca: a.carrying,
      cm: a.carryingMeta,
      pid: a.partnerId,
      isCallow: a.caste === CASTE.WORKER && a.ageSec < 36 * 3600,
    };
    if (a.turnProgress >= 0) {
      packed.td = a.turnDir === 1 ? 1 : -1;
      packed.tf = Math.round((a.turnFromAngle ?? a.angle) * 1000) / 1000;
      packed.tt = Math.round((a.turnToAngle ?? a.angle) * 1000) / 1000;
      packed.tfl = a.turnFromFacingLeft ? 1 : 0;
      packed.ta = Math.round((a.turnArcScale ?? 1.0) * 100) / 100;
      packed.tr = Math.round((a.turnRadius ?? (a.caste === CASTE.QUEEN ? 2.2 : 2.0)) * 100) / 100;
    }
    if ((a.alarmTimer || 0) > 0.05) {
      packed.al = 1;
    }
    if ((a.pauseKind || 0) > 0) {
      packed.pa = a.pauseKind;
    }
    if (a.surfacePlane === 1 || a.surfacePlane === -1) {
      packed.sf = a.surfacePlane;
    }
    if (a._feelerActive && (a.pauseKind || 0) === 0 && a.state !== 'EXCAVATE_DIG' && a.state !== 'TROPHALLAXIS') {
      packed.fe = 1;
    }
    if (a.state === 'TROPHALLAXIS') {
      if (a._trophRole === 1 || a._trophRole === 2) packed.tfr = a._trophRole;
      if (Number.isFinite(a._trophProgress)) {
        packed.tfp = Math.round(Math.max(0, Math.min(1, a._trophProgress)) * 1000) / 1000;
      }
      if (a._trophKind === 1 || a._trophKind === 2) packed.tfk = a._trophKind;
    }
    const fr = getAntFrameReadOnly(a);
    const q = frameToThreeQuat(fr.fx, fr.fy, fr.fz, fr.nx, fr.ny, fr.nz);
    packed.q = [
      Math.round(q[0] * 10000) / 10000,
      Math.round(q[1] * 10000) / 10000,
      Math.round(q[2] * 10000) / 10000,
      Math.round(q[3] * 10000) / 10000,
    ];
    if (Number.isFinite(a.headPitch)) packed.hb = Math.round(a.headPitch * 1000) / 1000;
    if (Number.isFinite(a.gasterPitch)) packed.gb = Math.round(a.gasterPitch * 1000) / 1000;
    if (Number.isFinite(a.headYaw) && Math.abs(a.headYaw) > 0.005) packed.hy = Math.round(a.headYaw * 1000) / 1000;
    if (Number.isFinite(a.gasterYaw) && (Math.abs(a.gasterYaw) > 0.005 || (a.turnProgress ?? -1) >= 0)) {
      packed.gy = Math.round(a.gasterYaw * 1000) / 1000;
    }
    return packed;
  }

  _packBrood(b) {
    const out = {
      id: b.id,
      s: b.stage,
      x: Math.round(b.x * 100) / 100,
      y: Math.round(b.y * 100) / 100,
      p: Math.round(b.progress * 100) / 100,
      n: Math.round(b.nutrition * 100) / 100,
      cb: b.carriedBy,
    };
    if (Number.isFinite(b.z)) {
      out.z = Math.round(b.z * 100) / 100;
    }
    return out;
  }

  _packFood(f) {
    const out = {
      id: f.id,
      t: f.type,
      x: Math.round(f.x * 100) / 100,
      y: Math.round(f.y * 100) / 100,
      m: Math.round(f.mass * 100) / 100,
      mm: f.maxMass,
      sp: f.spoiled,
      sr: f.stored,
      cb: f.carriedBy,
    };
    if (Number.isFinite(f.z)) {
      out.z = Math.round(f.z * 100) / 100;
    }
    return out;
  }

  _packCorpse(c) {
    const out = {
      id: c.id,
      c: c.caste,
      x: Math.round(c.x * 100) / 100,
      y: Math.round(c.y * 100) / 100,
      a: Math.round(c.angle * 100) / 100,
      om: c.onMidden,
      cb: c.carriedBy,
    };
    if (Number.isFinite(c.z)) {
      out.z = Math.round(c.z * 100) / 100;
    }
    return out;
  }

  exportSnapshot() {
    return {
      meta: {
        format: 'antfarm-v1',
        savedAtWallMs: Date.now(),
        startWallMs: this.startWallMs,
        simTimeSec: this.simTimeSec,
        tickCount: this.tickCount,
        rngState: this.rng.getState(),
        worldMeta: this.world.getMetadata(),
        colony: this.colony.serialize(),
      },
      worldBinary: this.world.serializeBinary(),
    };
  }

  importSnapshot(snapshot, saveGeneration = 0) {
    const { meta, worldBinary } = snapshot;
    this.world.setMetadata(meta.worldMeta || {});
    this.world.deserializeBinary(worldBinary);
    this.world.purgeUndergroundSpoil(false);
    this.world.settleDetachedSoilGrains(false);
    this.world.relaxSpoilSlopes(40, false);
    this.colony.deserialize(meta.colony || {});
    this.colony.sanitizeLoadedState(this.world);
    this.rng.setState(meta.rngState ?? 0x51a7f00d);
    this.simTimeSec = meta.simTimeSec ?? 0;
    this.tickCount = meta.tickCount ?? 0;
    this.startWallMs = meta.startWallMs ?? Date.now();
    this.lastSavedWallMs = meta.savedAtWallMs ?? Date.now();
    this.saveGeneration = saveGeneration;
    this.terrainVersion++;
    this._diffLog = [];
    this._dirtySinceSave = false;
    this._resetPackCaches();
  }
}
