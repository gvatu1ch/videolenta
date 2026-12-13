import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { describeRange } from '../range.js';
import { byteCounter } from '../count.js';

async function removeQuiet(file) {
  await fsp.rm(file, { force: true }).catch(() => {});
}

export async function createDiskStorage(config) {
  const root = config.dataDir;
  await Promise.all(
    ['videos', 'thumbs', 'avatars', 'meta'].map((dir) => fsp.mkdir(path.join(root, dir), { recursive: true })),
  );

  function resolve(key) {
    const full = path.resolve(root, key);
    const rel = path.relative(root, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      const err = new Error('bad key');
      err.code = 'BAD_KEY';
      throw err;
    }
    return full;
  }

  return {
    kind: 'disk',

    async putStream(key, source) {
      const full = resolve(key);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const tmp = `${full}.partial`;
      const counter = byteCounter();
      try {
        await pipeline(source, counter.stream, fs.createWriteStream(tmp));
        await fsp.rename(tmp, full);
        return counter.bytes;
      } catch (err) {
        await removeQuiet(tmp);
        throw err;
      }
    },

    async putBuffer(key, buffer) {
      const full = resolve(key);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const tmp = `${full}.partial`;
      await fsp.writeFile(tmp, buffer);
      await fsp.rename(tmp, full);
    },

    async remove(key) {
      await removeQuiet(resolve(key));
    },

    async open(key, rangeHeader) {
      const full = resolve(key);
      let size;
      try {
        size = (await fsp.stat(full)).size;
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
      const desc = describeRange(size, rangeHeader);
      if (desc.unsatisfiable) return { unsatisfiable: true, size };
      const stream = size === 0
        ? fs.createReadStream(full)
        : fs.createReadStream(full, { start: desc.start, end: desc.end });
      return { ...desc, stream };
    },

    async readJson(key) {
      let text;
      try {
        text = await fsp.readFile(resolve(key), 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return { value: null, etag: null };
        throw err;
      }
      try {
        return { value: JSON.parse(text), etag: null };
      } catch {
        const err = new Error('Повреждён каталог видео');
        err.code = 'CORRUPT_META';
        throw err;
      }
    },

    async writeJson(key, value) {
      const full = resolve(key);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const tmp = `${full}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(value, null, 2));
      await fsp.rename(tmp, full);
    },
  };
}
