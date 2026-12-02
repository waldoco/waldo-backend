import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OwnerDO } from '../src/channels/owner-do';
import { inboxStore } from '../src/inbox/store';
import { onboardingFact } from '../src/inbox/onboarding';
import { claimStore } from '../src/memory/claims';
import { BACKFILL_STARTED_KEY, FIRST_REPORT_BACKSTOP_MS, firstReportGate, SETUP_DONE_AT_KEY, SETUP_REDO_AT_KEY } from '../src/onboarding/report-gate';
import { setHealthModelUse } from '../src/ingress/health-consent';
import { firstReport } from '../src/output/first-report';
import { toldToday } from '../src/output/told-today';
import { onboardingGoal } from '../src/onboarding/goal';
import { questBook } from '../src/channels/quests';

// The first report waits only on the backfill the server started, has a 24-hour backstop, comes for an owner however long they
// have used Waldo, and comes again after the owner sets up again. Every claim is synthetic.
const T = Date.parse('2026-11-29T09:00:00Z'), SETUP = T - 3_600_000;
// The gate's backstop reads the clock, so the clock is fixed an hour after setup.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T); });
afterEach(() => { vi.useRealTimers(); });
const world = (name: string, run: (w: { owner: { firstReportAfter(at: number): void }; state: DurableObjectState; report: () => readonly string[] | null }) => void) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_i, state) => {
    const owner = new OwnerDO(state, { ...env } as never) as unknown as { firstReportAfter(at: number): void };
    const claims = claimStore(state.storage.sql);
    claims.add({ kind: 'fact', text: 'Works at Acme', source: 'inferred', evidence: 'signature' }, new Date(T).toISOString());
    run({ owner, state, report: () => firstReport(state.storage.sql).read(claims.claims(), T)?.entries.map(item => item.entry.claim) ?? null });
  });

describe('first report trigger', () => {
  it('waits for the backfill it started, and is taken by the first run that started after the last of them finished', async () => {
    await world('first-report-trigger', ({ owner, state, report }) => {
      state.storage.kv.put(SETUP_DONE_AT_KEY, SETUP);
      state.storage.kv.put(BACKFILL_STARTED_KEY, SETUP);
      const inbox = inboxStore(state.storage.sql, () => T);
      inbox.append(onboardingFact('mail', 'owner@example.test', T - 60_000, { event: 'finished', outcome: 'done' }));
      owner.firstReportAfter(T + 1);
      expect(report()).toBeNull();
      inbox.append(onboardingFact('calendar', 'owner@example.test', T, { event: 'finished', outcome: 'skipped' }));
      owner.firstReportAfter(T - 1);
      expect(report()).toBeNull();
      owner.firstReportAfter(T + 1);
      expect(report()).toEqual(['Works at Acme']);
      expect(toldToday(state.storage.sql).since(0)).toEqual([]);
    });
  });

  it('a source with no writer (setup, lookup, contacts, memory import) is not waited on: with nothing started, the first run after setup takes it', async () => {
    await world('first-report-nothing-started', ({ owner, state, report }) => {
      state.storage.kv.put(SETUP_DONE_AT_KEY, SETUP);
      owner.firstReportAfter(SETUP - 1);
      expect(report()).toBeNull();
      owner.firstReportAfter(SETUP + 1);
      expect(report()).toEqual(['Works at Acme']);
    });
  });
});

