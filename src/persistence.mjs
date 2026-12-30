import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const gzipAsync = promisify(zlib.gzip);

const MAGIC = Buffer.from('ANTF', 'ascii');
const FORMAT_VERSION = 1;
// Header: 4 (magic) + 2 (version) + 4 (generation) + 32 (sha256 of gzipped payload) = 42 bytes
const HEADER_SIZE = 42;
const SLOT_FILES = ['slot-a.antfarm', 'slot-b.antfarm'];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

async function fsyncDirectoryBestEffort(dirPath) {
  let fh;
  try {
    fh = await fs.open(dirPath, 'r');
    await fh.sync();
  } catch (err) {
    // macOS APFS and some virtual filesystems return EINVAL/EPERM/ENOTSUP on directory fsync
    if (err && (err.code === 'EINVAL' || err.code === 'EPERM' || err.code === 'ENOTSUP' || err.code === 'EBADF')) {
      return;
    }
    throw err;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

export class PersistenceManager {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.generation = 0;
    this._saveQueue = Promise.resolve();
  }

  async ensureDir() {
    await fs.mkdir(this.dataDir, { recursive: true });
  }

  encode(snapshot, generation) {
    const metaJson = Buffer.from(JSON.stringify(snapshot.meta), 'utf8');
    const lenPrefix = Buffer.allocUnsafe(4);
    lenPrefix.writeUInt32LE(metaJson.length, 0);

    const rawPayload = Buffer.concat([lenPrefix, metaJson, snapshot.worldBinary]);
    const gzPayload = zlib.gzipSync(rawPayload, { level: 6 });
    const digest = sha256(gzPayload);

    const header = Buffer.allocUnsafe(HEADER_SIZE);
    MAGIC.copy(header, 0);
    header.writeUInt16LE(FORMAT_VERSION, 4);
    header.writeUInt32LE(generation >>> 0, 6);
    digest.copy(header, 10);

    return Buffer.concat([header, gzPayload]);
  }

  async encodeAsync(snapshot, generation) {
    const metaJson = Buffer.from(JSON.stringify(snapshot.meta), 'utf8');
    const lenPrefix = Buffer.allocUnsafe(4);
    lenPrefix.writeUInt32LE(metaJson.length, 0);

    const rawPayload = Buffer.concat([lenPrefix, metaJson, snapshot.worldBinary]);
    const gzPayload = await gzipAsync(rawPayload, { level: 3 });
    const digest = sha256(gzPayload);

    const header = Buffer.allocUnsafe(HEADER_SIZE);
    MAGIC.copy(header, 0);
    header.writeUInt16LE(FORMAT_VERSION, 4);
    header.writeUInt32LE(generation >>> 0, 6);
    digest.copy(header, 10);

    return Buffer.concat([header, gzPayload]);
  }

  decode(fileBuf) {
    if (!fileBuf || fileBuf.length < HEADER_SIZE + 10) {
      throw new Error('Checkpoint file too short');
    }
    if (!fileBuf.subarray(0, 4).equals(MAGIC)) {
      throw new Error('Invalid magic header');
    }
    const version = fileBuf.readUInt16LE(4);
    if (version !== FORMAT_VERSION) {
      throw new Error(`Unsupported checkpoint version: ${version}`);
    }
    const generation = fileBuf.readUInt32LE(6);
    const expectedHash = fileBuf.subarray(10, 42);
    const gzPayload = fileBuf.subarray(HEADER_SIZE);
    const actualHash = sha256(gzPayload);

    if (!expectedHash.equals(actualHash)) {
      throw new Error('SHA-256 checksum mismatch (corrupted or truncated checkpoint)');
    }

    const rawPayload = zlib.gunzipSync(gzPayload);
    if (rawPayload.length < 4) {
      throw new Error('Corrupted inner payload');
    }
    const metaLen = rawPayload.readUInt32LE(0);
    if (4 + metaLen > rawPayload.length) {
      throw new Error('Invalid metadata length inside checkpoint');
    }
    const metaStr = rawPayload.subarray(4, 4 + metaLen).toString('utf8');
    const meta = JSON.parse(metaStr);
    const worldBinary = Buffer.from(rawPayload.subarray(4 + metaLen));

    return {
      generation,
      snapshot: { meta, worldBinary },
    };
  }

  /**
   * Serializes concurrent saves onto a single-flight queue and alternates A/B slots atomically.
   */
  save(snapshot) {
    const run = async () => {
      await this.ensureDir();
      const nextGen = (this.generation + 1) >>> 0;
      const slotName = nextGen % 2 === 1 ? SLOT_FILES[0] : SLOT_FILES[1];
      const finalPath = path.join(this.dataDir, slotName);
      const tmpPath = `${finalPath}.tmp`;

      const encoded = await this.encodeAsync(snapshot, nextGen);

      let fh;
      try {
        fh = await fs.open(tmpPath, 'w', 0o644);
        await fh.writeFile(encoded);
        await fh.sync();
      } finally {
        if (fh) await fh.close();
      }

      await fs.rename(tmpPath, finalPath);
      await fsyncDirectoryBestEffort(this.dataDir);
      this.generation = nextGen;
      return {
        slot: slotName,
        path: finalPath,
        generation: nextGen,
        bytes: encoded.length,
        savedAtWallMs: snapshot.meta.savedAtWallMs ?? Date.now(),
      };
    };

    const resultPromise = this._saveQueue.then(run, run);
    this._saveQueue = resultPromise.catch(() => {});
    return resultPromise;
  }

  async loadLatest() {
    await this.ensureDir();
    const valid = [];
    const errors = [];

    for (const slotName of SLOT_FILES) {
      const fullPath = path.join(this.dataDir, slotName);
      try {
        const buf = await fs.readFile(fullPath);
        const decoded = this.decode(buf);
        valid.push({ slot: slotName, ...decoded });
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        errors.push({ slot: slotName, error: err.message });
      }
    }

    if (valid.length === 0) {
      if (errors.length > 0) {
        console.warn('[persistence] No valid checkpoint recovered:', errors);
      }
      return null;
    }

    valid.sort((a, b) => b.generation - a.generation);
    const chosen = valid[0];
    this.generation = chosen.generation;

    if (errors.length > 0) {
      console.warn(
        `[persistence] Recovered from ${chosen.slot} (gen ${chosen.generation}) after corrupted slot(s):`,
        errors
      );
    }

    return chosen;
  }
}
