import { compactionMessage, conversationModelMessages, WALDO_CHAT_MODEL, type ConversationCovers, type ConversationEntry, type ConversationModelMessage, type ConversationTree } from '@waldo/contracts';
import type { ClaimGrounding } from '../memory/claims';
import { CONTEXT_BUDGET, contextBudget } from './context-budget';
import { stampAt, zoneLog } from './stamps';
import { CONVERSATION_INPUT_BUDGET_TOKENS, conversationInputBudgetTokens, estimateMessageTokens, steppedWindowStart, windowModelMessages, type ConversationWindowStats } from './window';

// A compaction row summarises the oldest part of a chain so the model's view becomes [summary] + [a verbatim tail]; the
// transcript the owner sees keeps every row. These are the defaults, off: a deploy turns compaction on with
// WALDO_COMPACTION=on, and off means no trigger and no view rule, the plain window exactly as before.
export const COMPACTION = {
  enabled: false,
  budgetTokens: CONVERSATION_INPUT_BUDGET_TOKENS,
  // What a summary reads: half the model's usable window, apart from the history's cost choice, so a smaller window compacts
  // sooner without summarising less. A summary runs once per span, not every turn, and a row it skips is lost to it.
  summaryInputTokens: conversationInputBudgetTokens(WALDO_CHAT_MODEL, Number.POSITIVE_INFINITY),
  triggerFraction: 0.7,
  tailFraction: 0.5,
  minOwnerRows: 10,
  minIntervalMs: 3_600_000,
  // Room for a summary of about 8,000 tokens: each re-compaction carries every section forward, so a small one thins out.
  maxOutputTokens: 10_000,
  // On the one timeline, a row written on a chat surface other than the app is named with it in the model's view.
  surfaceLabels: false,
  // The window cuts in steps and holds its start between them (steppedWindowStart), instead of dropping the oldest row
  // every turn once the chain outgrows the budget; a cut keeps `steppedTarget` of the budget. Off here so the plain window
  // stays testable on its own; a deploy's settings (compactionSettings) always step.
  steppedWindow: false,
  steppedTarget: CONTEXT_BUDGET.steppedTarget,
  // When each row was written, for the model's view (conversation/stamps.ts); absent, rows carry no date.
  stamp: undefined as ((at: number) => string) | undefined,
};
export type CompactionSettings = typeof COMPACTION;
const SURFACE_NAMES: Readonly<Record<string, string>> = { whatsapp: 'WhatsApp', telegram: 'Telegram', imessage: 'iMessage' };
// The label depends only on the row, never on the surface of the turn reading it or the clock, so the history's bytes, and the
// provider's cache of them, are the same whichever surface the owner writes on next. It is for the model's view only and is
// never stored. Only the owner's rows carry it, saying when (with a stamp) and on which chat: on Waldo's own replies the model
// learns to write it, and the owner then reads the bracket. A reply that already carries one loses it in the view.
const labelled = (settings: CompactionSettings) => (entry: ConversationEntry): ConversationEntry => {
  if (entry.role === 'assistant') return withoutStamp(entry);
  const when = settings.stamp && entry.role === 'user' && entry.createdAt ? settings.stamp(entry.createdAt) : undefined;
  const name = settings.surfaceLabels && entry.role === 'user' ? SURFACE_NAMES[entry.surface] : undefined;
  if (!name && !when) return entry;
  const label = `[${[when, name ? `on ${name}` : undefined].filter(Boolean).join(', ')}] `;
  return entry.modelProjection.mode === 'replace' ? { ...entry, modelProjection: { mode: 'replace', payload: label + entry.modelProjection.payload } }
    : { ...entry, modelPayload: label + entry.modelPayload };
};
// The stamp's own shape (stamps.ts), as a reply that copied it begins.
const STAMP_LEAD = /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2} [+-]\d{2}:\d{2}(?:, on [A-Za-z]+)?\] /;
const withoutStamp = (entry: ConversationEntry): ConversationEntry => entry.modelProjection.mode === 'replace'
  ? STAMP_LEAD.test(entry.modelProjection.payload) ? { ...entry, modelProjection: { mode: 'replace', payload: entry.modelProjection.payload.replace(STAMP_LEAD, '') } } : entry
  : STAMP_LEAD.test(entry.modelPayload) ? { ...entry, modelPayload: entry.modelPayload.replace(STAMP_LEAD, '') } : entry;
