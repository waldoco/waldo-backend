import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxDedupeKey } from '@waldo/contracts';
import { inboxStore } from '../src/inbox/store';
import type { ForgetStore } from '../src/memory/forget-purge';

const { OwnerDO } = await import('../src/channels/owner-do');

// inbox_facts holds each chat fact's words, the owner's and Waldo's, as the transcript held them; a forget reaches them there
// as it reaches the transcript.
describe('a forget reaches the chat the next run is told', () => {
  it('the forget purge job redacts the forgotten words in a chat fact and leaves the rest of it', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('chat-facts-forget')), async (_instance, state) => {
      inboxStore(state.storage.sql).append({ dedupe_key: inboxDedupeKey.chat('reply-1'), occurred_at: 1_000,
        body: { kind: 'chat', surface: 'app', owner: 'Call Priya Marsh about the lease.', waldo: 'I will remind you to call Priya Marsh at five.', refs: ['1', '2'] } });
      const owner = new OwnerDO(state, { ...env, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined } as never);
      for (const store of (owner as unknown as { forgetStores(): ForgetStore[] }).forgetStores()) await store.run(['Priya Marsh']);
      const [body] = state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox_facts WHERE kind = 'chat'").toArray().map(row => JSON.parse(row.body) as { owner: string; waldo: string; refs: string[] });
      expect(JSON.stringify(body)).not.toContain('Priya');
      expect(body).toMatchObject({ owner: expect.stringContaining('about the lease.'), waldo: expect.stringContaining('at five.'), refs: ['1', '2'] });
    });
  });
});
