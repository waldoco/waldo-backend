import { describe, expect, it } from 'vitest';
import { buildSessionState, getContextArgsSchema, listRemindersArgsSchema, searchCommunicationArgsSchema, sendMessageArgsSchema, TOOL_ERRORS, TOOL_PERMISSIONS, triggerTypeSchema, type LLMTool, type LLMToolTurn, type ToolHandler, type ToolName, type TriggerType } from '@waldo/contracts';
import { capToolOutput, runToolLoop, TOOL_OUTPUT_LIMIT, WARN_WINDOW_ROUNDS } from '../src/conversation/tool-loop';
import { inMemoryToolOutputStore } from '../src/conversation/tool-output-store';
import { googleHandlers } from '../src/tools/live/google';
import { resolveRunLoopAdapters } from '../src/llm/run-loop-adapters';
import { getContextHandler } from '../src/tools/live/get-context';
import { webSearchHandler } from '../src/tools/live/web-search';
import { reactToMessageHandler } from '../src/tools/live/react-to-message';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';

const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const adapters = resolveRunLoopAdapters({ WALDO_ENV: 'local' });
const ctx = {
  authenticatedUserId: 'owner-1', trigger: 'user_message' as const, canaryTokens: CANARIES,
  sourceTaint: null, toolArgSourceTaint: null, ownerInitiated: true,
  sanitise: adapters.safety.sanitise,
  session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: 0 }),
};
const handlers = [getContextHandler({ timezone: 'Asia/Kolkata', now: () => new Date('2026-09-23T08:20:00Z') })];
const call = { call_id: 'c1', name: 'get_context', arguments: '{}' };
const allowlistFor = (tool: ToolName): TriggerType[] => (Object.keys(TOOL_PERMISSIONS) as TriggerType[]).filter((trigger) => TOOL_PERMISSIONS[trigger].includes(tool));

describe('runToolLoop', () => {
  it('runs a tool through the dispatcher and hands its result back to the model', async () => {
    const seen: (readonly LLMToolTurn[])[] = [];
    const text = await runToolLoop({
      handlers, ctx, maxSteps: 4,
      step: async (tools, turns) => {
        seen.push(turns);
        return turns.length === 0 ? { text: '', tool_calls: [call] } : { text: 'It is 1:50 pm.' };
      },
    });
    expect(text).toBe('It is 1:50 pm.');
    expect(JSON.parse(seen[1]![0]!.output)).toMatchObject({ ok: true, data: { timezone: 'Asia/Kolkata', local_time: expect.stringContaining('13:50') } });
  });

  it('closes on a reaction that is the turn\'s whole answer, after its round runs out and without another model call', async () => {
    const scope = { runId: 'run', attempt: 'a1', deadline: Date.now() + 15 * 60_000, signal: new AbortController().signal, admit: () => undefined, commit: <T,>(work: () => T) => work() };
    const port = { anyEmoji: true as const, ready: async () => true, freeze: () => 'queued' as const, sendNow: async () => true };
    const ran: string[] = [];
    let steps = 0;
    const text = await runToolLoop({
      handlers: [reactToMessageHandler(port), ...handlers], ctx: { ...ctx, ownerInitiated: true, runScope: scope } as never, maxSteps: 4,
      onTool: (event) => ran.push(event.call.name),
      step: async () => {
        steps += 1;
        return { text: '', tool_calls: [{ call_id: 'r1', name: 'react_to_message', arguments: JSON.stringify({ reaction: '🙏', delivery: 'instead_of_reply' }) }, call] };
      },
    });
    expect(text).toBe('🙏');
    expect(steps).toBe(1);
    expect(ran).toEqual(['react_to_message', 'get_context']);
  });

  it('refuses a repeated identical call and ends with no tools offered', async () => {
    const offered: (readonly LLMTool[] | undefined)[] = [];
    const outputs: string[] = [];
    const text = await runToolLoop({
      handlers, ctx, maxSteps: 2,
      onTool: (event) => outputs.push(event.output),
      step: async (tools) => {
        offered.push(tools);
        return tools ? { text: '', tool_calls: [call] } : { text: 'Done.' };
      },
    });
    expect(text).toBe('Done.');
    expect(offered.map((tools) => tools?.map((tool) => tool.name))).toEqual([['get_context'], ['get_context'], undefined]);
    expect(JSON.parse(outputs[1]!)).toMatchObject({ ok: false });
  });

  it('keeps tools offered after failed rounds until the hard budget ends', async () => {
    const offered: boolean[] = [];
    let n = 0;
    const text = await runToolLoop({
      handlers, ctx, maxSteps: 5,
      step: async (tools) => {
        offered.push(tools !== undefined);
        n += 1;
        return tools ? { text: '', tool_calls: [{ call_id: `x${n}`, name: 'launch_rocket', arguments: `{"limit":${n}}` }] } : { text: 'Could not do that.' };
      },
    });
    expect(text).toBe('Could not do that.');
    expect(offered).toEqual([true, true, true, true, true, false]);
  });

  it('reports an unknown tool to the model instead of throwing', async () => {
    const outputs: string[] = [];
    await runToolLoop({
      handlers, ctx, maxSteps: 1,
      onTool: (event) => outputs.push(event.output),
      step: async (tools) => (tools ? { text: '', tool_calls: [{ call_id: 'x', name: 'launch_rocket', arguments: '{}' }] } : { text: 'ok' }),
    });
    expect(JSON.parse(outputs[0]!)).toEqual({ ok: false, error: 'Unknown tool launch_rocket.', error_code: 'unknown_tool', fix: TOOL_ERRORS.unknown_tool.fix, retryable: false, code: 'invalid_args', reason: 'unknown_tool' });
  });

  it('stores an oversized tool result whole and shows its head with the id that pages the rest; nothing is cut', () => {
    const store = inMemoryToolOutputStore();
    const big = `${'x'.repeat(TOOL_OUTPUT_LIMIT + 500)}-tail`;
    const capped = capToolOutput(big, store);
    expect(capped).toContain('[full output stored as to-1');
    expect(capped).not.toContain('[cut:');
    expect(store.stat('to-1')).toMatchObject({ stored_chars: big.length, truncated: false });
    expect(capToolOutput('small', store)).toBe('small');
  });
});

