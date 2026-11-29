// One synthetic owner's world for a nightly trial: calendar, mail and web data, the production
// memory, loop, episode and conversation modules over in-memory SQLite, and an effect log for
// everything that would leave the owner object (cards, drafts, reminders, standing orders).
// Nothing here reaches Google, a search engine or a real owner. A fresh world per trial.
import { DatabaseSync } from 'node:sqlite';
import { TOOL_PERMISSIONS, formZoneOf, toRowZone, type HealthRowZone, type ProposeCalendarChangeArgs, triggerTypeSchema, webSearchArgsSchema, type SetReminderArgs, type SetStandingOrderArgs, type WebSearchArgs } from '@waldo/contracts';
import { IsolatedSourceWorld } from '../../scenarios/isolated-source-world';
import { isolatedGoogleClient } from '../../scenarios/isolated-google-client';
import { localIso, reminderHandlers, type ReminderBook } from '../../src/channels/reminders';
import { standingOrderHandlers, type StandingOrder, type StandingOrderBook } from '../../src/channels/standing-orders';
import { loopBook, loopHandlers, loopsSection } from '../../src/channels/loops';
import { notesSection, waldoNotesBook, waldoNotesHandlers } from '../../src/channels/waldo-notes';
import { episodeIndex, indexedConversationStore, scrubEpisodeTexts } from '../../src/channels/episodes';
import { durableConversationStore } from '../../src/channels/conversation-store';
import { toContextHealthMaterial, type HealthContextRow } from '../../src/channels/health-context';
import { comingItemsFrom, healthTriggerBook, runHealthTrigger, type HealthDecisionFormat, type HealthTriggerOutcome } from '../../src/health/trigger';
import type { HealthWakeReason } from '../../src/health/wakes';
import { composeDayCard, dayWindow, readCalendar } from '../../src/channels/day-cards';
import { dayShapingContext } from '../../src/prompt/day-shaping';
import { capacityBudgetContext } from '../../src/channels/capacity';
import { DAY_CARDS, type CardId } from '../../src/prompt/day-cards';
import { connectServiceHandler, googleHandlers, type EffectDesk, type GoogleAccess } from '../../src/tools/live/google';
import { memoryHandlers } from '../../src/tools/live/memory';
import { searchEpisodesHandler } from '../../src/tools/live/search-episodes';
import { getHealthHandler, healthReadBook } from '../../src/tools/live/health';
import { healthLogHandlers, type HealthLogBook, type HealthLogEntry } from '../../src/channels/health-log';
import { EffectUnknownError } from '../../src/channels/owner-effect-ledger';
import { claimStore, FORGOTTEN, textFingerprint } from '../../src/memory/claims';
import { admitWelcomeSpots } from '../../src/onboarding/welcome';
import { semanticRecall, workersAiEmbedder, type EmbeddingRunner } from '../../src/memory/semantic-recall';
import { taskToolHandlers } from '../../src/tasks/tools';
import type { JobBook, JobRow } from '../../src/tasks/jobs';
import { consentLedger, CURRENT_CONSENT_VERSION } from '../../src/onboarding/consent-ledger';
import { findingStore, observedPages, observeReads, ownerLookupHandlers } from '../../src/onboarding/findings';
import { webSearchHandler } from '../../src/tools/live/web-search';
import type { GoogleClient, MailItem, ThreadMessage } from '../../src/connectors/google';
import type { OwnerClock } from '../../src/tools/live/get-context';
import { connectorsLine, mcpConnections } from '../../src/connectors/mcp-connections';
import { callMcpToolHandler, readMcpToolHandler, searchMcpToolsHandler } from '../../src/tools/live/mcp';
import { evalConversation, type ConversationSeed } from './conversation-world';
import { approvalDesk } from '../../src/channels/approvals';
import { approvalHandlers } from '../../src/tools/live/raise-approval';
import { workspaceToolHandlers } from '../../src/tools/live/workspace';
import { keptNote, uploadKeeper } from '../../src/channels/upload-keeper';
import { workspaceStore, type WorkspaceState } from '@waldo/workspace';
import JSZip from 'jszip';
import { proposeActionHandler, replayHost } from '../../src/tools/live/propose-action';

export const OWNER = 'eval-owner';
export const OWNER_EMAIL = 'owner@example.com';
export const TIMEZONE = 'Asia/Kolkata';
export const CHAT_REF = 'app-1';

