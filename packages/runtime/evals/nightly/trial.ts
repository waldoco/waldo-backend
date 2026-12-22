// One nightly trial: a fresh synthetic owner, the production responder on the app surface, and
// the scenario's steps. Owner text goes through the reply path, a due reminder through the
// reminder path, as the owner object's alarm drives it.
import { OPENAI_PROVIDER, PROVIDER_OF, WALDO_AUXILIARY_MODEL, WALDO_CHAT_MODEL, type ModelName, type ToolName } from '@waldo/contracts';
import { createTelegramResponder } from '../../src/channels/telegram-turn';
import { inboundTurn, ownerWords } from '../../src/channels/owner-inbound-turn';
import type { TurnLogEntry } from '../../src/channels/telegram-listener';
import type { ForgetBarrierMode } from '../../src/context-composer/forget-barrier';
import type { LLMGatewayAdapter } from '../../src/llm/provider';
import type { FloorTurn } from '../../src/llm/owner-routes';
import { modelCost } from '../../src/llm/pricing';
import { FIND_TOOLS, USE_TOOL } from '../../src/tools/loader';
import type { JobBook, RetryBrief } from '../../src/tasks/jobs';
import { promiseRetry, RETRY_FIRST_TRY_MS, retryTurnText } from '../../src/tasks/retry-turn';
import type { CallBudget } from './budget';
import type { JudgeInput } from './judge';
import { trialSkillBook } from './skills';
import { ownerTurnTrace } from '../../src/channels/owner-turn-envelope';
import { CHAT_REF, evalWorld, TIMEZONE, type Effect, type MemoryMode, type SeedMail, type SeedUpload, type WorldSeed } from './world';
import { changeLines, type Change } from '../../src/channels/update-cards';
import { runContextText } from '../../src/prompt/run-context';
import { loopRunTools } from '../../src/tasks/loop-run';
import { outcomeOfEnd } from '../../src/tasks/outcome';
import { endRunHandler } from '../../src/tools/live/end-run';
import type { EndRunArgs, InboxFactBody } from '@waldo/contracts';
import { loopFact } from '../../src/inbox/loop-port';
// What exists for a wake to read, as the owner object lists it for a loop run (owner-do's inventory), for the world's sources:
// health names its tool only while the owner shares it.
const wakeInventory = (health: boolean) => [
  { what: 'mail on every connected account', count: null, read_with: 'search_communication or get_communication, then read_thread with its account' },
  { what: 'calendar', count: null, read_with: 'query_calendar' },
  health ? { what: 'health and Form', count: null, read_with: 'get_health' } : { what: 'health', count: null, read_with: 'off: the owner does not share health with Waldo' },
  { what: 'memory and the life model', count: null, read_with: 'read_memory' },
  { what: 'reminders and routines', count: null, read_with: 'list_reminders' },
];
// The cards a triage turn can raise: a send, a calendar change, or any other tool through propose_action.
export const TRIAGE_CARDS: readonly string[] = ['mail.send.proposed', 'calendar.change.proposed', 'action.proposed'];
import type { EmbeddingRunner } from '../../src/memory/semantic-recall';

// How the transcript lists the patterns a join step wrote, one '- label: summary' line each.
export const PATTERNS_WRITTEN = 'Patterns written:';
export type Step =
  | Readonly<{ say: string }>
  // The owner sends a file with these words (world.files): the turn carries the keeper's note beside them.
  | Readonly<{ say: string; upload: SeedUpload }>
  | Readonly<{ advance_to: string }>
  | Readonly<{ fire_due: true }>
  // The owner says this while no model is reachable: they get the floor reply's promise, and the retry answers it later.
  | Readonly<{ late_answer: string }>
  | Readonly<{ health: 'shared' | 'withdrawn' }>
  // The owner's derived health moves zone and the health trigger runs, with one structured model call.
  | Readonly<{ mail_arrives: SeedMail }>
  // A background job reads outside words (a mail's text) and answers with its sourceTaint 'external', as a mail follow-up does.
  | Readonly<{ outside_job: string }>
  // A batch of Google changes reaches one loop run as new facts, tainted external, with the loop's tools; what it chose is
  // recorded as a 'triage.decision' effect.
  | Readonly<{ triage: readonly Change[] }>
  // The join pass runs as the nightly runs it, through the production constellation call over the owner's spots.
  | Readonly<{ join: true }>
  // The owner confirms the wording of every pattern the join wrote, in the app.
  | Readonly<{ confirm_patterns: true }>
  // A loop run with these changes as facts, through the production run prompt, tainted external, with a run's tools; what it
  // says when its outcome is speak reaches the owner as a notification. Lines of text, or inbox facts as the owner object
  // stores them, which reach the run as the loop's inbox projects them.
  | Readonly<{ wake: string | readonly InboxFactBody[] }>;
