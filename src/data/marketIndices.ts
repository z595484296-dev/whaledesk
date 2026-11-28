import { MARKET_INDICES, type MarketIndexSnapshot } from './aSharesData';

import { tencentPayload } from './quoteFeed';

const ids = ['sh000001', 'sz399001', 'sz399006', 'sh000688', 'sh000300'];
const coreIds = new Set(['sh000001', 'sz399006', 'sh000300']);
let cached = MARKET_INDICES;
let expiresAt = 0;
let pending: Promise<MarketIndexSnapshot[]> | undefined;

function snapshot(base: MarketIndexSnapshot): MarketIndexSnapshot {
  return base;
}

async function readQuotes(): Promise<MarketIndexSnapshot[]> {
  const response = await fetch('https://qt.gtimg.cn/q=' + ids.join(','), { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw Error('指数报价不可用');
  const text = new TextDecoder('gbk').decode(await response.arrayBuffer());
  return MARKET_INDICES.map((base, i) => {
    const fields = text.split('v_' + ids[i] + '="')[1]?.split('"')[0].split('~');
    if (fields?.[2] !== base.code) return snapshot(base);
    const price = Number(fields[3]);
    const changePct = Number(fields[32]);
    if (!(price > 0) || !Number.isFinite(price) || !fields[32]?.trim() || !Number.isFinite(changePct)) return snapshot(base);
    const amount = Number(fields[37]);
    if (!fields[37]?.trim() || !Number.isFinite(amount) || amount < 0) return snapshot(base);
    return { ...base, source: 'tencent', price, changePct, amountBillion: amount / 10000 };
  });
}

async function readTrend(id: string, base: MarketIndexSnapshot): Promise<number[] | undefined> {
  if (!coreIds.has(id)) return undefined;
  try {
    const data = await tencentPayload('newfqkline/get?param='+id+',day,,,30,',id);
    if (data?.qt?.[id]?.[2] !== base.code || !Array.isArray(data.day)) return undefined;
    const closes: number[] = [];
    for (const row of data.day) {
      const raw = Array.isArray(row) ? row[2] : undefined;
      if (typeof raw !== 'string' && typeof raw !== 'number') continue;
      const close = Number(raw);
      if (Number.isFinite(close) && close > 0) closes.push(close);
    }
    return closes.length >= 2 ? closes.slice(-30) : undefined;
  } catch {
    return undefined;
  }
}

export async function readIndices(): Promise<MarketIndexSnapshot[]> {
  if (Date.now() < expiresAt) return cached;
  pending ??= Promise.all([
    readQuotes().catch(() => MARKET_INDICES.map(snapshot)),
    Promise.all(MARKET_INDICES.map((base, i) => readTrend(ids[i], base))),
  ]).then(([quotes, trends]) => {
    cached = quotes.map((quote, i) => quote.source === 'tencent' && trends[i] ? { ...quote, trend: trends[i] } : quote);
    const hasQuote = quotes.some(quote => quote.source === 'tencent');
    expiresAt = Date.now() + (hasQuote ? 60000 : 15000);
    return cached;
  }).finally(() => { pending = undefined; });
  return pending;
}
