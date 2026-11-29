import { daysBetween, shiftDay } from './scores/time';

// The owner's normal for a signal, how a day sits against it, and the same week last year, from per-day aggregates the
// health plane returns (waldo.health_daily_read). Values live only in the turn that asked; nothing here stores or logs them.
export type DailyRow = Readonly<{ source: string; signal: string; method?: string | null; day: string; n: number; mean: number | null; sum: number | null; newest?: number | null }>;
export type Fold = 'sum' | 'mean' | 'newest';
const valueOf = (row: DailyRow, fold: Fold): number | null => fold === 'sum' ? row.sum : fold === 'mean' ? row.mean : row.newest ?? null;
export type Baseline = Readonly<{
  signal: string; source: string | null; method: string | null; day: string; value: number | null;
  // Median and median absolute deviation of the window before `day`; null below MIN_DAYS days with a value.
  normal: Readonly<{ median: number; mad: number; days: number; window_days: number }> | null;
  // (value - median) / (1.4826 * MAD): a robust z. Null without a value, a normal, or any spread.
  deviation: number | null;
  // Mean over the seven days centred on the same weekday 52 weeks back; null when no day there has a value
  // (retention ends at 90 days until the longer-retention amendment ships).
  last_year: Readonly<{ mean: number; days: number }> | null;
}>;

export const BASELINE_WINDOW_DAYS = 28;
const MIN_DAYS = 7;
export const BASELINE_READ_DAYS = 371;

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const round = (value: number) => Math.round(value * 100) / 100;

// One source and one method per signal, as get_health reads (methods are never blended): the pair with the most days.
const keyOf = (row: DailyRow) => JSON.stringify([row.source, row.method ?? null]);
const pickSeries = (rows: readonly DailyRow[]): string | null => {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(keyOf(row), (counts.get(keyOf(row)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
};

export const baselineFor = (rows: readonly DailyRow[], signal: string, fold: Fold, day: string, windowDays = BASELINE_WINDOW_DAYS): Baseline => {
  const own = rows.filter(row => row.signal === signal && row.n > 0 && valueOf(row, fold) !== null);
  const series = pickSeries(own);
  const [source, method] = series ? JSON.parse(series) as [string, string | null] : [null, null];
  const byDay = new Map(own.filter(row => keyOf(row) === series).map(row => [row.day, valueOf(row, fold)!] as const));
  const value = byDay.get(day) ?? null;
  const window = [...byDay.entries()].filter(([d]) => { const back = daysBetween(d, day); return back >= 1 && back <= windowDays; }).map(([, v]) => v);
  const normal = window.length >= MIN_DAYS ? (() => { const m = median(window); return { median: round(m), mad: round(median(window.map(v => Math.abs(v - m)))), days: window.length, window_days: windowDays }; })() : null;
  const deviation = value !== null && normal && normal.mad > 0 ? round((value - normal.median) / (1.4826 * normal.mad)) : null;
  const centre = shiftDay(day, -364);
  const year = [-3, -2, -1, 0, 1, 2, 3].map(offset => byDay.get(shiftDay(centre, offset))).filter((v): v is number => v !== undefined);
  return { signal, source, method, day, value: value === null ? null : round(value), normal, deviation, last_year: year.length ? { mean: round(year.reduce((a, b) => a + b, 0) / year.length), days: year.length } : null };
};
