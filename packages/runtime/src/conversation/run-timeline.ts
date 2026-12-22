import { ConversationTree, type ConversationEntry } from '@waldo/contracts';
import { compactedHistory, type CompactionSettings } from './compaction';
import type { ConversationStore } from '../channels/conversation-store';

// A run Waldo starts reads the owner's own chain: what they said on every surface, what Waldo answered and what reached them
// from earlier runs, with that chain's summary and the window the owner's last turn cut. It writes none of it and
// never compacts the chain. When it has to cut the window it keeps where it cut, as a turn does: otherwise, while the owner is
// quiet, every run would cut at a new row and the provider would read none of the history back from its cache. The run's own rows (its prompt, as a stub, and its draft)
// stay in the store runs have always written, so a retried job still finds its saved reply; there each run's rows hang off
// the run's rows before it, never off a row of the owner's chain.
//
// The run's rows load first and the owner's chain last, so the chain's newest message is where the run's own message hangs
// in the run's tree. With no owner chain to read (the owner's turns are not on the timeline), a run reads its own rows as before.
export const runOnOwnerChain = (own: ConversationStore, owner: ConversationStore | undefined, principal: string, foreign: (ownerId: string) => boolean): ConversationStore => {
  if (!owner) return own;
  let ownIds: ReadonlySet<string> = new Set();
  const ownLeaves = new Map<string, string>();
  return {
    ...(owner.compaction ? { compaction: owner.compaction } : {}),
    ...(owner.windowStart ? { windowStart: owner.windowStart } : {}),
    ...(owner.noteWindowStart ? { noteWindowStart: owner.noteWindowStart } : {}),
    ...(owner.recalls ? { recalls: owner.recalls } : {}),
    async load() {
      const [mine, theirs] = await Promise.all([own.load(), owner.load()]);
      // The runs' store holds one owner's rows, under the fixture stand-in or the one principal this object serves.
      if (mine.entries.some(entry => entry.ownerId !== principal && foreign(entry.ownerId))) throw new Error('conversation history owner mismatch');
      // A row id both stores hold is the owner chain's: an id is written once, so the copy in the runs' store is never the newer.
      const chainIds = new Set(theirs.entries.map(entry => entry.id));
      const ownRows = mine.entries.filter(entry => !chainIds.has(entry.id)).map(entry => ({ ...entry, ownerId: principal }));
      ownIds = new Set(ownRows.map(entry => entry.id));
      for (const entry of ownRows) if (entry.role !== 'compaction') ownLeaves.set(entry.chatId, entry.id);
      return { entries: [...ownRows, ...theirs.entries], leafId: theirs.leafId };
    },
    async save(entries, leafId, scope) {
      const saving = new Set(entries.map(entry => entry.id));
      const kept: ConversationEntry[] = entries.map(entry => entry.parentId !== null && !saving.has(entry.parentId) && !ownIds.has(entry.parentId)
        ? { ...entry, parentId: ownLeaves.get(entry.chatId) ?? null } : entry);
      await own.save(kept, leafId, scope);
      ownIds = new Set([...ownIds, ...saving]);
      for (const entry of kept) if (entry.role !== 'compaction') ownLeaves.set(entry.chatId, entry.id);
    },
  };
};

// The rows of a chain a run is sure to read as rows: the summary's tail within the share of the window that every cut of a
// stepped window keeps (steppedTarget of the budget, newest first), the rest of the window being left for the run's own
// message. A row past it may still be read, or may have just stepped out; a reader that leaves out what the run reads asks
// this, so nothing it leaves out is also missing from the history.
export const surelyShown = (entries: readonly ConversationEntry[], leafId: string | null, settings: CompactionSettings): ReadonlySet<string> => {
  if (leafId === null) return new Set();
  const tree = new ConversationTree();
  for (const entry of entries) tree.append(entry);
  if (!tree.get(leafId)) return new Set();
  return new Set(compactedHistory(tree, leafId, undefined, { ...settings, steppedWindow: false, budgetTokens: Math.floor(settings.budgetTokens * settings.steppedTarget) }).entryIds);
};
