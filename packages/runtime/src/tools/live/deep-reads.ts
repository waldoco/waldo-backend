import {
  deviceDayArgsSchema, queryHealthArgsSchema, EXTERNAL_SOURCE_TAINT, requestPhoneSyncArgsSchema, getHealthBaselinesArgsSchema, personViewArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema, whatsNewSinceArgsSchema,
  type DeviceDayArgs, type QueryHealthArgs, type RequestPhoneSyncArgs, type GetHealthBaselinesArgs, type PersonViewArgs, type ToolHandler, type ToolName, type WhatsNewSinceArgs,
} from '@waldo/contracts';
import type { AppSyncTopicV1 } from '../../../../contracts/src/app/sync';
import type { PhoneSyncAsk } from '../../output/live-sync';
import type { PhoneContactsBook } from '../../channels/phone-contacts';
import type { InboxPort } from '../../inbox/store';
import { deviceDay, personView, whatsNewSince } from '../../inbox/views';
import type { ToolDispatcherContext } from '../dispatcher';
import type { OwnerClock } from './get-context';
import { formCurveOf } from '../../health/form-curve';
import { localDayWindow } from '../../health/scores/time';
import { readHealthBaselines, type HealthReadBook } from './health';

const allowlist = (name: ToolName) => triggerTypeSchema.options.filter(trigger => TOOL_PERMISSIONS[trigger].includes(name));
const localDay = (at: Date, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

// The inbox reads. Mail and contact entries carry other people's words, so a result that may hold them is external.
// people: the owner's People map (memory/people.ts peopleLookup); without it, person_view matches only the addresses and name given.
// phoneBook: the owner's phone contacts (channels/phone-contacts.ts); the contacts that are the person join the view.
export const deepReadHandlers = (inbox: () => InboxPort, clock: OwnerClock, health: HealthReadBook, people?: (query: Readonly<{ person?: number; name?: string }>) => Readonly<{ names: readonly string[]; emails: readonly string[] }> | null,
  phoneBook?: () => Pick<PhoneContactsBook, 'matching'>): readonly ToolHandler<never, unknown, ToolDispatcherContext>[] => {
  const whatsNew: ToolHandler<WhatsNewSinceArgs, unknown, ToolDispatcherContext> = {
    name: 'whats_new_since',
    description: 'Every fact Waldo was told after a cursor (mail, calendar, device, place, weather, contacts, health arrivals, timers), oldest first, optionally only some kinds. Pages: pass back next until it is null. unreadable counts facts that could not be read.',
    schema: whatsNewSinceArgsSchema, trigger_allowlist: allowlist('whats_new_since'), autonomy_gated: false,
    async handle(args, ctx) {
      const { through, ...read } = whatsNewSince(inbox(), args.cursor, args.kinds, args.limit);
      // A read of some kinds skipped the others, so only a read of every kind counts as read for the loop's cursor.
      if (!args.kinds) ctx.runScope?.readFacts?.(args.cursor, through);
      return { ok: true, data: read, source_taint: EXTERNAL_SOURCE_TAINT };
    },
  };
  const person: ToolHandler<PersonViewArgs, unknown, ToolDispatcherContext> = {
    name: 'person_view',
    description: 'One person joined across what arrived: their contact entries, mail from any of their addresses, and calendar events whose title names them (labelled name_in_title: judge whether it is them), newest last. Give a People-map person id, emails, a name or nickname, or any of these; the People map adds the addresses and names it holds for them.',
    schema: personViewArgsSchema, trigger_allowlist: allowlist('person_view'), autonomy_gated: false,
    async handle(args) {
      const known = people && (args.person !== undefined || args.name) ? people({ ...(args.person !== undefined ? { person: args.person } : {}), ...(args.name ? { name: args.name } : {}) }) : null;
      if (args.person !== undefined && !known) return { ok: false, code: 'not_found', error: `No person ${args.person} is in the owner's People map.`, source_taint: null };
      const emails = [...new Set([...args.emails, ...(known?.emails ?? [])])], names = [...new Set([...(args.name ? [args.name] : []), ...(known?.names ?? [])])];
      return { ok: true, data: { ...personView(inbox(), { emails, names }, args.max), ...(phoneBook ? { phone_book: phoneBook().matching({ emails, names }) } : {}) }, source_taint: EXTERNAL_SOURCE_TAINT };
    },
  };
  const device: ToolHandler<DeviceDayArgs, unknown, ToolDispatcherContext> = {
    name: 'device_day',
    description: "One local day of the owner's phone, oldest first: places, weather, device events and app opens. The day is in the owner's time zone and must not be after today.",
    schema: deviceDayArgsSchema, trigger_allowlist: allowlist('device_day'), autonomy_gated: false,
    async handle(args) {
      const today = localDay(clock.now(), clock.timezone);
      if (args.day > today) return { ok: false, code: 'invalid_args', error: `day must not be after today (${today}) in the owner's time zone` };
      return { ok: true, data: deviceDay(inbox(), args.day, clock.timezone), source_taint: null };
    },
  };
  const baselines: ToolHandler<GetHealthBaselinesArgs, unknown, ToolDispatcherContext> = {
    name: 'get_health_baselines',
    description: "The owner's own usual range for up to eight health signals, from their recent days, to judge whether today is unusual for them. Signals read out of another record (sleep stages) have no baseline. The numbers are never logged.",
    schema: getHealthBaselinesArgsSchema, trigger_allowlist: allowlist('get_health_baselines'), autonomy_gated: false, turn_only_output: true,
    async handle(args) { return { ok: true, data: await readHealthBaselines(health, clock, args.signals), source_taint: null }; },
  };
  const query: ToolHandler<QueryHealthArgs, unknown, ToolDispatcherContext> = {
    name: 'query_health',
    description: "The owner's health history as aggregates, and their Form across a day. aggregate: one metric by day (up to 400 days), week, day of week or hour, with stats, trend and a lagged comparison. daily: per-day, per-source rows, up to 8 signals and 400 days. form: one day's Form curve, measured so far and, for today, projected. sleep_midpoint is by day only. provider_* are WHOOP's own scores (method whoop), never Waldo's.",
    schema: queryHealthArgsSchema, trigger_allowlist: allowlist('query_health'), autonomy_gated: false, turn_only_output: true,
    async handle(args) {
      const consent = await health.consent();
      if (consent.kind !== 'granted') return { ok: true, data: { state: 'unavailable', reason: consent.kind }, source_taint: null };
      if (args.view === 'form') {
        const today = localDay(clock.now(), clock.timezone);
        if (args.from > today) return { ok: false, code: 'invalid_args', error: `day must not be after today (${today}) in the owner's time zone` };
        if (!health.scores) return { ok: true, data: { state: 'unavailable', reason: 'unsupported' }, source_taint: null };
        const row = await health.scores(args.from).catch(() => undefined);
        if (row === undefined) return { ok: false, code: 'transient', error: 'read_failed' };
        // Read as the app reads it, so the model and the owner's calendar day see one curve; nothing is kept.
        const end = localDayWindow(args.from, clock.timezone).end;
        return { ok: true, data: { day: args.from, ...formCurveOf(row, args.from, clock.now().getTime(), end, true) }, source_taint: null };
      }
      const read = args.view === 'aggregate' ? health.aggregate : health.daily;
      if (!read) return { ok: true, data: { state: 'unavailable', reason: 'unsupported' }, source_taint: null };
      if (args.view === 'daily') {
        const rows = await health.daily!({ from: args.from, to: args.to, signals: args.signals ?? [] }).catch(() => null);
        return rows === null ? { ok: false, code: 'transient', error: 'read_failed' } : { ok: true, data: rows, source_taint: null };
      }
      const answer = await health.aggregate!({
        metric: args.metric!, ...(args.method ? { method: args.method } : {}), from: args.from, to: args.to, grain: args.grain!, stats: args.stats!,
        ...(args.compare_metric ? { compare: { metric: args.compare_metric, ...(args.compare_method ? { method: args.compare_method } : {}), lag_days: args.lag_days! } } : {}),
      });
      return 'error' in answer ? { ok: false, code: answer.error === 'invalid_request' ? 'invalid_args' : answer.error === 'not_linked' ? 'not_found' : 'transient', error: answer.error } : { ok: true, data: answer, source_taint: null };
    },
  };
  return [whatsNew, person, device, baselines, query] as never;
};

// The phone sync port (output/live-sync.ts phoneSyncPort): socket when the app is open, else a coalesced silent push; rate-limited.
export type PhoneSync = Readonly<{ request(topics: readonly AppSyncTopicV1[]): Promise<PhoneSyncAsk> }>;
// How each route went, in words the model can pass on. Delivery is best effort: the phone may be off, asleep, locked, or out of
// iOS's background budget, so no route promises a time.
const HOW: Readonly<Record<PhoneSyncAsk['route'], string>> = {
  socket: 'Sent now over the open app connection.',
  push: 'Sent as a silent push; the phone runs it when the OS lets the app wake, which may be later or not at all.',
  coalesced: 'Held for the next silent push (Apple paces them: one about every 20 minutes); the phone runs it when the OS lets the app wake.',
  none: 'Not sent: no phone can be reached (no app device registered, or silent push is off). Nothing will arrive from this ask.',
  rate_limited: 'Not sent: this hour already had its phone asks. Nothing will arrive from this ask.',
};
export const requestPhoneSyncHandler = (sync: PhoneSync): ToolHandler<RequestPhoneSyncArgs, unknown, ToolDispatcherContext> => ({
  name: 'request_phone_sync',
  description: "Ask the owner's phone to read what it holds now and upload it, when a fact you need looks stale or missing: health_ingest (its health store), phone_calendar, contacts, location, device (place and zone), screen_time; other topics only refresh the app's screens. Delivery is best effort with no time promised. Each upload that answers lands as a phone_sync_answered fact naming the request_id, in this run if it is still open or the next; no fact means not answered yet, not that nothing changed.",
  schema: requestPhoneSyncArgsSchema, trigger_allowlist: allowlist('request_phone_sync'), autonomy_gated: false,
  async handle(args) {
    const { route, request_id } = await sync.request(args.topics);
    return { ok: true, data: { request_id, route, sent: request_id !== null, delivery: 'best_effort', how: HOW[route] }, source_taint: null };
  },
});
