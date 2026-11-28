import type { Strategy } from '../types';

export const briefingEvidenceTypes = ['stock', 'strategy', 'announcement', 'simulation'] as const;
export const briefingCategories = ['强提醒', '形态突破', '业绩公告', '持仓预警', '行情异动'] as const;
export type BriefingEvidenceType = typeof briefingEvidenceTypes[number];
export type BriefingCategory = typeof briefingCategories[number];

export interface BriefingQuoteFact {
  code: string;
  name: string;
  date: string;
  close: number;
  changePct: number;
  volumeRatio5d: number | null;
  drawdownFrom2YHighPct: number | null;
  isSuspended: boolean;
}

interface Hit {
  code: string;
  name: string;
  close: number;
  changePct: number;
  boxAmplitudePct: number | null;
}
export interface BriefingStrategyHitFact {
  strategyId: string;
  strategyName: string;
  poolPreset: string;
  totalScanned: number;
  unavailableCount: number;
  reportPeriod: string | null;
  breakout: (Hit & { volumeRatio: number | null; profitGrowthPct: number | null; roePct: number | null })[];
  watching: (Hit & { distanceToUpperPct: number | null })[];
}
export interface BriefingAnnouncementFact {
  code: string;
  name: string;
  id: string;
  title: string;
  date: string;
  url: string;
}
export interface BriefingPositionAlertFact {
  strategyId: string;
  strategyName: string;
  code: string;
  name: string;
  avgCost: number;
  latestPrice: number | null;
  pnlPct: number | null;
  holdDays: number;
  maxHoldDays: number | null;
  stopLossPct: number | null;
  realFollowed: boolean;
  alertReason: string | null;
}
export interface BriefingSnapshot {
  id: string;
  collectedAt: string;
  dataDate: string | null;
  watchlistQuotes: BriefingQuoteFact[];
  strategyHits: BriefingStrategyHitFact[];
  announcements: BriefingAnnouncementFact[];
  positionAlerts: BriefingPositionAlertFact[];
  sources: {
    quotesOk: number;
    quotesFailed: string[];
    announcementsOk: number;
    announcementsFailed: string[];
    financialsLoaded: boolean;
    notes: string[];
  };
}
export interface DailyBriefingItem {
  priority: 1 | 2 | 3;
  category: BriefingCategory;
  urgent: boolean;
  title: string;
  reason: string;
  stockCode?: string;
  stockName?: string;
  strategyId?: string;
  strategyName?: string;
  evidenceType: BriefingEvidenceType;
  filingUrl?: string;
  filingTitle?: string;
}
export interface DailyBriefingRecord {
  id: string;
  snapshotId: string;
  generatedAt: string;
  dataDate: string | null;
  summary?: string;
  items: DailyBriefingItem[];
}
export const BRIEFING_SCHEDULE_SLOTS = [
  { slot: 'premarket', time: '09:15', label: '盘前' },
  { slot: 'midday', time: '11:35', label: '午间' },
  { slot: 'close', time: '15:10', label: '收盘后' },
] as const;
export type BriefingScheduleSlot = typeof BRIEFING_SCHEDULE_SLOTS[number]['slot'];
export interface BriefingScheduleConfig {
  enabled: boolean;
  slots: BriefingScheduleSlot[];
  catchUpMissed: boolean;
  skipWeekends: boolean;
}
export function defaultBriefingScheduleConfig(): BriefingScheduleConfig {
  return { enabled: true, slots: ['premarket', 'close'], catchUpMissed: true, skipWeekends: true };
}
export type BriefingScheduleOutcome = 'idle' | 'dispatched' | 'completed' | 'skipped_no_data' | 'skipped_unchanged' | 'error';
export interface BriefingScheduleState {
  config: BriefingScheduleConfig;
  lastAttemptSlotKey: string | null;
  lastCompletedSlotKey: string | null;
  lastDispatchedSnapshotId: string | null;
  lastDispatchedSlotKey: string | null;
  lastRunAt: string | null;
  lastOutcome: BriefingScheduleOutcome;
  lastMessage: string | null;
  lastMaterialFingerprint: string | null;
}
export type BriefingNextRun = {
  slot: BriefingScheduleSlot; date: string; time: string; label: string; displayText: string;
} | null;
export interface DailyBriefingEnvelope {
  briefing: DailyBriefingRecord | null;
  snapshot: BriefingSnapshot | null;
  schedule: BriefingScheduleState;
  nextRun: BriefingNextRun;
}

export interface BriefingCollectionInput {
  watchlistCodes?: string[];
  strategies?: Strategy[];
  positions?: {
    strategyId: string; strategyName: string; stockCode: string; stockName: string;
    avgCost: number; holdDays: number; buyDate?: string; maxHoldDays?: number | null;
    stopLossPct?: number | null; realFollowed?: boolean;
  }[];
}

export function describeBriefingSnapshot(snapshot: BriefingSnapshot): string {
  const hits = snapshot.strategyHits;
  const breakout = hits.reduce((n, s) => n + s.breakout.length, 0);
  const watching = hits.reduce((n, s) => n + s.watching.length, 0);
  return `自选行情 ${snapshot.watchlistQuotes.length} 只 · 策略突破 ${breakout} / 蓄势 ${watching} 只 · 巨潮公告 ${snapshot.announcements.length} 条 · 持仓状态 ${snapshot.positionAlerts.length} 条`;
}
