import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { keepApprovedCall } from '../src/inbox/approved-call';
import { inboxStore } from '../src/inbox/store';
import { toolRoundsStore } from '../src/conversation/tool-rounds';
import type { ForgetStore } from '../src/memory/forget-purge';

const { OwnerDO } = await import('../src/channels/owner-do');

// The conversation stores that keep a health reading whole (owner ruling, 1 December 2026): a carried tool round and an
// approved call's kept result. A forget of the reading reaches both through the owner object's one list of stores.
// Synthetic values only.
const READING = 'resting heart rate 47 bpm';
const MAIL = `{"ok":true,"data":{"id":"m-1","body":"Clinic note: your ${READING} this morning, recheck Friday."}}`;
const ownerOf = (state: DurableObjectState) =>
  new OwnerDO(state, { ...env, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined } as never);
const storeNamed = (state: DurableObjectState, name: string) =>
  (ownerOf(state) as unknown as { forgetStores(): ForgetStore[] }).forgetStores().find(store => store.name === name);

it('a forget reaches a reading kept whole in a carried tool round', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('forget-health-round')), async (_instance, state) => {
    toolRoundsStore(state.storage.sql).write('reply-1', 'app:owner', null, [{ call: { call_id: 'c1', name: 'read_thread', arguments: '{"thread_id":"t-1"}' }, output: MAIL, source_taint: 'external' }], 1);
    expect(JSON.stringify(state.storage.sql.exec('SELECT output FROM turn_tool_rounds').toArray())).toContain(READING);
    expect(await storeNamed(state, 'turn_tool_rounds')!.run([READING])).toBe(0);
    const rows = JSON.stringify(state.storage.sql.exec('SELECT args_json, output FROM turn_tool_rounds').toArray());
    expect(rows).not.toContain('47 bpm');
    expect(rows).toContain('recheck Friday');
  });
});

it('a forget reaches a reading kept whole in an approved call\'s result, and leaves the rest of the fact', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('forget-health-approved-call')), async (_instance, state) => {
    const inbox = inboxStore(state.storage.sql);
    keepApprovedCall(inbox, { intentId: 'approval:appr-9:apply', server: 'Fixture Clinic', tool: 'latest_note', state: 'done', result: MAIL, at: 1 });
    keepApprovedCall(inbox, { intentId: 'approval:appr-10:apply', server: 'Fixture CRM', tool: 'list_rows', state: 'done', result: '{"rows":[]}', at: 2 });
    const bodies = () => state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox_facts WHERE kind = 'approved_call' ORDER BY seq").toArray().map(row => row.body);
    expect(bodies()[0]).toContain(READING);
    const store = storeNamed(state, 'approved_calls');
    expect(store).toBeDefined();
    expect(await store!.run([READING])).toBe(0);
    const [kept, other] = bodies();
    expect(kept).not.toContain('47 bpm');
    expect(kept).toContain('recheck Friday');
    expect(JSON.parse(kept!)).toMatchObject({ kind: 'approved_call', approval_id: 'appr-9', server: 'Fixture Clinic' });
    expect(other).toBe(JSON.stringify({ kind: 'approved_call', approval_id: 'appr-10', server: 'Fixture CRM', tool: 'list_rows', state: 'done', result: '{"rows":[]}' }));
  });
});