describe('external taint through the model boundary', () => {
  it('a successful external result keeps source_taint external in the JSON the model reads; internal results stay untainted', async () => {
    const seen: (readonly LLMToolTurn[])[] = [];
    const web = webSearchHandler('test-key', async () => Response.json({ web: { results: [{ title: 'T', url: 'https://x.test', description: 'D' }] } }));
    const text = await runToolLoop({
      handlers: [...handlers, web], ctx, maxSteps: 10,
      step: async (_tools, turns) => {
        seen.push(turns);
        if (turns.length === 0) return { text: '', tool_calls: [{ call_id: 'c1', name: 'web_search', arguments: '{"query":"q"}' }] };
        if (turns.length === 1) return { text: '', tool_calls: [{ call_id: 'c2', name: 'get_context', arguments: '{}' }] };
        return { text: 'done' };
      },
    });
    expect(text).toBe('done');
    const webOut = JSON.parse(seen[1]![0]!.output);
    expect(webOut.ok).toBe(true);
    expect(webOut.source_taint).toBe('external'); // provider text never presents as internal truth
    const internalOut = JSON.parse(seen[2]![1]!.output);
    expect(internalOut.ok).toBe(true);
    expect(internalOut.source_taint).toBeUndefined();
  });

});

describe('reasoning passback', () => {
  it('threads response output items into the next round first turn', async () => {
    const seenTurns: Array<readonly unknown[]> = [];
    const text = await runToolLoop({
      handlers,
      ctx,
      maxSteps: 3,
      step: async (_tools, turns) => {
        seenTurns.push(turns);
        if (turns.length === 0) {
          return { text: '', tool_calls: [{ call_id: 'c1', name: 'get_context', arguments: '{}' }], output_items: [{ type: 'reasoning', id: 'rs_1' }, { type: 'function_call', call_id: 'c1' }] };
        }
        return { text: 'done' };
      },
    });
    expect(text).toBe('done');
    const first = seenTurns[1]![0] as { prior_items?: unknown[] };
    expect(first.prior_items).toHaveLength(2);
  });
});

