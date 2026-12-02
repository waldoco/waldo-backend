import { onboardingProgress } from '../inbox/onboarding';
import { inboxStore } from '../inbox/store';
import { claimStore } from '../memory/claims';
import { firstReport } from '../output/first-report';
import { toldToday } from '../output/told-today';
import { questBook } from '../channels/quests';
import { onboardingGoal } from './goal';
import { BACKFILL_STARTED_KEY, firstReportGate, SETUP_DONE_AT_KEY, SETUP_REDO_AT_KEY } from './report-gate';

// At the end of a loop run that started at runStartedAt: takes the first report (output/first-report.ts) when the gate says so,
// with the owner's open setup goal, and names in told-today what a backstop report went without. After the owner set up
// again, the report taken before that is replaced by the one this run takes.
export const firstReportAfter = (sql: SqlStorage, kv: SyncKvStorage, runStartedAt: number, now: number): void => {
  const memory = claimStore(sql), done = kv.get<number>(SETUP_DONE_AT_KEY) ?? null, redo = kv.get<number>(SETUP_REDO_AT_KEY) ?? null;
  const gate = firstReportGate({ setupAt: done === null && redo === null ? null : Math.max(done ?? 0, redo ?? 0), backfillStarted: kv.get<number>(BACKFILL_STARTED_KEY) !== undefined,
    progress: onboardingProgress(inboxStore(sql, Date.now)),
    lastFinishedAt: sql.exec<{ at: number | null }>("SELECT MAX(occurred_at) AS at FROM inbox_facts WHERE kind = 'onboarding' AND json_extract(body, '$.event') = 'finished'").one().at, runStartedAt, now });
  if (gate.kind !== 'take') return;
  const goal = onboardingGoal(kv, questBook(sql, { timezone: kv.get<string>('timezone') ?? 'UTC', now: () => new Date(now) }, () => crypto.randomUUID().replace(/-/g, '').slice(0, 12)), () => '').line();
  if (firstReport(sql).take([...memory.claims(), ...memory.claims('promoted')], now, goal, redo ?? undefined) && gate.missing.length)
    toldToday(sql).recordWaldo({ id: 'first-report', at: now, surface: null, kind: 'did', text: 'Wrote your first report with what had arrived after a day', reason: `still missing: ${gate.missing.join(', ')}` });
};
