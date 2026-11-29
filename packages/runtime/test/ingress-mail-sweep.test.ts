import { describe, expect, it } from 'vitest';
import { mailSafetySweep, MAIL_SWEEP_EVERY_MS } from '../src/ingress/mail-sweep';
import { ingressMessageSchema, type IngressMessage } from '../src/ingress/queue';

const run = async (over: Partial<Parameters<typeof mailSafetySweep>[0]> = {}) => {
  const sent: IngressMessage[] = [], marks: number[] = [];
  const count = await mailSafetySweep({ doName: 'o1', accounts: ['a@example.com', 'b@example.com'], lastSweptAt: null, now: 10 * MAIL_SWEEP_EVERY_MS, append: async m => { sent.push(...m); }, markSwept: at => { marks.push(at); }, ...over });
  return { count, sent, marks };
};

describe('slow mail safety sweep', () => {
  it('hands every connected account to the gmail converter once per window, as valid queue messages', async () => {
    const first = await run();
    expect(first.count).toBe(2);
    expect(first.sent.every(message => ingressMessageSchema.safeParse(message).success)).toBe(true);
    expect(first.sent.map(message => message.payload)).toEqual([{ account: 'a@example.com', history_id: '0' }, { account: 'b@example.com', history_id: '0' }]);
    expect(first.marks).toEqual([10 * MAIL_SWEEP_EVERY_MS]);
    expect((await run({ lastSweptAt: 10 * MAIL_SWEEP_EVERY_MS - 60_000 })).sent).toEqual([]);
    const next = await run({ lastSweptAt: 9 * MAIL_SWEEP_EVERY_MS });
    expect(next.sent.map(message => message.dedupe_key)).toEqual(first.sent.map(message => message.dedupe_key));
  });

  it('an owner with no mail account marks the window and sends nothing', async () => {
    const empty = await run({ accounts: [] });
    expect([empty.count, empty.sent, empty.marks.length]).toEqual([0, [], 1]);
  });
});
