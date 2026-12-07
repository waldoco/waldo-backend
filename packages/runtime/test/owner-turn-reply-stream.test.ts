import { expect, it } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER, OPENAI_GPT_6_1_TERRA_MODEL, OPENAI_PROVIDER, type ErrorCode, type Provider } from '@waldo/contracts';
import { AnthropicMessagesAdapter } from '../src/llm/anthropic';
import { createOwnerResponder } from '../src/channels/owner-turn';
import { createReplyStream, type ReplyDraftSurface } from '../src/conversation/reply-stream';
import { ARTIFACT_LINK_REMOVED_NOTICE } from '../src/conversation/artifact-link-guard';
import { routedGateway, type LLMGatewayAdapter, type LLMGatewayRequest } from '../src/llm/provider';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import { getContextHandler } from '../src/tools/live/get-context';
import { ownerTyped } from './helpers/owner-typed';

// The owner's turn with a reply stream attached: what the owner sees early is a prefix of the reply the turn returns,
// a tool round never shows, a reply the delivery path rewrites stops streaming before the rewritten part, and a provider
// that dies mid-answer has its draft withdrawn so the fallback's answer replaces it. Without a stream the turn is the
// turn it always was.

type Step = Readonly<{ tool: string }> | Readonly<{ text: string; streamThenFail?: ErrorCode }> | Readonly<{ fail: ErrorCode }>;
const time = async <T,>(_hop: string, work: () => Promise<T>) => work();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// One script per provider, one step per call. A text step streams its text in small pieces when the call carries a stream,
// as the adapter does for a final answer; streamThenFail streams half of it and then fails the call.
const scripted = (scripts: Partial<Record<Provider, readonly Step[]>>) => {
  const requests: LLMGatewayRequest[] = [];
  const queues = new Map<Provider, Step[]>();
  const gateway: LLMGatewayAdapter = { complete: async (input) => {
    requests.push(input);
    const queue = queues.get(input.step.provider) ?? queues.set(input.step.provider, [...(scripts[input.step.provider] ?? [{ fail: 'transient' }])]).get(input.step.provider)!;
    const step = queue.length > 1 ? queue.shift()! : queue[0]!;
    if ('fail' in step) return { ok: false, code: step.fail, error: 'down' };
    const base = { model: input.request.model, input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, latency_ms: 1 };
    if ('tool' in step) return { ok: true, data: { ...base, text: '', tool_calls: [{ call_id: `c${requests.length}`, name: step.tool, arguments: '{}' }] } };
    const pieces = step.text.match(/.{1,6}/gs) ?? [];
    for (const piece of step.streamThenFail ? pieces.slice(0, Math.ceil(pieces.length / 2)) : pieces) { input.stream?.delta(piece); await tick(); }
    if (step.streamThenFail) return { ok: false, code: step.streamThenFail, error: 'stream broke' };
    return { ok: true, data: { ...base, text: step.text } };
  } };
  return { gateway, requests };
};

