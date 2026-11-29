import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxStore } from '../src/inbox/store';
import { deepReadHandlers, requestPhoneSyncHandler } from '../src/tools/live/deep-reads';

const clock = { timezone: 'Asia/Kolkata', now: () => new Date('2026-11-29T06:00:00Z') };
const health = { consent: async () => ({ kind: 'not_linked' }) } as never;

describe('deep read tools', () => {
  it('descriptions stay short and every tool reads the inbox it is given', async () => {
    const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName('deep-reads'));
    await runInDurableObject(stub, async (_i, state) => {
      const tools = deepReadHandlers(() => inboxStore(state.storage.sql), clock, health);
      expect(tools.map(t => t.name)).toEqual(['whats_new_since', 'person_view', 'device_day', 'get_health_baselines']);
      for (const tool of tools) expect(tool.description.length).toBeLessThan(400);
      const [whatsNew, , device] = tools as never as Array<{ handle(a: unknown, c: unknown): Promise<{ ok: boolean; data?: unknown; source_taint?: unknown; code?: string }> }>;
      const page = await whatsNew!.handle({ cursor: 0, limit: 50 }, {});
      expect(page).toMatchObject({ ok: true, data: { facts: [], next: null }, source_taint: 'external' });
      expect(await device!.handle({ day: '2026-12-05' }, {})).toMatchObject({ ok: false, code: 'invalid_args' });
      expect(await device!.handle({ day: '2026-11-29' }, {})).toMatchObject({ ok: true, data: { day: '2026-11-29', places: [] } });
    });
  });
  it('request_phone_sync passes the topics to the port and answers its route', async () => {
    const asked: string[][] = [];
    const tool = requestPhoneSyncHandler({ async request(topics) { asked.push([...topics]); return 'coalesced'; } });
    expect(tool.description.length).toBeLessThan(400);
    expect(await tool.handle({ topics: ['health'], reason: 'stale sleep' }, {} as never)).toEqual({ ok: true, data: { route: 'coalesced' }, source_taint: null });
    expect(asked).toEqual([['health']]);
  });
});
