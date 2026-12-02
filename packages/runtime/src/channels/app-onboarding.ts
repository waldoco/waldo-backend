import {
  APP_FINDINGS_PAGE_MAX_V1, APP_ONBOARDING_MAX_REQUEST_BYTES_V1, APP_ONBOARDING_SETUP_ANSWERS_REVISION_V1, APP_SETUP_ANSWERS_MAX_REQUEST_BYTES_V1, appChannelLinkCodeV1Schema, appChannelLinkRequestV1Schema, appChatProviderV1Schema,
  appOnboardingChannelsV1Schema, type AppOnboardingChannelsV1, type AppProactiveSurfaceV1, appConsentChangeV1Schema, appConsentGrantV1Schema, appConsentListAtRevision, appConsentListV1Schema,
  appConsentWithdrawV1Schema, appFindingActionV1Schema, appFindingListQueryV1Schema, appFindingListV1Schema, appFindingResultV1Schema,
  appOnboardingActionV1Schema, appOnboardingResultV1Schema, appOnboardingV1Schema, appSetupAnswersFitRevision, appSetupAnswersRequestV1Schema, appSetupAnswersResultAtRevision, appSetupAnswersResultV1Schema,
  type AppSetupAnswersResultV1, appOnboardingQuestionActionV1Schema, appOnboardingQuestionResultV1Schema, appOnboardingSummaryRequestV1Schema,
  appOnboardingSummaryResultV1Schema, appOnboardingSummaryV1Schema, appOnboardingFollowUpsV1Schema, appOnboardingWayOutRequestV1Schema, appOnboardingWayOutResultV1Schema,
  appOnboardingMemoryFileRequestV1Schema, appOnboardingMemoryFileResultV1Schema,
  APP_MEMORY_IMPORT_MAX_REQUEST_BYTES_V1, APP_MEMORY_IMPORT_PATH_V1, appMemoryImportRequestV1Schema, appMemoryImportResultV1Schema, appMemoryImportStatusV1Schema,
} from '../../../contracts/src/app/onboarding';
import { APP_CONTRACT_HEADER, appContractRevision } from '../../../contracts/src/app/core';
import type { AppConsentStateV1 } from '../../../contracts/src/app/onboarding';
import type { ChatChannels } from './chat-channel-links';
import { z } from 'zod';
import { claimStore } from '../memory/claims';
import { consentLedger, type ConsentLedger } from '../onboarding/consent-ledger';
import { findingStore, type FindingStore } from '../onboarding/findings';
import { firstRun, type FirstRun, type FirstRunHost } from '../onboarding/first-run';
import { coreSetAnswered } from '../onboarding/core-set';
import { SETUP_DONE_AT_KEY } from '../onboarding/report-gate';
import { ONBOARDING_SUMMARY_BUDGET_MS, onboardingSummary, summaryInput, summaryQuestion, type OnboardingSummary } from '../onboarding/summary';
import { bodyDigest, requestBook, type RequestBook } from '../onboarding/request-book';
import { loopBook } from './loops';
import { md5Hex } from './md5';
import { proactiveSurface, setProactiveSurface } from './proactive-surface';
import type { UploadKeeper } from './upload-keeper';
import type { ImportSource, InboxFactInput } from '@waldo/contracts';
import { keepMemoryFile, keepMemoryText, type MemoryFileKept } from '../onboarding/memory-file';

const CHANNELS_PATH = '/app/v1/onboarding/channels', CHANNEL_LINK_PATH = '/app/v1/onboarding/channel-link', ANSWERS_PATH = '/app/v1/onboarding/answers';
const SUMMARY_PATH = '/app/v1/onboarding/summary', QUESTIONS_PATH = '/app/v1/onboarding/summary/questions';
const FOLLOW_UPS_PATH = '/app/v1/onboarding/follow-ups', WAY_OUT_PATH = '/app/v1/onboarding/follow-ups/way-out';
const MEMORY_FILES_PATH = '/app/v1/onboarding/memory-files';
export const APP_ONBOARDING_PATHS: readonly string[] = ['/app/v1/onboarding', '/app/v1/onboarding/actions', ANSWERS_PATH, CHANNELS_PATH, CHANNEL_LINK_PATH, SUMMARY_PATH, QUESTIONS_PATH, FOLLOW_UPS_PATH, WAY_OUT_PATH, MEMORY_FILES_PATH, APP_MEMORY_IMPORT_PATH_V1, '/app/v1/consents', '/app/v1/consents/withdraw', '/app/v1/findings', '/app/v1/findings/actions'];

