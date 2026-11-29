import type { InboxPort } from './store';

// Weight by the hour (Form design C): what the calendar asks of each local hour, for today and the coming days, drawn
// beside Form and never folded into it. Deterministic and fact-only: planned minutes per hour across every account and
// calendar, whether the hour sits inside a back-to-back run, and the minutes of events whose stated category is travel
// or training. Categories come from the provider or the brain, never from matching titles. Tasks and messages are context
// for the model, not inputs here. All-day events and cancelled events add no minutes.
export type WeightHourV1 = Readonly<{ hour: number; planned_minutes: number; back_to_back: boolean; travel_minutes: number; training_minutes: number }>;
export type WeightDayV1 = Readonly<{ day: string; hours: readonly WeightHourV1[]; planned_minutes: number; accounts: number }>;
export type BusySpan = Readonly<{ start: number; end: number }>;
type Span = BusySpan & Readonly<{ category?: string }>;

const BACK_TO_BACK_GAP_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;

// The newest version of every event (keyed by account, calendar and event id), without cancelled or all-day ones.
export const calendarSpans = (inbox: InboxPort): readonly (Span & Readonly<{ account: string }>)[] => {
  const latest = new Map<string, { seq: number; span: (Span & { account: string }) | null }>();
  for (let at = 0; ;) {
    const page = inbox.listSince(at, 200);
    for (const fact of page.facts) {
      const body = fact.body;
      if (body?.kind !== 'calendar') continue;
      const key = JSON.stringify([body.account, body.calendar_id, body.event_id]);
      const start = body.starts_at && body.starts_at.length > 10 ? Date.parse(body.starts_at) : NaN;
      const end = body.ends_at && body.ends_at.length > 10 ? Date.parse(body.ends_at) : NaN;
      const span = body.change === 'cancelled' || !Number.isFinite(start) || !Number.isFinite(end) || end <= start ? null
        : { start, end, account: body.account, ...(body.category ? { category: body.category } : {}) };
      if ((latest.get(key)?.seq ?? -1) < fact.seq) latest.set(key, { seq: fact.seq, span });
    }
    if (page.next === null) break;
    at = page.next;
  }
  return [...latest.values()].flatMap(entry => entry.span ? [entry.span] : []).sort((a, b) => a.start - b.start);
};

// Local midnight of a day in a zone (exact across DST: found from the zone's offset at that instant).
const localMidnight = (day: string, timeZone: string): number => {
  const guess = Date.parse(`${day}T00:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(guess);
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
  const shown = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return guess - (shown - guess);
};
const dayOf = (at: number, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const overlap = (span: BusySpan, from: number, to: number) => Math.max(0, Math.min(to, span.end) - Math.max(from, span.start));

// Merged busy spans (overlaps across accounts counted once) and the runs of spans with gaps under ten minutes.
const merge = (spans: readonly BusySpan[]): BusySpan[] => spans.reduce<BusySpan[]>((out, span) => {
  const last = out.at(-1);
  if (last && span.start <= last.end) out[out.length - 1] = { start: last.start, end: Math.max(last.end, span.end) }; else out.push({ start: span.start, end: span.end });
  return out;
}, []);
const runs = (merged: readonly BusySpan[]): BusySpan[] => {
  const out: { start: number; end: number; parts: number }[] = [];
  for (const span of merged) {
    const last = out.at(-1);
    if (last && span.start - last.end < BACK_TO_BACK_GAP_MS) { last.end = span.end; last.parts += 1; } else out.push({ ...span, parts: 1 });
  }
  return out.filter(run => run.parts > 1);
};

export const weightDays = (spans: readonly (Span & Readonly<{ account: string }>)[], now: number, timeZone: string, days = 8): readonly WeightDayV1[] => {
  const merged = merge(spans), backToBack = runs(merged);
  const out: WeightDayV1[] = [];
  let day = dayOf(now, timeZone);
  for (let i = 0; i < days; i += 1) {
    const start = localMidnight(day, timeZone), next = dayOf(start + 26 * HOUR_MS, timeZone), end = localMidnight(next, timeZone);
    const hours: WeightHourV1[] = [];
    for (let from = start, hour = 0; from < end; from += HOUR_MS, hour += 1) {
      const to = Math.min(from + HOUR_MS, end);
      const minutes = (list: readonly BusySpan[]) => Math.round(list.reduce((sum, span) => sum + overlap(span, from, to), 0) / 60_000);
      hours.push({ hour, planned_minutes: minutes(merged), back_to_back: backToBack.some(run => overlap(run, from, to) > 0),
        travel_minutes: minutes(merge(spans.filter(span => span.category === 'travel'))), training_minutes: minutes(merge(spans.filter(span => span.category === 'training'))) });
    }
    out.push({ day, hours, planned_minutes: hours.reduce((sum, hour) => sum + hour.planned_minutes, 0), accounts: new Set(spans.filter(span => overlap(span, start, end) > 0).map(span => span.account)).size });
    day = next;
  }
  return out;
};

// The port C's form route reads: today's busy spans (for formView's Weight) and the series for today and the week ahead.
export const weightPort = (inbox: InboxPort) => ({
  busyToday: (now: number, timeZone: string): readonly BusySpan[] => {
    const start = localMidnight(dayOf(now, timeZone), timeZone), end = localMidnight(dayOf(start + 26 * HOUR_MS, timeZone), timeZone);
    return merge(calendarSpans(inbox)).filter(span => span.end > start && span.start < end);
  },
  week: (now: number, timeZone: string): readonly WeightDayV1[] => weightDays(calendarSpans(inbox), now, timeZone),
});
