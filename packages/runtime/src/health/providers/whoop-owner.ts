import { healthIngestReceiptV1Schema, healthSampleV1Schema, type HealthSampleV1 } from '../../../../contracts/src/app/health-ingest';
import { sleepJustEnded, workoutJustEnded } from '../wake-notice';
import { invokeHealth } from '../../channels/app-health';
import { HANDOFF_CODE_TTL_MS, newHandoff } from '../../channels/connect-confirm';
import { md5Hex } from '../../channels/md5';
import { hex } from '../../identity/owner-directory';
import { OAuthProxyError, type OAuthProxy } from '../../connectors/oauth-proxy-client';
import { HEALTH_PROVIDER_SCORES_CONSENT_VERSION_V1 } from '../../../../contracts/src/app/health-ingest';
import { healthHistoryProgressV1Schema } from '../../../../contracts/src/app/health-history';
import { inboxDedupeKey, type InboxFactInput } from '../../../../contracts/src/inbox/facts';
import type { healthProviderKindV1Schema } from '../../../../contracts/src/app/health-providers';
import { whoopClient, whoopStartUrl, whoopPins, WhoopError, WHOOP_LEGACY_SCOPES, WHOOP_SCOPES, type EdgeReply, type WhoopCall, type WhoopConfig } from './whoop-client';
import {
  whoopBodySamples, whoopCycleSamples, whoopDeletions, whoopNapSamples, whoopNightSamples, whoopWorkoutSamples, withoutProviderScores,
  type WhoopDeletion, type WhoopRecovery, type WhoopSleep, type WhoopWorkout,
} from './whoop-map';

// The owner object's side of WHOOP: connect, sync, webhook hints, disconnect. Every token lives at the oauth-proxy Edge
// Function, which exchanges the code, makes each WHOOP request, and refreshes and rotates the single-use refresh token with a
// compare-and-set; this object never receives a token, a code's result or the client secret. It is the one retry owner per
// connection: it refreshes once, single-file, with the version a failing call reported, and then retries once. Every reading
// goes through the same signed waldo.health_ingest the app uses, so consent, epochs, revisions and idempotency are the
// database's, not this module's. Nothing here stores a reading or a zone, and the only things it keeps in the object are ids,
// dates, a token version and counters.
export const WHOOP_SYNC_ID = 'whoop-sync';
const SOURCE = 'whoop';
// History is fetched backwards a month at a time, as far as the owner's history horizon allows (all of it under a copy-6
// grant or the long-history grant, else the 90 days the raw retention keeps) or until WHOOP has nothing older.
const WINDOW_DAYS = 30;
const RECONCILE_DAYS = 3;
const DAY_MS = 86_400_000;
const RAW_DAYS = 90;
// WHOOP's limits (100 a minute, 10,000 a day) are the whole client's, shared by every owner. A pass stops when WHOOP says few
// requests are left in the window nearest its limit, or after PASS_REQUESTS of its own, and the walk resumes a minute later.
const PASS_REQUESTS = 60;
const RESERVE_REQUESTS = 25;
const RESUME_MS = 65_000;
// A window this recent changes what the owner's scores and usual ranges are computed from.
const RECENT_DAYS = 60;
// No WHOOP record is older than this, so a walk under the long-history grant always ends.
const WHOOP_EPOCH = Date.UTC(2012, 0, 1);
// While a walk runs, its passes re-read the last few days and the body at most this often; webhook hints cover the rest.
const RECONCILE_EVERY_MS = 3_600_000;
export const WHOOP_SYNC_EVERY_MS = DAY_MS;
const SYNC_EVERY_MS = WHOOP_SYNC_EVERY_MS;
const RETRY_MS = 15 * 60_000;
const PAGE_LIMIT = 20;
const BATCH_MAX = 128;
const LOOKUPS_PER_WINDOW = 10;
const SEEN_TTL_MS = DAY_MS;
// The edge reports a token expired this long before it lapses, so a call never leaves with one about to.
const EXPIRY_SKEW_MS = 120_000;
const CHANNEL = 'app';

type Rpc = (fn: string, message: string, args: Record<string, string | number>) => Promise<unknown>;
type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): boolean; list<T>(options: { prefix: string }): Iterable<[string, T]> }>;
export type WhoopLog = Readonly<{ hop: 'whoop'; ok: boolean; code: string }>;
// The inbox fact a WHOOP pass writes: the kind names the fact's shape takes (spo2 has a digit and is left off), never a value.
export const whoopLandedFact = (day: string, signals: readonly string[], at: number): InboxFactInput | null => {
  const named = signals.filter(signal => /^[a-z_]{1,40}$/.test(signal));
  return named.length > 0 ? { dedupe_key: inboxDedupeKey.health('whoop', day, String(at)), occurred_at: at, body: { kind: 'health_landed', source: 'whoop', day, signals: named } } : null;
};
export type WhoopOwnerDeps = Readonly<{
  // Read when used: the owner object learns its own name after it is built.
  doName(): string;
  rpc: Rpc | null;
  // The client id and redirect address only. The client secret is the edge's.
  config: WhoopConfig | null;
  proxy: OAuthProxy | null;
  kv: Kv;
  now(): number;
  timezone(): string;
  // Recomputes the owner's derived rows after readings were committed, and tells the owner object about a zone change.
  // woke: the committed readings carry a night that just ended (WAKE_BRIEF). workout: they carry a workout that just ended
  // (WORKOUT_WAKE).
  produce(woke?: boolean, workout?: boolean): Promise<unknown>;
  // WAKE_BRIEF: how fresh a night's end must be to count as the owner just waking. Absent, a sync never says so.
  wakeFreshMs?: number;
  // WORKOUT_WAKE: present, a sync or hint that commits a workout that just ended says so. Absent, none does.
  workoutWake?: true;
  arm(at: number): Promise<void>;
  disarm(): Promise<void>;
  log(line: WhoopLog): void;
  // Tells the brain that readings landed: the newest day a pass committed and the kinds it carried, never a value. Called for
  // the readings of the last few days, and once when a walk through older history finishes, with the oldest day it reached.
  landed?(day: string, signals: readonly string[]): void;
}>;

