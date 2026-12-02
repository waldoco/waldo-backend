import type { OnboardingSource, SourceProgress } from '../inbox/onboarding';

// When onboarding's first report is taken (design ruling, 30 Nov). It waits only on the mail and calendar backfill the server
// itself started once a Google account was connected (every kind then ends in a 'finished' fact, done or skipped). Health is
// not waited on: the first run reads the health it can reach, and the health read carries on beside it and revises what
// Waldo knows. Twenty-four hours after setup the report is taken with what exists (no dead end on partial data, 16 Nov), and
// its activity entry names what was missing. An owner who sets up again (a start once onboarding finished) gets the report
// again from the first run after that start, however long they have used Waldo.
export const SETUP_DONE_AT_KEY = 'onboarding_setup_done_at_v1';
// When the owner last started setup again; it stands for setup in the gate, and the report taken before it is replaced.
export const SETUP_REDO_AT_KEY = 'onboarding_setup_redo_at_v1';
export const BACKFILL_STARTED_KEY = 'onboarding_backfill_started_v1';
export const FIRST_REPORT_BACKSTOP_MS = 24 * 60 * 60_000;

export type ReportGateInput = Readonly<{
  // When setup was done, or last started again, whichever is later.
  setupAt: number | null;
  backfillStarted: boolean;
  progress: readonly SourceProgress[];
  // The newest 'finished' onboarding fact, or null when none came.
  lastFinishedAt: number | null;
  // When the loop run that just ended started, and now.
  runStartedAt: number;
  now: number;
}>;
export type ReportGate = Readonly<{ kind: 'never' }> | Readonly<{ kind: 'wait' }> | Readonly<{ kind: 'take'; missing: readonly string[] }>;

export const requiredSources = (input: Pick<ReportGateInput, 'backfillStarted'>): readonly OnboardingSource[] =>
  input.backfillStarted ? ['mail', 'calendar'] : [];

export const firstReportGate = (input: ReportGateInput): ReportGate => {
  if (input.setupAt === null) return { kind: 'never' };
  const state = (source: OnboardingSource) => input.progress.find(row => row.source === source)?.state ?? 'pending';
  const missing: string[] = requiredSources(input).filter(source => state(source) !== 'done' && state(source) !== 'skipped');
  if (missing.length === 0) return input.runStartedAt > Math.max(input.setupAt, input.lastFinishedAt ?? 0) ? { kind: 'take', missing } : { kind: 'wait' };
  return input.now >= input.setupAt + FIRST_REPORT_BACKSTOP_MS ? { kind: 'take', missing } : { kind: 'wait' };
};
