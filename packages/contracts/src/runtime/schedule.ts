import { z } from 'zod';
import type { TriggerType } from '../core/trigger';

export const scheduleKindSchema = z.enum([
  'journal',
  'handoff',
  'pre_activity_spot',
  'brief',
  'pre_brief_sweep',
  'patrol',
  'dreaming',
  'reminder',
  'heartbeat',
  'standing_order',
  'watch_upkeep',
  'provider_sync',
  'forget_purge',
  'connect_poll',
  'loop_run',
  'app_sync_push',
]);
export type ScheduleKind = z.infer<typeof scheduleKindSchema>;

export const scheduleKindPriority: Readonly<Record<ScheduleKind, number>> = {
  journal: 0,
  handoff: 1,
  pre_activity_spot: 2,
  brief: 3,
  pre_brief_sweep: 4,
  patrol: 5,
  dreaming: 6,
  reminder: 7,
  heartbeat: 8,
  standing_order: 9,
  watch_upkeep: 10,
  provider_sync: 11,
  forget_purge: 12,
  connect_poll: 13,
  loop_run: 14,
  app_sync_push: 15,
};

export const scheduleKindTrigger: Readonly<Record<ScheduleKind, TriggerType | null>> = {
  journal: null,
  handoff: null,
  pre_activity_spot: 'pre_activity_spot',
  brief: 'brief',
  pre_brief_sweep: 'pre_brief_sweep',
  patrol: 'patrol',
  dreaming: 'dreaming_mode',
  reminder: null,
  // The heartbeat tick is a deterministic scan, not an LLM turn (HEARTBEAT_AND_CRON plan H1).
  heartbeat: null,
  // A standing-order fire runs the same machine-turn path as a reminder fire (A7).
  standing_order: null,
  // Keeping the owner's Google push watches started is infrastructure work with no model turn and no message.
  watch_upkeep: null,
  // Syncing a connected wearable's readings into the health plane is infrastructure work: no model turn and no message.
  provider_sync: null,
  // Clearing a forgotten topic from the owner's stores is infrastructure work: no model turn and no message.
  forget_purge: null,
  // Asking an app's sign-in service whether the owner entered a device code is infrastructure work: no model turn.
  connect_poll: null,
  // ONE_LOOP: a timed run of the one agent loop (the baseline Brief, Check-in and Close, a model-set follow-up or defer, a
  // burst of new facts). The run itself is an ordinary owner-object run; the row only says when.
  loop_run: null,
  app_sync_push: null,
};

export const scheduleStatusSchema = z.enum(['armed', 'quarantined']);
export type ScheduleStatus = z.infer<typeof scheduleStatusSchema>;

export const scheduleCronExpressionSchema = z.string().min(9).max(64).regex(/^[\d*,\/\- ]+$/);

export const scheduleRecurrenceSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('interval'),
    every_ms: z.int().positive(),
    phase_ms: z.int().nonnegative().default(0),
  }),
  z.strictObject({
    type: z.literal('daily_local'),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    timezone: z.string().min(1).max(64),
  }),
  z.strictObject({
    type: z.literal('weekdays_local'),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    timezone: z.string().min(1).max(64),
  }),
  z.strictObject({
    type: z.literal('weekly_local'),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    timezone: z.string().min(1).max(64),
    weekday: z.int().min(0).max(6),
  }),
  z.strictObject({
    type: z.literal('cron'),
    // Numeric 5-field cron (minute hour day-of-month month day-of-week); parseCronExpression
    // validates ranges at create time, this screen only keeps the charset bounded.
    expression: scheduleCronExpressionSchema,
    timezone: z.string().min(1).max(64),
  }),
]);
export type ScheduleRecurrence = z.infer<typeof scheduleRecurrenceSchema>;

const schedulePayloadRefKeySchema = z
  .string()
  .regex(/^(id|cursor|[a-z][a-z0-9_]*_(id|ids|cursor))$/);
export const schedulePayloadRefsSchema = z.record(
  schedulePayloadRefKeySchema,
  z.string().min(1).max(200),
);
export type SchedulePayloadRefs = z.infer<typeof schedulePayloadRefsSchema>;

export const scheduleEntrySchema = z
  .strictObject({
    id: z.string().min(1),
    kind: scheduleKindSchema,
    occurrence_at: z.int().nonnegative(),
    due_at: z.int().nonnegative(),
    recurrence: scheduleRecurrenceSchema.nullable(),
    payload_refs: schedulePayloadRefsSchema,
    status: scheduleStatusSchema,
    attempts: z.int().nonnegative(),
    last_fired_at: z.int().nonnegative().nullable(),
    quarantined_until: z.int().nonnegative().nullable(),
    created_at: z.int().nonnegative(),
    updated_at: z.int().nonnegative(),
  })
  .refine((entry) => entry.due_at >= entry.occurrence_at, {
    error: 'due_at must be greater than or equal to occurrence_at',
    path: ['due_at'],
  })
  .refine((entry) => entry.updated_at >= entry.created_at, {
    error: 'updated_at must be greater than or equal to created_at',
    path: ['updated_at'],
  })
  .refine((entry) => (entry.status === 'quarantined') === (entry.quarantined_until !== null), {
    error: 'quarantined_until is required only for quarantined schedules',
    path: ['quarantined_until'],
  });
export type ScheduleEntry = z.infer<typeof scheduleEntrySchema>;

export function scheduleKindCanQuarantine(kind: ScheduleKind): boolean {
  return kind !== 'journal' && kind !== 'handoff';
}

export function nextWakeBound(entries: readonly unknown[]): number | null {
  let earliest: number | null = null;

  for (const candidate of entries) {
    const entry = scheduleEntrySchema.parse(candidate);
    const bound = entry.status === 'armed' ? entry.due_at : entry.quarantined_until;
    if (bound !== null && (earliest === null || bound < earliest)) {
      earliest = bound;
    }
  }

  return earliest;
}
