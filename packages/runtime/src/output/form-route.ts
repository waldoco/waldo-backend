import { appFormViewV1Schema } from '../../../contracts/src/app/screens';
import { daysFromSeries, noReadingsDay, storedFormOf } from '../health/producer';
import { formView } from '../health/scores/form-view';
import type { FeelBook } from '../health/feel';
import { sleepDebtTrend } from '../health/scores/sleep-debt';

// GET /app/v1/form: Form now, one curve to bedtime, the peak and trough windows, Weight by the hour beside it and how sure Form
// is (owner ruling: one score, no parts). Read live from the health plane's series for the owner's last 30 days; nothing is kept.
export const APP_FORM_PATH = '/app/v1/form';
export const APP_FORM_FEEL_PATH = '/app/v1/form/feel';
export const FORM_WINDOW_DAYS = 30;
export type FormRouteDeps = Readonly<{
  // health_series read (series_read) for the range and signals; the health plane's answer as it came.
  readSeries(range: Readonly<{ from: string; to: string; signals: readonly string[] }>): Promise<unknown>;
  // Today's busy spans across the owner's calendars, for Weight; null when they cannot be read.
  busy(): Promise<readonly Readonly<{ start: number; end: number }>[] | null>;
  timezone: string;
  now: number;
  // The health plane's stored row for a day (health_scores_read), as the producer reads it. With it, a form.v11 row is the
  // Form the screen shows (owner ruling 17: one Form from one row); without it, or with any other row, the screen computes it.
  readScores?(day: string): Promise<unknown>;
  // The feel tap on the health plane (health/feel.ts); without it the screen has no tap.
  feel?: FeelBook;
  // Asks the owner's one recompute of today's row after a stored tap, so an owner who never uploads still gets a Form.
  tapped?(): Promise<void>;
}>;
const FORM_SIGNALS: readonly string[] = ['sleep_duration', 'sleep_midpoint', 'overnight_hrv', 'resting_heart_rate', 'heart_rate_window', 'hrv_window', 'daylight_duration', 'movement_duration', 'active_energy_window', 'steps_window', 'workout'];
const dayOf = (at: number, zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

export const formRoute = async (deps: FormRouteDeps): Promise<Response> => {
  const answer = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
  const today = dayOf(deps.now, deps.timezone), from = dayOf(deps.now - FORM_WINDOW_DAYS * 86_400_000, deps.timezone);
  let raw: unknown;
  try { raw = await deps.readSeries({ from, to: today, signals: FORM_SIGNALS }); } catch { return answer({ error: 'unavailable' }, 503); }
  const read = daysFromSeries(raw, deps.timezone);
  const feel = deps.feel ? await deps.feel.read(today) : null;
  // With no reading today, the owner's feel tap alone is Form "from what you told me"; with neither there is nothing to show.
  const day = read?.days.find(entry => entry.day === today) ?? (feel ? noReadingsDay(today, deps.timezone) : null);
  if (!day) return answer({ error: 'no_health_today' }, 404);
  const days = read?.days ?? [];
  const earlier = days.filter(entry => entry.day < today);
  const byDay = new Map(days.map(entry => [entry.day, entry]));
  const asOf = read?.readAt ?? new Date(deps.now).toISOString();
  const input = { today: day, earlier, sleepNeedMinutes: null, asOf, feel, debtBuilding: sleepDebtTrend(today, byDay, null) === 'building' };
  const [busy, stored] = await Promise.all([deps.busy().catch(() => null), deps.readScores ? deps.readScores(today).then(row => storedFormOf(row, today), () => null) : null]);
  return answer(appFormViewV1Schema.parse(formView({ ...input, now: deps.now, busy, syncedAt: Date.parse(asOf) || deps.now, stored })));
};
