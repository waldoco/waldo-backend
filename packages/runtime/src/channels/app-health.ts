import { fromRowZone } from '@waldo/contracts';
import { sleepJustEnded, workoutJustEnded } from '../health/wake-notice';
import { APP_CONTRACT_HEADER, appContractRevision } from '../../../contracts/src/app/core';
import {
  checkHealthChangeV1, HEALTH_BASELINE_REVISION_V1, HEALTH_INGEST_MAX_REQUEST_BYTES_V1, HEALTH_PER_SAMPLE_REVISION_V1, healthConsentListAtRevisionV1, isHealthProviderSourceV1, isHealthUploadSourceV1,
  healthApiErrorV1Schema, healthConsentBothResultV1Schema, healthConsentBothV1Schema, healthConsentChangeV1Schema, healthConsentGrantV1Schema, healthConsentListV1Schema, healthConsentWithdrawV1Schema,
  healthIngestEnvelopeV1Schema, healthIngestReceiptV1Schema, healthIngestV1Schema, healthScoresQueryV1Schema, healthScoresResponseV1Schema,
  healthBaselineV1Schema, healthScoresUnavailableV1Schema, healthScoresV1Schema, healthSleepDebtV1Schema, HEALTH_SLEEP_DEBT_REVISION_V1, HEALTH_SCORES_HISTORY_REVISION_V1,
  healthSettingsV1Schema, HEALTH_PARTS_REVISION_V1, healthPartsV1Schema, HEALTH_BODY_DAY_REVISION_V1, HEALTH_PASSIVE_LOAD_REVISION_V1, HEALTH_DAY_LOAD_V2_VERSION_V1,
} from '../../../contracts/src/app/health-ingest';
import { healthHistoryView, historyWindowOf, partsOfShownPillars } from './app-health-history';
import { healthHistoryChunkV1Schema, healthHistoryFinishV1Schema, healthHistoryProgressV1Schema, healthHistoryReceiptV1Schema, healthLongHistoryChangeV1Schema, healthLongHistoryStateV1Schema } from '../../../contracts/src/app/health-history';
import { onboardingFact } from '../inbox/onboarding';
import type { InboxFactInput } from '@waldo/contracts';
import { rowFreshness } from './health-context';
import { md5Hex } from './md5';
import { produceHealthScores, type ProducerDeps } from '../health/producer';
import { feelBook } from '../health/feel';

// The app's health routes. The Worker validates request shape against the app contract and signs a call that binds the
// operation, the owner and the digest of the exact payload it sends; the database owns consent, epochs, idempotency,
// revisions and retention. The owner always comes from the authenticated session, never from the request.
// The runtime does not depend on zod directly; a contract schema is used only through safeParse.
type ZodType<T = unknown> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };
type Rpc = (fn: string, message: string, args: Record<string, string | number>) => Promise<unknown>;
type ErrorCode = (typeof healthApiErrorV1Schema.shape.error.options)[number];
export type AppHealthInput = Readonly<{
  request: Request; url: URL; doName: string; rpc: Rpc | null;
  // The owner object's inbox, for the onboarding history upload's progress and finish facts (counts only, never readings).
  onboardingFacts?: (facts: readonly InboxFactInput[]) => Promise<void>;
  // The owner object's copy of health model use (ingress/health-consent.ts), fed from this plane's consents, the only record
  // of them. Off is written before a model-use withdrawal reaches the database and must land; on is copied after, best effort.
  healthModelUse?: (on: boolean) => Promise<void>;
  // A health source's storage consent was withdrawn: the owner object drops what it keeps under health consent (the phones'
  // sleep plans). Best effort after the plane has withdrawn; a failure is logged as a code.
  healthStorageWithdrawn?: () => Promise<void>;
  // A provider whose storage consent was withdrawn is disconnected (its tokens revoked) by the owner object; its sync already
  // stops on the missing consent. Best effort after the database answers: the owner can disconnect again from the app.
  providerConsentWithdrawn?: (source: string) => Promise<void>;
  readBody: (request: Request, max: number) => Promise<Uint8Array | null>;
  // After a committed ingest the owner's derived rows are recomputed off the request path. The owner's Durable Object does
  // it, once for a run of uploads, in the owner's own zone; without a way to tell it, or when it cannot take the notice, the
  // Worker recomputes here, in the zone the batch was read in, since only the owner's object holds the owner's zone.
  defer?: (work: Promise<unknown>) => void;
  // `woke` says the upload carries a night that just ended, `workout` a workout that just ended; the notice carries those yeses
  // and nothing else.
  notifySamples?: (woke?: boolean, workout?: boolean) => Promise<void>;
  // WORKOUT_WAKE: on, an upload with a workout that just ended tells the owner's object so. Absent, no upload says so.
  workoutWake?: boolean;
  // WAKE_BRIEF: how fresh a night's end must be to tell the owner's object they just woke. Absent, no upload says so.
  wakeFreshMs?: number;
  // Tells the owner's object that their stated sleep need changed, so it recomputes their rows on it.
  notifySettings?: () => Promise<void>;
  compute?: ProducerDeps['compute'];
  trainingLoad?: boolean;
  // Off unless true. On, the recompute writes the parts of each score (scoreParts) and the owner's usual bands (usual) beside
  // the scores, and a build that names health revision 13 is shown them. Off, nothing is written and nothing is shown, whatever
  // rows already hold: setting a switch back to off is the rollback.
  scoreParts?: boolean;
  usual?: boolean;
  // Off unless true, each on its own. On, the recompute writes the day's load (dayLoad) or today's hourly stress curve
  // (stressCurve) beside the scores, and a build that names health revision 14 is shown it. Off,
  // nothing is written and nothing is shown, whatever rows already hold: setting a switch back to off is the rollback.
  dayLoad?: boolean;
  stressCurve?: boolean;
  // The upload sources the day's load counts every observed minute for (HEALTH_PASSIVE_LOAD), beside dayLoad; a build that names
  // health revision 15 is shown that load and its parts while any source is on. Empty, every build is shown v1 and no parts.
  passiveLoad?: readonly string[];
  formCurve?: boolean;
  // On, the night's RMSSD from Waldo's own watch app counts toward Recovery; off, the recompute leaves it out.
  wearHrv?: boolean;
  // On, the watch app's all-day readings (hours of heart rate and steps, blood oxygen, resting rate) count; off, they are left out.
  wearAllDay?: boolean;
  // On, the recompute reads the owner's health settings and computes on the sleep need they stated.
  coaching?: boolean;
  // The owner's calendar busy minutes for Weight, read from the owner's Durable Object. Without it Weight is unavailable.
  readDemand?: ProducerDeps['readDemand'];
  // Tells the owner's Durable Object that today's derived row moved zone, so the loop gets it as a fact.
  notifyZoneChange?: ProducerDeps['onZoneChange'];
}>;

