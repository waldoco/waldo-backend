import {
  deleteHealthLogArgsSchema, listHealthLogsArgsSchema, logMealArgsSchema, logWorkoutArgsSchema, setSleepNeedArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema,
  type DeleteHealthLogArgs, type ListHealthLogsArgs, type LogMealArgs, type LogWorkoutArgs, type SetSleepNeedArgs, type SetSleepNeedResult, type ToolHandler, type ToolName,
} from '@waldo/contracts';
import { healthSleepNeedMinutesV1Schema } from '../../../contracts/src/app/health-ingest';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import type { OwnerClock } from '../tools/live/get-context';
import { localIso, localToEpoch } from './reminders';
import { md5Hex } from './md5';
import { OwnerDirectoryError } from '../identity/owner-directory';

// A9 (BUILD_PLAN_2026-09-25): meal + workout logging over the signed router rail. The DO
// signs md5 of the exact payload text it sends (the RPC takes text and casts to jsonb
// server-side, so Postgres jsonb re-serialization can never desync the signature). Reads
// degrade to empty when the store is unlinked so the proactive beats never break on it.
export type HealthSource = 'telegram' | 'whatsapp' | 'console';

export type HealthLogEntry = Readonly<{
  id: number;
  kind: 'meal' | 'workout';
  logged_at: string;
  source: string;
  payload: Record<string, unknown>;
}>;

export type RemovedHealthLog = Readonly<{ id: number; kind: 'meal' | 'workout'; at: string; payload: Record<string, unknown> }>;

type SignedCall = (fn: string, message: string, args: Record<string, string | number>) => Promise<unknown>;

export type HealthLogBook = Readonly<{
  linked(): boolean;
  log(kind: 'meal' | 'workout', payload: Record<string, unknown>, atLocal: string | undefined): Promise<{ id: number; at: string }>;
  recent(limit: number): Promise<readonly HealthLogEntry[]>;
  // The removed entry at the owner's local time, or null when the owner has no log with that id.
  remove(id: number): Promise<RemovedHealthLog | null>;
}>;

const NOT_LINKED = 'health logging is not linked yet';
// health_log_add answers 0 when the owner has no live health storage consent; nothing was written.
const SHARING_OFF = 'Health sharing is off: the owner has not allowed Waldo to keep health data, so nothing was logged. They can turn health sharing on in the app.';

export const healthLogBook = (
  call: SignedCall | null,
  doName: string | null,
  source: HealthSource,
  clock: OwnerClock,
  onReadError?: (error: unknown) => void,
): HealthLogBook => {
  const linked = () => call !== null && !!doName;
  return {
    linked,
    async log(kind, payload, atLocal) {
      if (!call || !doName) throw new Error(NOT_LINKED);
      const at = atLocal === undefined ? clock.now().getTime() : localToEpoch(atLocal, clock.timezone);
      if (!Number.isFinite(at) || at <= 0) throw new Error(`could not place ${atLocal} on the timeline`);
      // JSON.stringify keeps the construction order below, and that exact text is both the
      // RPC argument and the md5 pre-image - one serialization, no emulation.
      const body = JSON.stringify(payload);
      const id = (await call('health_log_add', `health.add.${doName}.${kind}.${source}.${md5Hex(body)}`, {
        p_do_name: doName, p_kind: kind, p_logged_at: new Date(at).toISOString(), p_source: source, p_payload: body,
      })) as number | null;
      if (id === null) throw new Error(NOT_LINKED);
      if (id === 0) throw new Error(SHARING_OFF);
      return { id, at: localIso(at, clock.timezone) };
    },
    async recent(limit) {
      if (!call || !doName) return [];
      try {
        const rows = (await call('health_log_recent', `health.recent.${doName}.${limit}`, { p_do_name: doName, p_limit: limit })) as HealthLogEntry[];
        return Array.isArray(rows) ? rows : [];
      } catch (error) {
        onReadError?.(error);
        return [];
      }
    },
    async remove(id) {
      if (!call || !doName) throw new Error(NOT_LINKED);
      const rows = (await call('health_log_delete', `health.delete.${doName}.${id}`, { p_do_name: doName, p_id: id })) as HealthLogEntry[] | null;
      const row = Array.isArray(rows) ? rows[0] : undefined;
      return row ? { id: row.id, kind: row.kind, at: localIso(Date.parse(row.logged_at), clock.timezone), payload: row.payload } : null;
    },
  };
};

