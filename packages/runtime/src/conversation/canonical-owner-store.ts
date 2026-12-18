import { conversationModelMessages, type ConversationEntry } from '@waldo/contracts';
import type { ConversationStore, WindowStart } from '../channels/conversation-store';
import type { RunEffectScope } from '../channels/run-effect-scope';
import type { OwnerContextCapability } from '../context-composer/owner-turn';
import { stableJson } from '../context-composer/canonical';
import { redactSecretUrls } from '../channels/egress-guard';
import { COMPACTION, supersededCompaction, type CompactionFence, type CompactionSettings } from './compaction';
import { estimateMessageTokens } from './window';

export type CanonicalHistoryStorage = Pick<DurableObjectStorage, 'get' | 'list' | 'put'> & {
  kv?: Pick<DurableObjectStorage['kv'], 'get' | 'put' | 'list'>;
};
// Rows a turn's read lists at a time, and the most keys one storage get takes.
const PAGE_ROWS = 128, GET_KEYS = 128;
// How many window budgets a turn reads back toward the row a live summary covers. The view shows at most one budget of
// the rows after a summary, and re-compaction is due from 0.7 of one, so rows four budgets deep mean re-compaction has kept
// failing; past that a turn reads the plain window, as with compaction off, instead of a read that grows every turn.
const SUMMARY_TAIL_BUDGETS = 4;
type Witness = Readonly<{ lineage: 'canonical_v1'; principal_ref: string; tenant_ref: string; entry: ConversationEntry }>;
const writesInProgress = new WeakMap<object, Promise<unknown>>();
const serialize = <T>(storage: object, work: () => Promise<T>): Promise<T> => {
  const result = (writesInProgress.get(storage) ?? Promise.resolve()).catch(() => undefined).then(work);
  writesInProgress.set(storage, result);
  return result;
};
const scrub = (entry: ConversationEntry): ConversationEntry => ({ ...entry,
  modelPayload: redactSecretUrls(entry.modelPayload).text, appPayload: redactSecretUrls(entry.appPayload).text,
  modelProjection: entry.modelProjection.mode === 'replace' ? { mode: 'replace', payload: redactSecretUrls(entry.modelProjection.payload).text } : entry.modelProjection,
});

// Canonical history has independent custody. Legacy conv:* rows are neither deleted
// nor reclassified as authenticated owner input; only matching row+witness pairs load.
// The entry-shape checks, named so a skipped row can say which one it failed and nothing else.
export type CanonicalShapeCheck = 'id' | 'chat' | 'surface' | 'payload' | 'parent' | 'anchor' | 'projection' | 'role' | 'input_origin' | 'covers';
export const shapeFault = (entry: ConversationEntry): CanonicalShapeCheck | null => {
  if (!entry.id) return 'id';
  if (!entry.chatId) return 'chat';
  if (!entry.surface) return 'surface';
  if (typeof entry.modelPayload !== 'string' || typeof entry.appPayload !== 'string') return 'payload';
  if (!(entry.parentId === null || typeof entry.parentId === 'string')) return 'parent';
  if (!(entry.threadAnchorId === null || typeof entry.threadAnchorId === 'string')) return 'anchor';
  if (!entry.modelProjection || !['include', 'omit', 'replace'].includes(entry.modelProjection.mode)
    || (entry.modelProjection.mode === 'replace' && typeof entry.modelProjection.payload !== 'string')) return 'projection';
  if (!['user', 'assistant', 'compaction'].includes(entry.role ?? '')) return 'role';
  if (entry.role === 'user' && !['owner', 'machine'].includes(entry.inputOrigin ?? '')) return 'input_origin';
  if (entry.role === 'compaction' && !(entry.appPayload === '' && typeof entry.covers?.from_id === 'string' && typeof entry.covers.to_id === 'string' && Number.isInteger(entry.covers.rows) && entry.covers.rows >= 1)) return 'covers';
  return null;
};
export type CanonicalSkip = Readonly<{ count: number; unwitnessed: number }>;
// What a read left out: rows per failed check, loaded rows whose stored parent was left out, and whether the stored leaf was.
export type CanonicalSkipped = Readonly<{ checks: Readonly<Partial<Record<CanonicalShapeCheck, CanonicalSkip>>>; orphans: number; leaf: boolean }>;
export type CanonicalHistoryRead = Readonly<{ entries: readonly ConversationEntry[]; leafId: string | null; skipped: CanonicalSkipped }>;