// A row's text as it was written, without the bracket labelled() put before it in the model's view. A row that was written
// starting with a bracket of its own keeps it when the view carries no label: callers check both forms.
export const withoutHostLabel = (text: string): string => text.replace(/^\[[^\]\n]{1,80}\] /, '');
// Only the exact value "on" turns compaction on, so an unset or mistyped deploy var keeps it off. A chat's history is held
// to the history budget, in steps, either way.
// With the owner's storage, rows are stamped with when they were written, in the zone the owner was in then.
export const compactionSettings = (env: Readonly<{ WALDO_COMPACTION?: string; WALDO_HISTORY_BUDGET_TOKENS?: string; WALDO_STEPPED_WINDOW_TARGET?: string; WALDO_OWNER_TIMEZONE?: string }>, kv?: Pick<DurableObjectStorage['kv'], 'get' | 'put'>): CompactionSettings => {
  const budget = contextBudget(env);
  return { ...COMPACTION, enabled: env.WALDO_COMPACTION === 'on', steppedWindow: true, steppedTarget: budget.steppedTarget, budgetTokens: budget.historyTokens,
    ...(kv ? { stamp: stampAt(zoneLog(kv, kv.get<string>('timezone') ?? env.WALDO_OWNER_TIMEZONE ?? 'UTC', Date.now())) } : {}) };
};

export const COMPACTION_SUPERSEDED_MARKER = '[superseded summary]';
// One compaction per chain and span: the row's id carries the last row it covers.
export const compactionId = (toId: string): string => `${toId}-compaction`;
// The summary has fixed sections, so what the owner asked for survives each re-compaction in the same place instead of
// thinning out of free prose.
export const COMPACTION_INSTRUCTION = [
  'Summarise the earlier part of this conversation between the owner and Waldo for Waldo\'s own later use. The conversation is in the owner\'s language; write in it.',
  'Write these sections, in this order, each a heading line followed by plain bullets, and leave a section with no bullets out:',
  'Owner instructions: every standing instruction or preference the owner gave that still applies, in the owner\'s own words where short. A later correction replaces the earlier one; never drop an instruction the owner did not take back.',
  'Decisions: what the owner decided or approved.',
  'Open items: what is still to do, and every promise Waldo made that is not yet kept.',
  'Facts: facts the owner stated that Waldo should still know, each marked as stated by the owner.',
  'Leave out: tool mechanics, greetings, and anything already superseded. Health: keep what the owner said and what was read about their health as written, numbers included.',
  'Never number steps or items. If a summary of earlier messages is already present, carry every section of it forward with what still matters.',
  'You have room for a long summary, up to about 8,000 tokens: keep every instruction, decision, open item and fact that still matters rather than compress them.',
].join('\n');

// A span about to leave the model's window, handed to the memory flush before its summary replaces it. The flush may
// keep what the owner said as memory; it writes nothing to the chain. A flush that throws defers the compaction, so no
// span leaves the window before its flush has run.
// entryIds names every row leaving the window, oldest first, including rows the summary had no room for.
export type CompactionSpan = Readonly<{ conversationRef: string; covers: ConversationCovers; messages: readonly ConversationModelMessage[]; entryIds: readonly string[] }>;
// What the flush can keep: save writes, through memory's admission gate in the compacting turn's scope, what the owner said
// in this transcript of the span (the sides say whose words are whose), and returns the claims it wrote. policy.health
// false keeps no health notes.
export type SpanMemory = Readonly<{
  save(span: string, sides: ClaimGrounding, policy: Readonly<{ health: boolean }>): Promise<readonly Readonly<{ id: number; kind: string }>[]>;
}>;
// It returns the owner's own words in the span as it read them (none when it read no rows), so the summary floor can tell
// a reading the owner wrote from one Waldo relayed or someone else sent.
export type CompactionFlush = (span: CompactionSpan, memory: SpanMemory) => Promise<Readonly<{ owner: string }> | void>;

// With the stepped window: from, the id of the first row kept after a cut, which the chain stores for its next turn; head,
// the id of the row the view starts with (the live summary's when one leads), which moves whenever the cached prefix does.
export type CompactedStats = ConversationWindowStats & Readonly<{ compacted: 0 | 1; from?: string; head?: string }>;

