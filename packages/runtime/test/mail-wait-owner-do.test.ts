// Mail Waldo set to wait wakes no run through the real owner object; mail from the owner's people, mail Waldo did not name and
// the next run's read are unchanged. No model runs here: this proves what wakes a run, not what a run decides.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { OwnerDO } from '../src/channels/owner-do';
import { mailFactInput } from '../src/inbox/mail';
import { inboxStore } from '../src/inbox/store';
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
      const clear = () => state.storage.sql.exec("UPDATE loop_timer_notes SET status = 'done' WHERE kind = 'facts'");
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
});
