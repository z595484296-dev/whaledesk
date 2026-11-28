import { readFile, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

export const cacheDir = () =>
  process.env.WHALEDESK_DAILY_CACHE_DIR || join(homedir(), '.whaledesk', 'daily-cache-v2');
export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}
export async function atomicJson(path: string, value: unknown, signal?: AbortSignal) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID() + '.part';
  try {
    await writeFile(tmp, JSON.stringify(value), { signal, flag: 'wx' });
    signal?.throwIfAborted();
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