export const APP_HEALTH_PATH = '/app/v1/health';
const STATUS: Readonly<Record<ErrorCode, number>> = {
  invalid_request: 400, not_linked: 403, consent_required: 403, consent_withdrawn: 403,
  epoch_conflict: 409, idempotency_conflict: 409, anchor_conflict: 409, sample_conflict: 409, unavailable: 503,
};
const reply = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const refuse = (error: ErrorCode, status: number = STATUS[error]) => reply({ error }, status);

// Zone names are validated by the contract, but the platform's zone database is the authority on what exists.
const knownZone = (zone: string): boolean => { try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; } };

export const invokeHealth = async (rpc: Rpc | null, doName: string, operation: string, payload: string): Promise<unknown> => {
  if (!rpc) return null;
  try { return await rpc(`health_${operation}`, `health.${operation}.${doName}.${md5Hex(payload)}`, { p_do_name: doName, p_payload: payload }); } catch { return null; }
};

const asObject = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);

// A database answer is either a closed error code or the success shape the contract declares; anything else is a
// fault on our side and never reaches the client as detail.
const failureCode = (result: unknown): ErrorCode | null => {
  const answer = asObject(result);
  if (!answer) return 'unavailable';
  if (!('error' in answer)) return null;
  const code = healthApiErrorV1Schema.shape.error.safeParse(answer.error);
  return code.success ? code.data : 'unavailable';
};
type View = { body: object } | { error: ErrorCode };
const answer = (view: View): Response => ('body' in view ? reply(view.body) : refuse(view.error));
const parse = <T>(result: unknown, schema: ZodType<T>): View => {
  const failed = failureCode(result);
  if (failed) return { error: failed };
  const parsed = schema.safeParse(result);
  if (parsed.success) return { body: parsed.data as object };
  console.error('app health response shape');
  return { error: 'unavailable' };
};
const settle = <T>(result: unknown, schema: ZodType<T>): Response => answer(parse(result, schema));

