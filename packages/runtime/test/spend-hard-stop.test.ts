import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { OPENAI_GPT_6_1_TERRA_MODEL } from '@waldo/contracts';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import { MONTHLY_HARD_STOP_USD, SPEND_STOP_TOLD, spendStop, spendUnlimited } from '../src/llm/cost-ledger';
import { costRollup } from '../src/observability/cost-rollup';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { memoryInbox, memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { runLoopTimer, type OneLoopDeps, type OutcomeRow } from '../src/tasks/one-loop';
import { runLease } from '../src/tasks/run-lease';
import { ensureSchema } from '../src/tracer/schema';
import { sends } from './helpers/run-end';

// The monthly hard stop (owner ruling, 28 November): at 50 USD this UTC month, work Waldo starts on its own does not start;
// the owner's own asks run on. Amounts are synthetic.
const ZONE = 'Asia/Kolkata';
const T0 = Date.UTC(2026, 10, 20, 6);
const WALDO_WORK = ['loop_run', 'waldo_task', 'brief', 'pre_activity_spot', 'dreaming', 'heartbeat', 'patrol', 'agent_mail'];
const OWNERS_OWN = ['reminder', 'standing_order', 'retry_turn', 'task_report', 'device_followup'];

const memoryKv = () => {
  const rows = new Map<string, unknown>();
  return { get: <T>(key: string) => rows.get(key) as T | undefined, put: <T>(key: string, value: T) => { rows.set(key, structuredClone(value)); }, delete: (key: string) => rows.delete(key) };
};
const harness = (monthUsd: (at: number) => number | undefined, clock = { at: T0 }, unlimited = false) => {
  const told = new Map<string, Readonly<{ id: string; text: string; reason: string }>>(), logs: Readonly<{ code: string; detail: string }>[] = [], alerts: Readonly<{ month: string; usd: number }>[] = [];
  const stop = spendStop({
    kv: memoryKv(), now: () => clock.at, monthUsd,
    told: entry => { if (!told.has(entry.id)) told.set(entry.id, entry); }, log: line => { logs.push(line); }, alert: line => { alerts.push(line); }, unlimited: () => unlimited,
  });
  return { stop, told, logs, alerts, clock };
};
// One billed model call; enough of them cross the stop in the cost ledger's month total.
const billed = (at: number): TurnLogEntry => ({ trace: `loop_${at}`, hop: 'llm_wake', ms: 1, ok: true, cost_kind: 'turn',
  usage: { model: OPENAI_GPT_6_1_TERRA_MODEL, input: 2_000_000, output: 50_000, cached: 0, web_searches: 0 } });

describe('the monthly hard stop', () => {
  it('under the stop every run starts and nothing is logged', () => {
    const { stop, logs, told, alerts } = harness(() => MONTHLY_HARD_STOP_USD - 0.01);
    for (const work of [...WALDO_WORK, ...OWNERS_OWN]) expect(stop(work), work).toBe(false);
    expect([logs, [...told.values()], alerts]).toEqual([[], [], []]);
  });

  it('at the stop loop runs, Waldo\'s tasks and its scheduled passes are refused and logged; the owner\'s own asks run on', () => {
    const { stop, logs } = harness(() => MONTHLY_HARD_STOP_USD);
    for (const work of WALDO_WORK) expect(stop(work), work).toBe(true);
    for (const work of OWNERS_OWN) expect(stop(work), work).toBe(false);
    expect(logs.map(line => [line.code, line.detail])).toEqual(WALDO_WORK.map(work => ['spend_hard_stop', work]));
  });

  it('tells the owner\'s activity log and the admin once a UTC month', () => {
    const { stop, told, alerts, clock } = harness(() => 61.237);
    for (let index = 0; index < 3; index += 1) stop('loop_run');
    expect([...told.values()]).toEqual([{ id: 'spend-stop:2026-11', at: T0, surface: null, kind: 'declined', ...SPEND_STOP_TOLD }]);
    expect(alerts).toEqual([{ event: 'spend_hard_stop', month: '2026-11', usd: 61.24 }]);
    clock.at += 86_400_000;
    stop('dreaming');
    expect([...told.keys()]).toEqual(['spend-stop:2026-11']);
    expect(alerts).toHaveLength(1);
  });

  it('an owner on the unlimited list is never stopped: past it every run starts, with nothing logged or told', () => {
    const { stop, logs, told, alerts } = harness(() => 500, { at: T0 }, true);
    for (const work of WALDO_WORK) expect(stop(work), work).toBe(false);
    expect([logs, [...told.values()], alerts]).toEqual([[], [], []]);
  });

  it('counts the UTC month from the cost ledger\'s running total: past midnight in the owner\'s zone it is still November, and December starts clean', () => {
    const costs = costRollup({ kv: memoryKv(), call: null, doName: null, newId: () => 'batch' });
    const lateNov = Date.UTC(2026, 10, 30, 20), december = Date.UTC(2026, 11, 1, 0, 30);
    const { stop, told, alerts, clock } = harness(at => costs.monthSpendUsd(at), { at: lateNov });
    expect(stop('loop_run')).toBe(false);
    while (costs.monthSpendUsd(lateNov) < MONTHLY_HARD_STOP_USD) costs.record(billed(lateNov), lateNov);
    expect(stop('loop_run')).toBe(true);
    // 01:30 on 1 December in Kolkata: the month is still the UTC one.
    expect([...told.keys()]).toEqual(['spend-stop:2026-11']);
    expect(alerts.map(alert => alert.month)).toEqual(['2026-11']);
    clock.at = december;
    expect(stop('loop_run')).toBe(false);
    while (costs.monthSpendUsd(december) < MONTHLY_HARD_STOP_USD) costs.record(billed(december), december);
    expect(stop('loop_run')).toBe(true);
    expect(alerts.map(alert => alert.month)).toEqual(['2026-11', '2026-12']);
  });

  it('a month that cannot be read holds Waldo\'s work, logged, with no activity entry or alert', () => {
    const { stop, logs, told, alerts } = harness(() => { throw new Error('storage unavailable'); });
    expect(stop('loop_run')).toBe(true);
    expect(stop('reminder')).toBe(false);
    expect(logs.map(line => line.code)).toEqual(['spend_unreadable']);
    expect([[...told.values()], alerts]).toEqual([[], []]);
  });

  it('where the object keeps no month count there is nothing to stop on', () => {
    const { stop, logs } = harness(() => undefined);
    expect(stop('loop_run')).toBe(false);
    expect(logs).toEqual([]);
  });
});

describe('the unlimited list', () => {
  const ID = '2f8a6c40-1b3d-4e5f-9a7b-6c5d4e3f2a1b', OTHER = '9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
  const ref = (id: string) => `prn_${id.replaceAll('-', '')}`;
  it('names owners by id: a listed owner is unlimited, any other is not', () => {
    expect(spendUnlimited(`${ID}, ${OTHER.toUpperCase()}`, ref(ID))).toBe(true);
    expect(spendUnlimited(` ${OTHER} `, ref(OTHER))).toBe(true);
    expect(spendUnlimited(OTHER, ref(ID))).toBe(false);
    expect(spendUnlimited(undefined, ref(ID))).toBe(false);
    expect(spendUnlimited(ID, undefined)).toBe(false);
  });
  it('a malformed list exempts nobody', () => {
    for (const list of [`${ID},not-an-id`, `${ID};${OTHER}`, '*', '', ',', `${ID},`]) expect(spendUnlimited(list, ref(ID)), list).toBe(false);
  });
});

describe('the hard stop on a loop run', () => {
  const T = zonedMinute('2026-11-20', 9 * 60, ZONE);
  const loop = async (name: string, stopped: boolean) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_i, state) => {
    ensureSchema(state.storage);
    const sql = state.storage.sql, outbox = memoryOutbox(), rows: OutcomeRow[] = [], asked: string[] = [];
    const jobs = loopJobs(sql, new Scheduler(sql, state.storage, { ...productionDeps(), now: () => T }), () => T);
    const deps: OneLoopDeps = {
      jobs, lease: runLease(sql, () => T), inbox: memoryInbox(), told: memoryToldToday(), outbox,
      life: { summary: () => '', goals: () => '' }, now: () => T, zone: () => ZONE, localNow: () => '2026-11-20T09:00', notes: () => '',
      standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null,
      run: async trace => { asked.push(trace); return sends('Your 11:00 moved to 12:00.'); }, record: row => { rows.push(row); }, newId: () => 's1',
      spendStop: () => stopped,
    };
    await jobs.arm({ id: 'f1', kind: 'follow_up', due_at: T, note: 'check the 11:00', set_by: 'model' });
    const outcome = await runLoopTimer(deps, 'f1');
    return { outcome, asked, sent: outbox.sent.length, rows: rows.map(row => [row.outcome, row.reason]), job: jobs.get('f1') };
  });

  it('runs and speaks under the stop', async () => {
    expect(await loop('spend-under', false)).toMatchObject({ outcome: 'speak', asked: ['loop_s1'], sent: 1 });
  });

  it('at the stop asks no model, sends nothing, records why, and is done rather than placed again', async () => {
    const held = await loop('spend-at', true);
    expect(held).toMatchObject({ outcome: 'held_spend', asked: [], sent: 0, rows: [['held_spend', 'monthly spend limit']] });
    expect(held.job).toMatchObject({ status: 'done' });
  });
});