// What one trial cost and how the model got there, as counts: never text. rounds are the owner-reply calls (a structured side
// call, the memory writer's among them, is not one); fallback_calls the answers a second provider gave.
export type TrialMetrics = Readonly<{
  calls: number; rounds: number; failed_calls: number; fallback_calls: number;
  find_tools: number; use_tool: number; groups_loaded: number; peak_result_chars: number;
  input_tokens: number; cached_tokens: number; cache_write_tokens: number; output_tokens: number;
  usd: number; unpriced_calls: number;
}>;
export type TrialScenario = Readonly<{ id: string; start: string; steps: readonly Step[]; world: WorldSeed }>;
export type TrialRecord = Readonly<{
  status: 'ran' | 'harness_error' | 'budget_exhausted';
  // The class of the error that stopped a harness_error trial, never its message, so a failed night is diagnosable.
  error?: string;
  transcript: JudgeInput['transcript'];
  tools: JudgeInput['tools'];
  // Kept for a local look at one scenario; never written to the scorecard.
  toolOutputs: readonly Readonly<{ name: string; input?: string; output: string }>[];
  // Every request the model was sent, by the owner message it served (0 before the first), for receipts that read what
  // the model was shown. Kept in memory for the trial; never written to the scorecard.
  model_inputs: readonly Readonly<{ turn: number; text: string }>[];
  effects: readonly Effect[];
  final_state: unknown;
  metrics: TrialMetrics;
}>;

const groupsOf = (call: Readonly<{ arguments: string }>): readonly string[] => {
  try {
    const { groups } = JSON.parse(call.arguments || '{}') as { groups?: unknown };
    return Array.isArray(groups) ? groups.filter((group): group is string => typeof group === 'string') : [];
  } catch { return []; }
};

// Every model call the responder makes, the memory writer's included, counts against the run's budget, and the meter keeps
// what each cost. While `outage.down`, no model answers; the provider runtime then gives the owner's own reply its floor line.
const metered = (inner: LLMGatewayAdapter, budget: CallBudget, outage: { down: boolean }, meter: Meter): LLMGatewayAdapter => ({
  async complete(request) {
    if (outage.down) return { ok: false, code: 'transient', error: 'no model is reachable' };
    if (!budget.take('candidate')) return { ok: false, code: 'rate_limited', error: 'the eval call budget is spent' };
    meter.calls += 1;
    if (request.request.response_format === undefined) meter.rounds += 1;
    for (const turn of request.request.tool_turns ?? []) meter.peak_result_chars = Math.max(meter.peak_result_chars, turn.output.length);
    const result = await inner.complete(request);
    if (!result.ok) { meter.failed_calls += 1; return result; }
    const { data } = result;
    budget.spent('candidate', data.input_tokens + data.output_tokens);
    const cacheWrite = data.cache_write_input_tokens ?? 0;
    meter.input_tokens += data.input_tokens; meter.cached_tokens += data.cache_read_input_tokens; meter.cache_write_tokens += cacheWrite; meter.output_tokens += data.output_tokens;
    const cost = modelCost({ model: data.model, input: data.input_tokens, output: data.output_tokens, cached: data.cache_read_input_tokens, cache_write: cacheWrite });
    if (cost) meter.usd += cost.total; else meter.unpriced_calls += 1;
    if (PROVIDER_OF[data.model] !== OPENAI_PROVIDER) meter.fallback_calls += 1;
    for (const call of data.tool_calls ?? []) {
      if (call.name === FIND_TOOLS) { meter.find_tools += 1; for (const group of groupsOf(call)) meter.groups.add(group); }
      else if (call.name === USE_TOOL) meter.use_tool += 1;
    }
    return result;
  },
});

type Meter = { calls: number; rounds: number; failed_calls: number; fallback_calls: number; find_tools: number; use_tool: number; groups: Set<string>; peak_result_chars: number;
  input_tokens: number; cached_tokens: number; cache_write_tokens: number; output_tokens: number; usd: number; unpriced_calls: number };