const responder = (gateway: LLMGatewayAdapter, log: (entry: TurnLogEntry) => void = () => undefined, ownerSources?: () => Promise<readonly string[]>) => {
  const args: Parameters<typeof createOwnerResponder> = [{ openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic', primary: 'openai', ...(ownerSources ? { ownerSources } : {}) }];
  args[3] = log; args[4] = { timezone: 'Asia/Kolkata', now: () => new Date('2026-10-20T08:20:00Z') }; args[5] = [getContextHandler({ timezone: 'Asia/Kolkata', now: () => new Date('2026-10-20T08:20:00Z') })]; args[10] = gateway; args[18] = ['👌'];
  return createOwnerResponder(...args);
};
const drafts = () => {
  const shown: string[] = [];
  const surface: ReplyDraftSurface = { show: async (text) => { shown.push(text); }, minIntervalMs: 0, maxUpdates: 1000, maxChars: 4096 };
  return { shown, stream: createReplyStream(surface) };
};
const turn = (traceId: string, extra: Record<string, unknown> = {}) => ownerTyped({ traceId, conversationRef: 'telegram-1', surface: 'telegram', text: 'plan my afternoon', memoryWrites: false, ...extra });
const words = (count: number, word = 'block') => Array.from({ length: count }, (_, i) => `${word}${i}`).join(' ');

it('shows only prefixes of the reply the turn returns, after the tool round, and settles as matched', async () => {
  const answer = `Here is your afternoon. ${words(90)}`;
  const { gateway } = scripted({ [OPENAI_PROVIDER]: [{ tool: 'get_context' }, { text: answer }] });
  const { shown, stream } = drafts();
  const reply = await responder(gateway).respond(turn('stream-1', { replyStream: stream }), time);
  const outcome = await stream.settle(reply);
  expect(reply).toBe(answer);
  expect(shown.length).toBeGreaterThan(0);
  for (const text of shown) expect(reply.startsWith(text)).toBe(true);
  expect(outcome).toMatchObject({ outcome: 'matched', withdrawals: 0 });
});

it('without a stream the turn sends the same requests, logs the same hops and returns the same reply', async () => {
  const run = async (withStream: boolean) => {
    const answer = `Here is your afternoon. ${words(90)}`;
    const { gateway, requests } = scripted({ [OPENAI_PROVIDER]: [{ tool: 'get_context' }, { text: answer }] });
    const hops: TurnLogEntry[] = [];
    const reply = await responder(gateway, (entry) => hops.push(entry)).respond(turn('stream-2', withStream ? { replyStream: drafts().stream } : {}), time);
    const shape = (entry: TurnLogEntry) => ({ hop: entry.hop, ok: entry.ok, code: entry.code, detail: entry.detail?.replace(/\d+/g, 'n') });
    return { reply, requests, hops: hops.map(shape) };
  };
  const off = await run(false), on = await run(true);
  expect(off.requests.every((request) => !('stream' in request))).toBe(true);
  expect(on.requests.every((request) => 'stream' in request)).toBe(true);
  expect(on.reply).toBe(off.reply);
  expect(JSON.stringify(on.requests.map(({ stream: _stream, ...request }) => request), null, 1)).toBe(JSON.stringify(off.requests, null, 1));
  expect(on.hops).toEqual(off.hops);
});

it('a reply the artifact-link guard rewrites never shows the link, and what showed is still a prefix of the delivered reply', async () => {
  const answer = `${words(70)} Your file: https://files.example.test/artifacts/art:a304fb9e ${words(70, 'tail')}`;
  const { gateway } = scripted({ [OPENAI_PROVIDER]: [{ text: answer }] });
  const { shown, stream } = drafts();
  const reply = await responder(gateway).respond(turn('stream-3', { replyStream: stream }), time);
  const outcome = await stream.settle(reply);
  expect(reply).toContain(ARTIFACT_LINK_REMOVED_NOTICE);
  expect(shown.length).toBeGreaterThan(0);
  for (const text of shown) { expect(text).not.toContain('art:'); expect(reply.startsWith(text)).toBe(true); }
  expect(outcome).toMatchObject({ outcome: 'matched', stopped: 'artifact_link' });
});

// The flag line a crisis reply ends with sits inside the stream's hold-back while it is written, and the turn's final reply has
// it stripped, so no draft on any streaming surface (Telegram's draft edits) ever shows it.
it('a reply flagged for a crisis never shows its flag line in a draft, and the delivered reply carries the country line instead', async () => {
  // A trailing newline lets the flag line end a word, so only the hold-back keeps it out of the draft.
  const answer = `I'm here, and I'm staying with you. ${words(90, 'stay')}\n{"safety":"self_harm"}\n`;
  const { gateway } = scripted({ [OPENAI_PROVIDER]: [{ text: answer }] });
  const { shown, stream } = drafts();
  const reply = await responder(gateway).respond(turn('stream-crisis', { replyStream: stream }), time);
  await stream.settle(reply);
  expect(shown.length).toBeGreaterThan(0);
  for (const text of shown) { expect(text).not.toContain('safety'); expect(text).not.toContain('{'); }
  expect(reply).not.toContain('"safety"');
  expect(reply).toContain('Tele-MANAS');
});

it('a dosed answer on the last round never shows its amount, and its draft is withdrawn so the rewrite replaces it whole', async () => {
  const dosed = `${words(70)} For the headache, take 400 mg of ibuprofen with food. ${words(70, 'tail')}`;
  const clean = 'I can\'t say how much to take; your pharmacist can tell you the right amount.';
  const { gateway } = scripted({ [OPENAI_PROVIDER]: [{ tool: 'get_context' }, { text: dosed }, { text: clean }] });
  const { shown, stream } = drafts();
  const reply = await responder(gateway).respond(turn('stream-dose', { replyStream: stream }), time);
  const outcome = await stream.settle(reply);
  expect(reply).toBe(clean);
  expect(shown.some(text => text.length > 0)).toBe(true);
  for (const text of shown) expect(text).not.toContain('400 mg');
  expect(shown.at(-1)).toBe('');
  expect(outcome).toMatchObject({ stopped: 'dosing' });
  expect(outcome.withdrawals).toBeGreaterThan(0);
});

it('the owner\'s own label, in their message or stored with their medicines, is read back as they said it', async () => {
  for (const [name, extra, stored, readBack] of [
    ['message', { text: 'My label says Norvelta 25 mg, one tablet at night after food. What does it say?' }, undefined, 'Your label says Norvelta 25 mg, one tablet at night after food.'],
    ['stored', {}, ['Norvelta 25 mg'], 'Your Norvelta 25 mg is the one on your list.']] as const) {
    const { gateway } = scripted({ [OPENAI_PROVIDER]: [{ text: readBack }] });
    const { stream } = drafts();
    const owned = responder(gateway, undefined, stored ? async () => stored : undefined);
    const reply = await owned.respond(turn(`stream-label-${name}`, { replyStream: stream, ...extra }), time);
    expect([name, reply]).toEqual([name, readBack]);
    expect([name, (await stream.settle(reply)).stopped]).toEqual([name, undefined]);
  }
});

it('a primary that dies mid-answer has its draft withdrawn and the fallback answer replaces it', async () => {
  const { gateway, requests } = scripted({
    [OPENAI_PROVIDER]: [{ text: `The primary started ${words(120, 'half')}`, streamThenFail: 'transient' }, { fail: 'transient' }],
    [ANTHROPIC_PROVIDER]: [{ text: 'The fallback answer, whole.' }],
  });
  const { shown, stream } = drafts();
  const reply = await responder(gateway).respond(turn('stream-4', { replyStream: stream }), time);
  const outcome = await stream.settle(reply);
  expect(reply).toBe('The fallback answer, whole.');
  expect(requests.map((request) => request.step.provider)).toEqual([OPENAI_PROVIDER, OPENAI_PROVIDER, ANTHROPIC_PROVIDER]);
  expect(shown.some((text) => text.startsWith('The primary started'))).toBe(true);
  expect(shown.at(-1)).toBe('');
  expect(outcome).toMatchObject({ outcome: 'none', withdrawals: 1 });
});

it('a side call in the same turn (a subagent, a title, a reaction) never feeds the stream', async () => {
  const { gateway, requests } = scripted({ [OPENAI_PROVIDER]: [{ text: `Done. ${words(80)}` }, { text: '{"reaction":"👌"}' }] });
  const { stream } = drafts();
  const owner = responder(gateway);
  await owner.respond(turn('stream-5', { replyStream: stream }), time);
  await owner.chooseReaction(turn('stream-5', { replyStream: stream }));
  expect(requests.filter((request) => 'stream' in request)).toHaveLength(1);
});

it('records the answering call\'s time to first token on its reply hop', async () => {
  const base = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, latency_ms: 1 };
  const gateway: LLMGatewayAdapter = { complete: async (input) => ({ ok: true, data: { ...base, model: input.request.model, text: 'Done.', ...(input.stream ? { ttft_ms: 420 } : {}) } }) };
  const hops: TurnLogEntry[] = [];
  const { stream } = drafts();
  await responder(gateway, (entry) => hops.push(entry)).respond(turn('stream-6', { replyStream: stream }), time);
  await responder(gateway, (entry) => hops.push(entry)).respond(turn('stream-7'), time);
  expect(hops.filter((entry) => entry.hop === 'llm_reply').map((entry) => entry.ttft_ms)).toEqual([420, undefined]);
});

it('a streamed answer that wrote the cache for an hour and five minutes is delivered, not dropped as oversize', async () => {
  // The staging app-chat shape: streamed, both cache writes reported, about 736 output tokens.
  const text = 'Your afternoon has two open hours after the review. '.repeat(55);
  const envelope = { input_tokens: 48_000, output_tokens: 736, cache_read_input_tokens: 0, cache_write_input_tokens: 41_000, cache_write_1h_input_tokens: 30_000, latency_ms: 9_000 };
  const gateway: LLMGatewayAdapter = { complete: async (input) => ({ ok: true, data: { ...envelope, model: input.request.model, text, ...(input.stream ? { ttft_ms: 1_200 } : {}) } }) };
  const hops: TurnLogEntry[] = [];
  const { stream } = drafts();
  const reply = await responder(gateway, (entry) => hops.push(entry)).respond(turn('stream-cache', { replyStream: stream }), time);
  expect(reply).toBe(text);
  expect(hops.some((entry) => entry.hop === 'llm_reply' && entry.ok === false)).toBe(false);
});

// Claude as the owner path's provider, through the real adapter: Sonnet streams part of an answer and then refuses. What
// it showed is withdrawn, the refusal goes straight to OpenAI (no second Sonnet call), and Terra's answer is the reply.
it('with Claude chosen, a refusal after streamed text is withdrawn and the OpenAI answer replaces it', async () => {
  const partial = `Sure, here is the start ${words(60, 'part')}`;
  const anthropicCalls: unknown[] = [];
  const events = [
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...(partial.match(/.{1,12}/gs) ?? []).map((text) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
  ];
  const refusal = { id: 'msg_r', type: 'message', role: 'assistant', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, content: [{ type: 'text', text: partial }], stop_reason: 'refusal',
    stop_details: { type: 'refusal', category: 'general_harms', explanation: 'not shown' }, usage: { input_tokens: 40, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  const client = { messages: {
    create: async () => { throw new Error('the unstreamed call ran'); },
    stream: (body: unknown) => {
      anthropicCalls.push(body);
      const run = (async function* () { for (const event of events) { yield event; await tick(); } })();
      return { [Symbol.asyncIterator]: () => run, finalMessage: async () => { for await (const _event of run) { /* drain */ } return refusal; } };
    },
  } };
  const { gateway: openai, requests } = scripted({ [OPENAI_PROVIDER]: [{ text: `Terra's answer, whole. ${words(40)}` }] });
  const gateway = routedGateway({ [ANTHROPIC_PROVIDER]: new AnthropicMessagesAdapter({ apiKey: 'fixture-anthropic', client: client as never }), [OPENAI_PROVIDER]: openai });
  const args: Parameters<typeof createOwnerResponder> = [{ openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic' }];
  args[4] = { timezone: 'Asia/Kolkata', now: () => new Date('2026-10-20T08:20:00Z') }; args[5] = [getContextHandler({ timezone: 'Asia/Kolkata', now: () => new Date('2026-10-20T08:20:00Z') })]; args[10] = gateway; args[18] = ['👌'];
  const { shown, stream } = drafts();
  const reply = await createOwnerResponder(...args).respond(turn('stream-claude-refusal', { replyStream: stream }), time);
  const outcome = await stream.settle(reply);
  expect(reply).toBe(`Terra's answer, whole. ${words(40)}`);
  expect(anthropicCalls).toHaveLength(1);
  expect(requests.map((request) => request.request.model)).toEqual([OPENAI_GPT_6_1_TERRA_MODEL]);
  expect(shown.some((text) => text.startsWith('Sure, here is the start'))).toBe(true);
  expect(shown.filter((text) => text.startsWith('Sure')).every((text) => !reply.startsWith(text))).toBe(true);
  for (const text of shown.slice(shown.lastIndexOf('') + 1)) expect(reply.startsWith(text)).toBe(true);
  expect(outcome).toMatchObject({ outcome: 'matched', withdrawals: 1 });
});