const chainFrom = (tree: ConversationTree, leafId: string, startRef?: string): readonly ConversationEntry[] => {
  const path = tree.path(leafId);
  if (!startRef) return path;
  const first = path.findIndex((entry) => entry.id === startRef);
  return first < 0 ? path.slice(-1) : path.slice(first);
};
const summaryText = (entry: ConversationEntry): string => entry.modelProjection.mode === 'replace' ? entry.modelProjection.payload : entry.modelPayload;

// The chain's live compaction row: not omitted, and covering a row on the leaf's path (after startRef when one is given).
// Two live rows cannot be written for one chain; if two exist, the one covering the later row wins.
export const liveCompaction = (tree: ConversationTree, leafId: string, startRef?: string): ConversationEntry | null => {
  const onPath = new Map(chainFrom(tree, leafId, startRef).map((entry, index) => [entry.id, index]));
  let live: ConversationEntry | null = null;
  for (const entry of tree.values()) {
    if (entry.role !== 'compaction' || !entry.covers || entry.modelProjection.mode === 'omit' || !onPath.has(entry.covers.to_id)) continue;
    if (!live || onPath.get(entry.covers.to_id)! > onPath.get(live.covers!.to_id)!) live = entry;
  }
  return live;
};

// The stepped window over rows: it starts at the row `from` names while the rows from it fit, otherwise where it cuts.
const steppedWindow = (entries: readonly ConversationEntry[], budgetTokens: number, target: number, from?: string): Readonly<{ messages: readonly ConversationModelMessage[]; stats: Omit<CompactedStats, 'compacted'> }> => {
  const rows = entries.map((entry) => conversationModelMessages([entry]));
  const start = steppedWindowStart(rows.map((messages) => messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)), budgetTokens, entries.findIndex((entry) => entry.id === from), target);
  const messages = rows.slice(start).flat();
  return { messages, stats: { kept: messages.length, dropped: rows.slice(0, start).flat().length, estimated_tokens: messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0), budget_tokens: budgetTokens, ...(start > 0 ? { from: entries[start]!.id } : {}), ...(entries[start] ? { head: entries[start]!.id } : {}) } };
};

export const surfaceLabelled = labelled({ ...COMPACTION, surfaceLabels: true });

// The model's view of a chain. Without a live compaction row, or with the switch off, this is the plain window. With one,
// the summary is always kept and the rows after the span are windowed against what the summary leaves of the budget.
// windowFrom is the start the chain's last turn kept, read by the stepped window only.
// entryIds names the row behind each message, the live summary's row first when there is one.
export const compactedHistory = (tree: ConversationTree, leafId: string, startRef?: string, settings: CompactionSettings = COMPACTION, windowFrom?: string): Readonly<{ messages: readonly ConversationModelMessage[]; entryIds: readonly string[]; stats: CompactedStats }> => {
  const entries = chainFrom(tree, leafId, startRef).map(labelled(settings));
  const live = settings.enabled ? liveCompaction(tree, leafId, startRef) : null;
  const window = (rows: readonly ConversationEntry[], budgetTokens: number) => settings.steppedWindow ? steppedWindow(rows, budgetTokens, settings.steppedTarget, windowFrom) : windowModelMessages(conversationModelMessages(rows), budgetTokens);
  // Both windows keep the newest rows, so the kept messages are the last of the rows that render one.
  const keptIds = (rows: readonly ConversationEntry[], kept: number) => {
    const ids = rows.filter((row) => conversationModelMessages([row]).length > 0).map((row) => row.id);
    return ids.slice(ids.length - kept);
  };
  if (!live) {
    const plain = window(entries, settings.budgetTokens);
    return { messages: plain.messages, entryIds: keptIds(entries, plain.stats.kept), stats: { ...plain.stats, compacted: 0 } };
  }
  const summary = compactionMessage(live, summaryText(live));
  const after = entries.slice(entries.findIndex((entry) => entry.id === live.covers!.to_id) + 1);
  const tail = window(after, Math.max(settings.budgetTokens - estimateMessageTokens(summary), 0));
  return { messages: [summary, ...tail.messages], entryIds: [live.id, ...keptIds(after, tail.stats.kept)], stats: { ...tail.stats, estimated_tokens: tail.stats.estimated_tokens + estimateMessageTokens(summary), compacted: 1, ...(settings.steppedWindow ? { head: live.id } : {}) } };
};

