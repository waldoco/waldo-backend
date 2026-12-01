import { calendarDayV1Schema, type CalendarDayV1 } from '../../../contracts/src/app/calendar-day';
import { healthScoreUnavailableReasonV1Schema } from '../../../contracts/src/app/health-ingest';

// One reading of a day's stored Form curve, for the app's calendar day and for the model's query_health form view, so both
// see the same curve and the same reason when there is none.
const asRecord = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);
const formSchema = calendarDayV1Schema.shape.form;

// Form across the day is the curve the health store holds on the day's own row, computed by the health producer and never
// here: the row's Form method as it read at each quarter hour, and, on the owner's today, the projected points that follow.
// The health store's own reason comes first: health that is not linked or not shared is said so, a day whose Form could not
// be scored says why, and a day that holds no curve, a curve that is neither its row Form's method nor the projection built on
// it, or an answer that cannot be read shares nothing. A day that is over shows what was measured, never what was projected.
const PROJECTION_VERSION = 'form-curve.v1';
export const formCurveOf = (scores: unknown, day: string, now: number, dayEnd: number, served: boolean): CalendarDayV1['form'] => {
  const unavailable = (reason: unknown): CalendarDayV1['form'] => {
    const said = healthScoreUnavailableReasonV1Schema.safeParse(reason);
    return { state: 'unavailable', reason: said.success ? said.data : 'intraday_inputs_unavailable' };
  };
  const answer = asRecord(scores);
  const refused = typeof answer?.unavailable === 'string' ? answer.unavailable : answer?.error;
  if (refused !== undefined) return unavailable(refused);
  const row = asRecord(answer?.scores);
  const form = row?.day === day ? asRecord(row.form) : null;
  if (!form || 'reason' in form) return unavailable(form?.reason);
  const curve = served ? asRecord(row?.form_curve) : null;
  if (!curve || (curve.version !== form.algorithm_version && curve.version !== PROJECTION_VERSION) || !Array.isArray(curve.points)) return unavailable(undefined);
  // A point is measured only once its instant has passed, and projected only while the day is still running.
  const points = curve.points.filter(point => {
    const p = asRecord(point), at = Date.parse(String(p?.at));
    return p?.kind === 'projected' ? now < dayEnd : Number.isFinite(at) && at <= now;
  });
  const projected = points.some(point => asRecord(point)?.kind === 'projected');
  const available = formSchema.safeParse({ state: 'available', algorithm_version: projected ? PROJECTION_VERSION : form.algorithm_version, activation: form.activation,
    confidence: typeof form.confidence === 'number' ? form.confidence : null, points });
  if (!available.success) console.error('app calendar day form curve shape');
  return available.success && points.some(point => asRecord(point)?.kind === 'measured') ? available.data : unavailable(undefined);
};
