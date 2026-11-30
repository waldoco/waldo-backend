import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { applyIngress } from '../src/ingress/convert';
import { consumeIngress, enqueueIngress, type IngressMessage } from '../src/ingress/queue';
import { inboxStore } from '../src/inbox/store';
import { loopInboxPort } from '../src/inbox/loop-port';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { runLoopTimer, seedLoop, type OneLoopDeps, type OutcomeRow } from '../src/tasks/one-loop';
import { runLease } from '../src/tasks/run-lease';
import { ensureSchema } from '../src/tracer/schema';
import type { MailCursor } from '../src/inbox/mail';
import { sends } from './helpers/run-end';

const ZONE = 'Asia/Kolkata';
const T0 = zonedMinute('2026-11-30', 7 * 60, ZONE);

describe('one trace from webhook to delivery', () => {
  it('the trace id a webhook is queued under is on the inbox fact and on the run outcome whose run id the delivery carries', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('ingress-trace')), async (_i, state) => {
      ensureSchema(state.storage);
      const sql = state.storage.sql, store = inboxStore(sql, () => T0);
      // Webhook: verified, then queued; the queue hands the message back to the consumer.
      const queued: IngressMessage[] = [];
      const enqueued = await enqueueIngress({ send: async body => { queued.push(body); } }, { do_name: 'o1', source: 'gmail', dedupe_key: 'gmail:a@example.com:102', received_at: T0, payload: { account: 'a@example.com', history_id: '102' } });
      expect(enqueued.state).toBe('queued');
      const traceId = (enqueued as { trace_id: string }).trace_id;
      const cursors = new Map<string, MailCursor>([['a@example.com', { history_id: '100' }]]);
      const google = { mailFactsPage: async () => ({ state: 'page' as const, items: [{ id: 'm1', thread_id: 't1', from: 'b@example.com', subject: 'Contract', snippet: 'x', at: '2026-11-30T01:00:00Z', labels: ['INBOX'], history_id: '101' }], states: [], next_page_token: null, history_id: '102' }) };
      await consumeIngress({ messages: queued.map((body, n) => ({ id: String(n), body, attempts: 1, ack: () => undefined, retry: () => undefined })) }, async (_doName, messages) => {
        await applyIngress(messages, { inbox: store, google: async () => google, mailCursors: { get: (a: string) => cursors.get(a) ?? null, set: (a: string, c: MailCursor) => { cursors.set(a, c); } },
          calendarTokens: { get: () => null, set: () => undefined }, mailBaseline: async () => '1', calendarFrom: () => 0, calendarChannel: () => null,
          admitWhatsApp: async () => undefined, admitIMessageTurn: async () => undefined, admitAgentMail: async () => undefined, healthSamples: async () => undefined } as unknown as Parameters<typeof applyIngress>[1]);
      }, () => undefined, 5);
      expect(store.listSince(0, 10).facts.map(fact => fact.trace_id)).toEqual([traceId]);
      // The brain's run reads that fact; its outcome names the trace, and the delivery carries the run's id.
      const rows: OutcomeRow[] = [], outbox = memoryOutbox();
      // The run is the day's Brief at 07:30.
      const clock = { now: T0 };
      const scheduler = new Scheduler(sql, state.storage, { ...productionDeps(), now: () => clock.now });
      let id = 0;
      const deps: OneLoopDeps = {
        jobs: loopJobs(sql, scheduler, () => clock.now), lease: runLease(sql, () => clock.now), inbox: loopInboxPort(store), told: memoryToldToday(), outbox,
        life: { summary: () => 'Life model: nothing yet.', goals: () => '' }, now: () => clock.now, zone: () => ZONE, localNow: () => '2026-11-30T07:00', notes: () => '',
        standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null,
        run: async () => sends('The contract mail is in.'), record: row => { rows.push(row); }, newId: () => String(++id),
      };
      await seedLoop(deps);
      clock.now = zonedMinute('2026-11-30', 450, ZONE);
      await scheduler.dispatchDue({ loop_run: async entry => { await runLoopTimer(deps, entry.payload_refs.id!); } });
      const spoke = rows.find(row => row.outcome === 'speak');
      expect(spoke?.ingress_traces).toEqual([traceId]);
      expect(outbox.sent.map(send => send.runId)).toEqual([spoke!.trace]);
    });
  });
});
