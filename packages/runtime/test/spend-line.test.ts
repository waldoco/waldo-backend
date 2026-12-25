import { describe, expect, it } from 'vitest';
import { OPENAI_GPT_6_1_TERRA_MODEL } from '@waldo/contracts';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import { MONTHLY_SPEND_LINE_USD, SPEND_LINE_TOLD, spendSmall, spendUnlimited } from '../src/llm/cost-ledger';
import { costRollup } from '../src/observability/cost-rollup';

// The month's spend line (owner rulings, 28 November and 15 December): at 50 USD this UTC month, the work Waldo starts on its
// own runs on the small model; the owner's own asks stay on the main model. Amounts are synthetic.
const T0 = Date.UTC(2026, 10, 20, 6);
const WALDO_WORK = ['loop_run', 'waldo_task', 'brief', 'pre_activity_spot', 'dreaming', 'heartbeat', 'patrol', 'agent_mail'];
const OWNERS_OWN = ['reminder', 'standing_order', 'retry_turn', 'task_report', 'device_followup'];

const memoryKv = () => {
  const rows = new Map<string, unknown>();
  return { get: <T>(key: string) => rows.get(key) as T | undefined, put: <T>(key: string, value: T) => { rows.set(key, structuredClone(value)); }, delete: (key: string) => rows.delete(key) };
};
const harness = (monthUsd: (at: number) => number | undefined, clock = { at: T0 }, unlimited = false) => {
  const told = new Map<string, Readonly<{ id: string; text: string }>>(), logs: Readonly<{ code: string; detail: string }>[] = [], alerts: Readonly<{ month: string; usd: number }>[] = [];
  const stop = spendSmall({
    kv: memoryKv(), now: () => clock.at, monthUsd,
    told: entry => { if (!told.has(entry.id)) told.set(entry.id, entry); }, log: line => { logs.push(line); }, alert: line => { alerts.push(line); }, unlimited: () => unlimited,
  });
  return { stop, told, logs, alerts, clock };
};
// One billed model call; enough of them cross the line in the cost ledger's month total.
const billed = (at: number): TurnLogEntry => ({ trace: `loop_${at}`, hop: 'llm_wake', ms: 1, ok: true, cost_kind: 'turn',
  usage: { model: OPENAI_GPT_6_1_TERRA_MODEL, input: 2_000_000, output: 50_000, cached: 0, web_searches: 0 } });