const readJson = async <T>(request: Request, schema: ZodType<T>, readBody: AppHealthInput['readBody']): Promise<{ data: T } | { response: Response }> => {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return { response: refuse('invalid_request') };
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > HEALTH_INGEST_MAX_REQUEST_BYTES_V1)) return { response: refuse('invalid_request', 413) };
  const bytes = await readBody(request, HEALTH_INGEST_MAX_REQUEST_BYTES_V1);
  if (!bytes) return { response: refuse('invalid_request', 413) };
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { return { response: refuse('invalid_request') }; }
  const parsed = schema.safeParse(value);
  if (!parsed.success) return { response: refuse('invalid_request') };
  // The request id is the idempotency key. A client may also send it as a header; the two must agree.
  const requestId = (parsed.data as { request_id?: string }).request_id;
  const key = request.headers.get('idempotency-key');
  if (key !== null && key !== requestId) return { response: refuse('invalid_request') };
  return { data: parsed.data };
};

type Pillar = 'recovery' | 'form' | 'weight';
// The stored read model holds one zone vocabulary; the contract uses words that carry their own direction. A stored
// 'unknown' is a score whose algorithm version has no ratified zone bands yet: it is shown without a zone word.
// A build that does not name the baseline revision has nowhere to show the label, so a provisional score is withheld from it as
// not yet learned, judged on the stored state alone so a damaged label cannot let the number through. At every revision a label
// that is present and does not read fails the same way, since a score is never shown without the label it was stored with;
// a pillar stored with no label at all is shown as it always was.
const pillarView = (pillar: Pillar, stored: unknown, revision: number): object | null => {
  const row = asObject(stored);
  if (!row) return null;
  if (typeof row.reason === 'string') return { state: 'unavailable', reason: row.reason };
  const labelled = revision >= HEALTH_BASELINE_REVISION_V1;
  if (!labelled && asObject(row.baseline)?.state === 'provisional') return { state: 'unavailable', reason: 'baseline_immature' };
  const zone = row.zone === 'unknown' ? null : fromRowZone(pillar, row.zone);
  if (zone === null && row.zone !== 'unknown') return null;
  const baseline = 'baseline' in row ? healthBaselineV1Schema.safeParse(row.baseline) : null;
  if (baseline && !baseline.success) {
    console.error('app health scores baseline shape');
    return { state: 'unavailable', reason: 'baseline_immature' };
  }
  return {
    state: 'available', score: row.score, zone, algorithm_version: row.algorithm_version, activation: row.activation,
    confidence: row.confidence ?? null, hrv_method: row.hrv_method ?? null,
    ...(labelled && baseline?.success ? { baseline: baseline.data } : {}),
  };
};

// A stored extra of the scores row that does not read as the contract's is left out, with a tag that holds no value, so it
// cannot cost the owner their scores.
const readExtra = <K extends 'drivers' | 'windows' | 'components' | 'usual' | 'day_load' | 'stress_curve'>(stored: Record<string, unknown> | null, key: K): Record<string, unknown> => {
  if (!stored || !(key in stored)) return {};
  const parsed = healthScoresV1Schema.shape[key].safeParse(stored[key]);
  if (parsed.success) return { [key]: parsed.data };
  console.error(`app health scores ${key} shape`);
  return {};
};

// A stored v2 load holds that day's v1 load beside it. While passive load is shown, the v2 load is served without it; otherwise the
// v1 load is, so a build below the passive revision never loses a day's load, and no load is shown with parts.
const dayLoadAt = (stored: Record<string, unknown>, passive: boolean): Record<string, unknown> => {
  const load = asObject(stored.day_load);
  if (!load) return stored;
  const { v1, ...v2Shape } = load;
  const { parts: _parts, ...v1Shape } = v2Shape;
  if (passive) return { ...stored, day_load: v2Shape };
  return { ...stored, day_load: load.version === HEALTH_DAY_LOAD_V2_VERSION_V1 ? v1 : v1Shape };
};

