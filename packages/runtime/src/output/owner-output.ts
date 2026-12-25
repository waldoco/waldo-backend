import { questBook } from '../channels/quests';
import { onboardingGoal } from '../onboarding/goal';
import type { TurnEvent } from '@waldo/contracts';
import { ingressSpan } from '../observability/spans';
import { APP_CONTRACT_HEADER } from '../../../contracts/src/app/core';
import { appActivityUndoRequestV1Schema } from '../../../contracts/src/app/activity';
import { appCardReplyRequestV1Schema, appQuestionAnswerRequestV1Schema } from '../../../contracts/src/app/cards';
import { appSyncHandshake } from '../../../contracts/src/app/contract-history';
import { APP_SYNC_SOCKET_PATH, type AppSyncTopicV1 } from '../../../contracts/src/app/sync';
import type { FinalRecord } from '../channels/telegram-final-outbox';
import { activityPage } from './activity-log';
import { endpointLimit } from './endpoint-limits';
import { ingressReactionEntry, undoEntry } from './feedback-ingress';
import { LIVE_SYNC_TAG, liveSync, phoneSyncPort, silentSyncPush, type SilentPushDeps } from './live-sync';
import { toldFromSettled } from './outbox-told';
import { answerQuestion, ownerQuestions } from './questions';
import { screenRoute, type ScreenPorts } from './screen-routes';
import { firstReport } from './first-report';
import type { InboxPort } from '../inbox/store';
import { messageOutcomes, ownerActs, PATTERN_DAYS, replyPatternLine } from './message-outcomes';
import { messageSight } from './message-sight';
import { TOLD_KEPT_MS, TOLD_SURFACES, toldToday, type ToldSurface } from './told-today';
import { BRIEF_OFF_REASON } from '../tasks/one-loop';

// Lane C inside the owner object: the one place OwnerDO calls for told-today writes, the app's output routes and
// the live sync. OwnerDO builds it per call from its own storage; every store here is OwnerDO's SQLite or KV.
export const APP_SYNC_HANDSHAKE_PATH = '/app/v1/sync/handshake';
export const APP_ACTIVITY_PATH = '/app/v1/activity';
export const APP_ACTIVITY_UNDO_PATH = '/app/v1/activity/undo';
export const APP_CARD_ANSWER_PATH = '/app/v1/cards/answer';
export const APP_CARD_REPLY_PATH = '/app/v1/cards/reply';
const APP_SOCKET_PATH = APP_SYNC_SOCKET_PATH;
export const OUTPUT_APP_PATHS: readonly string[] = [APP_SOCKET_PATH, APP_SYNC_HANDSHAKE_PATH, APP_ACTIVITY_PATH, APP_ACTIVITY_UNDO_PATH, APP_CARD_ANSWER_PATH, APP_CARD_REPLY_PATH];

export type OwnerOutputHost = Readonly<{
  ctx: DurableObjectState;
  // Silent push through the owner's Expo devices (the push directory OwnerDO already reads).
  push: Omit<SilentPushDeps, 'kv'>;
  // The loop reads told-today each run; an answer or reply wakes it so it runs with the owner's words.
  wakeLoop(): void;
  now(): number;
  // The turn log: each fact appended is an ingress span on it (observability/spans.ts).
  log?(entry: TurnEvent): void;
  // Puts the one coalesced silent push in the owner's job table (schedule) at its due time; its run calls flushPush.
  schedulePush(at: number): Promise<void>;
  // The stores the screen routes read (job book, claims, skills, onboarding inbox).
  // Writes one message to the owner through the delivery outbox under a fixed id, so it goes once whatever retries.
  announce(id: string, text: string): Promise<void>;
  screens: Omit<ScreenPorts, 'told' | 'kv' | 'wakeLoop' | 'now' | 'firstReport'>;
}>;

const answer = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const toldSurface = (surface: string | null): ToldSurface | null => (TOLD_SURFACES as readonly (string | null)[]).includes(surface) ? surface as ToldSurface : null;