export type GrantPurpose = 'storage_compute' | 'model_processing';
// consent_required names the grants that are not live, so the owner is sent to exactly those.
export type ConnectResult = Readonly<{ authorize_url: string; expires_at: number }> | Readonly<{ error: 'not_configured' | 'unavailable' }> | Readonly<{ error: 'consent_required'; missing: readonly GrantPurpose[] }>;
export type ExchangeResult = 'linked' | 'denied' | 'already_linked' | 'consent_required' | 'failed';
export type ProviderState = 'not_connected' | 'connected' | 'needs_reconnect' | 'consent_required';
export type SyncResult = 'idle' | 'synced' | 'needs_reconnect' | 'consent_required' | 'rate_limited' | 'failed';
export type HintResult = 'handled' | 'duplicate' | 'ignored' | 'needs_reconnect' | 'consent_required' | 'rate_limited' | 'failed';

// The owner must connect again: WHOOP no longer accepts the saved access.
class NeedsReconnect extends Error {}
// WHOOP refused one optional kind on a connection that otherwise works: the grant lacks its scope.
class ScopeMissing extends Error {}
class ConsentGone extends Error {}
class RateLimited extends Error { constructor(readonly afterMs: number) { super('rate limited'); } }
class Failed extends Error {}

// What the object keeps of a connection: the edge's id for it, WHOOP's account id, the version of the token last used (so a
// refresh can say which token failed), when that token lapses, and when the owner connected (absent on a connection made
// before Waldo recorded it). Never a token.
// scopes: what WHOOP granted, as the edge last reported it; absent on a connection made before Waldo recorded it, which was
// asked for the legacy scopes alone.
type Conn = Readonly<{ id: string; account: string; version: string; expires_at: number | null; linked_at?: number; scopes?: readonly string[] }>;
type Kind = (typeof healthProviderKindV1Schema.options)[number];
// The optional kinds: each needs its own scope, and a connection without it keeps syncing everything else.
const KIND_SCOPES: Readonly<Record<Kind, string>> = { day_strain: 'read:cycles', body_measurements: 'read:body_measurement' };
const OPTIONAL_KINDS: readonly Kind[] = ['day_strain', 'body_measurements'];
// How far back a hint reaches for the cycles around what changed: the cycle that a night closed and the one it opened.
const HINT_CYCLE_MS = 36 * 3_600_000;
// last_sync_at: the last pass that finished; reconciled_at: the last one that re-read the last few days.
type Cursor = Readonly<{ last_sync_at: number | null; reconciled_at?: number }>;
const FRESH: Cursor = { last_sync_at: null };
// The walk through older history, apart from the daily cursor so a connection made before it walks too. It belongs to one
// storage grant (epoch) on one copy (scores): a withdrawal purges WHOOP's rows and a new grant gets a new epoch, and a move to
// the copy that stores WHOOP's scores needs them sent again, so either restarts it. next_to: the walk's next window ends here.
// reached: the oldest instant it has covered, so a horizon that moves back (a long-history grant) resumes it from there.
// oldest_day and kinds: what it committed, for the one fact said when it finishes.
type History = Readonly<{ epoch: number; scores: boolean; next_to: number; reached: number; done: boolean; oldest_day: string | null; kinds: readonly string[] }>;

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
// WHOOP asks for an eight-character state; this is one, drawn without modulo bias.
const newState = (): string => {
  let out = '';
  while (out.length < 8) for (const byte of crypto.getRandomValues(new Uint8Array(16))) if (byte < 248 && out.length < 8) out += BASE62[byte % 62];
  return out;
};
const sha256 = async (text: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);

