import type { OnboardingSource, SourceProgress } from '../inbox/onboarding';

// When onboarding's first report is taken (design ruling, 30 Nov). It waits only on sources that were started for this owner:
// the mail and calendar backfill once a Google account was connected (every kind then ends in a 'finished' fact, done or
// skipped), the health history upload when the owner shares health with Waldo, and the health intake. A source nothing
// writes for is not in the gate. Twenty-four hours after setup was done the report is taken with what exists (no dead end on
// partial data, 16 Nov), and its activity entry names what was missing. An owner who was already using Waldo before setup
// was recorded gets no first report.
export const SETUP_DONE_AT_KEY = 'onboarding_setup_done_at_v1';
export const BACKFILL_STARTED_KEY = 'onboarding_backfill_started_v1';
export const FIRST_REPORT_BACKSTOP_MS = 24 * 60 * 60_000;
// Memory older than this before setup was done means the owner was onboarded before the first report existed.
export const EXISTING_OWNER_MS = 2 * 24 * 60 * 60_000;

export type ReportGateInput = Readonly<{
  setupAt: number | null;
  // The oldest memory entry's creation time, or null when memory is empty.
  oldestMemoryAt: number | null;
  backfillStarted: boolean;
  sharesHealth: boolean;
  progress: readonly SourceProgress[];
  intakePending: boolean;
  // The newest 'finished' onboarding fact, or null when none came.
  lastFinishedAt: number | null;
  // When the loop run that just ended started, and now.
  runStartedAt: number;
  now: number;
}>;
export type ReportGate = Readonly<{ kind: 'never' }> | Readonly<{ kind: 'wait' }> | Readonly<{ kind: 'take'; missing: readonly string[] }>;

export const requiredSources = (input: Pick<ReportGateInput, 'backfillStarted' | 'sharesHealth' | 'progress'>): readonly OnboardingSource[] => {
  const healthStarted = input.sharesHealth || input.progress.some(row => row.source === 'health' && row.state !== 'pending');
  return [...(input.backfillStarted ? ['mail', 'calendar'] as const : []), ...(healthStarted ? ['health'] as const : [])];
};

export const firstReportGate = (input: ReportGateInput): ReportGate => {
  if (input.setupAt === null) return { kind: 'never' };
  if (input.oldestMemoryAt !== null && input.oldestMemoryAt < input.setupAt - EXISTING_OWNER_MS) return { kind: 'never' };
  const state = (source: OnboardingSource) => input.progress.find(row => row.source === source)?.state ?? 'pending';
  const missing: string[] = [...requiredSources(input).filter(source => state(source) !== 'done' && state(source) !== 'skipped'), ...(input.intakePending ? ['health_intake'] : [])];
  if (missing.length === 0) return input.runStartedAt > Math.max(input.setupAt, input.lastFinishedAt ?? 0) ? { kind: 'take', missing } : { kind: 'wait' };
  return input.now >= input.setupAt + FIRST_REPORT_BACKSTOP_MS ? { kind: 'take', missing } : { kind: 'wait' };
};
