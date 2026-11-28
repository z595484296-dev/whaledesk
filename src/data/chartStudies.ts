import type { AdjustMode } from '../types';

export interface ChartStudySummary {
  id: string;
  code: string;
  name: string;
  adj: AdjustMode;
  start: string;
  end: string;
  created: string;
  strategy: string;
  answered: boolean;
}

export interface ChartStudy extends Omit<ChartStudySummary, 'answered'> {
  count: number;
  low: number;
  high: number;
  answer?: string;
  formula?:ReturnType<typeof import('../engine/dailyFormula').dailyLevels>;
  checks: {key: string; name: string; rule: string; value: string | null; pass: boolean | null}[];
}

