import type { Scheduler } from '../scheduler/multiplexer';
import { localIso } from '../channels/reminders';
import { produceHealthScores, statedNeedOf, type ProducerDeps, type ProducerFailure, type ProducerOutcome } from './producer';
import { detectHealthWakes, healthSnapshot, type HealthSnapshot, type HealthWakeReason } from './wakes';

// The owner's derived rows are recomputed in the owner's own object, one recompute at a time. Every upload that changed a
// reading, every wearable sync, and every calendar change on the owner's today asks for one; the asks inside one window
// are one recompute, which reads the month once and writes through the database's read fence. The entry is
// infrastructure work: no model turn and no message, so it is not held by quiet hours or an unconfirmed zone. A day it
// changed reaches the loop as a fact, and whether to speak is the loop's call.
export const HEALTH_RECOMPUTE_ID = 'health-recompute';
// Long enough to take one sync's run of upload batches, short enough that a change reaches the trigger within a minute.
export const HEALTH_RECOMPUTE_WINDOW_MS = 60_000;

export type HealthRecomputeDeps = Readonly<{
  scheduler: Pick<Scheduler, 'lookup' | 'schedule'>;
  now(): number;
  // The owner's own zone, read when the recompute runs. It names the owner's local today, whichever zone a reading came from.
  ownerZone(): string;
  producer: ProducerDeps;
  // Drops the cached calendar demand for one local day, so the next recompute reads that day's busy minutes again.
  forgetDemand?(day: string): void;
  // Every day whose stored row a run wrote anew or changed is woken once, for the loop's next run to read. Today's reasons
  // come from comparing the newest model-use row before the run with the one after it, plus a zone change the producer saw;
  // they describe the change and never decide whether there is one. runStartedAt names the run, so each run's wake is its own.
  wakes?: Readonly<{
    readContext(): Promise<unknown>;
    woken(day: string, reasons: readonly HealthWakeReason[], runStartedAt: number): Promise<void>;
    // Reasons an upload named rather than the rows (a workout that just ended), for a run that started at runStartedAt. They
    // go to the trigger with the run's own, once today's row is there to read, even when the run changed no row.
    noted?(runStartedAt: number): readonly HealthWakeReason[];
  }>;
}>;

// A failed run names the step that failed and the database's closed answer, as one typed code such as
// context_write:invalid_request, so the log line says which call refused without carrying anything it was sent.
export class HealthRecomputeFailed extends Error {
  readonly errorCode: `${ProducerFailure['step']}:${ProducerFailure['code']}` | null;
  constructor(failure: ProducerFailure | undefined) {
    super('health recompute failed');
    this.errorCode = failure ? `${failure.step}:${failure.code}` : null;
  }
}

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);

const read = async (readContext: () => Promise<unknown>): Promise<HealthSnapshot | null> => healthSnapshot(await readContext());

export const healthRecompute = (deps: HealthRecomputeDeps) => {
  // Today's reasons. A read that fails names none, and never fails the recompute: a retry would only run the producer again.
  const todayReasons = async (wakes: NonNullable<HealthRecomputeDeps['wakes']>, before: HealthSnapshot | null, today: string, startedAt: number): Promise<HealthWakeReason[]> => {
    try {
      const after = await read(wakes.readContext);
      if (!after || after.day !== today) return [];
      const { readSettings } = deps.producer;
      const stated = readSettings ? statedNeedOf(await readSettings().catch(() => null)) : null;
      const needChangedAt = readSettings ? stated?.changedAt ?? (stated ? null : 'unknown') : null;
      return [...await detectHealthWakes({ before, after, today, readDebt: async day => deps.producer.readScores?.(day), needChangedAt }), ...(wakes.noted?.(startedAt) ?? [])];
    } catch { console.error('health wake check failed'); return []; }
  };
  const ask = async (): Promise<void> => {
    const now = deps.now(), found = deps.scheduler.lookup(HEALTH_RECOMPUTE_ID);
    // One already waiting takes this upload too. One that is due or running may have read before this batch committed, and
    // a paused one is retried by new readings, so each of those is armed for a fresh window. A row this Worker cannot read
    // is left as the Worker that wrote it set it.
    if (found.state === 'unreadable' || (found.state === 'entry' && found.entry.status === 'armed' && found.entry.due_at > now)) return;
    const at = now + HEALTH_RECOMPUTE_WINDOW_MS;
    await deps.scheduler.schedule({ id: HEALTH_RECOMPUTE_ID, kind: 'provider_sync', occurrenceAt: at, dueAt: at, payloadRefs: { id: HEALTH_RECOMPUTE_ID } });
  };
  return {
    ask,
    // A calendar change on the owner's today can move Weight. It asks only when the owner's shared health already holds a
    // row for today, read under the storage consent the recompute writes under: an owner who never shared or withdrew costs
    // nothing, and no row is begun from the calendar alone. Today's busy minutes are cached, so they are dropped first.
    async calendarChanged(): Promise<'asked' | 'no_row'> {
      const today = localIso(deps.now(), deps.ownerZone()).slice(0, 10);
      if (record(record(await deps.producer.readScores?.(today))?.scores)?.day !== today) return 'no_row';
      deps.forgetDemand?.(today);
      await ask();
      return 'asked';
    },
    // A recompute that failed throws, so the scheduler retries it and then pauses it; the next upload asks again.
    async run(): Promise<ProducerOutcome> {
      const now = deps.now(), timezone = deps.ownerZone(), today = localIso(now, timezone).slice(0, 10), wakes = deps.wakes ?? null;
      const before = wakes ? await read(wakes.readContext).catch((): null => null) : null;
      const failures: ProducerFailure[] = [];
      const changed = new Map<string, Set<HealthWakeReason>>();
      const tag = (day: string, reasons: readonly HealthWakeReason[]) => { const held = changed.get(day) ?? new Set(); for (const reason of reasons) held.add(reason); changed.set(day, held); };
      const outcome = await produceHealthScores({ ...deps.producer, onFailure: failure => failures.push(failure),
        ...(wakes ? { onDayChanged: (day: string) => tag(day, []), onZoneChange: async (day: string) => tag(day, ['zone_change']) } : {}) }, { now, timezone });
      if (outcome === 'failed') throw new HealthRecomputeFailed(failures[0]);
      if (!wakes) return outcome;
      if (outcome === 'written' || (wakes.noted?.(now).length ?? 0) > 0) { const reasons = await todayReasons(wakes, before, today, now); if (reasons.length) tag(today, reasons); }
      for (const [day, reasons] of changed) {
        try { await wakes.woken(day, [...reasons], now); } catch { console.error('health wake failed'); }
      }
      return outcome;
    },
  };
};
export type HealthRecompute = ReturnType<typeof healthRecompute>;