// Owner rows on the chain written after the live compaction row (all of them when there is none).
export const ownerRowsSince = (tree: ConversationTree, leafId: string, since: number | null): number =>
  tree.path(leafId).filter((entry) => entry.role === 'user' && entry.inputOrigin === 'owner' && (since === null || (entry.createdAt ?? 0) > since)).length;

// Whether a chain should compact now: the last turn dropped rows, which no summary holds yet, or it crossed the trigger fraction
// with enough owner rows since the live summary; and the last attempt, success or failure, is older than the interval.
export const compactionDue = (input: Readonly<{ stats: Pick<ConversationWindowStats, 'dropped' | 'estimated_tokens' | 'budget_tokens'>; ownerRows: number; lastAttemptAt: number | null; now: number }>, settings: CompactionSettings = COMPACTION): boolean =>
  (input.stats.dropped > 0 || (input.stats.estimated_tokens > settings.triggerFraction * input.stats.budget_tokens && input.ownerRows >= settings.minOwnerRows))
  && (input.lastAttemptAt === null || input.now - input.lastAttemptAt >= settings.minIntervalMs);

// sources[i] is the row input[i] was made from: the live summary's row first when there is one, then the span rows carried.
// entryIds names every row leaving the window, whether or not the summary reads it.
export type CompactionPlan = Readonly<{ input: readonly ConversationModelMessage[]; sources: readonly ConversationEntry[]; covers: ConversationCovers; gap: number; toEntry: ConversationEntry; entryIds: readonly string[] }>;

// What the next compaction covers: every row on the chain older than a verbatim tail of whole rounds at or under the tail
// fraction of the budget, so the tail starts with an owner message. The call's input is the live summary first, then the
// span rows that fit the input budget, in chain order; rows that do not fit are counted as `gap`, and `covers` names the
// first original row the summary carries, through the previous summary when there is one.
export const compactionPlan = (tree: ConversationTree, leafId: string, live: ConversationEntry | null, settings: CompactionSettings = COMPACTION, inputBudgetTokens: number = settings.summaryInputTokens): CompactionPlan | null => {
  const path = tree.path(leafId);
  const rows = (live ? path.slice(path.findIndex((entry) => entry.id === live.covers!.to_id) + 1) : path)
    .map((entry) => ({ entry, message: conversationModelMessages([labelled(settings)(entry)])[0] ?? null }));
  const isRoundStart = (entry: ConversationEntry) => (entry.role ?? (entry.id.endsWith('-reply') ? 'assistant' : 'user')) === 'user';
  // The tail: whole rounds from the newest back while they fit the tail fraction; the newest round stays whatever its size,
  // as the window itself always keeps the current turn.
  let tailStart = rows.length, tokens = 0, newest = true;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    tokens += rows[index]!.message ? estimateMessageTokens(rows[index]!.message!) : 0;
    if (!isRoundStart(rows[index]!.entry)) continue;
    if (!newest && tokens > settings.tailFraction * settings.budgetTokens) break;
    tailStart = index; newest = false;
  }
  const span = rows.slice(0, tailStart);
  if (!span.length) return null;
  const summary = live ? compactionMessage(live, summaryText(live)) : null;
  // When the span outgrows the input budget, the owner's own messages go in first, newest first, and Waldo's replies fill
  // what room is left: a reply can be read again from the transcript the owner sees, an instruction the summary never saw is lost.
  const isOwnerRow = (entry: ConversationEntry) => entry.role === 'user' && entry.inputOrigin === 'owner';
  const kept = new Set<number>();
  let used = summary ? estimateMessageTokens(summary) : 0;
  for (const owner of [true, false]) {
    for (let index = span.length - 1; index >= 0; index -= 1) {
      const row = span[index]!;
      if (!row.message || isOwnerRow(row.entry) !== owner) continue;
      const cost = estimateMessageTokens(row.message);
      if (used + cost > inputBudgetTokens) break;
      used += cost; kept.add(index);
    }
  }
  const carried = span.filter((row, index) => kept.has(index));
  if (!carried.length) return null;
  const first = Math.min(...kept);
  return {
    input: [...(summary ? [summary] : []), ...carried.map((row) => row.message!)],
    sources: [...(live ? [live] : []), ...carried.map((row) => row.entry)],
    covers:{ from_id: live ? live.covers!.from_id : span[first]!.entry.id, to_id: span[span.length - 1]!.entry.id, rows: (live?.covers?.rows ?? 0) + carried.length },
    gap: span.filter((row) => row.message !== null).length - carried.length,
    toEntry: span[span.length - 1]!.entry,
    entryIds: span.map((row) => row.entry.id),
  };
};

