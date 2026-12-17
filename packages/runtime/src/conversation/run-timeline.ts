import type { ConversationEntry } from '@waldo/contracts';
import type { ConversationStore } from '../channels/conversation-store';

// A run Waldo starts reads the owner's own chain: what they said on every surface, what Waldo answered and what reached them
// from earlier runs, with that chain's summary and the window the owner's last turn cut. It writes none of it, and never
// moves the window or compacts the chain: the owner's turns own both. The run's own rows (its prompt, as a stub, and its draft)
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