// A log written in a turn that had read outside content (mail, an invite, a page) carries that mark, so its words are read back as
// outside content, never as the owner's.
const OUTSIDE_MARK = 'from_outside_content';
const fromOutside = (entry: HealthLogEntry): boolean => entry.payload[OUTSIDE_MARK] === true;
const marked = (payload: Record<string, unknown>, ctx: ToolDispatcherContext | undefined): Record<string, unknown> =>
  ctx?.toolArgSourceTaint === 'external' ? { ...payload, [OUTSIDE_MARK]: true } : payload;

// Terse ledger lines for the proactive beats: data only, estimates marked, never a diagnosis.
export const healthSection = (entries: readonly HealthLogEntry[], timezone: string): string => {
  if (entries.length === 0) return '';
  const line = (entry: HealthLogEntry): string => {
    const when = localIso(Date.parse(entry.logged_at), timezone).slice(5).replace('T', ' ');
    const payload = entry.payload;
    // Its words may be outside content's, and this section is context no turn's taint covers, so only list_health_logs shows them.
    if (fromOutside(entry)) return `- ${when} ${entry.kind} logged after reading outside content (list_health_logs shows it)`;
    if (entry.kind === 'meal') {
      const description = typeof payload['description'] === 'string' ? (payload['description'] as string).slice(0, 120) : 'meal';
      const estimate = typeof payload['calories_estimate'] === 'number' ? ` (~${payload['calories_estimate']} kcal, estimate)` : '';
      return `- ${when} meal: ${description}${estimate}`;
    }
    const type = typeof payload['type'] === 'string' ? (payload['type'] as string).slice(0, 60) : 'workout';
    const duration = typeof payload['duration_minutes'] === 'number' ? `, ${payload['duration_minutes']} min` : '';
    return `- ${when} workout: ${type}${duration}`;
  };
  return ['Recent health logs (owner-logged; calorie figures are estimates):', ...entries.map(line)].join('\n');
};

const allowlist = (name: ToolName) => triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes(name));

type LogResult = { id: number; kind: 'meal' | 'workout'; at: string };
type ListResult = { linked: boolean; entries: readonly HealthLogEntry[] };
type DeleteResult = { removed: RemovedHealthLog };