// The fixed code for each canonical-history fault. A Map, so an error message can never select an inherited member.
const FAULT_CODES = new Map([
  ['canonical history owner mismatch', 'history_owner'], ['canonical history entry invalid', 'history_invalid'],
  ['canonical history witness mismatch', 'history_witness'], ['canonical history leaf mismatch', 'history_leaf'],
  ['canonical history input conflict', 'history_conflict'],
]);
export const canonicalHistoryFault = (error: unknown): string | null => error instanceof Error ? FAULT_CODES.get(error.message) ?? null : null;
// Log lines for rows a read left out: fixed codes and counts, never an id or a row's text.
export const skippedRowLines = (hop: string, skipped: CanonicalSkipped) => Object.entries(skipped.checks).map(([check, tally]) =>
  ({ hop, ok: true, code: 'history_rows_skipped', check, count: tally!.count, unwitnessed: tally!.unwitnessed, orphans: skipped.orphans, leaf: skipped.leaf }));

// The nearest loaded row above a left-out one. A loop among left-out rows, or a parent that is not loaded, ends at no parent.
const nearestLoaded = (id: string, left: ReadonlyMap<string, string | null>, loaded: ReadonlySet<string>): string | null => {
  const walked = new Set<string>();
  let current: string | null = id;
  while (current !== null && left.has(current)) {
    if (walked.has(current)) return null;
    walked.add(current); current = left.get(current) ?? null;
  }
  return current !== null && loaded.has(current) ? current : null;
};

// The parent each row hangs on for a turn, the one relation a turn and anything that walks its spans read. `entries` are the
// loaded rows of one store in stored order and `left` maps each left-out row to its stored parent. A row whose parent was
// left out hangs on the nearest loaded row above it. One store holds every chain of this owner (the app chat and each
// iMessage chat), and an older build could hang a row under another chain's row; that row hangs on the last earlier row of
// its own chain instead. A row whose parent is unchanged comes back as the same object.
export const turnLinkedEntries = (entries: readonly ConversationEntry[], left: ReadonlyMap<string, string | null>): readonly ConversationEntry[] => {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const ids = new Set(byId.keys());
  const chainLeaves = new Map<string, string>();
  return entries.map(entry => {
    let parentId = entry.parentId !== null && left.has(entry.parentId) ? nearestLoaded(entry.parentId, left, ids) : entry.parentId;
    if (parentId !== null && byId.get(parentId)?.chatId !== entry.chatId) parentId = chainLeaves.get(entry.chatId) ?? null;
    if (entry.role !== 'compaction') chainLeaves.set(entry.chatId, entry.id);
    return parentId === entry.parentId ? entry : { ...entry, parentId };
  });
};