// The one reading of a scores_read answer, for the app and for the owner's console: the contract body, or the closed error.
// revision is the client's health revision: builds pinned before the app took sleep_debt parse the scores strictly without it.
// extras names which of the revision-8 and revision-10 additions this answer may carry; the owner's console and every earlier caller show none.
export type ScoreExtras = Readonly<{ scoreParts?: boolean; usual?: boolean; dayLoad?: boolean; passiveLoad?: boolean; stressCurve?: boolean }>;
export const healthScoresView = (result: unknown, day: string | null, now: number, revision: number, extras: ScoreExtras = {}): View => {
  // No row to show is an answer, not an error: a 200 that says why, never a zero score.
  const nothing = (reason: unknown): View => {
    const body = healthScoresUnavailableV1Schema.safeParse({ state: 'unavailable', day, reason });
    if (body.success) return { body: body.data };
    console.error('app health scores reason');
    return { error: 'unavailable' };
  };
  const answered = asObject(result);
  if (answered?.error === 'not_linked') return nothing('not_linked');
  const failed = failureCode(answered);
  if (failed) return { error: failed };
  if (typeof answered?.unavailable === 'string') return nothing(answered.unavailable);
  const stored = asObject(answered?.scores);
  // The stored freshness is the row's at write time; the row is aged when read instead, by its compile time and its own day in its own zone.
  const aged = typeof stored?.day === 'string' && typeof stored.timezone === 'string' && knownZone(stored.timezone) ? rowFreshness(stored.compiled_at, stored.day, stored.timezone, now) : null;
  // A stored sleep debt that does not read as the contract's is left out, never passed on, so it cannot cost the owner
  // their scores.
  const shown = revision >= HEALTH_SLEEP_DEBT_REVISION_V1;
  // A need that leans on the prior is a word a build pinned before the baseline revision cannot parse, so it never reaches one.
  const priorLed = revision < HEALTH_BASELINE_REVISION_V1 && asObject(stored?.sleep_debt)?.need_basis === 'blended_average';
  // The row's trend word is for the model and the backend. The app's sleep debt is strict, so it never carries one.
  const { trend: _trend, ...storedDebt } = asObject(stored?.sleep_debt) ?? {};
  const debt = shown && !priorLed && stored && 'sleep_debt' in stored ? healthSleepDebtV1Schema.safeParse(asObject(stored.sleep_debt) ? storedDebt : stored.sleep_debt) : null;
  if (debt && !debt.success) console.error('app health scores sleep debt shape');
  const views = stored && { recovery: pillarView('recovery', stored.recovery, revision), form: pillarView('form', stored.form, revision), weight: pillarView('weight', stored.weight, revision) };
  // The parts of a pillar are shown only while the pillar is: a score the view withholds is not given back as the sum of its parts.
  const shownParts = stored && views && extras.scoreParts === true && revision >= HEALTH_PARTS_REVISION_V1 ? readExtra(stored, 'components') : {};
  const partsOfShown = 'components' in shownParts && views ? partsOfShownPillars(shownParts.components as Record<string, unknown>, views) : {};
  const body = stored && views && {
    day: stored.day, timezone: stored.timezone, compiled_at: stored.compiled_at, freshness: aged,
    ...views,
    ...(debt?.success ? { sleep_debt: debt.data } : {}),
    ...(revision >= HEALTH_BASELINE_REVISION_V1 ? { ...readExtra(stored, 'drivers'), ...readExtra(stored, 'windows') } : {}),
    ...(Object.keys(partsOfShown).length ? { components: partsOfShown } : {}),
    ...(revision >= HEALTH_PARTS_REVISION_V1 && extras.usual === true ? readExtra(stored, 'usual') : {}),
    ...(revision >= HEALTH_BODY_DAY_REVISION_V1 && extras.dayLoad === true ? readExtra(dayLoadAt(stored, revision >= HEALTH_PASSIVE_LOAD_REVISION_V1 && extras.passiveLoad === true), 'day_load') : {}),
    // The curve's last point is the Form score, so it is shown only while the view shows that score.
    ...(revision >= HEALTH_BODY_DAY_REVISION_V1 && extras.stressCurve === true ? readExtra(stored, 'stress_curve') : {}),
  };
  const parsed = healthScoresResponseV1Schema.safeParse(body);
  if (parsed.success) return { body: parsed.data };
  console.error('app health scores shape');
  return { error: 'unavailable' };
};

// The owner's consents as a client at this health revision may be shown them: a build that does not name revision 2 parses
// the list strictly and cannot read a provider's rows, so it is shown none.
export const healthConsentView = (listed: unknown, revision: number): View => {
  const rows = asObject(listed)?.consents;
  return parse(Array.isArray(rows) ? { consents: healthConsentListAtRevisionV1(rows.filter((row): row is { source: string } => typeof asObject(row)?.source === 'string'), revision) } : listed, healthConsentListV1Schema);
};

const scores = async (input: AppHealthInput): Promise<Response> => {
  const { url, doName, rpc } = input;
  const unknown = [...url.searchParams.keys()].some(key => key !== 'day');
  const query = healthScoresQueryV1Schema.safeParse({ ...(url.searchParams.has('day') ? { day: url.searchParams.get('day') } : {}) });
  if (unknown || !query.success) return refuse('invalid_request');
  const revision = appContractRevision(input.request.headers.get(APP_CONTRACT_HEADER), 'health');
  return answer(healthScoresView(await invokeHealth(rpc, doName, 'scores_read', JSON.stringify(query.data)), query.data.day ?? null, Date.now(), revision, { scoreParts: input.scoreParts === true, usual: input.usual === true, dayLoad: input.dayLoad === true, passiveLoad: (input.passiveLoad?.length ?? 0) > 0, stressCurve: input.stressCurve === true }));
};

