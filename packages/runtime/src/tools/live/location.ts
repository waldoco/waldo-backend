import {
  getLocationHistoryArgsSchema, locationHistoryPointSchema, TOOL_PERMISSIONS, triggerTypeSchema,
  type GetLocationHistoryArgs, type GetLocationHistoryResult, type ToolHandler,
} from '@waldo/contracts';
import { md5Hex } from '../../channels/md5';
import type { ToolDispatcherContext } from '../dispatcher';
import type { OwnerClock } from './get-context';

// The location points the owner shares (contract app/contacts-location.ts), read through the router-signed phone_context read,
// which the database answers only while both location consents stand and only for points of the last 30 days. Coordinates reach
// the model here and nowhere else: the owner's own turn only (the contract's fence), the result lives in that turn
// (turn_only_output), and the phone brain's output is kept out of traces. Nothing here logs a point.
type SignedCall = (fn: string, message: string, args: Record<string, string | number>) => Promise<unknown>;
export type LocationReadBook = Readonly<{ points(since: string): Promise<unknown> }>;
export const LOCATION_PAGE = 100;
const DAY_MS = 86_400_000;

export const locationReadBook = (call: SignedCall | null, doName: string | null): LocationReadBook => ({
  async points(since) {
    if (!call || !doName) return { error: 'not_linked' };
    const payload = JSON.stringify({ source: 'location', since });
    return call('phone_context_read', `phone_context.read.${doName}.${md5Hex(payload)}`, { p_do_name: doName, p_payload: payload });
  },
});

type Unavailable = Extract<GetLocationHistoryResult, { state: 'unavailable' }>['reason'];
const REFUSALS: ReadonlySet<string> = new Set<Unavailable>(['consent_required', 'not_linked']);
const allowlist = triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes('get_location_history'));
const result = (data: GetLocationHistoryResult) => ({ ok: true as const, data, source_taint: null });

// A stored row that does not read as the contract's is left out, never guessed around. A place the phone did not name is absent.
const pointOf = (raw: unknown) => {
  const { place, ...rest } = (raw ?? {}) as Record<string, unknown>;
  const parsed = locationHistoryPointSchema.safeParse({ ...rest, ...(typeof place === 'string' && place ? { place } : {}) });
  return parsed.success ? [parsed.data] : [];
};

export const getLocationHistoryHandler = (book: LocationReadBook, clock: OwnerClock): ToolHandler<GetLocationHistoryArgs, GetLocationHistoryResult, ToolDispatcherContext> => ({
  name: 'get_location_history',
  description:
    `The location points the owner shares from their phone, oldest first from since (default: the last 24 hours; kept 30 days): time, latitude, longitude, accuracy in metres, the place the phone named if any, and change (arrived, left, travel_started, travel_ended or point). ${LOCATION_PAGE} per page; pass next back as since for more. Only in the owner's own turn. Never stored or logged.`,
  schema: getLocationHistoryArgsSchema,
  trigger_allowlist: allowlist,
  autonomy_gated: false,
  turn_only_output: true,
  async handle(args, ctx) {
    const unavailable = (reason: Unavailable) => result({ state: 'unavailable', reason });
    if (ctx?.runOrigin !== 'owner') return unavailable('owner_turn_only');
    const since = new Date(args.since ? Date.parse(args.since) : clock.now().getTime() - DAY_MS).toISOString();
    let raw: unknown;
    try { raw = await book.points(since); } catch { return unavailable('read_failed'); }
    const answer = (raw ?? {}) as { error?: unknown; points?: unknown };
    if (typeof answer.error === 'string') return unavailable(REFUSALS.has(answer.error) ? answer.error as Unavailable : 'read_failed');
    if (!Array.isArray(answer.points)) return unavailable('read_failed');
    const points = answer.points.flatMap(pointOf);
    if (points.length === 0) return unavailable('no_data');
    return result({ state: 'available', points: points.slice(0, LOCATION_PAGE), next: points[LOCATION_PAGE]?.at ?? null }); // fence: schema (one page; next reads the rest, nothing is dropped)
  },
});
