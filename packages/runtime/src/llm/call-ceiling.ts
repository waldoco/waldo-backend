import { MODEL_CONTEXT_SPECS, type LLMRequest } from '@waldo/contracts';
import { estimatedTokens } from '../conversation/window';
import type { LLMGatewayAdapter } from './provider';

// The provider refuses a request past its model's window, so every call is held to it before it is sent, at the seam all of
// them share. The tool loop clears a turn's older results first; past that, the oldest history gives way, whole messages
// only and never the newest; past that, the call fails as oversize for its caller to send less. Nothing is cut silently.

// The tokens a call may send: its model's window less the output it asks room for and the spec's safety margin.
export const callCeilingTokens = (request: LLMRequest): number => {
  const spec = MODEL_CONTEXT_SPECS[request.model];
  return spec.context_window_tokens - request.max_tokens - spec.safety_margin_tokens;
};

const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;
// Everything the call sends but owner attachments: an image or file is priced and bounded by each provider's own rules,
// not by its base64 length.
export const requestTokens = (request: LLMRequest): number => estimatedTokens(bytes({ ...request, attachments: undefined }));

const leftOut = (count: number) => `[${count} earlier messages of this conversation are left out to fit the model's context; search_episodes finds them]\n\n`;

// The newest history that fits from the first owner message on, led by a note naming what was left out; null when even the
// newest message does not fit.
const fittedHistory = (request: LLMRequest, ceiling: number): LLMRequest['messages'] | null => {
  const { messages } = request, sizes = messages.map(bytes);
  let total = bytes(request);
  for (let drop = 1; drop < messages.length; drop += 1) {
    total -= sizes[drop - 1]! + 1;
    if (messages[drop]!.role !== 'user') continue;
    const first = { ...messages[drop]!, content: leftOut(drop) + messages[drop]!.content };
    if (estimatedTokens(total - sizes[drop]! + bytes(first)) <= ceiling) return [first, ...messages.slice(drop + 1)];
  }
  return null;
};

// What a caller that builds its own input throws when the call came back oversize, so it can send less and try again.
export class OversizeError extends Error {
  override readonly name = 'OversizeError';
}

// The ceiling's own refusal leads its error with this, so a step tells it from a provider's oversize (an output cut off). The
// provider ends a route it could not answer as transient and carries the last attempt's error as the failure's detail.
const CEILING_REFUSAL = 'context_ceiling:';
export const ceilingRefused = (result: Readonly<{ detail?: string }>): boolean => result.detail?.startsWith(CEILING_REFUSAL) === true;

export const withCallCeiling = (inner: LLMGatewayAdapter): LLMGatewayAdapter => ({
  ...inner,
  complete: async (input) => {
    const ceiling = callCeilingTokens(input.request), estimate = requestTokens(input.request);
    if (estimate <= ceiling) return inner.complete(input);
    const messages = fittedHistory({ ...input.request, attachments: undefined }, ceiling);
    console.log(JSON.stringify({ hop: 'call_ceiling', ms: 0, ok: messages !== null, model: input.request.model, estimate_tokens: estimate, ceiling_tokens: ceiling,
      dropped_messages: messages ? input.request.messages.length - messages.length : 0 }));
    if (!messages) return { ok: false, code: 'oversize', error: `${CEILING_REFUSAL} request of ~${estimate} tokens exceeds the ${ceiling}-token ceiling of ${input.request.model}`, retry: { allowed: false } };
    return inner.complete({ ...input, request: { ...input.request, messages } });
  },
});
