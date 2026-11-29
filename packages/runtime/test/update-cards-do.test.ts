import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { googleClient, type CalendarChange, type GoogleClient, type MailItem } from '../src/connectors/google';
import { updateBook } from '../src/channels/update-cards';

const tz = 'Asia/Kolkata';
const t0 = Date.parse('2026-09-23T04:00:00Z');

const fake = (calendar: CalendarChange[], mail: MailItem[], asked: unknown[][] = []) => ({
  changedEvents: async (...args: unknown[]) => { asked.push(['calendar', ...args]); return calendar; },
  newMail: async (...args: unknown[]) => { asked.push(['mail', ...args]); return mail; },
}) as unknown as GoogleClient;

describe('update cards', () => {

  it('reads calendar changes with updatedMin and deleted events, and primary inbox mail since a time', async () => {
    const urls: string[] = [];
    const fetcher = (async (input: string) => {
      urls.push(input);
      if (input.startsWith('https://oauth2')) return Response.json({ access_token: 'a' });
      if (input.includes('/events?')) return Response.json({ kind: 'calendar#events', items: [{ id: 'x', status: 'cancelled', created: '2026-09-01T00:00:00Z' }] });
      if (input.includes('/messages?')) return Response.json({ messages: [{ id: 'm1' }] });
      return Response.json({ snippet: 'hi', internalDate: String(t0), payload: { headers: [{ name: 'From', value: 'A <a@x.test>' }, { name: 'Subject', value: 'Hello' }] } });
    }) as unknown as typeof fetch;
    const client = googleClient({ clientId: 'c', clientSecret: 's', redirectUri: 'https://r.test' }, { refresh_token: 'r' }, fetcher);
    expect(await client.changedEvents(t0, t0, t0 + 1000)).toEqual([{ id: 'x', title: '(no title)', start: '', end: '', all_day: true, status: 'cancelled', created: '2026-09-01T00:00:00Z' }]);
    expect(await client.newMail(t0, 5)).toEqual([{ id: 'm1', thread_id: '', from: 'A <a@x.test>', subject: 'Hello', snippet: 'hi', at: new Date(t0).toISOString() }]);
    const events = new URL(urls.find((url) => url.includes('/events?'))!);
    expect([events.searchParams.get('updatedMin'), events.searchParams.get('showDeleted')]).toEqual([new Date(t0).toISOString(), 'true']);
    expect(new URL(urls.find((url) => url.includes('/messages?'))!).searchParams.get('q')).toBe(`in:inbox category:primary after:${t0 / 1000}`);
  });
});


const updateFixture = vi.hoisted(() => ({ sent: [] as string[], markups: [] as unknown[], prompts: [] as string[] }));
vi.mock('../src/channels/telegram-api', async load => {
  const original = await load<typeof import('../src/channels/telegram-api')>();
  return { ...original, createTelegramCaller: () => async (method: string, payload: { chat_id?: number; text?: string; reply_markup?: unknown }) => {
    if (method === 'sendMessage') { updateFixture.sent.push(payload.text ?? ''); updateFixture.markups.push(payload.reply_markup); return { message_id: updateFixture.sent.length, chat: { id: payload.chat_id } }; } return true;
  } };
});
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  return { ...original, createTelegramResponder: () => ({ prompt: async (_id: string, _chat: number, text: string) => { updateFixture.prompts.push(text); return 'Calendar update: Lunch added.'; } }) };
});
const { OwnerDO: UpdateOwner } = await import('../src/channels/owner-do');
const { loopBook: updateLoops } = await import('../src/channels/loops');
const closedTraces = (state: DurableObjectState, trace: string) =>
  state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM trace_log WHERE trace = ? AND hop = 'machine_turn'", trace).one().n;
it('a day card held for quiet hours still closes its trace, so the exporter flushes it', async () => {
  await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('day-card-quiet-root')), async (_instance, state) => {
    const now = Date.parse('2026-10-08T09:00:00Z');
    const savedNow = Date.now; Date.now = () => now;
    try {
      state.storage.kv.put('telegram_subject', '7');
      await state.storage.put('origin', 'https://fixture.invalid');
      const owner = new UpdateOwner(state, { ...env, WALDO_OWNER_TELEGRAM_ID: '7', WALDO_OWNER_TIMEZONE: 'UTC', TELEGRAM_BOT_TOKEN: '7:fixture', OPENAI_API_KEY: 'fixture' } as never);
      const runtime = (owner as unknown as { setup(channel: string): { cards(entry: { id: string; occurrence_at: number; due_at: number; payload_refs: Record<string, string> }): Promise<void> } }).setup('telegram');
      updateLoops(state.storage.sql, { now: () => now, newId: () => 'fixture' }).setProactivity({ volume: 'normal', quiet_start: '08:00', quiet_end: '10:00', followups: true });
      await runtime.cards({ id: 'card:brief', occurrence_at: now, due_at: now, payload_refs: {} });
      expect(closedTraces(state, `card:brief:${now}`)).toBe(1);
    } finally { Date.now = savedNow; await state.storage.deleteAlarm(); }
  });
});