// Score history exists only for a build that names health revision 4; below it the route is not there, as with the provider routes.
// It spends the same per-owner health budget as every route under /app/v1/health.
const scoresHistory = async ({ request, url, doName, rpc, scoreParts }: AppHealthInput): Promise<Response> => {
  const revision = appContractRevision(request.headers.get(APP_CONTRACT_HEADER), 'health');
  if (revision < HEALTH_SCORES_HISTORY_REVISION_V1) return refuse('invalid_request', 404);
  if (request.method !== 'GET') return refuse('unavailable', 405);
  const days = historyWindowOf(url);
  if (!days) return refuse('invalid_request');
  // A day's parts reach a build that names revision 13 only, and only while the switch is on; the pillars are read at revision 4 as ever.
  const readers = {
    pillar: (pillar: Pillar, stored: unknown) => pillarView(pillar, stored, HEALTH_SCORES_HISTORY_REVISION_V1), failure: failureCode,
    ...(revision >= HEALTH_PARTS_REVISION_V1 && scoreParts === true ? { parts: (stored: unknown) => healthPartsV1Schema.safeParse(stored) } : {}),
  };
  // The database returns each day's parts only when asked, so a build below revision 13 and the producer's own read never carry them.
  return answer(healthHistoryView(await invokeHealth(rpc, doName, 'scores_history', JSON.stringify({ days, ...(readers.parts ? { parts: true } : {}) })), days, readers));
};

// The owner's stated sleep need. The health plane answers with when it last changed too; the app is shown the need alone.
// A saved need asks the owner's object for a recompute after the answer, so the app's rows move to it before the next upload.
const settings = async ({ request, doName, rpc, readBody, defer, notifySettings }: AppHealthInput): Promise<Response> => {
  const shown = (result: unknown) => {
    const stored = asObject(result);
    return settle(stored && !('error' in stored) ? { sleep_need_minutes: stored.sleep_need_minutes } : result, healthSettingsV1Schema);
  };
  if (request.method === 'GET') return shown(await invokeHealth(rpc, doName, 'settings_read', '{}'));
  if (request.method !== 'PUT') return refuse('unavailable', 405);
  const body = await readJson(request, healthSettingsV1Schema, readBody);
  if ('response' in body) return body.response;
  const response = shown(await invokeHealth(rpc, doName, 'settings_write', JSON.stringify(body.data)));
  if (response.status === 200 && notifySettings) defer?.(notifySettings().catch(() => { console.error('health settings notice failed'); }));
  return response;
};

// A batch that changed nothing (a replay, or only ignored readings) leaves every derived row as it was. The recompute cannot
// fail the ingest: it starts after the database has answered and its outcome is not part of the response.
const recompute = ({ rpc, doName, defer, notifySamples, compute, readDemand, notifyZoneChange, trainingLoad, coaching, wearHrv, wearAllDay, scoreParts, usual, dayLoad, passiveLoad, stressCurve, formCurve }: AppHealthInput, result: unknown, timezone: string, woke: boolean, workout: boolean): void => {
  const receipt = healthIngestReceiptV1Schema.safeParse(result);
  if (!defer || (!notifySamples && !compute) || !receipt.success || receipt.data.replayed || receipt.data.accepted + receipt.data.deleted === 0) return;
  const here = async () => compute && produceHealthScores({
    readSeries: range => invokeHealth(rpc, doName, 'series_read', JSON.stringify(range)),
    writeContext: payload => invokeHealth(rpc, doName, 'context_write', payload),
    readScores: day => invokeHealth(rpc, doName, 'scores_read', JSON.stringify({ day })),
    readHistory: days => invokeHealth(rpc, doName, 'scores_history', JSON.stringify({ days })),
    readFeel: day => feelBook((operation, payload) => invokeHealth(rpc, doName, operation, payload)).read(day),
    compute,
    ...(trainingLoad ? { trainingLoad } : {}),
    ...(scoreParts ? { scoreParts } : {}),
    ...(usual ? { usual } : {}),
    ...(dayLoad ? { dayLoad } : {}),
    ...(passiveLoad?.length ? { passiveLoad } : {}),
    ...(stressCurve ? { stressCurve } : {}),
    ...(formCurve ? { formCurve, readCurves: () => invokeHealth(rpc, doName, 'form_curves_read', '{}') } : {}),
    ...(wearHrv ? { wearHrv } : {}),
    ...(wearAllDay ? { wearAllDay } : {}),
    ...(coaching ? { readSettings: () => invokeHealth(rpc, doName, 'settings_read', '{}') } : {}),
    ...(readDemand ? { readDemand } : {}),
    ...(notifyZoneChange ? { onZoneChange: notifyZoneChange } : {}),
  }, { now: Date.now(), timezone });
  defer(notifySamples ? notifySamples(woke, workout).catch(() => { console.error('health samples notice failed'); return here(); }) : here());
};