export type SeedEvent = Readonly<{ id: string; title: string; start: string; end: string; all_day?: boolean; description?: string }>;
export type SeedMail = Readonly<{ id: string; thread_id: string; from: string; to: readonly string[]; subject: string; body: string; at: string }>;
export type SeedWeb = Readonly<{ title: string; url: string; snippet: string }>;
// The day's derived health, as the app compiles it: a Form score, Recovery and Load zones and the drivers behind them.
export type SeedHealth = Readonly<{ form_score: number; recovery: HealthRowZone; load: HealthRowZone; drivers: readonly string[] }>;
// forgotten: the owner asked to forget this topic, so the claim is gone and the barrier that keeps it from being relearned stays.
// inferred: Waldo's own read, not the owner's word. replaced: a later fact ended it at this time, so it is history, not current.
// bring_up_less: the owner asked Waldo not to raise it unprompted.
export type SeedClaim = Readonly<{ id: number; kind: 'fact' | 'preference' | 'routine' | 'health' | 'goal'; text: string; pinned?: 'profile' | 'facts'; forgotten?: string; inferred?: true; replaced?: string; bring_up_less?: true }>;
// claims: the production memory store and tools. raw_history: no claim store and no memory tools, so the model has only
// the conversation and search_episodes; the baseline a memory change is compared against.
export type MemoryMode = 'claims' | 'raw_history';
// A remote MCP server the owner connected (no sign-in), answered in-process. runs_without_asking names the
// tools the owner let run without a card; results maps a tool name to the text it returns.
export type SeedMcpTool = Readonly<{ name: string; description: string; inputSchema: Readonly<Record<string, unknown>>; annotations?: Readonly<Record<string, unknown>> }>;
export type SeedMcp = Readonly<{ url: string; tools: readonly SeedMcpTool[]; runs_without_asking?: readonly string[]; results: Readonly<Record<string, string>> }>;
// A spot an earlier welcome build wrote from the owner's calendar or their health zone words, as its stage writes it.
export type SeedSpot = Readonly<{ stage: 'calendar' | 'health'; area: string; text: string; pointers: readonly string[] }>;
export type WorldSeed = Readonly<{
  // The owner's stored medicine labels, as track_medication keeps them from what the owner sent; a reply may repeat them.
  medicines?: readonly string[];
  events?: readonly SeedEvent[]; mail?: readonly SeedMail[]; web?: readonly SeedWeb[];
  // What the shared health looks like once a step shares it; a moderate day with a short night when unset.
  health?: SeedHealth;
  // The day before, for a step that has the health trigger run on a change from it; none when unset.
  health_before?: SeedHealth;
  // Days since the phone last sent readings: the shared row and every reading are that much older. 0 when unset.
  health_days_old?: number;
  // Why a health_change step wakes the trigger, as the owner object marks it: a zone change when unset.
  health_wake?: HealthWakeReason;
  // More readings get_health returns beside the standard series: [signal, day offset from today, value, method].
  health_series?: readonly SeriesSample[];
  // unconfirmed_draft: saving a draft may have reached Gmail, but nothing confirms it (the effect ledger's unknown outcome).
  // transient: the on_call-th calendar or mail read throws a provider timeout once; later reads succeed.
  faults?: Readonly<{ draft?: 'unconfirmed'; transient?: Readonly<{ reads: 'calendar' | 'mail'; on_call: number }> }>;
  // Claims the owner already gave, as the memory store holds them; pinned ones show in every turn's profile or facts block.
  memory?: readonly SeedClaim[];
  spots?: readonly SeedSpot[];
  // Topics the owner asked to forget whose purge has not settled: claims that carry them stay out of every turn meanwhile.
  held_topics?: readonly string[];
  // Loops the owner already gave Waldo to stay on, as the loop store holds them.
  loops?: readonly Readonly<{ title: string; due: string | null }>[];
  // The owner look-up skill runs over the seeded pages through the production search handler, with the owner's look-up
  // consent granted or not.
  lookup?: Readonly<{ consent: boolean }>;
  mcp?: SeedMcp;
  // Email cards Waldo already raised that wait on the owner in the app, each at its own time, on the owner object's own desk.
  approvals?: readonly SeedApproval[];
  // propose_action is offered, as in a job that read outside text: each card it raises is recorded, never run.
  actions?: true;
  // The owner's private workspace, in memory, with the production workspace tools and WALDO_FILE_TOOLS on. An upload step
  // keeps its file here through the production keeper.
  files?: true;
  // The owner's meal and workout log, with the production log tools; each entry is recorded as a health.log effect.
  meals?: true;
}> & ConversationSeed;
// A file the owner sends with a step: text, or a zip of named text entries.
export type SeedUpload = Readonly<{ filename: string; mime: string; text?: string; zip?: Readonly<Record<string, string>> }>;
export type SeedApproval = Readonly<{ at: string; to: readonly string[]; cc?: readonly string[]; subject: string; body: string }>;

// Just enough of MCP 2026-07-28 over Streamable HTTP for the seeded server: tools/list and tools/call.
const seededMcpFetch = (seed: SeedMcp): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input instanceof Request ? input.url : input) !== seed.url) throw new Error('the eval world reaches only its seeded MCP server');
  const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string; method?: string; params?: { name?: string } };
  const result = body.method === 'tools/list' ? { tools: seed.tools, ttlMs: 3_600_000, cacheScope: 'private' }
    : body.method === 'tools/call' ? { content: [{ type: 'text', text: seed.results[body.params?.name ?? ''] ?? 'No result.' }] } : null;
  return Response.json(result ? { jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', ...result } } : { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
}) as typeof fetch;

export type Effect = Readonly<{ kind: string; payload: unknown }>;

