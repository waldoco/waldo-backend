import { onboardingProgress } from '../inbox/onboarding';
import { inboxStore } from '../inbox/store';
import { healthModelUse } from '../ingress/health-consent';
import { claimStore } from '../memory/claims';
import { firstReport } from '../output/first-report';
import { toldToday } from '../output/told-today';
import { questBook } from '../channels/quests';
import type { JobBook } from '../tasks/jobs';
import { onboardingGoal } from './goal';
import { healthIntakePending } from './health-intake';
import { BACKFILL_STARTED_KEY, firstReportGate, SETUP_DONE_AT_KEY } from './report-gate';

// At the end of a loop run that started at runStartedAt: takes the first report (output/first-report.ts) when the gate says so,
// with the owner's open setup goal, and names in told-today what a backstop report went without.
export const firstReportAfter = (sql: SqlStorage, kv: SyncKvStorage, jobs: JobBook, intakeStarted: number | null, runStartedAt: number, now: number): void => {
  const memory = claimStore(sql), oldest = sql.exec<{ at: string | null }>('SELECT MIN(created_at) AS at FROM claims').one().at;
  const gate = firstReportGate({ setupAt: kv.get<number>(SETUP_DONE_AT_KEY) ?? null, oldestMemoryAt: oldest ? Date.parse(oldest) : null, backfillStarted: kv.get<number>(BACKFILL_STARTED_KEY) !== undefined,
    sharesHealth: healthModelUse(kv, now).readable, progress: onboardingProgress(inboxStore(sql, Date.now)), intakePending: healthIntakePending(jobs, intakeStarted),
    lastFinishedAt: sql.exec<{ at: number | null }>("SELECT MAX(occurred_at) AS at FROM inbox_facts WHERE kind = 'onboarding' AND json_extract(body, '$.event') = 'finished'").one().at, runStartedAt, now });
  if (gate.kind !== 'take') return;
  const goal = onboardingGoal(kv, questBook(sql, { timezone: kv.get<string>('timezone') ?? 'UTC', now: () => new Date(now) }, () => crypto.randomUUID().replace(/-/g, '').slice(0, 12)), () => '').line();
  if (firstReport(sql).take([...memory.claims(), ...memory.claims('promoted')], now, goal) && gate.missing.length)
    toldToday(sql).recordWaldo({ id: 'first-report', at: now, surface: null, kind: 'did', text: 'Wrote your first report with what had arrived after a day', reason: `still missing: ${gate.missing.join(', ')}` });
};