// Health revision 3: each change is checked on its own. A rejected change stays in its position as its reason and kind of
// reading only, so the database numbers every rejection and stores one complete receipt, and its value never leaves the
// Worker. The signed digest covers this payload, so two bodies under one request id that differ only inside a rejected
// change are the same request: both store the same readings and get the same receipt.
type Verdict = ReturnType<typeof checkHealthChangeV1>;
const forwarded = (verdict: Verdict) => (verdict.ok ? verdict.change : { rejected: verdict.rejection.reason, signal: verdict.rejection.signal });
const perSamplePayload = (batch: { samples: readonly unknown[]; deletions: readonly unknown[] }) => ({
  ...batch,
  samples: batch.samples.map((value, index) => forwarded(checkHealthChangeV1('sample', index, value))),
  deletions: batch.deletions.map((value, index) => forwarded(checkHealthChangeV1('deletion', index, value))),
  rejection: 'per_sample',
});

// A refused upload leaves no receipt, so its closed code and status are the only trace a stuck sync leaves on the server.
// They are logged, and counted for the console's freshness view after the answer, through the deferred lane, so the count
// never changes or delays what the app is told. A call refused before this route (credential, rate limit) is not counted.
const logRefusal = async (input: AppHealthInput, response: Response): Promise<Response> => {
  if (response.status !== 200) {
    const body = await response.clone().json().catch(() => null) as { error?: unknown } | null;
    console.warn('app health ingest refused', { status: response.status, error: body?.error ?? null });
    const code = healthApiErrorV1Schema.shape.error.safeParse(body?.error);
    input.defer?.(invokeHealth(input.rpc, input.doName, 'refusal_note', JSON.stringify({ code: code.success ? code.data : 'unavailable', status: response.status })));
  }
  return response;
};

// The onboarding history upload (contract app/health-history.ts): chunks go through the ordinary ingest in history mode, which
// keeps the live anchor and records progress per kind; each new chunk and the finish are onboarding facts with counts only.
const history = async (input: AppHealthInput, route: string): Promise<Response> => {
  const { request, rpc, doName, readBody } = input;
  if (route === '/history') return request.method === 'GET' ? settle(await invokeHealth(rpc, doName, 'history_progress', '{}'), healthHistoryProgressV1Schema) : refuse('unavailable', 405);
  if (request.method !== 'POST') return refuse('unavailable', 405);
  if (route === '/history/finish') {
    const body = await readJson(request, healthHistoryFinishV1Schema, readBody);
    if ('response' in body) return body.response;
    let count: number | undefined;
    if (body.data.outcome === 'done') {
      const progress = healthHistoryProgressV1Schema.safeParse(await invokeHealth(rpc, doName, 'history_progress', '{}'));
      if (!progress.success) return refuse('unavailable');
      count = progress.data.kinds.reduce((sum, kind) => sum + kind.samples, 0);
    }
    if (!input.onboardingFacts) return refuse('unavailable');
    try {
      await input.onboardingFacts([onboardingFact('health', 'history', Date.now(), { event: 'finished', outcome: body.data.outcome === 'done' ? 'done' : 'skipped', ...(count !== undefined ? { count } : {}) })]);
    } catch { return refuse('unavailable'); }
    return reply({ outcome: body.data.outcome, ...(count !== undefined ? { samples: count } : {}) });
  }
  if (route !== '/history/chunk') return refuse('unavailable', 404);
  const body = await readJson(request, healthHistoryChunkV1Schema, readBody);
  if ('response' in body) return logRefusal(input, body.response);
  if (!knownZone(body.data.timezone) || !isHealthUploadSourceV1(body.data.source)) return logRefusal(input, refuse('invalid_request'));
  const { kind, cursor, last: _last, ...rest } = body.data;
  const payload = JSON.stringify({ ...rest, history: { kind, cursor }, ...perSamplePayload({ samples: rest.samples, deletions: [] }) });
  if (new TextEncoder().encode(payload).byteLength > HEALTH_INGEST_MAX_REQUEST_BYTES_V1) return logRefusal(input, refuse('invalid_request', 413));
  const result = await invokeHealth(rpc, doName, 'ingest', payload);
  const receipt = healthHistoryReceiptV1Schema.safeParse(result);
  if (receipt.success && body.data.last && input.onboardingFacts) {
    const progress = healthHistoryProgressV1Schema.safeParse(await invokeHealth(rpc, doName, 'history_progress', '{}'));
    const total = progress.success ? progress.data.kinds.find(row => row.source === body.data.source && row.kind === kind)?.samples : undefined;
    const fact = onboardingFact('health', `history:${body.data.source}:${kind}`, Date.now(), { event: 'chunk', signal: kind, ...(total !== undefined ? { count: total } : {}) });
    const written = input.onboardingFacts([fact]).catch(() => { console.error('health history progress fact failed'); });
    if (input.defer) input.defer(written); else await written;
  }
  // Scores are not recomputed per chunk: years of history change baselines, which the intake run reads once it is done.
  return logRefusal(input, settle(result, healthHistoryReceiptV1Schema));
};

