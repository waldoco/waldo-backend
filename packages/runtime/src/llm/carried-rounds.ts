import type { LLMHistoryRound, LLMMessage } from '@waldo/contracts';

// B12: an earlier reply's carried tool rounds are read apart from the conversation, each at its own taint as a live tool turn
// is, and keep their external label.
export const withoutCarried = (sent: readonly LLMMessage[]) => {
  const carried = sent.map((message) => message.prior_rounds);
  const any = carried.some((rounds) => rounds?.length);
  return { carried, any, history: any ? sent.map(({ prior_rounds: _rounds, ...message }) => message) : sent };
};

type Read = (value: unknown, taint: 'external' | null) => Promise<Readonly<{ ok: true; payload: unknown } | { ok: false }>>;

// Each round checked at its own taint (an outside round at external, the rest at the run's) and put back on its message. A
// round the scribe refuses shows its tool and no arguments, never failing the turn: it was checked when it ran, and one stored
// result must not stop every later turn of the chat.
export const checkedRounds = async (payload: readonly Record<string, unknown>[], historyLength: number, carried: readonly (readonly LLMHistoryRound[] | undefined)[], read: Read, runTaint: 'external' | null) => {
  const offset = historyLength - payload.length;
  const checked: unknown[] = [];
  for (const [index, message] of payload.entries()) {
    const rounds = carried[index + offset];
    if (!rounds?.length) { checked.push(message); continue; }
    const kept: LLMHistoryRound[] = [];
    for (const round of rounds) {
      const result = await read([{ call: round.call, output: round.output }], round.source_taint === 'external' ? 'external' : runTaint);
      const value = result.ok && Array.isArray(result.payload) ? result.payload[0] as Pick<LLMHistoryRound, 'call' | 'output'> | undefined : undefined;
      kept.push(value ? { ...round, call: value.call, output: value.output }
        : { ...round, call: { ...round.call, arguments: '{}' }, output: `[${round.call.name}: this earlier result did not pass the scribe; run the call again if it is still needed]` });
    }
    checked.push({ ...message, prior_rounds: kept });
  }
  return checked;
};
