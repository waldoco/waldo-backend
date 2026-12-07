import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { ConversationEntry } from '@waldo/contracts';
import { withChatFacts } from '../src/channels/chat-facts';
import { episodeIndex } from '../src/channels/episodes';
import { inboxStore } from '../src/inbox/store';
import { loopFact } from '../src/inbox/loop-port';

const entry = (id: string, parentId: string | null) => ({ id, parentId, surface: 'app' }) as ConversationEntry;
const chatFacts = (sql: SqlStorage) => sql.exec<{ body: string }>("SELECT body FROM inbox_facts WHERE kind = 'chat' ORDER BY seq").toArray().map(row => JSON.parse(row.body) as Record<string, unknown>);

describe('a chat fact', () => {
  it('an exchange longer than a stored row carries no words, says so, and names the rows that hold them whole', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('chat-facts-paged')), async (_instance, state) => {
      const sql = state.storage.sql, inbox = inboxStore(sql);
      const index = withChatFacts(episodeIndex(sql), sql, fact => { inbox.append(fact); });
      const pasted = 'The lease text, clause by clause. '.repeat(40_000);
      index.add('owner-1', 'owner', pasted, 1_000);
      index.add('reply-1', 'waldo', 'Read it: clause 14 is the break.', 1_001);
      index.replied!(entry('reply-1', 'owner-1'), 1_001);
      const [fact] = chatFacts(sql);
      expect(fact).toMatchObject({ kind: 'chat', owner: '', waldo: '', paged: true, refs: [expect.any(String), expect.any(String)] });
      const row = inbox.withKey('chat:reply-1');
      const shown = loopFact(row!);
      expect(shown.summary).toContain('read each row by ref');
      const opened = sql.exec<{ text: string }>('SELECT text FROM episodes WHERE rowid = ?', Number((fact!.refs as string[])[0])).one().text;
      expect(opened).toBe(pasted);
    });
  });

  it('a long burst of the owner\'s messages keeps a ref to every row it wrote', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('chat-facts-burst')), async (_instance, state) => {
      const sql = state.storage.sql;
      const index = withChatFacts(episodeIndex(sql), sql, fact => { inboxStore(sql).append(fact); });
      for (let n = 0; n < 250; n += 1) index.add(`owner-${n}`, 'owner', `Item ${n} for the packing list.`, 1_000 + n);
      index.add('reply-1', 'waldo', 'All 250 are on the list.', 2_000);
      index.replied!(entry('reply-1', 'owner-249'), 2_000);
      const [fact] = chatFacts(sql);
      expect((fact!.refs as string[]).length).toBe(251);
      expect(fact!.owner).toContain('Item 0 for the packing list.');
    });
  });

  it('a second message from Waldo after the owner\'s words were answered writes no second fact', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('chat-facts-second')), async (_instance, state) => {
      const sql = state.storage.sql;
      const index = withChatFacts(episodeIndex(sql), sql, fact => { inboxStore(sql).append(fact); });
      index.add('owner-1', 'owner', 'Is the deck out?', 1_000);
      index.add('reply-1', 'waldo', 'It went out at nine.', 1_001);
      index.replied!(entry('reply-1', 'owner-1'), 1_001);
      index.add('reply-2', 'waldo', 'Priya opened it.', 1_002);
      index.replied!(entry('reply-2', 'owner-1'), 1_002);
      expect(chatFacts(sql)).toEqual([expect.objectContaining({ owner: 'Is the deck out?', waldo: 'It went out at nine.' })]);
    });
  });
});