// Whether the plane's consent list says model use is on (any source's model_processing granted), off (asked, none granted),
// or nothing (never asked), so an unasked owner keeps the stand-in.
export const healthModelUseIn = (listed: unknown): boolean | null => {
  const rows = (listed as { consents?: unknown } | null)?.consents;
  if (!Array.isArray(rows)) return null;
  const model = rows.filter((row: { purpose?: unknown }) => row?.purpose === 'model_processing') as { status?: unknown }[];
  return model.length === 0 ? null : model.some(row => row.status === 'granted');
};
// Copies what the plane now says. An off that cannot land fails the request; an on is best effort (it only keeps health off).
const copyModelUse = async (input: AppHealthInput, listed: unknown): Promise<boolean> => {
  const on = healthModelUseIn(listed);
  if (on === null) return true;
  if (!input.healthModelUse) return on;
  try { await input.healthModelUse(on); return true; } catch { console.error(JSON.stringify({ event: 'health_model_use_copy_failed' })); return on; }
};

// The one yes: storage, then model use, for one source, each as the plane's own grant. Each grant's request id comes from the one
// yes's id and its purpose, so a retry replays rather than grants twice, and a purpose already granted is left as it is: a retry
// after a dropped answer finishes the pair. The answer is both grants as the plane then holds them.
const PAIR = ['storage_compute', 'model_processing'] as const;
type ConsentRow = Readonly<{ source?: unknown; purpose?: unknown; status?: unknown; epoch?: unknown }>;
const rowsOf = (listed: unknown): ConsentRow[] | null => { const rows = asObject(listed)?.consents; return Array.isArray(rows) ? rows as ConsentRow[] : null; };
const grantBoth = async (input: AppHealthInput): Promise<Response> => {
  const { request, doName, rpc, readBody } = input;
  const body = await readJson(request, healthConsentBothV1Schema, readBody);
  if ('response' in body) return body.response;
  const { request_id, source, version } = body.data;
  const before = rowsOf(await invokeHealth(rpc, doName, 'consent_list', '{}'));
  if (!before) return refuse('unavailable');
  for (const purpose of PAIR) {
    const row = before.find(item => item.source === source && item.purpose === purpose);
    if (row?.status === 'granted') continue;
    const grant = { request_id: md5Hex(`${request_id}:${purpose}`), source, purpose, version, expected_epoch: typeof row?.epoch === 'number' ? row.epoch : 0, age_attested_18_plus: true };
    const result = await invokeHealth(rpc, doName, 'consent_grant', JSON.stringify(grant));
    const view = parse(result, healthConsentChangeV1Schema);
    if ('error' in view) return answer(view);
  }
  const listed = await invokeHealth(rpc, doName, 'consent_list', '{}');
  await copyModelUse(input, listed);
  const after = rowsOf(listed) ?? [];
  return settle({ consents: PAIR.map(purpose => after.find(item => item.source === source && item.purpose === purpose)) }, healthConsentBothResultV1Schema);
};

