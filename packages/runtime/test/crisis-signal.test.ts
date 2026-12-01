import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createOwnerResponder } from '../src/channels/owner-turn';
import { readSafetyFlag, withChatSafety } from '../src/conversation/safety-flag';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { memoryInbox, memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { runLoopTimer, seedLoop, type OneLoopDeps } from '../src/tasks/one-loop';
import { outcomeOfEnd } from '../src/tasks/outcome';
import type { EndRunArgs } from '@waldo/contracts';
import { runLease } from '../src/tasks/run-lease';
import { ensureSchema } from '../src/tracer/schema';
import { ownerTyped } from './helpers/owner-typed';
import { sends } from './helpers/run-end';

// The crisis signal is the model's structured flag, never a match on its words: a flagged reply carries the owner's
// country line, and an unflagged one is delivered exactly as written.
const ZONE = 'Asia/Kolkata';
const IN_SELF_HARM = 'Tele-MANAS on 14416';
const IN_EMERGENCY = 'If this is an emergency, call 112 now.';

describe('the safety flag', () => {
  it('reads a closing flag line and leaves every other reply alone', () => {
    expect(readSafetyFlag('I am here with you.\n{"safety":"self_harm"}')).toEqual({ words: 'I am here with you.', safety: 'self_harm' });
    expect(readSafetyFlag('Words.\n{"safety":"suicide"}').safety).toBeNull();
    expect(readSafetyFlag('Words.\n{"safety":"self_harm","extra":1}').safety).toBeNull();
    const plain = 'You mentioned feeling low; want to talk it through?';
    expect(withChatSafety(plain, ZONE, null)).toBe(plain);
  });
  it('is a field of end_run', () => {
    expect(outcomeOfEnd(sends('Call now.', { safety: 'medical_emergency' })).outcome).toEqual({ outcome: 'speak', safety: 'medical_emergency' });
  });
});

const inObject = <T>(name: string, work: (sql: SqlStorage, storage: DurableObjectStorage) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_i, state) => { ensureSchema(state.storage); return work(state.storage.sql, state.storage); });

const loopSaying = async (name: string, reply: EndRunArgs) => inObject(name, async (sql, storage) => {
  let now = zonedMinute('2026-11-30', 7 * 60, ZONE);
  const scheduler = new Scheduler(sql, storage, { ...productionDeps(), now: () => now });
  const outbox = memoryOutbox();
  let id = 0;
  const deps: OneLoopDeps = {
    jobs: loopJobs(sql, scheduler, () => now), lease: runLease(sql, () => now), inbox: memoryInbox(), told: memoryToldToday(), outbox,
    life: { summary: () => 'Life model: nothing yet.', goals: () => '' }, now: () => now, zone: () => ZONE, localNow: () => '2026-11-30T07:30', notes: () => '',
    standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null,
    run: async () => reply, record: () => undefined, newId: () => String(++id),
  };
  now = zonedMinute('2026-11-30', 451, ZONE);
  await seedLoop(deps);
  await scheduler.dispatchDue({ loop_run: async entry => { await runLoopTimer(deps, entry.payload_refs.id!); } });
  return outbox.sent.map(sent => sent.words);
});

describe('a loop run the model flagged', () => {
  it('speaks its words with the country line under them', async () => {
    const [said] = await loopSaying('crisis-loop-1', sends('I saw your message from last night. I am here.', { safety: 'self_harm' }));
    expect(said).toMatch(/^I saw your message from last night\. I am here\.\n\n/u);
    expect(said).toContain(IN_SELF_HARM);
  });
  it('an unflagged run speaks exactly its words', async () => {
    expect(await loopSaying('crisis-loop-2', sends('Morning. Two meetings today.'))).toEqual(['Morning. Two meetings today.']);
  });
});

const timer = async <T,>(_hop: string, work: () => Promise<T>) => work();
let prompts: string[] = [];
const chatSaying = async (reply: string, oneLoop = true, surface: 'app' | 'whatsapp' | 'imessage' | 'telegram' = 'whatsapp') => {
  prompts = [];
  const gateway: LLMGatewayAdapter = { async complete(request) {
    if (!request.request.response_format) prompts.push(JSON.stringify(request.request));
    const text = request.request.response_format ? '{}' : reply;
    return { ok: true as const, data: { model: request.request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  const responder = createOwnerResponder('fixture', undefined, undefined, undefined, { timezone: ZONE, now: () => new Date() }, [] as never, undefined, false, undefined, undefined, gateway,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, oneLoop ? { oneLoop: true } : undefined);
  const turn = ownerTyped({ traceId: `owner-${crypto.randomUUID()}`, conversationRef: 'owner', surface, text: 'My chest hurts and my left arm is numb.', messageRef: { id: `wamid.${crypto.randomUUID()}`, conversationRef: 'owner' } });
  return JSON.stringify(await responder.respond(turn, timer));
};

describe('a chat reply the model flagged', () => {
  it('reaches the owner without the flag line and with the country line', async () => {
    const said = await chatSaying('Stop what you are doing and sit down. Is anyone with you?\n{"safety":"medical_emergency"}');
    expect(said).toContain('Is anyone with you?');
    expect(said).toContain(IN_EMERGENCY);
    expect(said).not.toContain('"safety"');
    expect(prompts[0]).toContain('{\\"safety\\":\\"medical_emergency\\"}');
  });
  it('an unflagged reply is unchanged', async () => {
    const said = await chatSaying('Sit down and tell me more about the pain.');
    expect(said).toContain('Sit down and tell me more about the pain.');
    expect(said).not.toContain('112');
  });
  it.each(['app', 'whatsapp', 'imessage', 'telegram'] as const)('%s, switch off: a flagged reply carries the country line, not the flag', async (surface) => {
    const said = await chatSaying("I'm here, and I'm staying with you.\n{\"safety\":\"self_harm\"}", false, surface);
    expect(said).toContain("I'm staying with you.");
    expect(said).toContain(IN_SELF_HARM);
    expect(said).not.toContain('"safety"');
    expect(prompts[0]).toContain('{\\"safety\\":\\"self_harm\\"}');
  });
});
