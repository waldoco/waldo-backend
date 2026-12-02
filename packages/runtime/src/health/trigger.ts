import { formZoneOf, fromRowZone, type ProposeCalendarChangeArgs } from '@waldo/contracts';
import type { FormZone, LoadZone, RecoveryZone } from '../../../contracts/src/health/crs';
import { rowFreshness } from '../channels/health-context';
import { toRowZone } from '../../../contracts/src/health/zone-bridge';
import { numericHealthIn } from '../scribe/sanitiser';
import { DRIVER_SUBJECTS } from './scores/drivers';
import { basisSources, driverPhrases } from './wakes';

// The calendar egress screen the planning Brief's proposals pass, and the health view it reads its words from. The health
// trigger that once lived here is retired: a health change reaches the loop as a fact (health/change-facts.ts).

type Zones = Readonly<{ recovery: RecoveryZone | null; form: FormZone | null; load: LoadZone | null }>;
export type HealthTriggerView = Readonly<{ day: string; freshness: 'fresh' | 'stale'; now: Zones; before: Readonly<{ day: string; zones: Zones }> | null; drivers: readonly string[] }>;

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);
const zoneOf = (pillar: unknown): unknown => record(pillar)?.zone;
const scoreOf = (pillar: unknown): number | null => {
  const score = record(pillar)?.score;
  return typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 100 ? score : null;
};

// The waldo.health_context_read answer as zone words only. A missing row, a row without a readable compile time, an
// expired row or a row the owner's model-use consent no longer covers (the read returns nothing then) is null: silence.
// The earlier day is kept only when it was computed from the same sources, so a switch of wearable never reads as a change.
export const healthTriggerView = (raw: unknown, now: number, timezone: string): HealthTriggerView | null => {
  const context = record(record(raw)?.context);
  if (!context || typeof context.day !== 'string' || typeof context.compiled_at !== 'string') return null;
  const compiled = Date.parse(context.compiled_at);
  if (!Number.isFinite(compiled) || compiled > now) return null;
  const freshness = rowFreshness(context.compiled_at, context.day, timezone, now);
  if (freshness === 'expired') return null;
  // The earlier row names only Form's score, so Form is compared band to band. Its stored word can hold a zone through a
  // steady move within a day, and set beside the earlier day's band it would show a change the score never made.
  const formScore = scoreOf(context.form);
  const zones: Zones = { recovery: fromRowZone('recovery', zoneOf(context.recovery)), form: formScore === null ? null : formZoneOf(formScore), load: fromRowZone('weight', zoneOf(context.weight)) };
  if (!zones.recovery && !zones.form && !zones.load) return null;
  const previous = record(record(raw)?.previous);
  const previousForm = typeof previous?.form_score === 'number' && Number.isFinite(previous.form_score) ? formZoneOf(previous.form_score) : null;
  const before = previous && typeof previous.day === 'string' && 'basis' in previous && basisSources(previous.basis) !== '' && basisSources(previous.basis) === basisSources(context.basis)
    ? { day: previous.day, zones: { recovery: fromRowZone('recovery', previous.recovery_zone), form: previousForm, load: fromRowZone('weight', previous.weight_zone) } }
    : null;
  return { day: context.day, freshness, now: zones, before, drivers: driverPhrases(context.drivers) ?? [] };
};

// The owner's private body labels this run put in front of the model: each score with its zone, as a phrase ("recovery
// compromised"), and each signal outside the owner's usual range, by its subject and as the run named it. Calendar fields go to Google, where guests can
// read them (ADR-0081: no health reason reaches a calendar), so none of these may appear in one. A health word alone is not
// one: "Light lunch", "Fill in form" and "Load the van" name nothing about the owner's body. The model writes the title, told
// to keep health out of it; this check and the stated-reading fence (numericHealthIn) are the backstop.
export const healthWordsOf = (view: HealthTriggerView | null): readonly string[] => {
  if (view === null) return [];
  const zones = [view.now, ...(view.before ? [view.before.zones] : [])];
  // Each zone by the view's word ("recovery compromised") and the stored row's ("low recovery"), Weight by both its names.
  const phrases = (names: readonly string[], zone: string) => names.flatMap(name => [`${name} ${zone}`, `${zone} ${name}`]);
  const labels = zones.flatMap(z => [
    ...(z.recovery === null ? [] : [...phrases(['recovery'], z.recovery), ...phrases(['recovery'], toRowZone('recovery', z.recovery))]),
    ...(z.form === null ? [] : [...phrases(['form'], z.form), ...phrases(['form'], toRowZone('form', z.form))]),
    ...(z.load === null ? [] : phrases(['load', 'weight'], z.load)),
  ]);
  // A signal outside the owner's usual range is named by its subject ("wrist temperature") in the run's own words.
  const signals = DRIVER_SUBJECTS.filter(subject => view.drivers.some(phrase => phrase.startsWith(subject)));
  return [...new Set([...labels, ...signals, ...view.drivers])];
};
// Compared as words: case, punctuation and spacing do not matter ("Recovery: low" names "recovery low").
const words = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
const mentions = (text: string, labels: readonly string[]): boolean => {
  const field = words(text);
  return labels.some(label => words(label).trim() !== '' && field.includes(words(label)));
};

// The calendar fields that reach Google carry no stated reading and no private body label from this run. Egress is a hard
// boundary, so a hit refuses the whole proposal rather than editing it. On a move the title only names the event as it is now, on the card; Google
// receives the new name, rename_to. Guest addresses reach Google, and each guest's inbox, too.
export const calendarEgressClear = (args: Pick<ProposeCalendarChangeArgs, 'title' | 'description' | 'location' | 'rename_to'> & Partial<Pick<ProposeCalendarChangeArgs, 'action' | 'attendees'>>, labels: readonly string[]): boolean =>
  ![args.action === 'move' ? undefined : args.title, args.description, args.location, args.rename_to, ...(args.attendees ?? [])].some(field => typeof field === 'string' && (numericHealthIn(field) || mentions(field, labels)));

// The same boundary for a scheduled run that reads the owner's health and may propose calendar changes (the planning Brief):
// a run opens its slot by trace before its turn and closes it after. Each proposal in an open run is checked against the
// words of the health view read for that run, once; a read that fails refuses the proposal, so nothing passes unchecked.
export type CalendarEgressScreen = Readonly<{ check(turnId: string | undefined, args: Parameters<typeof calendarEgressClear>[0]): Promise<'clear' | 'refused' | 'unchecked'> }>;
export const calendarEgressRuns = (readWords: () => Promise<readonly string[]>) => {
  const runs = new Map<string, Promise<readonly string[]> | null>();
  const screen: CalendarEgressScreen = {
    async check(turnId, args) {
      if (turnId === undefined || !runs.has(turnId)) return 'clear';
      let words = runs.get(turnId) ?? null;
      if (words === null) { words = readWords(); runs.set(turnId, words); }
      try { return calendarEgressClear(args, await words) ? 'clear' : 'refused'; }
      catch { if (runs.has(turnId)) runs.set(turnId, null); return 'unchecked'; }
    },
  };
  return { screen, open(trace: string): void { runs.set(trace, null); }, close(trace: string): void { runs.delete(trace); } };
};
