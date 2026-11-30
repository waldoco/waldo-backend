import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { OwnerDO } from '../src/channels/owner-do';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';

// In the owner object: with the one loop on, the owner's decision on a card the brain raised lands in the loop inbox and pulls
// the loop's run to now; with it off, the desk writes no fact. No model call: the card is raised and decided directly.
type Desk = { proposeSendMessage(p: object): Promise<string>; decide(id: string, action: 's', trace: string): Promise<unknown> };
const withOwner = (name: string, oneLoop: '0' | '1', run: (desk: Desk, sql: SqlStorage) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`${name}-${crypto.randomUUID()}`)), async (instance, state) => {
    const poolAlarm = vi.spyOn(instance as InstanceType<typeof OwnerDO>, 'alarm').mockResolvedValue(undefined);
    claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
    state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    const owner = new OwnerDO(state, { ...env, TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TELEGRAM_ID: undefined, ONE_LOOP: oneLoop } as never);
    try { await run((owner as unknown as { setup(c: string): { desk: Desk } }).setup('app').desk, state.storage.sql); }
    finally { await state.storage.deleteAlarm(); poolAlarm.mockRestore(); }
  });
const card = { channel: 'whatsapp', content: 'Running late.', idempotency_key: 'f'.repeat(64) };
const approvalFacts = (sql: SqlStorage) => sql.exec<{ body: string }>("SELECT body FROM inbox_facts WHERE dedupe_key LIKE 'approval:%'").toArray().map(row => JSON.parse(row.body) as { state: string; approval_id: string });

describe('approval facts in the owner object', () => {
  it('one loop on: a skip lands as a fact and pulls the loop run to now', async () => {
    await withOwner('approval-facts-on', '1', async (desk, sql) => {
      const id = await desk.proposeSendMessage(card);
      const before = Date.now();
      await desk.decide(id, 's', 'test');
      expect(approvalFacts(sql)).toEqual([expect.objectContaining({ approval_id: id, state: 'skipped' })]);
      const runs = sql.exec<{ due_at: number }>("SELECT due_at FROM schedule WHERE kind = 'loop_run'").toArray();
      expect(runs.some(row => row.due_at <= Date.now() && row.due_at >= before - 1_000)).toBe(true);
    });
  });

  it('one loop off: the desk writes no fact', async () => {
    await withOwner('approval-facts-off', '0', async (desk, sql) => {
      const id = await desk.proposeSendMessage(card);
      await desk.decide(id, 's', 'test');
      expect(approvalFacts(sql)).toEqual([]);
    });
  });
});
