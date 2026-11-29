import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { forgetWakeReasons } from '../src/tasks/loop-run';
import type { ForgetStore } from '../src/memory/forget-purge';

const { OwnerDO } = await import('../src/channels/owner-do');

// wake_outcomes: the retired general wake left one outcome row per run, keeping the reason the run gave, which is Waldo's own
// wording and may name a person or quote a mail. Until the table is dropped, a forget (the owner DO's forget_memory redaction)
// clears a reason that carries the forgotten text; the row stays.
const NOW = Date.parse('2026-11-28T10:00:00Z');
// The table and a row as an older release wrote them.
const seed = (sql: SqlStorage, id: string, reason: string) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS wake_outcomes (id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, outcome TEXT NOT NULL,
    reason TEXT, tools TEXT NOT NULL, outside INTEGER NOT NULL, model TEXT, calls INTEGER, tokens_in INTEGER, tokens_cached INTEGER, tokens_out INTEGER, usd REAL)`);
  sql.exec("INSERT INTO wake_outcomes (id, at, kind, ref, outcome, reason, tools, outside) VALUES (?, ?, 'look', 'cadence', 'nothing', ?, '[]', 1)", id, NOW, reason);
};
describe('a forget reaches the wake outcome rows', () => {
  it('a forget clears a reason that carries the forgotten text, and leaves the others and the rows', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('wake-outcomes-book')), async (_instance, state) => {
      seed(state.storage.sql, 'w1', 'Nothing new on the plate.');
      seed(state.storage.sql, 'w2', 'Waiting on Priya Marsh to reply about the lease.');
      expect(forgetWakeReasons(state.storage.sql, ['priya marsh'])).toBe(0);
      expect(state.storage.sql.exec('SELECT id, reason FROM wake_outcomes ORDER BY id').toArray()).toEqual([{ id: 'w1', reason: 'Nothing new on the plate.' }, { id: 'w2', reason: null }]);
    });
  });

  it('with no table, a forget reads nothing and creates nothing', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('wake-outcomes-none')), async (_instance, state) => {
      expect(forgetWakeReasons(state.storage.sql, ['priya marsh'])).toBe(0);
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'wake_outcomes'").toArray()).toEqual([]);
    });
  });

  it('the forget purge job reaches it: wake_outcomes is in the owner object\'s one list of stores a forget cleans', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('wake-outcomes-forget-stores')), async (_instance, state) => {
      seed(state.storage.sql, 'w1', 'Waiting on Priya Marsh to reply about the lease.');
      const owner = new OwnerDO(state, { ...env, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined } as never);
      const stores = (owner as unknown as { forgetStores(): ForgetStore[] }).forgetStores();
      expect(stores.map(store => store.name)).toContain('wake_reasons');
      for (const store of stores) await store.run(['Priya Marsh']);
      expect(JSON.stringify(state.storage.sql.exec('SELECT * FROM wake_outcomes').toArray())).not.toContain('Priya');
    });
  });
});
