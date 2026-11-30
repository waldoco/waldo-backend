// Meta refuses, for the 24-hour window, a send our own window check let through: at the send itself, or by a failed status
// after it accepted the message. For an owner whose only surface is WhatsApp the final outbox keeps custody of the refused
// record: it waits pending with its id, expiry and receipts, goes out once when the owner writes, and its producer records it
// only once Meta reports it reached the phone, the one evidence a later refusal cannot contradict. One that went stale
// meanwhile expires unsent.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { traceBook } from '../src/channels/harness';
import { standingOrderBook } from '../src/channels/standing-orders';
import type { LLMGatewayRequest } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';
import { drainWhatsAppTurns } from './helpers/whatsapp-drain';

const REPORT = 'Checked the forecast: dry all day.';
const REPLY_KNOCK = 'template:waldo_update_ready';
const model = vi.hoisted(() => ({ report: null as string | null }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: LLMGatewayRequest) {
    const asked = request.request.messages.at(-1)?.content ?? '';
    const text = asked.includes('[Standing order due now') ? model.report ?? REPORT : 'Noted.';
    return { ok: true as const, data: { model: request.request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '7b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d';
const SUBJECT = '15550003333';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const whatsapp = { WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id', WHATSAPP_REENGAGE_TEMPLATE: 'waldo_update_ready', WHATSAPP_REENGAGE_TEMPLATE_LANGUAGE: 'en', WHATSAPP_PROACTIVE_TEMPLATE: 'waldo_proactive_update', WHATSAPP_PROACTIVE_TEMPLATE_LANGUAGE: 'en' };
const HOUR = 60 * 60_000;
const REPORT_ID = expect.stringMatching(/^standing-order:order:ord1:\d+$/);

// Meta refuses a text in `refuse` at the send itself with 131047, as when its clock closed the window before ours.
// `knockStall` holds the next template send open until the test releases it, so a request can land while a pass waits on it.
const wire = { events: [] as string[], wamid: 0, refuse: new Set<string>(), knockStall: null as null | { reached: () => void; until: Promise<void> } };
beforeEach(() => {
  model.report = null; wire.events = []; wire.wamid = 0; wire.refuse = new Set(); wire.knockStall = null;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (url === 'https://graph.facebook.com/v26.0/fictional-phone-id/messages') {
      const body = JSON.parse(String(init?.body)) as { to: string; type: string; template?: { name: string }; text?: { body: string } };
      if (body.text && wire.refuse.has(body.text.body)) {
        wire.events.push(`refused:${body.text.body}`);
        return Response.json({ error: { message: 'Re-engagement message', type: 'OAuthException', code: 131047 } }, { status: 400 });
      }
      wire.events.push(body.type === 'template' ? `template:${body.template!.name}` : `text:${body.text!.body}`);
      wire.wamid += 1;
      if (body.type === 'template' && wire.knockStall) { const stall = wire.knockStall; wire.knockStall = null; stall.reached(); await stall.until; }
      return Response.json({ messaging_product: 'whatsapp', contacts: [{ input: body.to, wa_id: body.to.replace(/^\+/, '') }], messages: [{ id: `wamid.out.${wire.wamid}` }] });
    }
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

let startedAt = '';
type Record = { id: string; status: string; reason?: string; failure?: string; providerMessageIds?: (string | null)[] };
type Run = { status: string; summary: string | null };

// Unless a test says otherwise the owner last wrote an hour ago, so by our clock the window is open. Only what a test schedules
// fires.
const owned = async (name: string, script: (steps: Readonly<{
  alarms(passes: number): Promise<void>;
  reply(): Promise<void>;
  // Runs the step with the clock moved forward, as when the owner next writes much later.
  later<T>(ms: number, step: () => Promise<T>): Promise<T>;
  order(): Promise<void>;
  // The order is cancelled after its report is queued, so no later report replaces that one.
  endOrder(): void;
  // Meta's status callbacks, as the webhook forwards them: a 131047 refusal, evidence the message reached the phone
  // (delivered, read or played), or any other failure.
  // A failure may carry Meta's first numeric error code, as the webhook forwards it.
  status(kind: 'refused' | 'delivered' | 'failed', ids: readonly (string | null)[], at?: number, code?: number): Promise<void>;
  // The same report, answered without waiting for the owner's queue (which a stalled pass holds).
  report(kind: 'delivered', ids: readonly (string | null)[]): Promise<void>;
  settled(): Promise<void>;
  // The message ids of the one record in the outbox, by part.
  ids(): (string | null)[];
  texts(): string[];
  held(): string[];
  forget(text: string): Promise<boolean | string>;
  runs(): Run[];
  outbox(): Record[];
  // The lines waiting for the owner's next turn about what did not reach them.
  notes(): string[];
  // The recorded endings of Waldo-first sends, and the ledger the next run reads.
  sends(): { [key: string]: unknown }[];
  ledger(): Promise<string>;
}>) => Promise<void>, wrote = HOUR, switches: Readonly<{ [name: string]: string }> = {}) => {
  // Each start gets its own owner, since every scenario runs once per start.
  const doName = `${name}-${startedAt}`;
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(doName)), async (_instance, state) => {
    claimStore(state.storage.sql);
    ensureSchema(state.storage);
    traceBook(state.storage.sql);
    state.storage.kv.put('do_name', doName);
    state.storage.kv.put('whatsapp_subject', SUBJECT);
    state.storage.kv.put('wa_last_inbound_ms', Date.now() - wrote);
    const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
    const owner = new OwnerDO(state, { ...env, ...directory, ...whatsapp, ...switches, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
    const turn = vi.spyOn(owner as unknown as { turn(): Promise<void> }, 'turn').mockImplementation(async () => { wire.events.push('turn'); });
    const records = () => state.storage.kv.get<Record[]>('telegram_final_outbox_v1') ?? [];
    const settled = async () => {
      await drainWhatsAppTurns(owner);
      await (owner as unknown as { serial(work: () => Promise<void>): Promise<void> }).serial(async () => undefined);
    };
    let seq = 0;
    try {
      await script({
        // A queued record falls due 250 ms after it is written, so each pass waits that out. The wake a pass armed is cleared
        // first, so the platform does not run this object's alarm on its own meanwhile.
        alarms: async passes => { for (let pass = 0; pass < passes; pass++) { await owner.alarm(); await state.storage.deleteAlarm(); await new Promise(resolve => setTimeout(resolve, 300)); } },
        reply: async () => {
          seq += 1;
          const response = await owner.fetch(new Request('https://telegram-owner/whatsapp-admit', {
            method: 'POST', headers: { 'x-waldo-whatsapp-subject': SUBJECT },
            body: JSON.stringify({ messages: [{ from: SUBJECT, id: `wamid.in.${seq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'hi' } }] }),
          }));
          expect(response.status).toBe(200);
          await settled();
        },
        later: async (ms, step) => {
          const now = Date.now;
          Date.now = () => now() + ms;
          try { return await step(); } finally { Date.now = now; }
        },
        // A daily order set an hour ago for half an hour ago, so its first run is due now.
        order: async () => {
          const clock = { timezone: 'UTC', now: () => new Date(Date.now() - HOUR) };
          const at = new Date(Date.now() - 30 * 60_000).toISOString().slice(11, 16);
          await standingOrderBook(state.storage.sql, scheduler, clock, () => 'ord1').set({ scope: 'check the forecast', trigger: 'daily', at, gate: 'act_and_report', escalation: 'log_only' });
        },
        endOrder: () => { state.storage.sql.exec("DELETE FROM schedule WHERE kind = 'standing_order'"); },
        status: async (kind, ids, at = Date.now(), code) => {
          const response = await owner.fetch(new Request('https://telegram-owner/whatsapp-status', {
            method: 'POST', headers: { 'x-waldo-whatsapp-subject': SUBJECT }, body: JSON.stringify({ [kind]: ids.map(id => ({ id, at, ...(code === undefined ? {} : { code }) })) }),
          }));
          expect(response.status).toBe(200);
          await settled();
        },
        report: async (kind, ids) => {
          const response = await owner.fetch(new Request('https://telegram-owner/whatsapp-status', {
            method: 'POST', headers: { 'x-waldo-whatsapp-subject': SUBJECT }, body: JSON.stringify({ [kind]: ids.map(id => ({ id, at: Date.now() })) }),
          }));
          expect(response.status).toBe(200);
        },
        settled,
        ids: () => { expect(records()).toHaveLength(1); return records()[0]!.providerMessageIds ?? []; },
        texts: () => wire.events.filter(event => event.startsWith('text:')).map(event => event.slice('text:'.length)),
        notes: () => [...state.storage.kv.list<{ text: string }>({ prefix: 'delivery_note:' })].map(([, note]) => note.text),
        sends: () => [...state.storage.kv.list<{ [key: string]: unknown }>({ prefix: 'send_outcome:' })].map(([, row]) => row),
        ledger: () => (owner as unknown as { setup(channel: string): { ledger(): Promise<string> } }).setup('whatsapp').ledger(),
        held: () => [...state.storage.kv.list<{ body: { text: string } }>({ prefix: 'wa_held:' })].map(([, record]) => record.body.text),
        forget: async text => {
          const memory = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
          memory.add({ kind: 'fact', text, source: 'stated', evidence: `"${text}"`, origin: 'owner' }, new Date().toISOString());
          const runtime = (owner as unknown as { setup(channel: string): { act(input: { action: 'spot.forget'; id: string; value: string }): Promise<boolean | string> } }).setup('whatsapp');
          return runtime.act({ action: 'spot.forget', id: String(memory.claims()[0]!.id), value: '' });
        },
        runs: () => state.storage.sql.exec<Run>("SELECT status, summary FROM background_runs WHERE kind = 'standing_order' ORDER BY started_at").toArray(),
        outbox: () => records().map(({ id, status, reason, failure, providerMessageIds }) => ({ id, status, ...(reason ? { reason } : {}), ...(failure ? { failure } : {}), ...(providerMessageIds ? { providerMessageIds } : {}) })),
      });
    } finally { await state.storage.deleteAlarm(); turn.mockRestore(); }
  });
};

// The clock is pinned. A scenario's order falls due half an hour before the current time, and some expect its report to wait
// past the end of that day. One start on each side of midnight covers a day change. Each alarm pass waits out the 250 ms a queued record
// takes to fall due, so these run past the 5 s default.
describe.each([['just after midnight', '2026-10-22T00:30:00Z'], ['just before midnight', '2026-10-21T23:30:00Z']])('a WhatsApp send Meta refuses for the window our check let through (%s)', { timeout: 20_000 }, (_side, start) => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(start), shouldAdvanceTime: true }); startedAt = start; });
  afterEach(() => { vi.useRealTimers(); });
  it('a report refused at the send waits in the outbox, goes out once on the reply, and is recorded only when Meta says it arrived', async () => {
    await owned('wa-refused-at-send', async ({ alarms, reply, order, status, ids, texts, held, runs, outbox }) => {
      wire.refuse.add(REPORT);
      await order();
      await alarms(3);
      // Meta's refusal closes the window: one knock, and the report stays in the outbox's custody, not the held store.
      expect(wire.events).toEqual([`refused:${REPORT}`, REPLY_KNOCK]);
      expect(held()).toEqual([]);
      expect(outbox()).toEqual([{ id: REPORT_ID, status: 'pending', reason: 'window_refused' }]);
      expect(runs()).toEqual([{ status: 'running', summary: null }]);
      // Later passes neither send nor knock again while the window is closed.
      await alarms(2);
      expect(wire.events).toEqual([`refused:${REPORT}`, REPLY_KNOCK]);

      wire.refuse.delete(REPORT);
      await reply();
      expect(wire.events).toEqual([`refused:${REPORT}`, REPLY_KNOCK, `text:${REPORT}`, 'turn']);
      // Meta accepted it; that alone is not a delivery a later refusal could not undo.
      expect(outbox()).toMatchObject([{ id: REPORT_ID, status: 'accepted' }]);
      expect(runs()).toEqual([{ status: 'running', summary: null }]);

      await status('delivered', ids());
      expect(outbox()).toMatchObject([{ id: REPORT_ID, status: 'delivered' }]);
      expect(runs()).toEqual([{ status: 'completed', summary: 'order reported' }]);
      await alarms(2);
      expect(texts()).toEqual([REPORT]);
    });
  });

  it('a report Meta accepted and then refused by status goes back to the outbox, out once on the reply, recorded only on arrival', async () => {
    await owned('wa-refused-by-status', async ({ alarms, reply, order, status, ids, texts, held, runs, outbox }) => {
      await order();
      await alarms(3);
      expect(wire.events).toEqual([`text:${REPORT}`]);
      expect(outbox()).toMatchObject([{ id: REPORT_ID, status: 'accepted' }]);

      const [first] = ids();
      await status('refused', [first!]);
      expect(wire.events).toEqual([`text:${REPORT}`, REPLY_KNOCK]);
      expect(held()).toEqual([]);
      expect(outbox()).toMatchObject([{ id: REPORT_ID, status: 'pending', reason: 'window_refused' }]);
      expect(runs()).toEqual([{ status: 'running', summary: null }]);
      // Meta delivers status callbacks again; a repeat changes nothing, and passes before the reply send nothing.
      await status('refused', [first!]);
      await alarms(2);
      expect(wire.events).toEqual([`text:${REPORT}`, REPLY_KNOCK]);

      await reply();
      expect(wire.events).toEqual([`text:${REPORT}`, REPLY_KNOCK, `text:${REPORT}`, 'turn']);
      const [second] = ids();
      expect(second).not.toBe(first);
      expect(runs()).toEqual([{ status: 'running', summary: null }]);

      await status('delivered', [second!]);
      expect(outbox()).toMatchObject([{ id: REPORT_ID, status: 'delivered', providerMessageIds: [second] }]);
      expect(runs()).toEqual([{ status: 'completed', summary: 'order reported' }]);
      // A late copy of the first refusal neither reopens nor resends what arrived.
      await status('refused', [first!]);
      await alarms(2);
      expect(texts()).toEqual([REPORT, REPORT]);
      expect(outbox()).toMatchObject([{ status: 'delivered' }]);
    });
  });

  it('a standing order\'s run stays running through a refusal after acceptance, and completes only when the report arrives', async () => {
    await owned('wa-refused-order', async ({ alarms, reply, order, status, ids, runs }) => {
      await order();
      await alarms(3);
      expect(wire.events).toEqual([`text:${REPORT}`]);
      expect(runs()).toEqual([{ status: 'running', summary: null }]);

      await status('refused', ids());
      expect(runs()).toEqual([{ status: 'running', summary: null }]);
      await reply();
      expect(wire.events).toEqual([`text:${REPORT}`, REPLY_KNOCK, `text:${REPORT}`, 'turn']);
      expect(runs()).toEqual([{ status: 'running', summary: null }]);

      await status('delivered', ids());
      expect(runs()).toEqual([{ status: 'completed', summary: 'order reported' }]);
    });
  });

  it.each(['at the send', 'by status'] as const)('a refused report nothing replaced goes out when the owner writes only after its day (%s)', async refusal => {
    await owned(`wa-refused-stale-${refusal.replace(' ', '-')}`, async ({ alarms, reply, later, order, status, ids, texts, runs, outbox, notes }) => {
      if (refusal === 'at the send') wire.refuse.add(REPORT);
      await order();
      await alarms(3);
      if (refusal === 'by status') await status('refused', ids());
      expect(outbox()).toMatchObject([{ status: 'pending', reason: 'window_refused' }]);

      wire.refuse.delete(REPORT);
      await later(24 * HOUR, reply);
      expect(texts()).toEqual(refusal === 'by status' ? [REPORT, REPORT] : [REPORT]);
      expect(outbox()).toMatchObject([{ id: REPORT_ID, status: 'accepted' }]);
      expect(runs()).toEqual([{ status: 'running', summary: null }]);
      expect(notes()).toEqual([]);
    });
  });

  it('refusals of a split report\'s parts that arrive out of order still resend the parts in order', async () => {
    const parts = ['a'.repeat(3000), 'b'.repeat(3000)];
    model.report = parts.join('\n\n');
    await owned('wa-refused-split-order', async ({ alarms, reply, order, status, ids, texts, runs }) => {
      await order();
      await alarms(3);
      expect(texts()).toEqual(parts);
      const [head, tail] = ids();
      await status('refused', [tail!]);
      await status('refused', [head!]);
      await reply();
      expect(texts()).toEqual([...parts, ...parts]);
      expect(wire.events.at(-1)).toBe('turn');
      await status('delivered', ids());
      expect(runs()).toEqual([{ status: 'completed', summary: 'order reported' }]);
    });
  });

  it('when one part of a split report arrived and the other was refused, the reply resends only the refused part', async () => {
    const parts = ['a'.repeat(3000), 'b'.repeat(3000)];
    model.report = parts.join('\n\n');
    await owned('wa-refused-split-tail', async ({ alarms, reply, order, status, ids, texts, runs, outbox }) => {
      await order();
      await alarms(3);
      const [head, tail] = ids();
      await status('delivered', [head!]);
      expect(runs()).toEqual([{ status: 'running', summary: null }]);
      await status('refused', [tail!]);
      await reply();
      expect(texts()).toEqual([...parts, parts[1]]);
      const [kept, resent] = ids();
      expect(kept).toBe(head);
      expect(resent).not.toBe(tail);
      await status('delivered', [resent!]);
      expect(outbox()).toMatchObject([{ status: 'delivered' }]);
      expect(runs()).toEqual([{ status: 'completed', summary: 'order reported' }]);
    });
  });

  it('a report the owner forgot something from after Meta accepted it is cancelled, not resent, when Meta then refuses it', async () => {
    await owned('wa-refused-forgotten', async ({ alarms, reply, order, status, ids, texts, forget, runs, outbox }) => {
      await order();
      await alarms(3);
      expect(await forget('dry all day')).toBe(true);
      await status('refused', ids());
      expect(outbox()).toMatchObject([{ id: REPORT_ID, status: 'blocked', reason: 'owner_forget' }]);
      await reply();
      expect(texts()).toEqual([REPORT]);
      expect(runs().map(run => run.status)).not.toContain('completed');
    });
  });

  it('a report Meta accepted and then failed for another reason ends unsent and is never resent', async () => {
    await owned('wa-failed-other', async ({ alarms, reply, order, status, ids, texts, runs, outbox, notes }) => {
      await order();
      await alarms(3);
      await status('failed', ids());
      expect(outbox()).toMatchObject([{ id: REPORT_ID, status: 'blocked', reason: 'provider_failed' }]);
      expect(runs().map(run => run.status)).not.toContain('completed');
      await reply();
      expect(texts()).toEqual([REPORT]);
      // The owner's next turn will read that the report never reached them.
      expect(notes()).toEqual([expect.stringContaining('[Delivery: your standing order for WhatsApp')]);
      expect(notes()[0]).toContain('did not reach the owner (the provider refused it)');
    });
  });

  it('a report Meta failed for want of a payment method (131042) ends naming that reason, is never resent, and the owner\'s next turn reads why', async () => {
    await owned('wa-failed-payment', async ({ alarms, reply, order, status, ids, texts, outbox, notes, sends, ledger }) => {
      await order();
      await alarms(3);
      await status('failed', ids(), Date.now(), 131042);
      expect(outbox()).toMatchObject([{ id: REPORT_ID, status: 'blocked', reason: 'provider_failed', failure: 'whatsapp_payment_required' }]);
      await reply();
      expect(texts()).toEqual([REPORT]);
      expect(notes()).toEqual([expect.stringContaining('[Delivery: your standing order for WhatsApp')]);
      expect(notes()[0]).toContain("did not reach the owner (WhatsApp refused it: Waldo's WhatsApp account has no payment method)");
      // The ending is recorded by its code, and the next run reads it.
      expect(sends()).toEqual([expect.objectContaining({ id: REPORT_ID, kind: 'standing_order', surface: 'whatsapp', outcome: 'failed', code: 'whatsapp_payment_required' })]);
      expect(await ledger()).toContain('standing order to WhatsApp: failed (whatsapp_payment_required)');
    });
  });

  it('a knock Meta failed for want of a payment method is recorded and logged by that reason, the owner\'s next turn reads it once, and nothing is sent again for it', async () => {
    const lines = vi.spyOn(console, 'log');
    try {
      await owned('wa-knock-payment', async ({ alarms, order, endOrder, status, outbox, notes, ledger }) => {
        await order();
        await alarms(3);
        endOrder();
        expect(wire.events).toEqual([REPLY_KNOCK]);
        await status('failed', [`wamid.out.${wire.wamid}`], Date.now(), 131042);
        expect(lines.mock.calls.map(call => String(call[0])).filter(line => line.includes('"reason":"whatsapp_payment_required"'))).toHaveLength(1);
        // The report keeps waiting for the owner to write; the failed knock is not retried, by another template or otherwise.
        expect(outbox()).toEqual([{ id: expect.stringMatching(/^standing-order:/), status: 'pending' }]);
        await alarms(2);
        expect(wire.events).toEqual([REPLY_KNOCK]);
        expect(notes()).toEqual([expect.stringContaining("[Delivery: Waldo's WhatsApp knock")]);
        expect(notes()[0]).toContain("Waldo's WhatsApp account has no payment method");
        // A replayed report changes nothing and leaves no second line.
        await status('failed', [`wamid.out.${wire.wamid}`], Date.now(), 131042);
        expect(notes()).toHaveLength(1);
        // The report still waits, and the next run reads what holds it.
        expect(await ledger()).toMatch(/standing order to WhatsApp: waiting \(window_closed:knock_failed:whatsapp_payment_required\)/);
      }, 30 * HOUR);
    } finally { lines.mockRestore(); }
  });

  it('a report Meta accepted but never reports as arrived or refused ends unconfirmed after Meta\'s 30 days, not delivered', async () => {
    await owned('wa-accepted-lapsed', async ({ alarms, later, order, runs, outbox }) => {
      await order();
      await alarms(3);
      expect(runs()).toEqual([{ status: 'running', summary: null }]);
      await later(31 * 24 * HOUR, () => alarms(2));
      expect(outbox()[0]).toMatchObject({ status: 'quarantined', reason: 'delivery_unconfirmed' });
      expect(runs()[0]).toEqual({ status: 'failed', summary: 'order report delivery unconfirmed' });
    });
  });

  it('a report that never went out because the window stayed closed for Meta\'s 30 days ends as lapsed, and the run says it was not sent', async () => {
    await owned('wa-pending-lapsed', async ({ alarms, later, order, endOrder, runs, outbox }) => {
      await order();
      await alarms(3);
      expect(outbox()).toEqual([{ id: expect.stringMatching(/^standing-order:/), status: 'pending' }]);
      endOrder();
      await later(31 * 24 * HOUR, () => alarms(2));
      expect(outbox()[0]).toMatchObject({ status: 'blocked', reason: 'lapsed' });
      expect(runs()).toEqual([{ status: 'stopped', summary: 'order ran; its report waited 30 days for your WhatsApp window and was not sent' }]);
    }, 30 * HOUR);
  });

  it('with the daily knock a report waiting for a closed window knocks again a day later, not before, and a knock Meta then fails is logged', async () => {
    const lines = vi.spyOn(console, 'log');
    try {
      await owned('wa-daily-knock', async ({ alarms, later, order, endOrder, status, outbox }) => {
        await order();
        await alarms(3);
        endOrder();
        expect(outbox()).toEqual([{ id: expect.stringMatching(/^standing-order:/), status: 'pending' }]);
        expect(wire.events).toEqual([REPLY_KNOCK]);
        await later(2 * HOUR, () => alarms(2));
        expect(wire.events).toEqual([REPLY_KNOCK]);
        await later(24 * HOUR + 60_000, () => alarms(2));
        expect(wire.events).toEqual([REPLY_KNOCK, REPLY_KNOCK]);
        expect(outbox()).toEqual([{ id: expect.stringMatching(/^standing-order:/), status: 'pending' }]);
        await status('failed', [`wamid.out.${wire.wamid}`]);
        expect(lines.mock.calls.map(call => String(call[0])).filter(line => line.includes('"code":"knock_failed_after_accept"'))).toHaveLength(1);
      }, 30 * HOUR, { WHATSAPP_DAILY_KNOCK: '1' });
    } finally { lines.mockRestore(); }
  });

  // The same order runs for an owner on iMessage, so the line names no surface.
  it('a report Meta accepted and then failed says it could not be delivered, naming no surface', async () => {
    await owned('wa-order-failed', async ({ alarms, order, status, ids, runs, outbox }) => {
      await order();
      await alarms(3);
      await status('failed', ids());
      expect(outbox()[0]).toMatchObject({ status: 'blocked', reason: 'provider_failed' });
      expect(runs()).toEqual([{ status: 'stopped', summary: 'order ran; its report could not be delivered' }]);
    });
  });

  it('a report Meta failed for want of a payment method is a provider failure like any other, naming its reason beside it', async () => {
    await owned('wa-order-failed-payment', async ({ alarms, order, status, ids, runs, outbox }) => {
      await order();
      await alarms(3);
      await status('failed', ids(), Date.now(), 131042);
      expect(outbox()[0]).toMatchObject({ status: 'blocked', reason: 'provider_failed', failure: 'whatsapp_payment_required' });
      expect(runs()).toEqual([{ status: 'stopped', summary: 'order ran; its report could not be delivered' }]);
    });
  });

  it('a report still waiting for Meta\'s report never holds back its next occurrence', async () => {
    await owned('wa-accepted-next', async ({ alarms, later, order, outbox, runs }) => {
      await order();
      await alarms(4);
      expect(outbox().map(record => record.status)).toEqual(['accepted']);
      // The phone stays off. A day later the order's next run goes ahead (the window has closed by then, so its report waits in
      // the outbox for the owner's next message), and the earlier one still waits for its report.
      await later(24 * HOUR + 60_000, () => alarms(4));
      expect(outbox().map(record => record.status)).toEqual(['accepted', 'pending']);
      expect(runs()).toEqual([{ status: 'running', summary: null }, { status: 'running', summary: null }]);
    });
  });

  it('an arrival that lands while an alarm pass waits on its knock is kept, and records the report', async () => {
    await owned('wa-arrival-during-knock', async ({ alarms, later, order, report, settled, ids, runs, outbox }) => {
      await order();
      await alarms(3);
      const [first] = ids();
      let release!: () => void;
      const reached = new Promise<void>(resolve => { wire.knockStall = { reached: resolve, until: new Promise<void>(go => { release = go; }) }; });
      await later(24 * HOUR + 60_000, async () => {
        // A day on the window has closed: the order's next report waits, and the pass that holds it knocks.
        const passes = alarms(4);
        await reached;
        await report('delivered', [first!]);
        release();
        await passes;
        await settled();
      });
      expect(outbox().find(record => record.providerMessageIds?.includes(first!))).toMatchObject({ status: 'delivered' });
      expect(runs()[0]).toEqual({ status: 'completed', summary: 'order reported' });
    });
  });

  it('a report that comes after a record has ended changes nothing, however often Meta repeats it', async () => {
    await owned('wa-status-after-end', async ({ alarms, reply, order, status, ids, texts, runs, outbox }) => {
      await order();
      await alarms(3);
      const [first] = ids();
      await status('delivered', [first!]);
      await status('delivered', [first!]);
      expect(outbox()).toMatchObject([{ status: 'delivered' }]);
      expect(runs()).toEqual([{ status: 'completed', summary: 'order reported' }]);
      await status('failed', [first!]);
      await status('refused', [first!]);
      await reply();
      expect(outbox()).toMatchObject([{ status: 'delivered' }]);
      expect(runs()).toEqual([{ status: 'completed', summary: 'order reported' }]);
      expect(texts()).toEqual([REPORT]);
    });
    wire.events = [];
    await owned('wa-status-after-failure', async ({ alarms, later, order, status, ids, texts, runs, outbox }) => {
      await order();
      await alarms(3);
      const [first] = ids();
      await status('failed', [first!]);
      expect(outbox()).toMatchObject([{ status: 'blocked', reason: 'provider_failed' }]);
      await later(24 * HOUR, () => status('delivered', [first!]));
      expect(outbox()).toMatchObject([{ status: 'blocked', reason: 'provider_failed' }]);
      expect(runs()).toEqual([{ status: 'stopped', summary: 'order ran; its report could not be delivered' }]);
      expect(texts()).toEqual([REPORT]);
    });
  });
});