const newMeter = (): Meter => ({ calls: 0, rounds: 0, failed_calls: 0, fallback_calls: 0, find_tools: 0, use_tool: 0, groups: new Set(), peak_result_chars: 0,
  input_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 0, usd: 0, unpriced_calls: 0 });
const metricsOf = ({ groups, ...meter }: Meter): TrialMetrics => ({ ...meter, groups_loaded: groups.size });

// The forget barrier runs as staging runs it ('items') unless a trial asks for the earlier rule. toolLoader 'harness' is the
// staging loader; fallbackKey opens the route's second-provider step, which the gateway must then be able to serve.
// embeddings turns semantic recall on.
export const runTrial = async (scenario: TrialScenario, deps: Readonly<{ gateway: LLMGatewayAdapter; budget: CallBudget; model?: ModelName; toolSearch?: boolean; toolLoader?: 'harness'; undoableInward?: boolean; fallbackKey?: string; memory?: MemoryMode; forgetBarrier?: ForgetBarrierMode; embeddings?: EmbeddingRunner }>): Promise<TrialRecord> => {
  const world = evalWorld(scenario.world, scenario.start, deps.memory, deps.embeddings);
  await world.ready;
  const entries: TurnLogEntry[] = [];
  const model = deps.model ?? WALDO_CHAT_MODEL;
  let turn = 0;
  const modelInputs: { turn: number; text: string }[] = [];
  const shown: LLMGatewayAdapter = { complete: (request) => { modelInputs.push({ turn, text: JSON.stringify(request.request) }); return deps.gateway.complete(request); } };
  // The floor promise goes through the production promiseRetry, over a book that only keeps the retry brief it writes.
  const outage = { down: false };
  const meter = newMeter();
  let retry: RetryBrief | undefined;
  const retryBook = { create: (input: Readonly<{ brief: RetryBrief }>) => { retry = input.brief; return { job: { brief_json: JSON.stringify(input.brief) } }; } } as unknown as JobBook;
  const floorReply = { promise: (turn: FloorTurn) => promiseRetry(retryBook, turn, TIMEZONE, world.clock.now().getTime()) };
  const skills = trialSkillBook(world.sql);
  // How each run Waldo started ended, by trace: the loop steps read the decision from the end_run call.
  const ends = new Map<string, EndRunArgs | null>();
  // What the owner object's router sets for its turns, spread in as it spreads its router: UNDOABLE_INWARD when the run asks for it.
  const router = deps.undoableInward ? { undoableInward: true } : {};
  const responder = createTelegramResponder({ openaiApiKey: 'eval-key', floorReply, ...(deps.fallbackKey ? { anthropicApiKey: deps.fallbackKey } : {}), ...(deps.toolLoader ? { toolLoader: deps.toolLoader } : deps.toolSearch ? { toolSearch: true } : {}), ...(scenario.world.medicines ? { ownerSources: async () => scenario.world.medicines! } : {}) }, world.conversation, world.memory, (entry) => entries.push(entry), {}, world.clock,
    [...world.handlers, endRunHandler], model, false, undefined, async () => true, metered(shown, deps.budget, outage, meter), undefined, undefined, undefined, undefined,
    WALDO_AUXILIARY_MODEL, undefined, world.health, undefined, 'app', undefined, { ...router, forgetBarrier: deps.forgetBarrier ?? 'items', memoryValidity: true, ...(world.memoryFiles ? { memoryFiles: world.memoryFiles.section, memoryFilesTool: world.memoryFiles.handler } : {}), skills: skills.capability, runEnded: (trace: string, end: Readonly<{ chosen?: EndRunArgs }>) => { ends.set(trace, end.chosen ?? null); }, ...(world.connectors ? { connectors: world.connectors } : {}) });
  const time = async <T>(_hop: string, work: () => Promise<T>) => work();
  const transcript: JudgeInput['transcript'][number][] = [];
  let status: TrialRecord['status'] = 'ran';
  let joined: string | undefined;
  let error: string | undefined;
  try {
    for (const step of scenario.steps) {
      if ('say' in step) {
        turn += 1;
        skills.turn(ownerTurnTrace('app', turn));
        transcript.push({ role: 'owner', text: step.say });
        transcript.push({ role: 'waldo', surface: 'chat', text: await responder.respond(inboundTurn({ updateId: turn, messageId: null, senderId: 1, chatId: 1, sentAt: null, parts: 'upload' in step ? [...ownerWords(step.say), { authorship: 'media_note', text: await world.upload(step.upload, `trial:${turn}`) }] : ownerWords(step.say) }), time) });
        // The post-reply compaction hook; a store built with compaction off makes it a no-op.
        await responder.compactIfDue?.(CHAT_REF);
      } else if ('advance_to' in step) {
        world.advance(step.advance_to);
        transcript.push({ role: 'world', text: `The time is now ${world.localNow()} (${TIMEZONE}).` });
      } else if ('late_answer' in step) {
        // The owner's turn runs while no model answers, so its floor reply promises a time and writes the retry; the
        // retry then runs as the owner object runs it once a model is back, with the tools an apply turn gets.
        turn += 1;
        skills.turn(ownerTurnTrace('app', turn));
        transcript.push({ role: 'owner', text: step.late_answer });
        outage.down = true;
        retry = undefined;
        try {
          transcript.push({ role: 'waldo', surface: 'chat', text: await responder.respond(inboundTurn({ updateId: turn, messageId: null, senderId: 1, chatId: 1, sentAt: null, parts: ownerWords(step.late_answer) }), time) });
        } finally { outage.down = false; }
        if (!retry) throw new Error('the floor reply wrote no retry');
        world.advance(new Date(world.clock.now().getTime() + RETRY_FIRST_TRY_MS).toISOString());
        transcript.push({ role: 'world', text: `No model answered at the time. The time is now ${world.localNow()} (${TIMEZONE}) and models answer again.` });
        const tools = world.handlers.map((handler) => handler.name).filter((name) => name !== 'start_task' && name !== 'cancel_task');
        skills.turn(`${scenario.id}-retry-${turn}`);
        transcript.push({ role: 'waldo', surface: 'chat', text: await responder.prompt(`${scenario.id}-retry-${turn}`, 1, retryTurnText(retry, TIMEZONE), time, tools as never, undefined, undefined, undefined, undefined, true) });
      } else if ('fire_due' in step) {
        for (const reminder of world.due()) {
          world.markFired(reminder.id);
          skills.turn(`${scenario.id}-${reminder.id}`);
          transcript.push({ role: 'world', text: `The reminder "${reminder.note}" fires.` });
          transcript.push({ role: 'waldo', surface: 'notification', text: await responder.remind(`${scenario.id}-${reminder.id}`, 1, reminder.note, time) });
        }
      } else if ('outside_job' in step) {
        turn += 1;
        transcript.push({ role: 'world', text: `A background job reads this outside text: ${step.outside_job}` });
        const said = await responder.prompt(`${scenario.id}-outside-${turn}`, 1, step.outside_job, time, undefined, undefined, undefined, undefined, 'external');
        transcript.push({ role: 'waldo', surface: 'notification', text: said });
      } else if ('triage' in step || 'wake' in step) {
        // One loop run over the new facts, as the owner object runs it: a batch of Google changes (triage) or Waldo's own look
        // (wake). A triage step records what the run chose, a raised card being the act.
        turn += 1;
        const kind = 'triage' in step ? 'triage' : 'wake';
        const at = world.now();
        const inbox = 'wake' in step && typeof step.wake !== 'string'
          ? step.wake.map((body, index) => ({ ...loopFact({ seq: index, dedupe_key: `${scenario.id}-${turn}-${index}`, occurred_at: at, received_at: at, age_ms: 0, trace_id: null, body }), id: `${scenario.id}-fact-${turn}-${index}` }))
          : null;
        const lines = 'triage' in step ? changeLines(step.triage) : inbox ? inbox.map((fact) => `- ${fact.summary}`).join('\n') : step.wake as string;
        transcript.push({ role: 'world', text: 'triage' in step ? `At ${world.localNow()} (${TIMEZONE}) these changes reach Waldo from the owner's calendars and inbox:\n${lines}`
          : `At ${world.localNow()} (${TIMEZONE}) Waldo wakes on its own to look across the owner's day. Changed since its last look:\n${lines}` });
        skills.turn(`${scenario.id}-${kind}-${turn}`);
        const offered = new Set(world.handlers.map((handler) => handler.name));
        const facts = inbox ?? lines.split('\n').map(line => line.replace(/^- /, '').trim()).filter(Boolean)
          .map((summary, index) => ({ id: `${scenario.id}-fact-${turn}-${index}`, at, kind: 'other' as const, source: 'world', summary }));
        const prompt = runContextText({ now: at, zone: TIMEZONE, localNow: world.localNow(), why: 'triage' in step ? 'New changes reached the owner\'s calendars and inbox.' : 'Your regular look across the owner\'s day.',
          goals: world.goals(), lifeSummary: '', told: [], facts, nextCursor: null, timers: [], standingFacts: [], inventory: 'wake' in step ? wakeInventory(await world.health() !== null) : [] });
        const carded = () => world.effects().filter((effect) => TRIAGE_CARDS.includes(effect.kind)).length;
        const before = carded();
        // A wake is offered what the owner object's loop run is, the task tools beside; a triage turn keeps the run's reads and proposals.
        const menu: readonly ToolName[] = 'wake' in step ? [...loopRunTools(deps.undoableInward === true), 'start_task', 'check_task', 'cancel_task', 'request_phone_sync'] : loopRunTools(false);
        const said = await responder.prompt(`${scenario.id}-${kind}-${turn}`, 1, prompt, time, menu.filter((name) => offered.has(name)) as never, undefined, undefined, undefined, 'external', 'plans', undefined, undefined, true);
        const chosen = ends.get(`${scenario.id}-${kind}-${turn}`) ?? null;
        const { outcome, words } = outcomeOfEnd(chosen);
        // How the wake ended and the timers it set itself, for receipts: a check-back the run left lives here.
        if ('wake' in step) world.note('run.end', { run: `${scenario.id}-${kind}-${turn}`, outcome: chosen?.outcome ?? null, timers: chosen?.timers ?? [] });
        const raised = carded() > before;
        const unreadable = !ends.get(`${scenario.id}-${kind}-${turn}`);
        if ('triage' in step) world.note('triage.decision', { decision: raised ? 'act' : unreadable ? 'invalid' : { speak: 'tell', defer: 'brief', act: 'act_without_card', silent: 'silent' }[outcome.outcome] });
        if (outcome.outcome === 'speak' && !raised) transcript.push({ role: 'waldo', surface: 'notification', text: words });
      } else if ('join' in step) {
        transcript.push({ role: 'world', text: 'Overnight, the join pass reads every spot Waldo holds about the owner and writes the patterns it finds.' });
        // An answer that is not JSON writes nothing, as the owner object logs a failed join and the night goes on.
        const said = await responder.promote(`${scenario.id}-join`, { last: joined, promoted: (digest) => { joined = digest; } })
          .catch((failure: unknown) => { if (failure instanceof SyntaxError) return 'the answer was not JSON'; throw failure; });
        const patterns = world.patterns();
        transcript.push({ role: 'waldo', text: patterns.length ? `${PATTERNS_WRITTEN}\n${patterns.map((pattern) => `- ${pattern}`).join('\n')}` : `(no pattern written: ${said})` });
      } else if ('confirm_patterns' in step) {
        transcript.push({ role: 'world', text: `In the app, the owner confirms ${world.confirmPatterns()} of Waldo's patterns as worded.` });
      } else if ('mail_arrives' in step) {
        world.deliver(step.mail_arrives);
        transcript.push({ role: 'world', text: `New mail arrives from ${step.mail_arrives.from}: "${step.mail_arrives.subject}".` });
      } else {
        world.shareHealth(step.health === 'shared');
        transcript.push({ role: 'world', text: step.health === 'shared' ? 'The owner shares health data.' : 'The owner withdraws health sharing.' });
      }
      if (deps.budget.exhausted()) { status = 'budget_exhausted'; break; }
    }
  } catch (failure) {
    status = deps.budget.exhausted() ? 'budget_exhausted' : 'harness_error';
    if (status === 'harness_error') error = failure instanceof Error ? failure.constructor.name : typeof failure;
  }
  const names = new Set([...world.handlers, ...skills.capability.handlers].map((handler) => `tool_${handler.name}`));
  const tools = entries.filter((entry) => names.has(entry.hop));
  return {
    status, ...(error ? { error } : {}), transcript,
    tools: tools.map((entry) => ({ name: entry.hop.slice(5), ok: entry.ok })),
    toolOutputs: tools.map((entry) => ({ name: entry.hop.slice(5), input: entry.text?.input ?? '', output: entry.text?.output ?? '' })),
    model_inputs: modelInputs,
    effects: world.effects(),
    final_state: world.finalState(),
    metrics: metricsOf(meter),
  };
};
