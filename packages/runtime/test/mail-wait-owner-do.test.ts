// Mail Waldo set to wait wakes no run through the real owner object; mail from the owner's people, mail Waldo did not name and
// the next run's read are unchanged. No model runs here: this proves what wakes a run, not what a run decides.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { OwnerDO } from '../src/channels/owner-do';
import { mailFactInput } from '../src/inbox/mail';
import { loopInboxPort, senderNote } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';
import { loopBook } from '../src/channels/loops';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';

const mail = (id: string, from: string, labels: string[]) => mailFactInput('owner@example.com', { id, thread_id: `t-${id}`, from, subject: `subject ${id}`, snippet: 'first lines', at: new Date().toISOString(), labels, history_id: '7' });

describe('mail that waits for the next run', () => {
  it('held mail arms no facts run, the owner\'s people and unnamed mail still wake one, and every mail stays in the inbox', async () => {
    const name = 'mail-wait-owner-do';
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      claimStore(state.storage.sql);
      ensureSchema(state.storage);
      state.storage.kv.put('do_name', name);
      const owner = new OwnerDO(state, { ...env, WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
      const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      const armed = () => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM loop_timer_notes WHERE kind = 'facts' AND status = 'armed'").one().n;
      const clear = () => { state.storage.sql.exec("DELETE FROM schedule WHERE id IN (SELECT id FROM loop_timer_notes WHERE kind = 'facts')"); state.storage.sql.exec("DELETE FROM loop_timer_notes WHERE kind = 'facts'"); };
      const settle = () => new Promise(resolve => setTimeout(resolve, 0));
      try {
        expect(await owner.appendFacts([mail('m1', 'Shop <offers@shop.example>', ['INBOX', 'CATEGORY_PROMOTIONS'])])).toBe(1);
        await settle();
        expect(armed()).toBe(1);
        clear();

        jobs.setMailWait({ labels: ['CATEGORY_PROMOTIONS'], senders: ['@digest.example'], owner_mail_actions: false });
        expect(await owner.appendFacts([mail('m2', 'Shop <offers@shop.example>', ['INBOX', 'CATEGORY_PROMOTIONS']), mail('m3', 'Weekly <hi@digest.example>', ['INBOX'])])).toBe(2);
        await settle();
        expect(armed()).toBe(0);

        state.storage.sql.exec("INSERT INTO entities (kind, name, addresses, created_at, last_seen_at) VALUES ('person', 'Priya', '[\"priya@shop.example\"]', '2030-01-01', '2030-01-01')");
        expect(await owner.appendFacts([mail('m4', 'Priya <priya@shop.example>', ['INBOX', 'CATEGORY_PROMOTIONS'])])).toBe(1);
        await settle();
        expect(armed()).toBe(1);
        clear();

        expect(await owner.appendFacts([mail('m5', 'Sam <sam@elsewhere.example>', ['INBOX', 'CATEGORY_PERSONAL'])])).toBe(1);
        await settle();
        expect(armed()).toBe(1);

        expect(inboxStore(state.storage.sql).listSince(0, 10).facts.map(fact => fact.body?.kind === 'mail' ? fact.body.message_id : null)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
      } finally { await state.storage.deleteAlarm(); }
    });
  });

  it('each mail the run reads shows the person the sender is in People and an open loop on its thread', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-sender-note')), async (_instance, state) => {
      const sql = state.storage.sql;
      claimStore(sql);
      loopBook(sql, { newId: () => 'loop-1', now: Date.now });
      sql.exec("INSERT INTO claims (kind, text, source, evidence, origin, status, created_at, last_seen_at, seen_count) VALUES ('fact', 'Varun leads the seed round.', 'stated', 'synthetic note', 'owner', 'active', '2030-01-01', '2030-01-01', 1)");
      const claim = sql.exec<{ id: number }>('SELECT MAX(id) AS id FROM claims').one().id;
      sql.exec("INSERT INTO entities (kind, name, ring, addresses, created_at, last_seen_at) VALUES ('person', 'Varun', 'inner', '[\"varun@fund.example\"]', '2030-01-01', '2030-01-01')");
      const person = sql.exec<{ id: number }>("SELECT id FROM entities WHERE name = 'Varun'").one().id;
      sql.exec("INSERT INTO claim_links (claim_id, entity_id, role, relation) VALUES (?, ?, 'subject', 'investor')", claim, person);
      sql.exec("INSERT INTO loops (id, title, due, status, created_at) VALUES ('loop-1', 'Send Varun the revised deck', NULL, 'open', 1)");
      sql.exec("INSERT INTO observed_mail (source_ref, thread_id, observed_at, message_id) VALUES ('ref-1', 't-v1', 1, 'v1')");
      sql.exec("INSERT INTO loop_mail_sources (loop_id, source_ref) VALUES ('loop-1', 'ref-1')");
      const inbox = inboxStore(sql);
      inbox.append(mail('v1', 'Varun <varun@fund.example>', ['INBOX']));
      inbox.append(mail('n1', 'News <hi@digest.example>', ['INBOX', 'CATEGORY_PROMOTIONS']));
      const [fromVarun, fromNews] = loopInboxPort(inbox, undefined, undefined, senderNote(sql)).since(null, 10).facts;
      expect(fromVarun!.summary).toContain('(in People as Varun (inner, investor); open loop on this thread: "Send Varun the revised deck")');
      expect(fromNews!.summary).not.toContain('in People');
    });
  });
});