export type AppOnboardingHost = Readonly<{
  firstRun: FirstRun; consent: ConsentLedger; findings: FindingStore; requests: RequestBook;
  chat: ChatChannels;
  // Whether this app session signed in within the last two hours, for a link code the step-up table gates.
  signedInRecently(): Promise<boolean>;
  // Setup moved on: the first-run complete action or a setup answer landed. Starts the owner's one welcome build; a repeat starts nothing.
  // finished: the owner reached the end of onboarding (the complete action), not just one more answer.
  // rerun: the owner started setup again after finishing it.
  setupDone?(rerun?: boolean): void;
  // Stamps when setup was done, once: the first of the core set fully answered and the complete action. Answers sent one at a
  // time reach the host each, so an earlier answer must not count.
  stampSetupDone?(finished: boolean): void;
  // The owner's look-up yes may have changed (granted, accepted with the agreements, or withdrawn): the owner object starts
  // the look-up for a live yes, or stops the one running.
  lookupChanged?(): void;
  // The owner's proactive-surface setting (the console's own).
  proactiveSurface(): AppProactiveSurfaceV1;
  now(): number;
  transaction<T>(work: () => T): T;
  // Forgets one finding, or withdraws the look-up and erases every finding. Each hides the retained copies first, so a failed
  // hide changes nothing and the same request can be tried again.
  forgetFinding(id: string): Promise<'forgotten' | 'not_found'>;
  withdrawLookup(): Promise<Readonly<{ state: AppConsentStateV1; erased: number }>>;
  // Rechecks the app session before an answer leaves.
  assertCurrent(): Promise<void>;
  // The onboarding summary and its open questions, and the one model call that writes it (outside any transaction). Absent where
  // this host has no model, and the summary routes are then not found.
  // wayOutOpen: the core set is answered, so the way-out may close setup's questions.
  summary?: Readonly<{ book: OnboardingSummary; write(): Promise<string>; wayOutOpen(): boolean }>;
  // An answer to a core item, or to one of Waldo's follow-ups, landed: Waldo thinks about it in the background
  // (onboarding/follow-ups.ts). Nothing waits on it.
  followUps?(): void;
  // Keeps a staged upload as the owner's memory or notes file and announces it to the loop; absent where no files are kept.
  memoryFile?(uploadId: string, source: ImportSource): Promise<MemoryFileKept>;
  // Keeps pasted memory the same way, as a file the owner gave; absent where no files are kept.
  memoryText?(requestId: string, source: ImportSource, text: string): Promise<MemoryFileKept>;
}>;
// The answers that are core items (onboarding/core-set.ts): the goal, what they want help with, their work rhythm, their
// training and what breaks a day.
const CORE_ANSWERS = ['goal', 'matters', 'day', 'train', 'slips'] as const;

// The two grants the first run reads from the health plane, by source and purpose. Only the fields it decides on are read, so a
// source the health plane learns later never makes the step unreadable.
const healthConsentRows = z.object({ consents: z.array(z.object({ source: z.string(), purpose: z.string(), status: z.string() })) });
// The app's own on-device collectors. Any other source is a cloud wearable, whose express authorization to store the owner's
// data and use it in AI processing is both grants for that source; an unknown source gets the stricter rule.
const DEVICE_HEALTH_SOURCES: ReadonlySet<string> = new Set(['apple', 'samsung', 'health_connect']);
const healthStepConnected = (rows: z.infer<typeof healthConsentRows>['consents']): boolean => {
  const live = (source: string, purpose: string) => rows.some(row => row.source === source && row.purpose === purpose && row.status === 'granted');
  return rows.some(row => row.purpose === 'storage_compute' && live(row.source, 'storage_compute') && (DEVICE_HEALTH_SOURCES.has(row.source) || live(row.source, 'model_processing')));
};

