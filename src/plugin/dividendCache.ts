import { join } from 'node:path';
import type { DividendMap } from '../data/dailyRows';
import { dayMs, validDay } from '../data/dailyRows';
import { atomicJson, cacheDir, readJson } from './cacheFiles';

interface Store {
  source: 'parquet' | 'eastmoney';
  asOf: string;
  updatedAt: string;
  events: DividendMap;
  coverage?: Record<string, { asOf: string; updatedAt: string }>;
}
const empty: Store = { source: 'eastmoney', asOf: '', updatedAt: '', events: {} };
const locks = new Map<string, Promise<void>>();
function current(stamp: string) {
  const age = Date.now() - Date.parse(stamp);
  return Number.isFinite(age) && age >= 0 && age <= 36 * 3600000;
}
export async function coveredDividends(ref?: string, dir = cacheDir()) {
  const doc = await readJson<Store>(join(dir, 'dividends.json'), empty);
  const covered: DividendMap = {};
  for (const [code, events] of Object.entries(doc.events)) {
    const period = doc.coverage?.[code];
    const end = period?.asOf ?? doc.asOf;
    const date = ref ?? end;
    if (!validDay(date) || !validDay(end) || !current(period?.updatedAt ?? doc.updatedAt)) continue;
    if (
      period
        ? period.asOf === date
        : doc.source === 'parquet' && date <= end && Date.parse(end) - Date.parse(date) < 450 * dayMs
    )
      covered[code] = events;
  }
  return covered;
}
export async function saveDividends(
  source: Store['source'],
  asOf: string,
  events: DividendMap,
  dir = cacheDir(),
  signal?: AbortSignal,
) {
  const path = join(dir, 'dividends.json');
  const task = (locks.get(path) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      signal?.throwIfAborted();
      const updatedAt = new Date().toISOString();
      if (source === 'parquet') {
        await atomicJson(path, { source, asOf, updatedAt, events }, signal);
        return;
      }
      const old = await readJson<Store | null>(path, null);
      const next: Store = old ?? { source, updatedAt, asOf, events: {}, coverage: {} };
      next.coverage ??= {};
      for (const [code, rows] of Object.entries(events)) {
        if (
          next.source === 'parquet' &&
          !next.coverage[code] &&
          next.events[code] &&
          current(next.updatedAt) &&
          next.asOf >= asOf
        )
          continue;
        next.events[code] = rows;
        next.coverage[code] = { asOf, updatedAt };
      }
      await atomicJson(path, next, signal);
    });
  locks.set(path, task);
  try {
    await task;
  } finally {
    if (locks.get(path) === task) locks.delete(path);
  }
}