describe('the 24-hour backstop, health and existing owners', () => {
  it('a day after setup, the report is taken with what exists, and its activity entry names what was missing', () => {
    const base = { setupAt: SETUP, backfillStarted: true, lastFinishedAt: null, runStartedAt: SETUP + 10, progress: [] };
    expect(firstReportGate({ ...base, now: SETUP + FIRST_REPORT_BACKSTOP_MS - 1 })).toEqual({ kind: 'wait' });
    expect(firstReportGate({ ...base, now: SETUP + FIRST_REPORT_BACKSTOP_MS })).toEqual({ kind: 'take', missing: ['mail', 'calendar'] });
  });

  it('through the owner object, the backstop takes the report and records one activity entry', async () => {
    await world('first-report-backstop', ({ owner, state, report }) => {
      state.storage.kv.put(SETUP_DONE_AT_KEY, Date.now() - FIRST_REPORT_BACKSTOP_MS - 1);
      state.storage.kv.put(BACKFILL_STARTED_KEY, Date.now() - FIRST_REPORT_BACKSTOP_MS);
      owner.firstReportAfter(Date.now());
      expect(report()).toEqual(['Works at Acme']);
      expect(toldToday(state.storage.sql).since(0).map(row => [row.id, row.kind, row.reason])).toEqual([['first-report', 'did', 'still missing: mail, calendar']]);
    });
  });

  it('through the owner object, the backstop\'s report carries the owner\'s open setup goal', async () => {
    await world('first-report-goal', ({ owner, state, report }) => {
      onboardingGoal(state.storage.kv, questBook(state.storage.sql, { timezone: 'UTC', now: () => new Date(T) }, () => 'goalquest001'), () => 'owner').set({ own_words: 'Run a half marathon', by: null });
      state.storage.kv.put(SETUP_DONE_AT_KEY, Date.now() - FIRST_REPORT_BACKSTOP_MS - 1);
      state.storage.kv.put(BACKFILL_STARTED_KEY, Date.now() - FIRST_REPORT_BACKSTOP_MS);
      owner.firstReportAfter(Date.now());
      expect(report()).toEqual(['Working toward, in their own words: "Run a half marathon".', 'Works at Acme']);
    });
  });

  // Health is read by the first run as far as it reaches, and the health read runs beside it: neither the history upload's
  // finish (which no app build sends) nor the health read holds the report back.
  it('an owner who shares health gets the report from the first run after setup, with no health upload finished', async () => {
    await world('first-report-health', ({ owner, state, report }) => {
      setHealthModelUse(state.storage.kv, true);
      state.storage.kv.put('health_intake_started', SETUP);
      state.storage.kv.put(SETUP_DONE_AT_KEY, SETUP);
      owner.firstReportAfter(SETUP + 1);
      expect(report()).toEqual(['Works at Acme']);
    });
  });

  it('with no setup recorded there is none; an owner whose memory is weeks older than setup still gets one', async () => {
    await world('first-report-existing', ({ owner, state, report }) => {
      owner.firstReportAfter(T + 1);
      expect(report()).toBeNull();
      state.storage.kv.put(SETUP_DONE_AT_KEY, T + 30 * 86_400_000);
      owner.firstReportAfter(T + 30 * 86_400_000 + 1);
      expect(report()).toEqual(['Works at Acme']);
    });
  });

  it('after the owner sets up again, the next run that started after it replaces the report, once', async () => {
    await world('first-report-redo', ({ owner, state, report }) => {
      state.storage.kv.put(SETUP_DONE_AT_KEY, SETUP);
      owner.firstReportAfter(SETUP + 1);
      const first = firstReport(state.storage.sql).read([], T)!.taken_at;
      claimStore(state.storage.sql).add({ kind: 'fact', text: 'Moved to Pune', source: 'inferred', evidence: 'address change' }, new Date(T).toISOString());
      const redo = T + 30 * 86_400_000;
      state.storage.kv.put(SETUP_REDO_AT_KEY, redo);
      vi.setSystemTime(redo + 60_000);
      owner.firstReportAfter(redo - 1);
      expect(firstReport(state.storage.sql).read([], redo)!.taken_at).toBe(first);
      owner.firstReportAfter(redo + 1);
      const second = firstReport(state.storage.sql).read([], redo)!.taken_at;
      expect(second).toBe(redo + 60_000);
      expect(report()).toEqual(expect.arrayContaining(['Moved to Pune', 'Works at Acme']));
      vi.setSystemTime(redo + 120_000);
      owner.firstReportAfter(redo + 90_000);
      expect(firstReport(state.storage.sql).read([], redo)!.taken_at).toBe(second);
    });
  });
});