// An operator sees which step failed by a fixed code, never the error text, which may carry an owner's details.
const logFailure = (code: 'channel_link_issue' | 'health_consent_list' | 'health_consent_shape') => console.error(JSON.stringify({ hop: 'app_onboarding', ok: false, code }));
const STATUS = { invalid_request: 400, step_up_required: 403, not_found: 404, stale_version: 409, agreements_required: 409, not_started: 409, not_connected: 409, not_offered: 409, completed: 409, request_reused: 409, unavailable: 503, unsupported_type: 415, too_large: 413, workspace_full: 507 } as const;
type Problem = keyof typeof STATUS;
const reply = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
const problem = (error: Problem) => reply({ error }, STATUS[error]);

const readBody = async (request: Request, maxBytes: number): Promise<unknown> => {
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
};

// The first run, the consent ledger and the look-up findings for the app. Every write is exactly-once by request_id: the first
// answer comes back for a repeat, and a different body under the same id is refused.
export async function appOnboardingRequest(request: Request, host: AppOnboardingHost): Promise<Response> {
  const url = new URL(request.url), path = url.pathname;
  await host.assertCurrent();
  const answer = async (body: object) => { await host.assertCurrent(); return reply(body); };
  if (request.method === 'GET') {
    if (path === '/app/v1/onboarding' && !url.search) return answer(appOnboardingV1Schema.parse(await host.firstRun.view()));
    if (path === CHANNELS_PATH && !url.search) {
      // A provider whose offer the directory cannot confirm is unknown, never not offered: the app must not hide it for a blip.
      const channels = await Promise.all(appChatProviderV1Schema.options.map(async provider =>
        ({ provider, state: await host.chat.offered(provider).then(offered => offered ? host.chat.linked(provider) : 'not_offered' as const, () => 'unknown' as const) })));
      return answer(appOnboardingChannelsV1Schema.parse({ surface: host.proactiveSurface(), channels } satisfies AppOnboardingChannelsV1));
    }
    if (path === APP_MEMORY_IMPORT_PATH_V1 && !url.search) return answer(appMemoryImportStatusV1Schema.parse({ version: 1, available: host.memoryText !== undefined }));
    if (path === SUMMARY_PATH && !url.search) return host.summary ? answer(appOnboardingSummaryV1Schema.parse(host.summary.book.view())) : problem('not_found');
    if (path === FOLLOW_UPS_PATH && !url.search) return host.summary ? answer(appOnboardingFollowUpsV1Schema.parse({ follow_ups: host.summary.book.pending(), way_out: host.summary.wayOutOpen() })) : problem('not_found');
    if (path === '/app/v1/consents' && !url.search) return answer(appConsentListV1Schema.parse(appConsentListAtRevision(host.consent.list(), appContractRevision(request.headers.get(APP_CONTRACT_HEADER), 'onboarding'))));
    if (path === '/app/v1/findings') {
      if ([...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length !== 1)) return problem('invalid_request');
      const query = appFindingListQueryV1Schema.safeParse(Object.fromEntries(url.searchParams));
      if (!query.success) return problem('invalid_request');
      const page = host.findings.page(APP_FINDINGS_PAGE_MAX_V1, query.data.cursor);
      return answer(appFindingListV1Schema.parse({ lookup: host.findings.lookup(), ...page }));
    }
    return path.startsWith('/app/v1/') && APP_ONBOARDING_PATHS.includes(path) ? reply({ error: 'method_not_allowed' }, 405) : problem('not_found');
  }
  if (request.method !== 'POST' || !['/app/v1/onboarding/actions', ANSWERS_PATH, CHANNEL_LINK_PATH, SUMMARY_PATH, QUESTIONS_PATH, WAY_OUT_PATH, MEMORY_FILES_PATH, APP_MEMORY_IMPORT_PATH_V1, '/app/v1/consents', '/app/v1/consents/withdraw', '/app/v1/findings/actions'].includes(path)) return reply({ error: 'method_not_allowed' }, 405);
  if ((path === SUMMARY_PATH || path === QUESTIONS_PATH || path === WAY_OUT_PATH) && !host.summary) return problem('not_found');
  if (path === MEMORY_FILES_PATH && !host.memoryFile) return problem('not_found');
  if (path === APP_MEMORY_IMPORT_PATH_V1 && !host.memoryText) return problem('not_found');
  // A result is recorded whole and answered at the revision the asking build reads, so a replay suits whichever build asks. A
  // build below the setup answers' revision keeps the cap and the fields it always had.
  const revision = appContractRevision(request.headers.get(APP_CONTRACT_HEADER), 'onboarding');
  const raw = await readBody(request, path === APP_MEMORY_IMPORT_PATH_V1 ? APP_MEMORY_IMPORT_MAX_REQUEST_BYTES_V1 : path === ANSWERS_PATH && revision >= APP_ONBOARDING_SETUP_ANSWERS_REVISION_V1 ? APP_SETUP_ANSWERS_MAX_REQUEST_BYTES_V1 : APP_ONBOARDING_MAX_REQUEST_BYTES_V1);
  if (path === CHANNEL_LINK_PATH) {
    // The answer is a one-time secret, so it never enters the request book: a repeat issues another code.
    const link = appChannelLinkRequestV1Schema.safeParse(raw);
    if (!link.success) return problem('invalid_request');
    // Loaded lazily: the step-up table reaches Durable Object modules, which cannot load in plain Node.
    const { stepUpGated, appLinkStepUpAction } = await import('./console-step-up');
    if (stepUpGated(appLinkStepUpAction(link.data.provider)) && !await host.signedInRecently()) return problem('step_up_required');
    if (!host.consent.stepsOpen()) return problem('agreements_required');
    const offered = await host.chat.offered(link.data.provider).catch(() => null);
    if (offered === null) return problem('unavailable');
    if (!offered) return problem('not_offered');
    const issued = await host.chat.issue(link.data.provider).catch(() => { logFailure('channel_link_issue'); return null; });
    return issued ? answer(appChannelLinkCodeV1Schema.parse(issued)) : problem('unavailable');
  }
  const parsed = path === '/app/v1/onboarding/actions' ? appOnboardingActionV1Schema.safeParse(raw)
    : path === ANSWERS_PATH ? appSetupAnswersRequestV1Schema.safeParse(raw)
    : path === SUMMARY_PATH ? appOnboardingSummaryRequestV1Schema.safeParse(raw)
    : path === QUESTIONS_PATH ? appOnboardingQuestionActionV1Schema.safeParse(raw)
    : path === WAY_OUT_PATH ? appOnboardingWayOutRequestV1Schema.safeParse(raw)
    : path === MEMORY_FILES_PATH ? appOnboardingMemoryFileRequestV1Schema.safeParse(raw)
    : path === APP_MEMORY_IMPORT_PATH_V1 ? appMemoryImportRequestV1Schema.safeParse(raw)
    : path === '/app/v1/consents' ? appConsentGrantV1Schema.safeParse(raw)
    : path === '/app/v1/consents/withdraw' ? appConsentWithdrawV1Schema.safeParse(raw)
    : appFindingActionV1Schema.safeParse(raw);
  if (!parsed.success) return problem('invalid_request');
  if (path === ANSWERS_PATH && !appSetupAnswersFitRevision(appSetupAnswersRequestV1Schema.parse(parsed.data), revision)) return problem('invalid_request');
  const body = parsed.data, digest = await bodyDigest(body);
  const seen = host.requests.find(path, body.request_id, digest);
  if (seen.kind === 'reused') return problem('request_reused');
  const shaped = (result: Record<string, unknown>) => path === ANSWERS_PATH ? appSetupAnswersResultAtRevision(result as AppSetupAnswersResultV1, revision) : result;
  if (seen.kind === 'replay') return answer(shaped({ ...(seen.result as object), replayed: true }));
  const record = (result: Record<string, unknown>) => { host.requests.record(path, body.request_id, digest, result); return answer(shaped({ ...result, replayed: false })); };

  if (path === '/app/v1/onboarding/actions') {
    const action = appOnboardingActionV1Schema.parse(body);
    const rerun = action.action === 'start' && (await host.firstRun.view()).state === 'completed';
    const error = await host.firstRun.act(action);
    if (error) return problem(error);
    // Finishing onboarding closes setup's questions: what is still open is left for later, as open loops.
    if (action.action === 'complete') { if (host.summary) host.transaction(() => host.summary!.book.close()); host.stampSetupDone?.(true); host.setupDone?.(); }
    // The owner's login starts Waldo's main agent: the first onboarding call arms its first run, whatever comes next.
    if (action.action === 'start') host.setupDone?.(rerun);
    if (action.action === 'agreements.accept') host.lookupChanged?.();
    return record(appOnboardingResultV1Schema.parse({ request_id: action.request_id, onboarding: await host.firstRun.view(), replayed: false }));
  }
  if (path === MEMORY_FILES_PATH) {
    // The file is the owner's personal details: none is kept before the agreements, while the server offers them.
    if (!host.consent.stepsOpen()) return problem('agreements_required');
    const asked = appOnboardingMemoryFileRequestV1Schema.parse(body);
    const kept = await host.memoryFile!(asked.upload_id, asked.source ?? 'notes');
    if (kept.status !== 'kept') return problem(kept.status);
    return record(appOnboardingMemoryFileResultV1Schema.parse({ request_id: asked.request_id, file_id: kept.file_id, revision: kept.revision, replayed: false }));
  }
  if (path === APP_MEMORY_IMPORT_PATH_V1) {
    // The paste is the owner's personal details: none is kept before the agreements, while the server offers them.
    if (!host.consent.stepsOpen()) return problem('agreements_required');
    const asked = appMemoryImportRequestV1Schema.parse(body);
    const kept = await host.memoryText!(asked.request_id, asked.source ?? 'notes', asked.text);
    if (kept.status !== 'kept') return problem(kept.status);
    return record(appMemoryImportResultV1Schema.parse({ request_id: asked.request_id, status: 'received', import_id: `${kept.file_id}:${kept.revision}`, replayed: false }));
  }
  if (path === ANSWERS_PATH) {
    // The answers are the owner's personal details: none is kept before the agreements, while the server offers them.
    if (!host.consent.stepsOpen()) return problem('agreements_required');
    const answers = appSetupAnswersRequestV1Schema.parse(body);
    const held = host.transaction(() => host.firstRun.saveAnswers(answers));
    host.stampSetupDone?.(false);
    host.setupDone?.();
    if (CORE_ANSWERS.some(answer => answers[answer] != null)) host.followUps?.();
    return record(appSetupAnswersResultV1Schema.parse({ request_id: answers.request_id, held, replayed: false }));
  }
  if (path === SUMMARY_PATH || path === QUESTIONS_PATH || path === WAY_OUT_PATH) {
    // What the owner said and what Waldo read of them: nothing is written before the agreements, as with the answers.
    if (!host.consent.stepsOpen()) return problem('agreements_required');
    const summary = host.summary!;
    if (path === WAY_OUT_PATH) {
      if (!summary.wayOutOpen()) return problem('not_started');
      const deferred = host.transaction(() => summary.book.close());
      return record(appOnboardingWayOutResultV1Schema.parse({ request_id: body.request_id, deferred, replayed: false }));
    }
    if (path === SUMMARY_PATH) {
      if (!summary.book.room()) return problem('unavailable');
      // The model call runs outside any transaction; only what passes the hard lines is written.
      const raw = await summary.write().catch(() => null);
      if (raw === null || host.transaction(() => summary.book.write(raw)) !== 'written') return problem('unavailable');
      return record(appOnboardingSummaryResultV1Schema.parse({ request_id: body.request_id, summary: summary.book.view(), replayed: false }));
    }
    const action = appOnboardingQuestionActionV1Schema.parse(body);
    const outcome = host.transaction(() => action.action === 'answer' ? summary.book.answer(action.question_id, action.text) : summary.book.defer(action.question_id));
    if (outcome === 'not_found') return problem('not_found');
    if (outcome === 'decided') return problem('completed');
    // An answer is a setup answer: the first build reads it with the others. One to a follow-up may earn the next.
    if (outcome === 'answered') { host.stampSetupDone?.(false); host.setupDone?.(); if (summary.book.itemOf(action.question_id) !== null) host.followUps?.(); }
    return record(appOnboardingQuestionResultV1Schema.parse({ request_id: action.request_id, question_id: action.question_id, outcome, replayed: false }));
  }
  if (path === '/app/v1/consents') {
    const grant = appConsentGrantV1Schema.parse(body);
    const result = host.transaction(() => {
      const outcome = host.consent.grant(grant.purpose, grant.version, host.now());
      if (typeof outcome === 'object') { host.consent.attestAge(host.now()); host.firstRun.agreementsAccepted(); }
      return outcome;
    });
    if (result === 'stale_version' || result === 'not_offered') return problem(result);
    // The look-up is disclosed in the privacy notice, so it waits for the notice.
    if (result === 'notice_required') return problem('agreements_required');
    if (grant.purpose === 'owner_lookup') host.lookupChanged?.();
    return record(appConsentChangeV1Schema.parse({ consent: result.state, replayed: false, findings_erased: 0 }));
  }
  if (path === '/app/v1/consents/withdraw') {
    // The withdrawal and the erasure commit together: no finding outlives the consent it was kept under.
    const result = await host.withdrawLookup();
    host.lookupChanged?.();
    return record(appConsentChangeV1Schema.parse({ consent: result.state, replayed: false, findings_erased: result.erased }));
  }
  const action = appFindingActionV1Schema.parse(body);
  if (action.action === 'forget') {
    if (await host.forgetFinding(action.finding_id) === 'not_found') return problem('not_found');
    return record(appFindingResultV1Schema.parse({ request_id: action.request_id, finding_id: action.finding_id, outcome: 'forgotten', replayed: false }));
  }
  const outcome = host.transaction(() => host.findings.decide(action.finding_id, action.action === 'keep' ? { action: 'keep' } : { action: 'correct', text: action.text }, host.now()));
  if (outcome === 'not_found') return problem('not_found');
  return record(appFindingResultV1Schema.parse({ request_id: action.request_id, finding_id: action.finding_id, outcome, replayed: false }));
}

