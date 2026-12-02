import { describe, expect, it } from 'vitest';
import { ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL as SMALL, deriveContextBudgetChars, SANITISE_DESTINATION_POLICIES } from '@waldo/contracts';
import { OUTSIDE_TEXT_JOB_TOOLS } from '../src/channels/check-back';
import { fitPromptToBudget } from '../src/prompt/fit-prompt';
import { fitRunInput, runSpec, runSpecDigest, type RunSpecFields } from '../src/conversation/run-spec';
import { loopRunSpec, loopRunTools } from '../src/tasks/loop-run';

const fields = (over: Partial<RunSpecFields> = {}): RunSpecFields => ({
  kind: 'ledger_job', id: 'trace-1', owner: { conversationRef: 'chat:1', surface: 'telegram' }, input: { said: 'Write the Brief.' },
  tools: { names: ['read_notes'] }, authority: { taint: 'external' }, model: { role: 'plans' }, ...over,
});

describe('runSpec', () => {
  it('is frozen all the way down: changing any part throws', () => {
    const spec = runSpec(fields({ input: { said: 'x', context: 'ctx', attachments: [{ kind: 'image', mime_type: 'image/png', filename: 'a.png', data_base64: 'AA==' }] } }));
    expect(() => { (spec as { kind: string }).kind = 'loop'; }).toThrow(TypeError);
    expect(() => { (spec.tools.names as string[]).push('send_email'); }).toThrow(TypeError);
    expect(() => { (spec.input as { said: string }).said = 'y'; }).toThrow(TypeError);
    expect(() => { (spec.input.attachments![0] as { filename: string }).filename = 'b.png'; }).toThrow(TypeError);
    expect(() => { (spec.authority as { taint: string }).taint = 'clean'; }).toThrow(TypeError);
  });

  it('does not freeze what the caller still holds', () => {
    const names: ToolNameList = ['read_notes'];
    runSpec(fields({ tools: { names } }));
    names.push('remember');
    expect(names).toEqual(['read_notes', 'remember']);
  });

  it('fills the defaults a run had when its caller named nothing', () => {
    const spec = runSpec(fields({ tools: {}, authority: { taint: 'clean' }, model: {} }));
    expect(spec.tools).toEqual({ names: 'every', direct: [], holdChanges: false });
    expect(spec.model.role).toBe('auxiliary');
    expect(spec.waldoFirst).toBe(false);
  });

  it('gives a run over outside text with no tools named the read-and-card ceiling, never every tool', () => {
    for (const taint of ['external', 'as_read'] as const) {
      expect(runSpec(fields({ tools: {}, authority: { taint } })).tools.names).toEqual(OUTSIDE_TEXT_JOB_TOOLS);
    }
  });

  it('admits a decision only with a currentness check and no tools', () => {
    const decision = { name: 'health_card', schema: { type: 'object' } };
    const current = async () => undefined;
    expect(runSpec(fields({ kind: 'health_card_decision', decision, tools: { names: [] }, authority: { taint: 'clean', current } })).decision).toEqual(decision);
    expect(() => runSpec(fields({ decision, tools: { names: [] }, authority: { taint: 'clean' } }))).toThrow('decision');
    expect(() => runSpec(fields({ decision, tools: { names: ['read_notes'] }, authority: { taint: 'clean', current } }))).toThrow('decision');
    expect(() => runSpec(fields({ decision, tools: {}, authority: { taint: 'clean', current } }))).toThrow('decision');
  });
});

describe('runSpecDigest', () => {
  it('is the same for two runs of one kind that differ only in id, owner and input', async () => {
    const a = runSpec(fields()), b = runSpec(fields({ id: 'trace-2', owner: { conversationRef: 'chat:2', surface: 'telegram' }, input: { said: 'Another day.', context: 'more' } }));
    expect(await runSpecDigest(a)).toBe(await runSpecDigest(b));
    expect(await runSpecDigest(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with the kind, the tools, the role, the taint or the surface', async () => {
    const base = await runSpecDigest(runSpec(fields()));
    for (const over of [{ kind: 'standing_order' }, { tools: { names: ['read_notes', 'remember'] } }, { tools: { names: ['read_notes'], holdChanges: true } }, { model: { role: 'chat' } },
      { authority: { taint: 'as_read' } }, { owner: { conversationRef: 'chat:1', surface: 'app' } }, { waldoFirst: true }] as Partial<RunSpecFields>[]) {
      expect(await runSpecDigest(runSpec(fields(over))), JSON.stringify(over)).not.toBe(base);
    }
  });
});

describe('fitRunInput', () => {
  it('fits a job\'s text to half the model\'s message budget, as the responder did', () => {
    const chars = deriveContextBudgetChars(SMALL, SANITISE_DESTINATION_POLICIES.internal_context.max_chars);
    // Sized from the budget, so the text is longer than the half it is fitted to whatever the model's window.
    const long = Array.from({ length: Math.ceil(chars / 10) }, (_, index) => `line ${index} of the ledger`).join('\n');
    const fitted = fitRunInput(runSpec(fields({ input: { said: long } })), SMALL);
    expect(fitted.messageChars).toBe(chars);
    expect(fitted.said).toBe(fitPromptToBudget(long, Math.floor(chars / 2)));
    expect(fitted.said.length).toBeLessThan(long.length);
    expect(fitRunInput(runSpec(fields()), SMALL).said).toBe('Write the Brief.');
  });
});

describe('loopRunSpec', () => {
  it('holds what a loop run gets: the loop tools and task tools, plans, outside taint, Waldo-first, the lease as its currentness', async () => {
    let admitted = 0;
    const spec = loopRunSpec({ trace: 'loop-1', conversationRef: 'chat:1', text: 'New facts.', context: 'health log', current: async () => { admitted += 1; }, undoable: false, role: undefined });
    expect(spec.kind).toBe('loop');
    expect(spec.tools.names).toEqual([...loopRunTools(false), 'start_task', 'check_task', 'cancel_task', 'request_phone_sync']);
    expect(spec.model.role).toBe('plans');
    expect(spec.authority.taint).toBe('external');
    expect(spec.waldoFirst).toBe(true);
    expect(spec.input).toEqual({ said: 'New facts.', context: 'health log' });
    await spec.authority.current!();
    expect(admitted).toBe(1);
    expect(loopRunSpec({ trace: 'loop-2', conversationRef: 'chat:1', text: 'x', current: async () => undefined, undoable: true, role: 'chat' }).tools.names).toContain('set_reminder');
    expect(loopRunSpec({ trace: 'loop-2', conversationRef: 'chat:1', text: 'x', current: async () => undefined, undoable: true, role: 'chat' }).model.role).toBe('chat');
  });
});

type ToolNameList = NonNullable<Exclude<RunSpecFields['tools']['names'], 'every'>> extends readonly (infer T)[] ? T[] : never;