export const whoopOwner = (deps: WhoopOwnerDeps) => {
  const { kv } = deps;
  const doName = () => deps.doName();
  const connection = (): Conn | null => kv.get<Conn>('whoop:conn') ?? null;
  const cursor = (): Cursor => ({ ...FRESH, ...(kv.get<Cursor>('whoop:cursor') ?? {}) });
  const rpc = async (fn: string, message: string, args: Record<string, string | number>): Promise<unknown> => {
    if (!deps.rpc) throw new Failed('no database');
    return deps.rpc(fn, message, { p_do_name: doName(), ...args });
  };

  // ---- Tokens: the edge's. This object passes a connection id and a version ----
  const proxy = deps.proxy, config = deps.config;
  const reconnecting = () => kv.get<boolean>('whoop:reconnect') === true;
  const needReconnect = (): NeedsReconnect => { kv.put('whoop:reconnect', true); return new NeedsReconnect('reconnect'); };
  const remember = (conn: Conn): Conn => { kv.put('whoop:conn', conn); return conn; };
  const refused = (error: unknown): unknown => {
    if (!(error instanceof OAuthProxyError)) return error;
    const { code, retry_after } = error.failure;
    if (code === 'reauth_needed' || code === 'connection_unavailable') return needReconnect();
    return code === 'unavailable' && retry_after ? new RateLimited(retry_after * 1000) : new Failed(code);
  };
  // The fewest requests WHOOP said were left in its window since the last pass ended, from its rate-limit headers; reported once a pass
  // as a bounded word, never a count.
  let lowestRemaining: number | null = null;
  // The requests this pass made, WHOOP's seconds until its nearest window resets, and its Cache-Control as a bounded word.
  let passRequests = 0;
  let resetSeconds: number | null = null;
  let cacheWord: string | null = null;
  const cacheWordOf = (value: string): string => {
    const v = value.toLowerCase();
    return v.includes('no-store') ? 'no_store' : v.includes('no-cache') ? 'no_cache' : v.includes('private') ? 'private' : v.includes('max-age') ? 'max_age' : v.includes('public') ? 'public' : 'other';
  };
  // One refresh at a time. A caller that arrives with a stale version gets the winner's token from the edge, which never
  // spends a rotated refresh token twice.
  let refreshing: Promise<Conn> | null = null;
  const refresh = async (conn: Conn): Promise<Conn> => {
    if (refreshing) return refreshing;
    const work = (async (): Promise<Conn> => {
      try {
        const data = await proxy!.refresh(doName(), conn.id, conn.version);
        return remember({ ...conn, version: data.version, expires_at: data.expires_at ?? null, ...(data.scopes.length > 0 ? { scopes: [...data.scopes] } : {}) });
      } catch (error) { throw refused(error); }
    })();
    refreshing = work;
    try { return await work; } finally { refreshing = null; }
  };
  const SIGNED_OUT = new Set(['token_expired', 'reauth_needed']);
  // A request to WHOOP through the edge. A token about to lapse is refreshed first; one the edge reports expired or refused
  // is refreshed once and the request tried once more. A second refusal means the owner revoked access at WHOOP, except on an
  // optional kind: it is asked only after the core kinds answered on the same access, so a refusal there is a missing scope,
  // and it never marks the whole connection for reconnecting.
  const request = (optional: boolean): WhoopCall => async (method, path, query) => {
    let conn = connection();
    if (!conn || !proxy || reconnecting()) throw new NeedsReconnect('not connected');
    if (conn.expires_at !== null && conn.expires_at - EXPIRY_SKEW_MS <= deps.now()) conn = await refresh(conn);
    const attempt = async (current: Conn): Promise<EdgeReply> => {
      passRequests += 1;
      const reply = await proxy.fetch(doName(), current.id, method, path, query);
      // Both are WHOOP's single number for the window it is nearest to exhausting.
      const remaining = Number.parseInt(reply.headers['x-ratelimit-remaining'] ?? '', 10);
      if (Number.isFinite(remaining)) lowestRemaining = Math.min(lowestRemaining ?? remaining, remaining);
      const reset = Number.parseInt(reply.headers['x-ratelimit-reset'] ?? '', 10);
      if (Number.isFinite(reset) && reset >= 0) resetSeconds = Math.min(reset, 3_600);
      if (cacheWord === null && reply.headers['cache-control']) cacheWord = cacheWordOf(reply.headers['cache-control']);
      if (reply.version !== current.version) remember({ ...current, version: reply.version });
      return reply;
    };
    try { return await attempt(conn); }
    catch (error) { if (!(error instanceof OAuthProxyError) || !SIGNED_OUT.has(error.failure.code)) throw refused(error); }
    conn = await refresh(conn);
    try { return await attempt(conn); }
    catch (error) { throw error instanceof OAuthProxyError && SIGNED_OUT.has(error.failure.code) ? (optional ? new ScopeMissing('scope') : needReconnect()) : refused(error); }
  };
  const api = whoopClient(request(false));
  const optionalApi = whoopClient(request(true));
  const lacking = (): Kind[] => kv.get<Kind[]>('whoop:lacks') ?? [];
  const granted = (kind: Kind): boolean => (connection()?.scopes ?? WHOOP_LEGACY_SCOPES).includes(KIND_SCOPES[kind]) && !lacking().includes(kind);
  // A kind WHOOP refused (403, or a refusal after the core kinds answered) waits for the owner to connect again.
  const lacks = (kind: Kind): void => {
    if (!lacking().includes(kind)) kv.put('whoop:lacks', [...lacking(), kind]);
    deps.log({ hop: 'whoop', ok: false, code: `lacks_${kind}` });
  };
  const optional = async <T>(kind: Kind, work: () => Promise<T>): Promise<T | null> => {
    if (!granted(kind)) return null;
    try { return await guard(work); }
    catch (error) {
      if (error instanceof ScopeMissing || (error instanceof WhoopError && error.kind === 'rejected' && (error.status === 401 || error.status === 403))) { lacks(kind); return null; }
      throw error;
    }
  };
  // WHOOP's own answers: a rate limit waits for the window to reset.
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) { if (error instanceof WhoopError && error.kind === 'rate_limited') throw new RateLimited(error.resetSeconds * 1000 + 1_000); throw error; }
  };

  // ---- Consent: the database's answer, read before each connect and sync ----
  // WHOOP's express authorization for storing its data and using it with AI is the owner's two grants for this source.
  // Both must be live to connect and to sync; the database separately refuses readings without storage.
  // scores: the storage grant rests on a copy that says WHOOP's own scores are stored.
  const consents = async (): Promise<Readonly<{ storage: boolean; model: boolean; epoch: number; scores: boolean }> | null> => {
    const answer = record(await invokeHealth(deps.rpc, doName(), 'consent_list', '{}'));
    const rows = Array.isArray(answer?.consents) ? answer!.consents.map(record) : null;
    if (!rows) return null;
    const live = (purpose: string) => rows.find(row => row?.source === SOURCE && row.purpose === purpose && row.status === 'granted');
    const storage = live('storage_compute');
    return {
      storage: Boolean(storage), model: Boolean(live('model_processing')), epoch: typeof storage?.epoch === 'number' ? storage.epoch : 0,
      scores: typeof storage?.version === 'number' && storage.version >= HEALTH_PROVIDER_SCORES_CONSENT_VERSION_V1,
    };
  };
  const missingGrants = (grants: Readonly<{ storage: boolean; model: boolean }>): GrantPurpose[] => [...(grants.storage ? [] : ['storage_compute' as const]), ...(grants.model ? [] : ['model_processing' as const])];

  // ---- Ingest: the app's own signed write, in batches the contract accepts ----
  type Staged = Readonly<{ samples: readonly HealthSampleV1[]; deletions: readonly WhoopDeletion[] }>;
  // pass.woke / pass.workout: whether this pass committed a night or a workout that just ended; only the yes leaves this
  // object, never the time, sport or detail.
  // recent / newest: the kinds and newest day committed in the last few days; all / oldest: everything committed, for a walk.
  type Pass = { woke: boolean; workout: boolean; recent: Set<string>; newest: string | null; all: Set<string>; oldest: string | null };
  const newPass = (): Pass => ({ woke: false, workout: false, recent: new Set(), newest: null, all: new Set(), oldest: null });
  type Grant = Readonly<{ epoch: number; scores: boolean }>;
  // A reading's revision is its record's updated_at, raised by what this mapping sends for it: 1 under a copy without WHOOP's
  // scores, 2 under one with them. The database refuses one sample id at one revision carrying two contents, so a record
  // stored before revision 16 (fewer keys), or stored before its owner moved to copy 6 (no workout strain), is replaced rather
  // than refused. A deletion takes the higher of the two, so it is never below a reading of the same record.
  const MAPPING_REVISION = { readings: 1, scores: 2 } as const;
  const ingest = async (staged: Staged, grant: Grant, pass: Pass): Promise<number> => {
    let { epoch } = grant;
    const valid = staged.samples.filter(sample => healthSampleV1Schema.safeParse(sample).success);
    if (valid.length !== staged.samples.length) deps.log({ hop: 'whoop', ok: false, code: 'sample_dropped' });
    const raise = grant.scores ? MAPPING_REVISION.scores : MAPPING_REVISION.readings;
    const samples = (grant.scores ? valid : withoutProviderScores(valid)).map(sample => ({ ...sample, revision: sample.revision + raise }));
    const deletions = staged.deletions.map(deletion => ({ ...deletion, revision: deletion.revision + MAPPING_REVISION.scores }));
    let committed = 0;
    const changes = [...samples.map(sample => ({ sample })), ...deletions.map(deletion => ({ deletion }))];
    for (let at = 0; at < changes.length; at += BATCH_MAX) {
      const slice = changes.slice(at, at + BATCH_MAX);
      const batchSamples = slice.flatMap(change => 'sample' in change ? [change.sample] : []);
      const batchDeletions = slice.flatMap(change => 'deletion' in change ? [change.deletion] : []);
      // The same changes always make the same request id, so a retry is a replay the database answers, never a second write.
      const id = `whoop-${md5Hex(slice.map(change => 'sample' in change ? `${change.sample.sample_id}@${change.sample.revision}` : `${change.deletion.sample_id}@${change.deletion.revision}x`).sort().join('|'))}`;
      const send = (consentEpoch: number) => invokeHealth(deps.rpc, doName(), 'ingest', JSON.stringify({
        request_id: id, source: SOURCE, consent_epoch: consentEpoch, timezone: deps.timezone(), anchor_before: null, anchor_after: `whoop:${id}`, samples: batchSamples, deletions: batchDeletions,
        // Each change on its own: a reading the database cannot take (a revision conflict left by a rollback) costs that reading,
        // never the pass.
        rejection: 'per_sample',
      }));
      let answer = record(await send(epoch));
      if (answer?.error === 'epoch_conflict') {
        const fresh = await consents();
        if (!fresh?.storage) throw new ConsentGone();
        // A grant that moved to another copy under this pass: the pass stops and is retried soon, reading the copy afresh.
        if (fresh.scores !== grant.scores) throw new Failed('copy changed');
        epoch = fresh.epoch;
        answer = record(await send(epoch));
      }
      if (answer?.error === 'consent_required' || answer?.error === 'consent_withdrawn') throw new ConsentGone();
      const receipt = healthIngestReceiptV1Schema.safeParse(answer);
      if (!receipt.success) throw new Failed('ingest refused');
      if (!receipt.data.replayed) committed += receipt.data.accepted + receipt.data.deleted;
      if (!receipt.data.replayed && receipt.data.accepted > 0) {
        const refused = new Set((receipt.data.rejected ?? []).flatMap(r => r.change === 'sample' ? [r.index] : []));
        const recentFrom = deps.now() - RECONCILE_DAYS * DAY_MS;
        // The receipt counts what changed, not which: a recent reading already told at this revision is the database ignoring it
        // as unchanged beside one that moved (an open cycle WHOOP rescored), so it is not told again. A new storage grant (whose
        // readings were purged and land afresh) starts over.
        const kept = kv.get<Readonly<{ epoch: number; told: Record<string, number> }>>('whoop:told');
        const told = kept?.epoch === grant.epoch ? { ...kept.told } : {};
        batchSamples.forEach((sample, index) => {
          if (refused.has(index)) return;
          pass.all.add(sample.signal);
          if (pass.oldest === null || sample.day < pass.oldest) pass.oldest = sample.day;
          if (Date.parse(sample.end_at) < recentFrom || told[sample.sample_id] === sample.revision) return;
          told[sample.sample_id] = sample.revision;
          pass.recent.add(sample.signal);
          if (pass.newest === null || sample.day > pass.newest) pass.newest = sample.day;
        });
        const keepFrom = Math.floor(recentFrom / 1000) - DAY_MS / 1000;
        kv.put('whoop:told', { epoch: grant.epoch, told: Object.fromEntries(Object.entries(told).filter(([, revision]) => revision >= keepFrom)) });
      }
      if (!receipt.data.replayed && receipt.data.rejected?.length) deps.log({ hop: 'whoop', ok: false, code: receipt.data.rejected.some(r => r.reason === 'revision_conflict') ? 'revision_conflict' : 'sample_rejected' });
    }
    if (committed > 0 && deps.wakeFreshMs !== undefined && sleepJustEnded(samples, deps.now(), deps.wakeFreshMs)) pass.woke = true;
    if (committed > 0 && deps.workoutWake && workoutJustEnded(samples, deps.now())) pass.workout = true;
    return committed;
  };

  const classify = (error: unknown): SyncResult => {
    if (error instanceof NeedsReconnect) return 'needs_reconnect';
    if (error instanceof ConsentGone) return 'consent_required';
    if (error instanceof RateLimited) return 'rate_limited';
    return 'failed';
  };

  // ---- Sync: the owner's whole WHOOP history on connect, the last days on every later pass ----
  const collect = async <T>(fetchPage: (next: string | null) => Promise<Readonly<{ records: readonly T[]; next: string | null; dropped: number }>>): Promise<T[]> => {
    const out: T[] = [];
    let next: string | null = null;
    for (let pages = 0; pages < PAGE_LIMIT; pages += 1) {
      const page = await guard(() => fetchPage(next));
      out.push(...page.records);
      if (page.dropped) deps.log({ hop: 'whoop', ok: false, code: 'record_dropped' });
      if (!page.next) return out;
      next = page.next;
    }
    return out;
  };
  // What a window committed, and how many records WHOOP had in it.
  const windowBatch = async (from: number, to: number, grant: Grant, pass: Pass): Promise<Readonly<{ committed: number; records: number }>> => {
    const range = { start: new Date(from).toISOString(), end: new Date(to).toISOString() };
    const sleeps = await collect(next => api.sleeps({ ...range, next }));
    const recoveries = await collect(next => api.recoveries({ ...range, next }));
    const workouts = await collect(next => api.workouts({ ...range, next }));
    const cycles = (await optional('day_strain', () => collect(next => optionalApi.cycles({ ...range, next })))) ?? [];
    const byId = new Map(sleeps.map(sleep => [sleep.id, sleep]));
    // A recovery whose night fell just outside the window still needs its sleep to be placed on a day.
    let lookups = 0;
    for (const recovery of recoveries) {
      if (byId.has(recovery.sleep_id) || lookups >= LOOKUPS_PER_WINDOW) continue;
      lookups += 1;
      const sleep = await guard(() => api.sleep(recovery.sleep_id));
      if (sleep) byId.set(sleep.id, sleep);
    }
    const recoveryOf = new Map(recoveries.map(recovery => [recovery.sleep_id, recovery]));
    const samples = [...byId.values()].flatMap(sleep => [...whoopNightSamples({ sleep, recovery: recoveryOf.get(sleep.id) ?? null }), ...whoopNapSamples(sleep)])
      .concat(workouts.flatMap(whoopWorkoutSamples), cycles.flatMap(whoopCycleSamples));
    return { committed: await ingest({ samples, deletions: [] }, grant, pass), records: sleeps.length + recoveries.length + workouts.length + cycles.length };
  };
  // The newest record WHOOP holds before `before`, by sleep and, where granted, by cycle; null when it holds none.
  const newestBefore = async (before: number): Promise<number | null> => {
    const end = new Date(before).toISOString();
    const sleep = await guard(() => api.newestBefore('sleep', end));
    const cycle = await optional('day_strain', () => optionalApi.newestBefore('cycle', end));
    const found = [sleep, cycle].filter((at): at is number => at !== null && at < before);
    return found.length > 0 ? Math.max(...found) : null;
  };
  // The owner's history horizon: WHOOP's first year under a copy-6 grant, which keeps WHOOP's whole history, or the long-history
  // grant, else the date the raw retention keeps from. Read fresh each pass, so a grant given or withdrawn moves the walk's floor.
  const historyFloor = async (now: number, wholeHistory: boolean): Promise<number> => {
    if (wholeHistory) return WHOOP_EPOCH;
    try {
      const progress = healthHistoryProgressV1Schema.safeParse(await invokeHealth(deps.rpc, doName(), 'history_progress', '{}'));
      if (progress.success) return progress.data.horizon !== null ? Math.max(WHOOP_EPOCH, Date.parse(`${progress.data.horizon}T00:00:00Z`)) : progress.data.long_history ? WHOOP_EPOCH : now - RAW_DAYS * DAY_MS;
    } catch { /* read as the raw retention below */ }
    deps.log({ hop: 'whoop', ok: false, code: 'horizon_unread' });
    return now - RAW_DAYS * DAY_MS;
  };
  const history = (grant: Readonly<{ epoch: number; scores: boolean }>, now: number, floor: number): History => {
    const kept = kv.get<History>('whoop:history');
    if (!kept || kept.epoch !== grant.epoch || kept.scores !== grant.scores) return { epoch: grant.epoch, scores: grant.scores, next_to: now, reached: now, done: false, oldest_day: null, kinds: [] };
    return kept.done && floor < kept.reached - DAY_MS ? { ...kept, done: false, next_to: kept.reached } : kept;
  };
  const spent = (): boolean => passRequests >= PASS_REQUESTS || (lowestRemaining !== null && lowestRemaining < RESERVE_REQUESTS);
  // The body measurements WHOOP holds now, once a pass.
  const bodyBatch = async (grant: Grant, pass: Pass): Promise<number> => {
    const body = await optional('body_measurements', () => optionalApi.body());
    if (!body) return 0;
    // WHOOP's body measurements carry no date of their own: they are dated when first read at these values, so an unchanged read
    // is the same reading again, not a new one each pass.
    const values = JSON.stringify([body.weight_kilogram, body.height_meter, body.max_heart_rate]);
    const seen = kv.get<Readonly<{ values: string; at: number }>>('whoop:body');
    const at = seen?.values === values ? seen.at : deps.now();
    if (seen?.values !== values) kv.put('whoop:body', { values, at });
    return ingest({ samples: whoopBodySamples(body, at, deps.timezone()), deletions: [] }, grant, pass);
  };
  // The cycles around a change a webhook named, so day strain follows a workout or a night without waiting for the daily pass.
  // A failure here is caught up by the next pass, so it never fails the hint.
  const cycleBatch = async (from: number, grant: Grant, pass: Pass): Promise<number> => {
    try {
      const range = { start: new Date(from).toISOString(), end: new Date(deps.now()).toISOString() };
      const cycles = await optional('day_strain', () => collect(next => optionalApi.cycles({ ...range, next })));
      return cycles ? await ingest({ samples: cycles.flatMap(whoopCycleSamples), deletions: [] }, grant, pass) : 0;
    } catch (error) {
      if (error instanceof NeedsReconnect || error instanceof ConsentGone) throw error;
      deps.log({ hop: 'whoop', ok: false, code: 'cycles_deferred' });
      return 0;
    }
  };

  const finish = async (result: SyncResult, code: string, next: number | null): Promise<SyncResult> => {
    deps.log({ hop: 'whoop', ok: result === 'synced' || result === 'idle', code });
    if (lowestRemaining !== null) deps.log({ hop: 'whoop', ok: lowestRemaining >= 20, code: `rate_remaining_${lowestRemaining >= 50 ? 'high' : lowestRemaining >= 20 ? 'mid' : 'low'}` });
    if (cacheWord !== null) deps.log({ hop: 'whoop', ok: true, code: `cache_${cacheWord}` });
    lowestRemaining = null; resetSeconds = null; cacheWord = null;
    // The entry is a daily interval, so the scheduler keeps it armed after this run; a sooner `next` is a retry, and no `next` ends it.
    if (next !== null) await armAt(next);
    else { await deps.disarm(); kv.delete('whoop:next'); }
    return result;
  };
  const armAt = async (at: number) => { await deps.arm(at); kv.put('whoop:next', at); };
  // Only ever earlier: a hint that could not fetch must not delay a pass already due sooner, such as a walk resuming.
  const passBy = async (at: number) => {
    const armed = kv.get<number>('whoop:next');
    if (armed === undefined || armed <= deps.now() || at < armed) await armAt(at);
  };

  // Each pass: the last few days and the body measurements, then as much of the walk through older history as WHOOP's limits
  // leave room for. A walk that is not finished resumes in a minute; a finished one waits for the next daily pass.
  const sync = async (): Promise<SyncResult> => {
    const conn = connection();
    if (!conn || !proxy) return 'idle';
    const started = deps.now();
    passRequests = 0;
    let changed = 0, recentChanged = 0, finished = false;
    let walk: History | null = null;
    const pass = newPass();
    // Once a pass, so a failure after it (arming the next pass) does not say the same readings landed twice.
    let settled = false;
    const settle = async (): Promise<void> => {
      if (settled) return;
      settled = true;
      if (changed > 0 && (recentChanged > 0 || finished)) await deps.produce(pass.woke, pass.workout).catch(() => deps.log({ hop: 'whoop', ok: false, code: 'produce_failed' }));
      if (pass.newest !== null && pass.recent.size > 0) deps.landed?.(pass.newest, [...pass.recent]);
      if (finished && walk?.oldest_day && walk.kinds.length > 0) deps.landed?.(walk.oldest_day, walk.kinds);
    };
    try {
      const consent = await consents();
      if (!consent) return await finish('failed', 'consent_unreadable', started + RETRY_MS);
      if (missingGrants(consent).length > 0) return await finish('consent_required', 'consent_required', started + SYNC_EVERY_MS);
      const floor = await historyFloor(started, consent.scores);
      walk = history(consent, started, floor);
      // A walk that has just started covers the last days itself; one that is resuming re-reads them hourly at most.
      const reconciledAt = cursor().reconciled_at ?? 0;
      const reconcile = walk.done || (walk.next_to < started - RECONCILE_DAYS * DAY_MS && started - reconciledAt >= RECONCILE_EVERY_MS);
      if (reconcile) {
        const { committed } = await windowBatch(started - RECONCILE_DAYS * DAY_MS, started, consent, pass);
        changed += committed; recentChanged += committed;
      }
      const reconciled = reconcile || walk.next_to === started ? started : reconciledAt;
      while (!walk.done && !spent()) {
        const to = walk.next_to, from = Math.max(to - WINDOW_DAYS * DAY_MS, floor);
        let next = from;
        if (from < to) {
          const window = newPass();
          const { committed, records } = await windowBatch(from, to, consent, window);
          changed += committed;
          if (to >= started - RECENT_DAYS * DAY_MS) recentChanged += committed;
          if (window.woke) pass.woke = true;
          if (window.workout) pass.workout = true;
          for (const kind of window.recent) pass.recent.add(kind);
          if (window.newest !== null && (pass.newest === null || window.newest > pass.newest)) pass.newest = window.newest;
          // An empty month is a gap or the start of the owner's WHOOP history: one request says which, and where the next record is.
          if (records === 0 && from > floor) { const older = await newestBefore(from); next = older === null ? floor : Math.max(floor, Math.min(from, older + 1)); }
          const kinds: string[] = [...new Set([...walk.kinds, ...window.all])];
          const oldest: string | null = window.oldest !== null && (walk.oldest_day === null || window.oldest < walk.oldest_day) ? window.oldest : walk.oldest_day;
          walk = { ...walk, kinds, oldest_day: oldest };
        }
        // A committed window is never fetched again, so a pass that stops mid-walk resumes where it stopped.
        walk = { ...walk, next_to: next, reached: Math.min(walk.reached, next), done: next <= floor };
        kv.put('whoop:history', walk);
        if (walk.done) finished = true;
      }
      if (reconciled === started) {
        const body = await bodyBatch(consent, pass);
        changed += body; recentChanged += body;
      }
      kv.put('whoop:cursor', { last_sync_at: started, ...(reconciled > 0 ? { reconciled_at: reconciled } : {}) });
      await settle();
      if (!walk.done) return await finish('synced', 'backfill_paused', deps.now() + Math.max(RESUME_MS, (resetSeconds ?? 0) * 1000 + 1_000));
      return await finish('synced', finished ? 'backfill_done' : 'synced', started + SYNC_EVERY_MS);
    } catch (error) {
      await settle().catch(() => undefined);
      const result = classify(error);
      // Committed pages stay committed; nothing is zero-filled for the rest. A reconnect or a consent waits for the owner.
      return finish(result, result === 'failed' ? 'failed' : result, result === 'rate_limited' ? started + (error as RateLimited).afterMs : result === 'failed' ? started + RETRY_MS : result === 'consent_required' ? started + SYNC_EVERY_MS : null);
    }
  };

  // ---- Webhook hints: WHOOP says that something changed; this object fetches it with the owner's own token ----
  const KINDS = /^(sleep|recovery|workout)\.(updated|deleted)$/;
  const hint = async (input: Readonly<{ type: string; id: string; trace: string }>): Promise<HintResult> => {
    const match = KINDS.exec(input.type);
    const conn = connection();
    if (!match || !conn || !proxy || !/^[A-Za-z0-9-]{1,64}$/.test(input.id) || !/^[A-Za-z0-9-]{1,64}$/.test(input.trace)) return 'ignored';
    const seen = `whoop:seen:${input.trace}`;
    if (kv.get<number>(seen) !== undefined) return 'duplicate';
    const [, kind, action] = match as unknown as [string, 'sleep' | 'recovery' | 'workout', 'updated' | 'deleted'];
    let changed = 0;
    const pass = newPass();
    try {
      const consent = await consents();
      if (!consent) return 'failed';
      if (missingGrants(consent).length > 0) return 'consent_required';
      if (action === 'deleted') changed = await ingest({ samples: [], deletions: whoopDeletions(kind, input.id, Math.floor(deps.now() / 1000)) }, consent, pass);
      else if (kind === 'workout') {
        const workout: WhoopWorkout | null = await guard(() => api.workout(input.id));
        changed = workout ? await ingest({ samples: whoopWorkoutSamples(workout), deletions: [] }, consent, pass) : 0;
        if (workout) changed += await cycleBatch(Date.parse(workout.start) - HINT_CYCLE_MS, consent, pass);
      } else {
        // A recovery's id is its sleep's id, so both kinds start from the sleep. A nap has no recovery of its own.
        const sleep: WhoopSleep | null = await guard(() => api.sleep(input.id));
        const recovery: WhoopRecovery | null = sleep && !sleep.nap ? await guard(() => api.cycleRecovery(sleep.cycle_id)) : null;
        changed = sleep ? await ingest({ samples: [...whoopNightSamples({ sleep, recovery }), ...whoopNapSamples(sleep)], deletions: [] }, consent, pass) : 0;
        if (sleep) changed += await cycleBatch(Date.parse(sleep.start) - HINT_CYCLE_MS, consent, pass);
      }
      if (changed > 0) await deps.produce(pass.woke, pass.workout).catch(() => deps.log({ hop: 'whoop', ok: false, code: 'produce_failed' }));
      if (pass.newest !== null && pass.recent.size > 0) deps.landed?.(pass.newest, [...pass.recent]);
      for (const [key, at] of [...kv.list<number>({ prefix: 'whoop:seen:' })]) if (deps.now() - at > SEEN_TTL_MS) kv.delete(key);
      kv.put(seen, deps.now());
      deps.log({ hop: 'whoop', ok: true, code: 'hint_handled' });
      return 'handled';
    } catch (error) {
      if (changed > 0) await deps.produce(pass.woke, pass.workout).catch(() => undefined);
      const result = classify(error);
      deps.log({ hop: 'whoop', ok: false, code: `hint_${result}` });
      // WHOOP was answered before this fetch and will not deliver the hint again, so the next pass, which re-reads the last
      // few days, comes sooner; nothing is guessed in the meantime.
      if (result === 'rate_limited' || result === 'failed') await passBy(deps.now() + (error instanceof RateLimited ? error.afterMs : RETRY_MS)).catch(() => undefined);
      return result === 'idle' || result === 'synced' ? 'failed' : result;
    }
  };

  // ---- Connect, callback, status, disconnect ----
  const connect = async (): Promise<ConnectResult> => {
    if (!config || !proxy) return { error: 'not_configured' };
    try {
      const consent = await consents();
      if (!consent) return { error: 'unavailable' };
      const missing = missingGrants(consent);
      if (missing.length > 0) return { error: 'consent_required', missing };
      const state = newState(), hash = await sha256(state), handoff = await newHandoff();
      const session = await rpc('connect_session_issue_handoff', `connsess.issue_handoff.${doName()}.${SOURCE}.${CHANNEL}.${hash}.${handoff.hash}`, { p_provider: SOURCE, p_channel: CHANNEL, p_ticket_hash: hash, p_handoff_hash: handoff.hash });
      if (typeof session !== 'string') return { error: 'unavailable' };
      return { authorize_url: whoopStartUrl(config, state, handoff.code), expires_at: deps.now() + HANDOFF_CODE_TTL_MS };
    } catch { return { error: 'unavailable' }; }
  };

  const exchange = async (input: Readonly<{ code: string | null; denied: boolean }>): Promise<ExchangeResult> => {
    if (!config || !proxy || input.denied || !input.code) return input.denied || !input.code ? 'denied' : 'failed';
    try {
      // The grants can be withdrawn between starting a connection and returning from WHOOP; the code is then left unused.
      const grants = await consents();
      if (!grants) return 'failed';
      if (missingGrants(grants).length > 0) return 'consent_required';
      const linked = await proxy.exchange(doName(), SOURCE, whoopPins(config), input.code, { scope: WHOOP_SCOPES });
      const previous = connection();
      // One WHOOP account per owner: a different account replaces the old connection, whose saved access is dropped.
      if (previous && previous.id !== linked.id) await proxy.revoke(doName(), previous.id).catch(() => undefined);
      remember({ id: linked.id, account: linked.account, version: linked.version, expires_at: linked.expires_at ?? null, linked_at: deps.now(), scopes: [...linked.scopes] });
      kv.put('whoop:cursor', FRESH);
      kv.delete('whoop:history');
      kv.delete('whoop:reconnect');
      kv.delete('whoop:lacks');
      kv.delete('whoop:told');
      kv.delete('whoop:body');
      await armAt(deps.now());
      deps.log({ hop: 'whoop', ok: true, code: 'linked' });
      return 'linked';
    } catch (error) {
      const code = error instanceof OAuthProxyError ? error.failure.code : 'failed';
      deps.log({ hop: 'whoop', ok: false, code: `exchange_${code}` });
      return code === 'account_linked' ? 'already_linked' : 'failed';
    }
  };

  // A directory or consent read that fails reads as connected for the health routes; strict callers get the failure instead,
  // so they never show a state Waldo could not check.
  type Status = Readonly<{ provider: 'whoop'; state: ProviderState; last_sync_at: string | null; reconnect_for?: Kind[] }>;
  const status = async (strict = false): Promise<Status> => {
    const last = cursor().last_sync_at;
    const last_sync_at = last === null ? null : new Date(last).toISOString();
    const conn = connection();
    if (!conn) return { provider: 'whoop', state: 'not_connected', last_sync_at };
    try {
      const listed = await rpc('connection_list', `connlist.${doName()}`, {});
      const row = Array.isArray(listed) ? listed.map(record).find(item => item?.id === conn.id) : null;
      if (!row) return { provider: 'whoop', state: 'not_connected', last_sync_at };
      if (row.status === 'failing' || reconnecting()) return { provider: 'whoop', state: 'needs_reconnect', last_sync_at };
      const consent = await consents();
      if (!consent || missingGrants(consent).length > 0) return { provider: 'whoop', state: 'consent_required', last_sync_at };
      const missing = OPTIONAL_KINDS.filter(kind => !granted(kind));
      return { provider: 'whoop', state: 'connected', last_sync_at, ...(missing.length > 0 ? { reconnect_for: missing } : {}) };
    } catch (error) { if (strict) throw error; return { provider: 'whoop', state: 'connected', last_sync_at }; }
  };

  // The saved access is removed whether or not WHOOP confirms. What WHOOP has already shared stays stored until the owner
  // withdraws storage consent for this source, as for every source.
  const disconnect = async (): Promise<Readonly<{ revoked_at_provider: boolean }>> => {
    const conn = connection();
    let revoked = false;
    if (conn && proxy) {
      try { revoked = await guard(() => api.revoke()); } catch { revoked = false; }
      try { await proxy.revoke(doName(), conn.id); } catch { /* the owner disconnects again; the edge refuses a call on a connection it no longer holds */ }
    }
    for (const key of ['whoop:conn', 'whoop:cursor', 'whoop:history', 'whoop:reconnect', 'whoop:lacks', 'whoop:told', 'whoop:body', 'whoop:next']) kv.delete(key);
    for (const [key] of [...kv.list<number>({ prefix: 'whoop:seen:' })]) kv.delete(key);
    await deps.disarm();
    deps.log({ hop: 'whoop', ok: true, code: 'disconnected' });
    return { revoked_at_provider: revoked };
  };

  const connectedAt = (): number | null => connection()?.linked_at ?? null;

  return { connect, exchange, status, connectedAt, disconnect, hint, sync };
};
export type WhoopOwner = ReturnType<typeof whoopOwner>;
