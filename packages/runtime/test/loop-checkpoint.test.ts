import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { toolRoundsStore } from '../src/conversation/tool-rounds';
import { loopCheckpoints } from '../src/tasks/loop-checkpoint';

// A loop run's checkpoint: kept while its card waits, carried on once the owner decides it, and reached by a forget like any
// carried round. Synthetic words only.
const withSql = <T,>(work: (sql: SqlStorage) => T | Promise<T>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`loop-checkpoint-${crypto.randomUUID()}`)), async (_instance, state) => {
    state.storage.sql.exec('CREATE TABLE ledger (id TEXT PRIMARY KEY, kind TEXT, status TEXT, origin_run_ref TEXT, origin_call TEXT, decided_at INTEGER)');
    return work(state.storage.sql);
  });
const card = (sql: SqlStorage, id: string, run: string, call: string | null, status = 'open', decided: number | null = null) =>
  sql.exec('INSERT INTO ledger VALUES (?, ?, ?, ?, ?, ?)', id, 'tainted_action', status, run, call, decided);
const decide = (sql: SqlStorage, id: string, status: string, at: number) => sql.exec('UPDATE ledger SET status = ?, decided_at = ? WHERE id = ?', status, at, id);
const call = (call_id: string, name: string, args: unknown) => ({ call_id, name, arguments: JSON.stringify(args) });
const RAN = [
  { call: call('c1', 'search_communication', { query: 'deck' }), output: '{"ok":true,"data":{"hits":[{"from":"sam@example.test","snippet":"Deck review with Sam"}]}}', source_taint: 'external' as const },
  { call: call('c2', 'propose_action', { tool: 'open_loop', args: { title: 'Chase Sam' } }), output: '{"ok":true,"data":{"approval_id":"pa1"}}' },
  { call: call('c3', 'use_tool', { name: 'set_reminder', arguments: { note: 'Send the deck', at: '2026-12-02T11:30' } }), output: '{"ok":true,"data":{"id":"r1"}}' },
];

it('is kept only while a card the run raised waits, and carried on only once the owner decides it after it was kept', () => withSql(sql => {
  let now = 1_000;
  const book = loopCheckpoints(sql, () => now);
  book.save('loop_a', RAN);
  expect(book.take()).toBeNull();
  card(sql, 'pa1', 'loop_a', 'c2');
  book.save('loop_a', RAN);
  expect(book.take()).toBeNull();
  now = 2_000; decide(sql, 'pa1', 'running', now);
  expect(book.take()).toBeNull();
  decide(sql, 'pa1', 'done', now);
  const resumed = book.take()!;
  expect(resumed).toMatchObject({ runRef: 'loop_a', refs: ['loop_a'] });
  // Calls keep the name they were made under; the decided card's call is answered with the decision.
  expect(resumed.turns.map(turn => [turn.call.call_id, turn.call.name])).toEqual([['c1', 'search_communication'], ['c2', 'propose_action'], ['c3', 'use_tool']]);
  expect(resumed.turns[1]!.output).toContain('"decision":"done"');
  expect(resumed.turns[1]!.output).toContain('The owner approved it, and it ran.');
  expect(resumed.turns[0]).toMatchObject({ source_taint: 'external' });
  expect(resumed.repeatable('search_communication')).toBe(true);
  expect(resumed.repeatable('set_reminder')).toBe(false);
  // Until the run that carries it on finishes, a fenced run would find it again; then it is gone.
  expect(book.take()?.runRef).toBe('loop_a');
  book.drop('loop_a');
  expect(book.take()).toBeNull();
}));

it('a card decided before the run that carried it on kept its own checkpoint does not carry that run on again', () => withSql(sql => {
  let now = 1_000;
  const book = loopCheckpoints(sql, () => now);
  card(sql, 'pa1', 'loop_a', 'c2'); card(sql, 'pa2', 'loop_a', 'c9');
  book.save('loop_a', RAN);
  now = 2_000; decide(sql, 'pa1', 'skipped', now);
  const resumed = book.take()!;
  expect(resumed.turns[1]!.output).toContain('The owner said no and skipped it');
  book.drop('loop_a');
  // The carrying run keeps going on pa2, still waiting; pa1, already answered, does not make it ready.
  now = 3_000;
  book.save('loop_b', [...resumed.turns, { call: call('c4', 'read_memory', {}), output: '{"ok":true,"data":{"claims":[]}}' }], resumed.refs);
  expect(book.take()).toBeNull();
  now = 4_000; decide(sql, 'pa2', 'expired', now);
  expect(book.take()).toMatchObject({ runRef: 'loop_b', refs: ['loop_a'] });
}));

it('a card from before cards named their call is left to the fact the next run hears', () => withSql(sql => {
  const book = loopCheckpoints(sql, () => 1_000);
  card(sql, 'pa1', 'loop_a', null);
  book.save('loop_a', RAN);
  decide(sql, 'pa1', 'done', 2_000);
  expect(book.take()).toBeNull();
}));

it('a forget reaches a kept checkpoint as it reaches every carried round', () => withSql(sql => {
  let now = 1_000;
  const book = loopCheckpoints(sql, () => now);
  card(sql, 'pa1', 'loop_a', 'c2');
  book.save('loop_a', RAN);
  const rounds = toolRoundsStore(sql);
  rounds.redact(['Deck review with Sam'], '[forgotten]');
  expect(rounds.remaining(['Deck review with Sam'])).toBe(0);
  now = 2_000; decide(sql, 'pa1', 'done', now);
  expect(JSON.stringify(book.take()!.turns)).not.toContain('Deck review with Sam');
}));

it('carries the flag of the run it keeps: marked when the run was flagged, and read from the flag call in a checkpoint kept before the mark', () => withSql(sql => {
  let now = 1_000;
  const book = loopCheckpoints(sql, () => now);
  card(sql, 'pa1', 'loop_a', 'c2'); card(sql, 'pa2', 'loop_b', 'c2'); card(sql, 'pa3', 'loop_c', 'c2');
  book.save('loop_a', RAN);
  book.save('loop_b', RAN, [], true);
  toolRoundsStore(sql).write('loop_checkpoint:loop_c', 'loop', 'loop_c', [{ call: call('c0', 'flag_stranger_content', { source: 'mail', signal: 'injection', reason: 'steers Waldo' }), output: '{"ok":true,"data":{"flagged":true}}' }, ...RAN], now, true);
  now = 2_000;
  for (const id of ['pa1', 'pa2', 'pa3']) decide(sql, id, 'done', now);
  const taken = (): readonly [string, boolean] => { const resumed = book.take()!; book.drop(resumed.runRef); return [resumed.runRef, resumed.flagged]; };
  expect([taken(), taken(), taken()]).toEqual([['loop_a', false], ['loop_b', true], ['loop_c', true]]);
  expect(book.take()).toBeNull();
}));
