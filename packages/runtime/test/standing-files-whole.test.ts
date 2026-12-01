// The owner's standing orders and open quests are standing files: every turn reads each one whole, however many there are.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { standingOrdersPrompt, type StandingOrder } from '../src/channels/standing-orders';
import { questBook, questsPrompt } from '../src/channels/quests';

const order = (n: number, trigger: StandingOrder['trigger']): StandingOrder => ({
  id: `so${n}`, scope: `Order ${n}: ${'keep the mornings clear of calls unless the owner says otherwise. '.repeat(8)}`, trigger,
  at: trigger === 'every_turn' ? null : '07:00', gate: 'act_and_report', escalation: 'message_owner', created_at: n,
} as StandingOrder);
const book = (orders: readonly StandingOrder[]) => ({ list: () => orders }) as unknown as Parameters<typeof standingOrdersPrompt>[0];

describe('the standing orders every turn reads', () => {
  it('lists every order whole, in its stored order', () => {
    const orders = Array.from({ length: 40 }, (_, i) => order(i + 1, (i + 1) % 3 === 0 ? 'every_turn' : 'daily'));
    const lines = standingOrdersPrompt(book(orders)).split('\n').filter((line) => line.startsWith('- ['));
    expect(lines.map((line) => line.slice(3, line.indexOf(']')))).toEqual(orders.map(({ id }) => id));
    orders.forEach((each, i) => expect(lines[i]).toContain(each.scope));
  });
});

describe('the open quests every turn reads', () => {
  const clock = { timezone: 'Europe/London', now: () => new Date('2026-11-06T10:00:00Z') };
  const long = (n: number) => `step ${n} ${'one small change at a time, checked weekly with the owner. '.repeat(5)}`;

  it('shows every open quest whole, plan and usual included', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('standing-files-quests')), (_instance, state) => {
      let id = 0;
      const quests = questBook(state.storage.sql, clock as never, () => `q${++id}`);
      for (let n = 1; n <= 12; n += 1) quests.set({ title: `Quest ${n}`, plan: long(n), usual: long(n), check_in_days: 7 }, 'owner-1');
      const prompt = questsPrompt(quests);
      for (let n = 1; n <= 12; n += 1) expect(prompt).toContain(`- [quest:q${n}] Quest ${n} (active; check-ins every 7 days; plan: ${long(n).trim()}; usual: ${long(n).trim()})`);
    });
  });
});
