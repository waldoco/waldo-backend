import { describe, expect, it } from 'vitest';
import { formC, formForecast, priorShape, weightByHour, type FormCInput } from '../src/health/scores/form-c';

// Scenario tests from the Form research (6.3), on synthetic standings only.
const H = 3_600_000;
const body: FormCInput = { recoveryParts: [60, 55, 58], strain: { heartRateZ: 0, hrvZ: 0 }, daylightZ: 0, movementZ: 0, feel: null, debtBuilding: false, dataAgeHours: 1, workoutDone: false };
const scoreOf = (input: FormCInput) => { const r = formC(input); if (r.state !== 'available') throw new Error(r.reason); return r; };

describe('form.v11 (design C)', () => {
  it('tap only (L3): available, labelled from what you told me, low confidence', () => {
    const r = scoreOf({ ...body, recoveryParts: [], strain: null, daylightZ: null, movementZ: null, dataAgeHours: null, feel: 2 });
    expect(r).toMatchObject({ basis: 'from_what_you_told_me', confidence: 'low', algorithm_version: 'form.v11' });
  });
  it('nothing today (L4) is unavailable, never invented', () => {
    expect(formC({ ...body, recoveryParts: [], strain: null, daylightZ: null, movementZ: null, dataAgeHours: null })).toMatchObject({ state: 'unavailable', reason: 'no_inputs' });
  });
  it('stale data with no tap is unavailable', () => {
    expect(formC({ ...body, dataAgeHours: 7 })).toMatchObject({ state: 'unavailable', reason: 'stale_inputs' });
  });
  it('heavy calendar, good night: morning Form is equal and Weight differs', () => {
    const day = Date.UTC(2026, 10, 30);
    const empty = weightByHour([], day), booked = weightByHour([{ start: day + 9 * H, end: day + 17 * H }], day);
    expect(scoreOf(body).score).toBe(scoreOf(body).score);
    expect(empty[10]!.plannedMinutes).toBe(0);
    expect(booked[10]!.plannedMinutes).toBe(60);
  });
  it('more daylight than usual never scores lower than a usual day', () => {
    for (const z of [0.5, 1, 2.5]) expect(scoreOf({ ...body, daylightZ: z }).score).toBeGreaterThanOrEqual(scoreOf(body).score);
  });
  it('more movement than usual never lowers Form', () => {
    expect(scoreOf({ ...body, movementZ: 2 }).score).toBe(scoreOf(body).score);
  });
  it('more movement than usual is neutral on a good day too: it never drags the daytime mean down (FORM_SPEC C9)', () => {
    const good = { ...body, strain: { heartRateZ: -1, hrvZ: 1 }, daylightZ: 1, feel: 4 as const };
    expect(scoreOf({ ...good, movementZ: 2 }).score).toBe(scoreOf({ ...good, movementZ: null }).score);
    expect(scoreOf({ ...good, movementZ: -1.5 }).score).toBeLessThan(scoreOf({ ...good, movementZ: null }).score);
    // A night and phone steps with no other daytime part (a WHOOP night, a Watch night before its hours arrive): Form is the night's.
    expect(scoreOf({ ...body, recoveryParts: [80, 80, 80], strain: null, daylightZ: null, movementZ: 1.5 }).score).toBe(80);
    // Alone, it neither raises nor lowers: the level sits at usual.
    expect(scoreOf({ ...body, recoveryParts: [], strain: null, daylightZ: null, movementZ: 1.5 }).score).toBe(50);
  });
  it('building debt changes the curve by its steeper fall alone, with no constant that cancels out of the forecast (FORM_SPEC C10)', () => {
    for (const t of [0, 3, 8, 14]) expect(priorShape(t, true) - priorShape(t, false)).toBeCloseTo(-0.25 * t, 10);
  });
  it('awake heart rate above usual after a run of meetings lowers Form', () => {
    expect(scoreOf({ ...body, strain: { heartRateZ: 1.5, hrvZ: -1 } }).score).toBeLessThan(scoreOf(body).score);
  });
  it('a rough tap pulls Form toward it; under building debt the tap pulls half as hard and the model is told', () => {
    const rough = scoreOf({ ...body, feel: 1 }).score;
    expect(rough).toBeLessThan(scoreOf(body).score);
    const fine = scoreOf({ ...body, feel: 5, debtBuilding: true });
    expect(fine.score).toBeLessThan(scoreOf({ ...body, feel: 5 }).score);
    expect(fine.notes).toContain('feels_fine_carrying_debt');
  });
  it('a done session is told, not yet a drain', () => {
    const r = scoreOf({ ...body, workoutDone: true });
    expect(r.score).toBe(scoreOf(body).score);
    expect(r.notes).toContain('session_done_response_not_learned');
  });
  it('equal weights level by level: three night parts do not outweigh the daytime state', () => {
    const r = scoreOf({ ...body, recoveryParts: [80, 80, 80], strain: { heartRateZ: 0, hrvZ: 0 }, daylightZ: 0, movementZ: 0 });
    expect(r.score).toBe(Math.round((80 + 50) / 2));
  });
  it('the prior shape: low at waking, a late-morning high above the afternoon dip, an evening fall', () => {
    expect(priorShape(0, false)).toBeLessThan(priorShape(3, false));
    expect(priorShape(3, false)).toBeGreaterThan(priorShape(8, false));
    expect(priorShape(15, false)).toBeLessThan(priorShape(8, false));
    expect(priorShape(3, true)).toBeLessThan(priorShape(3, false));
  });
  it('late wake shifts the forecast windows by the same amount; a new owner gets a provisional forecast', () => {
    const wake = Date.UTC(2026, 10, 30, 1, 30);
    const usual = formForecast({ level: 60, now: wake + H, wakeAt: wake, bedAt: wake + 16 * H, debtBuilding: false });
    const late = formForecast({ level: 60, now: wake + 3 * H, wakeAt: wake + 2 * H, bedAt: wake + 18 * H, debtBuilding: false });
    expect(late.thinking.from - usual.thinking.from).toBe(2 * H);
    expect(late.training.from - usual.training.from).toBe(2 * H);
    expect(usual.provisional).toBe(true);
    expect(usual.points[0]!.score).toBe(60);
  });
  it('debt narrows the windows', () => {
    const wake = Date.UTC(2026, 10, 30, 1, 30);
    const w = formForecast({ level: 60, now: wake, wakeAt: wake, bedAt: wake + 16 * H, debtBuilding: true });
    expect(w.thinking.to - w.thinking.from).toBe(H);
  });
});
