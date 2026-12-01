import { literalTextRedactor } from '@waldo/contracts';
import type { CompactionSettings } from './compaction';
import type { WindowedHistory } from './joined-path';
import { deskStatesFor, historyWithRounds, type RoundInput, type toolRoundsStore } from './tool-rounds';

// B12: the tool rounds each reply ran, kept beside it so later turns carry what the tools read. desk reads an approval's
// current state, so a carried proposal shows where it stands now.
export type OwnerToolRounds = Readonly<{ store: ReturnType<typeof toolRoundsStore>; desk?: (id: string) => Promise<Readonly<{ kind: string; state: string }> | null> }>;
// An approval's kind and its status on the approvals ledger now (channels/approvals.ts owns the table).
export const ledgerState = (sql: Pick<SqlStorage, 'exec'>, id: string): Readonly<{ kind: string; state: string }> | null => {
  const entry = sql.exec<{ kind: string; status: string }>('SELECT kind, status FROM ledger WHERE id = ?', id).toArray()[0];
  return entry ? { kind: entry.kind, state: entry.status } : null;
};

// One responder's side of B12: the rounds its turn runs, written beside the reply when it is saved, and the earlier replies'
// rounds rendered into the history it reads.
export const turnRounds = (rounds: OwnerToolRounds | undefined, settings: () => Pick<CompactionSettings, 'triggerFraction'>) => {
  const pending: RoundInput[] = [];
  // Every text a forget call in this turn named, whatever it found: the forget pass redacts the chain of it at once, and the
  // turn's own rounds, written after that pass, keep none of it either.
  const forgetNamed = new Set<string>();
  let taint: 'external' | null = null;
  return {
    // Whether an outside round is in the last view.
    taint: () => taint,
    // Each earlier reply in view carries its rounds, cleared by age; a round that shows a held topic is left out.
    async view(history: WindowedHistory, shows: (text: string) => boolean) {
      taint = null;
      if (!rounds) return history;
      const replies = history.entryIds.filter((_id, index) => history.messages[index]?.role === 'assistant');
      const stored = new Map([...rounds.store.read(replies)].map(([id, list]) => [id, list.filter((round) => !shows(`${round.args_json}\n${round.output ?? ''}`))] as const));
      const view = historyWithRounds(history, stored, settings(), rounds.desk ? await deskStatesFor(stored, rounds.desk) : undefined);
      taint = view.taint;
      return { messages: view.messages, stats: { ...history.stats, estimated_tokens: view.stats.estimated_tokens } };
    },
    // A progress note is the turn's own message to the owner, kept out of storage; a later turn has no use for it.
    ran(round: RoundInput) { if (round.call.name !== 'send_progress_note') pending.push(round); },
    forgetting(texts: Iterable<string>) { for (const text of texts) forgetNamed.add(text); },
    // Beside the saved reply, in the reply's commit, every text a forget removed or named redacted.
    save(reply: Readonly<{ leafId: string; chatId: string; thread: string | null }>, removed: Iterable<string>, marker: string, commit: (work: () => void) => void) {
      const redact = literalTextRedactor([...removed, ...forgetNamed], marker);
      const ran = pending.splice(0).map((round) => ({ ...round, output: redact(round.output), call: { ...round.call, arguments: redact(round.call.arguments) } }));
      if (ran.length && rounds) commit(() => rounds.store.write(reply.leafId, reply.chatId, reply.thread, ran, Date.now()));
    },
    reset() { pending.length = 0; forgetNamed.clear(); },
  };
};