export const ownerOutput = (host: OwnerOutputHost) => {
  const sql = host.ctx.storage.sql, kv = host.ctx.storage.kv;
  const told = () => toldToday(sql);
  // The goal the owner gave at setup, read from their quests; the first report carries it.
  const setupGoal = () => onboardingGoal(kv, questBook(sql, { timezone: kv.get<string>('timezone') ?? 'UTC', now: () => new Date(host.now()) }, () => crypto.randomUUID()), () => '').line();
  const sight = messageSight(host.ctx.storage, host.now);
  const acts = (since: number) => [...(tableExists(sql, 'inbox_facts') ? ownerActs(sql, since) : []), ...sight.opens(since)];
  const sync = () => liveSync({
    kv, accept: ws => host.ctx.acceptWebSocket(ws, [LIVE_SYNC_TAG]), sockets: () => host.ctx.getWebSockets(LIVE_SYNC_TAG),
    silentPush: silentSyncPush({ ...host.push, kv }), now: host.now,
  });
  const limited = (endpoint: Parameters<typeof endpointLimit>[1]) => {
    const verdict = endpointLimit(kv, endpoint, host.now());
    return verdict.ok ? null : Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': String(verdict.retryAfterS), 'cache-control': 'no-store' } });
  };
  const sendSync = async (topics: readonly AppSyncTopicV1[]) => {
    const live = sync(), sent = await live.sendSync(topics), due = live.pendingDueAt();
    if (sent.route === 'coalesced' && due !== null) await host.schedulePush(due);
    return sent;
  };
  const requestSync = async (topics: readonly AppSyncTopicV1[]) => (await sendSync(topics)).route;
  const body = async (request: Request): Promise<unknown> => { try { return await request.json(); } catch { return undefined; } };
  return {
    // The outbox settled a record: what of it reached the owner becomes a told row, and the open app is asked to re-read its activity.
    settled(record: FinalRecord, surface: string | null): void {
      const entry = toldFromSettled(record, toldSurface(surface));
      if (entry && told().recordWaldo(entry)) host.ctx.waitUntil(requestSync(['activity', 'chat']).catch(() => undefined));
    },
    // A message written straight into the app chat; its app message id is the provider id a thumb names.
    appWritten(id: string, text: string, at: number): void {
      if (told().recordWaldo({ id: `app:${id}`, at, surface: 'app', kind: 'said', text, providerIds: [id] })) host.ctx.waitUntil(requestSync(['chat', 'activity']).catch(() => undefined));
    },
    reaction(reaction: Parameters<typeof ingressReactionEntry>[0]): void { told().recordOwner(ingressReactionEntry(reaction)); },
    // The owner asked to change a card Waldo drafted; the words of the change come in their next message, in the chat.
    cardEdited(approvalId: string, summary: string): void {
      const at = host.now();
      told().recordOwner({ id: `card-edit:${approvalId}:${at}`, at, surface: 'app', kind: 'edit', text: `Asked to change the card: ${summary}` });
    },
    // Waldo wrote follow-ups to the owner's setup answers (onboarding/follow-ups.ts): an open app re-reads them on an activity
    // sync (docs/app/REBUILD_APP_BRIEF.md 6b); the sync carries no content.
    followUpsReady(): void {
      host.ctx.waitUntil(requestSync(['activity']).catch(() => undefined));
    },
    // A run wrote the Home card: an open app re-reads Home (the today topic); the sync carries no content.
    homeCardWritten(): void {
      host.ctx.waitUntil(requestSync(['today']).catch(() => undefined));
    },
    // B's trigger: the first loop run after every onboarding source ended has finished. The first successful take is the only
    // one that announces the report (constellation_first: once ever, by the snapshot's slot and the outbox record's fixed id).
    async takeFirstReport(claims: Parameters<ReturnType<typeof firstReport>['take']>[0]): Promise<boolean> {
      if (!firstReport(sql).take(claims, host.now(), setupGoal())) return false;
      await host.announce('constellation-first', 'Your first map of what I know about you is ready. Open What Waldo knows to see it, and correct anything I got wrong.');
      host.ctx.waitUntil(requestSync(['knows']).catch(() => undefined));
      return true;
    },
    // A loop run that chose not to speak (silent, deferred, or held by a fence): the activity log shows it with its reason.
    loopOutcome(row: Readonly<{ trace: string; job: string; at: number; outcome: string; reason: string | null }>): void {
      const why = row.reason?.trim() || null;
      const entry = row.outcome === 'silent' ? { text: 'Stayed quiet', reason: why ?? 'nothing worth telling you' }
        : row.outcome === 'defer' ? { text: 'Kept something to tell you later', reason: why ?? 'later is a better time' }
          : row.outcome === 'held_quiet' ? { text: 'Held a message', reason: 'your quiet hours' }
            : row.outcome === 'held_consent' ? { text: 'Held a message', reason: row.reason === BRIEF_OFF_REASON ? 'you turned the daily Brief off' : 'follow-ups are off' }
              : row.outcome === 'held_unreached' ? { text: 'Kept a message', reason: 'nothing reached you yet; it waits for the app or a chat' } : null;
      if (entry) told().recordWaldo({ id: `loop:${row.job}:${row.trace}`, at: row.at, surface: null, kind: 'declined', ...entry, runId: row.trace });
    },
    appRated(messageId: string, rating: 'up' | 'down' | null): void {
      const at = host.now();
      told().recordOwner({ id: `app:rating:${messageId}:${at}`, at, surface: 'app', kind: 'reaction', text: rating === 'up' ? '👍' : rating === 'down' ? '👎' : 'took back their reaction', refersTo: { providerId: messageId } });
    },
    // What the owner did after each message Waldo sent first: for a run to read, and for the outcome metric.
    replyPattern(timezone: string): string {
      const now = host.now(), since = now - PATTERN_DAYS * 86_400_000;
      const rows = told().since(since);
      return replyPatternLine(rows, acts(since), now, timezone, sight.unseen(rows));
    },
    messageOutcomes(since: number, now: number) {
      const rows = told().since(since);
      return messageOutcomes(rows, acts(since), now, sight.unseen(rows));
    },
    unseen: (since: number) => sight.unseen(told().since(since)),
    pushed: sight.pushed,
    // The app read Main chat's newest page, which it does only while it is open.
    chatRead: () => sight.opened(told().since(host.now() - TOLD_KEPT_MS)),
    acts,
    requestSync,
    sendSync,
    // The schedule row's run: the coalesced push goes now.
    flushPush: () => sync().flush(),
    // The inbox every writer appends to, seen by lane C: a reaction fact becomes the owner's feedback on the message it names.
    observed(inbox: InboxPort): InboxPort {
      return { ...inbox, append(input) {
        const result = inbox.append(input);
        host.log?.(ingressSpan(input, result, host.now()));
        // New body data makes the app's health and Form views stale.
        if (result.state === 'inserted' && input.body.kind === 'health_landed') host.ctx.waitUntil(requestSync(['health', 'form']).catch(() => undefined));
        if (result.state === 'inserted' && input.body.kind === 'reaction') {
          const body = input.body;
          told().recordOwner({ id: `fact:${input.dedupe_key}`, at: input.occurred_at, surface: body.surface, kind: 'reaction',
            text: body.removed ? 'took back their reaction' : body.emoji, refersTo: { providerId: body.target_id } });
        }
        return result;
      } };
    },
    // The alarm pass: a coalesced silent push that is due goes now; told rows and answered questions past their keep go.
    async tick(): Promise<number | null> {
      const live = sync();
      const due = live.pendingDueAt();
      if (due !== null && due <= host.now()) await live.flush();
      else if (due !== null) await host.schedulePush(due);
      if (tableExists(sql, 'told_today')) told().prune(host.now());
      if (tableExists(sql, 'owner_questions')) ownerQuestions(sql).prune(host.now());
      return live.pendingDueAt();
    },
    webSocketMessage: (ws: WebSocket, message: string | ArrayBuffer) => sync().message(ws, message),
    webSocketClose: (ws: WebSocket, code: number) => sync().close(ws, code),
    // The app routes OwnerDO's appRoute hands over after it authenticated the session. Null when the path is not one of these.
    async route(request: Request, path: string): Promise<Response | null> {
      if (!OUTPUT_APP_PATHS.includes(path)) return screenRoute({ ...host.screens, told, kv, wakeLoop: host.wakeLoop, now: host.now, firstReport: () => firstReport(sql) }, request, path);
      if (path === APP_SOCKET_PATH) {
        if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return answer({ error: 'upgrade_required' }, 426);
        return limited('sync_connect') ?? sync().connect(request.headers.get(APP_CONTRACT_HEADER));
      }
      if (path === APP_SYNC_HANDSHAKE_PATH) return request.method === 'GET' ? answer(appSyncHandshake(request.headers.get(APP_CONTRACT_HEADER), host.now())) : answer({ error: 'method' }, 405);
      if (path === APP_ACTIVITY_PATH) {
        if (request.method !== 'GET') return answer({ error: 'method' }, 405);
        const cursor = new URL(request.url).searchParams.get('cursor') ?? undefined;
        try { return answer(activityPage(told().since(host.now() - TOLD_KEPT_MS), host.now(), cursor)); } catch { return answer({ error: 'invalid_request' }, 400); }
      }
      if (request.method !== 'POST') return answer({ error: 'method' }, 405);
      if (path === APP_ACTIVITY_UNDO_PATH) {
        const refused = limited('activity_undo'); if (refused) return refused;
        const parsed = appActivityUndoRequestV1Schema.safeParse(await body(request));
        if (!parsed.success) return answer({ error: 'invalid_request' }, 400);
        const row = told().since(host.now() - TOLD_KEPT_MS).find(entry => entry.undoRef === parsed.data.token && entry.kind === 'did');
        if (!row) return answer({ state: 'not_found' });
        if (row.undoUntil === null || row.undoUntil <= host.now()) return answer({ state: 'expired' });
        // The undo itself is the brain's: the request is told, and the loop runs with it. Its outcome is not known yet.
        told().recordOwner(undoEntry({ id: parsed.data.request_id, at: host.now(), surface: 'app', toldId: row.id }));
        host.wakeLoop();
        return answer({ state: 'unknown' });
      }
      if (path === APP_CARD_ANSWER_PATH) {
        const refused = limited('card_action'); if (refused) return refused;
        const parsed = appQuestionAnswerRequestV1Schema.safeParse(await body(request));
        if (!parsed.success) return answer({ error: 'invalid_request' }, 400);
        const given = 'option_id' in parsed.data.answer ? { optionId: parsed.data.answer.option_id } : { text: parsed.data.answer.text };
        const state = await answerQuestion({ questions: ownerQuestions(sql), told: told(), transaction: work => host.ctx.storage.transactionSync(work),
          resume: async () => { host.wakeLoop(); } }, { id: parsed.data.question_id, answer: given, at: host.now(), surface: 'app' });
        return answer({ state });
      }
      const refused = limited('card_action'); if (refused) return refused;
      const parsed = appCardReplyRequestV1Schema.safeParse(await body(request));
      if (!parsed.success) return answer({ error: 'invalid_request' }, 400);
      const target = parsed.data.card.kind === 'question' ? `question:${parsed.data.card.id}` : `${parsed.data.card.kind}:${parsed.data.card.id}`;
      const known = told().since(host.now() - TOLD_KEPT_MS).some(entry => entry.id === target);
      told().recordOwner({ id: `card-reply:${parsed.data.request_id}`, at: host.now(), surface: 'app', kind: 'reply', text: parsed.data.text, ...(known ? { refersTo: { toldId: target } } : {}) });
      host.wakeLoop();
      return answer({ state: 'accepted' });
    },
    // The forget purge's stores for lane C's tables, present only once a table exists, so an owner whose tables were never made is untouched.
    forgetStores(): readonly Readonly<{ name: string; run(texts: readonly string[]): Promise<number> }>[] {
      return [
        ...(tableExists(sql, 'told_today') ? [{ name: 'told_today', run: async (texts: readonly string[]) => { toldToday(sql).forget(texts); return 0; } }] : []),
        ...(tableExists(sql, 'first_report') ? [{ name: 'first_report', run: async (texts: readonly string[]) => firstReport(sql).forget(texts) }] : []),
        ...(tableExists(sql, 'owner_questions') ? [{ name: 'owner_questions', run: async (texts: readonly string[]) => { ownerQuestions(sql).forget(texts); return 0; } }] : []),
      ];
    },
  };
};
export type OwnerOutput = ReturnType<typeof ownerOutput>;

const tableExists = (sql: SqlStorage, name: string): boolean =>
  sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", name).one().n > 0;

// The loop's PhoneSyncPort (tasks/loop-ports.ts) over the live sync: the brain's ask goes to the open app or a silent push,
// at most PHONE_SYNC_PER_HOUR an hour. sent is true when it went or is queued for the next push window.
export const loopPhoneSync = (output: Pick<OwnerOutput, 'sendSync'>, kv: Parameters<typeof phoneSyncPort>[1], now: () => number) => {
  const port = phoneSyncPort(output, kv, now);
  return {
    async request(input: Readonly<{ kinds: readonly ('health' | 'device' | 'location' | 'screen_time')[]; reason: string; runId: string }>): Promise<Readonly<{ sent: boolean }>> {
      if (!input.kinds.length) return { sent: false };
      // Health here asks the phone for its readings (the health_ingest pull), not the app's re-read of its health screen.
      const { route } = await port.request([...new Set(input.kinds.map(kind => kind === 'health' ? 'health_ingest' as const : kind))]);
      return { sent: route === 'socket' || route === 'push' || route === 'coalesced' };
    },
  };
};
