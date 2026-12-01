// A chat's history carries the tool rounds behind each reply, and the compaction trigger reads its size after old results are
// cleared, as Claude Code clears old tool results before it compacts: clearing that brings the history under the trigger
// means no summary, and a history still over it after clearing compacts.
import { describe, expect, it } from 'vitest';
import { ConversationTree, type ConversationEntry } from '@waldo/contracts';
import { COMPACTION, compactedHistory, compactionDue, compactionPlan, compactionRow } from '../src/conversation/compaction';
import { EXTERNAL_LABEL, historyWithRounds, type StoredRound } from '../src/conversation/tool-rounds';
import { estimatedTokens } from '../src/conversation/window';

const row = (id: string, parentId: string | null, role: 'user' | 'assistant', text: string): ConversationEntry => ({
  id, ownerId: 'owner', chatId: 'owner', parentId, threadAnchorId: null, surface: 'app', modelPayload: text, appPayload: text,
  modelProjection: { mode: 'include' }, role, ...(role === 'user' ? { inputOrigin: 'owner' as const, ownerWordsOnly: true as const } : {}), createdAt: 0,
});
const chain = (rounds: number, chars: number): ConversationTree => {
  const tree = new ConversationTree();
  let parent: string | null = null;
  for (let round = 1; round <= rounds; round += 1) {
    tree.append(row(`u${round}`, parent, 'user', `question ${round} ${'q'.repeat(chars)}`));
    tree.append(row(`a${round}`, `u${round}`, 'assistant', `answer ${round} ${'a'.repeat(chars)}`));
    parent = `a${round}`;
  }
  return tree;
};
const mail = (entry: string, chars: number): StoredRound => ({
  entry_id: entry, seq: 0, call_id: `call-${entry}`, tool: 'search_communication', args_json: '{"query":"venue"}', ok: true, taint: 'external', repeatable: true,
  output: JSON.stringify({ ok: true, data: { message_id: `msg-${entry}`, body: 'The hall seats eighty. '.repeat(Math.ceil(chars / 23)) } }), output_chars: chars,
});
const settings = { ...COMPACTION, enabled: true, budgetTokens: 6_000, minOwnerRows: 1, minIntervalMs: 0 };
const due = (stats: Parameters<typeof compactionDue>[0]['stats']) => compactionDue({ stats, ownerRows: 6, lastAttemptAt: null, now: 1 }, settings);

describe('history with tool rounds', () => {
  it('names the entry behind each kept message', () => {
    const view = compactedHistory(chain(6, 400), 'a6', undefined, { ...settings, budgetTokens: 900 });
    expect(view.entryIds).toHaveLength(view.messages.length);
    expect(view.entryIds.at(-1)).toBe('a6');
    expect(view.messages.at(-1)!.content).toContain('answer 6');
  });

  it('names the live summary first when there is one', () => {
    const tree = chain(6, 400);
    const summary = compactionRow(compactionPlan(tree, 'a6', null, { ...settings, budgetTokens: 900 })!, 'The owner prefers tea.', 'owner', 99);
    tree.append(summary);
    tree.append(row('u7', summary.id, 'user', 'question 7'));
    tree.append(row('a7', 'u7', 'assistant', 'answer 7'));
    const view = compactedHistory(tree, 'a7', undefined, settings);
    expect(view.stats.compacted).toBe(1);
    expect(view.entryIds[0]).toBe(summary.id);
    expect(view.entryIds).toHaveLength(view.messages.length);
    expect(view.entryIds.slice(-2)).toEqual(['u7', 'a7']);
  });

  it('carries each reply\'s rounds and measures the history after old results are cleared', () => {
    const tree = chain(6, 100);
    const stored = new Map([['a1', [mail('a1', 12_000)]], ['a2', [mail('a2', 12_000)]], ['a6', [mail('a6', 2_000)]]]);
    const view = compactedHistory(tree, 'a6', undefined, settings);
    // Counted whole, the results alone pass the trigger.
    const whole = [...stored.values()].flat().reduce((sum, round) => sum + estimatedTokens(new TextEncoder().encode(round.output!).byteLength), 0);
    expect(whole).toBeGreaterThan(settings.triggerFraction * settings.budgetTokens);
    const history = historyWithRounds(view, stored, settings);
    expect(due(history.stats)).toBe(false);
    expect(history.stats.estimated_tokens).toBeGreaterThan(view.stats.estimated_tokens);
    const reply = (id: string) => history.messages[view.entryIds.indexOf(id)]!;
    expect(reply('a1').prior_rounds![0]!.output).not.toContain('The hall seats');
    expect(reply('a1').prior_rounds![0]!.output).toContain('message_id=msg-a1');
    expect(reply('a6').prior_rounds![0]!.output).toBe(`${EXTERNAL_LABEL('search_communication')}${mail('a6', 2_000).output}`);
    expect(reply('a6').content).toContain('answer 6');
    expect(history.taint).toBe('external');
  });

  it('still compacts when the history is over the trigger after clearing', () => {
    const view = compactedHistory(chain(6, 820), 'a6', undefined, settings);
    expect(due(view.stats)).toBe(false);
    const many = new Map(view.entryIds.filter((id) => id.startsWith('a')).map((id) => [id, Array.from({ length: 8 }, (_, seq) => ({ ...mail(id, 9_000), seq, call_id: `call-${id}-${seq}` }))] as const));
    const history = historyWithRounds(view, many, settings);
    expect(history.messages.at(-1)!.prior_rounds![0]!.output).not.toContain('The hall seats');
    expect(due(history.stats)).toBe(true);
  });

  it('leaves a history with no rounds as it was', () => {
    const view = compactedHistory(chain(3, 100), 'a3', undefined, settings);
    const history = historyWithRounds(view, new Map());
    expect(history.messages).toEqual(view.messages);
    expect(history.stats).toEqual(view.stats);
    expect(history.taint).toBeNull();
  });
});