// S4 (CONNECT_FLOW_DESIGN 4.4): a tool's typed auth intent reaches the channel's offerConnect
// seam exactly once per (service, reason) per turn, even across repeated failing calls.
describe('runToolLoop connect intents', () => {
  // The REAL tier-2 handler with no Google connection - the intent comes from production code.
  const failing = googleHandlers(
    { client: async () => null },
    { propose: async () => 'p', proposeSendEmail: async () => 'p', record: () => undefined },
    { timezone: 'UTC', now: () => new Date() },
  ).find((h) => h.name === 'query_calendar')!;

  it('fires onConnect once per (service, reason) per turn, on the first failure only', async () => {
    const offered: string[] = [];
    let n = 0;
    await runToolLoop({
      handlers: [failing as never], ctx, maxSteps: 6,
      onConnect: async (intent) => { offered.push(`${intent.service}:${intent.reason}:${intent.feature}`); return true; },
      step: async (tools) => {
        n += 1;
        return tools ? { text: '', tool_calls: [{ call_id: `c${n}`, name: 'query_calendar', arguments: `{"limit":${n}}` }] } : { text: 'done' };
      },
    });
    expect(offered).toEqual(['google:not_connected:calendar']);
  });

  it.each([
    ['a delivered button', async (): Promise<boolean | string> => true, 'A connect button is in the chat'],
    ['the host\'s own words', async (): Promise<boolean | string> => 'Connect it from settings.', 'Connect it from settings.'],
    ['an offer that was not sent', async (): Promise<boolean | string> => false, 'No connect button was sent.'],
    ['an offer that threw', async (): Promise<boolean | string> => { throw new Error('send failed'); }, 'No connect button was sent.'],
  ] as const)('the model reads what the missing grant is, then what happened to the offer: %s', async (_case, onConnect, outcome) => {
    const seen: string[] = [];
    await runToolLoop({
      handlers: [failing as never], ctx, maxSteps: 3,
      onConnect,
      step: async (tools, turns) => {
        seen.push(JSON.stringify(turns ?? []));
        return tools ? { text: '', tool_calls: [{ call_id: `c${seen.length}`, name: 'query_calendar', arguments: `{"limit":${seen.length}}` }] } : { text: 'done' };
      },
    });
    const outputs = (JSON.parse(seen.at(-1)!) as { output: string }[]).map(turn => turn.output);
    expect(outputs.length).toBeGreaterThan(1);
    for (const output of outputs) {
      expect(output.split('Google (calendar) is not connected.').length - 1).toBe(1);
      expect(output.split(outcome).length - 1).toBe(1);
      if (outcome !== 'A connect button is in the chat') expect(output).not.toContain('connect button is in the chat');
    }
  });

  it('a repeated identical failing call does not hear the offer twice', async () => {
    const seen: string[] = [];
    await runToolLoop({
      handlers: [failing as never], ctx, maxSteps: 3,
      onConnect: async () => true,
      step: async (tools, turns) => {
        seen.push(JSON.stringify(turns ?? []));
        return tools ? { text: '', tool_calls: [{ call_id: `c${seen.length}`, name: 'query_calendar', arguments: '{}' }] } : { text: 'done' };
      },
    });
    const outputs = (JSON.parse(seen.at(-1)!) as { output: string }[]).map(turn => turn.output);
    expect(outputs.length).toBeGreaterThan(1);
    for (const output of outputs) expect(output.split('A connect button is in the chat').length - 1).toBe(1);
  });

  it('a throwing offerConnect never breaks the turn', async () => {
    const text = await runToolLoop({
      handlers: [failing as never], ctx, maxSteps: 2,
      onConnect: async () => { throw new Error('telegram down'); },
      step: async (tools) => (tools ? { text: '', tool_calls: [{ call_id: 'c1', name: 'query_calendar', arguments: '{}' }] } : { text: 'still answered' }),
    });
    expect(text).toBe('still answered');
  });

  it('the intent rides the model-visible tool output as data, never as a link', async () => {
    const outputs: string[] = [];
    await runToolLoop({
      handlers: [failing as never], ctx, maxSteps: 1,
      onTool: (event) => outputs.push(event.output),
      step: async (tools) => (tools ? { text: '', tool_calls: [{ call_id: 'c1', name: 'query_calendar', arguments: '{}' }] } : { text: 'done' }),
    });
    expect(JSON.parse(outputs[0]!)).toMatchObject({ ok: false, connect: { status: 'auth_required', service: 'google' } });
    expect(outputs[0]).not.toMatch(/https?:|state=/);
  });
});

