import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { approvalDesk } from '../src/channels/approvals';
import { appCaller } from '../src/channels/surfaces/app';

// A card keeps the run that raised it and the call in that run, the pair a decision is matched back by. A call id is only
// kept with its run, and only one fit to be a key. Synthetic cards only.
const message = (key: string) => ({ channel: 'whatsapp' as const, content: 'On my way.', idempotency_key: key.repeat(64) });

describe('the call a card came from', () => {
  it('is kept beside its run, never without one, and only when it is a plain id', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`card-call-${crypto.randomUUID()}`)), async (_instance, state) => {
      let run: string | undefined = 'loop_run_7', n = 0;
      const desk = approvalDesk(state.storage.sql, { owner: 7_000_000_000_004, surface: 'app', call: appCaller(), newId: () => `call${++n}`, now: () => Date.now(), timezone: 'UTC',
        log: () => {}, google: async () => null, currentRunRef: () => run });
      const row = (id: string) => ({ ...state.storage.sql.exec<{ origin_run_ref: string | null; origin_call: string | null }>('SELECT origin_run_ref, origin_call FROM ledger WHERE id = ?', id).one() });
      expect(row(await desk.proposeSendMessage(message('a'), { call: 'toolu_01' }))).toEqual({ origin_run_ref: 'loop_run_7', origin_call: 'toolu_01' });
      expect(row(await desk.proposeSendMessage(message('b')))).toEqual({ origin_run_ref: 'loop_run_7', origin_call: null });
      expect(row(await desk.proposeSendMessage(message('c'), { call: 'bad\nid' }))).toEqual({ origin_run_ref: 'loop_run_7', origin_call: null });
      expect(row(await desk.proposeSendMessage(message('d'), { call: 'x'.repeat(257) }))).toEqual({ origin_run_ref: 'loop_run_7', origin_call: null });
      run = undefined;
      expect(row(await desk.proposeSendMessage(message('e'), { call: 'toolu_02' }))).toEqual({ origin_run_ref: null, origin_call: null });
    });
  });
});