// What the owner object hands the first run. Built per request from storage, so the tables exist whenever a route is served.
export type OwnerOnboardingDeps = Readonly<{
  storage: DurableObjectStorage; doName: string; now(): number;
  // PROACTIVE_BOTH_DEFAULT: what the channel step shows as the owner's setting while they have chosen nothing.
  bothDefault?: boolean;
  // The health plane's signed RPC; null where no directory backs this deploy.
  rpc: ((fn: string, message: string, args: Record<string, string | number>) => Promise<unknown>) | null;
  // The owner runtime's settings action (timezone.set, proactivity.set, card.pin).
  act(action: Readonly<{ action: 'timezone.set' | 'proactivity.set' | 'card.pin'; id: string; value: string }>): Promise<unknown>;
  admit(clientId: string, text: string): Promise<boolean>;
  assertCurrent(): Promise<void>;
  // The chat channels the owner can link.
  chat: ChatChannels;
  signedInRecently(): Promise<boolean>;
  // rerun: the owner started setup again after finishing it.
  setupDone?(rerun?: boolean): void;
  lookupChanged?(): void;
  // The server's switches: the agreements, off until the owner approves their copy, and the look-up, off until the notice that
  // discloses it is published.
  agreementsOffered: boolean;
  lookupOffered: boolean;
  // Hides retained copies of these texts wherever the owner's memory forget reaches them (chat history, stored tool output,
  // episodes, thread titles and the rest), and throws when it cannot verify that it did.
  hideText(texts: readonly string[]): Promise<void>;
  stopLookup(): void;
  // The setup goal, kept as the owner's quest.
  goal?: FirstRunHost['goal'] & Readonly<{ line(): string | null }>;
  // The onboarding summary's model call over its input, and Waldo's open loops for the questions left for later. The route runs
  // in the owner's serial lane, so the call must not queue on that lane again (call through the owner job, never serial).
  summarise?(input: string, signal: AbortSignal): Promise<string>;
  loops?: Pick<ReturnType<typeof loopBook>, 'open'>;
  healthMemory?(): boolean;
  followUps?(): void;
  // The owner's memory or notes file: kept in their workspace as their own upload (a workspace file's size is the bound), then
  // announced to the loop's inbox. Both absent where this server keeps no files: the route is then not there.
  keepUpload?: UploadKeeper;
  appendFacts?(facts: readonly InboxFactInput[]): Promise<number>;
}>;
// Quiet hours run from this time until the Brief, so nothing but the Brief opens the owner's morning.
export const FIRST_RUN_QUIET_FROM = '22:00';
const HIDE_TEXT_MIN_CHARS = 12;
export const ownerOnboardingHost = (deps: OwnerOnboardingDeps): AppOnboardingHost => {
  const { storage, now } = deps, sql = storage.sql, transaction = <T>(work: () => T) => storage.transactionSync(work);
  const claims = claimStore(sql, transaction), consent = consentLedger(sql, { agreementsOffered: deps.agreementsOffered, lookupOffered: deps.lookupOffered });
  const findings = findingStore(sql, claims, consent, now);
  // A short literal would hide every chat line that happens to contain it, so only passages of the length the owner-evidence
  // rule uses are swept; the finding itself is gone either way.
  const hide = async (all: readonly string[]) => {
    const texts = all.map(text => text.trim()).filter(text => text.length >= HIDE_TEXT_MIN_CHARS);
    if (texts.length) await deps.hideText(texts);
  };
  // Copies are hidden before the commit that removes the finding, the only link to them. A finding recorded meanwhile is in
  // the commit too, and its copies are hidden after it.
  const forgetFinding = async (id: string): Promise<'forgotten' | 'not_found'> => {
    const before = findings.texts(id);
    if (!before.length) return 'not_found';
    await hide(before);
    const texts = transaction(() => findings.forget(id, now()));
    if (texts === 'not_found') return 'not_found';
    await hide(texts.filter(text => !before.includes(text)));
    return 'forgotten';
  };
  const withdrawLookup = async () => {
    if (consent.state('owner_lookup').status !== 'granted') return { state: consent.state('owner_lookup'), erased: 0 };
    // A running look-up counts as an unseen copy of whatever it reads, so it is stopped and fenced first: no finding or card
    // after this point, and the cleanup below can finish.
    deps.stopLookup();
    const before = findings.texts();
    await hide(before);
    const result = transaction(() => {
      const change = consent.withdraw('owner_lookup', now());
      return { state: change.state, ...(change.changed ? findings.eraseAll(now()) : { erased: 0, texts: [] }) };
    });
    await hide(result.texts.filter(text => !before.includes(text)));
    return { state: result.state, erased: result.erased };
  };
  const healthConnected = async (): Promise<boolean | 'unavailable'> => {
    if (!deps.rpc) return 'unavailable';
    let answer: unknown;
    try { answer = await deps.rpc('health_consent_list', `health.consent_list.${deps.doName}.${md5Hex('{}')}`, { p_do_name: deps.doName, p_payload: '{}' }); } catch { logFailure('health_consent_list'); return 'unavailable'; }
    const list = healthConsentRows.safeParse(answer);
    if (!list.success) logFailure('health_consent_shape');
    return list.success ? healthStepConnected(list.data.consents) : 'unavailable';
  };
  // The call is bounded here, whoever wires it: past the budget the route answers unavailable and the owner's lane moves on.
  const summaryHost = (summarise: (input: string, signal: AbortSignal) => Promise<string>, loops: Pick<ReturnType<typeof loopBook>, 'open'>) => {
    const book = onboardingSummary(sql, { now, newId: () => crypto.randomUUID().replaceAll('-', ''), transaction, claims, loops });
    return {
      book,
      wayOutOpen: () => coreSetAnswered([...claims.claims(), ...claims.claims('promoted')], deps.goal?.line() ?? null),
      write: async () => {
        const abort = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new Error('summary budget')); }, ONBOARDING_SUMMARY_BUDGET_MS); });
        try {
          return await Promise.race([summarise(summaryInput({ claims, healthMemory: deps.healthMemory ?? (() => false), goal: () => deps.goal?.line() ?? null, question: id => summaryQuestion(sql, id), asked: () => book.askedSoFar() }), abort.signal), late]);
        } finally { clearTimeout(timer); }
      },
    };
  };
  const firstRunHost: FirstRunHost = {
    googleConnected: async () => (storage.kv.get<unknown[]>('google:accounts') ?? []).length > 0,
    healthConnected,
    timezoneConfirmed: () => storage.kv.get<boolean>('timezone_confirmed') === true,
    proactiveSurface: () => proactiveSurface(storage.kv, deps.bothDefault),
    setProactiveSurface: surface => setProactiveSurface(storage.kv, surface),
    chatLink: async provider => {
      const offered = await deps.chat.offered(provider).catch(() => null);
      return offered === null ? 'unknown' : offered ? deps.chat.linked(provider) : 'not_offered';
    },
    async setBriefTime(time, timezone) {
      if (await deps.act({ action: 'timezone.set', id: '', value: timezone }) !== true) return false;
      if (await deps.act({ action: 'card.pin', id: 'card:brief', value: time }) !== true) return false;
      const volume = loopBook(sql, { newId: () => crypto.randomUUID(), now }).proactivity().volume;
      return await deps.act({ action: 'proactivity.set', id: '', value: `${FIRST_RUN_QUIET_FROM}|${time}|${volume}` }) === true;
    },
    admitFirstLook: deps.admit,
    withdrawLookup,
    ...(deps.goal ? { goal: deps.goal } : {}),
  };
  return {
    firstRun: firstRun(sql, consent, claims, firstRunHost, now), consent, findings, requests: requestBook(sql, now), chat: deps.chat, signedInRecently: deps.signedInRecently, ...(deps.setupDone ? { setupDone: deps.setupDone } : {}), ...(deps.lookupChanged ? { lookupChanged: deps.lookupChanged } : {}), proactiveSurface: firstRunHost.proactiveSurface, now, transaction,
    assertCurrent: deps.assertCurrent, forgetFinding, withdrawLookup,
    stampSetupDone: (finished: boolean) => {
      if (storage.kv.get(SETUP_DONE_AT_KEY) !== undefined) return;
      if (finished || coreSetAnswered([...claims.claims(), ...claims.claims('promoted')], deps.goal?.line() ?? null)) storage.kv.put(SETUP_DONE_AT_KEY, now());
    },
    ...(deps.summarise && deps.loops ? { summary: summaryHost(deps.summarise, deps.loops) } : {}), ...(deps.followUps ? { followUps: deps.followUps } : {}),
    ...(deps.keepUpload && deps.appendFacts ? {
      memoryFile: (uploadId: string, source: ImportSource) =>
        keepMemoryFile({ kv: storage.kv, owner: deps.doName, now, keep: deps.keepUpload!, appendFacts: deps.appendFacts! }, uploadId, source),
      memoryText: (requestId: string, source: ImportSource, text: string) =>
        keepMemoryText({ now, keep: deps.keepUpload!, appendFacts: deps.appendFacts! }, requestId, source, text),
    } : {}),
  };
};
