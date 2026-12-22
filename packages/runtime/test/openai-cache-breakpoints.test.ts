// What OpenAI can read back between two requests of the owner path. The routed models cache a prefix only where a breakpoint
// ends it: the explicit marks a request carries and the one OpenAI places at the end of the newest message. Rules from
// https://developers.openai.com/api/docs/guides/prompt-caching (22 December 2026); sizes are characters.
import { describe, expect, it } from 'vitest';
import { OPENAI_GPT_6_1_TERRA_MODEL, OPENAI_PROVIDER, type LLMRequest } from '@waldo/contracts';
import { OpenAIResponsesAdapter, type OpenAIResponsesClient } from '../src/llm/openai';
import { MEMORY_FILES_LEAD, OWNER_TEXT_LEAD } from '../src/prompt/messaging-behavior';

type Item = Readonly<{ role?: string; type?: string; content?: string | ReadonlyArray<Record<string, unknown>> }>;
type Body = Readonly<{ instructions?: string; prompt_cache_key?: string; tools?: unknown[]; input: string | readonly Item[] }>;
const SHARED = `You are Waldo. ${'shared behaviour. '.repeat(200)}`;
const system = (owner: string) => `${SHARED}\n\n${MEMORY_FILES_LEAD}\n\nCard of ${owner}.\n\n${OWNER_TEXT_LEAD}\n\nOrders of ${owner}.`;
const say = (role: 'user' | 'assistant', content: string) => ({ role, content });
const history = [say('user', 'The deck moved to Thursday.'), say('assistant', 'Noted.'), say('user', 'Dentist is Friday at 9.'), say('assistant', 'On your calendar.')];

const wire = async (request: Partial<LLMRequest>): Promise<Body> => {
  let sent: Body | undefined;
  const client = { responses: { create: async (body: Body) => { sent = body; return { status: 'completed', output: [], output_text: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }; } } } as unknown as OpenAIResponsesClient;
  const step = { provider: OPENAI_PROVIDER, model: OPENAI_GPT_6_1_TERRA_MODEL, cache: 'none' as const };
  await new OpenAIResponsesAdapter({ apiKey: 'synthetic-key-0123456789', client }).complete({
    request: { model: OPENAI_GPT_6_1_TERRA_MODEL, messages: [say('user', 'hi')], max_tokens: 32, temperature: 0, cache_key: 'waldo:prn_fixture', ...request },
    route: { trigger: 'user_message', primary: step, fallback: [], floor: 'template' }, step, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } });
  return sent!;
};
// Every prefix a request may read or write, as the text up to it: explicit marks, and the end of each user message.
const prefixes = (body: Body) => {
  let text = `${JSON.stringify(body.tools ?? [])}|${body.instructions ?? ''}`;
  const marks: string[] = [], ends: string[] = [];
  for (const item of typeof body.input === 'string' ? [say('user', body.input)] : body.input) {
    for (const part of typeof item.content === 'string' ? [{ text: item.content }] : item.content ?? [{ text: JSON.stringify(item) }]) {
      text += `|${item.role ?? item.type}:${String(part.text)}`;
      if ('prompt_cache_breakpoint' in part) marks.push(text);
    }
    if (item.role === 'user') ends.push(text);
  }
  return { marks, ends, writes: [...marks, ends.at(-1)!], reads: [...marks, ...ends.slice(-21)] };
};
const readBack = (before: Body, after: Body) => Math.max(0, ...prefixes(after).reads.filter(prefix => prefixes(before).writes.includes(prefix)).map(prefix => prefix.length));

describe('what OpenAI reads back from its cache', () => {
  it('the next run reads back the head, the owner\'s text and the history, though each run\'s own message differs', async () => {
    const first = await wire({ system: system('Asha'), messages: [...history, say('user', 'This run: 09:00 mail.')] });
    const next = await wire({ system: system('Asha'), messages: [...history, say('user', 'This run: 09:20 calendar.')] });
    const through = prefixes(next).marks.at(-1)!;
    expect(through).toContain('Dentist is Friday at 9.');
    expect(readBack(first, next)).toBe(through.length);
  });

  it('a run after the chat has moved on still reads back the history it shares', async () => {
    const first = await wire({ system: system('Asha'), messages: [...history, say('user', 'This run: 09:00 mail.')] });
    const later = await wire({ system: system('Asha'), messages: [...history, say('user', 'Move the gym to 7.'), say('assistant', 'Moved.'), say('user', 'This run: 09:20 calendar.')] });
    expect(readBack(first, later)).toBe(prefixes(first).marks.at(-1)!.length);
  });

  it('another owner reads back the shared head and nothing of the first owner\'s', async () => {
    const asha = await wire({ system: system('Asha'), messages: [...history, say('user', 'This run: 09:00 mail.')] });
    const ben = await wire({ system: system('Ben'), messages: [say('user', 'Hello.')], cache_key: 'waldo:prn_other' });
    expect(ben.prompt_cache_key).toBe(asha.prompt_cache_key);
    const head = prefixes(ben).marks[0]!;
    expect(readBack(asha, ben)).toBe(head.length);
    expect(head).toContain(SHARED);
    expect(head).not.toContain('Asha');
  });

  it('sends the whole system text once and in order, with at most three marks beside OpenAI\'s own', async () => {
    const body = await wire({ system: system('Asha'), messages: [...history, say('user', 'Now.')] });
    const [developer] = body.input as readonly Item[];
    expect(developer!.role).toBe('developer');
    expect(`${body.instructions}\n\n${(developer!.content as ReadonlyArray<{ text: string }>).map(part => part.text).join('')}`).toBe(system('Asha'));
    expect(prefixes(body).marks).toHaveLength(3);
    expect((body.input as readonly Item[]).slice(1).map(item => item.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
  });

  it('a helper call with no owner part is sent as before', async () => {
    expect(await wire({ system: 'Pick one.', messages: [say('user', 'a or b')] })).toMatchObject({ instructions: 'Pick one.', input: 'a or b', prompt_cache_key: 'waldo:prn_fixture' });
  });
});