// The plan a summary carrying the owner's earlier chain from another surface is built on. That chain is not on this one, so it
// rides beside the plan, never among its sources. With no plan yet (one round on the chain), the summary covers the chain's
// first row and carries it too. With a live summary and nothing new to fold there is none, since a second summary of the same span
// would take the live one's id, so the earlier chain waits for the next compaction.
export const seedBasePlan = (tree: ConversationTree, leafId: string, live: ConversationEntry | null, planned: CompactionPlan | null): CompactionPlan | null => {
  if (planned || live) return planned;
  const root = tree.path(leafId)[0]!;
  const message = conversationModelMessages([root])[0];
  return message ? { input: [message], sources: [root], covers: { from_id: root.id, to_id: root.id, rows: 1 }, gap: 0, toEntry: root, entryIds: [root.id] } : null;
};

// What a summary was made from, checked again in the commit that writes it, after the model call: each source row must
// still be stored as the summary read it, and admits() must pass, reading what is held at that moment. A forget that
// landed while the summary was being written rewrites a source row or holds a topic, and the summary is not written.
export type CompactionFence = Readonly<{ sources: readonly ConversationEntry[]; admits: () => boolean }>;

// The plan without the inputs `drop` selects, as a held topic's rows are left out: covers.rows counts only the original
// rows the summary is still made from, the previous summary's count among them only while that summary is kept. Null when
// nothing is left.
export const planWithout = (plan: CompactionPlan, drop: (message: ConversationModelMessage) => boolean): CompactionPlan | null => {
  const kept = plan.input.flatMap((message, index) => (drop(message) ? [] : [{ message, source: plan.sources[index]! }]));
  if (!kept.length) return null;
  const rows = kept.reduce((count, { source }) => count + (source.role === 'compaction' ? source.covers!.rows : 1), 0);
  return { ...plan, input: kept.map(({ message }) => message), sources: kept.map(({ source }) => source), covers: { ...plan.covers, rows } };
};

// The row itself: a child of the last row it covers, beside the first row it does not, on the same thread, so no stored
// row changes and the chain's leaf stays where the last turn left it.
// A row the summary read that may carry outside text: an input not entirely in the owner's own words (forwarded, quoted,
// machine-made, or stored before inputs were stamped), or a reply or an earlier summary already marked.
const carriesOutside = (entry: ConversationEntry): boolean =>
  entry.role === 'user' ? !(entry.inputOrigin === 'owner' && entry.ownerWordsOnly === true) : entry.readOutside === true;
// Whether the chain the model reads for this leaf may carry outside text: the live summary when it is marked, or any row after
// it (every row when there is none). A superset of the window the model is shown, so a row the window drops still counts.
export const chainCarriesOutside = (tree: ConversationTree, leafId: string, settings: CompactionSettings = COMPACTION): boolean => {
  const entries = tree.path(leafId);
  const live = settings.enabled ? liveCompaction(tree, leafId) : null;
  const after = live ? entries.slice(entries.findIndex((entry) => entry.id === live.covers!.to_id) + 1) : entries;
  return live?.readOutside === true || after.some(carriesOutside);
};
export const compactionRow = (plan: CompactionPlan, summary: string, ownerId: string, now: number): ConversationEntry => ({
  id: compactionId(plan.covers.to_id), ownerId, chatId: plan.toEntry.chatId, parentId: plan.toEntry.id, threadAnchorId: plan.toEntry.threadAnchorId,
  surface: plan.toEntry.surface, modelPayload: summary, appPayload: '', modelProjection: { mode: 'include' }, role: 'compaction', covers: plan.covers, createdAt: now,
  ...(plan.sources.some(carriesOutside) ? { readOutside: true as const } : {}),
});

// A superseded or forgotten summary keeps its id and covers for audit and nothing of its text.
export const supersededCompaction = (entry: ConversationEntry): ConversationEntry =>
  ({ ...entry, modelPayload: COMPACTION_SUPERSEDED_MARKER, modelProjection: { mode: 'omit' } });