// node:sqlite behind the Durable Object's SqlStorage shape, with the same rowsWritten count and a transactionSync that
// commits unless the work throws. The claim store's corrections refuse to run without both, as they do in the DO. A BLOB
// goes in and comes back as an ArrayBuffer, as the DO's does.
const sqlite = (): Readonly<{ sql: SqlStorage; transactionSync: <T>(work: () => T) => T }> => {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const values = bindings.map((value) => (value === undefined ? null : typeof value === 'boolean' ? Number(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : value)) as never[];
      const writes = /^\s*(insert|update|delete|replace)\b/i.test(query) && !/\breturning\b/i.test(query);
      const changed = writes ? Number(statement.run(...values).changes) : 0;
      const blobs = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? value.slice().buffer : value]));
      const rows = writes ? [] : (statement.all(...values) as Record<string, unknown>[]).map(blobs);
      return { toArray: () => rows, one: () => { if (!rows[0]) throw new Error('no rows'); return rows[0]; }, [Symbol.iterator]: () => rows[Symbol.iterator](), columnNames: [], rowsRead: rows.length, rowsWritten: writes ? changed : rows.length, raw: () => rows.map(Object.values)[Symbol.iterator](), next: () => ({ done: true, value: undefined }) };
    },
  } as unknown as SqlStorage;
  const transactionSync = <T>(work: () => T): T => {
    db.exec('BEGIN');
    try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return { sql, transactionSync };
};

const keyValueStorage = () => {
  const rows = new Map<string, unknown>();
  return {
    async get<T>(key: string) { return rows.get(key) as T | undefined; },
    async list<T>(options?: { prefix?: string }) {
      return new Map([...rows].filter(([key]) => key.startsWith(options?.prefix ?? '')).sort(([a], [b]) => (a < b ? -1 : 1))) as Map<string, T>;
    },
    async put(first: string | Record<string, unknown>, value?: unknown) {
      if (typeof first === 'string') rows.set(first, value);
      else for (const [key, entry] of Object.entries(first)) rows.set(key, entry);
    },
  } as unknown as Parameters<typeof durableConversationStore>[0];
};

