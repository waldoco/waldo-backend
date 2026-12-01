import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { toolRoundsStore } from '../src/conversation/tool-rounds';
import type { ForgetStore } from '../src/memory/forget-purge';

const { OwnerDO } = await import('../src/channels/owner-do');

// turn_tool_rounds: the tool calls and results a reply ran, kept beside it for later turns (B12). A forget reaches every
// stored round through the owner object's one list of stores; an erase drops the table with the rest of the owner's storage.
const ROUND = { call: { call_id: 'c1', name: 'read_thread', arguments: '{"thread_id":"t-1"}' }, output: '{"ok":true,"data":{"id":"m-1","body":"Priya Marsh asked to move the lease viewing to 5."}}', source_taint: 'external' as const };

it('the forget purge job reaches turn_tool_rounds and leaves no forgotten words in a result or an argument', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('turn-tool-rounds-forget')), async (_instance, state) => {
    toolRoundsStore(state.storage.sql).write('reply-1', 'app:owner', null, [ROUND, { ...ROUND, call: { ...ROUND.call, call_id: 'c2', arguments: '{"query":"Priya Marsh lease"}' } }], 1);
    const owner = new OwnerDO(state, { ...env, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined } as never);
    const stores = (owner as unknown as { forgetStores(): ForgetStore[] }).forgetStores();
    expect(stores.map(store => store.name)).toContain('turn_tool_rounds');
    const rounds = stores.find(store => store.name === 'turn_tool_rounds')!;
    expect(await rounds.run(['Priya Marsh'])).toBe(0);
    const rows = JSON.stringify(state.storage.sql.exec('SELECT args_json, output FROM turn_tool_rounds').toArray());
    expect(rows).not.toContain('Priya');
    expect(rows).toContain('lease');
  });
});

it('a build that predates the table, or one rolled back to, still boots and writes beside a table already present', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('turn-tool-rounds-present')), async (_instance, state) => {
    toolRoundsStore(state.storage.sql).write('reply-1', 'app:owner', null, [ROUND], 1);
    const owner = new OwnerDO(state, { ...env, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined } as never);
    expect((owner as unknown as { forgetStores(): ForgetStore[] }).forgetStores().length).toBeGreaterThan(0);
    toolRoundsStore(state.storage.sql).write('reply-2', 'app:owner', null, [ROUND], 2);
    expect(state.storage.sql.exec('SELECT COUNT(*) AS n FROM turn_tool_rounds').one().n).toBe(2);
    // An erase takes the table with the rest of the owner's storage; the next write makes it again.
    await state.storage.deleteAll();
    toolRoundsStore(state.storage.sql).write('reply-3', 'app:owner', null, [ROUND], 3);
    expect(state.storage.sql.exec('SELECT COUNT(*) AS n FROM turn_tool_rounds').one().n).toBe(1);
  });
});
