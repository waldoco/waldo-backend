import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { forgetHomeCard, homeCardBook } from '../src/channels/home-card';
import { forgetWaldoNotes, waldoNotesBook } from '../src/channels/waldo-notes';
import type { Claim } from '../src/memory/claims';
import { firstReport } from '../src/output/first-report';
import { forgetUntold, forgetWakeReasons, untoldBook } from '../src/tasks/loop-run';

// Owner ruling, 30 November 2026 (CONTEXT_SWEEP N44): a forget matches the forgotten words as whole words in any case, the one
// matcher forget_memory uses for claims, never a substring: forgetting "Ann" leaves "annual" everywhere. Synthetic text only.
const AT = '2026-11-30T10:00:00Z';
const inDo = (name: string, work: (sql: SqlStorage, storage: DurableObjectStorage) => void) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`forget-whole-words-${name}`)), async (_i, state) => work(state.storage.sql, state.storage));

describe('a forget matches whole words in every store, never a substring', () => {
  it('the changes not yet told', async () => {
    await inDo('untold', sql => {
      const book = untoldBook(sql);
      book.add(['Moved the annual review to Friday', 'Reminder set: call ANN about the lease']);
      forgetUntold(sql, ['Ann']);
      expect(book.read().map(row => row.line)).toEqual(['Moved the annual review to Friday']);
    });
  });

  it('the retired wake reasons', async () => {
    await inDo('reasons', sql => {
      sql.exec(`CREATE TABLE wake_outcomes (id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, outcome TEXT NOT NULL,
        reason TEXT, tools TEXT NOT NULL, outside INTEGER NOT NULL)`);
      for (const [id, reason] of [['a', 'The annual plan is due'], ['b', 'Ann asked about the lease']]) sql.exec("INSERT INTO wake_outcomes VALUES (?, 1, 'look', 'cadence', 'nothing', ?, '[]', 0)", id, reason);
      forgetWakeReasons(sql, ['ann']);
      expect(sql.exec('SELECT id, reason FROM wake_outcomes ORDER BY id').toArray()).toEqual([{ id: 'a', reason: 'The annual plan is due' }, { id: 'b', reason: null }]);
    });
  });

  it('the first report', async () => {
    await inDo('report', sql => {
      const claim = (id: number, text: string) => ({ id, kind: 'fact', text, source: 'stated', last_seen_at: AT }) as unknown as Claim;
      const report = firstReport(sql);
      report.take([claim(1, 'Plans the annual offsite'), claim(2, 'Ann is their landlord')], Date.parse(AT));
      report.forget(['Ann']);
      const kept = JSON.parse(sql.exec<{ claims_json: string }>('SELECT claims_json FROM first_report').one().claims_json) as { id: number }[];
      expect(kept.map(entry => entry.id)).toEqual([1]);
    });
  });

  it('the home card and Waldo\'s notes', async () => {
    await inDo('card-notes', (sql, storage) => {
      const card = homeCardBook(sql), notes = waldoNotesBook(sql);
      card.write({ card_id: 'home:1', text: 'The annual review is at 5.', written_at: 1, day: '2026-11-30', outside: false });
      notes.write({ text: 'Annual review prep is on track.', revision: 0, by: 'waldo', outside: false, at: AT });
      forgetHomeCard(sql, ['Ann']);
      forgetWaldoNotes(storage, ['Ann'], AT);
      expect(card.read()?.text).toBe('The annual review is at 5.');
      expect(notes.read().text).toBe('Annual review prep is on track.');
      forgetHomeCard(sql, ['annual review']);
      forgetWaldoNotes(storage, ['ANNUAL REVIEW'], AT);
      expect(card.read()).toBeNull();
      expect(notes.read().text).toBe('');
    });
  });
});