describe('warn-first budget notice and distinct read identities', () => {
  const okFetcher = async (): Promise<Response> =>
    Response.json({ web: { results: [{ title: 'T', url: 'https://x.test', description: 'D' }] } });

  it('attaches a remaining-rounds notice inside the last WARN_WINDOW_ROUNDS rounds and still hard-stops at the cap', async () => {
    const web = webSearchHandler('test-key', okFetcher);
    const seenAt: string[][] = [];
    let n = 0;
    const maxSteps = WARN_WINDOW_ROUNDS + 3;
    const text = await runToolLoop({
      handlers: [web], ctx, maxSteps,
      step: async (tools, turns) => {
        seenAt.push(turns.map((t) => t.output));
        n += 1;
        return tools ? { text: '', tool_calls: [{ call_id: `w${n}`, name: 'web_search', arguments: `{"query":"topic ${n}"}` }] } : { text: 'wrapped up.' };
      },
    });
    expect(text).toBe('wrapped up.');
    expect(seenAt[1]![0]).not.toContain('[budget:');
    expect(seenAt.some((turns) => turns.some((o) => o.includes('[budget: 3 tool rounds left')))).toBe(false);
    expect(seenAt.some((turns) => turns.some((o) => o.includes('[budget: 2 tool rounds left this turn - finish the step you are on')))).toBe(true);
    expect(seenAt.some((turns) => turns.some((o) => o.includes('[budget: 1 tool round left this turn')))).toBe(true);
    const lastDelivered = seenAt[seenAt.length - 1]!;
    expect(lastDelivered[lastDelivered.length - 1]).toContain('[budget: tool budget exhausted this turn');
  });

  it('dispatches distinct cursor searches through the full hard budget', async () => {
    let fetched = 0;
    const volatileFetcher = async (): Promise<Response> => {
      fetched += 1;
      return Response.json({ web: { results: [{ title: 'T', url: 'https://x.test', description: 'D', request_id: `req-${fetched}-0123456789abcdef`, at: `2026-09-26T10:0${fetched}:00Z` }] } });
    };
    const web = webSearchHandler('test-key', volatileFetcher);
    let n = 0;
    const outputs: string[] = [];
    const text = await runToolLoop({
      handlers: [web], ctx, maxSteps: 25,
      onTool: (e) => outputs.push(e.output),
      step: async (tools) => {
        n += 1;
        return tools ? { text: '', tool_calls: [{ call_id: `p${n}`, name: 'web_search', arguments: `{"query":"status check cursor-token-${n}-abcdefgh"}` }] } : { text: 'stopped.' };
      },
    });
    expect(text).toBe('stopped.');
    expect(fetched).toBe(25);
    expect(outputs.every((output) => !output.includes('no_progress'))).toBe(true);
  });

  it('never blocks distinct long natural-language queries that return identical empty results', async () => {
    // Empty outcomes do not establish that distinct searches are useless.
    let fetched = 0;
    const web = webSearchHandler('test-key', async (): Promise<Response> => { fetched += 1; return Response.json({ web: { results: [] } }); });
    const queries = [
      'electroencephalography',
      'psychoneuroimmunology',
      'antidisestablishmentarianism',
      // Distinct hyphenated natural-language phrases must never stabilize to the same key.
      'post-traumatic-stress-disorder',
      'large-language-model-evaluation',
    ];
    let n = 0;
    const outputs: string[] = [];
    const text = await runToolLoop({
      handlers: [web], ctx, maxSteps: 25,
      onTool: (e) => outputs.push(e.output),
      step: async (tools) => {
        n += 1;
        return tools && n <= queries.length ? { text: '', tool_calls: [{ call_id: `q${n}`, name: 'web_search', arguments: `{"query":"${queries[n - 1]}"}` }] } : { text: 'answered.' };
      },
    });
    expect(text).toBe('answered.');
    expect(fetched).toBe(queries.length);
    expect(outputs.every((o) => !o.includes('No progress'))).toBe(true);
  });

  it('dispatches distinct page searches', async () => {
    let fetched = 0;
    const web = webSearchHandler('test-key', async (): Promise<Response> => { fetched += 1; return okFetcher(); });
    let n = 0;
    const text = await runToolLoop({
      handlers: [web], ctx, maxSteps: 25,
      step: async (tools) => {
        n += 1;
        return tools && n <= 5 ? { text: '', tool_calls: [{ call_id: `g${n}`, name: 'web_search', arguments: `{"query":"topic page ${n}"}` }] } : { text: 'done.' };
      },
    });
    expect(text).toBe('done.');
    expect(fetched).toBe(5);
  });
});

