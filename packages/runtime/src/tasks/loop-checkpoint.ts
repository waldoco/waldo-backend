import type { LLMToolTurn } from '@waldo/contracts';
import { toolRoundsStore, type RoundInput } from '../conversation/tool-rounds';
import { approvalFactState } from '../inbox/approval';
import { toolOfCall } from '../tools/loader';
import { TOOL_RECORDS } from '../tools/records';

// A loop run that raises a card and ends keeps its tool rounds as a checkpoint; once the owner decides the card, the next loop
// run starts from those rounds instead of afresh, the card's call answered with the decision, and carries the work on. The
// rounds live in the reply rounds' store under their own entry id, so a forget reaches them as it reaches any carried round
// (owner-do forgetStores), and a synced health read keeps no reading. The run refs whose cards the checkpoint waits on ride
// in the entry's thread, with a mark when the run was flagged: the run that carries it on starts flagged, as a retried turn does.
export const LOOP_CHECKPOINT_PREFIX = 'loop_checkpoint:';
const CHAT = 'loop';
const FLAGGED = '!flagged';
// What a decided card tells the run, by the state the loop's inbox hears it as (inbox/approval.ts).
const TOLD: Readonly<Record<string, string>> = {
  done: 'The owner approved it, and it ran.',
  not_done: 'The owner approved it, but it did not go through.',
  outcome_unknown: 'The owner approved it, but whether it went through is not known. Check before doing it again.',
  skipped: 'The owner said no and skipped it; it did not run.',
  expired: 'The card expired with no decision from the owner; it did not run.',
};

type Sql = Pick<SqlStorage, 'exec'>;
type Card = Readonly<{ id: string; kind: string; status: string; origin_call: string; decided_at: number | null }>;
export type LoopResume = Readonly<{ runRef: string; turns: readonly LLMToolTurn[]; repeatable(name: string): boolean; flagged: boolean }>;

const repeatable = (name: string): boolean =>
  (TOOL_RECORDS as Partial<Record<string, (typeof TOOL_RECORDS)[keyof typeof TOOL_RECORDS]>>)[name]?.replay.replay === 'safe_read';
const marksOf = (thread: string | null): readonly string[] => (thread ?? '').split(' ').filter(Boolean);
const refsOf = (thread: string | null): readonly string[] => marksOf(thread).filter(mark => mark !== FLAGGED);

export const loopCheckpoints = (sql: Sql, now: () => number) => {
  const rounds = toolRoundsStore(sql);
  const hasLedger = () => sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('ledger') WHERE name = 'origin_call'").toArray().length > 0;
  const cardsOf = (refs: readonly string[]): readonly Card[] => !refs.length || !hasLedger() ? [] : sql.exec<Card>(
    `SELECT id, kind, status, origin_call, decided_at FROM ledger WHERE origin_call IS NOT NULL AND origin_run_ref IN (${refs.map(() => '?').join(', ')})`, ...refs).toArray();
  const settled = (card: Card) => TOLD[approvalFactState(card.status) ?? ''] !== undefined;
  return {
    // At a loop run's end: its rounds, kept while a card it, or a run it carries on, raised is not settled yet. The refs kept are
    // the ones with such a card. flagged: the model flagged stranger content in the run, or in the run it carried on.
    save(runRef: string, ran: readonly RoundInput[], carried: readonly string[] = [], flagged = false): void {
      const refs = [...new Set([runRef, ...carried])].filter(ref => cardsOf([ref]).some(card => !settled(card)));
      if (ran.length && refs.length) rounds.write(`${LOOP_CHECKPOINT_PREFIX}${runRef}`, CHAT, [...refs, ...(flagged ? [FLAGGED] : [])].join(' '), ran, now(), true);
    },
    // Once the run that carried it on has finished; a run fenced or failed leaves it for the next.
    drop(runRef: string): void { rounds.remove(`${LOOP_CHECKPOINT_PREFIX}${runRef}`); },
    // The oldest checkpoint with a card settled since it was kept: its rounds as tool turns, each settled card's call
    // answered with the decision. A card still waiting keeps what its tool said when it raised it.
    take(): (LoopResume & Readonly<{ refs: readonly string[] }>) | null {
      for (const entry of rounds.entries(LOOP_CHECKPOINT_PREFIX)) {
        const refs = refsOf(entry.thread), cards = cardsOf(refs);
        if (!cards.some(card => settled(card) && (card.decided_at ?? 0) >= entry.created_at)) continue;
        const decided = new Map(cards.filter(settled).map(card => [card.origin_call, card] as const));
        const stored = rounds.read([entry.entry_id]).get(entry.entry_id) ?? [];
        const turns = stored.map((round): LLMToolTurn => {
          const card = decided.get(round.call_id);
          const call = { call_id: round.call_id, name: round.tool, arguments: round.args_json };
          if (card) {
            const state = approvalFactState(card.status)!;
            return { call, output: `${JSON.stringify({ ok: true, data: { approval_id: card.id, decision: state } })}\n${TOLD[state]}` };
          }
          return { call, output: round.output ?? `[${toolOfCall(call)} is read live, not kept; run it again to read it]`, ...(round.taint ? { source_taint: round.taint } : {}) };
        });
        // A checkpoint kept before the mark existed still carries the flag call among its rounds.
        const flagged = marksOf(entry.thread).includes(FLAGGED) || stored.some(round => toolOfCall({ name: round.tool, arguments: round.args_json }) === 'flag_stranger_content');
        return { runRef: entry.entry_id.slice(LOOP_CHECKPOINT_PREFIX.length), refs, turns, flagged, repeatable: name => repeatable(toolOfCall({ name, arguments: '{}' })) };
      }
      return null;
    },
  };
};
export type LoopCheckpoints = ReturnType<typeof loopCheckpoints>;
