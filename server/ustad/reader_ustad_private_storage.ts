import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import * as fs from 'fs/promises';
import path from 'path';
import { storageRoot } from '../common/storage-paths.js';
import { HttpError } from '../errors.js';

export const USTAD_MAX_CLIP_BYTES = 8 * 1024 * 1024;
export const USTAD_PRIVATE_ROOT = path.join(path.dirname(path.resolve(storageRoot)), `${path.basename(storageRoot)}-ustad-private`);
export type UstadAudioInspection = { bytes: number; sha256: string; mimeType: string };
export interface UstadPrivateStorage {
  prepare(key: string): Promise<string>;
  inspect(key: string): Promise<UstadAudioInspection>;
  promote(key: string): Promise<void>;
  remove(key: string): Promise<void>;
  audioPath(key: string, bytes: number): Promise<string>;
}

function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  return !relative || !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

export function normalizeUstadMime(value: string): string | null {
  const mime = value.trim().toLowerCase();
  return /^audio\/(webm|mp4|ogg)(?:\s*;\s*codecs\s*=\s*"?[a-z0-9., -]+"?)?$/.test(mime)
    ? mime.split(';')[0].trim() : null;
}

export function detectUstadContainer(header: Buffer): string | null {
  if (header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4';
  if (header.length >= 12 && header.readUInt32BE(0) === 0x1a45dfa3 && header.includes(Buffer.from('webm'))) return 'audio/webm';
  if (header.length >= 12 && header.toString('ascii', 0, 4) === 'OggS' &&
      (header.includes(Buffer.from('OpusHead')) || header.includes(Buffer.from('vorbis')))) return 'audio/ogg';
  return null;
}

export class DiskUstadPrivateStorage implements UstadPrivateStorage {
  private async directory(name: 'incoming' | 'clips') {
    if (inside(path.resolve(storageRoot), USTAD_PRIVATE_ROOT)) throw new Error('Private audio must remain outside public assets.');
    await fs.mkdir(USTAD_PRIVATE_ROOT, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(USTAD_PRIVATE_ROOT)).isDirectory() || (await fs.lstat(USTAD_PRIVATE_ROOT)).isSymbolicLink()) throw new Error('Invalid private audio directory.');
    const actualPublic = await fs.realpath(storageRoot);
    const actualPrivate = await fs.realpath(USTAD_PRIVATE_ROOT);
    if (inside(actualPublic, actualPrivate)) throw new Error('Private audio resolves inside public assets.');
    const directory = path.join(USTAD_PRIVATE_ROOT, name);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid private audio directory.');
    return directory;
  }

  private async file(key: string, name: 'incoming' | 'clips') {
    if (!/^[a-f0-9]{32}$/.test(key)) throw new HttpError(400, 'Invalid private recording.');
    return path.join(await this.directory(name), key);
  }

  async prepare(key: string) {
    const target = await this.file(key, 'incoming');
    const space = await fs.statfs(path.dirname(target));
    if (Number(space.bavail) * Number(space.bsize) < USTAD_MAX_CLIP_BYTES + 1024 * 1024 * 1024) {
      throw new HttpError(503, 'Recording storage is temporarily full.');
    }
    const file = await fs.open(target, 'wx', 0o600);
    await file.close();
    return target;
  }

  async inspect(key: string): Promise<UstadAudioInspection> {
    const file = await this.file(key, 'incoming');
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > USTAD_MAX_CLIP_BYTES) {
      throw new HttpError(413, 'Choose a recording of at most 8 MiB.');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    let header = Buffer.alloc(0);
    for await (const chunk of createReadStream(file)) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > USTAD_MAX_CLIP_BYTES) throw new HttpError(413, 'Choose a recording of at most 8 MiB.');
      if (header.length < 4096) header = Buffer.concat([header, buffer.subarray(0, 4096 - header.length)]);
      hash.update(buffer);
    }
    const mimeType = detectUstadContainer(header);
    if (!mimeType) throw new HttpError(400, 'Choose a supported WebM, M4A/MP4 or Ogg recording.');
    return { bytes, sha256: hash.digest('hex'), mimeType };
  }

  async promote(key: string) {
    const target = await this.file(key, 'clips');
    try { await fs.lstat(target); throw new HttpError(409, 'This recording is already stored.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await fs.rename(await this.file(key, 'incoming'), target);
  }

  async remove(key: string) {
    for (const directory of ['incoming', 'clips'] as const) {
      try { await fs.unlink(await this.file(key, directory)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }

  async audioPath(key: string, bytes: number) {
    const target = await this.file(key, 'clips');
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== bytes || bytes > USTAD_MAX_CLIP_BYTES) {
      throw new HttpError(404, 'This recording is unavailable.');
    }
    return target;
  }
}