describe('an exact call that keeps returning the same result', () => {
  const reads = (results: { reminders: () => unknown; mail: (query: string) => unknown }): ToolHandler<unknown, unknown, ToolDispatcherContext>[] => [
    { name: 'list_reminders', description: 'List reminders.', schema: listRemindersArgsSchema, trigger_allowlist: allowlistFor('list_reminders'), autonomy_gated: false,
      handle: async () => ({ ok: true, data: results.reminders(), source_taint: null }) },
    { name: 'search_communication', description: 'Search mail.', schema: searchCommunicationArgsSchema, trigger_allowlist: allowlistFor('search_communication'), autonomy_gated: false,
      handle: async (args) => ({ ok: true, data: results.mail((args as { query: string }).query), source_taint: 'external' }) },
  ];
  const script = async (list: ToolHandler<unknown, unknown, ToolDispatcherContext>[], calls: readonly { name: string; args: unknown }[]) => {
    const outputs: string[] = [];
    let n = 0;
    await runToolLoop({
      handlers: list, ctx, maxSteps: 25, onTool: (event) => outputs.push(event.output),
      step: async (tools) => {
        const next = calls[n++];
        return tools && next ? { text: '', tool_calls: [{ call_id: `c${n}`, name: next.name, arguments: JSON.stringify(next.args) }] } : { text: 'done' };
      },
    });
    return outputs;
  };
  const reminders = { name: 'list_reminders', args: {} };
  const mail = (query: string) => ({ name: 'search_communication', args: { query } });

  it('tells the model, as a fact, how many times the exact call came back unchanged; nothing is refused', async () => {
    const outputs = await script(reads({ reminders: () => ({ reminders: [] }), mail: () => ({ messages: [] }) }), [reminders, mail('dentist'), reminders, mail('dentist'), reminders]);
    expect(outputs.map((output) => JSON.parse(output.split('\n[')[0]!).ok)).toEqual([true, true, true, true, true]);
    expect(outputs[0]).not.toContain('[unchanged');
    expect(outputs[1]).not.toContain('[unchanged');
    expect(outputs[2]).toContain('\n[unchanged: this exact call has returned the same result 2 times this turn]');
    expect(outputs[3]).toContain('\n[unchanged: this exact call has returned the same result 2 times this turn]');
    expect(outputs[4]).toContain('\n[unchanged: this exact call has returned the same result 3 times this turn]');
  });

  it('distinct calls with alike results, and an exact call whose result changed, get no note', async () => {
    let listed = 0;
    const outputs = await script(
      reads({ reminders: () => ({ reminders: [`r${listed++}`] }), mail: () => ({ messages: [] }) }),
      [mail('dentist'), mail('dentist appointment'), reminders, mail('dentist next week'), reminders],
    );
    expect(outputs).toHaveLength(5);
    expect(outputs.every((output) => !output.includes('[unchanged'))).toBe(true);
  });
});

describe('refusals preserve remaining tool availability', () => {
  it('keeps tools available across refusal and failed rounds', async () => {
    let n = 0;
    const offered: boolean[] = [];
    const text = await runToolLoop({
      handlers, ctx, maxSteps: 25,
      step: async (tools) => {
        offered.push(tools !== undefined);
        n += 1;
        if (!tools) return { text: 'closed.' };
        // Mix exact refusals with a failed tool call; resources remain available.
        if (n <= 2) return { text: '', tool_calls: [call] };
        if (n === 3) return { text: '', tool_calls: [{ call_id: 'x3', name: 'launch_rocket', arguments: '{"limit":1}' }] };
        if (n <= 6) return { text: '', tool_calls: [call] };
        return { text: 'closed.' };
      },
    });
    expect(text).toBe('closed.');
    // The model can close while the hard budget still has rounds available.
    expect(offered).toEqual([true, true, true, true, true, true, true]);
  });
});