export const healthLogHandlers = (book: HealthLogBook) => [
  {
    name: 'log_meal',
    description:
      'Log a meal the owner told you about or showed you in a photo. Store what they said (or what the photo shows, named as such); add calories_estimate only when it is honestly inferable, and always present it as an estimate. When the owner has not asked to log a photo, judge whether it is their meal: log it and say so, or describe it and ask. Log and nudge, never diagnose.',
    schema: logMealArgsSchema,
    trigger_allowlist: allowlist('log_meal'),
    autonomy_gated: false,
    mutates_state: true,
    async handle(args, ctx?: ToolDispatcherContext) {
      try {
        const payload: Record<string, unknown> = { description: args.description };
        if (args.items !== undefined) payload['items'] = args.items;
        if (args.calories_estimate !== undefined) payload['calories_estimate'] = args.calories_estimate;
        const logged = await book.log('meal', marked(payload, ctx), args.at);
        return { ok: true, data: { ...logged, kind: 'meal' as const }, source_taint: null };
      } catch (error) {
        return { ok: false, code: error instanceof Error && error.message === NOT_LINKED ? 'transient' : error instanceof Error && error.message === SHARING_OFF ? 'forbidden' : 'invalid_args', error: error instanceof Error ? error.message : String(error) };
      }
    },
  } satisfies ToolHandler<LogMealArgs, LogResult, ToolDispatcherContext>,
  {
    name: 'log_workout',
    description: 'Log a workout the owner told you about: type, optional duration and notes. Log and nudge, never diagnose.',
    schema: logWorkoutArgsSchema,
    trigger_allowlist: allowlist('log_workout'),
    autonomy_gated: false,
    mutates_state: true,
    async handle(args, ctx?: ToolDispatcherContext) {
      try {
        const payload: Record<string, unknown> = { type: args.type };
        if (args.duration_minutes !== undefined) payload['duration_minutes'] = args.duration_minutes;
        if (args.notes !== undefined) payload['notes'] = args.notes;
        const logged = await book.log('workout', marked(payload, ctx), args.at);
        return { ok: true, data: { ...logged, kind: 'workout' as const }, source_taint: null };
      } catch (error) {
        return { ok: false, code: error instanceof Error && error.message === NOT_LINKED ? 'transient' : error instanceof Error && error.message === SHARING_OFF ? 'forbidden' : 'invalid_args', error: error instanceof Error ? error.message : String(error) };
      }
    },
  } satisfies ToolHandler<LogWorkoutArgs, LogResult, ToolDispatcherContext>,
  {
    name: 'list_health_logs',
    description: "The owner's recent meal and workout logs, newest first. Entries are what the owner logged, except one marked from_outside_content, which was logged after reading outside content; calorie figures are estimates.",
    schema: listHealthLogsArgsSchema,
    trigger_allowlist: allowlist('list_health_logs'),
    autonomy_gated: false,
    // The entries carry the owner's values: the model sees them in this turn only, never the cross-turn tool ledger.
    turn_only_output: true,
    async handle(args) {
      const entries = (await book.recent(args.limit)).filter((entry) => args.kind === undefined || entry.kind === args.kind);
      return { ok: true, data: { linked: book.linked(), entries }, source_taint: entries.some(fromOutside) ? 'external' : null };
    },
  } satisfies ToolHandler<ListHealthLogsArgs, ListResult, ToolDispatcherContext>,
  {
    name: 'delete_health_log',
    description: "Remove one of the owner's meal or workout logs by id: the id log_meal or log_workout returned, or one from list_health_logs. Use it when the owner asks to undo or remove a log. The result is the entry removed; tell the owner which entry it was in words (what and when, not its figures), so they can log it again if it was a mistake.",
    schema: deleteHealthLogArgsSchema,
    trigger_allowlist: allowlist('delete_health_log'),
    autonomy_gated: false,
    // The entries carry the owner's values: the model sees them in this turn only, never the cross-turn tool ledger.
    turn_only_output: true,
    mutates_state: true,
    async handle(args) {
      try {
        const removed = await book.remove(args.id);
        if (removed === null) return { ok: false, code: 'not_found', error: 'The owner has no health log with that id. Use list_health_logs to see the ids.' };
        return { ok: true, data: { removed }, source_taint: null };
      } catch (error) {
        if (error instanceof Error && error.message === NOT_LINKED) return { ok: false, code: 'transient', error: NOT_LINKED };
        // The database answered with an error, so the delete rolled back. A timeout, a lost connection or a gateway error can
        // come after the delete committed: then nothing is known, and a second delete would only answer not_found.
        if (error instanceof OwnerDirectoryError && error.status < 500) return { ok: false, code: 'transient', error: 'the health log could not be removed' };
        return { ok: false, code: 'transient', error: 'It is not known whether the health log was removed: the answer was lost. Call list_health_logs to see whether it is still there before telling the owner.' };
      }
    },
  } satisfies ToolHandler<DeleteHealthLogArgs, DeleteResult, ToolDispatcherContext>,
];

// The owner's own sleep need, from chat on any surface. The figure goes to the health plane's setting and nowhere else; the
// model hears a word back. A write the health plane did not store as asked is a failure, never a "saved". A saved need asks
// for a recompute, so the owner's rows move to it without waiting for the next upload; that ask never fails the save.
export const sleepNeedHandler = (write: (payload: string) => Promise<unknown>, saved?: () => Promise<void>) => ({
  name: 'set_sleep_need',
  description: 'Save the sleep need the owner tells you they have ("I need about 8 hours"), or clear it when they ask. It is kept in their health settings only, never in memory.',
  schema: setSleepNeedArgsSchema,
  trigger_allowlist: allowlist('set_sleep_need'),
  autonomy_gated: false,
  mutates_state: true,
  async handle(args) {
    // The health plane answers the stored need with when it changed; only the need is checked.
    const answer = await write(JSON.stringify({ sleep_need_minutes: args.minutes }));
    const stored = typeof answer === 'object' && answer !== null && 'sleep_need_minutes' in answer
      ? healthSleepNeedMinutesV1Schema.nullable().safeParse(answer.sleep_need_minutes) : null;
    if (!stored?.success || stored.data !== args.minutes) return { ok: false, code: 'transient', error: 'the sleep need was not saved' };
    await saved?.().catch(() => { console.error('health recompute ask failed'); });
    return { ok: true, data: { state: args.minutes === null ? 'cleared' : 'set' }, source_taint: null };
  },
} satisfies ToolHandler<SetSleepNeedArgs, SetSleepNeedResult, ToolDispatcherContext>);
