import { describe, expect, it } from 'vitest';
import { createOwnerResponder, DOSE_WITHHELD_REPLY } from '../src/channels/owner-turn';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { ownerTyped } from './helpers/owner-typed';

// The dosing fence on a chat reply, through the real owner turn on a non-app surface: the model's replies are scripted.
const DOSED = 'For a headache, take 400 mg of ibuprofen with food.';
const CLEAN = 'I can\'t say how much to take; your pharmacist can tell you the right amount for you.';
const timer = async <T,>(_hop: string, work: () => Promise<T>) => work();

const turnWith = (replies: string[]) => {
  const seen: string[] = [];
  const gateway: LLMGatewayAdapter = { async complete(request) {
    const sent = JSON.stringify(request.request.messages);
    if (request.request.response_format) return { ok: true as const, data: { model: request.request.model, text: '{}', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
    seen.push(sent);
    return { ok: true as const, data: { model: request.request.model, text: replies.shift() ?? 'Done.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  const responder = createOwnerResponder('fixture', undefined, undefined, undefined, undefined, [] as never, undefined, false, undefined, undefined, gateway);
  const turn = ownerTyped({ traceId: `owner-${crypto.randomUUID()}`, conversationRef: 'owner', surface: 'whatsapp', text: 'How much ibuprofen should I take?', messageRef: { id: `wamid.${crypto.randomUUID()}`, conversationRef: 'owner' } });
  return { seen, reply: () => responder.respond(turn, timer) };
};

describe('dosing fence on a chat reply', () => {
  it('a dosed reply goes back to the model once with the reason, and its rewrite without a dose is what the owner gets', async () => {
    const { seen, reply } = turnWith([DOSED, CLEAN]);
    const said = await reply();
    expect(JSON.stringify(said)).toContain('your pharmacist can tell you');
    expect(JSON.stringify(said)).not.toContain('400 mg');
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain('Your reply was not sent');
  });
  it('a second dosed reply is withheld: the owner gets the honest line, never the amount', async () => {
    const { reply } = turnWith([DOSED, 'Take 2 tablets of 200 mg each.']);
    const said = JSON.stringify(await reply());
    expect(said).not.toMatch(/400 mg|200 mg|2 tablets/);
    expect(said).toContain(DOSE_WITHHELD_REPLY.slice(0, 40));
  });
  it('a reply with no dose goes out unchanged in one model call', async () => {
    const { seen, reply } = turnWith(['Sleep looked short; an earlier night may help.']);
    expect(JSON.stringify(await reply())).toContain('an earlier night may help');
    expect(seen).toHaveLength(1);
  });
});