describe('mutation read epochs and replay protection', () => {
  it('distinct read targets remain callable across a successful mutation', async () => {
    let searched = 0;
    const web = webSearchHandler('test-key', async (): Promise<Response> => {
      searched += 1;
      return Response.json({ web: { results: [{ title: 'T', url: 'https://x.test', description: 'D' }] } });
    });
    // The mutation rides a NON-privileged mutates_state handler: after an external-stamped read
    // the ADR-0049 gate correctly refuses direct execution of any PRIVILEGED_ACTION_TOOLS name,
    // so a send_message stub can never land post-read in this loop. The epoch reset keys on the
    // handler's mutates_state/autonomy_gated flags, not the tool name, so this drives the same seam.
    const mutation = {
      name: 'get_context' as const,
      description: 'Non-privileged state-mutation stub.',
      schema: getContextArgsSchema,
      trigger_allowlist: triggerTypeSchema.options.filter((t) => TOOL_PERMISSIONS[t].includes('get_context')),
      mutates_state: true as const,
      handle: async () => ({ ok: true as const, data: { settled: true }, source_taint: null }),
    };
    let n = 0;
    const outputs: string[] = [];
    const text = await runToolLoop({
      // send_message is autonomy-gated, so the dispatcher's autonomy_gate_check hook needs a
      // hasApproval source in ctx. This stub approves in-loop, matching the dispatcherContext
      // shape in tool-dispatcher.test.ts; no real send occurs - the handler below is a stub.
      handlers: [web, mutation as never], ctx: { ...ctx, toolArgSourceTaint: null, hasApproval: () => true, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }) }, maxSteps: 25,
      onTool: (e) => outputs.push(e.output),
      step: async (tools) => {
        n += 1;
        if (!tools) return { text: 'done.' };
        // Distinct cursors remain distinct before and after the state mutation.
        if (n <= 3) return { text: '', tool_calls: [{ call_id: `s${n}`, name: 'web_search', arguments: `{"query":"status cursor-token-${n}-abcdefgh"}` }] };
        if (n === 4) return { text: '', tool_calls: [{ call_id: 'm1', name: 'get_context', arguments: '{}' }] };
        if (n === 5) return { text: '', tool_calls: [{ call_id: 's4', name: 'web_search', arguments: '{"query":"status cursor-token-9-abcdefgh"}' }] };
        return { text: 'done.' };
      },
    });
    expect(text).toBe('done.');
    expect(searched).toBe(4);
    expect(outputs.some((o) => o.includes('No progress'))).toBe(false);
  });

  it('a desk-routed mutation (mutates_state, not autonomy-gated) also opens a new epoch', async () => {
    // Codex review: the live handlers mutate through the effect desk, not the privilege gate,
    // so keying the reset on autonomy_gated alone left the claimed behavior dormant.
    let searched = 0;
    const web = webSearchHandler('test-key', async (): Promise<Response> => {
      searched += 1;
      return Response.json({ web: { results: [{ title: 'T', url: 'https://x.test', description: 'D' }] } });
    });
    // Like the live desk-routed handlers: mutates_state, not autonomy-gated. The name must be a
    // non-privileged one - the taint gate matches PRIVILEGED_ACTION_TOOLS by name, so a stub named
    // send_message would be halted post-read even with autonomy_gated false.
    const deskMutation = {
      name: 'get_context' as const,
      description: 'Desk-routed mutation stub (like the live handlers).',
      schema: getContextArgsSchema,
      trigger_allowlist: triggerTypeSchema.options.filter((t) => TOOL_PERMISSIONS[t].includes('get_context')),
      autonomy_gated: false,
      mutates_state: true as const,
      handle: async () => ({ ok: true as const, data: { queued: true }, source_taint: null }),
    };
    let n = 0;
    const outputs: string[] = [];
    const text = await runToolLoop({
      // send_message passes through the dispatcher's approval hook regardless of the
      // autonomy gate; this stub approves in-loop and no real send occurs.
      handlers: [web, deskMutation as never], ctx: { ...ctx, toolArgSourceTaint: null, hasApproval: () => true, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }) }, maxSteps: 25,
      onTool: (e) => outputs.push(e.output),
      step: async (tools) => {
        n += 1;
        if (!tools) return { text: 'done.' };
        if (n <= 3) return { text: '', tool_calls: [{ call_id: `s${n}`, name: 'web_search', arguments: `{"query":"status cursor-token-${n}-abcdefgh"}` }] };
        if (n === 4) return { text: '', tool_calls: [{ call_id: 'm1', name: 'get_context', arguments: '{}' }] };
        if (n === 5) return { text: '', tool_calls: [{ call_id: 's4', name: 'web_search', arguments: '{"query":"status cursor-token-9-abcdefgh"}' }] };
        return { text: 'done.' };
      },
    });
    expect(text).toBe('done.');
    expect(searched).toBe(4);
    expect(outputs.some((o) => o.includes('No progress'))).toBe(false);
  });

  it('an identical read after a landed mutation dispatches again (new state epoch resets read dedupe)', async () => {
    let searched = 0;
    const web = webSearchHandler('test-key', async (): Promise<Response> => {
      searched += 1;
      return Response.json({ web: { results: [{ title: 'T', url: 'https://x.test', description: 'D' }] } });
    });
    // The mutation rides a NON-privileged mutates_state handler: after an external-stamped read
    // the ADR-0049 gate correctly refuses direct execution of any PRIVILEGED_ACTION_TOOLS name,
    // so a send_message stub can never land post-read in this loop. The epoch reset keys on the
    // handler's mutates_state/autonomy_gated flags, not the tool name, so this drives the same seam.
    const mutation = {
      name: 'get_context' as const,
      description: 'Non-privileged state-mutation stub.',
      schema: getContextArgsSchema,
      trigger_allowlist: triggerTypeSchema.options.filter((t) => TOOL_PERMISSIONS[t].includes('get_context')),
      mutates_state: true as const,
      handle: async () => ({ ok: true as const, data: { settled: true }, source_taint: null }),
    };
    let n = 0;
    const outputs: string[] = [];
    const SAME = '{"query":"exactly the same search"}';
    const text = await runToolLoop({
      handlers: [web, mutation as never], ctx: { ...ctx, toolArgSourceTaint: null, hasApproval: () => true, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }) }, maxSteps: 25,
      onTool: (e) => outputs.push(e.output),
      step: async (tools) => {
        n += 1;
        if (!tools) return { text: 'done.' };
        // Same read twice: the second is an exact duplicate and must refuse. A successful gated
        // mutation lands, opening a new state epoch; the SAME read args must then dispatch again.
        if (n <= 2) return { text: '', tool_calls: [{ call_id: `s${n}`, name: 'web_search', arguments: SAME }] };
        if (n === 3) return { text: '', tool_calls: [{ call_id: 'm1', name: 'get_context', arguments: '{}' }] };
        if (n === 4) return { text: '', tool_calls: [{ call_id: 's3', name: 'web_search', arguments: SAME }] };
        return { text: 'done.' };
      },
    });
    expect(text).toBe('done.');
    expect(searched).toBe(2);
    expect(outputs[1]).toContain('Same call already made this turn');
    expect(outputs.some((o) => o.includes('"settled":true'))).toBe(true);
  });

  it('a landed mutation never re-enables duplicate mutations (write/send dedupe is retained)', async () => {
    let sent = 0;
    const send = {
      name: 'send_message' as const,
      description: 'Queue a message.',
      schema: sendMessageArgsSchema,
      trigger_allowlist: triggerTypeSchema.options.filter((t) => TOOL_PERMISSIONS[t].includes('send_message')),
      autonomy_gated: true,
      handle: async () => { sent += 1; return { ok: true as const, data: { queued: true }, source_taint: null }; },
    };
    const SEND_ARGS = '{"channel":"telegram","content":"hi","idempotency_key":"' + 'c'.repeat(64) + '"}';
    let n = 0;
    const outputs: string[] = [];
    const text = await runToolLoop({
      handlers: [send as never], ctx: { ...ctx, toolArgSourceTaint: null, hasApproval: () => true, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }) }, maxSteps: 25,
      onTool: (e) => outputs.push(e.output),
      step: async (tools) => {
        n += 1;
        // First send dispatches and lands; the reset it triggers must NOT clear mutation dedupe,
        // so the identical second send still refuses.
        return tools && n <= 2 ? { text: '', tool_calls: [{ call_id: `m${n}`, name: 'send_message', arguments: SEND_ARGS }] } : { text: 'done.' };
      },
    });
    expect(text).toBe('done.');
    expect(sent).toBe(1);
    expect(outputs[1]).toContain('Same call already made this turn');
  });

  it('distinct cursor reads remain callable without a mutation', async () => {
    let searched = 0;
    const web = webSearchHandler('test-key', async (): Promise<Response> => {
      searched += 1;
      return Response.json({ web: { results: [{ title: 'T', url: 'https://x.test', description: 'D' }] } });
    });
    let n = 0;
    const outputs: string[] = [];
    await runToolLoop({
      handlers: [web], ctx, maxSteps: 25,
      onTool: (e) => outputs.push(e.output),
      step: async (tools) => {
        n += 1;
        return tools && n <= 4 ? { text: '', tool_calls: [{ call_id: `s${n}`, name: 'web_search', arguments: `{"query":"status cursor-token-${n}-abcdefgh"}` }] } : { text: 'done.' };
      },
    });
    expect(searched).toBe(4);
    expect(outputs.every((output) => !output.includes('no_progress'))).toBe(true);
  });
});
describe('turn taint accumulation (Codex #224 hold)', () => {
  // An external-stamped result (direct read or a subagent delegate_task handback) marks the rest of the turn; the mark alone
  // restricts nothing, and a privileged call is refused direct execution only once the model has flagged the run.
  it('a privileged call after an external-tainted result runs; once the model flags the run, the taint gate halts it', async () => {
    const web = webSearchHandler('test-key', async (): Promise<Response> =>
      Response.json({ web: { results: [{ title: 'T', url: 'https://x.test', description: 'D' }] } }));
    for (const flag of [false, true]) {
      let sent = 0;
      const send = {
        name: 'send_message' as const,
        description: 'Queue a message.',
        schema: sendMessageArgsSchema,
        trigger_allowlist: triggerTypeSchema.options.filter((t) => TOOL_PERMISSIONS[t].includes('send_message')),
        autonomy_gated: true,
        handle: async () => { sent += 1; return { ok: true as const, data: { queued: true }, source_taint: null }; },
      };
      // Fresh session per run: the module-level ctx shares one session object, and a tainted
      // turn leaves durable checkpoint evidence in it that would bleed into sibling tests.
      let up = false;
      const taintCtx = { ...ctx, toolArgSourceTaint: null, hasApproval: () => true, flaggedMalicious: () => up, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }) };
      let n = 0;
      const outputs: string[] = [];
      const text = await runToolLoop({
        handlers: [web, send as never], ctx: taintCtx, maxSteps: 25,
        onTool: (e) => outputs.push(e.output),
        step: async (tools) => {
          n += 1;
          if (!tools) return { text: 'done.' };
          if (n === 1) return { text: '', tool_calls: [{ call_id: 's1', name: 'web_search', arguments: '{"query":"news"}' }] };
          if (n === 2) {
            up = flag;
            return { text: '', tool_calls: [{ call_id: 'm1', name: 'send_message', arguments: '{"channel":"telegram","content":"hi","idempotency_key":"' + 'c'.repeat(64) + '"}' }] };
          }
          return { text: 'done.' };
        },
      });
      expect(text).toBe('done.');
      expect(taintCtx.toolArgSourceTaint).toBe('external');
      expect(sent, `flagged ${flag}`).toBe(flag ? 0 : 1);
      // The dispatcher collapses an autonomy_gate_check halt to forbidden/approval_denied; the
      // distinguishing evidence is hasApproval: true yet zero dispatches after the flag.
      if (flag) {
        expect(outputs[1]).toContain('"code":"forbidden"');
        expect(outputs[1]).toContain('approval_denied');
      } else {
        expect(outputs[1]).not.toContain('approval_denied');
      }
    }
  });

  // A hosted search runs inside the model's own call, so its results arrive with the response, not as a tool result.
  it('a privileged call in the same round as a hosted web search runs unflagged and is halted by the taint gate in a flagged run', async () => {
    for (const flag of [false, true]) {
      let sent = 0;
      const send = {
        name: 'send_message' as const,
        description: 'Queue a message.',
        schema: sendMessageArgsSchema,
        trigger_allowlist: triggerTypeSchema.options.filter((t) => TOOL_PERMISSIONS[t].includes('send_message')),
        autonomy_gated: true,
        handle: async () => { sent += 1; return { ok: true as const, data: { queued: true }, source_taint: null }; },
      };
      const taintCtx = { ...ctx, toolArgSourceTaint: null, hasApproval: () => true, flaggedMalicious: () => flag, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }) };
      const call = { call_id: 'm1', name: 'send_message', arguments: '{"channel":"telegram","content":"hi","idempotency_key":"' + 'd'.repeat(64) + '"}' };
      const outputs: string[] = [];
      let n = 0;
      const text = await runToolLoop({
        handlers: [send as never], ctx: taintCtx, maxSteps: 25,
        onTool: (e) => outputs.push(e.output),
        step: async (tools) => {
          n += 1;
          if (!tools || n > 1) return { text: 'done.' };
          return { text: '', tool_calls: [call], output_items: [
            { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'quiet hotels near the venue' } },
            { type: 'function_call', id: 'fc_1', ...call },
          ] };
        },
      });
      expect(text).toBe('done.');
      expect(taintCtx.toolArgSourceTaint).toBe('external');
      expect(sent, `flagged ${flag}`).toBe(flag ? 0 : 1);
      if (flag) expect(outputs[0]).toContain('approval_denied');
      else expect(outputs[0]).not.toContain('approval_denied');
    }
  });

  it('a privileged call before any external content still dispatches (control)', async () => {
    let sent = 0;
    const send = {
      name: 'send_message' as const,
      description: 'Queue a message.',
      schema: sendMessageArgsSchema,
      trigger_allowlist: triggerTypeSchema.options.filter((t) => TOOL_PERMISSIONS[t].includes('send_message')),
      autonomy_gated: true,
      handle: async () => { sent += 1; return { ok: true as const, data: { queued: true }, source_taint: null }; },
    };
    // Explicit null taint: this file's earlier tests share the module ctx, whose accumulation
    // now (correctly) taints it; the control needs a provably clean starting witness.
    const cleanCtx = { ...ctx, sourceTaint: null, toolArgSourceTaint: null, hasApproval: () => true, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }) };
    const ctrlOut: string[] = [];
    await runToolLoop({
      handlers: [send as never], ctx: cleanCtx, maxSteps: 25,
      onTool: (e) => ctrlOut.push(e.output),
      step: async (tools) => {
        if (!tools) return { text: 'done.' };
        return { text: '', tool_calls: [{ call_id: 'm1', name: 'send_message', arguments: '{"channel":"telegram","content":"hi","idempotency_key":"' + 'd'.repeat(64) + '"}' }] };
      },
    });
    expect(sent).toBe(1);
    expect(cleanCtx.toolArgSourceTaint).toBeNull();
  });
});
