import type { ScheduleEntry } from '@waldo/contracts';
import type { MachineHandler } from '../tasks/machine';

// Schedule and job kinds the one loop replaced. A row or job an older release wrote may still be waiting in an owner's
// object: it is removed when it comes due, with one line saying so, and never throws, so the scheduler neither retries nor
// quarantines it. The kind stays in the persisted schemas so those rows still parse and reach this drain.

// The patrol rows of Waldo's retired look across the owner's plate and of the retired health trigger.
export const INTERVENTION_REVIEW_ID = 'intervention-review';
export const HEALTH_TRIGGER_ID = 'health-trigger';
// The retired daytime memory pass's one-shot row (kind dreaming); the nightly rows of that kind stay live.
export const MEMORY_DAYTIME_ID = 'memory:daytime';

type Line = (entry: Readonly<{ trace: string; hop: string; ms: number; ok: boolean; code: string; detail: string }>) => void;

// The drain deletes the row before the scheduler settles the firing; the settle matches the row's updated_at, so a deleted
// row stays deleted, recurring or not. `alsoDrop` cancels anything else the old kind left queued (its machine jobs).
export const retiredScheduleKind = (deps: Readonly<{ cancel: (id: string) => Promise<void>; log: Line; alsoDrop?: () => void }>) =>
  async (entry: ScheduleEntry): Promise<void> => {
    const trace = `${entry.id}:${entry.occurrence_at}`;
    try {
      await deps.cancel(entry.id);
      deps.alsoDrop?.();
      deps.log({ trace, hop: 'schedule_entry', ms: 0, ok: true, code: 'retired_kind', detail: entry.kind });
    } catch (error) {
      deps.log({ trace, hop: 'schedule_entry', ms: 0, ok: false, code: 'retired_kind_drain_failed', detail: `${entry.kind}: ${String(error)}` });
    }
  };

// A machine job of a retired kind settles without a turn or a message, whatever its worker found or wherever it parked.
export const RETIRED_MACHINE_JOB: MachineHandler = {
  apply: async (_row, _result, io) => { io.settle(); return 'skipped'; },
  parked: async (_row, io) => { io.settle(); return 'skipped'; },
  decidesOnEmpty: true,
};
