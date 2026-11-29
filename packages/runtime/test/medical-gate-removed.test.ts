import { ownerTyped } from './helpers/owner-typed';
import { describe, expect, it, vi } from 'vitest';

const requests: Array<{ instructions?: string }> = [];
const DOSE_TEXT = 'Take 5 mg of melatonin tonight.';

vi.mock('openai', () => ({
  default: class {
    responses = {
      create: async (body: { instructions?: string }) => {
        requests.push(body);
        return { id: `resp_${requests.length}`, output_text: DOSE_TEXT, output: [], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } };
      },
    };
  },
}));

const { createTelegramResponder } = await import('../src/channels/telegram-turn');
const { HOOK_REGISTRY } = await import('../src/hooks/registry');
const { DOSE_WITHHELD_REPLY } = await import('../src/channels/owner-turn');

// Layer: SOURCE (mocked provider). The old regex medical gate is gone; dosing is now the one deterministic fence
// (delivery-gate/dosing-fence.ts, a hard safety boundary): a reply that gives a dose is sent back to the model once with the
// reason, and if the rewrite still doses, the owner gets the fixed line that sends the question to their doctor or pharmacist.
describe('regex medical gate removed; the dosing fence holds', () => {
  it('a model output that keeps giving a dose is rewritten once, then withheld: the owner never sees the amount', async () => {
    const responder = createTelegramResponder('test-key');
    const text = await responder.respond(ownerTyped({ updateId: 1, messageId: null, senderId: 7, chatId: 7, sentAt: null, text: 'what is in my notes?' }), (_name, run) => run());
    expect(text).toBe(DOSE_WITHHELD_REPLY);
    expect(text).not.toContain('5 mg');
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).toContain('Your reply was not sent.');
  });

  it('no medical_gate hook is registered', () => {
    expect(HOOK_REGISTRY.map((h) => h.name)).not.toContain('medical_gate');
  });
});
