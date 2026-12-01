import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import { toBase64 } from '../src/ingress/edge';
import type { IngressMessage } from '../src/ingress/queue';

// Queue -> OwnerDO.appendIngress -> the owner object's own admission -> facts, one source at a time. The admissions
// themselves are the direct paths' (covered by their own suites); here each is observed at its seam.
const { OwnerDO } = await import('../src/channels/owner-do');
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const NOW = Date.parse('2026-11-30T05:00:00Z');
const message = (source: IngressMessage['source'], payload: Record<string, unknown>, key: string): IngressMessage => ({ v: 1, trace_id: `trace-${key}`, do_name: 'ingress-admit', source, dedupe_key: key, received_at: NOW, payload });

const withOwner = (name: string, run: (owner: InstanceType<typeof OwnerDO>, seen: Record<string, unknown[]>, state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    claimStore(state.storage.sql); ensureSchema(state.storage);
    state.storage.kv.put('do_name', 'ingress-admit');
    const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', ONE_LOOP: '1' });
    const seen: Record<string, unknown[]> = { whatsapp: [], imessage: [], mail: [], health: [] };
    const hook = owner as unknown as Record<string, unknown>;
    hook.whatsappAdmit = async (request: Request, body: string) => { seen.whatsapp!.push({ subject: request.headers.get('x-waldo-whatsapp-subject'), zone: request.headers.get('x-waldo-timezone'), body: JSON.parse(body) }); return new Response('ok'); };
    hook.admitIMessageTurn = async (handoff: unknown) => { seen.imessage!.push(handoff); return 'admitted'; };
    hook.admitAgentMail = async (doName: string, delivery: { raw: Uint8Array; messageId: string }) => { seen.mail!.push({ doName, messageId: delivery.messageId, raw: new TextDecoder().decode(delivery.raw) }); return 'admitted'; };
    hook.setup = () => ({ healthSamples: async (...args: unknown[]) => { seen.health!.push(args); }, ingressGoogle: async () => null });
    await run(owner, seen, state);
  });
const kinds = (state: DurableObjectState) => state.storage.sql.exec<{ kind: string }>('SELECT kind FROM inbox_facts ORDER BY seq').toArray().map(row => row.kind);

describe('ONE_LOOP ingress: queue to admission to fact', () => {
  it('WhatsApp: the part is admitted with its subject and zone, and a reaction in it becomes a reaction fact', async () => {
    await withOwner('ingress-whatsapp', async (owner, seen, state) => {
      const value = { messages: [{ id: 'wamid.1', type: 'text', text: { body: 'hi' } }, { id: 'wamid.2', type: 'reaction', reaction: { message_id: 'wamid.waldo', emoji: '👍' } }] };
      expect(await owner.appendIngress([message('whatsapp', { subject: '15550001111', origin: 'https://w.test', timezone: 'Asia/Kolkata', value }, 'wa-1')])).toEqual({ state: 'applied', facts: 1, handed: 1, skipped: 0 });
      expect(seen.whatsapp).toEqual([{ subject: '15550001111', zone: 'Asia/Kolkata', body: value }]);
      expect(kinds(state)).toEqual(['reaction']);
    });
  });

  it('WhatsApp: an admission the owner object cannot take for now throws, so the queue retries', async () => {
    await withOwner('ingress-whatsapp-retry', async (owner) => {
      (owner as unknown as Record<string, unknown>).whatsappAdmit = async () => new Response('busy', { status: 503 });
      await expect(owner.appendIngress([message('whatsapp', { subject: '15550001111', origin: 'https://w.test', value: { messages: [] } }, 'wa-2')])).rejects.toThrow('whatsapp admission unavailable');
    });
  });

  it('iMessage: the turn handoff is admitted as the bridge built it, and a tapback becomes a reaction fact', async () => {
    await withOwner('ingress-imessage', async (owner, seen, state) => {
      const handoff = { dedupKey: '["imessage","b","a","g","e1"]', digest: 'd', envelope: { text: 'hi' } };
      expect(await owner.appendIngress([
        message('imessage', { kind: 'turn', handoff }, 'im-1'),
        message('imessage', { kind: 'reaction', reaction_id: 'r1', target_id: 'guid-waldo', emoji: 'love', removed: false }, 'im-2'),
      ])).toEqual({ state: 'applied', facts: 1, handed: 1, skipped: 0 });
      expect(seen.imessage).toEqual([handoff]);
      expect(kinds(state)).toEqual(['reaction']);
    });
  });

  it('inbound mail: the delivery is admitted with its raw bytes decoded; no fact yet, the owner\'s alarm writes it', async () => {
    await withOwner('ingress-mail', async (owner, seen, state) => {
      const delivery = { handle: 'priya', messageId: 'q1@owner.test', inReplyTo: [], references: [], from: ['sam@example.com'], ownerEmail: 'o@example.com', raw_b64: toBase64(new TextEncoder().encode('Subject: Hi\r\n\r\nBody')) };
      expect(await owner.appendIngress([message('inbound_email', { handle: 'priya', message_id: 'q1@owner.test', from: 'sam@example.com', subject: 'Hi', first_lines: '', at: NOW, delivery }, 'mail-1')])).toEqual({ state: 'applied', facts: 0, handed: 1, skipped: 0 });
      expect(seen.mail).toEqual([{ doName: 'ingress-admit', messageId: 'q1@owner.test', raw: 'Subject: Hi\r\n\r\nBody' }]);
      expect(kinds(state)).toEqual([]);
    });
  });

  it('health notice: the recompute runs with the notice as sent; no fact carries a reading', async () => {
    await withOwner('ingress-health', async (owner, seen, state) => {
      expect(await owner.appendIngress([message('health', { cause: 'readings', woke: true, workout: false }, 'h-1')])).toEqual({ state: 'applied', facts: 0, handed: 1, skipped: 0 });
      expect(seen.health).toEqual([['readings', true, false]]);
      expect(kinds(state)).toEqual([]);
    });
  });
});