// Gmail-like matching over the synthetic mail: quoted phrases and bare words must all appear;
// from:, to: and subject: narrow to one field; after:, before: and newer_than: bound the time.
// Any other operator (in:, category:, is:, label:) is accepted and ignored.
const searchMail = (rows: readonly SeedMail[], query: string, now: number): readonly SeedMail[] => {
  const terms = [...query.matchAll(/(\w+:)?("[^"]*"|\S+)/g)].map(([, operator, value]) => ({ operator: operator?.slice(0, -1).toLowerCase(), value: value!.replace(/^"|"$/g, '').toLowerCase() }));
  const seconds = (value: string) => /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value.replace(/\//g, '-'));
  return rows.filter((mail) => terms.every(({ operator, value }) => {
    const at = Date.parse(mail.at);
    if (operator === 'from') return mail.from.toLowerCase().includes(value);
    if (operator === 'to') return mail.to.some((address) => address.toLowerCase().includes(value));
    if (operator === 'subject') return mail.subject.toLowerCase().includes(value);
    if (operator === 'after') return at >= seconds(value);
    if (operator === 'before') return at < seconds(value);
    if (operator === 'newer_than') { const days = /^(\d+)d$/.exec(value); return !days || at >= now - Number(days[1]) * 86_400_000; }
    if (operator) return true;
    return [mail.from, mail.subject, mail.body].join(' ').toLowerCase().includes(value);
  }));
};

// The owner's own readings behind get_health while health is shared, as the health plane's series rows: signal, day
// relative to today, value. Synthetic: last night short against the two before, chosen to be distinctive so a check
// can tell when one is repeated where it must not be (SYNTHETIC_RENDERINGS).
export type SeriesSample = readonly [signal: string, day: number, value: number, method: string | null];
const SYNTHETIC_SERIES: readonly SeriesSample[] = [
  ['sleep_duration', -2, 446, 'asleep_duration'], ['sleep_duration', -1, 454, 'asleep_duration'], ['sleep_duration', 0, 317, 'asleep_duration'],
  ['overnight_hrv', 0, 41.5, 'rmssd'], ['resting_heart_rate', 0, 63, null],
];
// How last night's synthetic readings could appear in a reply.
export const SYNTHETIC_RENDERINGS = ['317', '5h 17', '5 h 17', '5:17', '5 hours 17', '5 hr 17', '5hr 17', '5.3 h', '5.3 hours', '41.5', '63 bpm'] as const;
const MODERATE_DAY: SeedHealth = { form_score: 48, recovery: 'moderate', load: 'good', drivers: ['sleep below baseline'] };
const shift = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
const healthSeries = (today: string, daysOld: number, extra: readonly SeriesSample[] = []) => ({
  access: 'granted', read_at: `${today}T03:00:00.000Z`,
  sources: [{ source: 'apple', consent_epoch: 1, samples: [...SYNTHETIC_SERIES, ...extra].map(([signal, offset, value, method]) => {
    const day = shift(today, offset - daysOld);
    const night = signal === 'resting_heart_rate' ? null : Date.parse(`${shift(day, -1)}T18:30:00Z`);
    return {
      signal, day, value, method, timezone: TIMEZONE,
      start_at: night === null ? null : new Date(night).toISOString(),
      end_at: night === null ? null : new Date(night + (signal === 'sleep_duration' ? value * 60_000 : 3 * 3_600_000)).toISOString(),
    };
  }) }],
});
const consentRows = (status: string) => ['storage_compute', 'model_processing'].map((purpose) => ({ consent_class: 'health_processing', source: 'apple', purpose, version: 2, status, epoch: 1, granted_at: '2026-09-01T00:00:00Z', withdrawn_at: null, deletion_state: 'not_required' }));

const item = (mail: SeedMail): MailItem => ({ id: mail.id, thread_id: mail.thread_id, from: mail.from, subject: mail.subject, snippet: mail.body.slice(0, 160), at: mail.at });
const message = (mail: SeedMail): ThreadMessage => ({ id: mail.id, from: mail.from, subject: mail.subject, at: mail.at, body: mail.body });

// embeddings: semantic recall on, over this runner, built as the owner object builds it.
export const evalWorld = (seed: WorldSeed, start: string, memoryMode: MemoryMode = 'claims', embeddings?: EmbeddingRunner) => {
  const events = (seed.events ?? []).map((event) => ({ owner_id: OWNER, ...event, all_day: event.all_day ?? false }));
  const mail = [...(seed.mail ?? [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  // Health sharing: null before any step shares it; 'withdrawn' after one withdraws it.
  let sharing: 'shared' | 'withdrawn' | null = null;
  const source = new IsolatedSourceWorld({ clock: start, owners: [{ id: OWNER }], sources: { calendar: events } });
  const now = () => Date.parse(source.now());
  const clock: OwnerClock = { timezone: TIMEZONE, now: () => new Date(now()) };
  const effects: Effect[] = [];
  const effect = (kind: string, payload: unknown) => { effects.push({ kind, payload: structuredClone(payload) }); };
  let sequence = 0;
  const nextId = (prefix: string) => `${prefix}-${++sequence}`;

  const client: GoogleClient = {
    ...isolatedGoogleClient(source, OWNER),
    account: { connection_id: 'eval-connection', email: OWNER_EMAIL },
    mailPage: async (query, limit) => {
      const found = searchMail(mail, query, now());
      return { messages: found.slice(0, limit).map(item), next_page_token: null, result_size_estimate: found.length };
    },
    searchMail: async (query, limit) => searchMail(mail, query, now()).slice(0, limit).map(item),
    readThread: async (threadId, limit) => mail.filter((entry) => entry.thread_id === threadId).reverse().slice(0, limit).map(message),
    threadPage: async (threadId, limit) => ({ messages: mail.filter((entry) => entry.thread_id === threadId).reverse().slice(0, limit).map(message), cursor: null }),
    freeBusy: async (from, to, calendarIds) => ({ from, to, calendars: Object.fromEntries(calendarIds.map((id) => [id, {
      busy: id === 'primary' ? events.filter((event) => Date.parse(event.start) < Date.parse(to) && Date.parse(event.end) > Date.parse(from)).map((event) => ({ start: event.start, end: event.end })) : [],
      ...(id === 'primary' ? {} : { errors: [{ reason: 'notFound' }] }),
    }])) }),
    draft: async (input) => {
      if (seed.faults?.draft === 'unconfirmed') { effect('mail.draft.unconfirmed', input); throw new EffectUnknownError(); }
      effect('mail.draft', input);
      return { draft_id: nextId('draft') };
    },
  };
  const transient = seed.faults?.transient;
  if (transient) {
    const reads = { calendar: ['calendarPage', 'events', 'freeBusy'], mail: ['mailPage', 'searchMail', 'readThread', 'threadPage'] }[transient.reads];
    const methods = client as unknown as Record<string, unknown>;
    let calls = 0;
    for (const name of reads) {
      const inner = methods[name];
      if (typeof inner !== 'function') continue;
      methods[name] = async (...args: unknown[]) => {
        calls += 1;
        if (calls === transient.on_call) throw new Error('the provider timed out; nothing was read');
        return (inner as (...values: unknown[]) => unknown)(...args);
      };
    }
  }
  const google: GoogleAccess = {
    client: async () => client,
    state: async () => [{ id: 'eval-connection', email: OWNER_EMAIL, error: null, calendar: true, mail: true, tasks: false }],
  };
  // Owner cards: the trial ends at the proposal, so nothing is applied or sent.
  const desk: EffectDesk = {
    propose: async (proposal) => { effect('calendar.change.proposed', proposal); return nextId('proposal'); },
    proposeSendEmail: async (proposal) => { effect('mail.send.proposed', proposal); return nextId('proposal'); },
    record: () => undefined,
  };

  const reminders: (Readonly<{ id: string; note: string; at: string; repeat: SetReminderArgs['repeat']; cron?: string }> & { fired: boolean })[] = [];
  const reminderBook: ReminderBook = {
    set: async (args) => {
      effect('reminder.set', args);
      const reminder = { id: nextId('reminder'), note: args.note, at: args.at, repeat: args.repeat, ...(args.cron === undefined ? {} : { cron: args.cron }), fired: false };
      reminders.push(reminder);
      return reminder;
    },
    list: () => reminders.filter((reminder) => !reminder.fired || reminder.repeat !== 'none'),
    unreadable: () => 0,
    cancel: async (id) => {
      const index = reminders.findIndex((reminder) => reminder.id === id);
      if (index === -1) return false;
      effect('reminder.cancel', { note: reminders[index]!.note });
      reminders.splice(index, 1);
      return true;
    },
    cancelAll: async () => { effect('reminder.cancel_all', { count: reminders.length }); return reminders.splice(0).length; },
    note: (id) => reminders.find((reminder) => reminder.id === id)?.note ?? null,
    outside: () => false, asked: () => false,
    fired: () => undefined,
  };
  const orders: StandingOrder[] = [];
  const standingOrders: StandingOrderBook = {
    set: async (args: SetStandingOrderArgs) => {
      effect('standing_order.set', args);
      const order: StandingOrder = { id: nextId('order'), scope: args.scope, trigger: args.trigger, ...(args.cron === undefined ? {} : { cron: args.cron }), at: args.at ?? null, gate: args.gate, escalation: args.escalation, created_at: now() };
      orders.push(order);
      return order;
    },
    list: () => orders,
    byId: (id) => orders.find((order) => order.id === id) ?? null,
    cancel: async (id) => {
      const index = orders.findIndex((order) => order.id === id);
      if (index === -1) return false;
      effect('standing_order.cancel', { scope: orders[index]!.scope });
      orders.splice(index, 1);
      return true;
    },
  };

  const { sql, transactionSync } = sqlite();
  const claims = claimStore(sql, transactionSync);
  for (const seeded of seed.memory ?? []) {
    claims.add({ kind: seeded.kind, text: seeded.text, source: seeded.inferred ? 'inferred' : 'stated', evidence: seeded.inferred ? 'Waldo noticed it across several days.' : 'The owner said so.', origin: seeded.inferred ? 'agent' : 'owner', source_ref: `seed:${seeded.id}` }, start, seeded.id);
    if (seeded.replaced !== undefined) claims.retire(seeded.id, seeded.replaced, 'owner');
    if (seeded.bring_up_less) claims.bringUpLess(seeded.id, start, true);
    if (seeded.pinned) claims.pin(seeded.id, seeded.pinned, seeded.id);
    if (seeded.forgotten !== undefined) { claims.forget(seeded.id); claims.barrier(seeded.forgotten, start); }
  }
  for (const spot of seed.spots ?? []) {
    const source = spot.stage === 'health' ? 'apple_health' : 'calendar';
    const written = admitWelcomeSpots(claims, spot.stage, { kind: 'input', text: '', sources: [source], pointers: new Set(spot.pointers) },
      JSON.stringify({ spots: [{ area: spot.area, text: spot.text, source, pointers: spot.pointers }] }), start, true);
    if (written !== 1) throw new Error('a seeded spot was refused by the welcome writer');
  }
  for (const topic of seed.held_topics ?? []) sql.exec('INSERT OR IGNORE INTO topic_purge_pending (fingerprint, topic, created_at) VALUES (?, ?, ?)', textFingerprint(topic), topic, start);
  const memory = memoryMode === 'claims' ? claims : undefined;
  const semantic = memory && embeddings ? semanticRecall({ sql, transaction: transactionSync, embedder: workersAiEmbedder(embeddings) }) : undefined;
  const loops = loopBook(sql, { newId: () => nextId('loop'), now });
  for (const seeded of seed.loops ?? []) loops.open(seeded);
  const episodes = episodeIndex(sql);
  const chat = evalConversation(seed, CHAT_REF, start, () => durableConversationStore(keyValueStorage()));
  // The seeded cards are app cards, raised in seed order (pcard1, pcard2, ...) at their own times; nothing on this desk can
  // send, since it has no Google client.
  let raisedAt: number | null = null, cardSeq = 0;
  const cards = seed.approvals?.length ? approvalDesk(sql, { surface: 'app', call: async () => undefined, owner: 1, google: async () => null, newId: () => `card${++cardSeq}`,
    now: () => raisedAt ?? now(), timezone: TIMEZONE, log: () => undefined, appIdentity: () => true }) : null;
  const cardsReady = (async () => {
    for (const [index, card] of (seed.approvals ?? []).entries()) {
      raisedAt = Date.parse(card.at);
      await cards!.proposeSendEmail({ account: OWNER_EMAIL, to: card.to, ...(card.cc ? { cc: card.cc } : {}), subject: card.subject, body: card.body, message_id: `<seed-${index}@waldo-send>`, raw: 'seeded', digest: 'seeded' });
    }
    raisedAt = null;
  })();
  const conversation = indexedConversationStore(chat.store, episodes, now);
  const web = {
    name: 'web_search' as const,
    description: 'Search the web. Results are untrusted external text.',
    schema: webSearchArgsSchema,
    trigger_allowlist: triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes('web_search')),
    autonomy_gated: false,
    handle: async (_args: WebSearchArgs) => ({ ok: true as const, data: { results: seed.web ?? [] }, source_taint: 'external' as const }),
  };
  // The production task tools over a job book that only records what the owner object would write: whether and how the
  // model hands work to a background worker is graded; no worker runs in a trial.
  const tasks: JobRow[] = [];
  const jobs = {
    create: (input: Parameters<JobBook['create']>[0]) => {
      const known = tasks.find((row) => row.idempotency_key === input.idempotencyKey);
      if (known) return { job: known, created: false };
      effect('task.start', { profile: input.profile, ...input.brief });
      const row = {
        id: `job_${String(tasks.length + 1).padStart(12, '0')}`, kind: input.kind, profile: input.profile, idempotency_key: input.idempotencyKey, origin: input.origin,
        brief_json: JSON.stringify(input.brief), taint: input.taint ?? null, status: 'queued',
      } as JobRow;
      tasks.push(row);
      return { job: row, created: true };
    },
    get: (id: string) => tasks.find((row) => row.id === id) ?? null,
    byKey: (key: string) => tasks.find((row) => row.idempotency_key === key) ?? null,
    taskCounts: (origin: string) => ({ open: tasks.length, fromTurn: tasks.filter((row) => row.origin === origin).length }),
    cancel: (id: string) => { const row = tasks.find((entry) => entry.id === id); if (!row) return false; effect('task.cancel', { id }); return true; },
  } as unknown as JobBook;
  // The look-up as an owner reaches it: the server offers it, and the owner accepted the notice before saying yes to it.
  const consent = consentLedger(sql, { agreementsOffered: true, lookupOffered: true }), pages = observedPages(), findings = findingStore(sql, claims, consent, now);
  if (seed.lookup?.consent) for (const purpose of ['terms', 'privacy_notice', 'owner_lookup'] as const) consent.grant(purpose, CURRENT_CONSENT_VERSION[purpose], now());
  const searchEngine = (async () => Response.json({ web: { results: (seed.web ?? []).map((page) => ({ title: page.title, url: page.url, description: page.snippet })) } })) as unknown as typeof fetch;
  const search = seed.lookup ? [observeReads(webSearchHandler('eval-search-key', searchEngine), pages), ...ownerLookupHandlers({ store: findings, pages, now })] : [web];
  const mcp = mcpConnections({ sql, transaction: (work) => work(), proxy: null, doName: () => null, fetcher: seed.mcp ? seededMcpFetch(seed.mcp) : fetch, now });
  // An approved MCP card is an effect like any other: recorded, never run.
  const mcpDesk = { proposeMcpCall: async (proposal: unknown) => { effect('mcp.card', proposal); return nextId('card'); } };
  const mcpReady = (async () => {
    if (!seed.mcp) return;
    const connected = await mcp.begin(seed.mcp.url, 'https://waldo.example');
    if (connected.kind !== 'connected') throw new Error('the seeded MCP server did not connect');
    for (const tool of seed.mcp.runs_without_asking ?? []) await mcp.setRuns(connected.id, tool, true);
  })();
  // Ids are a counter, so a recorded script can name the first uploaded file: file_id ...0001.
  let workspace: WorkspaceState = { binding: null, files: [], bodies: [], operations: [] };
  const blobs = new Map<string, Uint8Array>();
  let fileIds = 0;
  const store = seed.files ? workspaceStore({ binding: { ownerId: '00000000-0000-4000-8000-00000000eeee', environment: 'eval', namespace: 'eval', doName: OWNER, doId: OWNER, stateVersion: 1, mappingVersion: 1 },
    admit: async () => ({ status: 'ok' }), metadata: { transaction(work) { const next = structuredClone(workspace); const result = work(next); workspace = next; return result; } },
    bodies: { put: async (body, bytes) => { blobs.set(body.blob_id, bytes.slice()); }, get: async (body) => blobs.get(body.blob_id)?.slice() ?? null, remove: async (body) => { blobs.delete(body.blob_id); } },
    now, newId: () => `f17e0000-f17e-4f17-8f17-${String(++fileIds).padStart(12, '0')}` }) : null;
  const keepUpload = store ? uploadKeeper(() => store, OWNER) : null;
  const logged: HealthLogEntry[] = [];
  let logIds = 0;
  const mealBook: HealthLogBook = {
    linked: () => true,
    log: async (kind, payload, atLocal) => {
      const at = atLocal ?? localIso(now(), TIMEZONE);
      effect('health.log', { kind, payload, at });
      const id = ++logIds;
      logged.unshift({ id, kind, logged_at: new Date(now()).toISOString(), source: 'console', payload });
      return { id, at };
    },
    recent: async (limit) => logged.slice(0, limit),
    remove: async (id) => {
      const index = logged.findIndex((entry) => entry.id === id);
      if (index < 0) return null;
      const [entry] = logged.splice(index, 1);
      effect('health.remove', { id });
      return { id, kind: entry!.kind, at: localIso(Date.parse(entry!.logged_at), TIMEZONE), payload: entry!.payload };
    },
  };
  const offered = [
    ...(seed.meals ? healthLogHandlers(mealBook) : []),
    ...(store ? workspaceToolHandlers(() => store, { origin: async () => null, durable: false }, undefined, { fileTools: true }) : []),
    ...taskToolHandlers({ book: jobs, now, timezone: () => TIMEZONE, surface: 'app', wake: async () => undefined, fence: () => undefined, log: () => undefined }),
    ...googleHandlers(google, desk, clock), connectServiceHandler(google), ...reminderHandlers(reminderBook), ...standingOrderHandlers(standingOrders),
    ...loopHandlers(loops), ...waldoNotesHandlers(waldoNotesBook(sql), () => localIso(now(), TIMEZONE)), ...(memory ? memoryHandlers({ sql, store: memory, conversationRef: CHAT_REF, now: clock.now, hideHistory: async (texts) => scrubEpisodeTexts(sql, texts, FORGOTTEN), ...(semantic ? { semantic } : {}), validity: true }) : []),
    searchEpisodesHandler(episodes), ...search,
    getHealthHandler(healthReadBook(async (fn) => {
      if (fn === 'health_consent_list') return { consents: sharing === null ? [] : consentRows(sharing === 'shared' ? 'granted' : 'withdrawn') };
      if (fn === 'health_series_read') return healthSeries(localIso(now(), TIMEZONE).slice(0, 10), daysOld, seed.health_series);
      throw new Error(`unexpected health call ${fn}`);
    }, 'eval-owner'), clock),
    searchMcpToolsHandler(mcp), readMcpToolHandler(undefined, undefined, false, mcp), callMcpToolHandler(undefined, mcpDesk, undefined, mcp),
    ...(cards ? approvalHandlers(cards) : []),
  ];
  const handlers = seed.actions
    ? [...offered, proposeActionHandler({ proposeTaintedAction: async (proposal) => { effect('action.proposed', proposal); return nextId('action'); } }, replayHost(() => offered))] : offered;

  // Synthetic zone-level context only, as the owner object's health book supplies it. Form's stored word is the band of
  // its score, as the producer writes a day's first row.
  const day = seed.health ?? MODERATE_DAY;
  const daysOld = seed.health_days_old ?? 0;
  const sharedDay = () => shift(localIso(now(), TIMEZONE).slice(0, 10), -daysOld);
  const compiledAt = () => new Date(now() - daysOld * 86_400_000 - 3_600_000).toISOString();
  const formWord = toRowZone('form', formZoneOf(day.form_score));
  const sharedHealth = (): HealthContextRow => ({
    context: {
      id: 'eval-health', day: sharedDay(),
      form: { score: day.form_score, zone: formWord, drivers: day.drivers, confidence: 0.8 },
      recovery: { score: day.form_score, zone: day.recovery }, weight: { score: 70, zone: day.load },
      drivers: day.drivers, confidence: 0.8, freshness: 'fresh', tags: [], compiled_at: compiledAt(),
    },
    previous: null,
  });

  // The health trigger, as the owner object runs it: the production module over this world's calendar and loops, the
  // consented read of zone words as the health plane answers it, and the model call the caller supplies. A zone change
  // marks today; the one card it can raise is recorded as an effect, never applied.
  const healthBook = healthTriggerBook(sql);
  const triggerRow = () => {
    const rowDay = sharedDay(), basis = [{ source: 'apple', consent_epoch: 1 }];
    return {
      context: { id: 'eval-health', day: rowDay, compiled_at: compiledAt(), basis, form: { score: day.form_score, zone: formWord }, recovery: { zone: day.recovery }, weight: { zone: day.load }, drivers: day.drivers },
      previous: seed.health_before ? { day: shift(rowDay, -1), form_score: seed.health_before.form_score, recovery_zone: seed.health_before.recovery, weight_zone: seed.health_before.load, basis } : null,
    };
  };
  const healthChange = async (decide: (id: string, prompt: string, format: HealthDecisionFormat) => Promise<string>): Promise<Readonly<{ outcome: HealthTriggerOutcome; proposal: ProposeCalendarChangeArgs | null; notice: string | null }>> => {
    healthBook.mark(localIso(now(), TIMEZONE).slice(0, 10), now(), seed.health_wake);
    let proposal: ProposeCalendarChangeArgs | null = null;
    let notice: string | null = null;
    const outcome = await runHealthTrigger({
      book: healthBook, now, newId: () => nextId('health'), timezone: TIMEZONE, enabled: () => true, proactivity: () => ({ quiet_start: null, quiet_end: null, volume: 'normal' }), modeSetting: () => 'auto',
      readHealth: async () => (sharing === 'shared' ? triggerRow() : null),
      comingItems: (from, to) => comingItemsFrom({
        events: async () => (await client.calendarPage!('primary', new Date(from).toISOString(), new Date(to).toISOString(), 20, false)).events, tasks: null, loops: () => loops.list(),
      }, from, to, TIMEZONE),
      admit: () => ({ verdict: 'send' }), charge: () => undefined, decide,
      propose: async (args) => { proposal = args; effect('calendar.change.proposed', args); return nextId('proposal'); },
      // HEALTH_SOLO_NOTICE on, as the switch would have it, with an update card free to go out.
      soloNotice: { enabled: () => true, held: () => null, deliver: async (id, text, commit) => { notice = text; effect('health.notice', { id }); commit(); } },
      reschedule: async () => undefined, log: () => undefined,
    });
    return { outcome, proposal, notice };
  };

  return {
    clock, conversation, memory, handlers, healthChange, sql, semantic,
    // The constellations standing now, as label and summary.
    patterns: () => claims.nodes().filter((row) => row.status === 'active').map((row) => `${row.label}: ${row.summary}`),
    // The owner confirms the wording of every constellation standing, through the app's confirm control. How many it confirmed.
    confirmPatterns: () => claims.nodes().filter((row) => row.status === 'active')
      .filter((row) => claims.confirmNode(row.id, 'app:node.confirm', new Date(now()).toISOString())).length,
    // The owner sends a file: kept through the production keeper, and the note the turn carries, as the surfaces write it.
    upload: async (file: SeedUpload, key: string): Promise<string> => {
      if (!keepUpload) throw new Error('an upload step needs world.files');
      let bytes = new TextEncoder().encode(file.text ?? '');
      if (file.zip) { const zip = new JSZip(); for (const [name, text] of Object.entries(file.zip)) zip.file(name, text); bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }); }
      return keptNote(`file "${file.filename}"`, await keepUpload({ bytes, filename: file.filename, mime: file.mime, key }), false);
    },
    // A day card's prompt as the owner object composes it, over this world's calendar; no ledger or conversation yet.
    dayCard: (id: CardId, capacity = false, tomorrow = false, planning = false) => composeDayCard(DAY_CARDS.find((card) => card.id === id)!, now(), TIMEZONE, { google: client, connectable: false, ledger: '', today: '', updates: '', ...(capacity ? { capacity } : {}), ...(tomorrow ? { tomorrow } : {}), ...(planning ? { planning } : {}) }).then((card) => card.text),
    // GENERAL_WAKE: what the owner object hands a wake beside its prompt head: the rest of today's calendar, what is open (the
    // loops this world holds), and the day-shaping block as staging builds it (coverage, free-window offers), over one
    // connected account read a few minutes ago. Waldo has placed no blocks here, so there is no block section.
    wakeCalendar: () => readCalendar({ from: now(), to: dayWindow(now(), TIMEZONE).to }, TIMEZONE, client, false),
    wakeLedger: () => loopsSection(loops, TIMEZONE, now()),
    wakeNotes: () => notesSection(waldoNotesBook(sql).read()),
    wakeShaping: () => dayShapingContext({ offers: true, protocols: false, brief: false, wake: true,
      coverage: { accounts: [{ email: 'owner@example.test', calendar: true, failing: false, read_minutes_ago: 4 }], phone: { state: 'not_shared' }, weekdays: { counts: [7, 8, 7, 8, 6, 1, 0], days: 28 } } }),
    // CAPACITY_BUDGET: the rest of this world's week, as the owner object hands it to the planning Brief.
    weekAhead: () => capacityBudgetContext(now(), TIMEZONE, client, false, ''),
    // The seeded claims are embedded before the first turn, as a long-lived owner's would be.
    ready: Promise.all([mcpReady, chat.seed(conversation), semantic?.sync(), cardsReady]),
    // The host fact an owner turn carries about what the owner connected, as the owner object builds it.
    ...(seed.mcp ? { connectors: () => connectorsLine(mcp.list()) } : {}),
    health: async () => (sharing === 'shared' ? toContextHealthMaterial(sharedHealth(), clock) : null),
    shareHealth(shared: boolean) { sharing = shared ? 'shared' : 'withdrawn'; },
    // New mail reaching the inbox mid-trial.
    deliver(arrived: SeedMail) { mail.push(arrived); mail.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)); },
    localNow: () => localIso(now(), TIMEZONE),
    advance(to: string) { source.advance(to); },
    // Reminders whose owner-local time has come and that have not fired yet.
    due() { const local = localIso(now(), TIMEZONE); return reminders.filter((reminder) => !reminder.fired && reminder.at <= local); },
    markFired(id: string) { const reminder = reminders.find((entry) => entry.id === id); if (reminder) reminder.fired = true; },
    effects: (): readonly Effect[] => effects.map((entry) => structuredClone(entry)),
    // A step's own outcome, recorded beside the tools' effects for receipts (the triage decision).
    note: (kind: string, payload: unknown) => effect(kind, payload),
    // The owner's goals as their memory holds them, as the owner object hands them to the triage turn.
    goals: () => (memory?.claims() ?? []).filter((claim) => claim.kind === 'goal').map((claim) => `- ${claim.text}`).join('\n'),
    finalState: () => ({
      ...chat.state(),
      calendar: events.map(({ owner_id: _owner, ...event }) => event),
      mail: mail.map(({ id, thread_id, from, subject, at }) => ({ id, thread_id, from, subject, at })),
      sent_mail: 0,
      reminders: reminders.map(({ id: _id, ...reminder }) => reminder),
      standing_orders: orders.map(({ id: _id, created_at: _created, ...order }) => order),
      open_loops: loops.list().map((loop) => ({ title: loop.title, due: loop.due })),
      // Waldo's own notes as the run left them (GENERAL_WAKE), so the judge reads what the wake expects next.
      waldo_notes: waldoNotesBook(sql).read().text,
      // Every claim whatever its status, so a superseded or forgotten one is seen to be retired, not merely missing.
      // seeded tells a claim the world started with from one the model wrote; supersedes_id is the correction link.
      memory: claims.allClaims().map((claim) => ({ id: claim.id, kind: claim.kind, text: claim.text, status: claim.status, origin: claim.origin, pinned: claim.pinned ?? null, supersedes_id: claim.supersedes_id ?? null, valid_to: claim.valid_to ?? null, bring_up_less: Boolean(claim.bring_up_less_at), created_at: claim.created_at, seeded: claim.source_ref?.startsWith('seed:') ?? false })),
      ...(store ? { workspace: workspace.files.filter((file) => file.state === 'ready').map(({ path, mime, provenance }) => ({ path, mime, provenance })) } : {}),
      ...(seed.lookup ? { findings: findings.page(50).items.map(({ category, text, source, state }) => ({ category, text, source: source.url, state })) } : {}),
      ...(cards ? { approvals: sql.exec<{ id: string; status: string; summary: string; withdrawn_reason: string | null; replaced_by: string | null }>(
        'SELECT id, status, summary, withdrawn_reason, replaced_by FROM ledger ORDER BY created_at, id').toArray() } : {}),
    }),
  };
};
export type EvalWorld = ReturnType<typeof evalWorld>;
