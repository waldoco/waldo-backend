import { expect, it } from 'vitest';
import { OPENAI_PROVIDER } from '@waldo/contracts';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { ownerTyped } from './helpers/owner-typed';

// A zone that names no country (UTC) leaves the crisis line to the phone's locale, which the owner object passes on the
// clock from the app's zone call. Synthetic reply only.
const flagged = { [OPENAI_PROVIDER]: 'I am here with you.\n{"safety":"self_harm"}' };
const gateway: LLMGatewayAdapter = { complete: async input => ({ ok: true, data: { model: input.request.model, text: flagged[OPENAI_PROVIDER], input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 1 } }) };
const time = async <T,>(_hop: string, work: () => Promise<T>) => work();
const reply = (locale?: string) => {
  const args: Parameters<typeof createOwnerResponder> = [{ openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic', primary: 'openai' }];
  args[4] = { timezone: 'UTC', now: () => new Date('2026-10-20T08:20:00Z'), ...(locale ? { locale: () => locale } : {}) }; args[10] = gateway;
  return createOwnerResponder(...args).respond(ownerTyped({ traceId: `crisis-${locale ?? 'none'}`, conversationRef: 'app-1', surface: 'app', text: 'rough night', memoryWrites: false }), time);
};

it('a flagged reply names the country the phone\'s locale gives when the zone names none', async () => {
  const withLocale = await reply('en-IN');
  expect(withLocale).toContain('I am here with you.');
  expect(withLocale).toContain('Tele-MANAS');
  expect(withLocale).not.toContain('"safety"');
  expect(await reply()).not.toContain('Tele-MANAS');
});