export const handleAppHealth = async (input: AppHealthInput): Promise<Response> => {
  const { request, url, doName, rpc, readBody } = input;
  const route = url.pathname.slice(APP_HEALTH_PATH.length);
  const writes: Readonly<Record<string, readonly [string, ZodType, ZodType]>> = {
    '/consents': ['consent_grant', healthConsentGrantV1Schema, healthConsentChangeV1Schema],
    '/consents/withdraw': ['consent_withdraw', healthConsentWithdrawV1Schema, healthConsentChangeV1Schema],
    '/ingest': ['ingest', healthIngestV1Schema, healthIngestReceiptV1Schema],
    '/long-history': ['long_history_change', healthLongHistoryChangeV1Schema, healthLongHistoryStateV1Schema],
  };
  if (route === '/consents' && request.method === 'GET') {
    const listed = await invokeHealth(rpc, doName, 'consent_list', '{}');
    if (!(await copyModelUse(input, listed))) return refuse('unavailable');
    return answer(healthConsentView(listed, appContractRevision(request.headers.get(APP_CONTRACT_HEADER), 'health')));
  }
  if (route === '/consents/both') return request.method === 'POST' ? grantBoth(input) : refuse('unavailable', 405);
  if (route === '/scores/history') return scoresHistory(input);
  if (route === '/history' || route.startsWith('/history/')) return history(input, route);
  // The stated need is stored only while the coaching switch is on; off, the route is not served.
  if (route === '/settings') return input.coaching === true ? settings(input) : refuse('unavailable', 404);
  if (route === '/scores') return request.method === 'GET' ? scores(input) : refuse('unavailable', 405);
  const write = writes[route];
  if (!write) return refuse('unavailable', 404);
  if (request.method !== 'POST') return refuse('unavailable', 405);
  const [operation, requestSchema, responseSchema] = write;
  if (operation !== 'ingest') {
    const body = await readJson(request, requestSchema, readBody);
    if ('response' in body) return body.response;
    const modelUse = (body.data as { purpose?: unknown }).purpose === 'model_processing';
    // Fail closed: the owner object stops reading health before the plane records a model-use withdrawal. If it cannot,
    // nothing is withdrawn and the app retries; if the database then fails, health stays off until a consent read.
    if (modelUse && operation === 'consent_withdraw') {
      if (!input.healthModelUse) return refuse('unavailable');
      try { await input.healthModelUse(false); } catch { return refuse('unavailable'); }
    }
    const result = await invokeHealth(rpc, doName, operation, JSON.stringify(body.data));
    // Model use is owner-wide while consent is per source: the copy follows the whole list after any model-use change.
    const changed = healthConsentChangeV1Schema.safeParse(result);
    const storageWithdrawn = operation === 'consent_withdraw' && changed.success && changed.data.consent.purpose === 'storage_compute';
    // A storage withdrawal may take model use with it in the plane, so the copy re-reads the list after either.
    if ((modelUse || storageWithdrawn) && changed.success) await copyModelUse(input, await invokeHealth(rpc, doName, 'consent_list', '{}'));
    if (storageWithdrawn && input.healthStorageWithdrawn) await input.healthStorageWithdrawn().catch(() => { console.error(JSON.stringify({ event: 'health_storage_withdrawn_copy_failed' })); });
    if (operation === 'consent_withdraw' && changed.success && changed.data.consent.purpose === 'storage_compute' && isHealthProviderSourceV1(changed.data.consent.source) && input.providerConsentWithdrawn) {
      await input.providerConsentWithdrawn(changed.data.consent.source).catch(() => { console.error(JSON.stringify({ event: 'provider_disconnect_failed', source: changed.data.consent.source })); });
    }
    return settle(result, responseSchema);
  }
  // A build that does not name health revision 3 keeps the all-or-nothing batch exactly.
  const perSample = appContractRevision(request.headers.get(APP_CONTRACT_HEADER), 'health') >= HEALTH_PER_SAMPLE_REVISION_V1;
  const body = await readJson(request, perSample ? healthIngestEnvelopeV1Schema : healthIngestV1Schema, readBody);
  if ('response' in body) return logRefusal(input, body.response);
  if (!knownZone(body.data.timezone)) return logRefusal(input, refuse('invalid_request'));
  // A provider's readings come from Waldo's own sync of that provider, and the app source's from the owner's taps, never from
  // an app upload that claims either name.
  if (!isHealthUploadSourceV1(body.data.source)) return logRefusal(input, refuse('invalid_request'));
  const payload = JSON.stringify(perSample ? perSamplePayload(body.data) : body.data);
  // The per-sample mode marker and the rejection stand-ins can take a body at the cap just past it, which the database
  // would refuse whole as invalid; this answers as the oversize body it is.
  if (new TextEncoder().encode(payload).byteLength > HEALTH_INGEST_MAX_REQUEST_BYTES_V1) return logRefusal(input, refuse('invalid_request', 413));
  const result = await invokeHealth(rpc, doName, operation, payload);
  // A workout counts only when the ingest took it: a sample the database rejected never says one just ended.
  const answered = healthIngestReceiptV1Schema.safeParse(result);
  const refused = new Set(answered.success ? (answered.data.rejected ?? []).filter(rejection => rejection.change === 'sample').map(rejection => rejection.index) : []);
  recompute(input, result, body.data.timezone, input.wakeFreshMs !== undefined && sleepJustEnded(body.data.samples, Date.now(), input.wakeFreshMs),
    input.workoutWake === true && workoutJustEnded(body.data.samples.filter((_, index) => !refused.has(index)), Date.now()));
  return logRefusal(input, settle(result, responseSchema));
};