describe('the month\'s spend line', () => {
  it('under the line every run keeps the main model and nothing is logged', () => {
    const { stop, logs, told, alerts } = harness(() => MONTHLY_SPEND_LINE_USD - 0.01);
    for (const work of [...WALDO_WORK, ...OWNERS_OWN]) expect(stop(work), work).toBe(false);
    expect([logs, [...told.values()], alerts]).toEqual([[], [], []]);
  });

  it('at the line loop runs, Waldo\'s tasks and its scheduled passes take the small model; the owner\'s own asks keep the main one', () => {
    const { stop, logs } = harness(() => MONTHLY_SPEND_LINE_USD);
    for (const work of WALDO_WORK) expect(stop(work), work).toBe(true);
    for (const work of OWNERS_OWN) expect(stop(work), work).toBe(false);
    expect(logs.map(line => [line.code, line.detail])).toEqual([['spend_small_model', 'loop_run']]);
  });

  it('tells the owner\'s activity log, the log and the admin once a UTC month', () => {
    const { stop, told, alerts, logs, clock } = harness(() => 61.237);
    for (let index = 0; index < 3; index += 1) stop('loop_run');
    expect([...told.values()]).toEqual([{ id: 'spend-line:2026-11', at: T0, surface: null, kind: 'did', text: SPEND_LINE_TOLD }]);
    expect(alerts).toEqual([{ event: 'spend_small_model', month: '2026-11', usd: 61.24 }]);
    clock.at += 86_400_000;
    stop('dreaming');
    expect([...told.keys()]).toEqual(['spend-line:2026-11']);
    expect([alerts.length, logs.length]).toEqual([1, 1]);
  });

  it('an owner on the unlimited list always keeps the main model, with nothing logged or told', () => {
    const { stop, logs, told, alerts } = harness(() => 500, { at: T0 }, true);
    for (const work of WALDO_WORK) expect(stop(work), work).toBe(false);
    expect([logs, [...told.values()], alerts]).toEqual([[], [], []]);
  });

  it('counts the UTC month from the cost ledger\'s running total: past midnight in the owner\'s zone it is still November, and December starts clean', () => {
    const costs = costRollup({ kv: memoryKv(), call: null, doName: null, newId: () => 'batch' });
    const lateNov = Date.UTC(2026, 10, 30, 20), december = Date.UTC(2026, 11, 1, 0, 30);
    const { stop, told, alerts, clock } = harness(at => costs.monthSpendUsd(at), { at: lateNov });
    expect(stop('loop_run')).toBe(false);
    while (costs.monthSpendUsd(lateNov) < MONTHLY_SPEND_LINE_USD) costs.record(billed(lateNov), lateNov);
    expect(stop('loop_run')).toBe(true);
    // 01:30 on 1 December in Kolkata: the month is still the UTC one.
    expect([...told.keys()]).toEqual(['spend-line:2026-11']);
    expect(alerts.map(alert => alert.month)).toEqual(['2026-11']);
    clock.at = december;
    expect(stop('loop_run')).toBe(false);
    while (costs.monthSpendUsd(december) < MONTHLY_SPEND_LINE_USD) costs.record(billed(december), december);
    expect(stop('loop_run')).toBe(true);
    expect(alerts.map(alert => alert.month)).toEqual(['2026-11', '2026-12']);
  });

  it('a month that cannot be read puts Waldo\'s work on the small model, logged, with no activity entry or alert', () => {
    const { stop, logs, told, alerts } = harness(() => { throw new Error('storage unavailable'); });
    expect(stop('loop_run')).toBe(true);
    expect(stop('reminder')).toBe(false);
    expect(logs.map(line => line.code)).toEqual(['spend_unreadable']);
    expect([[...told.values()], alerts]).toEqual([[], []]);
  });

  it('where the object keeps no month count the main model runs', () => {
    const { stop, logs } = harness(() => undefined);
    expect(stop('loop_run')).toBe(false);
    expect(logs).toEqual([]);
  });
});

describe('the unlimited list', () => {
  const ID = '2f8a6c40-1b3d-4e5f-9a7b-6c5d4e3f2a1b', OTHER = '9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
  const NOW = Date.UTC(2026, 11, 25), ref = (id: string) => `prn_${id.replaceAll('-', '')}`;
  it('names owners by id: a listed owner is unlimited, any other is not', () => {
    expect(spendUnlimited(`${ID}, ${OTHER.toUpperCase()}`, ref(ID), NOW)).toBe(true);
    expect(spendUnlimited(` ${OTHER} `, ref(OTHER), NOW)).toBe(true);
    expect(spendUnlimited(OTHER, ref(ID), NOW)).toBe(false);
    expect(spendUnlimited(undefined, ref(ID), NOW)).toBe(false);
    expect(spendUnlimited(ID, undefined, NOW)).toBe(false);
  });
  it('an entry with a month holds for that UTC month only', () => {
    const list = `${ID}@2026-12,${OTHER}`, last = Date.UTC(2026, 11, 31, 23, 59, 59), next = Date.UTC(2027, 0, 1);
    expect([spendUnlimited(list, ref(ID), last), spendUnlimited(list, ref(ID), next)]).toEqual([true, false]);
    expect([spendUnlimited(list, ref(OTHER), last), spendUnlimited(list, ref(OTHER), next)]).toEqual([true, true]);
  });
  it('a malformed list exempts nobody', () => {
    for (const list of [`${ID},not-an-id`, `${ID};${OTHER}`, '*', '', ',', `${ID},`, `${ID}@`, `${ID}@2026-13`, `${ID}@2026-12-31`, `${ID},${OTHER}@soon`]) expect(spendUnlimited(list, ref(ID), NOW), list).toBe(false);
  });
});
