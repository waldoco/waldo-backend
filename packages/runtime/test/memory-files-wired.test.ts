import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { WALDO_CHAT_MODEL } from '@waldo/contracts';
import type { LLMGatewayAdapter, LLMGatewayRequest } from '../src/llm/provider';
import { createOwnerResponder } from '../src/channels/owner-turn';
import { waldoNotesBook } from '../src/channels/waldo-notes';
import { claimStore } from '../src/memory/claims';
import { ownerMemoryFiles } from '../src/memory/memory-file-tools';
import { MEMORY_FILES_LEAD } from '../src/prompt/messaging-behavior';
import { ownerTyped } from './helpers/owner-typed';

// MEMORY_FILES as the owner object wires it: every owner turn and every run Waldo starts sees Waldo's memory files in the
// system text, seeded once from the pinned blocks and the notes page, in place of the pinned blocks; the one memory_files
// handler writes them, and the next turn sees the write. Synthetic owner text throughout.
const ISO = '2026-11-30T09:00:00.000Z';
const timer = async <T,>(_hop: string, work: () => Promise<T>) => work();
let seq = 0;
const inOwner = <T,>(work: (state: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`mf-wired-${seq += 1}`)), async (_i, state) => work(state));

describe('MEMORY_FILES wired into the owner\'s turns and runs', () => {
  it('a turn and a Waldo-started run see the seeded files in the system text, and a write reaches the next turn', () => inOwner(async state => {
    const sql = state.storage.sql;
    const store = claimStore(sql);
    store.add({ kind: 'preference', text: 'Prefers aisle seats on short flights', source: 'stated', evidence: '"Prefers aisle seats on short flights"', origin: 'owner', source_ref: 'owner, m1' }, ISO);
    waldoNotesBook(sql).write({ text: 'Watching: the lease reply.', revision: 0, by: 'waldo', outside: false, at: '2026-11-29T20:00' });
    const files = ownerMemoryFiles(sql, store, () => waldoNotesBook(sql).read(), () => WALDO_CHAT_MODEL);
    const requests: LLMGatewayRequest['request'][] = [];
    const gateway: LLMGatewayAdapter = { async complete(request) {
      requests.push(request.request);
      return { ok: true as const, data: { model: request.request.model, text: request.request.response_format ? '{}' : 'Noted.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
    } };
    const owner = createOwnerResponder({ openaiApiKey: 'fixture-openai', primary: 'openai', toolLoader: 'harness' }, undefined, store, undefined, undefined, [files.handler as never], undefined, false, undefined, undefined, gateway,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { memoryFiles: files.section });
    const last = () => requests.filter(request => !request.response_format).at(-1)!;

    await owner.respond(ownerTyped({ traceId: 'mf-1', conversationRef: 'owner', surface: 'app', text: 'book me a flight to Pune' }), timer);
    const turn = last();
    expect(turn.system).toContain(MEMORY_FILES_LEAD);
    expect(turn.system).toContain('Prefers aisle seats on short flights');
    // The notes are read on demand: the index names them, the card is the only file at the top.
    expect(turn.system).not.toContain('Watching: the lease reply.');
    expect(turn.system).toContain('- notes: your working notes');
    // The pinned blocks are not also sent: the files take their place.
    expect(JSON.stringify(turn.messages)).not.toContain('Prefers aisle seats on short flights');
    // The handler is in the turn's catalogue, reached with find_tools and use_tool like any tool beyond the core list.
    expect(turn.system).toMatch(/- quests: [^\n]*memory_files/);

    await owner.prompt('job-1', 'owner', 'Check the loops.', timer, 'app', ['memory_files']);
    expect(last().system).toContain('Prefers aisle seats on short flights');

    const card = /<profile revision="(\d+)"/.exec(turn.system!)![1]!;
    const wrote = await files.handler.handle({ command: 'insert', path: 'profile', read_revision: Number(card), insert_line: 0, insert_text: 'Pune trip next week.', reason: 'trip planned' }, { turnId: 'mf-1' } as never);
    expect(wrote).toMatchObject({ ok: true });
    await owner.respond(ownerTyped({ traceId: 'mf-2', conversationRef: 'owner', surface: 'app', text: 'thanks' }), timer);
    // The card at the top stays as this conversation began; the write rides the newest message as a change.
    expect(JSON.stringify(last().messages)).toContain('+ Pune trip next week.');
  }));

  it('without the switch the turn has no memory files section', () => inOwner(async () => {
    const requests: LLMGatewayRequest['request'][] = [];
    const gateway: LLMGatewayAdapter = { async complete(request) { requests.push(request.request); return { ok: true as const, data: { model: request.request.model, text: 'Noted.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } }; } };
    const owner = createOwnerResponder({ openaiApiKey: 'fixture-openai', primary: 'openai', toolLoader: 'harness' }, undefined, undefined, undefined, undefined, [], undefined, false, undefined, undefined, gateway);
    await owner.respond(ownerTyped({ traceId: 'mf-off', conversationRef: 'owner', surface: 'app', text: 'hi' }), timer);
    expect(requests.at(-1)!.system).not.toContain(MEMORY_FILES_LEAD);
  }));
});