// A thread's history is its own chain under the owner's prefix (thread:<thread id>:); main's is the prefix itself.
export function canonicalOwnerConversationStore(storage: CanonicalHistoryStorage, context: Pick<OwnerContextCapability, 'invocation' | 'assertCurrent'> & Partial<Pick<OwnerContextCapability, 'conversationRef'>>, onSkipped?: (skipped: CanonicalSkipped) => void, thread?: string, compaction: CompactionSettings = COMPACTION): ConversationStore & Readonly<{ readForDisplay(enough?: (newestFirst: readonly ConversationEntry[]) => boolean): Promise<CanonicalHistoryRead>; holds(ids: readonly string[]): Promise<ReadonlySet<string>> }> {
  const principal = context.invocation.verified_authority.principal_ref;
  const tenant = context.invocation.verified_authority.tenant_ref;
  const prefix = `canonical-owner-v1:${principal}:${tenant}:${thread ? `thread:${thread}:` : ''}`;
  const witnessKey = (id: string) => `${prefix}witness:${id}`;
  // Each chat's live summary, by id: written with the summary itself, so a turn's read knows whether to look for one.
  const summaryKey = (chat: string) => `${prefix}compaction-live:${chat}`;
  const validate = (entry: ConversationEntry) => {
    if (!entry || entry.ownerId !== principal) throw new Error('canonical history owner mismatch');
    if (shapeFault(entry) !== null) throw new Error('canonical history entry invalid');
    return entry;
  };
  const witness = (entry: ConversationEntry): Witness => ({ lineage: 'canonical_v1', principal_ref: principal, tenant_ref: tenant, entry });
  const matches = (receipt: Witness, entry: ConversationEntry) => receipt.lineage === 'canonical_v1' && receipt.principal_ref === principal
    && receipt.tenant_ref === tenant && stableJson(receipt.entry) === stableJson(entry);
  // From the last read: ids it left out, which no new row may take, each row it re-linked, which is saved back as stored, and
  // the key of each row it read.
  let leftOut: ReadonlySet<string> = new Set();
  let relinked: ReadonlyMap<string, Readonly<{ stored: ConversationEntry; loaded: ConversationEntry }>> = new Map();
  let keyOf: ReadonlyMap<string, string> = new Map();
  // A row that fails the shape check is left out and counted instead of failing the read, whether its witness matches or is
  // absent: it never loads as context. A witness that differs, an owner mismatch, a duplicate id, and any shape-valid row
  // without its exact witness stay fatal. For a turn, a row whose parent was left out hangs on the nearest loaded row above
  // it, in memory only; the page shows each row with its stored parent.
  // A turn reads rows newest first, a page at a time, and stops once the rows read hold the window of the turn's chat and
  // of the stored leaf: the path back from each until it passes the window budget, counted from its newest owner message so
  // a retried message keeps its own window, or, with compaction on and a live summary on that chat, until the row the
  // summary covers or SUMMARY_TAIL_BUDGETS budgets back, whichever comes first. Rows are written after their parents, so
  // every row on that path is in the newest slots. A row read whose parent lies in the older slots not read hangs on no
  // parent, in memory only. A page given `enough` reads rows newest first too, until `enough` holds for the rows read so far
  // (newest first) and the stored leaf is among them; only the rows read are checked. A page without it reads every row.
  const read = async (turn: boolean, chat?: string, enough?: (newestFirst: readonly ConversationEntry[]) => boolean): Promise<CanonicalHistoryRead> => {
    await context.assertCurrent();
    const storedLeaf = (await storage.get<string>(`${prefix}leaf`)) ?? null;
    const readOrder: ConversationEntry[] = [], valid = new Map<string, ConversationEntry>(), keys = new Map<string, string>();
    const seen = new Set<string>(), left = new Map<string, string | null>(), covered = new Set<string>();
    const checks: Partial<Record<CanonicalShapeCheck, { count: number; unwitnessed: number }>> = {};
    type Walk = { at: string | null; counted: number; owner: boolean; done: boolean; walked: Set<string> };
    const walks: Walk[] = [];
    const walkFrom = (id: string) => walks.push({ at: id, counted: 0, owner: false, done: false, walked: new Set() });
    // The row each chat's live summary covers, or null for a chat with none. A summary forget has omitted is none.
    const coveredBy = new Map<string, string | null>();
    const findSummaries = async (chats: Iterable<string>) => {
      const fresh = [...new Set(chats)].filter(chatId => !coveredBy.has(chatId));
      if (!fresh.length) return;
      const ids = await storage.get<string>(fresh.map(summaryKey));
      const receipts = ids.size ? await storage.get<Witness>([...new Set(ids.values())].map(witnessKey)) : new Map<string, Witness>();
      for (const chatId of fresh) {
        const id = ids.get(summaryKey(chatId)), summary = id === undefined ? undefined : receipts.get(witnessKey(id))?.entry;
        coveredBy.set(chatId, summary?.role === 'compaction' && summary.modelProjection.mode !== 'omit' && summary.covers ? summary.covers.to_id : null);
      }
    };
    if (storedLeaf !== null) walkFrom(storedLeaf);
    let chatRoot = chat === undefined, exhausted = !turn && !enough, end: string | undefined;
    const take = async (page: Map<string, ConversationEntry>) => {
      const rows = [...page];
      for (const [, entry] of rows) if (!entry || entry.ownerId !== principal) throw new Error('canonical history owner mismatch');
      const wanted = [...new Set(rows.map(([, entry]) => witnessKey(entry.id)))], receipts = new Map<string, Witness>();
      for (let at = 0; at < wanted.length; at += GET_KEYS) for (const [key, receipt] of await storage.get<Witness>(wanted.slice(at, at + GET_KEYS))) receipts.set(key, receipt);
      for (const [key, entry] of rows) {
        const fault = shapeFault(entry);
        const receipt = receipts.get(witnessKey(entry.id));
        if (seen.has(entry.id)) throw new Error('canonical history witness mismatch');
        seen.add(entry.id);
        if (fault !== null) {
          // stableJson refuses undefined values, which a shape-faulted row may hold; plain JSON equality decides a row that never loads.
          if (receipt && (receipt.lineage !== 'canonical_v1' || receipt.principal_ref !== principal || receipt.tenant_ref !== tenant
            || JSON.stringify(receipt.entry) !== JSON.stringify(entry))) throw new Error('canonical history witness mismatch');
          const tally = checks[fault] ??= { count: 0, unwitnessed: 0 };
          tally.count += 1; if (!receipt) tally.unwitnessed += 1;
          left.set(entry.id, typeof entry.parentId === 'string' ? entry.parentId : null); continue;
        }
        if (!receipt || receipt.lineage !== 'canonical_v1' || receipt.principal_ref !== principal || receipt.tenant_ref !== tenant
          || stableJson(receipt.entry) !== stableJson(entry)) throw new Error('canonical history witness mismatch');
        valid.set(entry.id, entry); keys.set(entry.id, key); readOrder.push(entry);
        if (entry.role === 'compaction' && entry.modelProjection.mode !== 'omit') covered.add(entry.covers!.to_id);
        if (!chatRoot && entry.role !== 'compaction' && entry.chatId === chat) { chatRoot = true; walkFrom(entry.id); }
      }
    };
    const advance = (walk: Walk) => {
      while (!walk.done) {
        const at = walk.at;
        if (at === null || walk.walked.has(at)) { walk.done = true; return; }
        if (left.has(at)) { walk.walked.add(at); walk.at = left.get(at) ?? null; continue; }
        const entry = valid.get(at);
        if (!entry) { walk.done = exhausted; return; }
        walk.walked.add(at);
        if (!walk.owner && entry.role === 'user') { walk.owner = true; walk.counted = 0; }
        const message = conversationModelMessages([entry])[0];
        walk.counted += message ? estimateMessageTokens(message) : 0;
        const until = compaction.enabled ? coveredBy.get(entry.chatId) ?? null : null;
        if (until !== null ? at === until || covered.has(at) || walk.counted > SUMMARY_TAIL_BUDGETS * compaction.budgetTokens : walk.counted > compaction.budgetTokens) walk.done = true;
        else walk.at = entry.parentId;
      }
    };
    if (!turn && !enough) await take(await storage.list<ConversationEntry>({ prefix: `${prefix}conv:` }));
    while (!exhausted) {
      const page = await storage.list<ConversationEntry>({ prefix: `${prefix}conv:`, reverse: true, limit: PAGE_ROWS, ...(end === undefined ? {} : { end }) });
      await take(page);
      exhausted = page.size < PAGE_ROWS;
      end = [...page.keys()].at(-1);
      if (enough) {
        if (enough(readOrder) && (storedLeaf === null || valid.has(storedLeaf) || left.has(storedLeaf))) break;
        continue;
      }
      if (compaction.enabled) await findSummaries([...page.values()].map(entry => entry.chatId));
      walks.forEach(advance);
      if (chatRoot && walks.every(walk => walk.done)) break;
    }
    const ids = new Set(valid.keys());
    const entries = turn || enough ? readOrder.reverse() : readOrder;
    if (storedLeaf !== null && !ids.has(storedLeaf) && !left.has(storedLeaf)) throw new Error('canonical history leaf mismatch');
    await context.assertCurrent();
    const orphaned = (entry: ConversationEntry) => entry.parentId !== null && left.has(entry.parentId);
    // Re-linked in memory only; the page shows each row with its stored parent.
    const unread = (entry: ConversationEntry) => !exhausted && entry.parentId !== null && !ids.has(entry.parentId) && !left.has(entry.parentId);
    const loaded = turn ? turnLinkedEntries(entries.map(entry => unread(entry) ? { ...entry, parentId: null } : entry), left) : entries;
    const moved = new Map<string, Readonly<{ stored: ConversationEntry; loaded: ConversationEntry }>>();
    loaded.forEach((entry, index) => { if (entry !== entries[index]) moved.set(entry.id, { stored: entries[index]!, loaded: entry }); });
    leftOut = new Set(left.keys()); relinked = moved; keyOf = keys;
    const skipped = { checks, orphans: entries.filter(orphaned).length, leaf: storedLeaf !== null && left.has(storedLeaf) };
    return { entries: loaded, leafId: storedLeaf !== null && left.has(storedLeaf) ? nearestLoaded(storedLeaf, left, ids) : storedLeaf, skipped };
  };
  const asStored = (entry: ConversationEntry) => {
    const moved = relinked.get(entry.id);
    return moved && stableJson(entry) === stableJson(moved.loaded) ? moved.stored : entry;
  };
  // New rows go after both the stored count and the last stored row. An older build could leave rows the count
  // does not cover, and a write at the count would then replace any stored row at or past it.
  const nextSlot = (count: number, last: string | undefined) => {
    if (last === undefined) return count;
    const slot = last.slice(`${prefix}conv:`.length);
    if (!/^\d{10}$/.test(slot)) throw new Error('canonical history entry invalid');
    return Math.max(count, Number(slot) + 1);
  };
  const lastSlot = { prefix: `${prefix}conv:`, reverse: true, limit: 1 } as const;
  const store: ConversationStore & Readonly<{ readForDisplay(enough?: (newestFirst: readonly ConversationEntry[]) => boolean): Promise<CanonicalHistoryRead>; holds(ids: readonly string[]): Promise<ReadonlySet<string>> }> = {
    compaction,
    async load() {
      const { entries, leafId, skipped } = await read(true, context.conversationRef);
      if (Object.keys(skipped.checks).length > 0) onSkipped?.(skipped);
      return { entries, leafId };
    },
    readForDisplay: (enough) => read(false, undefined, enough),
    save(rawEntries, leafId, scope) { return serialize(storage, async () => {
      await context.assertCurrent();
      const checked = rawEntries.map(entry => scrub(validate(asStored(entry))));
      if (checked.some(entry => leftOut.has(entry.id))) throw new Error('canonical history input conflict');
      if (new Set(checked.map(entry => entry.id)).size !== checked.length) throw new Error('canonical history duplicate input');
      const entries: ConversationEntry[] = [];
      for (const entry of checked) {
        const existing = await storage.get<Witness>(witnessKey(entry.id));
        if (existing && !matches(existing, entry)) throw new Error('canonical history input conflict');
        if (!existing) entries.push(entry);
      }
      const previousLeaf = await storage.get<Witness>(witnessKey(leafId));
      if (!checked.some(entry => entry.id === leafId) && (!previousLeaf || !matches(previousLeaf, validate(previousLeaf.entry)))) throw new Error('canonical history leaf mismatch');
      await context.assertCurrent();
      const commit = (count: number, fresh: readonly ConversationEntry[]) => {
        const writes: Record<string, unknown> = { [`${prefix}count`]: count + fresh.length, [`${prefix}leaf`]: leafId };
        fresh.forEach((entry, index) => {
          writes[`${prefix}conv:${String(count + index).padStart(10, '0')}`] = entry;
          writes[witnessKey(entry.id)] = witness(entry);
        });
        return writes;
      };
      if (scope) {
        if (!storage.kv) throw new Error('fenced canonical history unavailable');
        scope.commit(() => {
          // Async authority reads can overlap another turn. Recheck exact custody inside
          // the host transaction so a concurrent retry cannot publish a second row.
          const fresh = checked.filter(entry => {
            const receipt = storage.kv!.get<Witness>(witnessKey(entry.id));
            if (receipt && !matches(receipt, entry)) throw new Error('canonical history input conflict');
            return !receipt;
          });
          if (!checked.some(entry => entry.id === leafId)) {
            const leaf = storage.kv!.get<Witness>(witnessKey(leafId));
            if (!leaf || !matches(leaf, validate(leaf.entry))) throw new Error('canonical history leaf mismatch');
          }
          const [last] = storage.kv!.list(lastSlot);
          const count = nextSlot(storage.kv!.get<number>(`${prefix}count`) ?? 0, last?.[0]);
          for (const [key, value] of Object.entries(commit(count, fresh))) storage.kv!.put(key, value);
        });
      } else {
        const [last] = (await storage.list(lastSlot)).keys();
        await storage.put(commit(nextSlot((await storage.get<number>(`${prefix}count`)) ?? 0, last), entries));
      }
    }); },
    persistOwnerInput: async (entry, scope) => { await store.save([entry], entry.id, scope); },
    // The compaction row goes in at the next slot and the row it supersedes is rewritten in place, with both witnesses, in
    // one write that never touches `${prefix}leaf`: a turn that landed while the summary was in flight keeps its leaf, and a
    // crash cannot leave two live summaries. A row already witnessed under this id is the same span again, and a no-op. The
    // superseded row is found at the key the last read saw it under while that key still holds it, else by reading back
    // from the newest row until it turns up. A fence is checked in the unit that writes, with no wait before the write: each
    // source row must still be stored with the model text the summary was made from (a row this store wrote is compared as
    // it scrubbed it), and fence.admits() must pass; otherwise nothing is written and the result is false.
    appendCompaction(row, supersededId, scope, fence) { return serialize(storage, async () => {
      await context.assertCurrent();
      const entry = scrub(validate(row));
      if (entry.role !== 'compaction') throw new Error('canonical history entry invalid');
      const previous = supersededId;
      const writes = (count: number, prior: Readonly<{ key: string; entry: ConversationEntry }> | null) => {
        const out: Record<string, unknown> = { [`${prefix}count`]: count + 1, [`${prefix}conv:${String(count).padStart(10, '0')}`]: entry, [witnessKey(entry.id)]: witness(entry), [summaryKey(entry.chatId)]: entry.id };
        if (prior) { const next = validate(supersededCompaction(prior.entry)); out[prior.key] = next; out[witnessKey(next.id)] = witness(next); }
        return out;
      };
      const modelText = (stored: ConversationEntry | undefined) => stored && (conversationModelMessages([stored])[0]?.content ?? null);
      const fenced = (fence: CompactionFence, read: (id: string) => ConversationEntry | undefined) =>
        fence.sources.every(source => { const stored = modelText(read(source.id)); return stored !== undefined && stored === modelText(scrub(source)); }) && fence.admits();
      if (scope) {
        if (!storage.kv) throw new Error('fenced canonical history unavailable');
        return scope.commit(() => {
          if (storage.kv!.get<Witness>(witnessKey(entry.id))) return true;
          if (fence && !fenced(fence, id => storage.kv!.get<Witness>(witnessKey(id))?.entry)) return false;
          const key = previous === null ? undefined : keyOf.get(previous), hit = key === undefined ? undefined : storage.kv!.get<ConversationEntry>(key);
          const prior = previous === null ? null : key !== undefined && hit?.id === previous ? { key, entry: hit } : (() => {
            for (const [at, value] of storage.kv!.list<ConversationEntry>({ prefix: `${prefix}conv:`, reverse: true })) if (value.id === previous) return { key: at, entry: value };
            return null;
          })();
          const [last] = storage.kv!.list(lastSlot);
          const count = nextSlot(storage.kv!.get<number>(`${prefix}count`) ?? 0, last?.[0]);
          for (const [key, value] of Object.entries(writes(count, prior))) storage.kv!.put(key, value);
          return true;
        });
      } else {
        if (await storage.get<Witness>(witnessKey(entry.id))) return true;
        const key = previous === null ? undefined : keyOf.get(previous), hit = key === undefined ? undefined : await storage.get<ConversationEntry>(key);
        const prior = previous === null ? null : key !== undefined && hit?.id === previous ? { key, entry: hit } : await (async () => {
          for (let end: string | undefined; ;) {
            const page = await storage.list<ConversationEntry>({ prefix: `${prefix}conv:`, reverse: true, limit: PAGE_ROWS, ...(end === undefined ? {} : { end }) });
            for (const [at, value] of page) if (value.id === previous) return { key: at, entry: value };
            if (page.size < PAGE_ROWS) return null;
            end = [...page.keys()].at(-1);
          }
        })();
        const [last] = (await storage.list(lastSlot)).keys();
        const count = nextSlot((await storage.get<number>(`${prefix}count`)) ?? 0, last);
        if (fence) {
          const keys = fence.sources.map(source => witnessKey(source.id)), receipts = new Map<string, Witness>();
          for (let at = 0; at < keys.length; at += GET_KEYS) for (const [key, receipt] of await storage.get<Witness>(keys.slice(at, at + GET_KEYS))) receipts.set(key, receipt);
          if (!fenced(fence, id => receipts.get(witnessKey(id))?.entry)) return false;
        }
        await storage.put(writes(count, prior));
        return true;
      }
    }); },
    compactionAttempt: async (chainRef) => (await storage.get<number>(`${prefix}compaction-attempt:${chainRef}`)) ?? null,
    async noteCompactionAttempt(chainRef, at, scope) {
      const key = `${prefix}compaction-attempt:${chainRef}`;
      if (scope) { if (!storage.kv) throw new Error('fenced canonical history unavailable'); scope.commit(() => storage.kv!.put(key, at)); }
      else await storage.put(key, at);
    },
    windowStart: async (chainRef) => (await storage.get<WindowStart>(`${prefix}window-start:${chainRef}`)) ?? null,
    // Of these row ids, the ones a read of their chat shows as rows: written here, and newer than the row its live summary
    // covers, which only the summary carries from then on.
    async holds(ids) {
      const rows: ConversationEntry[] = [];
      for (let at = 0; at < ids.length; at += GET_KEYS) for (const [, receipt] of await storage.get<Witness>(ids.slice(at, at + GET_KEYS).map(witnessKey))) rows.push(receipt.entry);
      const chats = [...new Set(rows.map(row => row.chatId))], summaries = chats.length ? await storage.get<string>(chats.map(summaryKey)) : new Map<string, string>();
      const marks = summaries.size ? await storage.get<Witness>([...new Set(summaries.values())].map(witnessKey)) : new Map<string, Witness>();
      const coveredAt = new Map<string, number>();
      for (const chat of chats) {
        const id = summaries.get(summaryKey(chat)), summary = id === undefined ? undefined : marks.get(witnessKey(id))?.entry;
        const covered = summary?.role === 'compaction' && summary.modelProjection.mode !== 'omit' && summary.covers ? (await storage.get<Witness>(witnessKey(summary.covers.to_id)))?.entry : undefined;
        if (covered) coveredAt.set(chat, covered.createdAt ?? 0);
      }
      return new Set(rows.filter(row => (row.createdAt ?? 0) > (coveredAt.get(row.chatId) ?? -Infinity)).map(row => row.id));
    },
    async noteWindowStart(chainRef, start, scope) {
      const key = `${prefix}window-start:${chainRef}`;
      if (scope) { if (!storage.kv) throw new Error('fenced canonical history unavailable'); scope.commit(() => storage.kv!.put(key, start)); }
      else await storage.put(key, start);
    },
  };
  return store;
}

